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
      tier2: "",
      amount: "",
      remark: "加班趕圖",
      autoRemark: "",
    });
    expect(JSON.stringify(r)).not.toMatch(/late|beyondCap|anomal/);
  });

  it("有版型：三欄照版型、凌晨併入備註；跨午夜的凌晨分鐘現算同口徑", () => {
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

describe("員工端備註與時區（2026-12-11 驗收 S3／其他）", () => {
  it("備註跟後台一致：早退、外出、內容、平日超過8小時加班", () => {
    const d = day({
      earlyLeaveMinutes: 15,
      outingNote: "客戶現場",
      content: "趕圖",
      note: null,
      overtime: { computed: 600, override: null, overrideReason: null, effective: 600, tier1: 120, tier2: 360, tier3: 120, beyondCap: 0 },
    } as Partial<SheetDayView>);
    const r = essExcelRow(d, null);
    expect(r.remark).toBe("早退 15 分／外出：客戶現場／趕圖／超過8小時加班 2 小時");
  });

  it("時區用租戶時區（不是瀏覽器）：Asia/Tokyo 起訖與凌晨", () => {
    const r = essExcelRow(day(), null, "Asia/Tokyo");
    expect(r.start).toBe("9:55");
    expect(r.end).toBe("19:40");
    // 東京 2026-11-02 00:00–06:00 ＝ UTC 11-01 15:00–21:00
    expect(earlyMorningMinutesOf("2026-11-01T20:00:00.000Z", "2026-11-02T03:00:00.000Z", "2026-11-02", "Asia/Tokyo")).toBe(60);
  });
});
