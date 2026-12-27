import { describe, expect, it } from "vitest";
import { calendarLeaveYear, leaveYearFor, usesLeaveYear } from "../leave-year.js";
import { overLimitHoursByDate, sickPoolOverHours } from "../statutory-leave-tw.js";

describe("假別年度", () => {
  it("從到職日起算，每 12 個月一段", () => {
    const of = leaveYearFor("2024-07-01");
    expect(of("2026-06-30")).toEqual({ start: "2025-07-01", end: "2026-06-30" });
    expect(of("2026-07-01")).toEqual({ start: "2026-07-01", end: "2027-06-30" });
    expect(of("2024-07-01")).toEqual({ start: "2024-07-01", end: "2025-06-30" });
  });

  it("2/29 到職：平年用 2/28，閏年回到 2/29", () => {
    const of = leaveYearFor("2024-02-29");
    expect(of("2025-02-27")).toEqual({ start: "2024-02-29", end: "2025-02-27" });
    expect(of("2025-02-28")).toEqual({ start: "2025-02-28", end: "2026-02-27" });
    expect(of("2028-03-01")).toEqual({ start: "2028-02-29", end: "2029-02-27" });
  });

  it("沒有到職日、格式不對、日期早於到職日 → 曆年", () => {
    for (const hire of [null, undefined, "", "0115-11-02", "not-a-date"]) expect(leaveYearFor(hire)("2026-08-03")).toEqual({ start: "2026-01-01", end: "2026-12-31" });
    expect(leaveYearFor("2026-10-29")("2025-03-01")).toEqual(calendarLeaveYear("2025-03-01"));
    // 到職當年、到職日之前：只到前一天，不跟第一個年度重疊。
    expect(leaveYearFor("2026-10-29")("2026-03-01")).toEqual({ start: "2026-01-01", end: "2026-10-28" });
    expect(leaveYearFor("2026-10-29")("2026-10-29")).toEqual({ start: "2026-10-29", end: "2027-10-28" });
  });

  it("只有事假、病假和併入它們的假照假別年度", () => {
    expect((["personal", "family_care", "sick", "menstrual", "pregnancy_rest"] as const).every((k) => usesLeaveYear(k))).toBe(true);
    expect((["annual", "marriage", "parental", "maternity"] as const).some((k) => usesLeaveYear(k))).toBe(false);
    expect(usesLeaveYear(null)).toBe(false);
  });

  it("家庭照顧假 7 日：到職日前後各算各的", () => {
    const used = new Map([["2026-06-01", 56]]);
    const mine = new Map([["2026-07-02", 8]]);
    expect(overLimitHoursByDate({ kind: "family_care", mine, used, hoursPerDay: 8 }).get("2026-07-02")).toBe(8);
    expect(overLimitHoursByDate({ kind: "family_care", mine, used, hoursPerDay: 8, yearOf: leaveYearFor("2024-07-01") }).size).toBe(0);
  });

  it("病假半薪 30 日：兩位員工到職日不同，各自的年度各自算", () => {
    const entries = [
      { date: "2026-05-04", code: "sick", kind: "sick" as const, hours: 240 },
      { date: "2026-08-03", code: "sick", kind: "sick" as const, hours: 8 },
    ];
    expect(sickPoolOverHours(entries, 8, 1, leaveYearFor("2024-07-01")).size).toBe(0);
    expect(sickPoolOverHours(entries, 8, 1, leaveYearFor("2023-03-10")).get("2026-08-03|sick")).toBe(8);
    expect(sickPoolOverHours(entries, 8).get("2026-08-03|sick")).toBe(8);
  });
});
