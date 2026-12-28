"use client";

/**
 * 作廢預支的確認視窗（2026-12-28）。已撥款的要多選一項：錢有沒有收回來——作廢後這筆不再算公司對員工的未結債權，
 * 沒註明就沒有人會去追。還有報銷單綁著的由伺服器擋下，說明顯示在視窗裡。
 */
import { useEffect, useState } from "react";
import { BottomSheet, Button, ErrorText } from "@/components/admin-ui";
import type { AdvanceRow } from "@/components/finance/AdvanceSettleSheet";
import { money } from "@/lib/cash-payouts-api";

export function AdvanceVoidSheet({
  target,
  empName,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  target: AdvanceRow | null;
  empName: (id: string) => string;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (target: AdvanceRow, reason: string, moneyRecovered?: boolean) => void;
}) {
  const [reason, setReason] = useState("");
  const [recovered, setRecovered] = useState<boolean | null>(null);
  useEffect(() => {
    setReason("");
    setRecovered(null);
  }, [target?.id]);

  const paid = target?.status === "paid";
  const ready = reason.trim() !== "" && (!paid || recovered !== null);

  return (
    <BottomSheet open={target !== null} onClose={() => { if (!busy) onClose(); }} title="作廢預支">
      {target && (
        <div className="space-y-4 text-sm text-gray-700">
          <p>
            {empName(target.employee_id)} 的預支 <strong>{money(Number(target.amount))}</strong> 元
            {paid ? "，已經撥款。" : "，還沒撥款。"}作廢後不能復原。
          </p>
          <label className="block">
            <span className="mb-1 block font-medium">作廢原因</span>
            <input
              type="text"
              value={reason}
              maxLength={250}
              onChange={(e) => setReason(e.target.value)}
              placeholder="例：重複申請、測試資料"
              className="w-full rounded-md border border-gray-300 px-3 py-2"
            />
          </label>
          {paid && (
            <fieldset>
              <legend className="mb-1 font-medium">這筆錢收回來了嗎？</legend>
              {[
                { value: true, label: "已收回" },
                { value: false, label: "還沒收回（會寫進備註，請記得追回）" },
              ].map((o) => (
                <label key={String(o.value)} className="flex items-center gap-2 py-1">
                  <input type="radio" name="advance-void-recovered" checked={recovered === o.value} onChange={() => setRecovered(o.value)} />
                  {o.label}
                </label>
              ))}
            </fieldset>
          )}
          {error && <ErrorText>{error}</ErrorText>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose} disabled={busy}>先不要</Button>
            <Button variant="danger" onClick={() => onConfirm(target, reason.trim(), paid ? recovered === true : undefined)} disabled={!ready || busy}>
              {busy ? "處理中…" : "作廢"}
            </Button>
          </div>
        </div>
      )}
    </BottomSheet>
  );
}
