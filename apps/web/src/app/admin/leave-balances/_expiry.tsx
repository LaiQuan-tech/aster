"use client";

import { useCallback, useEffect, useState } from "react";
import { BottomSheet, Button, Card, ConfirmDialog, Empty, ErrorText, Pill, inputCls, labelCls } from "@/components/admin-ui";
import { MoneyInput } from "@/components/MoneyInput";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { apiErrorMessage } from "@/lib/api-client";
import { formatLeaveDuration } from "@/lib/leave-duration";
import {
  BELOW_STATUTORY_WARNING,
  amendLeaveSettlement,
  amountEdit,
  dueText,
  getLeaveExpiry,
  overrideText,
  payoutBlock,
  settleLeaveExpiry,
  settledText,
  undoLeaveSettlement,
  type ExpiryAction,
  type ExpiryItem,
  type LeaveExpiry,
  type SettledItem,
} from "@/lib/leave-expiry-api";
import { sheet } from "@/lib/sheet-styles";

const money = (n: number | null) => (n === null ? "—" : n.toLocaleString("zh-TW", { maximumFractionDigits: 2 }));

/** 特休到期：30 天內到期與已到期沒休完的名單、折現試算；人資逐筆決定怎麼處理。 */
export function LeaveExpiryPanel() {
  const [data, setData] = useState<LeaveExpiry | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [active, setActive] = useState<ExpiryItem | null>(null);
  const [undoing, setUndoing] = useState<SettledItem | null>(null);
  const [amending, setAmending] = useState<SettledItem | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await getLeaveExpiry());
      setError(null);
    } catch (err) {
      setError(apiErrorMessage(err, "載入失敗"));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const undo = async () => {
    if (!undoing) return;
    setBusy(true);
    try {
      await undoLeaveSettlement(undoing.id);
      setMessage(`已取消 ${undoing.name} 的處理`);
      setError(null);
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "取消失敗"));
    } finally {
      setBusy(false);
      setUndoing(null);
    }
  };

  if (!data) return error ? <ErrorText>{error}</ErrorText> : <Empty>載入中…</Empty>;
  const time = (hours: number) => formatLeaveDuration(hours, data.dailyRegularHours);

  return (
    <>
      {error && <ErrorText>{error}</ErrorText>}
      {message && <p role="status" className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700">{message}</p>}
      <Card>
        <h2 className="text-base font-semibold text-gray-900">沒休完的特休</h2>
        <p className="mt-1 text-sm text-gray-500">
          列出已到期和 30 天內到期的特休。到期後選擇折現，金額會放進你選的那個月薪資。
          {data.amountEditable && "折現金額是系統試算的，按「處理」時可以改成別的數字（要寫原因）。"}
        </p>
        {data.items.length === 0 ? (
          <Empty>目前沒有到期未休的特休</Empty>
        ) : (
          <StickyTableScroll className={`mt-3 ${sheet.frame}`}>
            <table className={sheet.table}>
              <thead>
                <tr>
                  {["員工", "到期日", "剩餘特休", "一日工資", "折現金額", "處理"].map((h) => (
                    <th key={h} className={sheet.th}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => (
                  <tr key={item.balanceId} className={sheet.row}>
                    <td className={`${sheet.td} whitespace-nowrap`}>
                      {item.name}
                      <span className="ml-1.5 text-gray-400">{item.empNo}</span>
                    </td>
                    <td className={`${sheet.td} whitespace-nowrap`}>
                      {item.dueDate}
                      <span className={`ml-1.5 ${item.expired ? "text-red-600" : "text-gray-500"}`}>{dueText(item)}</span>
                    </td>
                    <td className={`${sheet.td} ${sheet.num}`}>
                      {time(item.remainingHours)}
                      {item.deferredHours > 0 && <div className="text-xs text-gray-500">含上年度延來 {time(item.deferredHours)}</div>}
                    </td>
                    <td className={`${sheet.td} ${sheet.num}`}>
                      {money(item.dailyWage)}
                      <div className="whitespace-normal text-xs text-gray-500">{item.wageNote}</div>
                    </td>
                    <td className={`${sheet.td} ${sheet.num} font-medium`}>{money(item.amount)}</td>
                    <td className={`${sheet.td} text-center`}>
                      {!item.expired ? (
                        <span className="text-xs text-gray-500">到期後處理</span>
                      ) : item.pendingRequests > 0 ? (
                        <span className="text-xs text-gray-500">有 {item.pendingRequests} 張特休假單還沒簽完</span>
                      ) : (
                        <Button size="sm" onClick={() => { setMessage(null); setActive(item); }}>處理</Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>

      {data.settled.length > 0 && (
        <Card>
          <h2 className="text-base font-semibold text-gray-900">處理紀錄</h2>
          <ul className="mt-2 divide-y divide-gray-100">
            {data.settled.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
                <span className="font-medium text-gray-900">{s.name}</span>
                <span className="text-gray-500">{s.periodStart}～{s.periodEnd}</span>
                <span className="text-gray-700">{settledText(s, data.dailyRegularHours)}</span>
                {s.note && <span className="text-gray-500">{s.note}</span>}
                {overrideText(s) && <span className="basis-full text-gray-700">{overrideText(s)}</span>}
                {s.belowCalculated && <Pill tone="amber">{BELOW_STATUTORY_WARNING}</Pill>}
                {s.changed && <Pill tone="amber">處理後時數或金額又被改過，請核對</Pill>}
                <span className="ml-auto flex gap-3">
                  {s.canEditAmount && (
                    <button type="button" className="text-sm text-gray-500 underline-offset-2 hover:underline" onClick={() => { setMessage(null); setAmending(s); }}>
                      改金額
                    </button>
                  )}
                  <button type="button" className="text-sm text-gray-500 underline-offset-2 hover:underline" onClick={() => { setMessage(null); setUndoing(s); }}>
                    取消處理
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {active && (
        <SettleSheet
          item={active}
          editable={!!data.amountEditable}
          time={time}
          onClose={() => setActive(null)}
          onDone={(text) => {
            setActive(null);
            setMessage(text);
            void load();
          }}
        />
      )}
      {amending && (
        <AmendSheet
          row={amending}
          onClose={() => setAmending(null)}
          onDone={(text) => {
            setAmending(null);
            setMessage(text);
            void load();
          }}
        />
      )}
      <ConfirmDialog
        open={!!undoing}
        title="取消這筆處理？"
        message={undoing?.action === "payout" ? `${undoing.payrollPeriod} 薪資裡的這筆折現會一起移除。` : undoing?.action === "defer" ? "延到下一年度的時數會收回。" : "會回到待處理名單。"}
        confirmLabel="取消處理"
        busy={busy}
        onConfirm={() => void undo()}
        onCancel={() => setUndoing(null)}
      />
    </>
  );
}

/** 金額輸入＋「系統算 X → 改為 Y」＋還原＋原因＋低於法定提醒（折現當下與事後改金額共用）。 */
export function AmountFields({
  system,
  systemNote,
  amount,
  reason,
  onAmount,
  onReason,
}: {
  system: number | null;
  systemNote?: string;
  amount: string;
  reason: string;
  onAmount: (v: string) => void;
  onReason: (v: string) => void;
}) {
  const edit = amountEdit(system, amount, reason);
  return (
    <div className="space-y-3">
      <div>
        <label className={labelCls} htmlFor="expiry-amount">折現金額（元）</label>
        <MoneyInput id="expiry-amount" fieldStyle value={amount} onValueChange={onAmount} placeholder={system === null ? "請填金額" : undefined} />
        <p className="mt-1 text-sm text-gray-500">
          {system === null ? `系統算不出來${systemNote ? `（${systemNote}）` : ""}，請直接填金額並寫原因。` : edit.changed ? `系統算 ${money(system)} 元 → 改為 ${money(edit.amount)} 元` : `系統算 ${money(system)} 元。要發不同的金額可以直接改。`}
          {edit.changed && system !== null && (
            <button type="button" className="ml-2 text-sm text-gray-700 underline underline-offset-2" onClick={() => { onAmount(String(system)); onReason(""); }}>
              還原成系統金額
            </button>
          )}
        </p>
        {edit.below && <p role="alert" className="mt-1 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{BELOW_STATUTORY_WARNING}</p>}
      </div>
      {edit.changed && (
        <div>
          <label className={labelCls} htmlFor="expiry-override-reason">改金額的原因（必填）</label>
          <input id="expiry-override-reason" className={inputCls} maxLength={300} value={reason} onChange={(e) => onReason(e.target.value)} placeholder="例如：勞資協議、已先預付一部分" />
        </div>
      )}
    </div>
  );
}

/** 處理之後再改折現金額，或還原成系統試算。 */
function AmendSheet({ row, onClose, onDone }: { row: SettledItem; onClose: () => void; onDone: (message: string) => void }) {
  const system = row.calculatedAmount ?? null;
  const [amount, setAmount] = useState(row.amount === null ? "" : String(row.amount));
  const [reason, setReason] = useState(row.overrideReason ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const edit = amountEdit(system, amount, reason);
  const same = edit.amount === row.amount && (!edit.changed || reason.trim() === (row.overrideReason ?? ""));

  const submit = async () => {
    if (edit.error || edit.amount === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await amendLeaveSettlement(row.id, edit.changed ? { amount: edit.amount, reason: reason.trim() } : { amount: null });
      const done = edit.changed ? `${row.name} 的折現金額已改為 ${money(result.amount)} 元` : `${row.name} 的折現金額已還原成系統算的 ${money(result.amount)} 元`;
      onDone([done, `${row.payrollPeriod} 的薪資如果已經算過，請重新執行薪資`, ...result.warnings].join("；"));
    } catch (err) {
      setError(apiErrorMessage(err, "修改失敗"));
      setBusy(false);
    }
  };

  return (
    <BottomSheet open onClose={onClose} title={`${row.name}：改折現金額`}>
      <div className="space-y-4">
        <p className="text-sm text-gray-500">會一起改 {row.payrollPeriod} 薪資裡的這筆折現。薪資單已定稿或該月已完成發薪就不能改。</p>
        <AmountFields system={system} amount={amount} reason={reason} onAmount={setAmount} onReason={setReason} />
        {error && <ErrorText>{error}</ErrorText>}
        {edit.error && amount !== "" && <p className="text-sm text-gray-500">{edit.error}</p>}
        <Button className="w-full" onClick={() => void submit()} disabled={busy || !!edit.error || edit.amount === null || same}>
          {busy ? "儲存中…" : "儲存"}
        </Button>
      </div>
    </BottomSheet>
  );
}

function SettleSheet({ item, editable, time, onClose, onDone }: { item: ExpiryItem; editable: boolean; time: (h: number) => string; onClose: () => void; onDone: (message: string) => void }) {
  const noPayout = payoutBlock(item, editable);
  const [action, setAction] = useState<ExpiryAction | "">(noPayout ? "" : "payout");
  const [period, setPeriod] = useState(item.suggestedPeriod);
  const [note, setNote] = useState("");
  const [amount, setAmount] = useState(item.amount === null ? "" : String(item.amount));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const edit = amountEdit(item.amount, editable ? amount : "", reason);
  const amountError = action === "payout" && editable ? edit.error : null;

  const options: { value: ExpiryAction; label: string; hint: string; disabled?: boolean }[] = [
    { value: "payout", label: item.amount === null ? "折現（自己填金額）" : `折現 ${money(editable && edit.amount !== null ? edit.amount : item.amount)} 元`, hint: noPayout ?? "放進薪資，發薪時一起付", disabled: !!noPayout },
    ...(item.canDefer && !item.blockedReason ? [{ value: "defer" as const, label: "延到下一年度", hint: "要先跟員工談好；只能延一次，再沒休完就要折現" }] : []),
    { value: "dismiss", label: "不用折現", hint: "例如上線前已經休完、已經另外付過" },
  ];

  const submit = async () => {
    if (!action) return;
    setBusy(true);
    setError(null);
    try {
      const result = await settleLeaveExpiry(item, {
        action,
        ...(action === "payout" ? { payrollPeriod: period } : {}),
        ...(action === "payout" && editable && edit.changed && edit.amount !== null ? { overrideAmount: edit.amount, overrideReason: reason.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      const done = action === "payout" ? `${item.name} 的特休折現已放進 ${period} 薪資` : action === "defer" ? `${item.name} 的特休已延到下一年度` : `${item.name} 已標記不用折現`;
      onDone([done, ...(result.payslipStale ? ["這個月的薪資單已經算過，請重新執行薪資"] : []), ...result.warnings].join("；"));
    } catch (err) {
      setError(apiErrorMessage(err, "處理失敗"));
      setBusy(false);
    }
  };

  return (
    <BottomSheet open onClose={onClose} title={`${item.name}：剩 ${time(item.remainingHours)}特休`}>
      <div className="space-y-4">
        <fieldset className="space-y-2">
          <legend className="sr-only">怎麼處理</legend>
          {options.map((o) => (
            <label key={o.value} className={`flex gap-3 rounded-lg border border-gray-200 p-3 ${o.disabled ? "opacity-60" : "cursor-pointer"}`}>
              <input type="radio" name="expiry-action" className="mt-1" value={o.value} checked={action === o.value} disabled={o.disabled} onChange={() => setAction(o.value)} />
              <span>
                <span className="block text-sm font-medium text-gray-900">{o.label}</span>
                <span className="block text-sm text-gray-500">{o.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {action === "payout" && editable && (
          <AmountFields system={item.amount} systemNote={item.wageNote} amount={amount} reason={reason} onAmount={setAmount} onReason={setReason} />
        )}
        {action === "payout" && (
          <div>
            <label className={labelCls} htmlFor="expiry-period">放進哪個月的薪資</label>
            <input id="expiry-period" type="month" className={inputCls} value={period} min={item.dueDate.slice(0, 7)} onChange={(e) => setPeriod(e.target.value)} />
          </div>
        )}
        <div>
          <label className={labelCls} htmlFor="expiry-note">{action === "dismiss" ? "原因（必填）" : "備註"}</label>
          <input id="expiry-note" className={inputCls} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        {error && <ErrorText>{error}</ErrorText>}
        <Button className="w-full" onClick={() => void submit()} disabled={busy || !action || (action === "payout" && !period) || !!amountError || (action === "dismiss" && !note.trim())}>
          {busy ? "處理中…" : "確定"}
        </Button>
      </div>
    </BottomSheet>
  );
}
