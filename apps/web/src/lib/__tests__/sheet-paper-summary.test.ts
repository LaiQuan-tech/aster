import { describe, expect, it } from "vitest";
import {
  HOURLY_PAPER_SUMMARY_COLUMNS,
  PAPER_EXPENSE_COLUMNS,
  hourlyAllowanceNote,
  hourlyPaperSummary,
  hourlyPaperSummaryGap,
  paperExpenseDate,
  paperExpenseSummary,
  paperExpenseTotals,
} from "../sheet-paper-summary";
import type { SheetExpenseItem, SheetMoney } from "../attendance-sheets-api";

// 時薪／兼職紙本下方薪資列與支出明細（2026-12-28 張祐婷紙本）。假資料。
// 時薪 200：本俸 7,700、加班 837、全勤 1,000、給薪假 1,600（其中特休日出勤補足 800）、補貼 300、免稅津貼 200。
const money: SheetMoney = {
  base: 7700,
  hourlyWage: 200,
  otPay: 837,
  otPayByTier: { tier1: 670, tier2: 167, tier3: 0 },
  nightPay: 0,
  attendanceBonus: 1000,
  hourlyLeavePay: 1600,
  ptoWorkTopUp: 800,
  allowances: 300,
  fixedAllowancesTaxFree: 200,
  gross: 7700 + 837 + 1000 + 1600 + 300,
  laborInsurance: 266,
  healthInsurance: 142,
  leaveDeduction: 400,
  pensionVoluntary: 120,
  advance: 0,
  lateEarlyDeduction: 50,
  totalDeductions: 266 + 142 + 400 + 120 + 50,
  expenses: 350,
  net: 11437 - 978 + 200,
  netPlusExpenses: 11437 - 978 + 200 + 350,
};

const items: SheetExpenseItem[] = [
  { date: "2026-11-05", amount: 50, description: "油資", project: "三重社宅" },
  { date: "2026-11-12", amount: 300, description: "停車費", project: null },
  { date: "2026-11-20", amount: 70, description: "文具", project: null, pending: true },
];

describe("時薪紙本薪資列", () => {
  it("欄名照紙本：姓名｜薪資｜勞保｜健保｜加班｜請假｜加給｜實領（沒有獎金欄）", () => {
    expect([...HOURLY_PAPER_SUMMARY_COLUMNS]).toEqual(["姓名", "薪資", "勞保", "健保", "加班", "請假", "加給", "實領"]);
    expect(HOURLY_PAPER_SUMMARY_COLUMNS).not.toContain("獎金");
  });

  it("獎金、給薪假併入加給並附註；薪資＋加班＋加給−勞保−健保−請假−其他扣款＝實領", () => {
    const s = hourlyPaperSummary(money);
    expect(s.base).toBe(7700);
    expect(s.overtime).toBe(837);
    expect(s.allowance).toBe(1000 + 1600 + 300 + 200);
    expect(s.otherDeductions).toBe(170);
    expect(s.base! + s.overtime + s.allowance! - s.laborInsurance - s.healthInsurance - s.leaveDeduction - s.otherDeductions).toBe(s.net);
    expect(hourlyPaperSummaryGap(money)).toBe(0);
    expect(s.notes).toEqual([
      "加給含全勤獎金 1,000 元、給薪假 1,600 元（其中特休日出勤補足 800 元）",
      "其他扣款（勞退自提、遲到早退）−170",
    ]);
  });

  it("沒有獎金／給薪假／其他扣款 → 沒有附註", () => {
    const { hourlyLeavePay: _leavePay, ptoWorkTopUp: _topUp, ...rest } = money;
    const plain: SheetMoney = {
      ...rest,
      attendanceBonus: 0,
      pensionVoluntary: 0,
      lateEarlyDeduction: 0,
      gross: 7700 + 837 + 300,
      totalDeductions: 266 + 142 + 400,
      net: 8837 - 808 + 200,
    };
    expect(hourlyPaperSummary(plain).notes).toEqual([]);
    expect(hourlyPaperSummary(plain).allowance).toBe(500);
    expect(hourlyPaperSummaryGap(plain)).toBe(0);
    expect(hourlyAllowanceNote(plain)).toBeNull();
    expect(hourlyAllowanceNote({ attendanceBonus: 500 })).toBe("加給含全勤獎金 500 元");
    expect(hourlyAllowanceNote({ hourlyLeavePay: 1600 })).toBe("加給含給薪假 1,600 元");
  });

  it("調薪中：薪資格＝原本薪、附註調薪差額，對帳仍成立（以新本薪計）", () => {
    const raised: SheetMoney = { ...money, salaryRaise: { prevBase: 7000, newBase: 7700, diff: 700 } };
    const s = hourlyPaperSummary(raised);
    expect(s.base).toBe(7000);
    expect(s.notes[0]).toBe("含調薪差額 ＋700 元（調薪中：新本薪 7,700 − 原本薪 7,000）");
    expect(hourlyPaperSummaryGap(raised)).toBe(0);
  });

  it("舊快照沒有本薪 → 薪資、加給不推算（畫面顯示「—」）", () => {
    const { base: _omit, ...legacy } = money;
    const s = hourlyPaperSummary(legacy);
    expect(s.base).toBeUndefined();
    expect(s.allowance).toBeUndefined();
    expect(hourlyPaperSummaryGap(legacy)).toBeNull();
  });
});

describe("紙本支出明細", () => {
  it("欄名照紙本：日期｜金額｜內容(單價含稅)｜專案名稱", () => {
    expect([...PAPER_EXPENSE_COLUMNS]).toEqual(["日期", "金額", "內容(單價含稅)", "專案名稱"]);
  });

  it("小計含待核銷；支出＝明細合計、薪資+支出＝實領＋明細合計（與 Excel 同口徑）", () => {
    expect(paperExpenseTotals(items)).toEqual({ total: 420, pending: 70 });
    expect(paperExpenseSummary(money, items)).toEqual({ expenses: 420, pending: 70, netPlusExpenses: money.net + 420 });
    expect(paperExpenseSummary(money, [])).toEqual({ expenses: 0, pending: 0, netPlusExpenses: money.net });
  });

  it("API 沒帶明細（舊版／讀取失敗）→ 退回薪資試算的代墊支出", () => {
    expect(paperExpenseSummary(money, undefined)).toEqual({ expenses: 350, pending: 0, netPlusExpenses: money.netPlusExpenses });
    expect(paperExpenseTotals(null)).toEqual({ total: 0, pending: 0 });
  });

  it("日期顯示「月/日」", () => {
    expect(paperExpenseDate("2026-11-05")).toBe("11/5");
    expect(paperExpenseDate("")).toBe("");
  });
});
