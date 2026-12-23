/**
 * worktime-engine — 純函式。把一天的打卡 + 班別 + 規則 + 日屬性,結算成
 * AttendanceDay(工時 / 遲到 / 早退 / 加班 / 夜間,皆以分鐘計)。無 IO。
 *
 * 午休 (2026-10-11):午休落在哪一段由 lunch-window.ts 的單一規則決定。
 *   • 規則 1、2 (班別明設 breakStart / 涵蓋 12:00):工時扣「在班區間與午休的重疊」
 *     (09:00–18:00 扣 60 = 8h;13:30–18:00 不扣),遲到/早退也不計午休那段。
 *   • 規則 3 (午班、夜班等舊推算):維持舊行為——工時固定扣 breakMinutes、遲到/早退
 *     照字面;只有已核准請假跟推算窗相接時,才用它銜接「請假 → 午休 → 到班」。
 * 請假 (ctx.leaveIntervals):已核准請假覆蓋的時段不算遲到/早退。
 * 彈性上班 (shift.flex,未排班的工作日):startFrom 前不算工時、晚於 startUntil 算遲到、
 *   應下班 = clamp(上班卡, startFrom, startUntil) + workMinutes + 午休重疊。
 * 遲到一律以整分鐘比較 (上班卡秒數捨去,10:00:59 不算遲到)。
 */

import {
  resolveDefaultLunch,
  resolveFlexWindow,
  resolveHourlyIgnoreFlexStartCutoff,
  resolveHourlyLunchDeductMode,
  resolveOffDayBreak,
  resolveOvertimeMealBreak,
  resolveOvertimeRounding,
  resolveOvertimeRule,
  type OvertimeRoundingMode,
  type RuleConfig,
} from "./rules-schema.js";
import { lunchWindowOf } from "./lunch-window.js";
import {
  overtimeWhenFor,
  type AttendanceDay,
  type DayContext,
  type DayType,
  type PunchPair,
  type ShiftDef,
  type TimeInterval,
} from "./types.js";

const MS_PER_MIN = 60_000;
const MIN_PER_DAY = 24 * 60;

/** Date | ISO string → epoch ms。 */
function toMs(d: Date | string): number {
  const ms = d instanceof Date ? d.getTime() : new Date(d).getTime();
  if (Number.isNaN(ms)) {
    throw new Error(`worktime-engine: invalid date value: ${String(d)}`);
  }
  return ms;
}

/** 'HH:MM' → 自午夜起的分鐘數。 */
function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/** 取某 epoch ms 當天午夜(本地時區)的 epoch ms。 */
function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

interface Interval {
  start: number; // epoch ms
  end: number; // epoch ms
}

function normalizePairs(input: PunchPair | PunchPair[]): Interval[] {
  const pairs = Array.isArray(input) ? input : [input];
  return pairs.map((p) => {
    const start = toMs(p.inAt);
    const end = toMs(p.outAt);
    if (end < start) {
      throw new Error(
        `worktime-engine: outAt (${String(p.outAt)}) is before inAt (${String(p.inAt)})`,
      );
    }
    return { start, end };
  });
}

/** 請假時段 → epoch 區間;起訖不合法或長度 ≤ 0 的略過 (請假只用來「免計」,壞資料不該讓結算丟錯)。 */
function normalizeLeaveIntervals(input: TimeInterval[] | undefined): Interval[] {
  const out: Interval[] = [];
  for (const iv of input ?? []) {
    const start = iv.from instanceof Date ? iv.from.getTime() : new Date(iv.from).getTime();
    const end = iv.to instanceof Date ? iv.to.getTime() : new Date(iv.to).getTime();
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) out.push({ start, end });
  }
  return out;
}

/** [from, to) 扣掉 covers 聯集後剩下的毫秒數 (to ≤ from → 0)。 */
function uncoveredMs(from: number, to: number, covers: Interval[]): number {
  if (to <= from) return 0;
  const clipped = covers
    .map((c) => ({ start: Math.max(c.start, from), end: Math.min(c.end, to) }))
    .filter((c) => c.end > c.start)
    .sort((a, b) => a.start - b.start);
  let covered = 0;
  let cursor = from;
  for (const c of clipped) {
    const start = Math.max(c.start, cursor);
    if (c.end > start) {
      covered += c.end - start;
      cursor = c.end;
    }
  }
  return to - from - covered;
}

