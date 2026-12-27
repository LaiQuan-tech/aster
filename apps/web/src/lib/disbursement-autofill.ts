/**
 * 放款單「少輸入」的帶入規則（純函式；畫面在 DisbursementForm 與「請款與放款」頁）。
 * 一律只算預設值：畫面看得到、可以改，人改過的不會再被蓋掉。
 */
import { defaultActiveCompanyId, isCompanyActive, type SelectableCompany } from "./company-options";
import type { ManualPaidPayment, Payable } from "./disbursements-api";

type CompanyLike = Pick<SelectableCompany, "id" | "isDefault" | "isActive">;
type PayableCompany = Pick<Payable, "payingCompanyId" | "receiptIssuerCompanyId" | "projectCompanyId">;

/** installment＝期款填的放款公司；project＝專案承接公司；default＝預設公司；mixed＝各期不同，要自己選。 */
export type PayingCompanySource = "installment" | "project" | "default" | "mixed";

export const PAYING_COMPANY_SOURCE_TEXT: Record<PayingCompanySource, string> = {
  installment: "依期款填的放款公司帶入，可以改。",
  project: "依專案承接公司帶入，可以改。",
  default: "",
  mixed: "這些期款分屬不同公司，請選這張單由哪間公司付款。",
};

/**
 * 付款公司：每期依「期款填的放款公司 → 專案承接公司 → 預設公司」決定，停用的公司跳過往下找。
 * 各期結果相同才帶入；不同時回空字串（一張單只能由一間公司付，不替人猜）。
 */
export function suggestPayingCompany(
  payables: readonly PayableCompany[],
  companies: readonly CompanyLike[],
): { companyId: string; source: PayingCompanySource } {
  const active = new Set(companies.filter(isCompanyActive).map((c) => c.id));
  const fallback = defaultActiveCompanyId(companies);
  const picks = payables.map((p) =>
    p.payingCompanyId && active.has(p.payingCompanyId)
      ? { companyId: p.payingCompanyId, source: "installment" as const }
      : p.projectCompanyId && active.has(p.projectCompanyId)
        ? { companyId: p.projectCompanyId, source: "project" as const }
        : { companyId: fallback, source: "default" as const },
  );
  const first = picks[0];
  if (!first) return { companyId: fallback, source: "default" };
  return picks.every((p) => p.companyId === first.companyId) ? first : { companyId: "", source: "mixed" };
}

/** 收據抬頭：各期都填了同一間、而且還在用才帶入；否則空白。 */
export function suggestReceiptIssuer(payables: readonly PayableCompany[], companies: readonly CompanyLike[]): string {
  const first = payables[0]?.receiptIssuerCompanyId;
  if (!first || !payables.every((p) => p.receiptIssuerCompanyId === first)) return "";
  return companies.some((c) => c.id === first && isCompanyActive(c)) ? first : "";
}

/* ------------------------------------------------------ 三格金額自動加總 --- */

export interface AmountFields {
  amount: string;
  withheldAmount: string;
  grossAmount: string;
  allocations: ReadonlyArray<{ amount: string; withheldAmount: string }>;
}

function cents(s: string): number {
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** 依分攤列加總出實付／代扣／毛額（分攤的 amount 是毛額）。 */
export function allocationTotals(rows: AmountFields["allocations"]): Pick<AmountFields, "amount" | "withheldAmount" | "grossAmount"> {
  const gross = rows.reduce((s, r) => s + cents(r.amount), 0);
  const withheld = rows.reduce((s, r) => s + cents(r.withheldAmount), 0);
  return { amount: String((gross - withheld) / 100), withheldAmount: String(withheld / 100), grossAmount: String(gross / 100) };
}

/** 三格是不是剛好等於分攤加總；不等＝人填的（例如沒有分攤的印刷費），之後改分攤也不能蓋掉。 */
export function amountsFollowAllocations(s: AmountFields): boolean {
  const t = allocationTotals(s.allocations);
  return cents(s.withheldAmount) === cents(t.withheldAmount) && cents(s.grossAmount) === cents(t.grossAmount);
}

/** 換分攤列；`manual`＝三格被人改過 → 只換分攤，金額不動。分攤全移除時也保留金額（改成非專案支出時不用重打）。 */
export function withAllocations<S extends AmountFields>(s: S, allocations: S["allocations"], manual: boolean): S {
  const next = { ...s, allocations };
  return manual || allocations.length === 0 ? next : { ...next, ...allocationTotals(allocations) };
}

/** 填發票號碼：從空白變成有號碼時自動勾「已取得發票」；`unticked`＝人取消過 → 不再自動勾（清空重打也一樣）。清掉號碼不自動取消。 */
export function withInvoiceNo<S extends { invoiceNo: string; hasInvoice: boolean }>(s: S, invoiceNo: string, unticked = false): S {
  return { ...s, invoiceNo, hasInvoice: s.hasInvoice || (!unticked && !s.invoiceNo.trim() && !!invoiceNo.trim()) };
}

/* -------------------------------------------- 只登記在專案頁的已付期款 --- */

export interface ManualPaidTotals {
  monthCount: number;
  monthTotal: number;
  yearCount: number;
  yearTotal: number;
}

/** 本月／本年「直接在專案頁填放款日、沒有放款單」的期款（實付；期間同放款卡片：到今天為止）。 */
export function summarizeManualPaid(items: ReadonlyArray<Pick<ManualPaidPayment, "paidOn" | "paidAmount">>, today: string): ManualPaidTotals {
  const out: ManualPaidTotals = { monthCount: 0, monthTotal: 0, yearCount: 0, yearTotal: 0 };
  for (const it of items) {
    if (!it.paidOn || !today || it.paidOn > today || it.paidOn.slice(0, 4) !== today.slice(0, 4)) continue;
    const amount = it.paidAmount ?? 0;
    out.yearCount += 1;
    out.yearTotal += amount;
    if (it.paidOn.slice(0, 7) !== today.slice(0, 7)) continue;
    out.monthCount += 1;
    out.monthTotal += amount;
  }
  return out;
}

/** 專案頁「開放款單」：到應付清單並直接帶入這一期。 */
export function openDisbursementHref(subcontractPaymentId: string): string {
  return `/admin/disbursements?view=payables&pay=${encodeURIComponent(subcontractPaymentId)}`;
}
