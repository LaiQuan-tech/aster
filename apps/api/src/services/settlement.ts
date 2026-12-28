import {
  computeAttendanceDay,
  flexShiftDef,
  hourlyAttendanceOptionsEnabled,
  excelCalcAppliesToMethod,
  resolveExcelCalcAppliesTo,
  hhmmToMinutesOrNull,
  lunchWindowOf,
  overtimeMealDeductionMinutes,
  resolveDefaultLunch,
  resolveOvertimeMealBreak,
  resolveOvertimeBasis,
  resolveOvertimeDailyCapMinutes,
  unscheduledShiftDef,
  type DayType,
  type ShiftDef,
  type TimeInterval,
} from "@hr/rules"
import { selectAllPages } from "../lib/select-all-pages.js"
import { early } from "../lib/parallel.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { logger } from "../lib/logger.js"
import {
  addDaysKey,
  dayWindowUtc,
  localDateKey,
  localParts,
  todayKey,
  toNaiveLocal,
  zonedTimeToUtc,
  type DateKey,
} from "../lib/tz.js"
import { columnsExist, isMissingColumnError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { dayTypeForDayMemoKey, loadDayTypeResolver } from "./day-type.js"
import { requestMemo } from "../lib/request-context.js"
import { loadRuleConfigFor } from "./payroll-inputs.js"
import { assertDateRangeOpen } from "./period-lock.js"
import { isFullDayPto } from "./pto-work-day.js"
import { compDayOf, compUsableByDate, naiveToUtcIso, workSpansOf, type CompDay, type WorkSpan } from "./ot-workdate.js"
import type { CompReconcileWarning } from "./ledger.js"
import { loadShiftResolver } from "./employee-shifts.js"
import {
  earlyMorningMinutesOfPairs,
  earlyMorningOvertimeMinutesOfPairs,
  fixedBreakWindowOf,
  overtimeIntervalsOfPairs,
  loadEmployeeFeatures,
  loadEmployeeFeaturesMap,
  rulesForEmployee,
} from "./employee-features.js"
import { specialDayLabel } from "./special-leave-days.js"
import { coveredMinutesOn, loadApprovedAbsences } from "./absence-cover.js"
import { leaveRequestsHaveStatutorySplit, splitMinutesByDate, takeSplitMinutes } from "./statutory-split-record.js"
import { dinnerPunchByDate, effectiveDinnerTaken, pairPunchesTz, type PairedDay } from "./punch-pairing.js"

/**
 * Worktime settlement — the glue that wires the @hr/rules engine to real data.
 *
 * For a tenant + date range (+ optional single employee) it gathers, per
 * employee per work_date that has any punch, schedule or approved leave:
 *   • that day's punches paired into in/out segments (cross-midnight pairs
 *     belong to the 'in' day; punched break pairs are cut out of worked time,
 *     outing pairs count as worked time since 2026-11-09),
 *   • the employee's schedule → shift (start/end/break) for the day,
 *   • the day's type (services/day-type.ts：tenant_calendar_days 優先，沒有列＝依例假／休息日星期設定，
 *     員工個人設定優先；預設週日例假、週六休息日),
 *   • approved leave minutes sliced onto that local day (by leave-type code),
 *     plus the leave's time windows on that day (2026-10-11：已核准請假覆蓋的時段
 *     不算遲到／早退——引擎的 ctx.leaveIntervals；pending 不抵),
 *   • approved 在家工作（kind='wfh'）單覆蓋到的日子（M2：沒打卡的那天仍以班表
 *     淨工時認列出勤，遲到/早退歸零，anomaly.flags.wfh 留痕），
 *   • the rule_config version in effect for the settled month (falling back to
 *     the default template),
 * then calls computeAttendanceDay and upserts the result into attendance_days.
 *
 * Business clock = the tenant's timezone (tenants.timezone, default
 * Asia/Taipei). Every "day" here — the punch window, work_date, the shift's
 * HH:MM projection, leave slicing — is that timezone's calendar day. Punches
 * stay stored as UTC instants; lib/tz.ts does the conversion.
 *
 * Idempotent: the (tenant_id, employee_id, work_date) unique index means a
 * re-run updates the existing settled row rather than duplicating it.
 *
 * Schema tolerance: until packages/db migration 0038 is applied the P0
 * columns/tables may be absent on the live DB; each such read/write degrades
 * (see lib/schema-compat.ts) so settlement keeps producing the pre-P0 columns.
 */

const dateRe = /^\d{4}-\d{2}-\d{2}$/
const MS_PER_MIN = 60_000

// 午休（2026-10-11 業主決定「做滿 8 小時不含午休 1 小時」）：
//   • 有排班 → 班別自己的午休（@hr/rules lunch-window：break_start → 涵蓋 12:00 → 舊推算）。
//   • 沒排班的工作日 → @hr/rules unscheduledShiftDef(rules, "workday")：整天 00:00–23:59、午休＝
//     租戶預設（attendance.defaultLunch，預設 12:00 起 60 分），工時扣「在班區間與午休的重疊」——
//     09:00–18:00 ＝ 8 小時、加班 0（以前這裡休息 0 分，會記成 9 小時、加班 60 分）。
//     遲到／早退對它沒有意義，下面一律歸零。
//   • 兼職不排班（isUnscheduledPartTime）→ 不扣預設午休，照實際打卡段（多組上下班卡／休息卡）算
//     （unscheduledFallbackShift，2026-11-09）。
//   • 沒排班的例假日／國定假日（加班）→ 不扣午休，在班多久算多久（業主 2026-10-11 確認，與 6 月 Excel
//     一致）。
//   • 沒排班的**工作日** → 彈性上班（@hr/rules flexShiftDef，attendance.flex，預設 08:00–10:00、
//     480 分、2026-10-12 起生效，2026-10-11 業主拍板）：08:00 前不算工時、10:00 後到算遲到、應下班＝
//     clamp(上班卡, 08:00, 10:00)＋8 小時＋午休重疊。這種日子的遲到／早退照算（不歸零）。例假日／國定
//     假日沒有應上下班時間、生效日之前的日子也沒有這條規則，都不套彈性（重算舊月份不會冒出遲到）。

interface PunchRow {
  employee_id: string
  type: string
  punch_at: string
  /** 下班卡的晚餐勾選（migration 0070；未套 → 不撈、undefined）。 */
  dinner_taken?: boolean | null
}

/** 特休的假別代碼（leave_types.code；annual-leave.ts 年度給假用同一個）。 */
const PTO_LEAVE_CODE = "annual"

interface LeaveRequestRow {
  id: string
  employee_id: string
  leave_type_id: string | null
  start_at: string
  end_at: string
  hours: string | number | null
  segments: Array<{ date?: string; startTime?: string; endTime?: string; hours?: number }> | null
  statutory_split?: unknown
}

interface LeaveTypeRow {
  id: string
  code: string
  paid: boolean
  deduct_rate?: string | number | null
}

export interface SettleInput {
  tenantId: string
  from: string
  to: string
  employeeId?: string
  /**
   * 特殊假日殘留清理（clearStaleSpecialDays）：區間內有特殊假日時一律跑；沒有時只在 true（剛刪除／移出特殊假日）才跑，
   * 平常的每日結算不多一次整月查詢。
   */
  specialCleanup?: boolean
}

export interface SettleResult {
  settled: number
  /** 特休出勤日補休帳對帳（ledger.reconcilePtoWorkCompTime）：凍結沒動帳、餘額為負、或對帳失敗。沒有就不帶。 */
  compTimeWarnings?: CompReconcileWarning[]
  /** compTimeWarnings 的中文說明（給畫面直接顯示）。沒有就不帶。 */
  warnings?: string[]
}

/** Leave minutes on one (employee, day) split by leave-type code. */
interface DayLeave {
  total: number
  breakdown: Record<string, number>
}

function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number)
  return h * 60 + m
}

/**
 * The [start, end) UTC instants of a shift projected onto local day `date`
 * (end < start → crosses midnight), plus its net work minutes (span − break).
 */
function shiftWindowUtc(
  date: DateKey,
  shift: ShiftDef,
  tz: string,
): { start: number; end: number; workMinutes: number } {
  const startMin = hhmmToMinutes(shift.start)
  const endMin = hhmmToMinutes(shift.end)
  const endDate = endMin < startMin ? addDaysKey(date, 1) : date
  const start = zonedTimeToUtc(date, Math.floor(startMin / 60), startMin % 60, tz).getTime()
  const end = zonedTimeToUtc(endDate, Math.floor(endMin / 60), endMin % 60, tz).getTime()
  const span = Math.max(0, Math.round((end - start) / MS_PER_MIN))
  return { start, end, workMinutes: Math.max(0, span - shift.breakMinutes) }
}

/**
 * 某一天「確定的正常上班時段」UTC 區間（2026-12-16 驗收 X2／Y1；加班單不可蓋到、加班段先從時段外取）。
 * 與結算同一個來源（pickDayShift 的輸入）：
 *   • 例假日／國定假日／休息日（dayType ≠ workday）、特殊假日、兼職不排班 → null（那天本來就沒有正常上班時段）；
 *   • 有排班（含個人預設班別）→ 班表起訖；
 *   • 沒排班的工作日走彈性上班 → 核心時段＝[最晚上班 startUntil, 最早下班 startFrom＋工時＋午休]
 *     （例 08:00–10:00、8h、午休 60 → 10:00–17:00），不會誤擋早到早走的人下班後的加班；
 *   • 彈性關閉、沒有班表 → null（沒有確定的正常時段）。
 * Y1：扣掉當天的請假時段 `leaves`（呼叫端給：送出／核准檢查含簽核中的假，結算只有已核准的假）；請假分鐘達到當天
 * 正常工時（整天特休／整天請假）＝沒有正常上班時段 → null。扣完沒剩 → null。
 */
export function normalWorkWindowUtc(
  date: DateKey,
  ctx: {
    dayType: DayType
    scheduledShift: ShiftDef | null
    flexShift: ShiftDef | null
    special: boolean
    unscheduledPartTime: boolean
    leaves?: ReadonlyArray<[number, number]>
  },
  tz: string,
): Array<[number, number]> | null {
  if (ctx.dayType !== "workday" || ctx.special || ctx.unscheduledPartTime) return null
  let window: [number, number] | null = null
  let workMinutes = 0
  if (ctx.scheduledShift) {
    const w = shiftWindowUtc(date, ctx.scheduledShift, tz)
    if (w.end > w.start) window = [w.start, w.end]
    workMinutes = w.workMinutes
  } else {
    const flex = ctx.flexShift?.flex
    if (!flex) return null
    const latestStart = hhmmToMinutes(flex.startUntil)
    const earliestEnd = hhmmToMinutes(flex.startFrom) + flex.workMinutes + (ctx.flexShift?.breakMinutes ?? 0)
    if (earliestEnd > latestStart) {
      window = [zonedTimeToUtc(date, 0, latestStart, tz).getTime(), zonedTimeToUtc(date, 0, earliestEnd, tz).getTime()]
    }
    workMinutes = flex.workMinutes
  }
  if (!window) return null
  const leaves = (ctx.leaves ?? []).filter(([a, b]) => b > a)
  const leaveMinutes = leaves.reduce((acc, [a, b]) => acc + (b - a) / MS_PER_MIN, 0)
  if (workMinutes > 0 && leaveMinutes >= workMinutes) return null
  let parts: Array<[number, number]> = [window]
  for (const [ls, le] of leaves) {
    parts = parts.flatMap(([x, y]): Array<[number, number]> => {
      if (le <= x || ls >= y) return [[x, y]]
      const out: Array<[number, number]> = []
      if (ls > x) out.push([x, ls])
      if (le < y) out.push([le, y])
      return out
    })
  }
  return parts.length > 0 ? parts : null
}

/**
 * 班別的**明確**午休（@hr/rules lunch-window 規則 1、2：break_start／涵蓋 12:00）投影到本地日
 * `date` 的 UTC [start, end)。舊推算（規則 3：午班、夜班…）或沒有午休 → null——那類班別的
 * 請假切片維持舊行為（不扣午休，封頂在班表淨工時）。
 */
function explicitLunchUtc(date: DateKey, shift: ShiftDef, tz: string): { start: number; end: number } | null {
  const lunch = lunchWindowOf(shift)
  if (!lunch || lunch.source === "legacy") return null
  // lunch.start／end 是「自 date 00:00 起的分鐘」（跨日 +1440）；Date.UTC 會把超過的分鐘進位到隔日。
  return {
    start: zonedTimeToUtc(date, 0, lunch.start, tz).getTime(),
    end: zonedTimeToUtc(date, 0, lunch.end, tz).getTime(),
  }
}