/**
 * 計算多個工作區間與「夜間視窗」重疊的分鐘數。
 * 夜間視窗以 from/to 的 'HH:MM' 給定;當 from >= to 視為跨午夜 (例如
 * 22:00–06:00、或 00:00–08:30 其實不跨,但 00:00–00:00 等特例一律當整日)。
 *
 * 作法:對每個工作區間所橫跨的每一個「本地日」,在該日投影出夜間視窗
 * 的實際 epoch 區段 (跨午夜則延伸到隔日),再與工作區間取交集累加。
 */
function nightOverlapMinutes(
  intervals: Interval[],
  windowFrom: string,
  windowTo: string,
): number {
  const fromMin = hhmmToMinutes(windowFrom);
  const toMin = hhmmToMinutes(windowTo);
  const crossesMidnight = fromMin >= toMin;

  let total = 0;
  for (const iv of intervals) {
    // 列舉工作區間覆蓋到的每個本地日午夜 (含起點前一日,以涵蓋跨午夜視窗)。
    const firstDay = startOfLocalDay(iv.start) - MIN_PER_DAY * MS_PER_MIN;
    const lastDay = startOfLocalDay(iv.end);
    for (let day = firstDay; day <= lastDay; day += MIN_PER_DAY * MS_PER_MIN) {
      const winStart = day + fromMin * MS_PER_MIN;
      const winEnd = crossesMidnight
        ? day + (toMin + MIN_PER_DAY) * MS_PER_MIN
        : day + toMin * MS_PER_MIN;
      const lo = Math.max(iv.start, winStart);
      const hi = Math.min(iv.end, winEnd);
      if (hi > lo) total += (hi - lo) / MS_PER_MIN;
    }
  }
  return Math.round(total);
}

/** 依 mode 把分鐘數對 unit 取整 (unit <= 0 視為不取整)。 */
function roundToUnit(
  minutes: number,
  unit: number,
  mode: OvertimeRoundingMode,
): number {
  if (unit <= 0) return minutes;
  const q = minutes / unit;
  const n =
    mode === "floor" ? Math.floor(q) : mode === "ceil" ? Math.ceil(q) : Math.round(q);
  return n * unit;
}

/** applyOvertimePipeline / overtimeMealDeductionMinutes 的當日旗標 (同 DayContext 的同名欄位)。 */
export interface OvertimeDayFlags {
  /** 當天有用公司晚餐 (mealBreak.mode='opt_in' 時只有 true 才扣)。 */
  dinnerTaken?: boolean;
  /** 特休日被叫回上班:計法同國定假日。 */
  ptoWork?: boolean;
}

/** 這天在加班計算上「像不像平日」:平日 raw = 超過正常工時的部分;其餘 (含特休出勤) = 整天工時。 */
function isWeekdayLike(dayType: DayType, flags?: OvertimeDayFlags): boolean {
  return dayType === "workday" && !flags?.ptoWork;
}

/**
 * 純函式:這天的 raw 加班分鐘要扣多少晚餐 (0 = 不扣)。
 *   • mealBreak null → 0
 *   • mode='opt_in' 且 dinnerTaken !== true → 0
 *   • 「延長工時」(平日 = raw;其他日 = raw − 正常工時) > afterMinutes → deductMinutes (不超過 raw)
 * 匯出給 API (attendance-sheets 的「已扣晚餐」提示) 與管線共用同一條判斷。
 */
export function overtimeMealDeductionMinutes(
  rawMinutes: number,
  rules: RuleConfig,
  dayType: DayType,
  regularMinutes?: number,
  flags?: OvertimeDayFlags,
): number {
  if (rawMinutes <= 0) return 0;
  const meal = resolveOvertimeMealBreak(rules);
  if (!meal) return 0;
  if (meal.mode === "opt_in" && flags?.dinnerTaken !== true) return 0;
  const regular = regularMinutes ?? rules.payroll.dailyRegularHours * 60;
  const extendedMinutes = isWeekdayLike(dayType, flags)
    ? rawMinutes
    : Math.max(0, rawMinutes - regular);
  if (extendedMinutes <= meal.afterMinutes) return 0;
  return Math.min(rawMinutes, meal.deductMinutes);
}

