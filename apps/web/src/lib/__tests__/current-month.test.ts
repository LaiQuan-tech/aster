import { describe, expect, it } from "vitest";
import { currentMonthTaipei, currentYearTaipei } from "../current-month";
import { currentSheetPeriod } from "../attendance-sheets-api";

describe("currentMonthTaipei：本月以台北時區判斷", () => {
  it("每月 1 日台北 00:00–07:59（UTC 仍是上個月）判斷為當月", () => {
    // 台北 2026-12-01 00:00 = UTC 2026-11-30 16:00
    expect(currentMonthTaipei("2026-11-30T16:00:00Z")).toBe("2026-12");
    // 台北 2026-12-01 07:59 = UTC 2026-11-30 23:59
    expect(currentMonthTaipei("2026-11-30T23:59:59Z")).toBe("2026-12");
    // 跨年：台北 2027-01-01 03:00 = UTC 2026-12-31 19:00
    expect(currentMonthTaipei("2026-12-31T19:00:00Z")).toBe("2027-01");
    // 舊寫法（UTC）在這段時間會錯成上個月
    expect(new Date("2026-11-30T23:59:59Z").toISOString().slice(0, 7)).toBe("2026-11");
  });

  it("每小時掃過 1 日 00:00–07:59 都是當月；前一刻（月底 23:59）仍是上個月", () => {
    for (let h = 0; h < 8; h++) {
      for (const m of [0, 30, 59]) {
        const utc = Date.UTC(2026, 2, 1, h - 8, m); // 台北 2026-03-01 h:m
        expect(currentMonthTaipei(utc)).toBe("2026-03");
      }
    }
    expect(currentMonthTaipei(Date.UTC(2026, 2, 1, -8, 0) - 60_000)).toBe("2026-02");
  });

  it("與 currentSheetPeriod 同口徑", () => {
    for (const iso of ["2026-11-30T16:00:00Z", "2026-11-30T15:59:59Z", "2026-07-15T04:00:00Z", "2026-12-31T19:00:00Z"]) {
      expect(currentMonthTaipei(iso)).toBe(currentSheetPeriod(iso));
    }
  });
});

describe("currentYearTaipei", () => {
  it("元旦台北清晨是新的一年，前一刻仍是舊的一年", () => {
    expect(currentYearTaipei("2026-12-31T16:00:00Z")).toBe(2027);
    expect(currentYearTaipei("2026-12-31T15:59:59Z")).toBe(2026);
  });
});
