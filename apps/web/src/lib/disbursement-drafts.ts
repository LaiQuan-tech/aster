/**
 * 代廠商請款（承辦建放款草稿並簽收，I-13）：員工端 `/ess/expenses/vendor`；API /my/disbursement-drafts。
 * 承辦簽收後自動送：經理 → 會計 → 老闆 → 放款。承辦看不到收款帳號，帳戶一律照廠商名冊。
 */
import { apiFetch, type ApiError } from "./api-client";
import { humanizeDisbursementError, type Disbursement } from "./disbursements-api";

export interface DraftPaymentOption {
  subcontractPaymentId: string;
  projectCode: string | null;
  projectName: string;
  vendorName: string | null;
  item: string | null;
  installmentNo: number;
  grossAmount: number;
  withheldAmount: number;
  netAmount: number;
  payingCompanyId: string | null;
  acceptedOn: string | null;
}

export interface DraftOptions {
  payments: DraftPaymentOption[];
  companies: Array<{ id: string; name: string }>;
  vendors: Array<{ id: string; name: string }>;
}

export interface DraftStep {
  stepOrder: number;
  round: number;
  decision: "pending" | "approved" | "rejected";
  candidateNames: string[];
  comment: string | null;
  actedByName: string | null;
}

export type HandlerDraft = Disbursement & { approvalSteps: DraftStep[] };

export interface DraftForm {
  kind: "payment" | "general";
  paymentId: string;
  vendorId: string;
  companyId: string;
  amount: string;
  purpose: string;
  invoiceNo: string;
  received: boolean;
  confirmNonInstallment: boolean;
}

export const EMPTY_DRAFT_FORM: DraftForm = {
  kind: "payment",
  paymentId: "",
  vendorId: "",
  companyId: "",
  amount: "",
  purpose: "",
  invoiceNo: "",
  received: false,
  confirmNonInstallment: false,
};

/** 付款公司預設：期款指定的公司 → 上一張單用的公司 → 自己所屬公司 → 只有一家時就那一家。 */
export function defaultCompanyId(
  companies: ReadonlyArray<{ id: string }>,
  ...candidates: Array<string | null | undefined>
): string {
  const ids = new Set(companies.map((c) => c.id));
  return candidates.find((id): id is string => !!id && ids.has(id)) ?? (companies.length === 1 ? companies[0].id : "");
}

export function buildDraftBody(f: DraftForm): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const amount = Number(f.amount);
  if (f.kind === "payment" && !f.paymentId) return { ok: false, error: "請選擇要請款的期款" };
  if (f.kind === "general" && !f.vendorId) return { ok: false, error: "請選擇廠商" };
  if (f.kind === "general" && !(f.amount.trim() && Number.isFinite(amount) && amount > 0)) return { ok: false, error: "請填寫金額" };
  if (f.kind === "general" && !f.purpose.trim()) return { ok: false, error: "請填寫用途" };
  if (!f.companyId) return { ok: false, error: "請選擇付款公司" };
  if (!f.received) return { ok: false, error: "請先勾選「已確認收到，金額正確」" };
  const invoiceNo = f.invoiceNo.trim();
  return {
    ok: true,
    body: {
      payingCompanyId: f.companyId,
      ...(f.kind === "payment"
        ? { subcontractPaymentId: f.paymentId }
        : { vendorId: f.vendorId, amount, purpose: f.purpose.trim(), ...(f.confirmNonInstallment ? { confirmNonInstallment: true } : {}) }),
      ...(invoiceNo ? { hasInvoice: true, invoiceNo } : {}),
      received: true,
    },
  };
}

/** 一行進度：員工看得懂現在卡在誰。 */
export function draftProgressText(d: HandlerDraft): string {
  if (d.status === "paid") return `已匯款${d.paidOn ? `（${d.paidOn}）` : ""}`;
  if (d.status === "approved") return "已核准，等會計匯款";
  if (d.status === "pending_approval") {
    const step = d.approvalSteps.find((s) => s.round === d.approvalRound && s.decision === "pending" && s.stepOrder === d.currentStep);
    return step?.candidateNames.length ? `等 ${step.candidateNames.join("、")} 簽核` : "簽核中";
  }
  if (d.status === "void") return "已取消";
  const reason = draftRejectReason(d);
  return reason !== null ? `已退回${reason ? `：${reason}` : ""}` : "還沒送簽";
}

/** 被退回的原因（取最後一次）；不是退回的單 → null。 */
export function draftRejectReason(d: HandlerDraft): string | null {
  if (d.status !== "draft") return null;
  const rejected = d.approvalSteps.filter((s) => s.round === d.approvalRound && s.decision === "rejected").pop();
  return rejected ? (rejected.comment ?? "") : null;
}

/** 後端這幾支都附中文說明，優先用；沒有才查放款共用的錯誤碼表。 */
export function draftErrorMessage(err: unknown, fallback: string): string {
  const server = (err as ApiError | null)?.serverMessage;
  return server?.trim() ? server : humanizeDisbursementError(err, fallback);
}

export interface DraftResult {
  disbursement: Disbursement;
  submitError: { error: string; message?: string } | null;
}

const BASE = "/my/disbursement-drafts";
export const getDraftOptions = () => apiFetch<DraftOptions>(`${BASE}/options`);
export const getMyDrafts = () => apiFetch<{ drafts: HandlerDraft[] }>(BASE);
export const createDraft = (body: Record<string, unknown>) =>
  apiFetch<DraftResult>(BASE, { method: "POST", body: JSON.stringify(body) });
export const resubmitDraft = (id: string, body: Record<string, unknown>) =>
  apiFetch<DraftResult>(`${BASE}/${encodeURIComponent(id)}/resubmit`, { method: "POST", body: JSON.stringify(body) });
export const cancelDraft = (id: string) => apiFetch<unknown>(`${BASE}/${encodeURIComponent(id)}/cancel`, { method: "POST" });
