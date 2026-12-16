import { afterEach, describe, expect, it, vi } from "vitest";
import { TAIPEI_TZ, todayKey } from "../ess-format";
import { todayKey as bonusTodayKey } from "../bonus-api";
import { todayKey as cashTodayKey } from "../cash-payouts-api";
import { localTodayKey } from "../projects-ext-api";
import { todayKey as projectTodayKey } from "../../app/admin/projects/[id]/_sections/shared";

/** 台北 00:00–08:00 ＝ UTC 前一天 16:00–24:00：UTC 切片會拿到「昨天」。 */
const EARLY_MORNING_TAIPEI: Array<[string, string]> = [
  ["2026-12-16T16:00:00Z", "2026-12-17"], // 台北 00:00
  ["2026-12-16T19:30:00Z", "2026-12-17"], // 台北 03:30
  ["2026-12-16T23:30:00Z", "2026-12-17"], // 台北 07:30
  ["2026-12-16T23:59:59Z", "2026-12-17"], // 台北 07:59:59
  ["2026-12-31T16:30:00Z", "2027-01-01"], // 跨年
  ["2026-12-17T00:00:00Z", "2026-12-17"], // 台北 08:00（UTC 也是 12/17）
  ["2026-12-16T15:59:59Z", "2026-12-16"], // 台北 23:59:59
];

describe("todayKey（台北時區）", () => {
  afterEach(() => vi.useRealTimers());

  it.each(EARLY_MORNING_TAIPEI)("ess-format todayKey(TAIPEI_TZ, %s) → %s", (now, expected) => {
    expect(todayKey(TAIPEI_TZ, now)).toBe(expected);
  });

  it.each(EARLY_MORNING_TAIPEI)("後台各處的 todayKey() 在 %s 都回台北日期 %s", (now, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    expect(projectTodayKey()).toBe(expected);
    expect(bonusTodayKey()).toBe(expected);
    expect(cashTodayKey()).toBe(expected);
    expect(localTodayKey()).toBe(expected);
    expect(todayKey(TAIPEI_TZ)).toBe(expected);
  });
});
