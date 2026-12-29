/**
 * 廠商多收款帳號（2026-12-10 會議）。主要帳戶＝名冊上那組（id 為 null），其他帳號另存；
 * 新增與改帳號一律送雙人覆核（老闆／平台管理員核准後才生效）。後端守門為準，這裡只做選單與提示。
 */
import { apiErrorMessage, apiFetch } from "./api-client";
import type { Vendor } from "./company-api";

export interface VendorBankAccount {
  /** null＝主要帳戶（名冊那組）。 */
  id: string | null;
  isPrimary: boolean;
  label: string;
  bankCode: string | null;
  bankName: string | null;
  bankAccount: string | null;
  accountHolder: string | null;
  isDefault: boolean;
  disabled: boolean;
  verified: boolean;
  changePending: boolean;
}
export interface VendorBankAccountInput {
  label: string;
  bankCode?: string | null;
  bankName?: string | null;
  bankAccount: string;
  accountHolder: string;
  changeReason?: string;
  confirmDistinctReason?: string;
}

const base = (vendorId: string) => `/vendors/${vendorId}/bank-accounts`;
export function listVendorBankAccounts(vendorId: string) {
  return apiFetch<{ supported: boolean; accounts: VendorBankAccount[] }>(base(vendorId));
}
export function addVendorBankAccount(vendorId: string, body: VendorBankAccountInput) {
  return apiFetch<{ id: string }>(base(vendorId), { method: "POST", body: JSON.stringify(body) });
}
export function updateVendorBankAccount(vendorId: string, id: string, body: Partial<VendorBankAccountInput> & { isDefault?: boolean }) {
  return apiFetch<{ id: string }>(`${base(vendorId)}/${id}`, { method: "PATCH", body: JSON.stringify(body) });
}
export function disableVendorBankAccount(vendorId: string, id: string) {
  return apiFetch<{ id: string }>(`${base(vendorId)}/${id}/disable`, { method: "POST" });
}

const tail = (s: string | null) => (s ? `****${s.replace(/\D/g, "").slice(-4)}` : "未填帳號");
export function bankAccountOptionLabel(a: VendorBankAccount): string {
  return [a.label, a.bankName, tail(a.bankAccount), a.accountHolder].filter(Boolean).join("・") + (a.isDefault ? "（預設）" : "");
}

/** 放款單載入帳號清單的結果；vendorId＝是哪一家的。accounts null＝不支援（migration 未套用）或載入失敗。 */
export interface BankAccountsLoad {
  vendorId: string;
  accounts: VendorBankAccount[] | null;
  error: boolean;
}
export type BankAccountsState = "none" | "loading" | "ready" | "error";

/** 換廠商後、新清單載到前一律算載入中（不拿前一家的結果）；vendorId 空＝不需要清單。 */
export function bankAccountsState(vendorId: string, load: BankAccountsLoad | null): BankAccountsState {
  if (!vendorId) return "none";
  if (!load || load.vendorId !== vendorId) return "loading";
  return load.error ? "error" : "ready";
}

/** 還不能確定匯到哪個帳號就不能送出；null＝可送。 */
export function bankAccountsBlockMessage(state: BankAccountsState): string | null {
  if (state === "loading") return "正在載入這家廠商的收款帳號，請稍候再送出。";
  if (state === "error") return "收款帳號載入失敗，無法確認要匯到哪個帳號，暫時不能送出。";
  return null;
}

/** 不是主要帳戶時的明確提示（自動帶入預設帳號時最容易沒注意到）。 */
export function nonPrimaryAccountNotice(a: VendorBankAccount): string {
  return `這張單會匯到「${a.label}」（${[a.bankName, tail(a.bankAccount), a.accountHolder].filter(Boolean).join("・")}），不是主要帳戶。${a.isDefault ? "因為它是這家廠商的預設帳號，要改請在下方選擇。" : ""}`;
}

/** 放款單可選的帳號：主要帳戶＋已確認、未停用、沒有變更待覆核的其他帳號；單上目前選的那個一律保留（才看得到狀態）。 */
export function selectableBankAccounts(accounts: VendorBankAccount[], currentId: string | null): VendorBankAccount[] {
  return accounts.filter((a) => a.isPrimary || a.id === currentId || (a.verified && !a.disabled && !a.changePending));
}

/** 新放款單預選：預設帳號可用就選它，否則主要帳戶（null）。 */
export function defaultBankAccountId(accounts: VendorBankAccount[]): string | null {
  return accounts.find((a) => !a.isPrimary && a.isDefault && a.verified && !a.disabled && !a.changePending)?.id ?? null;
}

/** 把選到的帳號套在廠商上，讓表單原有的「照名冊帶入／與名冊不同／尚待確認」判斷沿用同一套。 */
export function vendorWithBankAccount(vendor: Vendor, account: VendorBankAccount | null | undefined): Vendor {
  if (!account || account.isPrimary) return vendor;
  return {
    ...vendor,
    bankName: account.bankName,
    bankCode: account.bankCode,
    bankAccount: account.bankAccount,
    accountHolder: account.accountHolder,
    bankVerified: account.verified,
    // 主要帳戶變更待覆核時整家都擋（與後端一致）。
    bankChangePending: account.changePending || vendor.bankChangePending === true,
  };
}

const ERR: Record<string, string> = {
  vendor_bank_change_pending: "這家廠商已有一筆帳戶變更待覆核，請先完成覆核或取消後再送。",
  vendor_bank_account_duplicate: "這家廠商已經有同一個帳號。",
  bank_required: "請填銀行名稱或銀行代碼。",
  change_reason_required: "請填寫變更原因。",
  vendor_bank_unverified: "這個帳號尚未經老闆／平台管理員確認，不能設為預設。",
  vendor_has_open_disbursements: "還有未匯款的放款單使用這個帳號，請先作廢或匯款後再改。",
  no_bank_change_reviewer: "目前沒有可核准的老闆或平台管理員（申請人以外），請先指定。",
  migration_required: "此功能尚未開通，暫時只能使用主要帳戶。",
  invalid_body: "欄位格式不對：帳號只能填數字（可含空格或 -），名稱與戶名必填。",
  label_change_separate: "名稱與帳戶內容請分開修改：先存名稱，再送帳戶變更覆核。",
  forbidden: "沒有權限（限會計與 HR）。",
  not_found: "找不到這個帳號（可能已停用）。",
};
export function humanizeBankAccountError(err: unknown): string {
  const body = (err as { body?: { error?: unknown; message?: unknown } } | null)?.body;
  const code = body?.error;
  if (code === "invalid_account_label" && typeof body?.message === "string") return body.message;
  if (typeof code === "string" && ERR[code]) return ERR[code];
  const msg = err instanceof Error ? err.message : "";
  for (const [k, text] of Object.entries(ERR)) if (msg.includes(k)) return text;
  return apiErrorMessage(err, "處理失敗");
}
