import { describe, expect, it } from "vitest";
import {
  attendanceOf,
  cashflowCsvMatrix,
  cashflowHref,
  cashflowProjectOptions,
  cashflowProjectText,
  cashflowSearch,
  cashflowStatusLabel,
  EMPTY_CASHFLOW_FILTERS,
  filterCashflow,
  hasCashflowFilter,
  keepSelectedOption,
  payrollStateLabel,
  periodLabel,
  readCashflowFilters,
  sumCashflow,
  type CashflowRow,
} from "../group-status";

// 名稱、金額都是假的（repo 是公開的）。
const row = (id: string, over: Partial<CashflowRow> = {}): CashflowRow => ({
  id,
  direction: "in",
  date: "2026-03-05",
  status: "received",
  companyId: "a",
  companyName: "甲公司",
  projects: [{ id: "p1", code: "T01", name: "測試案一" }],
  item: "第 1 期",
  party: "測試業主",
  amount: 1000.1,
  withheld: 0,
  overdueDays: null,
  affiliate: false,
  counted: true,
  ref: { type: "project", id: "p1" },
  ...over,
});
const rows: CashflowRow[] = [
  row("r1"),
  row("r2", { amount: 0.2 }),
  row("aff", { affiliate: true, counted: false, amount: 999 }),
  row("late", { status: "overdue", overdueDays: 12, counted: false }),
  row("out", { direction: "out", status: "paid", companyId: "b", companyName: "乙公司", amount: 300, withheld: 30, party: "測試廠商", item: "測量", projects: [], ref: { type: "disbursement", id: "d1" } }),
  row("appr", { direction: "out", status: "approved", date: null, counted: false, amount: null, party: "測試廠商", projects: [{ id: "p1", code: "T01", name: "測試案一" }, { id: "p2", code: null, name: "測試案二" }] }),
];
const ids = (f: Partial<typeof EMPTY_CASHFLOW_FILTERS>) => filterCashflow(rows, { ...EMPTY_CASHFLOW_FILTERS, ...f }).map((r) => r.id);

