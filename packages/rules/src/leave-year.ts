/**
 * 假別年度（2026-12-27 業主：事假、病假也改成週年制）。
 * 事假、家庭照顧假、病假、生理假、安胎假的「一年」從每個人的到職日起算；
 * 公司規則設成曆年制，或沒有到職日、日期早於到職日 → 用 1/1～12/31。
 * 特休未滿 1 年分成兩個半年，是另一套（api services/annual-leave.ts）；這裡一律滿 12 個月一段。
 */
import { MIN_DATE_YEAR } from "./roc-date.js";
import type { StatutoryLeaveKind } from "./statutory-leave-tw.js";

export interface LeaveYear {
  /** 年度起日，同時當作這個年度的識別鍵。 */
  start: string;
  end: string;
}

/** 某個日期屬於哪個假別年度。 */
export type LeaveYearOf = (dateKey: string) => LeaveYear;

const LEAVE_YEAR_KINDS: ReadonlySet<StatutoryLeaveKind> = new Set(["personal", "family_care", "sick", "menstrual", "pregnancy_rest"]);
/** 額度照假別年度累計的種類（事假、病假與併入它們的假）。 */
export const usesLeaveYear = (kind: StatutoryLeaveKind | null | undefined): boolean => !!kind && LEAVE_YEAR_KINDS.has(kind);

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const calendarLeaveYear: LeaveYearOf = (dateKey) => ({ start: `${dateKey.slice(0, 4)}-01-01`, end: `${dateKey.slice(0, 4)}-12-31` });

/** 到職滿 n 年那天；2/29 到職的平年用 2/28。 */
function anniversary(hire: RegExpExecArray, year: number): string {
  const month = Number(hire[2]);
  const day = Math.min(Number(hire[3]), new Date(Date.UTC(year, month, 0)).getUTCDate());
  return `${year}-${hire[2]}-${String(day).padStart(2, "0")}`;
}

/** hireDate＝起算的到職日；null（曆年制或沒有到職日）→ 曆年。 */
export function leaveYearFor(hireDate: string | null | undefined): LeaveYearOf {
  const hire = DATE.exec((hireDate ?? "").slice(0, 10));
  // 年份明顯填錯（民國年當西元）→ 當作沒有到職日。
  if (!hire || Number(hire[1]) < MIN_DATE_YEAR) return calendarLeaveYear;
  return (dateKey) => {
    if (dateKey < hire[0]) {
      // 到職當年、到職日之前：只到到職日前一天，不跟第一個年度重疊。
      const cal = calendarLeaveYear(dateKey);
      if (cal.start.slice(0, 4) !== hire[1]) return cal;
      const eve = new Date(`${hire[0]}T00:00:00Z`);
      eve.setUTCDate(eve.getUTCDate() - 1);
      return { start: cal.start, end: eve.toISOString().slice(0, 10) };
    }
    let year = Number(dateKey.slice(0, 4));
    if (dateKey < anniversary(hire, year)) year -= 1;
    const next = new Date(`${anniversary(hire, year + 1)}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() - 1);
    return { start: anniversary(hire, year), end: next.toISOString().slice(0, 10) };
  };
}
