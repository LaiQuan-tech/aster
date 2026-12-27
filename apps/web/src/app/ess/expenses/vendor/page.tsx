"use client";

/**
 * 代廠商請款 `/ess/expenses/vendor`（I-13）：承辦或經理建放款草稿並簽收，系統自動送 經理 → 會計 → 老闆 → 放款。
 * 專案期款只要選期別：廠商、金額、代扣、付款公司都自動帶入。收款帳號由系統照廠商名冊帶，這裡不顯示。
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { MoneyInput } from "@/components/MoneyInput";
import { SearchableSelect } from "@/components/SearchableSelect";
import { Button, Card, EmptyState, Field, InlineError, Input, Pill, Segmented, Skeleton, type PillTone } from "@/components/ess-ui";
import {
  buildDraftBody,
  cancelDraft,
  createDraft,
  defaultCompanyId,
  draftErrorMessage,
  draftProgressText,
  EMPTY_DRAFT_FORM,
  getDraftOptions,
  getMyDrafts,
  resubmitDraft,
  type DraftForm,
  type DraftOptions,
  type DraftResult,
  type HandlerDraft,
} from "@/lib/disbursement-drafts";
import type { DisbursementStatus } from "@/lib/disbursements-api";
import { useEssPageTitle } from "@/components/ess-page-title";
import { useEssState } from "@/lib/ess-state";
import { formatMoney3 as fmtMoney } from "@/lib/money";

const STATUS: Record<DisbursementStatus, { label: string; tone: PillTone }> = {
  draft: { label: "待處理", tone: "amber" },
  pending_approval: { label: "簽核中", tone: "blue" },
  approved: { label: "待匯款", tone: "green" },
  paid: { label: "已匯款", tone: "gray" },
  void: { label: "已取消", tone: "gray" },
};

const sentText = (r: DraftResult) =>
  r.submitError
    ? { ok: false, text: `單已建好（${r.disbursement.disbursementNo}），但還沒送簽：${r.submitError.message ?? "請聯絡會計"}。處理好後在下方按「重新送簽」。` }
    : { ok: true, text: `已簽收並送簽（${r.disbursement.disbursementNo}）` };

function DraftRow({ d, onChanged }: { d: HandlerDraft; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [received, setReceived] = useState(false);
  const [amount, setAmount] = useState(String(d.amount));
  // 期款的金額由專案決定，只有一般支出能改。
  const editableAmount = d.status === "draft" && d.allocations.length === 0;

  async function run(work: () => Promise<string | null>) {
    setBusy(true);
    setError(null);
    try {
      const problem = await work();
      await onChanged();
      setError(problem);
    } catch (err) {
      setError(draftErrorMessage(err, "操作失敗，請稍後再試"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="py-3 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-base font-medium text-gray-900">{d.payeeName}</p>
          <p className="break-words text-gray-500">{[d.disbursementNo, d.purpose].filter(Boolean).join("・")}</p>
        </div>
        <div className="shrink-0 text-right">
          <p className="font-semibold text-gray-900">{fmtMoney(d.amount)}</p>
          <Pill tone={STATUS[d.status].tone}>{STATUS[d.status].label}</Pill>
        </div>
      </div>
      <p className="mt-1 text-gray-600">{draftProgressText(d)}</p>
      {d.status === "draft" && (
        <div className="mt-2 space-y-2 rounded-xl bg-gray-50 p-3">
          {editableAmount && (
            <Field label="金額" htmlFor={`amt-${d.id}`}>
              <MoneyInput fieldStyle id={`amt-${d.id}`} value={amount} onValueChange={setAmount} />
            </Field>
          )}
          <label className="flex min-h-11 items-center gap-3">
            <input type="checkbox" className="h-5 w-5" checked={received} onChange={(e) => setReceived(e.target.checked)} />
            已確認收到，金額正確
          </label>
          <div className="flex gap-2">
            <Button
              className="flex-1"
              loading={busy}
              disabled={!received}
              onClick={() =>
                void run(async () => {
                  const next = Number(amount);
                  const r = await resubmitDraft(d.id, { received: true, ...(editableAmount && next > 0 && next !== d.amount ? { amount: next } : {}) });
                  return r.submitError ? (r.submitError.message ?? "還是無法送簽，請聯絡會計") : null;
                })
              }
            >
              重新送簽
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                if (window.confirm(`確定取消 ${d.disbursementNo}？`)) void run(async () => (await cancelDraft(d.id), null));
              }}
            >
              取消這張
            </Button>
          </div>
        </div>
      )}
      <InlineError className="mt-2">{error}</InlineError>
    </li>
  );
}

export default function VendorDraftPage() {
  const { me } = useEssState();
  useEssPageTitle("代廠商請款");
  const [options, setOptions] = useState<DraftOptions | null>(null);
  const [drafts, setDrafts] = useState<HandlerDraft[] | null>(null);
  const [form, setForm] = useState<DraftForm>(EMPTY_DRAFT_FORM);
  const [companyTouched, setCompanyTouched] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needConfirm, setNeedConfirm] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [o, d] = await Promise.all([getDraftOptions(), getMyDrafts()]);
      setOptions(o);
      setDrafts(d.drafts);
      setLoadError(null);
      // 沒有可請款的期款（不是專案負責人）→ 直接給一般支出表單，少按一下。
      if (o.payments.length === 0) setForm((f) => ({ ...f, kind: "general" }));
    } catch (err) {
      setLoadError(draftErrorMessage(err, "載入失敗，請稍後再試"));
    }
  }, []);
  useEffect(() => void load(), [load]);

  const set = (patch: Partial<DraftForm>) => {
    setForm((f) => ({ ...f, ...patch }));
    setError(null);
  };
  const payment = options?.payments.find((p) => p.subcontractPaymentId === form.paymentId) ?? null;
  const autoCompany = useMemo(
    () => (options ? defaultCompanyId(options.companies, form.kind === "payment" ? payment?.payingCompanyId : null, drafts?.[0]?.payingCompanyId, me?.companyId) : ""),
    [options, form.kind, payment, drafts, me?.companyId],
  );
  const companyId = companyTouched ? form.companyId : autoCompany;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const built = buildDraftBody({ ...form, companyId });
    if (!built.ok) return setError(built.error);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(sentText(await createDraft(built.body)));
      setForm({ ...EMPTY_DRAFT_FORM, kind: form.kind });
      setCompanyTouched(false);
      setNeedConfirm(false);
      await load();
    } catch (err) {
      // 這家廠商還有未付的專案期款：請承辦確認這筆不是期款，再送一次。
      if ((err as { code?: string }).code === "vendor_has_unpaid_installments") setNeedConfirm(true);
      setError(draftErrorMessage(err, "送出失敗，請稍後再試"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card title="代廠商請款">
        <p className="mb-4 text-sm text-gray-500">收到廠商的東西或服務後在這裡簽收，會依序送經理、會計、老闆簽核，再由會計匯款。</p>
        {notice && (
          <p role="status" className={`mb-3 rounded-xl px-3 py-2 text-sm ${notice.ok ? "bg-green-50 text-green-800" : "bg-amber-50 text-amber-800"}`}>
            {notice.text}
          </p>
        )}
        <InlineError className="mb-3">{loadError}</InlineError>
        {!options && !loadError && <Skeleton lines={4} />}
        {options && (
          <form onSubmit={onSubmit} className="space-y-4" noValidate>
            {options.payments.length > 0 && (
              <Segmented
                aria-label="請款種類"
                options={[
                  { value: "payment", label: "專案期款" },
                  { value: "general", label: "一般支出" },
                ]}
                value={form.kind}
                onChange={(kind) => set({ kind })}
              />
            )}
            {form.kind === "payment" ? (
              <>
                <Field label="哪一期" htmlFor="pay" required>
                  <SearchableSelect
                    id="pay"
                    options={options.payments.map((p) => {
                      const label = `${p.vendorName ?? "廠商"}｜${p.projectCode ?? p.projectName}｜第 ${p.installmentNo} 期`;
                      return { id: p.subcontractPaymentId, label, searchText: `${label} ${p.projectName} ${p.item ?? ""}` };
                    })}
                    value={form.paymentId}
                    onChange={(paymentId) => set({ paymentId })}
                    placeholder="輸入廠商或專案搜尋"
                    emptyLabel="請選擇"
                    ariaLabel="哪一期"
                  />
                </Field>
                {payment && (
                  <dl className="grid grid-cols-[4rem_1fr] gap-x-2 gap-y-1.5 rounded-xl bg-gray-50 p-3 text-sm">
                    <dt className="text-gray-500">專案</dt>
                    <dd className="break-words">{payment.projectName}</dd>
                    {payment.item && (
                      <>
                        <dt className="text-gray-500">項目</dt>
                        <dd className="break-words">{payment.item}</dd>
                      </>
                    )}
                    <dt className="text-gray-500">實付</dt>
                    <dd className="font-semibold">
                      {fmtMoney(payment.netAmount)}
                      {payment.withheldAmount > 0 && <span className="font-normal text-gray-500">（代扣 {fmtMoney(payment.withheldAmount)}）</span>}
                    </dd>
                  </dl>
                )}
              </>
            ) : (
              <>
                <Field label="廠商" htmlFor="vendor" required hint="找不到廠商時，請會計先建檔。">
                  <SearchableSelect
                    id="vendor"
                    options={options.vendors.map((v) => ({ id: v.id, label: v.name, searchText: v.name }))}
                    value={form.vendorId}
                    onChange={(vendorId) => {
                      setNeedConfirm(false);
                      set({ vendorId, confirmNonInstallment: false });
                    }}
                    placeholder="輸入廠商名稱搜尋"
                    emptyLabel="請選擇"
                    ariaLabel="廠商"
                  />
                </Field>
                <Field label="金額" htmlFor="amount" required>
                  <MoneyInput fieldStyle id="amount" value={form.amount} onValueChange={(amount) => set({ amount })} />
                </Field>
                <Field label="用途" htmlFor="purpose" required>
                  <Input id="purpose" value={form.purpose} maxLength={500} placeholder="例：圖說印刷、快遞" onChange={(e) => set({ purpose: e.target.value })} />
                </Field>
              </>
            )}
            <Field label="付款公司" htmlFor="company" required>
              <SearchableSelect
                id="company"
                options={options.companies.map((c) => ({ id: c.id, label: c.name, searchText: c.name }))}
                value={companyId}
                onChange={(id) => {
                  setCompanyTouched(true);
                  set({ companyId: id });
                }}
                emptyLabel="請選擇"
                ariaLabel="付款公司"
              />
            </Field>
            <Field label="發票號碼（有才填）" htmlFor="invoice">
              <Input id="invoice" value={form.invoiceNo} maxLength={40} autoCapitalize="characters" onChange={(e) => set({ invoiceNo: e.target.value })} />
            </Field>
            {needConfirm && (
              <label className="flex min-h-11 items-center gap-3 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900">
                <input type="checkbox" className="h-5 w-5" checked={form.confirmNonInstallment} onChange={(e) => set({ confirmNonInstallment: e.target.checked })} />
                這筆不是專案期款，是另外的支出
              </label>
            )}
            <label className="flex min-h-12 items-center gap-3 rounded-xl border border-gray-200 px-3 py-2 text-base">
              <input type="checkbox" className="h-5 w-5" checked={form.received} onChange={(e) => set({ received: e.target.checked })} />
              已確認收到，金額正確
            </label>
            <InlineError>{error}</InlineError>
            <Button type="submit" block size="lg" loading={busy}>
              簽收並送簽
            </Button>
          </form>
        )}
      </Card>
      {drafts && (
        <Card title="我送的請款">
          {drafts.length === 0 ? (
            <EmptyState title="還沒有送過" />
          ) : (
            <ul className="-my-1 divide-y divide-gray-100">
              {drafts.map((d) => (
                <DraftRow key={`${d.id}-${d.updatedAt ?? d.status}`} d={d} onChanged={load} />
              ))}
            </ul>
          )}
        </Card>
      )}
    </div>
  );
}