describe("款項往來", () => {
  it("合計只算已收、已匯款；關係企業、未收、沒日期的不算，也沒有浮點誤差", () => {
    expect(sumCashflow(rows)).toEqual({ income: 1000.3, expense: 300, net: 700.3, hasAffiliate: true, openIn: 1000.1, payableOut: 0 });
    expect(sumCashflow([])).toEqual({ income: 0, expense: 0, net: 0, hasAffiliate: false, openIn: 0, payableOut: 0 });
  });

  it("篩選：收付、狀態、公司、專案、關鍵字（含專案代碼）", () => {
    expect(ids({})).toHaveLength(rows.length);
    expect(ids({ dir: "out" })).toEqual(["out", "appr"]);
    expect(ids({ status: "open" })).toEqual(["late"]);
    expect(ids({ status: "payable" })).toEqual(["appr"]);
    expect(ids({ companyId: "b" })).toEqual(["out"]);
    expect(ids({ projectId: "p2" })).toEqual(["appr"]);
    expect(ids({ keyword: " t01 ", dir: "out" })).toEqual(["appr"]);
    expect(ids({ keyword: "測量" })).toEqual(["out"]);
    expect(ids({ keyword: "沒有這個" })).toEqual([]);
  });

  it("首頁帶來的篩選；不認得的值當沒帶", () => {
    expect(readCashflowFilters("dir=out&status=payable")).toEqual({ ...EMPTY_CASHFLOW_FILTERS, dir: "out", status: "payable" });
    expect(readCashflowFilters("dir=x&status=hack")).toEqual(EMPTY_CASHFLOW_FILTERS);
  });

  it("期間與篩選寫回網址、讀回來一樣；關鍵字不進網址", () => {
    const f = { dir: "in", status: "open", companyId: "a", projectId: "p1", keyword: "測試業主" } as const;
    const q = cashflowSearch({ year: 2025, month: 3 }, f);
    expect(q).toBe("year=2025&month=3&dir=in&status=open&company=a&project=p1");
    expect(readCashflowFilters(q)).toEqual({ ...f, keyword: "" });
    expect(cashflowSearch({ year: 2026, month: null }, EMPTY_CASHFLOW_FILTERS)).toBe("year=2026");
  });

  it("選中的值不在選項裡時補回去；有沒有篩選看值本身", () => {
    const options = [{ id: "a", label: "甲公司" }];
    expect(keepSelectedOption(options, "", "")).toBe(options);
    expect(keepSelectedOption(options, "a", "甲公司")).toBe(options);
    expect(keepSelectedOption(options, "b", "乙公司")).toEqual([{ id: "b", label: "乙公司（這個期間沒有）" }, ...options]);
    expect(hasCashflowFilter(EMPTY_CASHFLOW_FILTERS)).toBe(false);
    expect(hasCashflowFilter({ ...EMPTY_CASHFLOW_FILTERS, projectId: "gone" })).toBe(true);
  });

  it("狀態、專案文字與原單據連結", () => {
    expect(rows.map(cashflowStatusLabel).slice(3)).toEqual(["逾期 12 天", "已匯款", "已核准待匯款"]);
    expect(cashflowProjectText(rows[4])).toBe("未分攤專案");
    expect(cashflowProjectText(rows[5])).toBe("測試案一 等 2 案");
    expect(cashflowHref(rows[0])).toBe("/admin/projects/p1");
    expect(cashflowHref(rows[4])).toBe("/admin/disbursements/d1");
    expect(cashflowProjectOptions(rows)).toHaveLength(2);
  });

  it("CSV：金額是純數字、沒日期與金額未定照實寫、公式開頭的文字加單引號", () => {
    const [head, ...body] = cashflowCsvMatrix([...rows, row("evil", { party: "=HYPERLINK(1)" })]);
    expect(body.every((r) => r.length === head.length)).toBe(true);
    expect(body[0][6]).toBe("1000.1");
    expect(body[5][0]).toBe("沒有日期");
    expect(body[5][6]).toBe("金額未定");
    expect(body[2].slice(-2)).toEqual(["否", "是"]);
    expect(body[6][5]).toBe("'=HYPERLINK(1)");
  });
});

describe("發薪", () => {
  it("狀態只有草稿、部分草稿、已定案", () => {
    const p = { period: "2026-11", people: 3, gross: 1, net: 1 };
    expect(payrollStateLabel({ ...p, drafts: 0 })).toBe("已定案");
    expect(payrollStateLabel({ ...p, drafts: 3 })).toBe("草稿");
    expect(payrollStateLabel({ ...p, drafts: 1 })).toBe("草稿 1 張");
    expect(periodLabel("2026-03")).toBe("2026 年 3 月");
  });
});

describe("HR 首頁的今天出缺勤 attendanceOf", () => {
  const overview = (dayTypes: string[], stats?: Record<string, number>) =>
    ({ today: "2026-03-10", employees: dayTypes.map((dayType) => ({ days: [{ date: "2026-03-10", dayType }] })), stats: stats ? { "2026-03-10": stats } : {} }) as unknown as Parameters<typeof attendanceOf>[0];

  it("帶出當天數字；全部人都不是工作日才算休假日；舊 API 沒有的欄位當 0", () => {
    expect(attendanceOf(overview(["workday", "rest_day"], { expected: 3, arrived: 2, late: 1, absent: 1, onLeave: 0, notYet: 0 }))).toEqual({
      dayOff: null, expected: 3, arrived: 2, late: 1, absent: 1, onLeave: 0, notYet: 0, holidayWork: 0,
    });
    expect(attendanceOf(overview(["fixed_holiday", "fixed_holiday"])).dayOff).toBe("國定假日");
    expect(attendanceOf(overview([])).dayOff).toBeNull();
  });
});
