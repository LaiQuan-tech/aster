"use client";
import { useCallback, useEffect, useState } from "react";
import { Button, ErrorText, Pill, inputCls, labelCls } from "@/components/admin-ui";
import { formatBankLine } from "@/lib/remittance";
import { similarNamePrompt, withSimilarNameConfirm } from "@/lib/vendor-name-binding";
import {
  addVendorBankAccount, disableVendorBankAccount, humanizeBankAccountError, listVendorBankAccounts, updateVendorBankAccount,
  type VendorBankAccount,
} from "@/lib/vendor-bank-accounts";

const EMPTY = { label: "", bankName: "", bankCode: "", bankAccount: "", accountHolder: "", changeReason: "" };

/**
 * 廠商的其他收款帳號（2026-12-10 會議）。主要帳戶仍在上方欄位編輯；這裡新增、改帳號都送雙人覆核，
 * 老闆／平台管理員核准前不能用來放款。migration 未套用（supported=false）時整塊不顯示。
 */
export function VendorBankAccounts({ vendorId, onReviewQueued }: { vendorId: string; onReviewQueued?: () => void }) {
  const [accounts, setAccounts] = useState<VendorBankAccount[] | null>(null);
  /** null＝沒開表單；"new"＝新增；其他＝改這個帳號。 */
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await listVendorBankAccounts(vendorId);
      setAccounts(r.supported ? r.accounts : null);
    } catch (err) {
      setError(humanizeBankAccountError(err));
    }
  }, [vendorId]);
  useEffect(() => {
    void load();
  }, [load]);

  async function run(fn: () => Promise<unknown>, done: string, queued = false) {
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      await fn();
      setMsg(done);
      setEditing(null);
      await load();
      if (queued) onReviewQueued?.();
    } catch (err) {
      setError(humanizeBankAccountError(err));
    } finally {
      setBusy(false);
    }
  }

  function open(a: VendorBankAccount | null) {
    setError(null);
    setMsg(null);
    setEditing(a?.id ?? "new");
    setForm(a ? { label: a.label, bankName: a.bankName ?? "", bankCode: a.bankCode ?? "", bankAccount: a.bankAccount ?? "", accountHolder: a.accountHolder ?? "", changeReason: "" } : EMPTY);
  }

  function submit() {
    const target = accounts?.find((a) => a.id !== null && a.id === editing) ?? null;
    const bank = { bankName: form.bankName.trim() || null, bankCode: form.bankCode.trim() || null, bankAccount: form.bankAccount.trim(), accountHolder: form.accountHolder.trim() };
    const label = form.label.trim();
    if (!label || !bank.bankAccount || !bank.accountHolder) {
      setError("名稱、帳號、戶名都要填。");
      return;
    }
    const bankChanged = !target || (["bankName", "bankCode", "bankAccount", "accountHolder"] as const).some((k) => (target[k] ?? "") !== (bank[k] ?? ""));
    if (target && bankChanged && !form.changeReason.trim()) {
      setError("更改帳號請填寫變更原因。");
      return;
    }
    if (target && bankChanged && label !== target.label) {
      setError("名稱與帳戶內容請分開修改：先存名稱，再送帳戶變更覆核。");
      return;
    }
    const reason = form.changeReason.trim();
    void run(
      () =>
        withSimilarNameConfirm(
          (_conflict, distinct) => {
            const extra = { ...(reason ? { changeReason: reason } : {}), ...(distinct ? { confirmDistinctReason: distinct } : {}) };
            if (!target) return addVendorBankAccount(vendorId, { label, ...bank, ...extra });
            return updateVendorBankAccount(vendorId, target.id!, { ...(label !== target.label ? { label } : {}), ...(bankChanged ? { ...bank, ...extra } : {}) });
          },
          (message) => window.prompt(message),
        ),
      bankChanged ? "已送覆核，老闆／平台管理員核准後才能用來放款。" : "已儲存。",
      bankChanged,
    );
  }

  if (!accounts) return error ? <ErrorText>{error}</ErrorText> : null;
  const field = (k: keyof typeof EMPTY, text: string, maxLength: number) => (
    <div>
      <label className={labelCls} htmlFor={`vba-${k}`}>{text}</label>
      <input id={`vba-${k}`} className={inputCls} maxLength={maxLength} value={form[k]} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))} />
    </div>
  );
  return (
    <section className="rounded-lg border border-gray-200 bg-white p-4" aria-label="收款帳號">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-gray-900">收款帳號（{accounts.length}）</h2>
        {editing === null && <Button type="button" variant="secondary" size="sm" onClick={() => open(null)}>新增帳號</Button>}
      </div>
      <p className="mb-3 text-xs text-gray-500">主要帳戶在上方欄位修改。新增或更改帳號需老闆／平台管理員（不能是申請人本人）核准後才能用來放款；預設帳號只影響放款單的預選。</p>
      {error && <div className="mb-2"><ErrorText>{error}</ErrorText></div>}
      {msg && <p role="status" className="mb-2 text-sm text-green-700">{msg}</p>}
      <ul className="divide-y divide-gray-100">
        {accounts.map((a) => (
          <li key={a.id ?? "primary"} className="flex flex-wrap items-center gap-2 py-2 text-sm">
            <div className="min-w-0 flex-1">
              <p className="font-medium text-gray-900">{a.label}</p>
              <p className="break-all text-xs text-gray-600">
                {a.bankAccount ? `${formatBankLine(a.bankName, a.bankCode)} ${a.bankAccount}　戶名 ${a.accountHolder ?? "—"}` : a.isPrimary ? "尚未填寫" : "核准後才會顯示帳號"}
              </p>
            </div>
            {a.isDefault && <Pill tone="blue">預設</Pill>}
            {a.changePending ? <Pill tone="amber">變更覆核中</Pill> : a.verified ? <Pill tone="green">已確認</Pill> : <Pill tone="gray">待確認</Pill>}
            {!a.isPrimary && (
              <>
                {a.verified && !a.changePending && (
                  <button type="button" disabled={busy} className="text-xs text-blue-600 underline disabled:opacity-50" onClick={() => void run(() => updateVendorBankAccount(vendorId, a.id!, { isDefault: !a.isDefault }), a.isDefault ? "預設已改回主要帳戶。" : "已設為預設。")}>
                    {a.isDefault ? "取消預設" : "設為預設"}
                  </button>
                )}
                {!a.changePending && <button type="button" disabled={busy} className="text-xs text-blue-600 underline disabled:opacity-50" onClick={() => open(a)}>修改</button>}
                {!a.changePending && (
                  <button
                    type="button"
                    disabled={busy}
                    className="text-xs text-red-600 underline disabled:opacity-50"
                    onClick={() => {
                      if (window.confirm(`停用「${a.label}」？停用後不能再用來放款，要再使用須重新新增並送覆核。`)) void run(() => disableVendorBankAccount(vendorId, a.id!), "已停用。");
                    }}
                  >
                    停用
                  </button>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      {editing !== null && (
        <div className="mt-3 grid gap-3 border-t border-gray-100 pt-3 sm:grid-cols-2">
          {field("label", "名稱 *（例：工程款專戶）", 40)}
          {field("accountHolder", "戶名 *", 120)}
          {field("bankName", "銀行", 60)}
          {field("bankCode", "銀行代碼", 20)}
          {field("bankAccount", "帳號 *（只填數字）", 40)}
          {editing !== "new" && field("changeReason", "變更原因（改帳號必填）", 500)}
          <div className="flex gap-2 sm:col-span-2">
            <Button type="button" onClick={submit} disabled={busy}>{busy ? "處理中…" : "送出"}</Button>
            <Button type="button" variant="secondary" onClick={() => setEditing(null)} disabled={busy}>取消</Button>
          </div>
        </div>
      )}
    </section>
  );
}
