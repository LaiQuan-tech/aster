/**
 * 時薪／兼職人員紙本「出勤支出統計表」下方區塊的資料（2026-12-28 張祐婷紙本）。純函式
 * （單元測試 __tests__/sheet-paper-summary.test.ts）；與 Excel 出勤統計表
 * （apps/api/src/lib/statements/hourly-attendance-statement.ts）同一口徑。
 *
 *   薪資列：姓名｜薪資｜勞保｜健保｜加班｜請假｜加給｜實領——紙本沒有「獎金」欄，
 *   全勤獎金、給薪假工資都併入「加給」，另以附註說明其中金額。
 *   對帳：薪資＋加班＋加給 − 勞保 − 健保 − 請假 − 其他扣款 ＝ 實領。
 *   支出明細：日期｜金額｜內容(單價含稅)｜專案名稱。
 */
import type { SheetExpenseItem, SheetMoney } from "./attendance-sheets-api";

/** 紙本薪資列的欄名（順序照紙本）。 */
export const HOURLY_PAPER_SUMMARY_COLUMNS = ["姓名", "薪資", "勞保", "健保", "加班", "請假", "加給", "實領"] as const;

/** 紙本支出明細的欄名（順序照紙本）。 */
export const PAPER_EXPENSE_COLUMNS = ["日期", "金額", "內容(單價含稅)", "專案名稱"] as const;

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: number | undefined | null) => Number(v ?? 0) || 0;
const fmt = (n: number) => Math.round(n).toLocaleString("en-US");

export interface HourlyPaperSummary {
  /** 「薪資」格：調薪中顯示原本薪（差額見 notes）；舊快照沒有本薪＝undefined（畫面顯示「—」）。 */
  base: number | undefined;
  laborInsurance: number;
  healthInsurance: number;
  overtime: number;
  leaveDeduction: number;
  /** 加給＝應發 − 本薪 − 加班 ＋ 免稅津貼（含全勤獎金、給薪假工資、夜間加給、補貼、課稅補發）；沒有本薪＝undefined。 */
  allowance: number | undefined;
  net: number;
  /** 薪資列沒列到的扣款（應扣合計 − 勞保 − 健保 − 請假＝勞退自提＋預支＋遲到早退…）；0＝沒有。 */
  otherDeductions: number;
  /** 附註（調薪差額、加給內含的獎金／給薪假、其他扣款）。 */
  notes: string[];
}

/** 「加給含全勤獎金 1,000 元、給薪假 1,600 元（其中特休日出勤補足 800 元）」；都沒有＝null。 */
export function hourlyAllowanceNote(m: Pick<SheetMoney, "attendanceBonus" | "hourlyLeavePay" | "ptoWorkTopUp">): string | null {
  const parts: string[] = [];
  const bonus = num(m.attendanceBonus);
  const leavePay = num(m.hourlyLeavePay);
  const topUp = num(m.ptoWorkTopUp);
  if (bonus) parts.push(`全勤獎金 ${fmt(bonus)} 元`);
  if (leavePay) parts.push(`給薪假 ${fmt(leavePay)} 元${topUp ? `（其中特休日出勤補足 ${fmt(topUp)} 元）` : ""}`);
  return parts.length > 0 ? `加給含${parts.join("、")}` : null;
}

export function hourlyPaperSummary(m: SheetMoney): HourlyPaperSummary {
  const taxFree = num(m.fixedAllowancesTaxFree);
  const allowance = m.base == null ? undefined : round2(m.gross - m.base - m.otPay + taxFree);
  const otherDeductions = round2(m.totalDeductions - m.laborInsurance - m.healthInsurance - m.leaveDeduction);
  const notes: string[] = [];
  if (m.salaryRaise) {
    const d = m.salaryRaise.diff;
    notes.push(
      `含調薪差額 ${d >= 0 ? "＋" : "−"}${fmt(Math.abs(d))} 元（調薪中：新本薪 ${fmt(m.salaryRaise.newBase)} − 原本薪 ${fmt(m.salaryRaise.prevBase)}）`,
    );
  }
  const allowanceNote = hourlyAllowanceNote(m);
  if (allowanceNote) notes.push(allowanceNote);
  if (Math.abs(otherDeductions) >= 0.005) {
    const names = (
      [
        [m.pensionVoluntary, "勞退自提"],
        [m.advance, "預支"],
        [m.lateEarlyDeduction, "遲到早退"],
      ] as Array<[number, string]>
    )
      .filter(([v]) => num(v) !== 0)
      .map(([, name]) => name);
    const label = names.length > 0 ? `其他扣款（${names.join("、")}）` : "其他扣款";
    notes.push(`${label}${otherDeductions >= 0 ? "−" : "＋"}${Math.abs(otherDeductions).toLocaleString("en-US", { maximumFractionDigits: 2 })}`);
  }
  return {
    base: m.salaryRaise ? m.salaryRaise.prevBase : m.base,
    laborInsurance: m.laborInsurance,
    healthInsurance: m.healthInsurance,
    overtime: m.otPay,
    leaveDeduction: m.leaveDeduction,
    allowance,
    net: m.net,
    otherDeductions,
    notes,
  };
}

/**
 * 對帳差額：（本薪＋加班＋加給）−（勞保＋健保＋請假＋其他扣款）− 實領；0＝對得起來。
 * 本薪用計薪的本薪（調薪中＝新本薪：薪資格顯示原本薪、差額在附註）。沒有本薪（舊快照）＝null。
 */
export function hourlyPaperSummaryGap(m: SheetMoney): number | null {
  const s = hourlyPaperSummary(m);
  if (m.base == null || s.allowance == null) return null;
  return round2(m.base + s.overtime + s.allowance - s.laborInsurance - s.healthInsurance - s.leaveDeduction - s.otherDeductions - s.net);
}

/** 支出合計（含待核銷）與其中待核銷金額。 */
export function paperExpenseTotals(items: SheetExpenseItem[] | null | undefined): { total: number; pending: number } {
  let total = 0;
  let pending = 0;
  for (const e of items ?? []) {
    total += e.amount;
    if (e.pending) pending += e.amount;
  }
  return { total: round2(total), pending: round2(pending) };
}

/**
 * 「支出」與「薪資+支出」（與 Excel 同口徑）：月表帶了支出明細＝明細合計（含待核銷）、薪資+支出＝實領＋明細合計；
 * 沒帶（舊版 API／讀取失敗）＝退回薪資試算的代墊支出與薪資＋代墊。
 */
export function paperExpenseSummary(
  m: Pick<SheetMoney, "net" | "expenses" | "netPlusExpenses">,
  items: SheetExpenseItem[] | null | undefined,
): { expenses: number; pending: number; netPlusExpenses: number } {
  if (!items) return { expenses: m.expenses, pending: 0, netPlusExpenses: m.netPlusExpenses };
  const { total, pending } = paperExpenseTotals(items);
  return { expenses: total, pending, netPlusExpenses: round2(m.net + total) };
}

/** 支出明細的日期「11/5」（Excel 同格式）。 */
export function paperExpenseDate(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  return m && d ? `${m}/${d}` : date;
}
