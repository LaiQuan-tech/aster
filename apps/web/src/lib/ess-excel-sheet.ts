import { fmtHm } from "@/lib/ess-format";
import { hourlyDayAmount, hourlyDayRemark, hourlySegmentsOf, type SheetDayView, type SheetHourlyLayout, type SheetMoney } from "@/lib/attendance-sheets-api";
import { reformatLeaveSummary } from "@/lib/leave-duration";

/**
 * 員工端（/ess/attendance-sheet）App 表格的 Excel 欄位（2026-12-11 業主：員工端只顯示公司 Excel「出勤統計表」A:J）。純函式。
 *   日期「11月2日」｜星期「星期一」｜起／迄 h:mm｜1-8｜9-10｜凌晨加班｜11-12｜金額（Excel 逐日空白）｜備註。
 * 異常、超額、ⓘ、月加班警示、實際分鐘 tooltip 只在後台（components/AttendanceSheetTable.tsx）。
 */

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
const TZ = "Asia/Taipei";

export function excelDateLabel(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  return m && d ? `${m}月${d}日` : "";
}

export function excelWeekdayLabel(date: string): string {
  const t = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(t.getTime()) ? "" : WEEKDAYS[t.getUTCDay()];
}

/** ISO → 「8:55」（h:mm，不補零）；純 HH:MM 也接；沒有＝""。 */
export function excelTime(value: string | null | undefined, tz = TZ): string {
  if (!value) return "";
  const hm = value.length > 5 && value.includes("T") ? fmtHm(value, tz) : value;
  const m = /^(\d{1,2}):(\d{2})/.exec(hm);
  return m ? `${Number(m[1])}:${m[2]}` : "";
}

/** 分鐘 → Excel 時數（0＝空白，最多兩位小數）。 */
export function excelHours(minutes: number): string {
  return minutes > 0 ? String(Number((minutes / 60).toFixed(2))) : "";
}

/** tz 的某天 00:00 對應的 UTC ms。 */
function dayStartIn(date: string, tz: string): number {
  const guess = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(guess)) return NaN;
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(guess));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
    return guess - (asUtc - guess);
  } catch {
    return Date.parse(`${date}T00:00:00+08:00`);
  }
}

/** 上班卡～下班卡之間落在 00:00–06:00 的分鐘（月表沒帶版型時現算；與 API hourly-sheet-layout earlyMorningMinutes 同口徑）。 */
export function earlyMorningMinutesOf(firstIn: string | null, lastOut: string | null, date: string, tz = TZ): number {
  if (!firstIn || !lastOut) return 0;
  const base = dayStartIn(date, tz);
  const a = Date.parse(firstIn);
  const b = Date.parse(lastOut);
  if (!(b > a) || Number.isNaN(base)) return 0;
  let total = 0;
  for (const add of [0, 1]) {
    const s = base + add * 86400000;
    total += Math.max(0, Math.min(b, s + 6 * 3600000) - Math.max(a, s));
  }
  return Math.round(total / 60000);
}

export interface EssExcelRow {
  date: string;
  dateLabel: string;
  weekday: string;
  start: string;
  end: string;
  /** 1-8｜9-10｜11-12 的時數文字（紙本 9 欄；凌晨時數寫在備註）。 */
  regular: string;
  tier1: string;
  tier2: string;
  /** 每日金額（區間時數×單價；看不到金額＝空白）。 */
  amount: string;
  /** 備註（日別＋假別＋員工備註）。 */
  remark: string;
  /** 備註裡系統產生的部分（日別＋假別，不含員工備註；編輯模式顯示在輸入框上方）。 */
  autoRemark: string;
}

const hoursText = (minutes: number) => Number((minutes / 60).toFixed(2));

/**
 * 備註欄（與後台出勤統計表 excelDayRemark 同一組資訊，2026-12-11 驗收 S3）：日別（休息日出勤…）、假別＋時數、
 * 早退、外出地點、在家工作、例假／國定假日計價說明、當日內容、平日「超過8小時加班 N 小時」、超過 12 小時。
 */
export function essAutoRemark(day: SheetDayView, layout: SheetHourlyLayout | null): string {
  const fig = layout?.days[day.date];
  const parts: string[] = [];
  const holiday = layout ? hourlyDayRemark(layout, day.date) : "";
  const leave = reformatLeaveSummary(day.leaveSummary) ?? "";
  if (leave) parts.push(leave);
  else if ((day.leaveMinutes ?? 0) > 0) parts.push(`請假 ${hoursText(day.leaveMinutes)}h`);
  if ((day.earlyLeaveMinutes ?? 0) > 0) parts.push(`早退 ${day.earlyLeaveMinutes} 分`);
  if (day.outingNote?.trim()) parts.push(`外出：${day.outingNote.trim()}`);
  if (day.wfh) parts.push("在家工作");
  if (day.overtime.pricing?.label) parts.push(day.overtime.pricing.label);
  if (day.content?.trim()) parts.push(day.content.trim());
  if (holiday) parts.push(holiday);
  else {
    const tier3 = fig?.tier3Minutes ?? day.overtime.tier3;
    if (tier3 > 0) parts.push(`超過8小時加班 ${hoursText(tier3)} 小時`);
    const seg = fig?.segments;
    const over12 = seg ? seg[0] + seg[1] + seg[2] + tier3 + (fig?.earlyDoubledMinutes ?? 0) - 720 : 0;
    if (over12 > 0) parts.push(`超過12小時 ${hoursText(over12)} 小時`);
  }
  return parts.join("／");
}

export function essExcelRow(day: SheetDayView, layout: SheetHourlyLayout | null, tz = TZ, money: SheetMoney | null = null): EssExcelRow {
  const ot = day.overtime;
  const seg: [number, number, number] = layout
    ? hourlySegmentsOf(layout, day)
    : [Math.max(0, day.workedMinutes - ot.effective), ot.tier1, ot.tier2];
  const early = layout?.days[day.date]?.earlyMorningMinutes ?? earlyMorningMinutesOf(day.firstIn, day.lastOut, day.date, tz);
  const earlyNote = early > 0 ? `凌晨加班 ${hoursText(early)} 小時` : "";
  const autoRemark = [essAutoRemark(day, layout), earlyNote].filter(Boolean).join("／");
  const remark = [autoRemark, day.note ?? ""].filter(Boolean).join("；");
  return {
    date: day.date,
    dateLabel: excelDateLabel(day.date),
    weekday: excelWeekdayLabel(day.date),
    start: excelTime(day.firstIn, tz),
    end: excelTime(day.lastOut, tz),
    regular: excelHours(seg[0]),
    tier1: excelHours(seg[1]),
    tier2: excelHours(seg[2]),
    amount: (() => {
      const amt = layout ? hourlyDayAmount(layout, day, money) : null;
      return amt != null ? String(Math.round(amt)) : "";
    })(),
    remark,
    autoRemark,
  };
}