/** [startMs, endMs) 與午休 `lunch` 重疊的分鐘（lunch 為 null → 0）。 */
function lunchOverlapMinutes(startMs: number, endMs: number, lunch: { start: number; end: number } | null): number {
  if (!lunch) return 0
  return Math.max(0, Math.min(endMs, lunch.end) - Math.max(startMs, lunch.start)) / MS_PER_MIN
}

/**
 * Slice one approved leave request into minutes per local day. Precedence:
 *   1. `segments` (多段) — each row is already a local day.
 *   2. single-day request — its declared `hours` (what the filer asked for);
 *      without `hours`, the overlap with that day's shift window.
 *   3. multi-day request — per day, the overlap with that day's shift window;
 *      a day with no scheduled shift counts as a full regular day when the
 *      leave covers it, and 0 on rest days / fixed holidays.
 * 多日單有填 `hours` 時（2026-12-28）：合計一定等於 hours（扣額度也是用 hours），見 distributeLeaveMinutes。
 * 以前不看 hours，沒排班的首尾日各算滿 8 小時，扣薪會比請假時數多。沒填 hours 才純看重疊。
 *
 * 午休（2026-10-11）：2、3 用「重疊」推分鐘時，扣掉與午休的重疊——有排班看班別的明確
 * 午休（explicitLunchUtc），沒排班的工作日看 `ctx.defaultLunch`（租戶預設，12:00 起 60 分；
 * 沒排班的例假日／國定假日不扣，與結算一致）。
 * 例：日班單日 09:00–14:00、沒填 hours → 300 − 60 ＝ 240。segments（前端 leave-hours
 * 已算好 hours）不受影響。`defaultLunch` 省略＝沒排班的日子不扣（舊行為）。
 */
function sliceLeave(
  req: LeaveRequestRow,
  ctx: {
    tz: string
    from: DateKey
    to: DateKey
    regularMinutes: number
    shiftFor: (employeeId: string, date: DateKey) => ShiftDef | null
    dayTypeFor: (date: DateKey) => DayType
    defaultLunch?: { start: string; minutes: number }
  },
): Array<{ date: DateKey; minutes: number }> {
  const out: Array<{ date: DateKey; minutes: number }> = []
  const inRange = (d: DateKey) => d >= ctx.from && d <= ctx.to
  // 沒排班那天的午休（UTC）：租戶預設午休投影到該日。
  const defaultLunchUtc = (d: DateKey): { start: number; end: number } | null => {
    const lunch = ctx.defaultLunch
    const startMin = lunch ? hhmmToMinutesOrNull(lunch.start) : null
    if (!lunch || startMin == null || !(lunch.minutes > 0)) return null
    return {
      start: zonedTimeToUtc(d, 0, startMin, ctx.tz).getTime(),
      end: zonedTimeToUtc(d, 0, startMin + lunch.minutes, ctx.tz).getTime(),
    }
  }

  if (Array.isArray(req.segments) && req.segments.length > 0) {
    for (const seg of req.segments) {
      if (!seg || typeof seg.date !== "string" || !dateRe.test(seg.date) || !inRange(seg.date)) continue
      let minutes = 0
      if (typeof seg.hours === "number" && seg.hours > 0) {
        minutes = Math.round(seg.hours * 60)
      } else if (typeof seg.startTime === "string" && typeof seg.endTime === "string") {
        minutes = Math.max(0, hhmmToMinutes(seg.endTime) - hhmmToMinutes(seg.startTime))
      }
      if (minutes > 0) out.push({ date: seg.date, minutes })
    }
    return out
  }

  const startMs = new Date(req.start_at).getTime()
  const endMs = new Date(req.end_at).getTime()
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return out
  const firstDay = localDateKey(req.start_at, ctx.tz)
  const lastDay = localDateKey(req.end_at, ctx.tz)
  const hours = req.hours != null ? Number(req.hours) : NaN

  if (firstDay === lastDay) {
    if (!inRange(firstDay)) return out
    let minutes: number
    if (Number.isFinite(hours) && hours > 0) {
      minutes = Math.round(hours * 60)
    } else {
      const shift = ctx.shiftFor(req.employee_id, firstDay)
      if (shift) {
        const w = shiftWindowUtc(firstDay, shift, ctx.tz)
        const lo = Math.max(startMs, w.start)
        const hi = Math.min(endMs, w.end)
        const overlap = Math.max(0, hi - lo) / MS_PER_MIN
        const lunch = hi > lo ? lunchOverlapMinutes(lo, hi, explicitLunchUtc(firstDay, shift, ctx.tz)) : 0
        minutes = Math.min(w.workMinutes, Math.round(overlap - lunch))
      } else {
        // 沒排班：工作日扣預設午休重疊；例假日／國定假日不扣（與結算一致）。
        const lunch =
          ctx.dayTypeFor(firstDay) === "workday" ? lunchOverlapMinutes(startMs, endMs, defaultLunchUtc(firstDay)) : 0
        minutes = Math.min(ctx.regularMinutes, Math.round((endMs - startMs) / MS_PER_MIN - lunch))
      }
    }
    if (minutes > 0) out.push({ date: firstDay, minutes })
    return out
  }

  // 有填時數：要看整張單的每一天才分得準（這次只結算其中幾天也一樣），最後才留下範圍內的日子。
  const byHours = Number.isFinite(hours) && hours > 0
  const days: Array<{ date: DateKey; max: number; likely: number }> = []
  for (let d = firstDay; d <= lastDay; d = addDaysKey(d, 1)) {
    if (!byHours && !inRange(d)) continue
    const shift = ctx.shiftFor(req.employee_id, d)
    let minutes = 0
    let likely: number | null = null
    if (shift) {
      const w = shiftWindowUtc(d, shift, ctx.tz)
      const lo = Math.max(startMs, w.start)
      const hi = Math.min(endMs, w.end)
      const overlap = Math.max(0, hi - lo)
      if (overlap >= w.end - w.start) {
        minutes = w.workMinutes
      } else {
        const lunch = hi > lo ? lunchOverlapMinutes(lo, hi, explicitLunchUtc(d, shift, ctx.tz)) : 0
        minutes = Math.min(w.workMinutes, Math.round(overlap / MS_PER_MIN - lunch))
      }
    } else if (ctx.dayTypeFor(d) === "workday") {
      const day = dayWindowUtc(d, ctx.tz)
      const dayStart = new Date(day.startIso).getTime()
      const dayEnd = new Date(day.endIso).getTime()
      const lo = Math.max(startMs, dayStart)
      const hi = Math.min(endMs, dayEnd)
      const overlap = Math.max(0, hi - lo)
      if (overlap >= dayEnd - dayStart) {
        minutes = ctx.regularMinutes
      } else {
        const lunch = hi > lo ? lunchOverlapMinutes(lo, hi, defaultLunchUtc(d)) : 0
        minutes = Math.min(ctx.regularMinutes, Math.round(overlap / MS_PER_MIN - lunch))
        if (byHours) likely = nominalWorkMinutes(d, lo, hi, ctx)
      }
    }
    days.push({ date: d, max: Math.max(0, minutes), likely: Math.min(Math.max(0, minutes), likely ?? minutes) })
  }
  const minutesByDay = byHours ? distributeLeaveMinutes(days, Math.round(hours * 60)) : days.map((d) => d.max)
  days.forEach((d, i) => {
    if (inRange(d.date) && minutesByDay[i]! > 0) out.push({ date: d.date, minutes: minutesByDay[i]! })
  })
  return out
}

/** 沒排班的首日／末日，請假時段落在一般上班時間（09:00 起、含午休、滿正常工時）內的分鐘；只用來決定 hours 怎麼分到各天。 */
function nominalWorkMinutes(
  date: DateKey,
  lo: number,
  hi: number,
  ctx: { tz: string; regularMinutes: number; defaultLunch?: { start: string; minutes: number } },
): number {
  const nine = 9 * 60
  const lunchStart = ctx.defaultLunch ? hhmmToMinutesOrNull(ctx.defaultLunch.start) : null
  const lunchLen = lunchStart != null ? Math.max(0, ctx.defaultLunch!.minutes) : 0
  const start = zonedTimeToUtc(date, 0, nine, ctx.tz).getTime()
  const from = Math.max(lo, start)
  const to = Math.min(hi, start + (ctx.regularMinutes + lunchLen) * MS_PER_MIN)
  if (to <= from) return 0
  const lunch =
    lunchStart != null && lunchLen > 0
      ? lunchOverlapMinutes(from, to, {
          start: zonedTimeToUtc(date, 0, lunchStart, ctx.tz).getTime(),
          end: zonedTimeToUtc(date, 0, lunchStart + lunchLen, ctx.tz).getTime(),
        })
      : 0
  return Math.max(0, Math.round((to - from) / MS_PER_MIN - lunch))
}

/**
 * 把多日假單的總分鐘分到各天，合計一定等於 total（純函式）：
 *   1. 依日期先給每天「大概請了多少」（likely：整天＝正常工時，首尾日＝落在上班時間內的部分）
 *   2. 還有剩 → 依日期補到當天上限（max）
 *   3. 仍有剩（hours 比起訖能容納的還多）→ 全放最後一個有上班的日子；都沒有上班日 → 第一天
 *      （與扣額度的 leave-hours-by-date.spreadLeaveHours 同規則）
 */
function distributeLeaveMinutes(days: Array<{ max: number; likely: number }>, total: number): number[] {
  const out = days.map(() => 0)
  let left = total
  for (const cap of ["likely", "max"] as const) {
    days.forEach((d, i) => {
      const add = Math.min(left, Math.max(0, d[cap] - out[i]!))
      out[i]! += add
      left -= add
    })
  }
  if (left > 0 && out.length > 0) {
    const last = days.map((d) => d.max > 0).lastIndexOf(true)
    out[last < 0 ? 0 : last]! += left
  }
  return out
}

/** 有填時數、但沒有逐日時段的假單（舊資料）：sliceLeave 要看整張單的每一天才能分攤。單日單多讀也無妨。 */
const needsWholeSpan = (r: LeaveRequestRow): boolean =>
  !(Array.isArray(r.segments) && r.segments.length > 0) && Number(r.hours) > 0

/** 'HH:MM'（容許 24:00）→ 分鐘；格式不對 → null。 */
function segmentMinutes(value: unknown): number | null {
  return typeof value === "string" ? hhmmToMinutesOrNull(value) : null
}

/**
 * 2026-10-11 請假時段不算遲到／早退：把一張**已核准**的假單攤成「每個本地日被請假覆蓋的時段」
 * （naive local，與 pairPunchesTz 給引擎的 pairs 同一個時鐘），給引擎的 ctx.leaveIntervals。
 *   1. `segments`：每段 date＋startTime／endTime。時間換到「那天班別的座標」——與前端
 *      leave-hours 產生 segments 的算法相同：跨日班（例夜班 22:00–06:00）早於上班時間的時刻
 *      算隔日，所以夜班下半段 {date D, 02:30–06:00} 是 D+1 的 02:30–06:00；結束不晚於開始再 +1 天。
 *      只有時數、沒有起訖的段無從得知覆蓋哪一段 → 不抵（保守，照樣記遲到早退）。
 *   2. 沒有 segments：start_at–end_at 整段，掛到它涵蓋的每個本地日（引擎只取與遲到／早退
 *      區段的交集，整段掛上去不會多抵）。
 * 窗外的日子不收。純函式。
 */
function leaveIntervalsOf(
  req: Pick<LeaveRequestRow, "employee_id" | "start_at" | "end_at" | "segments">,
  ctx: { tz: string; from: DateKey; to: DateKey; shiftFor?: (employeeId: string, date: DateKey) => ShiftDef | null },
): Array<{ date: DateKey; interval: TimeInterval }> {
  const out: Array<{ date: DateKey; interval: TimeInterval }> = []
  const inRange = (d: DateKey) => d >= ctx.from && d <= ctx.to
  const naiveAt = (d: DateKey, minutes: number) => toNaiveLocal(zonedTimeToUtc(d, 0, minutes, ctx.tz), ctx.tz)

  if (Array.isArray(req.segments) && req.segments.length > 0) {
    for (const seg of req.segments) {
      if (!seg || typeof seg.date !== "string" || !dateRe.test(seg.date) || !inRange(seg.date)) continue
      const a = segmentMinutes(seg.startTime)
      const b = segmentMinutes(seg.endTime)
      if (a == null || b == null) continue
      // 那天的班別若跨日，早於上班時間的時刻屬於隔日（同 web leave-hours 的 onShiftAxis）。
      const shift = ctx.shiftFor?.(req.employee_id, seg.date) ?? null
      const shiftStart = shift ? hhmmToMinutesOrNull(shift.start) : null
      const shiftEnd = shift ? hhmmToMinutesOrNull(shift.end) : null
      const crosses = shiftStart != null && shiftEnd != null && shiftEnd <= shiftStart
      const onAxis = (m: number) => (crosses && shiftStart != null && m < shiftStart ? m + 24 * 60 : m)
      const fromMin = onAxis(a)
      let toMin = onAxis(b)
      if (toMin <= fromMin) toMin += 24 * 60
      out.push({ date: seg.date, interval: { from: naiveAt(seg.date, fromMin), to: naiveAt(seg.date, toMin) } })
    }
    return out
  }

  const startMs = new Date(req.start_at).getTime()
  const endMs = new Date(req.end_at).getTime()
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return out
  const interval: TimeInterval = { from: toNaiveLocal(req.start_at, ctx.tz), to: toNaiveLocal(req.end_at, ctx.tz) }
  const lastDay = localDateKey(new Date(endMs - 1), ctx.tz)
  for (let d = localDateKey(req.start_at, ctx.tz); d <= lastDay; d = addDaysKey(d, 1)) {
    if (inRange(d)) out.push({ date: d, interval })
  }
  return out
}