/**
 * 加班分鐘管線 (順序固定,對應亞斯特出勤表的人工規則):
 *   raw → 用餐扣除 (見 overtimeMealDeductionMinutes;mode='opt_in' 只有勾了晚餐才扣)
 *       → 取整 (rounding.mode 對 unitMinutes;舊預設 30 分無條件捨去,新租戶 1 = 照分鐘)
 *       → 最低分鐘 (取整後 < minimumMinutes → 0)
 *       → 保底時數 (該日加班規則有 minChargeHours 且結果 > 0 時取 max,
 *                  國定假日 / 特休出勤 / 例假「做 1 給 8」)
 *
 * 「延長工時」= 超過每日正常工時 (regularMinutes,預設 payroll.dailyRegularHours)
 * 的部分:平日的 raw 本身就是延長工時;休息日/例假/固定假/特休出勤的 raw 是整日工時,
 * 其中午休已在 computeAttendanceDay 扣過,故只有再超過正常工時 afterMinutes 以上才扣晚餐
 * (休息日做滿 8h 不會被扣 30 分)。
 *
 * 規則查找走 resolveOvertimeRule:例假沒設定規則時採法定預設 (8h 保底),不退回休息日。
 *
 * 匯出供 API 在人工調整 raw 分鐘後重跑同一條管線;dailyCapMinutes 刻意不在此裁切
 * (只回傳實際分鐘,超過與否由 API 判異常)。
 *
 * @param regularMinutes W9 加班起算基準 (省略 = payroll.dailyRegularHours × 60;
 *   overtime.basis='shift' 時呼叫端帶該日班表淨工時)。
 * @param flags 當日 dinnerTaken / ptoWork (省略 = 都沒有;舊呼叫端不受影響)。
 */
export function applyOvertimePipeline(
  rawMinutes: number,
  rules: RuleConfig,
  dayType: DayType,
  regularMinutes?: number,
  flags?: OvertimeDayFlags,
): number {
  let minutes = overtimeMinutesBeforeMinCharge(rawMinutes, rules, dayType, regularMinutes, flags);
  if (minutes > 0) {
    const rule = resolveOvertimeRule(rules, overtimeWhenFor(dayType, flags?.ptoWork));
    const minCharge = rule?.minChargeHours ?? 0;
    if (minCharge > 0) minutes = Math.max(minutes, Math.round(minCharge * 60));
  }
  return minutes;
}

/**
 * 管線的前三步 (用餐扣除 → 取整 → 最低分鐘),**不套保底時數**——也就是「實際做了幾分鐘」的加班。
 * payroll-engine 比較例假 max_rest_day／國定假日 max_weekday 時,要拿實際分鐘 (不是做 1 給 8 的 480)
 * 去套休息日／平日倍率,用的就是這支。
 */
export function overtimeMinutesBeforeMinCharge(
  rawMinutes: number,
  rules: RuleConfig,
  dayType: DayType,
  regularMinutes?: number,
  flags?: OvertimeDayFlags,
): number {
  if (rawMinutes <= 0) return 0;
  let minutes = Math.max(
    0,
    rawMinutes - overtimeMealDeductionMinutes(rawMinutes, rules, dayType, regularMinutes, flags),
  );
  const rounding = resolveOvertimeRounding(rules);
  minutes = roundToUnit(minutes, rounding.unitMinutes, rounding.mode);
  if (minutes < rounding.minimumMinutes) minutes = 0;
  return minutes;
}

/**
 * 純函式:這天的加班分鐘有多少要算進「月加班上限」(monthlyCapHours) 的累計——**計薪拆分用** (超額另計)。
 * 法定 46 小時等警示請用 monthlyOvertimeAlertMinutes (例假超過 8 小時的部分也計)。
 *   • 平日加班、休息日出勤 → 全部 overtimeMinutes
 *   • 國定假日、特休出勤 (ptoWork) → 只算超過正常工時 (預設 8h) 的部分;8h 內 (含做 1 給 8 的保底) 不計
 *   • 例假 → 0 (加發一日 + 補假,不計入延長工時)
 * 用的是管線後的 overtimeMinutes (人工覆寫後的值也適用)。轉補休的分鐘照算 (補休不改變延長工時的事實)。
 *
 * @param regularMinutes 正常工時分鐘 (省略 = 480)。
 */
