"use client";

/**
 * 月結發薪「確認發薪」卡（2026-12-27 會議 0914／0807）：
 *   ① 記下發薪日、每人匯款或現金、金額（預設帶還沒付的全部；要拆現金＋匯款就改金額分兩次記）
 *   ② 確認後自動把薪資條寄給本人（可關；寄不出去不影響發薪紀錄，可補寄）；也可一次列印全部薪資條
 *   ③ 年底每人全年加總匯出（報稅用）
 * 只記錄錢怎麼付出去，不改薪資單、不影響定案與鎖定。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Card, ErrorText, Input } from "@/components/admin-ui";
import { WholeGroupNote } from "@/components/CompanySwitcher";
import { MoneyInput } from "@/components/MoneyInput";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { saveTenantSettings } from "@/lib/admin-api";
import { apiDownload, apiErrorMessage } from "@/lib/api-client";
import { sendPayslipsBatch } from "@/lib/cash-payouts-api";
import { TAIPEI_TZ, todayKey } from "@/lib/ess-format";
import { invalidateBranding } from "@/lib/ess-state";
import {
  PAYMENT_METHOD_LABEL,
  annualPaymentsExportPath,
  confirmPayments,
  confirmResultText,
  defaultSendEmail,
  getAnnualPayments,
  getPeriodPayments,
  updatePayment,
  voidPayment,
  type AnnualPayments,
  type PaymentMethod,
  type PayrollPayment,
  type PayrollPaymentPerson,
  type PeriodPayments,
} from "@/lib/payroll-payments-api";
import { money, printPayslips, SEND_SKIP_LABEL, type PayslipRow } from "./payslip-bits";

interface Draft {
  checked: boolean;
  method: PaymentMethod;
  amount: string;
}
const canPay = (p: PayrollPaymentPerson) => p.finalized && p.remaining > 0;
const draftOf = (p: PayrollPaymentPerson): Draft => ({ checked: canPay(p), method: p.defaultMethod, amount: String(p.remaining) });

export function PayrollPaymentsCard({ period, ready, refreshKey, payslips, empName, onChanged }: {
  period: string;
  /** 頁面月份已決定（避免先抓一次當月再換）。 */
  ready: boolean;
  refreshKey: number;
  payslips: readonly PayslipRow[];
  empName: (id: string) => string;
  onChanged: () => Promise<void> | void;
}) {
  const today = todayKey(TAIPEI_TZ);
  const [data, setData] = useState<PeriodPayments | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [paidOn, setPaidOn] = useState(today);
  /** null＝照預設（設定＋發薪日遠近），使用者勾過才固定。 */
  const [emailChoice, setEmailChoice] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const res = await getPeriodPayments(period);
      if (mine !== seq.current) return;
      setData(res);
      setDrafts(Object.fromEntries(res.employees.map((p) => [p.employeeId, draftOf(p)])));
      setError(null);
    } catch (err) {
      if (mine === seq.current) setError(apiErrorMessage(err, "發薪紀錄載入失敗"));
    }
  }, [period]);
  useEffect(() => {
    if (ready) void load();
  }, [load, ready, refreshKey]);
  useEffect(() => {
    setMessage(null);
    setEmailChoice(null);
  }, [period]);

  const current = data?.period === period ? data : null;
  const people = useMemo(() => current?.employees ?? [], [current]);
  const nameOf = (id: string) => people.find((p) => p.employeeId === id)?.name ?? empName(id);
  const chosen = people.filter((p) => canPay(p) && drafts[p.employeeId]?.checked);
  const amountOf = (p: PayrollPaymentPerson) => Number(drafts[p.employeeId]?.amount || 0);
  const invalid = chosen.filter((p) => amountOf(p) <= 0 || amountOf(p) > p.remaining);
  const total = (method: PaymentMethod) => chosen.filter((p) => drafts[p.employeeId]?.method === method).reduce((s, p) => s + amountOf(p), 0);
  const sendEmail = current ? (emailChoice ?? defaultSendEmail(current, paidOn, today)) : false;
  const finalizedSlips = payslips.filter((p) => p.status === "finalized");
  const unsent = people.filter((p) => p.finalized && !p.emailed).length;
  const patch = (id: string, next: Partial<Draft>) => setDrafts((d) => ({ ...d, [id]: { ...d[id]!, ...next } }));

  /** 動作共用：鎖按鈕、顯示結果或原因、重抓。 */
  async function run(action: () => Promise<string>, fallback: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const text = await action();
      await Promise.all([load(), onChanged()]);
      setMessage(text);
    } catch (err) {
      setError(apiErrorMessage(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  function onConfirm() {
    const text = `確認 ${period} 薪資已於 ${paidOn} 發給 ${chosen.length} 人？\n匯款 ${money(total("transfer"))} 元、現金 ${money(total("cash"))} 元。` +
      (sendEmail ? "\n確認後會自動把薪資條寄給這些人（已寄過的不重寄）。" : "\n這次不寄薪資條。");
    if (!confirm(text)) return;
    void run(async () => confirmResultText(await confirmPayments({
      period,
      paidOn,
      sendEmail,
      entries: chosen.map((p) => ({ employeeId: p.employeeId, method: drafts[p.employeeId]!.method, amount: amountOf(p) })),
    }), nameOf), "發薪紀錄儲存失敗");
  }

  function onResend() {
    if (!confirm(`把 ${period} 還沒寄出的 ${unsent} 張薪資條寄給本人？已寄過的不會重寄。`)) return;
    void run(async () => {
      const res = await sendPayslipsBatch(period, true);
      const failed = res.skipped.filter((s) => s.reason !== "not_finalized" && s.reason !== "already_sent");
      return `已補寄 ${res.sent} 張` + (failed.length > 0 ? `；未寄出 ${failed.length} 張（${failed.map((s) => `${nameOf(s.employeeId)}：${SEND_SKIP_LABEL[s.reason] ?? s.reason}`).join("、")}）` : "") + "。";
    }, "補寄失敗");
  }

  async function toggleAuto(next: boolean) {
    await run(async () => {
      await saveTenantSettings({ features: { payroll: { autoEmailPayslips: next } } });
      invalidateBranding();
      setEmailChoice(null);
      return next ? "已開啟：確認發薪後自動寄薪資條。" : "已關閉：確認發薪後不會自動寄薪資條。";
    }, "設定儲存失敗");
  }

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">確認發薪</h2>
          <p className="mt-1 text-sm text-gray-600">錢發出去後在這裡記發薪日與匯款／現金，薪資條會自動寄給本人。只收已定案的薪資單。</p>
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" className="h-5 w-5" checked={current?.autoEmail ?? true} disabled={!current || busy} onChange={(e) => void toggleAuto(e.target.checked)} />
          確認後自動寄薪資條
        </label>
      </div>
      <WholeGroupNote className="mt-2">這裡列的是全集團所有人，不只目前選的公司；只會記錄有勾選的人。</WholeGroupNote>
      {error && <div className="mt-3"><ErrorText>{error}</ErrorText></div>}
      {message && <p role="status" className="mt-3 break-words text-sm text-green-700">{message}</p>}

      {!current ? (
        !error && <p className="mt-3 text-sm text-gray-400">載入中…</p>
      ) : !current.available ? (
        <p className="mt-3 text-sm text-amber-700">發薪紀錄要先套用資料庫更新 0219 才能使用；薪資執行、定案與寄送不受影響。</p>
      ) : people.length === 0 ? (
        <p className="mt-3 text-sm text-gray-400">{period} 還沒有薪資單。</p>
      ) : (
        <>
          <StickyTableScroll className="mt-3">
            <table className="w-full min-w-[680px] text-left text-sm" data-testid="payroll-payments">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  <th className="py-2 pr-3">發放</th>
                  <th className="py-2 pr-3">員工</th>
                  <th className="py-2 pr-3 text-right">實發</th>
                  <th className="py-2 pr-3">方式</th>
                  <th className="py-2 pr-3 text-right">這次金額</th>
                  <th className="py-2 pr-3">已記錄</th>
                  <th className="py-2">薪資條</th>
                </tr>
              </thead>
              <tbody>
                {people.map((p) => {
                  const d = drafts[p.employeeId] ?? draftOf(p);
                  const payable = canPay(p);
                  return (
                    <tr key={p.employeeId} className="border-b border-gray-50 align-top">
                      <td className="py-2 pr-3">
                        <input type="checkbox" className="h-5 w-5" aria-label={`發放 ${p.name}`} checked={payable && d.checked} disabled={!payable || busy} onChange={(e) => patch(p.employeeId, { checked: e.target.checked })} />
                      </td>
                      <td className="whitespace-nowrap py-2 pr-3 font-medium text-gray-900">{p.empNo ? `${p.empNo} · ` : ""}{p.name}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{money(p.net)}</td>
                      <td className="py-2 pr-3">
                        {payable ? (
                          <select aria-label={`${p.name} 發放方式`} className="rounded-md border border-gray-300 px-2 py-1 text-sm" value={d.method} disabled={busy} onChange={(e) => patch(p.employeeId, { method: e.target.value as PaymentMethod })}>
                            <option value="transfer">匯款</option>
                            <option value="cash">現金</option>
                          </select>
                        ) : (
                          <span className="text-gray-400">{!p.finalized ? "未定案" : p.remaining < 0 ? <span className="text-red-700">多付 {money(-p.remaining)}</span> : p.net > 0 ? "已付清" : "—"}</span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right">
                        {payable && (
                          <MoneyInput
                            aria-label={`${p.name} 這次金額`}
                            aria-invalid={d.checked && (amountOf(p) <= 0 || amountOf(p) > p.remaining)}
                            className="w-28 rounded-md border border-gray-300 px-2 py-1 text-right text-sm aria-[invalid=true]:border-red-500"
                            allowDecimal
                            value={d.amount}
                            disabled={busy}
                            onValueChange={(v) => patch(p.employeeId, { amount: v })}
                          />
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        {p.payments.map((pay) => <PaymentLine key={pay.id} pay={pay} name={p.name} busy={busy} run={run} />)}
                      </td>
                      <td className="whitespace-nowrap py-2 text-xs text-gray-500">{p.emailed ? "已寄" : p.finalized ? "未寄" : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </StickyTableScroll>

          <div className="mt-4 flex flex-wrap items-end gap-3">
            <label className="block text-xs font-medium text-gray-500">
              發薪日期
              <Input type="date" value={paidOn} onChange={(e) => e.target.value && setPaidOn(e.target.value)} className="mt-1 w-44" />
            </label>
            <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" className="h-5 w-5" checked={sendEmail} disabled={!current.mailConfigured || busy} onChange={(e) => setEmailChoice(e.target.checked)} />
              這次寄薪資條{current.mailConfigured ? "" : "（系統還沒設定寄信）"}
            </label>
            <Button onClick={onConfirm} disabled={busy || chosen.length === 0 || invalid.length > 0} data-testid="payroll-confirm-pay">
              {busy ? "處理中…" : `確認已發薪（${chosen.length} 人）`}
            </Button>
            <span className="pb-2 text-xs tabular-nums text-gray-500">匯款 {money(total("transfer"))}　現金 {money(total("cash"))}</span>
          </div>
          {invalid.length > 0 && <p role="alert" className="mt-2 text-sm text-red-600">金額要大於 0、不能超過還沒付的：{invalid.map((p) => p.name).join("、")}</p>}
        </>
      )}

      <div className="mt-4 flex flex-wrap gap-2 border-t border-gray-100 pt-4">
        <Button variant="secondary" size="sm" disabled={busy || unsent === 0 || !current?.mailConfigured} onClick={onResend}>補寄未寄出的（{unsent}）</Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={finalizedSlips.length === 0}
          onClick={() => { if (!printPayslips(finalizedSlips, empName)) setError("瀏覽器擋住了新視窗，請允許彈出視窗後再按一次"); }}
        >
          列印全部薪資條（{finalizedSlips.length}）
        </Button>
      </div>
      <AnnualSection defaultYear={Number(period.slice(0, 4))} />
    </Card>
  );
}

/** 一筆已記錄的給付：可改日期／方式，或填原因作廢。 */
function PaymentLine({ pay, name, busy, run }: {
  pay: PayrollPayment;
  name: string;
  busy: boolean;
  run: (action: () => Promise<string>, fallback: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [paidOn, setPaidOn] = useState(pay.paidOn);
  const [method, setMethod] = useState(pay.method);
  if (editing) {
    return (
      <span className="flex flex-wrap items-center gap-1 py-0.5 text-xs">
        <input type="date" aria-label="發薪日期" className="rounded border border-gray-300 px-1 py-0.5" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
        <select aria-label="方式" className="rounded border border-gray-300 px-1 py-0.5" value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
          <option value="transfer">匯款</option>
          <option value="cash">現金</option>
        </select>
        <button type="button" className="text-blue-600 hover:underline" disabled={busy || !paidOn} onClick={() => void run(async () => { await updatePayment(pay.id, { paidOn, method }); setEditing(false); return `已更新 ${name} 的發薪紀錄。`; }, "更新失敗")}>儲存</button>
        <button type="button" className="text-gray-500 hover:underline" onClick={() => { setEditing(false); setPaidOn(pay.paidOn); setMethod(pay.method); }}>取消</button>
      </span>
    );
  }
  function onVoid() {
    const reason = window.prompt(`作廢 ${name} ${pay.paidOn} ${PAYMENT_METHOD_LABEL[pay.method]} ${money(pay.amount)} 元的紀錄，請填原因：`);
    if (reason === null) return;
    void run(async () => {
      if (!reason.trim()) throw new Error("要填作廢原因");
      await voidPayment(pay.id, reason.trim());
      return `已作廢 ${name} 的一筆發薪紀錄。`;
    }, "作廢失敗");
  }
  return (
    <span className="flex flex-wrap items-center gap-x-2 py-0.5 text-xs text-gray-600">
      <span className="tabular-nums">{pay.paidOn} {PAYMENT_METHOD_LABEL[pay.method]} {money(pay.amount)}</span>
      <button type="button" className="text-gray-500 hover:underline" disabled={busy} onClick={() => setEditing(true)}>修改</button>
      <button type="button" className="text-red-600 hover:underline" disabled={busy} onClick={onVoid}>作廢</button>
    </span>
  );
}

/** 全年加總（報稅）：以給付日歸年。 */
function AnnualSection({ defaultYear }: { defaultYear: number }) {
  const [year, setYear] = useState(defaultYear);
  const [data, setData] = useState<AnnualPayments | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setYear(defaultYear), [defaultYear]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(apiErrorMessage(err, "全年加總讀取失敗"));
    } finally {
      setBusy(false);
    }
  }
  const validYear = year >= 2000 && year <= 2999;
  const shown = data?.year === year ? data : null;
  return (
    <details className="mt-4 border-t border-gray-100 pt-4">
      <summary className="cursor-pointer select-none text-sm font-medium text-gray-700">全年給付加總（報稅用）</summary>
      <p className="mt-2 text-xs text-gray-500">依實際給付日歸年，含薪資、三節獎金與加班另計的現金；在薪資單以外發放的專案獎金未計入。</p>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <label className="block text-xs font-medium text-gray-500">
          年度
          <Input type="number" value={String(year)} onChange={(e) => setYear(Number(e.target.value))} className="mt-1 w-28" />
        </label>
        <Button variant="secondary" size="sm" disabled={busy || !validYear} onClick={() => void run(async () => setData(await getAnnualPayments(year)))}>查看</Button>
        <Button variant="secondary" size="sm" disabled={busy || !validYear} onClick={() => void run(() => apiDownload(annualPaymentsExportPath(year), `全年薪資給付-${year}.xlsx`))}>匯出 Excel</Button>
      </div>
      {error && <div className="mt-2"><ErrorText>{error}</ErrorText></div>}
      {shown && shown.missing.length > 0 && (
        <p className="mt-2 text-sm text-amber-700">
          有 {shown.missing.length} 張已定案薪資單還沒記發薪，加總會少算：{shown.missing.slice(0, 10).map((m) => `${m.period} ${m.name}`).join("、")}{shown.missing.length > 10 ? "…" : ""}
        </p>
      )}
      {shown && (shown.people.length === 0 ? <p className="mt-2 text-sm text-gray-400">{year} 年沒有給付紀錄。</p> : (
        <StickyTableScroll className="mt-2">
          <table className="w-full min-w-[560px] text-sm tabular-nums">
            <thead>
              <tr className="border-b border-gray-200 text-right text-xs text-gray-500">
                <th className="py-2 text-left">員工</th><th>薪資匯款</th><th>薪資現金</th><th>三節獎金</th><th>加班另計</th><th>全年合計</th>
              </tr>
            </thead>
            <tbody>
              {shown.people.map((p) => (
                <tr key={p.employeeId} className="border-b border-gray-50 text-right">
                  <td className="py-1.5 text-left">{p.empNo ? `${p.empNo} · ` : ""}{p.name}</td>
                  <td>{money(p.salaryTransfer)}</td><td>{money(p.salaryCash)}</td><td>{money(p.festivalCash)}</td><td>{money(p.overtimeCash)}</td>
                  <td className="font-semibold">{money(p.totalPaid)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </StickyTableScroll>
      ))}
    </details>
  );
}
