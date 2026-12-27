/** 發薪紀錄（/payroll-payments，2026-12-27）：發薪日、現金／匯款、全年加總；發放確認後自動寄薪資條。型別與 API 手抄對齊。 */
import { apiFetch } from "./api-client";

export type PaymentMethod = "transfer" | "cash";
export const PAYMENT_METHOD_LABEL: Record<PaymentMethod, string> = { transfer: "匯款", cash: "現金" };

export interface PayrollPayment {
  id: string;
  paidOn: string;
  method: PaymentMethod;
  amount: number;
  note: string | null;
}

export interface PayrollPaymentPerson {
  employeeId: string;
  name: string;
  empNo: string | null;
  payslipId: string | null;
  finalized: boolean;
  net: number;
  paid: number;
  /** 還沒付的；負數＝付得比實發多（付款後薪資單又改過）。 */
  remaining: number;
  /** 已寄過最新內容的薪資條。 */
  emailed: boolean;
  defaultMethod: PaymentMethod;
  payments: PayrollPayment[];
}

export interface PeriodPayments {
  /** false＝資料庫更新 0219 還沒套用。 */
  available: boolean;
  period: string;
  autoEmail: boolean;
  mailConfigured: boolean;
  employees: PayrollPaymentPerson[];
}

export interface ConfirmPaymentsResult {
  recorded: number;
  skipped: Array<{ employeeId: string; reason: string }>;
  email: {
    status: "sent" | "off" | "not_configured" | "failed";
    sent: number;
    skipped: Array<{ employeeId: string; reason: string }>;
  };
}

export interface AnnualPerson {
  employeeId: string;
  empNo: string | null;
  name: string;
  salaryTransfer: number;
  salaryCash: number;
  festivalCash: number;
  overtimeCash: number;
  totalPaid: number;
}
export interface AnnualPayments {
  year: number;
  people: AnnualPerson[];
  missing: Array<{ employeeId: string; name: string; period: string; remaining: number }>;
}

const post = <T,>(path: string, body: object, method = "POST") => apiFetch<T>(path, { method, body: JSON.stringify(body) });

export const getPeriodPayments = (period: string) => apiFetch<PeriodPayments>(`/payroll-payments?period=${period}`);
export const confirmPayments = (body: {
  period: string;
  paidOn: string;
  entries: Array<{ employeeId: string; method: PaymentMethod; amount?: number }>;
  sendEmail: boolean;
}) => post<ConfirmPaymentsResult>("/payroll-payments/confirm", body);
export const updatePayment = (id: string, body: { paidOn?: string; method?: PaymentMethod }) => post<unknown>(`/payroll-payments/${id}`, body, "PATCH");
export const voidPayment = (id: string, reason: string) => post<{ id: string }>(`/payroll-payments/${id}/void`, { reason });
export const getAnnualPayments = (year: number) => apiFetch<AnnualPayments>(`/payroll-payments/annual?year=${year}`);
export const annualPaymentsExportPath = (year: number) => `/payroll-payments/annual.xlsx?year=${year}`;

/** 補登太久以前的發薪不該預設寄信給員工：發薪日在這天數以內才預設自動寄。 */
export const AUTO_EMAIL_WITHIN_DAYS = 45;
export function defaultSendEmail(settings: Pick<PeriodPayments, "autoEmail" | "mailConfigured">, paidOn: string, today: string): boolean {
  if (!settings.autoEmail || !settings.mailConfigured) return false;
  return (Date.parse(today) - Date.parse(paidOn)) / 86_400_000 <= AUTO_EMAIL_WITHIN_DAYS;
}

const SKIP_LABEL: Record<string, string> = {
  no_payslip: "沒有薪資單",
  not_finalized: "薪資單還沒定案",
  nothing_to_pay: "實發為 0",
  already_paid: "已經付清",
  exceeds_net: "金額超過實發",
  no_recipient: "沒有 email",
  send_failed: "寄送失敗",
  already_sent: "已寄過",
};
const listOf = (rows: Array<{ employeeId: string; reason: string }>, nameOf: (id: string) => string) =>
  rows.map((r) => `${nameOf(r.employeeId)}：${SKIP_LABEL[r.reason] ?? r.reason}`).join("、");

/** 發放確認後的結果文字：先講付款有沒有記好，再講信寄得如何。 */
export function confirmResultText(r: ConfirmPaymentsResult, nameOf: (id: string) => string): string {
  const parts = [`已記錄 ${r.recorded} 筆發薪`];
  if (r.skipped.length > 0) parts.push(`未記錄 ${r.skipped.length} 筆（${listOf(r.skipped, nameOf)}）`);
  if (r.recorded > 0) {
    if (r.email.status === "sent") {
      parts.push(`已寄出薪資條 ${r.email.sent} 封`);
      const failed = r.email.skipped.filter((s) => s.reason !== "already_sent");
      if (failed.length > 0) parts.push(`未寄出 ${failed.length} 封（${listOf(failed, nameOf)}），可按「補寄未寄出的」`);
    } else if (r.email.status === "failed") parts.push("薪資條寄送失敗，發薪紀錄不受影響，可按「補寄未寄出的」");
    else if (r.email.status === "not_configured") parts.push("系統還沒設定寄信，薪資條沒有寄出");
    else parts.push("這次沒有寄薪資條");
  }
  return `${parts.join("；")}。`;
}