export function capCountableMinutes(
  day: Pick<AttendanceDay, "dayType" | "overtimeMinutes" | "ptoWork">,
  regularMinutes = 480,
): number {
  const ot = Math.max(0, day.overtimeMinutes);
  if (ot === 0) return 0;
  if (day.dayType === "regular_leave") return 0;
  if (day.ptoWork || day.dayType === "fixed_holiday") return Math.max(0, ot - regularMinutes);
  return ot;
}

/**
 * 純函式:這天的加班分鐘有多少要算進**每月延長工時警示** (36／40／46 小時)。
 * 與 capCountableMinutes 只差例假:例假超過正常工時 (8h) 的部分屬延長工時,要計入每月上限
 * (勞動部勞動2字第1010090930號函)。只用在警示與合規檢查,不影響超額另計與加班費金額。
 */
export function monthlyOvertimeAlertMinutes(
  day: Pick<AttendanceDay, "dayType" | "overtimeMinutes" | "ptoWork">,
  regularMinutes = 480,
): number {
  if (day.dayType === "regular_leave") return Math.max(0, day.overtimeMinutes - regularMinutes);
  return capCountableMinutes(day, regularMinutes);
}

/**
 * 純函式:假日 (休息日／例假／國定假日) 出勤要自動扣幾分鐘休息 (2026-12-10 會議;勞基法 §35)。
 * 定義 (2026-12-24 工時驗收後改):休息排在每「連續實際工作滿 everyMinutes (240 分)」之後,只從**超過**的部分扣,
 * 每次最多 breakMinutes (30 分);扣完重新計時。所以剛好滿 4 小時不扣,也不會因為多做幾分鐘反而變少:
 *   4:00→240、4:20→240、4:30→240、5:00→270、8:00→450、8:30→480、9:00→480、9:30→510。
 *   • 沒算工時的空檔 (休息卡、分次打卡、明確的午休) ≥ breakMinutes = 已休息:連續計時歸零,並退回這段連續工作
 *     累計已扣的分鐘,上限 breakMinutes (連續 5 小時後才休 30 分以上 → 那 5 小時不另扣)。退「累計」不是退
 *     「最近一次」:否則前段多做 1 分鐘剛好開始下一次休息時,可退的從 30 變 1,多做反而少算 29 分。
 *   • 不足 breakMinutes 的空檔不中斷連續,只補扣到 breakMinutes。
 * @param worked  實際在班區間 (epoch ms;休息卡已切掉)
 * @param unpaid  另外會扣掉工時的區間 (班別明確的午休);沒有 = []
 * @returns 分鐘 (打卡有秒數時可能帶小數,由呼叫端一起四捨五入)
 */
export function offDayBreakDeduction(
  worked: { start: number; end: number }[],
  unpaid: { start: number; end: number }[],
  rule: { everyMinutes: number; breakMinutes: number },
): number {
  const every = rule.everyMinutes * MS_PER_MIN;
  const rest = rule.breakMinutes * MS_PER_MIN;
  if (every <= 0 || rest <= 0) return 0;
  // 在班區間 − 午休 = 真正算工時的區間。
  let segs = worked.filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
  for (const u of unpaid) {
    segs = segs.flatMap((s) => {
      if (u.end <= s.start || u.start >= s.end) return [s];
      return [
        { start: s.start, end: Math.max(s.start, u.start) },
        { start: Math.min(s.end, u.end), end: s.end },
      ].filter((x) => x.end > x.start);
    });
  }
  let total = 0; // 已扣
  let run = 0; // 上次休息後連續工作多久
  let shortGaps = 0; // 這段連續工作裡的短空檔合計 (抵下一次休息)
  let resting = 0; // 目前這次休息還要扣多久
  let stretch = 0; // 這段連續工作累計已扣多久 (之後真的休息了,退回最多一次休息的分鐘)
  segs.forEach((s, i) => {
    const gap = i > 0 ? Math.max(0, s.start - segs[i - 1].end) : 0;
    if (gap >= rest) {
      total -= Math.min(stretch, rest);
      run = shortGaps = resting = stretch = 0;
    } else if (resting > 0) {
      resting = Math.max(0, resting - gap);
    } else {
      shortGaps += gap;
    }
    let left = s.end - s.start;
    while (left > 0) {
      if (resting > 0) {
        const t = Math.min(left, resting);
        resting -= t;
        stretch += t;
        total += t;
        left -= t;
        continue;
      }
      const t = Math.min(left, every - run);
      run += t;
      left -= t;
      if (run >= every && left > 0) {
        resting = Math.max(0, rest - shortGaps);
        run = shortGaps = 0;
      }
    }
  });
  return total / MS_PER_MIN;
}