/**
 * M2 在家工作：把一張已核准的 kind='wfh' 單攤成覆蓋到的本地日（與
 * attendance-sheets.loadMonthFacts 的切法一致：end_at 剛好落在當地午夜時算前一天）。
 * 純函式，窗外的日子不收。
 */
function sliceWfhDates(
  req: { start_at: string; end_at: string },
  ctx: { tz: string; from: DateKey; to: DateKey },
): DateKey[] {
  const startMs = new Date(req.start_at).getTime()
  if (!Number.isFinite(startMs)) return []
  const first = localDateKey(req.start_at, ctx.tz)
  const endMs = new Date(req.end_at).getTime() - 1
  const last = localDateKey(new Date(Math.max(Number.isFinite(endMs) ? endMs : startMs, startMs)), ctx.tz)
  const out: DateKey[] = []
  for (let d = first; d <= last; d = addDaysKey(d, 1)) {
    if (d >= ctx.from && d <= ctx.to) out.push(d)
  }
  return out
}

/**
 * W9 加班起算基準：這一天要用哪個「正常工時」當加班門檻。
 *   basis='regularHours'（預設）→ 法定 payroll.dailyRegularHours（8 小時）
 *   basis='shift'              → 該日班表淨工時（span − 班別原始 breakMinutes）；
 *                                 沒有排班就退回法定值。
 * 基準一律用班別原始的 breakMinutes（與當天有沒有打卡休息段、實際扣了多少午休無關）。
 */
function regularMinutesForDay(
  basis: "regularHours" | "shift",
  scheduledShift: ShiftDef | null,
  date: DateKey,
  tz: string,
  fallbackMinutes: number,
): number {
  if (basis !== "shift" || !scheduledShift) return fallbackMinutes
  const net = shiftWindowUtc(date, scheduledShift, tz).workMinutes
  return net > 0 ? net : fallbackMinutes
}

/**
 * M2：在家工作那天「沒有打卡」時要認列多少工時——有排班就用班表淨工時
 * （span − 班別原始 breakMinutes），沒排班（或班表淨工時 0）退回該日的正常工時。
 */
function wfhWorkedMinutes(
  scheduledShift: ShiftDef | null,
  date: DateKey,
  tz: string,
  fallbackMinutes: number,
): number {
  const shiftNet = scheduledShift ? shiftWindowUtc(date, scheduledShift, tz).workMinutes : 0
  return shiftNet > 0 ? shiftNet : fallbackMinutes
}

/**
 * 某天要用哪個「班別」結算：有排班 → 該班；沒排班的工作日 → 彈性上班（attendance.flex 關閉時
 * 退回整天＋預設午休）；例假日／國定假日沒排班 → 整天、不扣午休（沒有應上下班時間）。純函式。
 */
function pickDayShift(
  scheduledShift: ShiftDef | null,
  dayType: DayType,
  flexShift: ShiftDef | null,
  unscheduledShift: ShiftDef,
): ShiftDef {
  if (scheduledShift) return scheduledShift
  if (dayType === "workday" && flexShift) return flexShift
  return unscheduledShift
}

/**
 * 沒排班日子的退回班別（pickDayShift 第 4 參數）。純函式。
 *   • 一般員工：工作日＝整天＋租戶預設午休（工時扣「在班區間與午休的重疊」）；例假日／國定假日＝整天、不扣午休。
 *   • 兼職不排班（employee-shifts.ts isUnscheduledPartTime，2026-11-09 業主）：不論日別都＝整天、不扣預設午休，
 *     工時＝各組上下班卡區間的總和——中午打下班卡、回來再打上班卡，中間空檔本來就不在任何一段裡；
 *     打了休息卡（break_in/out）的時段已由 punch-pairing 從 pairs 切掉（全員一致）；外出卡（outing_in/out）
 *     2026-11-09 起計入工時、不切掉（外出洽公算工時）。
 *     只有一組上下班卡、中間沒打休息卡 → 不扣任何休息。晚餐扣除（applyOvertimePipeline）照舊，不受影響。
 */
function unscheduledFallbackShift(rules: RuleConfigLike, dayType: DayType, unscheduledPartTime: boolean): ShiftDef {
  return unscheduledShiftDef(rules, unscheduledPartTime ? "rest_day" : dayType)
}

export interface ArrivalLateness {
  /** 上班日（租戶時區）。 */
  workDate: DateKey
  /** 遲到分鐘（與結算同一個引擎算：整分鐘比較、扣掉午休與已核准請假）；不適用 → 0。 */
  lateMinutes: number
  /** 應上班的時間 'HH:MM'：彈性＝startUntil（10:00）、有排班／個人預設班別＝班別上班時間；不適用 → null。 */
  threshold: string | null
  /** shift＝有排班或個人預設班別（employee-shifts.ts）；flex＝沒班別的工作日（彈性上班）；none＝沒有應上班時間（例假日、彈性關閉、兼職不排班）。 */
  mode: "shift" | "flex" | "none"
}

/**
 * 打卡當下判斷「這張上班卡遲到幾分」（員工 POST /punch 的遲到理由檢查用）。
 * 與 settleAttendance 用同一條路徑：當天班別（排班＋shifts.break_start）→ 沒排班的工作日走彈性上班 →
 * 已核准請假的時段 → computeAttendanceDay 的 lateMinutes（把這張卡當成當天第一段的上班時間）。
 * 例假日／國定假日沒排班 → mode 'none'、0 分。
 */
export async function lateMinutesForArrival(input: {
  tenantId: string
  employeeId: string
  arrivalAt: string | Date
}): Promise<ArrivalLateness> {
  const { tenantId, employeeId } = input
  const arrivalIso = new Date(input.arrivalAt).toISOString()
  const tz = await getTenantTimezone(tenantId)
  const workDate = localDateKey(arrivalIso, tz)
  // 2026-12-16（稽核 H6）：規則、日別、班別、當天已核准請假四個讀取只依賴 workDate → 一起發出（lib/parallel.ts early），
  // 再照原本的順序 await／判斷：特殊假日、mode 'none' 仍在讀請假之前就回傳（提早發出的請假查詢結果不用、錯誤也不丟）。
  // 規則（rule_configs）與單日日別走請求內 memo（lib/request-context.ts）：同一請求的 punchOvertimeNotice 共用，不重查。
  const rulesP = early(() => loadRuleConfigFor(tenantId, workDate.slice(0, 7)))
  const dayTypesP = early(() =>
    requestMemo(dayTypeForDayMemoKey(tenantId, employeeId, workDate), () =>
      loadDayTypeResolver({ tenantId, from: workDate, to: workDate, employeeIds: [employeeId] }),
    ),
  )
  const resolverP = early(() => loadShiftResolver({ tenantId, from: workDate, to: workDate, employeeIds: [employeeId] }))
  const day = dayWindowUtc(workDate, tz)
  const leaveP = early(() =>
    supabaseAdmin
      .from("leave_requests")
      .select("id, employee_id, leave_type_id, start_at, end_at, hours, segments")
      .eq("tenant_id", tenantId)
      .eq("employee_id", employeeId)
      .eq("kind", "leave")
      .eq("status", "approved")
      .is("deleted_at", null)
      .lt("start_at", day.endIso)
      .gt("end_at", day.startIso),
  )
  const { rules } = await rulesP

  // 日屬性（services/day-type.ts，與結算／月表／缺卡掃描同一支）
  const dayTypes = await dayTypesP
  const dayType: DayType = dayTypes.forDay(employeeId, workDate)
  // 特殊假日（颱風假等，services/special-leave-days.ts）：當天沒有應上班時間 → 不判遲到、不要求遲到說明。
  if (dayTypes.specialFor(employeeId, workDate)) return { workDate, lateMinutes: 0, threshold: null, mode: "none" }

  // 當天班別（services/employee-shifts.ts，與結算／月表／缺卡掃描同一支）：排班（歷史資料）→ 個人預設班別
  // （只限工作日）→ 沒有＝工作日走彈性上班。
  const resolver = await resolverP
  const resolvedShift = resolver.forDay(employeeId, workDate, dayType)
  const scheduledShift = resolvedShift.shift

  // 兼職不排班（employee-shifts.ts isUnscheduledPartTime）：不套彈性上班 → mode 'none'、不判遲到、不要求遲到說明。
  const shift = pickDayShift(
    scheduledShift,
    dayType,
    resolvedShift.unscheduledPartTime ? null : flexShiftDef(rules, workDate),
    unscheduledFallbackShift(rules, dayType, resolvedShift.unscheduledPartTime),
  )
  const mode: ArrivalLateness["mode"] = scheduledShift ? "shift" : shift.flex ? "flex" : "none"
  if (mode === "none") return { workDate, lateMinutes: 0, threshold: null, mode }

  // 已核准請假覆蓋當天的時段
  const { data: leaveData, error: leaveErr } = await leaveP
  if (leaveErr) throw new Error(`lateMinutesForArrival (leave_requests): ${leaveErr.message}`)
  const leaveIntervals: TimeInterval[] = []
  for (const req of (leaveData ?? []) as LeaveRequestRow[]) {
    for (const slice of leaveIntervalsOf(req, {
      tz,
      from: workDate,
      to: workDate,
      shiftFor: () => scheduledShift,
    })) {
      leaveIntervals.push(slice.interval)
    }
  }

  const arrival = toNaiveLocal(arrivalIso, tz)
  const result = computeAttendanceDay([{ inAt: arrival, outAt: arrival }], shift, rules, {
    date: workDate,
    dayType,
    leaveIntervals,
  })
  const threshold = shift.flex ? shift.flex.startUntil : scheduledShift ? normalizeHhmm(scheduledShift.start) : null
  return { workDate, lateMinutes: result.lateMinutes, threshold, mode }
}

export interface OtNormalHoursOverlap {
  /** 重疊到的那一天（租戶時區）。 */
  date: DateKey
  /** 那天正常上班時段 'HH:MM'（租戶時區）。 */
  start: string
  end: string
}

/**
 * 加班單時段是否蓋到正常上班時間（2026-12-16 驗收 X2；送出與每一關核准都檢查）。正常上班時段與結算同一個來源
 * （normalWorkWindowUtc：排班／個人預設班別看班表；沒排班的工作日看公司彈性上班的核心時段 [最晚上班, 最早下班]；
 * 例假日／國定假日／休息日、特殊假日、兼職不排班＝沒有正常時段，不擋）。檢查加班單碰到的每一天與前一天（前一天的
 * 跨夜班會延伸過來）。重疊 → 回第一個重疊的日子與時段；沒有 → null。
 */
