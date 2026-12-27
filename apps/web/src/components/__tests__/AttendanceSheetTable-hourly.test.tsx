/** 時薪制月表版型（2026-12-11 業主時薪 Excel）：靜態渲染驗表頭順序。假資料。 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AttendanceSheetTable, FULLTIME_COLUMNS, HOURLY_COLUMNS, dayActualMinutesTitle } from "../AttendanceSheetTable";
import { hourlyDayRemark, hourlyRateRows, hourlySegmentsOf, type SheetDayView, type SheetView } from "@/lib/attendance-sheets-api";

function day(date: string, partial: Partial<SheetDayView> = {}): SheetDayView {
  return {
    date,
    weekday: 1,
    dayType: "workday",
    firstIn: `${date}T01:00:00.000Z`,
    lastOut: `${date}T10:30:00.000Z`,
    workedMinutes: 510,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    outingMinutes: 0,
    leaveMinutes: 0,
    leaveSummary: null,
    wfh: false,
    overtime: { computed: 30, override: null, overrideReason: null, effective: 30, tier1: 30, tier2: 0, tier3: 0, beyondCap: 0 },
    content: "現場測試",
    outingNote: null,
    projectId: null,
    projectName: null,
    note: null,
    anomalyAck: null,
    anomalies: [],
    ...partial,
  } as SheetDayView;
}

function sheet(hourly: boolean): SheetView {
  const days = [day("2026-11-02"), day("2026-11-03", { workedMinutes: 185, overtime: { computed: 0, override: null, overrideReason: null, effective: 0, tier1: 0, tier2: 0, tier3: 0, beyondCap: 0 } })];
  return {
    id: "s1",
    employeeId: "e1",
    employeeName: "測試員工乙",
    employeeNo: "T002",
    department: null,
    title: null,
    period: "2026-11",
    status: "draft",
    managerEmpId: null,
    managerName: null,
    submittedAt: null,
    managerReviewedAt: null,
    approvedAt: null,
    lockedAt: null,
    returnedAt: null,
    returnReason: null,
    computedAt: null,
    days,
    monthAnomalies: [],
    totals: {
      attendanceDays: 2,
      workedMinutes: 695,
      lateMinutes: 0,
      earlyLeaveMinutes: 0,
      leaveMinutes: 0,
      leaveByType: {},
      otTier1: 30,
      otTier2: 0,
      otTier3: 0,
      otTotal: 30,
      overtimeBeyondCapMinutes: 0,
      overtimeMonthlyAlert: "none",
      otTierLabels: ["前2小時", "超過2小時", "超過8小時"],
    },
    money: { hourlyWage: 200, otPay: 134, otPayByTier: { tier1: 134, tier2: 0, tier3: 0 }, leaveDeduction: 0, lateEarlyDeduction: 0, laborInsurance: 0, healthInsurance: 0, pensionVoluntary: 0, advance: 0, gross: 0, totalDeductions: 0, expenses: 0, net: 0, netPlusExpenses: 0 },
    anomalyCount: { error: 0, warn: 0, info: 0 },
    frozen: false,
    ruleConfigVersion: 1,
    ...(hourly
      ? {
          layoutKind: "hourly" as const,
          hourlyLayout: {
            labels: ["1-8", "9-10", "11-12"],
            multipliers: [1, 1.34, 1.666667],
            days: { "2026-11-02": { regularMinutes: 480, earlyMorningMinutes: 0 }, "2026-11-03": { regularMinutes: 180, earlyMorningMinutes: 0 } },
          },
        }
      : {}),
  } as SheetView;
}

function headers(html: string): string[] {
  const thead = /<thead>([\s\S]*?)<\/thead>/.exec(html)?.[1] ?? "";
  return Array.from(thead.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)).map((m) => m[1].replace(/<[^>]+>/g, "").replace(/ⓘ/g, "").trim());
}

describe("AttendanceSheetTable 時薪制版型", () => {
  it("時薪制：主欄照紙本順序（日期｜星期｜起｜迄｜1-8｜9-10｜11-12｜金額｜備註），功能欄在右邊", () => {
    const html = renderToStaticMarkup(<AttendanceSheetTable sheet={sheet(true)} editable={false} showMoney />);
    const h = headers(html);
    expect(h.slice(0, 9)).toEqual([...HOURLY_COLUMNS]);
    expect(h.slice(9)).toEqual(["請假／假別", "超額(另計)", "外出／專案", "附註", "待確認"]);
    expect(html).toContain("1-8小時");
    expect(html).toContain("9-10小時");
    expect(html).toContain("11-12小時");
    expect(html).toContain("×1.34");
  });
  it("費率列：時薪 × 倍率（200／268／333.33）", () => {
    expect(hourlyRateRows(sheet(true).hourlyLayout!, { hourlyWage: 200 })).toEqual([
      { label: "1-8小時", multiplier: 1, amount: 200 },
      { label: "9-10小時", multiplier: 1.34, amount: 268 },
      { label: "11-12小時", multiplier: 1.666667, amount: 333.33 },
    ]);
  });
  it("正職月薪：主欄照李瓊英紙本（日期/星期/起/迄/請假/加班/超過2/內容/外出），功能欄在右邊", () => {
    const html = renderToStaticMarkup(<AttendanceSheetTable sheet={sheet(false)} editable={false} showMoney />);
    const h = headers(html);
    expect(h.slice(0, 9)).toEqual([...FULLTIME_COLUMNS]);
    expect(h.slice(9)).toEqual(["超過8小時", "超額(另計)", "備註", "待確認"]);
    expect(html).toContain("津貼");
    expect(html).toContain("實領");
    expect(html).toContain("加班半小時才算");
  });
  it("月薪制（payMethod≠hourly）費率第一列＝「本薪」，不是時薪 ×1；看不到金額時不判斷制度", () => {
    const layout = { ...sheet(true).hourlyLayout!, payMethod: "monthly" };
    expect(hourlyRateRows(layout, { hourlyWage: 200 })[0]).toEqual({ label: "1-8小時", multiplier: 1, amount: null, text: "本薪" });
    expect(hourlyRateRows(layout, null)[0]).toEqual({ label: "1-8小時", multiplier: 1, amount: null });
    const html = renderToStaticMarkup(<AttendanceSheetTable sheet={{ ...sheet(true), layoutKind: "fulltime", hourlyLayout: layout }} editable={false} showMoney />);
    expect(headers(html).slice(0, 9)).toEqual([...FULLTIME_COLUMNS]);
  });
  it("假日照法定：segments／日別備註／假日別費率列（新 API）", () => {
    const layout = {
      ...sheet(true).hourlyLayout!,
      days: {
        "2026-11-02": { regularMinutes: 480, segments: [480, 30, 0] as [number, number, number], earlyMorningMinutes: 0 },
        "2026-11-07": { regularMinutes: 0, segments: [0, 0, 0] as [number, number, number], earlyMorningMinutes: 0, remark: "休息日出勤", holidayMinutes: 780 },
      },
      extraRates: [{ label: "國定假日1-8小時", multiplier: 2, amountBase: "wage" as const }],
    };
    expect(hourlySegmentsOf(layout, { date: "2026-11-02", overtime: { tier1: 99, tier2: 99 } as never })).toEqual([480, 30, 0]);
    expect(hourlySegmentsOf(layout, { date: "2026-11-09", overtime: { tier1: 60, tier2: 30 } as never })).toEqual([0, 60, 30]);
    expect(hourlyDayRemark(layout, "2026-11-07")).toBe("休息日出勤 13 小時／超過12小時 1 小時");
    expect(hourlyDayRemark(layout, "2026-11-02")).toBe("");
    expect(hourlyRateRows(layout, { hourlyWage: 200 }).at(-1)).toEqual({ label: "國定假日1-8小時", multiplier: 2, amount: 400 });
  });
  it("C7：「1-8」欄 tooltip 帶實際工時分鐘（未捨去）", () => {
    const html = renderToStaticMarkup(<AttendanceSheetTable sheet={sheet(true)} editable={false} showMoney />);
    expect(html).toContain("實際工時 ");
    expect(dayActualMinutesTitle({ workedMinutes: 485, overtime: { effective: 0 } as never })).toBe("實際工時 485 分（加班 0 分；表上時數依規則捨去）");
  });
});
