import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TAIPEI_TZ, addMonths, monthKey, monthToDate } from "../ess-format";
import { todayKey as projectTodayKey } from "../../app/admin/projects/[id]/_sections/shared";

/**
 * 月初凌晨（台北 00:00–08:00 ＝ UTC 前一天）的日期判斷（2026-12-17）：
 * 後台儀表板的預設月份區間、AI 問答的本月區間、公告簽署日預設值、合約「標記已貼花」日期，
 * 以前都用 UTC 切片——12/1 凌晨會判成 11 月／11/30。改用 ess-format 的台北時區工具。
 */

const DEC1_0030_TAIPEI = "2026-11-30T16:30:00Z"; // 台北 2026-12-01 00:30
const JAN1_0730_TAIPEI = "2026-12-31T23:30:00Z"; // 台北 2027-01-01 07:30

describe("monthKey／addMonths／monthToDate（台北）", () => {
  afterEach(() => vi.useRealTimers());

  it("月初凌晨的本月是新的月份（UTC 切片會是上個月）", () => {
    expect(monthKey(TAIPEI_TZ, DEC1_0030_TAIPEI)).toBe("2026-12");
    expect(monthKey(TAIPEI_TZ, JAN1_0730_TAIPEI)).toBe("2027-01");
    expect(new Date(DEC1_0030_TAIPEI).toISOString().slice(0, 7)).toBe("2026-11"); // 舊寫法的錯誤結果
  });

  it("addMonths：純日曆運算、跨年", () => {
    expect(addMonths("2026-12", -5)).toBe("2026-07");
    expect(addMonths("2027-01", -5)).toBe("2026-08");
    expect(addMonths("2026-03", -3)).toBe("2025-12");
    expect(addMonths("2026-12", 1)).toBe("2027-01");
    expect(addMonths("2026-12", 0)).toBe("2026-12");
    expect(addMonths("bad", 1)).toBe("bad");
  });

  it("後台儀表板預設區間：月初凌晨 → 2026-07～2026-12（舊寫法是 2026-06～2026-11）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(DEC1_0030_TAIPEI));
    const to = monthKey(TAIPEI_TZ);
    expect([addMonths(to, -5), to]).toEqual(["2026-07", "2026-12"]);
  });

  it("AI 問答本月區間：月初凌晨 → 12/1～12/1、period 2026-12", () => {
    expect(monthToDate(TAIPEI_TZ, DEC1_0030_TAIPEI)).toEqual({ from: "2026-12-01", to: "2026-12-01", period: "2026-12" });
    expect(monthToDate(TAIPEI_TZ, JAN1_0730_TAIPEI)).toEqual({ from: "2027-01-01", to: "2027-01-01", period: "2027-01" });
    expect(monthToDate(TAIPEI_TZ, "2026-12-17T04:00:00Z")).toEqual({ from: "2026-12-01", to: "2026-12-17", period: "2026-12" });
  });

  it("合約「標記已貼花」用的專案 todayKey：月初凌晨是 12/1", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(DEC1_0030_TAIPEI));
    expect(projectTodayKey()).toBe("2026-12-01");
  });
});

/** 防回歸：這 4 處不能再用 UTC 切片取「今天／本月」。 */
describe("不再用 UTC 切片判斷今天／本月", () => {
  const files = [
    "../../app/admin/dashboard/page.tsx",
    "../../components/FloatingAiChat.tsx",
    "../../app/admin/announcements/[id]/page.tsx",
    "../../app/admin/projects/[id]/_sections/ContractsCard.tsx",
  ];
  it.each(files)("%s", (rel) => {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    expect(src).not.toMatch(/toISOString\(\)\.slice\(0,\s*(7|10)\)/);
  });
});