export async function otOverlapsNormalHours(input: {
  tenantId: string
  employeeId: string
  startAt: string
  endAt: string
}): Promise<OtNormalHoursOverlap | null> {
  const { tenantId, employeeId } = input
  const s = new Date(input.startAt).getTime()
  const e = new Date(input.endAt).getTime()
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null
  const tz = await getTenantTimezone(tenantId)
  const first = addDaysKey(localDateKey(input.startAt, tz), -1)
  const last = localDateKey(new Date(e - 1), tz)
  const dayTypes = await loadDayTypeResolver({ tenantId, from: first, to: last, employeeIds: [employeeId] })
  const resolver = await loadShiftResolver({ tenantId, from: first, to: last, employeeIds: [employeeId] })
  // Y1：當天已核准與簽核中的請假時段要從正常上班時段扣掉（特休日出勤的加班、請半天假後的加班不誤擋）。
  const { data: leaveRows, error: leaveErr } = await supabaseAdmin
    .from("leave_requests")
    .select("id, employee_id, start_at, end_at, segments")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("kind", "leave")
    .in("status", ["approved", "pending"])
    .is("deleted_at", null)
    .lt("start_at", dayWindowUtc(last, tz).endIso)
    .gt("end_at", dayWindowUtc(first, tz).startIso)
  if (leaveErr) throw new Error(`otOverlapsNormalHours (leave_requests): ${leaveErr.message}`)
  const leavesByDate = new Map<string, Array<[number, number]>>()
  for (const req of (leaveRows ?? []) as Array<Pick<LeaveRequestRow, "employee_id" | "start_at" | "end_at" | "segments">>) {
    for (const { date, interval } of leaveIntervalsOf(req, { tz, from: first, to: last, shiftFor: (emp, dd) => resolver.forDay(emp, dd, dayTypes.forDay(emp, dd)).shift })) {
      const a = new Date(naiveToUtcIso(new Date(interval.from).getTime(), tz)).getTime()
      const b = new Date(naiveToUtcIso(new Date(interval.to).getTime(), tz)).getTime()
      const list = leavesByDate.get(date)
      if (list) list.push([a, b])
      else leavesByDate.set(date, [[a, b]])
    }
  }
  const rulesByPeriod = new Map<string, RuleConfigLike>()
  const hhmm = (ms: number) => {
    const p = localParts(new Date(ms), tz)
    return `${String(p.hh).padStart(2, "0")}:${String(p.mm).padStart(2, "0")}`
  }
  for (let d = first; d <= last; d = addDaysKey(d, 1)) {
    const period = d.slice(0, 7)
    let rules = rulesByPeriod.get(period)
    if (!rules) {
      rules = (await loadRuleConfigFor(tenantId, period)).rules
      rulesByPeriod.set(period, rules)
    }
    const dayType = dayTypes.forDay(employeeId, d)
    const resolved = resolver.forDay(employeeId, d, dayType)
    const w = normalWorkWindowUtc(
      d,
      {
        dayType,
        scheduledShift: resolved.shift,
        flexShift: resolved.unscheduledPartTime ? null : flexShiftDef(rules, d),
        special: !!dayTypes.specialFor(employeeId, d),
        unscheduledPartTime: resolved.unscheduledPartTime,
        leaves: leavesByDate.get(d) ?? [],
      },
      tz,
    )
    for (const part of w ?? []) {
      if (Math.min(e, part[1]) > Math.max(s, part[0])) return { date: d, start: hhmm(part[0]), end: hhmm(part[1]) }
    }
  }
  return null
}

/** 加班時段蓋到正常上班時間的中文錯誤訊息（API 回應 message；前端同一句）。 */
export function otOverlapMessage(o: OtNormalHoursOverlap): string {
  return `加班時段與 ${o.date} 的正常上班時間（${o.start}–${o.end}）重疊，加班只能申請正常上班時間以外的時段，請調整起訖時間`
}

/** GET /punch/today 的晚餐勾選提示（2026-10-17）。 */
export interface DinnerPrompt {
  /** 規則 overtime.mealBreak.mode='opt_in'（有勾才扣）。false → 前端不顯示「今天有用公司晚餐」勾選框。 */
  optIn: boolean
  /** 從這個時刻起打下班卡＝當天有延長工時（勾了晚餐會扣）；null＝不適用（沒有開著的上班卡、規則不是 opt_in、16 小時內都不會有延長工時）。 */
  fromAt: string | null
  /** 那張開著的上班卡所屬的工作日（租戶時區）。 */
  workDate: DateKey | null
}

/** 晚餐提示往後找的上限：上班卡起 16 小時（與跨午夜下班卡的判斷同一個上限，services/punch-carry-over.ts）。 */
const DINNER_PROMPT_HORIZON_MIN = 16 * 60

/**
 * 員工端打卡首頁的晚餐勾選提示：還開著的上班卡（今天的，或跨午夜帶過來的）若在 `fromAt` 之後打下班卡，
 * 當天就有延長工時——這時才顯示「今天有用公司晚餐」勾選框（預設不勾）。
 * 判斷與結算同一條路徑：當天日別、班別（排班／個人預設班別／彈性上班）、加班起算基準，把「現在下班」
 * 丟進 computeAttendanceDay，再用 @hr/rules overtimeMealDeductionMinutes 問「勾了晚餐會不會扣」；
 * 結果對下班時間單調，二分搜尋到分鐘。平日＝超過正常下班即顯示；休息日／國定假日＝超過正常工時才顯示
 * （8 小時內勾了也不扣，見引擎）。已核准請假的時段不在這裡扣（提示用，結算時照實算）。純計算＋三個查詢。
 */
export async function dinnerPromptForOpenShift(input: {
  tenantId: string
  employeeId: string
  /** 今天的打卡（含跨午夜帶過來的上班卡），type／punch_at 即可。 */
  punches: Array<{ type: string; punch_at: string }>
}): Promise<DinnerPrompt> {
  const { tenantId, employeeId } = input
  const work = input.punches
    .filter((p) => p.type === "in" || p.type === "out")
    .sort((a, b) => new Date(a.punch_at).getTime() - new Date(b.punch_at).getTime())
  const last = work[work.length - 1]
  if (!last || last.type !== "in") return { optIn: false, fromAt: null, workDate: null }

  const tz = await getTenantTimezone(tenantId)
  const workDate = localDateKey(last.punch_at, tz)
  const { rules: companyRules } = await loadRuleConfigFor(tenantId, workDate.slice(0, 7))
  const meal = resolveOvertimeMealBreak(companyRules)
  if (!meal || meal.mode !== "opt_in") return { optIn: false, fromAt: null, workDate }
  // 個人加班最低門檻（2026-12-11 驗收 S5）：提示「幾點後勾晚餐會扣」與結算同一份個人規則；讀不到＝照公司規則。
  // 2026-12-26 效能：個人設定、日別、班別、薪資制度互不相依 → 一起發出，照原順序 await。薪資制度只看 rules.payroll，
  // 個人規則（rulesForEmployee）只改 overtime.rounding，所以用公司規則查結果相同。
  const scope = { tenantId, from: workDate, to: workDate, employeeIds: [employeeId] }
  const featuresP = early(() => loadEmployeeFeatures(tenantId, employeeId))
  const dayTypesP = early(() => loadDayTypeResolver(scope))
  const resolverP = early(() => loadShiftResolver(scope))
  const hourlyIdsP = early(() => loadHourlyEmployeeIds(tenantId, companyRules, [employeeId]))
  const rules = rulesForEmployee(await featuresP.catch(() => null), companyRules)

  const dayTypes = await dayTypesP
  const dayType: DayType = dayTypes.forDay(employeeId, workDate)
  const resolver = await resolverP
  const resolvedShift = resolver.forDay(employeeId, workDate, dayType)
  const scheduledShift = resolvedShift.shift
  const shift = pickDayShift(
    scheduledShift,
    dayType,
    resolvedShift.unscheduledPartTime ? null : flexShiftDef(rules, workDate),
    unscheduledFallbackShift(rules, dayType, resolvedShift.unscheduledPartTime),
  )
  const regular = regularMinutesForDay(
    resolveOvertimeBasis(rules),
    scheduledShift,
    workDate,
    tz,
    Math.round(rules.payroll.dailyRegularHours * 60),
  )

  // Excel 出勤口徑（2026-12-11）：與結算同一個判斷（選項沒開＝不查、false）。
  const hourlyPay = (await hourlyIdsP).has(employeeId)
  const inMs = new Date(last.punch_at).getTime()
  const deductsAt = (minutesAfterIn: number): boolean => {
    const outIso = new Date(inMs + minutesAfterIn * 60_000).toISOString()
    const day = pairPunchesTz([...input.punches, { type: "out", punch_at: outIso }], tz).get(workDate)
    if (!day || day.pairs.length === 0) return false
    const result = computeAttendanceDay(day.pairs, shift, rules, {
      date: workDate,
      dayType,
      regularMinutes: regular,
      punchedBreaks: day.breaks.length > 0,
      ...(hourlyPay ? { hourlyPay: true } : {}),
    })
    const raw = dayType === "workday" ? Math.max(0, result.workedMinutes - regular) : result.workedMinutes
    return overtimeMealDeductionMinutes(raw, rules, dayType, regular, { dinnerTaken: true }) > 0
  }
  if (!deductsAt(DINNER_PROMPT_HORIZON_MIN)) return { optIn: true, fromAt: null, workDate }
  let lo = 0
  let hi = DINNER_PROMPT_HORIZON_MIN
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (deductsAt(mid)) hi = mid
    else lo = mid + 1
  }
  return { optIn: true, fromAt: new Date(inMs + lo * 60_000).toISOString(), workDate }
}