/**
 * 未排班日的「班別」:整天 00:00–23:59 (沒有應到/應退時間,遲到/早退由呼叫端歸零)。
 *   • 工作日:午休 = 租戶預設午休 (attendance.defaultLunch,預設 12:00 起 60 分)→ 工時扣
 *     「在班區間與午休的重疊」:09:00–18:00 = 8h、加班 0;10:00–19:00 同樣 8h;13:30–18:00 不扣。
 *     彈性上班生效後改用 flexShiftDef。
 *   • 例假日/國定假日 (業主 2026-10-11 確認):沒排班的加班**不扣午休**,在班多久算多久
 *     (6 月 Excel 也是這樣算:週六 10:23–18:07 → 7.5 小時)。
 */
export function unscheduledShiftDef(rules: RuleConfig, dayType: DayType = "workday"): ShiftDef {
  if (dayType !== "workday") return { start: "00:00", end: "23:59", breakMinutes: 0 };
  const lunch = resolveDefaultLunch(rules);
  return { start: "00:00", end: "23:59", breakMinutes: lunch.minutes, breakStart: lunch.start };
}

/**
 * 未排班工作日的彈性上班「班別」(attendance.flex 關閉、或 date 早於生效日 → null):午休同
 * unscheduledShiftDef,flex 帶時窗。工時從 max(上班卡, startFrom) 起算;上班卡晚於 startUntil
 * 算遲到;應下班 = clamp(上班卡, startFrom, startUntil) + workMinutes + 午休重疊,早於它下班算早退。
 */
export function flexShiftDef(rules: RuleConfig, date?: string): ShiftDef | null {
  const flex = resolveFlexWindow(rules, date);
  if (!flex) return null;
  const lunch = resolveDefaultLunch(rules);
  return { start: flex.startFrom, end: "23:59", breakMinutes: lunch.minutes, breakStart: lunch.start, flex };
}

/**
 * 結算一天。
 * @param punches 一個 in/out 對,或多段 (含中離)。
 * @param shift   班別 (start/end 'HH:MM'、breakMinutes、選填 breakStart)。
 * @param rules   RuleConfig (取 night.window、payroll.dailyRegularHours、
 *                overtime.rounding / mealBreak / rules[].minChargeHours)。
 * @param ctx     該日屬性 (date + dayType + 選填 regularMinutes / leaveIntervals /
 *                punchedBreaks)。
 */
