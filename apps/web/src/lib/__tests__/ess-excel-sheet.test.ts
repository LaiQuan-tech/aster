import { describe, expect, it } from "vitest";
import { earlyMorningMinutesOf, essExcelRow, excelDateLabel, excelHours, excelTime, excelWeekdayLabel } from "../ess-excel-sheet";
import type { SheetDayView, SheetHourlyLayout } from "../attendance-sheets-api";

const day = (over: Partial<SheetDayView> = {}): SheetDayView =>
  ({
    date: "2026-11-02",
    weekday: 1,
    dayType: "workday",
    firstIn: "2026-11-02T00:55:00.000Z",
    lastOut: "2026-11-02T10:40:00.000Z",
    workedMinutes: 530,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    outingMinutes: 0,
    leaveMinutes: 0,
    leaveSummary: null,
    wfh: false,
    overtime: { computed: 30, override: null, overrideReason: null, effective: 30, tier1: 30, tier2: 0, tier3: 0, beyondCap: 0 },
    content: null,
    outingNote: null,
    projectId: null,
    projectName: null,
    note: "加班趕圖",
    anomalyAck: null,
    anomalies: [{ code: "late", severity: "warn" }],
    ...over,
  }) as unknown as SheetDayView;

describe("員工端 Excel 欄位（2026-12-11）", () => {
  it("日期「11月2日」、星期「星期一」、時間 h:mm（台北）", () => {
    expect(excelDateLabel("2026-11-02")).toBe("11月2日");
    expect(excelWeekdayLabel("2026-11-02")).toBe("星期一");
    expect(excelTime("2026-11-02T00:55:00.000Z")).toBe("8:55");
    expect(excelTime("2026-11-02T10:40:00.000Z")).toBe("18:40");
    expect(excelTime(null)).toBe("");
    expect(excelHours(0)).toBe("");
    expect(excelHours(90)).toBe("1.5");
  });

  it("一列只有 Excel 欄位（不帶異常、超額、實際分鐘）；沒有版型照分鐘", () => {
    const r = essExcelRow(day(), null);
    expect(r).toEqual({
      date: "2026-11-02",
      dateLabel: "11月2日",
      weekday: "星期一",
      start: "8:55",
      end: "18:40",
      regular: "8.33",
      tier1: "0.5",
      early: "",
      tier2: "",
      remark: "加班趕圖",
      autoRemark: "",
    });
    expect(JSON.stringify(r)).not.toMatch(/late|beyondCap|anomal/);
  });

  it("有版型：三欄與凌晨照版型；跨午夜的凌晨分鐘現算同口徑", () => {
    const layout = {
      labels: ["1-8", "9-10", "11-12"],
      multipliers: [1, 1.34, 1.67],
      days: { "2026-11-02": { regularMinutes: 480, segments: [480, 30, 0], earlyMorningMinutes: 0 } },
    } as unknown as SheetHourlyLayout;
    expect(essExcelRow(day(), layout).regular).toBe("8");
    // 14:00 → 隔天 01:30（台北）＝凌晨 90 分
    expect(earlyMorningMinutesOf("2026-11-02T06:00:00.000Z", "2026-11-02T17:30:00.000Z", "2026-11-02")).toBe(90);
  });
});