/** 'HH:MM:SS' → 'HH:MM'（DB time 欄位會回秒數）。 */
function normalizeHhmm(value: string): string {
  const m = hhmmToMinutesOrNull(value)
  if (m == null) return value
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`
}

/** leave_types of the tenant, id → row (deduct_rate optional until 0038). */
export async function loadLeaveTypes(tenantId: string): Promise<Map<string, LeaveTypeRow>> {
  const map = new Map<string, LeaveTypeRow>()
  const full = await supabaseAdmin
    .from("leave_types")
    .select("id, code, paid, deduct_rate")
    .eq("tenant_id", tenantId)
  let rows: LeaveTypeRow[]
  if (full.error && isMissingColumnError(full.error)) {
    warnSchemaGapOnce("leave_types.deduct_rate", full.error)
    const legacy = await supabaseAdmin.from("leave_types").select("id, code, paid").eq("tenant_id", tenantId)
    if (legacy.error) throw new Error(`loadLeaveTypes: ${legacy.error.message}`)
    rows = (legacy.data ?? []) as LeaveTypeRow[]
  } else if (full.error) {
    throw new Error(`loadLeaveTypes: ${full.error.message}`)
  } else {
    rows = (full.data ?? []) as LeaveTypeRow[]
  }
  for (const row of rows) map.set(row.id, row)
  return map
}

/**
 * Effective deduct rate of a leave type: explicit deduct_rate wins; NULL means
 * derive from `paid` (paid → 0, unpaid → 1). Unknown type → 0 (never deduct
 * pay on a guess).
 */
export function leaveDeductRate(lt: LeaveTypeRow | undefined): number {
  if (!lt) return 0
  if (lt.deduct_rate != null && lt.deduct_rate !== "") {
    const n = Number(lt.deduct_rate)
    if (Number.isFinite(n)) return Math.min(1, Math.max(0, n))
  }
  return lt.paid ? 0 : 1
}

const P0_ATTENDANCE_COLUMNS = ["leave_minutes", "leave_breakdown", "outing_minutes", "early_leave_minutes"] as const

/**
 * 套用 Excel 計算口徑的員工（2026-12-11）。範圍 payroll.excelCalcAppliesTo：'hourly'（省略）＝薪資結構
 * method='hourly'（沒填 method 依租戶 payroll.method）；'all'＝全部員工。只有租戶開了出勤口徑選項
 *（attendance.hourlyLunchDeductMode／hourlyIgnoreFlexStartCutoff）才判斷，沒開＝一律 false、不多查（與改版前相同）。
 */
async function loadHourlyEmployeeIds(
  tenantId: string,
  rules: RuleConfigLike,
  employeeIds?: string[],
): Promise<{ has: (employeeId: string) => boolean }> {
  if (!hourlyAttendanceOptionsEnabled(rules)) return { has: () => false }
  if (resolveExcelCalcAppliesTo(rules) === "all") return { has: () => true }
  const methods = new Map<string, string | null>()
  let q = supabaseAdmin.from("salary_structures").select("employee_id, method").eq("tenant_id", tenantId)
  if (employeeIds && employeeIds.length > 0) q = q.in("employee_id", employeeIds)
  const { data, error } = await q
  if (error) throw new Error(`settlement (salary_structures method): ${error.message}`)
  for (const r of (data ?? []) as Array<{ employee_id: string; method: string | null }>) methods.set(r.employee_id, r.method)
  // 沒有薪資結構（或 method 空白）→ 退回 rules.payroll.method（驗收 2026-12-11 #4：與月表費率區同一口徑）。
  return { has: (id) => excelCalcAppliesToMethod(rules, methods.get(id) ?? rules.payroll.method) }
}

/**
 * 時薪制有約定週工時的員工 → 當日應到分鐘（週工時 ÷ 5 × 60；與薪資引擎 dayDueMinutes 同口徑，payroll-inputs 只對時薪制帶）。
 * 特休出勤（ptoWork）判定門檻用（2026-12-15 驗收 H：週 20 小時的人整天特休 240 分，舊門檻 480 永遠判不到）。
 */
async function loadAgreedDailyMinutes(tenantId: string, employeeIds?: string[]): Promise<Map<string, number>> {
  let q = supabaseAdmin.from("salary_structures").select("employee_id, method, agreed_hours_per_week").eq("tenant_id", tenantId)
  if (employeeIds && employeeIds.length > 0) q = q.in("employee_id", employeeIds)
  const { data, error } = await q
  if (error) {
    if (isMissingColumnError(error)) return new Map()
    throw new Error(`settlement (salary_structures agreed hours): ${error.message}`)
  }
  const out = new Map<string, number>()
  for (const r of (data ?? []) as Array<{ employee_id: string; method: string | null; agreed_hours_per_week: string | number | null }>) {
    const weekly = Number(r.agreed_hours_per_week)
    if (r.method === "hourly" && Number.isFinite(weekly) && weekly > 0) out.set(r.employee_id, (weekly / 5) * 60)
  }
  return out
}

export async function settleAttendance({ tenantId, from, to, employeeId, specialCleanup }: SettleInput): Promise<SettleResult> {
  if (!dateRe.test(from) || !dateRe.test(to)) {
    throw new Error("settleAttendance: from/to must be YYYY-MM-DD")
  }
  if (from > to) throw new Error("settleAttendance: from must be <= to")
  // 發薪鎖定：結算區間碰到已結算月 → 409 period_closed（services/period-lock.ts）。每日 cron、POST /attendance/settle、
  // 月表產生／重算／送出都走這支，所以守門放在這裡一處，不會漏掉任何一條路。
  // 2026-12-16（稽核 H7）：計算只讀不寫 → 與守門的查詢同時發出；仍先 await 守門（已結算 → 照樣丟 409、不寫任何東西）。
  const computedP = early(() => computeAttendanceRows({ tenantId, from, to, employeeId }))
  await assertDateRangeOpen(tenantId, from, to)

  const computed = await computedP
  const { rows, specialInRange } = computed
  // 特殊假日刪除／改範圍後，原本只因特殊假日而寫的列（沒打卡、沒假）不會再出現在 rows → 清掉殘留旗標（含無薪扣薪）。
  // 只在區間內仍有特殊假日、或呼叫端明示（剛刪除）時跑。
  // 驗收第三輪：刪除特殊假日後若當下重算失敗，之後的手動重算／每日排程也要清得掉 → 區間內只要還有帶
  // flags.specialDay 的列（partial index，limit 1）就跑。
  if (specialInRange || specialCleanup || (await hasSpecialDayFlags(tenantId, from, to, employeeId))) {
    await clearStaleSpecialDays(tenantId, from, to, employeeId, new Set(rows.map((r) => `${r.employee_id}|${r.work_date}`)))
  }
  // Z1（2026-12-16）：區間內沒有任何出勤列也要跑補休帳對帳（事前核准入帳、當天完全沒打卡 → 沖回），不能直接結束。
  const { error: upsertErr } =
    rows.length === 0 ? { error: null } : await supabaseAdmin.from("attendance_days").upsert(rows, { onConflict: "tenant_id,employee_id,work_date" })
  if (upsertErr) {
    if (!isMissingColumnError(upsertErr)) throw new Error(`settleAttendance (upsert): ${upsertErr.message}`)
    // Live DB predates 0038: persist the pre-P0 columns so settlement still
    // lands; leave/outing/early-leave are dropped (logged once).
    warnSchemaGapOnce("attendance_days.p0_columns", upsertErr)
    const legacyRows = rows.map((r) => {
      const copy: Record<string, unknown> = { ...r }
      for (const col of P0_ATTENDANCE_COLUMNS) delete copy[col]
      return copy
    })
    const { error: retryErr } = await supabaseAdmin
      .from("attendance_days")
      .upsert(legacyRows, { onConflict: "tenant_id,employee_id,work_date" })
    if (retryErr) throw new Error(`settleAttendance (upsert, legacy columns): ${retryErr.message}`)
  }

  // 特休出勤日補休帳對帳（2026-12-15）：結算是 ptoWork 的唯一判定來源，補休帳跟著結算結果沖回／補入（冪等）。
  // 動態 import 避免 settlement → ledger → payroll-inputs → settlement 的循環相依。失敗不擋結算，回 warning＋error log。
  const compTimeWarnings = await reconcileCompAfterSettle(tenantId, computed, { from, to, employeeId })
  if (compTimeWarnings.length === 0) return { settled: rows.length }
  const { compTimeWarningText } = await import("./ledger.js")
  const names = await employeeNames(tenantId, compTimeWarnings.map((w) => w.employeeId))
  return { settled: rows.length, compTimeWarnings, warnings: compTimeWarnings.map((w) => compTimeWarningText(w, (id) => names.get(id) ?? "員工")) }
}

/**
 * 加班單選補休（payout='comp_time'）→ 各出勤日的 anomaly.flags.compTimeMinutes。
 *   • 歸日：與 attendance_days 同口徑（ot-workdate.allocateOtToWorkDates：落在哪個出勤日的打卡段就歸哪天；2026-12-15 N1）。
 *   • 每天的量＝引擎實際能用掉的補休分鐘（ot-workdate.compUsableByDate，2026-12-16 X1/X2）：特休出勤日 0（付現）；
 *     其他＝min(分配的分鐘, 加班單時段與當天加班段 flags.otWindows 重疊的分鐘)——申請多於實際打卡加班、加班單沒對到打卡、
 *     或吃到加班單時段以外的加班（隔天另一班、正常上班時間）都不算。補休帳目標值（ledger）用同一支函式。
 *   • 同一天多張單再以當天加班分鐘封頂（依開始時間、單號排序，結果穩定）。
 */
function applyCompTimeFlags(
  rows: Array<Record<string, unknown>>,
  compData: ReadonlyArray<{ id?: string; employee_id: string; start_at: string; end_at: string; hours: string | number | null }>,
  workSpansByEmp: Map<string, WorkSpan[]>,
  tz: string,
  range: { from: DateKey; to: DateKey },
  otWindowsByKey: Map<string, Array<[string, string]>>,
): Map<string, Map<string, number>> {
  const takes = new Map<string, Map<string, number>>()
  const rowByKey = new Map<string, Record<string, unknown>>()
  for (const r of rows) rowByKey.set(`${String(r.employee_id)}|${String(r.work_date)}`, r)
  const dayOf = (employeeId: string, date: string): CompDay | undefined => {
    const key = `${employeeId}|${date}`
    const row = rowByKey.get(key)
    if (row) return compDayWithWindows(row, otWindowsByKey.get(key))
    // 這次結算範圍內卻沒有出勤列＝當天沒有出勤（沒有加班可抵）；範圍外＝不知道（不會寫到 flags）。
    return date >= range.from && date <= range.to ? { ptoWork: false, overtimeMinutes: 0, otWindows: [] } : undefined
  }
  const used = new Map<string, number>()
  const touched = new Set<string>()
  const sorted = [...compData].sort((a, b) => a.start_at.localeCompare(b.start_at) || String(a.id ?? "").localeCompare(String(b.id ?? "")))
  for (const r of sorted) {
    const minutes = Math.round((Number(r.hours) || 0) * 60)
    if (minutes <= 0) continue
    const usable = compUsableByDate(r, minutes, workSpansByEmp.get(r.employee_id) ?? [], tz, (d) => dayOf(r.employee_id, d))
    const mine = new Map<string, number>()
    if (r.id) takes.set(r.id, mine)
    for (const [date, m] of usable) {
      const key = `${r.employee_id}|${date}`
      const row = rowByKey.get(key)
      if (!row) continue
      touched.add(key)
      if (m <= 0) continue
      const room = Math.max(0, (Number(row.overtime_minutes ?? 0) || 0) - (used.get(key) ?? 0))
      const take = Math.min(m, room)
      if (take > 0) {
        used.set(key, (used.get(key) ?? 0) + take)
        mine.set(date, (mine.get(date) ?? 0) + take)
      }
    }
  }
  // 補休單分配到的日子：寫 compTimeMinutes（> 0 時）與加班段 otWindows（核准入帳、範圍外的補休帳對帳讀這個；
  // 其他日子 anomaly 不變）。
  for (const key of touched) {
    const row = rowByKey.get(key)
    if (!row) continue
    const minutes = used.get(key) ?? 0
    const windows = otWindowsByKey.get(key)
    if (minutes <= 0 && !windows) continue
    const anomaly = { ...((row.anomaly ?? {}) as Record<string, unknown>) }
    anomaly.flags = {
      ...((anomaly.flags ?? {}) as Record<string, unknown>),
      ...(minutes > 0 ? { compTimeMinutes: minutes } : {}),
      ...(windows ? { otWindows: windows } : {}),
    }
    row.anomaly = anomaly
  }
  return takes
}

/** 出勤列 → CompDay，加班段用結算記憶體裡的（列上還沒寫 flags.otWindows）。 */
function compDayWithWindows(row: Record<string, unknown>, windows: Array<[string, string]> | undefined): CompDay {
  const day = compDayOf(row)
  if (!windows) return day
  return { ...day, otWindows: windows.map(([a, b]): [number, number] => [new Date(a).getTime(), new Date(b).getTime()]) }
}

async function employeeNames(tenantId: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const unique = [...new Set(ids.filter(Boolean))]
  if (unique.length === 0) return out
  const { data } = await supabaseAdmin.from("employees").select("id, name").eq("tenant_id", tenantId).in("id", unique)
  for (const e of (data ?? []) as Array<{ id: string; name?: string | null }>) if (e.name) out.set(e.id, e.name)
  return out
}

async function reconcileCompAfterSettle(
  tenantId: string,
  computed: ComputedAttendance,
  range: { from: DateKey; to: DateKey; employeeId?: string },
): Promise<CompReconcileWarning[]> {
  const { rows, workSpansByEmp, otWindowsByKey, compTakesByRequest } = computed
  const days = rows.map((r) => {
    const day = compDayWithWindows(r, otWindowsByKey.get(`${String(r.employee_id)}|${String(r.work_date)}`))
    return { employeeId: String(r.employee_id), date: String(r.work_date), ptoWork: day.ptoWork, day }
  })
  try {
    const { reconcilePtoWorkCompTime, notifyHrOfCompWarnings } = await import("./ledger.js")
    const tz = await getTenantTimezone(tenantId)
    const { warnings } = await reconcilePtoWorkCompTime(supabaseAdmin, tenantId, days, tz, workSpansByEmp, range, compTakesByRequest)
    // 每日排程／月表產生等背景結算 HR 看不到回應 → 一律寫站內通知（去重）；手動結算／重算月表另由 API 回應帶出。
    await notifyHrOfCompWarnings(tenantId, warnings)
    return warnings
  } catch (err) {
    logger.error({ err, tenantId }, "settleAttendance: PTO-day comp-time reconcile FAILED — 補休帳可能與薪資不一致，下次結算會再對帳")
    return [{ employeeId: "", date: "", requestId: "", reason: "failed", deltaHours: 0 }]
  }
}

/**
 * 特殊假日殘留清理（2026-11-17）：attendance_days 有 anomaly.flags.specialDay、但這次結算沒產生該列（＝當天沒打卡、
 * 沒假、沒排班，只因特殊假日才寫的列，而特殊假日已刪除或不再適用）→ 歸零（attendance_days 有 no_hard_delete，不能刪）：
 * 工時／遲到／加班／請假 0、移除 specialDay 旗標（其他旗標保留）。失敗只記 log，不擋結算。
 */
async function hasSpecialDayFlags(tenantId: string, from: DateKey, to: DateKey, employeeId: string | undefined): Promise<boolean> {
  let q = supabaseAdmin
    .from("attendance_days")
    .select("id")
    .eq("tenant_id", tenantId)
    .gte("work_date", from)
    .lte("work_date", to)
    .not("anomaly->flags->specialDay", "is", null)
  if (employeeId) q = q.eq("employee_id", employeeId)
  const { data, error } = await q.limit(1)
  if (error) {
    // 查不了（舊庫欄位缺漏等）→ 保守地照跑清理（清理本身容錯）。
    console.error(`[settlement] hasSpecialDayFlags: ${error.message}`)
    return true
  }
  return (data ?? []).length > 0
}

async function clearStaleSpecialDays(
  tenantId: string,
  from: DateKey,
  to: DateKey,
  employeeId: string | undefined,
  freshKeys: Set<string>,
): Promise<void> {
  try {
    const existing = await selectAllPages<{ id: string; employee_id: string; work_date: string; anomaly: unknown }>((rFrom, rTo) => {
      let q = supabaseAdmin
        .from("attendance_days")
        .select("id, employee_id, work_date, anomaly")
        .eq("tenant_id", tenantId)
        .gte("work_date", from)
        .lte("work_date", to)
      if (employeeId) q = q.eq("employee_id", employeeId)
      return q.order("id", { ascending: true }).range(rFrom, rTo)
    }, "settleAttendance (stale special days)")
    for (const r of existing) {
      if (freshKeys.has(`${r.employee_id}|${r.work_date}`)) continue
      const a = r.anomaly && typeof r.anomaly === "object" && !Array.isArray(r.anomaly) ? (r.anomaly as Record<string, unknown>) : null
      const flags = a?.flags && typeof a.flags === "object" ? { ...(a.flags as Record<string, unknown>) } : null
      if (!a || !flags || !("specialDay" in flags)) continue
      delete flags.specialDay
      const rest: Record<string, unknown> = { ...a }
      delete rest.flags
      if (Object.keys(flags).length > 0) rest.flags = flags
      const anomaly = Object.keys(rest).length > 0 ? rest : null
      const base = { worked_minutes: 0, late_minutes: 0, overtime_minutes: 0, night_minutes: 0, anomaly }
      let { error } = await supabaseAdmin
        .from("attendance_days")
        .update({ ...base, leave_minutes: 0, leave_breakdown: {}, outing_minutes: 0, early_leave_minutes: 0 })
        .eq("tenant_id", tenantId)
        .eq("id", r.id)
      if (error && isMissingColumnError(error)) {
        ;({ error } = await supabaseAdmin.from("attendance_days").update(base).eq("tenant_id", tenantId).eq("id", r.id))
      }
      if (error) console.error(`[settlement] clearStaleSpecialDays: ${error.message}`)
    }
  } catch (err) {
    console.error("[settlement] clearStaleSpecialDays failed:", err)
  }
}

/** 某員工某天的結算上下文（computeAttendanceRows 用的同一份班別／日別／請假時段）。 */
export interface AttendanceDayContext {
  dayType: DayType
  /** 排班或個人預設班別；null＝走公司規則（彈性上班／整天）。 */
  scheduledShift: ShiftDef | null
  /** schedule＝排班列；default＝個人預設班別；null＝公司規則。 */
  shiftSource: "schedule" | "default" | null
  /** 兼職且當天沒有排班／個人預設班別（employee-shifts.ts isUnscheduledPartTime）：沒有應上班時間。 */
  unscheduledPartTime: boolean
  /** 實際結算用的班別（pickDayShift）。 */
  shift: ShiftDef
  /** 有應上下班時間（排班或彈性）＝遲到／早退有意義。 */
  hasExpectedTimes: boolean
  /** 加班起算基準的正常工時（分）。 */
  regularMinutes: number
  /** 班表淨工時（分）；沒排班 → null。 */
  shiftNetMinutes: number | null
  /** 已核准請假覆蓋的時段（naive local）。 */
  leaveIntervals: TimeInterval[]
}

export interface ComputedAttendance {
  /** 每位員工的打卡段（區間前後各多一天；加班單歸出勤日用，ot-workdate.ts）。 */
  workSpansByEmp: Map<string, WorkSpan[]>
  /** 各出勤日（`${empId}|${date}`）的加班段 UTC ISO（補休上限用；只有補休單分配到的日子會寫進 flags.otWindows）。 */
  otWindowsByKey: Map<string, Array<[string, string]>>
  /**
   * 選補休加班單（payout='comp_time'）的分配結果：單號 → (出勤日 → 這張單實際轉補休的分鐘)；範圍內的出勤日才有。
   * 與 flags.compTimeMinutes 同一份（依開始時間、單號，同一份當日已用量封頂）；補休帳目標值直接用它（2026-12-16 Y2）。
   */
  compTakesByRequest: Map<string, Map<string, number>>
  /** 區間內有選補休加班單的員工（沒有出勤列也要對帳，Z1）。 */
  compEmployeeIds: string[]
  tz: string
  rules: RuleConfigLike
  /** 與 settleAttendance 寫進 attendance_days 完全相同的列（未寫入）。 */
  rows: Array<Record<string, unknown>>
  /** 區間內已核准在家工作單覆蓋的 `${empId}|${date}`。 */
  wfhKeys: Set<string>
  /** 區間內有沒有任何適用的特殊假日（工作日）。 */
  specialInRange: boolean
  dayContext(employeeId: string, date: DateKey): AttendanceDayContext
}

type RuleConfigLike = Awaited<ReturnType<typeof loadRuleConfigFor>>["rules"]

/**
 * settleAttendance 的計算段（2026-10-27 抽出，不寫 DB、不檢查發薪鎖定）：打卡配對 → 日別 → 班別 →
 * 請假／在家／補休 → computeAttendanceDay，回傳要 upsert 進 attendance_days 的列。
 * settleAttendance 與後台「打卡總覽」（services/punch-overview.ts）共用，兩邊判斷保證一致。
 */
export async function computeAttendanceRows({ tenantId, from, to, employeeId }: SettleInput): Promise<ComputedAttendance> {
  if (!dateRe.test(from) || !dateRe.test(to)) {
    throw new Error("computeAttendanceRows: from/to must be YYYY-MM-DD")
  }
  if (from > to) throw new Error("computeAttendanceRows: from must be <= to")
  // 2026-12-16（稽核 H7）：讀取並行化。以下讀取只依賴 tz／規則（或什麼都不依賴），先一起發出（lib/parallel.ts early），
  // 下面再**照原本的順序** await、照原本的順序處理——同時失敗時丟出的仍是原順序裡第一個錯誤，計算結果逐位元不變。
  // 查詢內容（表、欄位、條件、排序、分頁）與序列版完全相同，只是發出的時間提早。
  const scopeIds = () => (employeeId ? [employeeId] : undefined)
  const tzP = early(() => getTenantTimezone(tenantId))
  const rulesP = early(() => loadRuleConfigFor(tenantId, to.slice(0, 7)))
  const hourlyP = early(async () => loadHourlyEmployeeIds(tenantId, (await rulesP).rules, scopeIds()))
  const agreedP = early(() => loadAgreedDailyMinutes(tenantId, scopeIds()))
  const featuresP = early(() => loadEmployeeFeaturesMap(tenantId, scopeIds()))
  const punchHasDinnerP = early(() => columnsExist("punch_records", "dinner_taken"))
  // punches: local-day window widened by one day each side so a pair that crosses midnight at either edge can still be closed.
  const punchesP = early(async () => {
    const tz = await tzP
    const winStart = dayWindowUtc(addDaysKey(from, -1), tz).startIso
    const winEnd = dayWindowUtc(addDaysKey(to, 1), tz).endIso
    const punchHasDinner = await punchHasDinnerP
    return selectAllPages<PunchRow>((rFrom, rTo) => {
      let q = supabaseAdmin
        .from("punch_records")
        .select(punchHasDinner ? "employee_id, type, punch_at, dinner_taken" : "employee_id, type, punch_at")
        .eq("tenant_id", tenantId)
        .gte("punch_at", winStart)
        .lt("punch_at", winEnd)
      if (employeeId) q = q.eq("employee_id", employeeId)
      return q.order("punch_at", { ascending: true }).order("id", { ascending: true }).range(rFrom, rTo)
    }, "settleAttendance (punches)")
  })
  const dayTypesP = early(() => loadDayTypeResolver({ tenantId, from, to, employeeIds: scopeIds() }))
  const resolverP = early(() => loadShiftResolver({ tenantId, from, to, employeeIds: scopeIds() }))
  const leaveTypesP = early(() => loadLeaveTypes(tenantId))
  const rangeOf = async () => {
    const tz = await tzP
    return { rangeStart: dayWindowUtc(from, tz).startIso, rangeEnd: dayWindowUtc(to, tz).endIso }
  }
  // 假單／在家／補休加班單：全公司整月通常數百張，但大公司或長區間重跑可達上千 → 一律分頁（排序以主鍵 id，頁間穩定）。
  const leaveDataP = early(async () => {
    const { rangeStart, rangeEnd } = await rangeOf()
    // 超過法定額度改以事假計的逐日時數（migration 0150；沒套就不讀）。
    const cols: string = (await leaveRequestsHaveStatutorySplit())
      ? "id, employee_id, leave_type_id, start_at, end_at, hours, segments, statutory_split"
      : "id, employee_id, leave_type_id, start_at, end_at, hours, segments"
    return selectAllPages<LeaveRequestRow>((rFrom, rTo) => {
      let q = supabaseAdmin
        .from("leave_requests")
        .select(cols)
        .eq("tenant_id", tenantId)
        .eq("kind", "leave")
        .eq("status", "approved")
        .is("deleted_at", null)
        .lt("start_at", rangeEnd)
        .gt("end_at", rangeStart)
      if (employeeId) q = q.eq("employee_id", employeeId)
      return q.order("id", { ascending: true }).range(rFrom, rTo)
    }, "settleAttendance (leave_requests)")
  })
  const wfhDataP = early(async () => {
    const { rangeStart, rangeEnd } = await rangeOf()
    return selectAllPages<{ employee_id: string; start_at: string; end_at: string }>((rFrom, rTo) => {
      let q = supabaseAdmin
        .from("leave_requests")
        .select("employee_id, start_at, end_at")
        .eq("tenant_id", tenantId)
        .eq("kind", "wfh")
        .eq("status", "approved")
        .is("deleted_at", null)
        .lt("start_at", rangeEnd)
        .gt("end_at", rangeStart)
      if (employeeId) q = q.eq("employee_id", employeeId)
      return q.order("id", { ascending: true }).range(rFrom, rTo)
    }, "settleAttendance (wfh)")
  })
  const compDataP = early(async () => {
    const { rangeStart, rangeEnd } = await rangeOf()
    return selectAllPages<{ id: string; employee_id: string; start_at: string; end_at: string; hours: string | number | null }>((rFrom, rTo) => {
      let q = supabaseAdmin
        .from("leave_requests")
        .select("id, employee_id, start_at, end_at, hours")
        .eq("tenant_id", tenantId)
        .eq("kind", "ot")
        .eq("status", "approved")
        .eq("payout", "comp_time")
        .is("deleted_at", null)
        .lt("start_at", rangeEnd)
        .gt("end_at", rangeStart)
      if (employeeId) q = q.eq("employee_id", employeeId)
      return q.order("id", { ascending: true }).range(rFrom, rTo)
    }, "settleAttendance (comp-time ot)")
  })
  // 月表手動晚餐值（attendance_days.dinner_taken，migration 0070）：沒套 → null（不查）。
  const dinnerDataP = early(async () => {
    if (!(await columnsExist("attendance_days", "dinner_taken"))) return null
    // attendance_days 一個月＝員工數×天數，超過 1000 列要分頁。
    return selectAllPages<{ employee_id: string; work_date: string; dinner_taken: boolean | null }>((rFrom, rTo) => {
      let q = supabaseAdmin
        .from("attendance_days")
        .select("employee_id, work_date, dinner_taken")
        .eq("tenant_id", tenantId)
        .gte("work_date", from)
        .lte("work_date", to)
      if (employeeId) q = q.eq("employee_id", employeeId)
      return q.order("employee_id", { ascending: true }).order("work_date", { ascending: true }).range(rFrom, rTo)
    }, "settleAttendance (dinner_taken)")
  })

  const tz = await tzP
  // 規則依「結算的是哪個月」選版（以結束日期所屬月份為準）——重跑舊月份的結算
  // 必須拿當時生效的規則，不能拿今天的。attendance-sheets 的 generateSheets /
  // recomputeSheet 都是 monthRangeKeys(period) 算出 from/to，故 to 恆落在
  // period 當月，與那邊 loadMonthFacts(period) 的選版一致。
  const { rules } = await rulesP
  const regularMinutes = Math.round(rules.payroll.dailyRegularHours * 60)
  const dailyCap = resolveOvertimeDailyCapMinutes(rules)
  // 時薪制出勤口徑（2026-12-11）：選項沒開＝空集合，以下 hourlyPay 一律 false。
  const hourlyEmpIds = await hourlyP
  const agreedDailyByEmp = await agreedP
  // 員工個人開關（employees.features）：凌晨 ×2 要記凌晨分鐘（anomaly.flags）、個人加班最低門檻換規則。
  const featuresByEmp = await featuresP
  // W9：加班起算基準（法定 8 小時 vs 班表淨工時）。規則依「結算的是哪個月」選版，
  // 所以改成 'shift' 只對新版生效日之後的月份生效（重跑舊月份仍用當時的設定）。
  const basis = resolveOvertimeBasis(rules)

  // --- punches: local-day window widened by one day each side so a pair that
  //     crosses midnight at either edge can still be closed -------------------
  // 視窗＝前後各多一天（查詢見上方 punchesP）。
  // 晚餐勾選（punch_records.dinner_taken，migration 0070）：套了才撈。
  const punchHasDinner = await punchHasDinnerP
  // PostgREST 每次最多回 1000 列、超過靜默截斷 → .range() 分頁撈完（全公司一個月很容易超過 1000 張卡）。
  const punches = await punchesP

  // --- 日別（services/day-type.ts，與打卡遲到判斷／月表／缺卡掃描同一支）--------------------
  // 行事曆有列就用；沒有＝依例假／休息日星期（員工個人設定優先，預設週日例假、週六休息日）。
  const dayTypes = await dayTypesP
  const dayTypeFor = (empId: string, date: DateKey): DayType => dayTypes.forDay(empId, date)

  // --- 當天班別（services/employee-shifts.ts，與打卡遲到判斷／月表／缺卡掃描同一支）---------------
  // 排班列（班表功能 2026-10-11 已移除，只剩 2026-08 測試資料）→ 員工個人預設班別（2026-10-13，只限工作日）→
  // 都沒有＝「沒排班」：工作日＝彈性上班、例假日＝整天不扣午休。
  const resolver = await resolverP
  const shiftFor = (empId: string, date: DateKey): ShiftDef | null => resolver.forDay(empId, date, dayTypeFor(empId, date)).shift
  // 兼職不排班（employee-shifts.ts isUnscheduledPartTime）→ 不套彈性上班：改用「整天、不扣預設午休」
  // （unscheduledFallbackShift，2026-11-09 起照實際打卡段算，休息卡已切掉），沒有應上下班時間 →
  // 遲到／早退歸零、工時照實。其餘員工照公司彈性上班。
  const unscheduledPtFor = (empId: string, date: DateKey): boolean =>
    resolver.forDay(empId, date, dayTypeFor(empId, date)).unscheduledPartTime
  const flexFor = (empId: string, date: DateKey): ShiftDef | null =>
    unscheduledPtFor(empId, date) ? null : flexShiftDef(rules, date)
  // 沒排班的日子：工作日＝整天＋租戶預設午休（彈性上班生效後改彈性）；例假日／國定假日＝整天、不扣午休；
  // 兼職不排班＝整天、不扣午休（unscheduledFallbackShift）。
  const defaultLunch = resolveDefaultLunch(rules)

  // --- approved leave overlapping the window, sliced per local day ---------------
  const leaveTypes = await leaveTypesP
  const leaveData = await leaveDataP
  // 沒有逐日時段的多日單依整張單的天數分攤時數，單子超出這次結算範圍時，要另外讀範圍外那幾天的日別與班別
  // （不然範圍外的國定假日會被當成上班日，每日結算和整月結算會分出不同結果）。
  const spanning = leaveData.filter(needsWholeSpan)
  const spanFrom = spanning.map((r) => localDateKey(r.start_at, tz)).reduce((a, b) => (b < a ? b : a), from)
  const spanTo = spanning.map((r) => localDateKey(r.end_at, tz)).reduce((a, b) => (b > a ? b : a), to)
  let leaveDayTypes = dayTypes
  let leaveShifts = resolver
  if (spanFrom < from || spanTo > to) {
    const span = { tenantId, from: spanFrom, to: spanTo, employeeIds: [...new Set(spanning.map((r) => r.employee_id))] }
    ;[leaveDayTypes, leaveShifts] = await Promise.all([loadDayTypeResolver(span), loadShiftResolver(span)])
  }
  const leaveByKey = new Map<string, DayLeave>()
  // 已核准請假覆蓋的時段（遲到／早退免計；這個查詢只撈 status='approved'，pending 不會進來）。
  const leaveIntervalsByKey = new Map<string, TimeInterval[]>()
  for (const req of leaveData) {
    const code = req.leave_type_id ? (leaveTypes.get(req.leave_type_id)?.code ?? "unknown") : "unspecified"
    const whole = needsWholeSpan(req)
    const reqDayTypeFor = (date: DateKey): DayType => (whole ? leaveDayTypes : dayTypes).forDay(req.employee_id, date)
    const reqShiftFor = whole ? (empId: string, date: DateKey) => leaveShifts.forDay(empId, date, reqDayTypeFor(date)).shift : shiftFor
    const split = splitMinutesByDate(req.statutory_split)
    const splitCode = split ? (leaveTypes.get(split.toLeaveTypeId)?.code ?? "unknown") : null
    for (const slice of sliceLeave(req, { tz, from, to, regularMinutes, shiftFor: reqShiftFor, dayTypeFor: reqDayTypeFor, defaultLunch })) {
      const key = `${req.employee_id}|${slice.date}`
      let dl = leaveByKey.get(key)
      if (!dl) {
        dl = { total: 0, breakdown: {} }
        leaveByKey.set(key, dl)
      }
      dl.total += slice.minutes
      const over = split ? takeSplitMinutes(split.minutes, slice.date, slice.minutes) : 0
      if (over < slice.minutes) dl.breakdown[code] = (dl.breakdown[code] ?? 0) + slice.minutes - over
      if (over > 0 && splitCode) dl.breakdown[splitCode] = (dl.breakdown[splitCode] ?? 0) + over
    }
    for (const { date, interval } of leaveIntervalsOf(req, { tz, from, to, shiftFor })) {
      const key = `${req.employee_id}|${date}`
      const list = leaveIntervalsByKey.get(key)
      if (list) list.push(interval)
      else leaveIntervalsByKey.set(key, [interval])
    }
  }

  // --- approved 在家工作單（M2）：攤成本地日 ------------------------------------
  // kind='wfh' 是 2026-09 才加的假單種類；舊資料查不到列，wfhByKey 就是空的。
  const wfhData = await wfhDataP
  const wfhByKey = new Set<string>()
  for (const req of wfhData) {
    for (const d of sliceWfhDates(req, { tz, from, to })) wfhByKey.add(`${req.employee_id}|${d}`)
  }

  // --- 加班單選補休（payout='comp_time'）→ 當天的 compTimeMinutes（2026-10-17）-----------------
  // 特休出勤日（ptoWork）例外：一律付現金、不轉補休（2026-12-15；勞基法 §39），下方逐日迴圈不帶 compTimeMinutes，
  // ledger.applyApprovalEffects 核准時也不入補休帳。
  // 已由 ledger.applyApprovalEffects 記進 comp_time_ledger，薪資引擎要從當天加班費扣掉這些分鐘才不會重複給付
  // （AttendanceDay.compTimeMinutes）。只認員工明示選補休的單；規則層 compTime=true 的整日轉補休由引擎自己處理。
  // 歸屬（2026-12-15 驗收 N1）：與 attendance_days 同口徑，落在哪個出勤日（上班那天）的打卡段就歸哪天——
  // 一般跨夜加班整段歸上班那天；只有真的落在兩個出勤日時才拆（ot-workdate.ts，applyCompTimeFlags）。
  const compData = await compDataP
  // 歸日（出勤日口徑）與每日上限在逐日迴圈之後做（要先知道每天的 ptoWork 與加班分鐘），見 applyCompTimeFlags。
  // 選補休的加班單時段（UTC ms，依開始時間、單號）：加班段優先認在這些時段內（Y4，overtimeIntervalsOfPairs）。
  const compSpansByEmp = new Map<string, Array<[number, number]>>()
  for (const r of [...compData].sort((a, b) => a.start_at.localeCompare(b.start_at) || a.id.localeCompare(b.id))) {
    const a = new Date(r.start_at).getTime()
    const b = new Date(r.end_at).getTime()
    if (!(b > a)) continue
    const list = compSpansByEmp.get(r.employee_id)
    if (list) list.push([a, b])
    else compSpansByEmp.set(r.employee_id, [[a, b]])
  }

  // --- 晚餐勾選（migration 0070；未套 → 全部 undefined）-------------------------------------------
  // 規則 overtime.mealBreak.mode='opt_in' 時只有勾了才扣晚餐；'auto'（舊 config）引擎忽略這個旗標。
  // 當日值＝月表手動值（attendance_days.dinner_taken，HR／員工在月表切換）優先，沒設才看下班卡的勾選
  // （punch_records.dinner_taken，依配對歸屬工作日；任一張 true → true）。見 punch-pairing.effectiveDinnerTaken。
  // 這裡只讀手動值，upsert 不寫 dinner_taken 欄位（PostgREST upsert 只更新帶來的欄位），月表手動值不會被結算洗掉；
  // 最終值另記在 anomaly.flags.dinnerTaken／dinnerSource 供月表顯示。
  const dinnerByKey = new Map<string, boolean>()
  const dinnerData = await dinnerDataP
  if (dinnerData) {
    for (const r of dinnerData) {
      if (r.dinner_taken != null) dinnerByKey.set(`${r.employee_id}|${r.work_date}`, r.dinner_taken === true)
    }
  }

  // --- pair punches per employee (tz-aware, cross-midnight) ---------------------
  const punchesByEmp = new Map<string, PunchRow[]>()
  for (const p of punches) {
    const arr = punchesByEmp.get(p.employee_id)
    if (arr) arr.push(p)
    else punchesByEmp.set(p.employee_id, [p])
  }
  const pairedByKey = new Map<string, PairedDay>()
  const punchDinnerByKey = new Map<string, boolean>()
  // 每位員工的打卡段（含區間前後一天，加班單歸出勤日用；見 ot-workdate.ts）。
  const workSpansByEmp = new Map<string, WorkSpan[]>()
  for (const [empId, list] of punchesByEmp) {
    const paired = [...pairPunchesTz(list, tz)]
    workSpansByEmp.set(empId, workSpansOf(paired))
    for (const [date, day] of paired) {
      if (date < from || date > to) continue // belongs to a neighbouring window
      pairedByKey.set(`${empId}|${date}`, day)
    }
    if (punchHasDinner) {
      for (const [date, taken] of dinnerPunchByDate(list, tz)) {
        if (date >= from && date <= to) punchDinnerByKey.set(`${empId}|${date}`, taken)
      }
    }
  }

  // --- the set of (employee, day) to settle -------------------------------------
  const keys = new Set<string>([
    ...pairedByKey.keys(),
    ...resolver.scheduledKeys(),
    ...leaveByKey.keys(),
    ...wfhByKey,
  ])
  // 個人預設班別（2026-10-13）：在職期間內、今天（租戶時區）以前的工作日，沒打卡也寫一列（worked=0），
  // 跟舊排班員工一樣——月表、attendance_days、frequent_missing 才看得到「有班別卻沒來」。今天還在進行中，不先寫。
  const today = todayKey(tz)
  for (const empId of resolver.employeesWithDefault()) {
    for (let d = from; d <= to && d < today; d = addDaysKey(d, 1)) {
      if (resolver.forDay(empId, d, dayTypeFor(empId, d)).source === "default") keys.add(`${empId}|${d}`)
    }
  }
  // 特殊假日（2026-11-17，services/special-leave-days.ts）：命中的工作日一律寫一列（沒打卡也要有列，無薪才扣得到、
  // 月表／總覽才顯示得出「颱風假（無薪）」）。單一員工結算時只收那位。
  // 兼職不排班（本來就沒有應上班時間）不補列——沒打卡就沒有扣薪對象（有打卡照一般列寫）。
  const specialKeys = dayTypes.specialKeys()
  for (const k of specialKeys) {
    if (k.date < from || k.date > to) continue
    if (employeeId && k.employeeId !== employeeId) continue
    if (unscheduledPtFor(k.employeeId, k.date)) continue
    keys.add(`${k.employeeId}|${k.date}`)
  }
  // 無薪特殊假日要扣掉「已核准出差／公出蓋到的時段」（那段算公務、不扣薪）：只在有特殊假日時才查。
  const specialTripEmpIds = [...new Set(specialKeys.map((k) => k.employeeId))]
  const tripRequests =
    specialTripEmpIds.length > 0
      ? (await loadApprovedAbsences(tenantId, specialTripEmpIds, from, to, tz)).filter((r) => r.kind === "business_trip")
      : []

  // 個人開關「不計夜間加給」（employees.features.noNightPremium）不在這裡處理：night_minutes 照實寫，
  // 只在薪資引擎入口 applyNightPolicy 歸 0——開關日後關掉時，不必重新結算夜間加給就會回來。

  const rows: Array<Record<string, unknown>> = []
  /** 各出勤日的加班段（UTC ISO），補休上限用（2026-12-16 X1/X2）。 */
  const otWindowsByKey = new Map<string, Array<[string, string]>>()
  for (const key of keys) {
    const [empId, workDate] = key.split("|")
    const day = pairedByKey.get(key)
    const scheduledShift = shiftFor(empId, workDate)
    const dayType = dayTypeFor(empId, workDate)

    // 班別：有排班用該班（含午休設定）；沒排班的工作日用彈性上班（未生效前＝「整天＋預設午休」）；
    // 沒排班的例假日／國定假日＝整天、不扣午休。打卡的休息段已從 pairs 切掉 → punchedBreaks（只影響舊推算班別）。
    // 彈性上班有生效日（attendance.flex.effectiveFrom，預設 2026-10-12）：之前的日子 flexShiftDef 回 null。
    const shift: ShiftDef = pickDayShift(
      scheduledShift,
      dayType,
      flexFor(empId, workDate),
      unscheduledFallbackShift(rules, dayType, unscheduledPtFor(empId, workDate)),
    )
    // 遲到／早退有意義＝有排班，或用彈性上班（有應上下班時間）；其餘歸零。
    const hasExpectedTimes = !!scheduledShift || !!shift.flex

    const dayRegularMinutes = regularMinutesForDay(basis, scheduledShift, workDate, tz, regularMinutes)
    // 特殊假日（颱風假等）：遲到早退歸零、無薪扣款見下方 flags.specialDay。
    const special = dayTypes.specialFor(empId, workDate)
    // 已核准的假照原假別處理（2026-11-17 驗收 B1）：照常計請假分鐘、照原假別扣／不扣薪、餘額照扣。
    const leave = leaveByKey.get(key)
    // 特休日出勤（2026-10-17）：當天有已核准的特休（code 'annual'）整天假、又有打卡出勤 → 引擎依國定假日計薪
    // （DayContext.ptoWork）。特休假單本身不在這裡撤銷：anomaly.flags.ptoWork 留痕，由月表／HR 處理。
    const punchedPairs = !!day && day.pairs.length > 0
    // 門檻＝當日正常工時；時薪制有約定週工時 → min(正常工時, 週工時 ÷ 5 × 60)（pto-work-day.ts，唯一判定）。
    const ptoWork =
      punchedPairs &&
      isFullDayPto({
        ptoMinutes: leave?.breakdown[PTO_LEAVE_CODE] ?? 0,
        dayRegularMinutes,
        agreedDailyMinutes: agreedDailyByEmp.get(empId),
      })
    const dinner = effectiveDinnerTaken(dinnerByKey.get(key), punchDinnerByKey.get(key))
    // 個人加班最低門檻（employees.features.overtimeMinimumMinutes，2026-12-11）：設了才換規則，沒設＝公司規則。
    const result = computeAttendanceDay(day?.pairs ?? [], shift, rulesForEmployee(featuresByEmp.get(empId), rules), {
      date: workDate,
      dayType,
      regularMinutes: dayRegularMinutes,
      leaveIntervals: leaveIntervalsByKey.get(key),
      punchedBreaks: !!day && day.breaks.length > 0,
      dinnerTaken: dinner.taken,
      ptoWork: ptoWork || undefined,
      ...(hourlyEmpIds.has(empId) ? { hourlyPay: true } : {}),
    })
    let workedMinutes = result.workedMinutes
    // 特殊假日沒有應上下班時間：遲到／早退歸零（工時、加班照一般工作日算）。
    let lateMinutes = hasExpectedTimes && !special ? result.lateMinutes : 0
    let earlyLeaveMinutes = hasExpectedTimes && !special ? (result.earlyLeaveMinutes ?? 0) : 0

    const anomaly: Record<string, unknown> = {}
    if (day) {
      if (day.unpairedPunches > 0) anomaly.unpairedPunches = day.unpairedPunches
      if (day.unpairedOutings > 0) anomaly.unpairedOutings = day.unpairedOutings
      if (day.unpairedBreaks > 0) anomaly.unpairedBreaks = day.unpairedBreaks
    }

    // M2 在家工作：核准的 wfh 單覆蓋、當天又完全沒有打卡段 → 以班表淨工時（無班表
    // 則法定正常工時）認列出勤，遲到／早退歸零（在家沒有「應到班時間」），加班仍是
    // 0（要加班請另外送加班單）。有打卡就照打卡算，不動。例假／固定假不認列。
    const wfh = wfhByKey.has(key)
    let wfhCredited = false
    const punchedAny = !!day && day.pairs.length > 0
    if (wfh && !punchedAny && dayType === "workday") {
      workedMinutes = wfhWorkedMinutes(scheduledShift, workDate, tz, dayRegularMinutes)
      lateMinutes = 0
      earlyLeaveMinutes = 0
      wfhCredited = true
    }

    // 單日加班上限只適用平日（與月表 overtime_over_daily_cap 同口徑）：休息日／例假／國定假日／特休出勤
    // 整天工時都是加班分鐘（含做 1 給 8 的保底），拿 240 分比沒有意義，改由 daily_over_12h 把關。
    if (dayType === "workday" && !result.ptoWork && result.overtimeMinutes > dailyCap) {
      anomaly.overtimeCapExceeded = { minutes: result.overtimeMinutes, capMinutes: dailyCap }
    }
    // 一例一休（2026-10-17）：計薪用的當日旗標不是異常，記在 anomaly.flags 子鍵（attendance_days 沒有專屬欄位）；
    // 讀取一律走 services/day-flags.ts dayFlagsOf（payroll-inputs、月表、合規）。結算頁「異常」判斷排除 flags。
    const flags: Record<string, unknown> = {}
    // 在家工作認列（M2）也是留痕不是異常（2026-10-17 驗收修正：舊列在頂層 anomaly.wfh，dayFlagsOf 兩種都讀）。
    if (wfhCredited) flags.wfh = true
    if (result.ptoWork) flags.ptoWork = true
    if (result.compDayOwed) flags.compDayOwed = result.compDayOwed
    if (result.offDayBreakMinutes) flags.offDayBreakMinutes = result.offDayBreakMinutes
    // 晚餐最終值（月表顯示「晚餐」用；手動值本身在 dinner_taken 欄位，不在這裡寫）。
    if (dinner.taken !== undefined) {
      flags.dinnerTaken = dinner.taken
      flags.dinnerSource = dinner.source
    }
    // compTimeMinutes（加班單選補休）在迴圈後由 applyCompTimeFlags 依出勤日歸屬補上（特休出勤日不帶）。
    // 加班段（2026-12-16 驗收 X1/X2）：當天加班分鐘來自哪些工作時間（先取正常上班時段以外的），UTC ISO。
    // 補休上限只算加班單與這些區間重疊的分鐘（ot-workdate.compUsableByDate）；核准入帳與補休帳對帳也讀它。
    if (day && day.pairs.length > 0 && result.overtimeMinutes > 0) {
      const leavesUtc = (leaveIntervalsByKey.get(key) ?? []).map(
        (iv): [number, number] => [new Date(naiveToUtcIso(new Date(iv.from).getTime(), tz)).getTime(), new Date(naiveToUtcIso(new Date(iv.to).getTime(), tz)).getTime()],
      )
      const normal = normalWorkWindowUtc(
        workDate,
        { dayType, scheduledShift, flexShift: shift.flex ? shift : null, special: !!special, unscheduledPartTime: unscheduledPtFor(empId, workDate), leaves: leavesUtc },
        tz,
      )
      const naive = normal?.map(([a, b]): [number, number] => [toNaiveLocal(new Date(a), tz).getTime(), toNaiveLocal(new Date(b), tz).getTime()]) ?? null
      // Y4：先認在選補休的加班單時段內（依開始時間、單號），剩下的再從最晚往前取。
      const preferred = (compSpansByEmp.get(empId) ?? []).map(([a, b]): [number, number] => [toNaiveLocal(new Date(a), tz).getTime(), toNaiveLocal(new Date(b), tz).getTime()])
      const ivs = overtimeIntervalsOfPairs(day.pairs, result.overtimeMinutes, day.breaks.length > 0 ? null : fixedBreakWindowOf(shift, workDate), naive, preferred)
      // 先放記憶體；只有被選補休的加班單分配到的日子才寫進 flags.otWindows（applyCompTimeFlags），其他列的 anomaly 不變。
      otWindowsByKey.set(key, ivs.map(([a, b]): [string, string] => [naiveToUtcIso(a, tz), naiveToUtcIso(b, tz)]))
    }
    // 凌晨加班至少 2 倍（2026-12-11 個人開關，預設關；驗收 B3）：記「加班那一段」（從下班往前推當天加班分鐘、
    // 扣掉休息）與 00–06 的交集，薪資引擎入口 applyNightPolicy 與月表／統計表用。
    if (featuresByEmp.get(empId)?.earlyMorningDouble && day && day.pairs.length > 0 && result.overtimeMinutes > 0) {
      const early = earlyMorningOvertimeMinutesOfPairs(
        day.pairs,
        workDate,
        result.overtimeMinutes,
        day.breaks.length > 0 ? null : fixedBreakWindowOf(shift, workDate),
      )
      if (early > 0) flags.earlyMorningMinutes = early
    }
    // 出勤統計表「凌晨加班」欄（只顯示）：逐段打卡落在 00–06 的分鐘（與結算同口徑，不是第一張～最後一張卡）。
    if (day && day.pairs.length > 0) {
      const earlyWorked = earlyMorningMinutesOfPairs(day.pairs, workDate)
      if (earlyWorked > 0) flags.earlyMorningWorkedMinutes = earlyWorked
    }
    // 特殊假日（2026-11-17）：計薪旗標。無薪＝當日約定工時中沒做到的分鐘（payroll-inputs 依時薪 × 1 扣，同事假）；
    // 有薪＝不扣。worked＝當天有出勤（「特殊假日出勤」，加給由 HR 以加減項處理）。不影響全勤（全勤只看遲到）。
    // 應到工時＝當天班表淨工時（排班／個人預設班別），沒有班表才用每日正常工時（與月表「應到」同口徑）；
    // 無薪分鐘＝max(0, 應到 − 實際工時 − 請假分鐘 − 出差／公出蓋到的分鐘)。兼職不排班不扣（沒有應到）。
    if (special) {
      const unscheduledPt = unscheduledPtFor(empId, workDate)
      const shiftNet = scheduledShift ? shiftWindowUtc(workDate, scheduledShift, tz).workMinutes : 0
      const expected = unscheduledPt ? 0 : shiftNet > 0 ? shiftNet : regularMinutes
      const tripMinutes =
        // 用當天實際結算的班別（排班／預設班別／彈性上班），午休才扣得對（驗收第三輪）。
        special.paid || expected === 0 ? 0 : coveredMinutesOn(tripRequests, empId, workDate, shift, tz, expected)
      const unpaidMinutes = special.paid
        ? 0
        : Math.max(0, expected - workedMinutes - (leave?.total ?? 0) - tripMinutes)
      flags.specialDay = {
        id: special.id,
        name: special.name,
        paid: special.paid,
        label: specialDayLabel(special),
        ...(unpaidMinutes > 0 ? { unpaidMinutes } : {}),
        ...(punchedAny ? { worked: true } : {}),
      }
    }
    if (Object.keys(flags).length > 0) anomaly.flags = flags

    rows.push({
      tenant_id: tenantId,
      employee_id: empId,
      work_date: workDate,
      worked_minutes: workedMinutes,
      late_minutes: lateMinutes,
      overtime_minutes: result.overtimeMinutes,
      night_minutes: result.nightMinutes,
      day_type: result.dayType,
      anomaly: Object.keys(anomaly).length > 0 ? anomaly : null,
      leave_minutes: leave?.total ?? 0,
      leave_breakdown: leave?.breakdown ?? {},
      outing_minutes: day?.outingMinutes ?? 0,
      early_leave_minutes: earlyLeaveMinutes,
    })
  }

  const compTakesByRequest = applyCompTimeFlags(rows, compData, workSpansByEmp, tz, { from, to }, otWindowsByKey)

  const dayContext = (empId: string, workDate: DateKey): AttendanceDayContext => {
    const resolved = resolver.forDay(empId, workDate, dayTypeFor(empId, workDate))
    const scheduledShift = resolved.shift
    const dayType = dayTypeFor(empId, workDate)
    const shift: ShiftDef = pickDayShift(
      scheduledShift,
      dayType,
      resolved.unscheduledPartTime ? null : flexShiftDef(rules, workDate),
      unscheduledFallbackShift(rules, dayType, resolved.unscheduledPartTime),
    )
    return {
      dayType,
      scheduledShift,
      shiftSource: resolved.source,
      unscheduledPartTime: resolved.unscheduledPartTime,
      shift,
      hasExpectedTimes: !!scheduledShift || !!shift.flex,
      regularMinutes: regularMinutesForDay(basis, scheduledShift, workDate, tz, regularMinutes),
      shiftNetMinutes: scheduledShift ? shiftWindowUtc(workDate, scheduledShift, tz).workMinutes : null,
      leaveIntervals: leaveIntervalsByKey.get(`${empId}|${workDate}`) ?? [],
    }
  }

  return {
    tz,
    rules,
    rows,
    wfhKeys: wfhByKey,
    dayContext,
    specialInRange: specialKeys.length > 0,
    workSpansByEmp,
    otWindowsByKey,
    compTakesByRequest,
    compEmployeeIds: [...new Set(compData.map((r) => r.employee_id))],
  }
}

/** Exposed for the settlement unit tests (pure, no IO). */
export const __internal = {
  pickDayShift,
  unscheduledFallbackShift,
  sliceLeave,
  shiftWindowUtc,
  sliceWfhDates,
  regularMinutesForDay,
  wfhWorkedMinutes,
  leaveIntervalsOf,
  explicitLunchUtc,
}