export function computeAttendanceDay(
  punches: PunchPair | PunchPair[],
  shift: ShiftDef,
  rules: RuleConfig,
  ctx: DayContext,
): AttendanceDay {
  const intervals = normalizePairs(punches);
  if (intervals.length === 0) {
    return {
      date: ctx.date,
      workedMinutes: 0,
      lateMinutes: 0,
      earlyLeaveMinutes: 0,
      overtimeMinutes: 0,
      overtimeMinutesComputed: 0,
      nightMinutes: 0,
      dayType: ctx.dayType,
    };
  }

  // 班表投影的基準日 = 最早一段 inAt 的當天。
  const earliestIn = Math.min(...intervals.map((iv) => iv.start));
  const dayBase = startOfLocalDay(earliestIn);
  // 遲到以「整分鐘」比較 (業主 2026-10-11:10:00:59 不算遲到):上班卡的秒數捨去。
  const arrivalMinuteMs = Math.floor(earliestIn / MS_PER_MIN) * MS_PER_MIN;

  // 彈性上班 (未排班的工作日):startFrom 之前的打卡不算工時 → 把各段裁到 startFrom 之後。
  const flex = shift.flex ?? null;
  const flexFromMs = flex ? dayBase + hhmmToMinutes(flex.startFrom) * MS_PER_MIN : null;
  // 時薪制員工 + attendance.hourlyIgnoreFlexStartCutoff (2026-12-11):startFrom 前的打卡照實計入工時
  // (午休照扣;遲到/早退的基準不變)。只看 ctx.hourlyPay,月薪/日薪員工不受影響。
  const keepEarlyPunches = ctx.hourlyPay === true && resolveHourlyIgnoreFlexStartCutoff(rules);
  const workIntervals: Interval[] =
    flexFromMs === null || keepEarlyPunches
      ? intervals
      : intervals.map((iv) => ({ start: Math.max(iv.start, flexFromMs), end: Math.max(iv.end, flexFromMs) }));

  // 午休區間 (lunch-window.ts 的單一規則) 投影到基準日。
  const lunch = lunchWindowOf(shift);
  const lunchIv: Interval | null = lunch
    ? { start: dayBase + lunch.start * MS_PER_MIN, end: dayBase + lunch.end * MS_PER_MIN }
    : null;
  const explicitLunch = lunch !== null && lunch.source !== "legacy";

  // 工時 = 在班總分鐘 (各段相加) − 午休。
  //   • 明確的午休 (規則 1、2):扣「在班區間與午休的重疊」。打卡的休息段已從 punches 切掉,
  //     重疊只算到仍在班的部分,不會重複扣 (12:00–12:40 打了休息卡 → 再扣 12:40–13:00;
  //     15:00–15:10 打了休息卡 → 午休照扣 60)。
  //   • 舊推算 (規則 3):維持固定扣 breakMinutes;當天有打卡的休息段 → 已切掉,不再扣。
  const grossMinutes =
    workIntervals.reduce((acc, iv) => acc + (iv.end - iv.start) / MS_PER_MIN, 0);
  let breakDeduct: number;
  if (explicitLunch && lunchIv && ctx.hourlyPay === true && resolveHourlyLunchDeductMode(rules) === "full_span_only") {
    // 時薪制 + attendance.hourlyLunchDeductMode='full_span_only' (2026-12-11,對齊時薪 Excel):以「最早上班～最晚下班」
    // 判斷是否跨過整段午休 (驗收 B #1:中午拆兩段打卡也算跨過)。跨過 → 照重疊法扣 (已不在班的空檔不再扣,
    // 合起來 = 整段午休);沒跨過 (例 12:07 下班、或 12:30 才到班) → 不扣。
    const spanStart = Math.min(...workIntervals.map((iv) => iv.start));
    const spanEnd = Math.max(...workIntervals.map((iv) => iv.end));
    const coversLunch = spanStart <= lunchIv.start && spanEnd >= lunchIv.end;
    breakDeduct = coversLunch
      ? workIntervals.reduce(
          (acc, iv) => acc + Math.max(0, Math.min(iv.end, lunchIv.end) - Math.max(iv.start, lunchIv.start)),
          0,
        ) / MS_PER_MIN
      : 0;
  } else if (explicitLunch && lunchIv) {
    breakDeduct =
      workIntervals.reduce(
        (acc, iv) => acc + Math.max(0, Math.min(iv.end, lunchIv.end) - Math.max(iv.start, lunchIv.start)),
        0,
      ) / MS_PER_MIN;
  } else {
    breakDeduct = ctx.punchedBreaks ? 0 : shift.breakMinutes;
  }
  const workedBeforeOffDayBreak = Math.max(0, Math.round(grossMinutes - breakDeduct));

  // 假日出勤連續工作滿 4 小時後休息 30 分 (attendance.offDayBreak,預設 2027-01-01 起;之前的日期 rule = null,算式不變)。
  // 只看例假／休息日／國定假日:特休出勤 (ptoWork 的工作日) 有班別午休,不套。已扣過的不重複:明確的午休「真的有扣」才當作空檔
  // (時薪制 full_span_only 沒跨過整段午休就沒扣午休,那段是工時,照樣計入連續工作);
  // 舊推算午休 (固定扣 breakMinutes、沒有位置) 與晚餐 (在加班管線扣) 直接抵掉。
  // 國定假日「做 1 給 8」的保底在 applyOvertimePipeline (扣完之後) 套,加發一日工資不受影響。
  const offDayRule = ctx.dayType === "workday" ? null : resolveOffDayBreak(rules, ctx.date);
  let offDayBreakMinutes = 0;
  let workedMinutes = workedBeforeOffDayBreak;
  if (offDayRule) {
    const required = Math.max(
      0,
      offDayBreakDeduction(workIntervals, explicitLunch && lunchIv && breakDeduct > 0 ? [lunchIv] : [], offDayRule) -
        (explicitLunch ? 0 : breakDeduct),
    );
    const regular = ctx.regularMinutes != null && ctx.regularMinutes >= 0 ? Math.round(ctx.regularMinutes) : rules.payroll.dailyRegularHours * 60;
    const mealOf = (worked: number) =>
      overtimeMealDeductionMinutes(worked, rules, ctx.dayType, regular, { dinnerTaken: ctx.dinnerTaken, ptoWork: ctx.ptoWork });
    const meal = mealOf(workedBeforeOffDayBreak);
    // 先不取整:打卡有秒數時,工時與扣除各自四捨五入會差 1 分,晚走幾秒反而少 1 分。
    const workedAfter = (deduct: number) => Math.max(0, Math.round(grossMinutes - breakDeduct - deduct));
    workedMinutes = workedAfter(Math.max(0, required - meal));
    // 先扣休息會讓延長工時掉到晚餐門檻以下、晚餐就不扣了 → 改由休息全額扣 (兩者合計仍是應休的分鐘)。
    if (required > meal && mealOf(workedMinutes) < meal) workedMinutes = workedAfter(required);
    offDayBreakMinutes = workedBeforeOffDayBreak - workedMinutes;
  }

  // 遲到/早退「免計」的時段:已核准請假,加上午休——明確的午休一律免計;舊推算的
  // 午休只在它跟某段請假相接 (或重疊) 時才用,銜接「請假 → 午休 → 到班」;沒有相接的
  // 請假 (或根本沒請假) 時維持照字面。相接容忍 1 分鐘:推算窗起點可能有小數分鐘
  // (13:00–20:05 → 16:02:30),前端的請假起訖四捨五入到整分。
  const leaveIvs = normalizeLeaveIntervals(ctx.leaveIntervals);
  const excused: Interval[] = [...leaveIvs];
  const legacyBridged =
    lunchIv !== null &&
    !explicitLunch &&
    leaveIvs.some((l) => l.start <= lunchIv.end + MS_PER_MIN && l.end >= lunchIv.start - MS_PER_MIN);
  if (lunchIv && (explicitLunch || legacyBridged)) excused.push(lunchIv);

  // 遲到/早退的基準:
  //   • 班別:應上班 = 班表 start、應下班 = 班表 end (投影到基準日;跨日班 end < start 投影到隔天)。
  //   • 彈性:應上班 = startUntil (晚於它才算遲到);應下班 = clamp(上班卡, startFrom, startUntil)
  //     + workMinutes,中間碰到午休就往後延 (09:00 到 → 18:00、10:00 到 → 19:00、07:30 到 → 17:00)。
  const latestOut = Math.max(...intervals.map((iv) => iv.end));
  let expectedStartMs: number;
  let expectedEndMs: number;
  if (flex) {
    const fromMs = dayBase + hhmmToMinutes(flex.startFrom) * MS_PER_MIN;
    const untilMs = dayBase + hhmmToMinutes(flex.startUntil) * MS_PER_MIN;
    // 上班卡前若有已核准請假 (連同相接的午休) 一路接到上班卡,這天從請假開始就算「上班了」:
    // 上午請 09:00–12:00、13:00 到 (午休 12:00–13:00 接上請假) → 視為 09:00 起 → 應下班 18:00
    // (不會被算早退);舊版上午單 09:00–14:00、14:00 到同理。
    let anchorMs = arrivalMinuteMs;
    for (let moved = true; moved; ) {
      moved = false;
      for (const iv of excused) {
        if (iv.start < anchorMs && iv.end >= anchorMs) {
          anchorMs = iv.start;
          moved = true;
        }
      }
    }
    // hourlyIgnoreFlexStartCutoff (startFrom 前打卡照實計入) 時,應下班也從實際上班時間往後推,
    // 早到早走不判早退 (驗收 B #2:05:30–14:30 不是早退)。
    const startMs = Math.min(keepEarlyPunches ? anchorMs : Math.max(anchorMs, fromMs), untilMs);
    let endMs = startMs + flex.workMinutes * MS_PER_MIN;
    if (explicitLunch && lunchIv && startMs < lunchIv.end && endMs > lunchIv.start) {
      endMs += lunchIv.end - Math.max(startMs, lunchIv.start);
    }
    expectedStartMs = untilMs;
    expectedEndMs = endMs;
  } else {
    const shiftStartMin = hhmmToMinutes(shift.start);
    const shiftEndMin = hhmmToMinutes(shift.end);
    expectedStartMs = dayBase + shiftStartMin * MS_PER_MIN;
    expectedEndMs =
      dayBase + (shiftEndMin < shiftStartMin ? shiftEndMin + MIN_PER_DAY : shiftEndMin) * MS_PER_MIN;
  }

  // 遲到:應上班到第一次上班卡 (捨去秒數) 之間,扣掉免計時段。
  const lateMinutes = Math.round(uncoveredMs(expectedStartMs, arrivalMinuteMs, excused) / MS_PER_MIN);

  // 早退:最晚一段 outAt 到應下班之間,扣掉免計時段。休息日/例假/固定假/特休出勤沒有「應到班到幾點」→ 0。
  const flags: OvertimeDayFlags = { dinnerTaken: ctx.dinnerTaken, ptoWork: ctx.ptoWork };
  const weekdayLike = isWeekdayLike(ctx.dayType, flags);
  const earlyLeaveMinutes =
    weekdayLike
      ? Math.round(uncoveredMs(latestOut, expectedEndMs, excused) / MS_PER_MIN)
      : 0;

  // 加班:平日 = 超過「正常工時」的部分;例假/固定假 = 全部工時。正常工時預設是
  // payroll.dailyRegularHours (法定 8 小時);W9 的 basis='shift' 由呼叫端把該日
  // 班表淨工時放進 ctx.regularMinutes。這是 raw 值,再走 用餐扣除 → 取整 →
  // 最低分鐘 → 保底 的管線 (同一個 regularMinutes 也要傳給管線,否則兩段基準不一致)。
  const regularMinutes =
    ctx.regularMinutes != null && ctx.regularMinutes >= 0
      ? Math.round(ctx.regularMinutes)
      : rules.payroll.dailyRegularHours * 60;
  const rawOvertimeMinutes = weekdayLike
    ? Math.max(0, workedMinutes - regularMinutes)
    : workedMinutes;
  const overtimeMinutes = applyOvertimePipeline(
    rawOvertimeMinutes,
    rules,
    ctx.dayType,
    regularMinutes,
    flags,
  );

  // 夜間:工作區間與 night.window 的重疊,再上限到實際工時(避免把休息算進
  // 夜間;當整班都在夜間視窗時,休息分鐘自然從夜間時數扣除)。
  const rawNight = nightOverlapMinutes(
    workIntervals,
    rules.night.window.from,
    rules.night.window.to,
  );
  const nightMinutes = Math.min(rawNight, workedMinutes);

  return {
    date: ctx.date,
    workedMinutes,
    lateMinutes,
    earlyLeaveMinutes,
    overtimeMinutes,
    // 稽核用:引擎輸出時恆等於 overtimeMinutes,人工覆寫後才會分岔。
    overtimeMinutesComputed: overtimeMinutes,
    nightMinutes,
    dayType: ctx.dayType,
    ...(ctx.ptoWork ? { ptoWork: true } : {}),
    ...(ctx.dayType === "regular_leave" && overtimeMinutes > 0 ? { compDayOwed: 1 } : {}),
    ...(offDayBreakMinutes > 0 ? { offDayBreakMinutes } : {}),
  };
}
