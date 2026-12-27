/** 時薪制月表版型（2026-12-11 業主時薪 Excel）：靜態渲染驗表頭順序。假資料。 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AttendanceSheetTable, FULLTIME_COLUMNS, HOURLY_COLUMNS, dayActualMinutesTitle } from "../AttendanceSheetTable";
import { EssExcelSheetTable } from "../EssExcelSheetTable";
import { hourlyDayRemark, hourlyRateRows, hourlySegmentsOf, type SheetDayView, type SheetView } from "@/lib/attendance-sheets-api";
import { HOURLY_PAPER_SUMMARY_COLUMNS, PAPER_EXPENSE_COLUMNS } from "@/lib/sheet-paper-summary";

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

/** aria-label 區塊裡那張表的表頭／資料格文字（去標籤、&nbsp; 當空白）。 */
function section(html: string, label: string): string {
  const start = html.indexOf(`aria-label="${label}"`);
  if (start < 0) return "";
  const end = html.indexOf("</table>", start);
  return html.slice(start, end);
}
const plain = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&nbsp;|\u00a0/g, "").trim();
function tableHeaders(html: string, label: string): string[] {
  return Array.from(section(html, label).matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)).map((m) => plain(m[1]));
}
function tableCells(html: string, label: string): string[] {
  return Array.from(section(html, label).matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)).map((m) => plain(m[1]));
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
  it("時薪制下方照紙本：薪資列 姓名｜薪資｜勞保｜健保｜加班｜請假｜加給｜實領（沒有獎金欄），獎金併入加給並附註", () => {
    const base = sheet(true);
    const withMoney: SheetView = {
      ...base,
      companyTaxId: "12345678",
      hourlyLayout: { ...base.hourlyLayout!, note: "上班超過8小時且加班滿30分鐘才算加班" },
      money: {
        ...base.money!,
        base: 2200,
        otPay: 134,
        attendanceBonus: 500,
        gross: 2834,
        laborInsurance: 100,
        healthInsurance: 50,
        totalDeductions: 150,
        net: 2684,
        expenses: 0,
        netPlusExpenses: 2684,
      },
      expenseItems: [
        { date: "2026-11-05", amount: 50, description: "油資", project: "三重社宅" },
        { date: "2026-11-12", amount: 300, description: "停車費", project: null, pending: true },
      ],
    };
    const html = renderToStaticMarkup(<AttendanceSheetTable sheet={withMoney} editable={false} showMoney />);
    const paper = tableHeaders(html, "紙本薪資列");
    expect(paper).toEqual([...HOURLY_PAPER_SUMMARY_COLUMNS]);
    expect(paper).not.toContain("獎金");
    expect(tableCells(html, "紙本薪資列")).toEqual(["測試員工乙", "2,200", "100", "50", "134", "—", "500", "2,684"]);
    expect(html).toContain("加給含全勤獎金 500 元");
    expect(html).toContain("（含待核銷 300）");
    expect(html).toContain("3,034"); // 薪資+支出＝實領 2,684＋支出 350
    expect(html).toContain("發票請打公司統編NO.12345678");
    // 支出明細：日期｜金額｜內容(單價含稅)｜專案名稱＋小計
    expect(tableHeaders(html, "支出明細")).toEqual([...PAPER_EXPENSE_COLUMNS]);
    const expense = tableCells(html, "支出明細");
    expect(expense.slice(0, 8)).toEqual(["11/5", "50", "油資", "三重社宅", "11/12", "300", "停車費（待核銷）", ""]);
    expect(expense.slice(-4)).toEqual(["小計", "350", "", ""]);
  });
  it("看不到金額（主管審核 showMoney=false）：不畫紙本薪資列與支出明細；API 沒帶明細也不畫支出表", () => {
    const withItems: SheetView = { ...sheet(true), expenseItems: [{ date: "2026-11-05", amount: 50, description: "油資", project: null }] };
    const hidden = renderToStaticMarkup(<AttendanceSheetTable sheet={withItems} editable={false} showMoney={false} />);
    expect(hidden).not.toContain("紙本薪資列");
    expect(hidden).not.toContain("支出明細");
    const noItems = renderToStaticMarkup(<AttendanceSheetTable sheet={sheet(true)} editable={false} showMoney />);
    expect(noItems).toContain("紙本薪資列");
    expect(noItems).not.toContain("支出明細");
  });
  it("員工端月表：主欄照紙本 9 欄，下方有支出明細（本人報銷）、沒有薪資列", () => {
    const own: SheetView = { ...sheet(true), money: null, expenseItems: [{ date: "2026-11-05", amount: 50, description: "油資", project: "三重社宅" }] };
    const html = renderToStaticMarkup(<EssExcelSheetTable sheet={own} editable={false} />);
    expect(headers(html)).toEqual([...HOURLY_COLUMNS]);
    expect(tableHeaders(html, "支出明細")).toEqual([...PAPER_EXPENSE_COLUMNS]);
    expect(tableCells(html, "支出明細").slice(0, 4)).toEqual(["11/5", "50", "油資", "三重社宅"]);
    expect(html).not.toContain("紙本薪資列");
    expect(renderToStaticMarkup(<EssExcelSheetTable sheet={{ ...own, expenseItems: undefined }} editable={false} />)).not.toContain("支出明細");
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
