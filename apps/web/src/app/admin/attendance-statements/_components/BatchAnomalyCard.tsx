"use client";

import { useLoadSeq } from "@/lib/use-load-seq";
import { useCallback, useEffect, useState } from "react";
import { Card, ErrorText } from "@/components/admin-ui";
import {
  batchAckAnomalies,
  friendlyError,
  getAnomalyGroups,
  type AnomalyGroup,
} from "@/lib/attendance-sheets-api";
import { ANOMALY_CODE_LABEL, DEFAULT_BATCH_ACK, DEFAULT_CHECKED_CODES, FALLBACK_BATCH_ACK } from "@/lib/month-close-flow";

/**
 * 待確認同類批次處理（2026-12-27；2026-12-28 擴大）：所有類別明細每筆都有
 * 勾選框＋全選，勾選後填一句說明一次確認。加班類預設全勾（同一個「加班
 * 屬實」判斷）；缺卡／例假出勤等其餘類別預設不勾、說明必填，管理員逐項
 * 勾選確認後才送。已有說明的不會被覆寫（後端重查）。
 */
export function BatchAnomalyCard({
  period,
  refreshKey,
  onChanged,
  onPickEmployee,
}: {
  period: string;
  refreshKey: number;
  onChanged: () => void;
  onPickEmployee: (employeeId: string) => void;
}) {
  const [groups, setGroups] = useState<AnomalyGroup[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busyCode, setBusyCode] = useState<string | null>(null);
  const [acks, setAcks] = useState<Record<string, string>>({});
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false); // 2026-12-28 版面整理：預設收合，只留一行摘要

  const keyOf = (code: string, sheetId: string, date: string) => `${code}|${sheetId}|${date}`;

  const beginLoad = useLoadSeq(period);
  const load = useCallback(async () => {
    const isLatest = beginLoad();
    if (!isLatest()) return;
    try {
      const res = await getAnomalyGroups(period);
      if (!isLatest()) return;
      setGroups(res.groups);
      setTotal(res.total);
      setError(null);
      // 加班類（defaultChecked）預設全勾；其餘類別預設不勾。
      // 舊版 API 沒有 defaultChecked 時，用有預設說明句的代碼判斷。
      const initial = new Set<string>();
      for (const g of res.groups) {
        const defaultChecked = g.defaultChecked ?? DEFAULT_CHECKED_CODES.has(g.code);
        if (!defaultChecked) continue;
        for (const i of g.items) initial.add(keyOf(g.code, i.sheetId, i.date));
      }
      setChecked(initial);
    } catch (err) {
      if (!isLatest()) return;
      setGroups(null);
      setError(friendlyError(err, "讀取待確認清單失敗"));
    }
  }, [period, beginLoad]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  if (groups !== null && total === 0) return null;

  function toggleItem(code: string, sheetId: string, date: string, on: boolean) {
    setChecked((prev) => {
      const n = new Set(prev);
      const k = keyOf(code, sheetId, date);
      if (on) n.add(k);
      else n.delete(k);
      return n;
    });
  }

  function toggleAll(group: AnomalyGroup, on: boolean) {
    setChecked((prev) => {
      const n = new Set(prev);
      for (const i of group.items) {
        const k = keyOf(group.code, i.sheetId, i.date);
        if (on) n.add(k);
        else n.delete(k);
      }
      return n;
    });
  }

  async function runBatch(group: AnomalyGroup) {
    const ack = (acks[group.code] ?? DEFAULT_BATCH_ACK[group.code] ?? FALLBACK_BATCH_ACK).trim();
    const items = group.items.filter((i) => checked.has(keyOf(group.code, i.sheetId, i.date)));
    if (!ack || items.length === 0 || busyCode) return;
    const people = new Set(items.map((i) => i.employeeId)).size;
    if (
      !window.confirm(
        `把「${ANOMALY_CODE_LABEL[group.code] ?? group.message}」勾選的 ${items.length} 項（${people} 人）一次填上說明：\n「${ack}」\n\n已有說明的不會覆寫；沒勾選的 ${group.items.length - items.length} 項不動。確定？`,
      )
    )
      return;
    setBusyCode(group.code);
    setMessage(null);
    setError(null);
    try {
      const res = await batchAckAnomalies(period, group.code, ack, items.map((i) => ({ sheetId: i.sheetId, date: i.date })));
      setMessage(
        `已填 ${res.acked} 項${res.skippedCount > 0 ? `，略過 ${res.skippedCount} 項（已處理或狀態已變）` : ""}。下一步可批次代送月表。`,
      );
      await load();
      onChanged();
    } catch (err) {
      setError(friendlyError(err, "批次填說明失敗"));
    } finally {
      setBusyCode(null);
    }
  }

  return (
    <Card className="print:hidden">
      <div id="batch-anomalies" className="scroll-mt-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-gray-900">待確認批次處理</h2>
          <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold tabular-nums text-red-700">
            {groups === null ? "…" : `${total} 項未填說明`}
          </span>
          <span className="min-w-0 truncate text-xs text-gray-400">{(groups ?? []).map((g) => `${ANOMALY_CODE_LABEL[g.code] ?? g.message} ${g.count}`).join("・")}</span>
          <button type="button" className="ml-auto shrink-0 rounded-md border border-gray-200 px-3 py-1 text-xs font-medium" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            {open ? "收合" : "展開處理"}
          </button>
        </div>
        {message && <p className="mt-2 text-sm text-green-700">{message}</p>}
        {error && (
          <div className="mt-2">
            <ErrorText>{error}</ErrorText>
          </div>
        )}
        {open && <div className="mt-3 space-y-3">
          {(groups ?? []).map((g) => {
            const checkedCount = g.items.filter((i) => checked.has(keyOf(g.code, i.sheetId, i.date))).length;
            const allChecked = g.items.length > 0 && checkedCount === g.items.length;
            const open = expanded.has(g.code);
            const ackValue = acks[g.code] ?? DEFAULT_BATCH_ACK[g.code] ?? FALLBACK_BATCH_ACK;
            const label = ANOMALY_CODE_LABEL[g.code] ?? g.message;
            return (
              <div key={g.code} className="rounded-xl border border-gray-100 p-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium text-gray-900">{label}</span>
                  <span className="tabular-nums text-gray-500">
                    {g.count} 項 · {g.people} 人
                  </span>
                  <span className="rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700">可批次</span>
                  {checkedCount > 0 && (
                    <span className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium tabular-nums text-blue-700">
                      已勾 {checkedCount} 項
                    </span>
                  )}
                  <button
                    type="button"
                    className="ml-auto text-xs font-medium hover:underline"
                    style={{ color: "var(--brand)" }}
                    onClick={() => setExpanded((prev) => { const n = new Set(prev); if (open) n.delete(g.code); else n.add(g.code); return n; })}
                  >
                    {open ? "收起明細" : "看明細／勾選"}
                  </button>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <input
                    value={ackValue}
                    onChange={(e) => setAcks((prev) => ({ ...prev, [g.code]: e.target.value }))}
                    aria-label={`${label} 批次說明`}
                    placeholder="說明（已預填，可直接按右邊按鈕；也可改成自己的話）"
                    className="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-1.5 text-sm focus:border-gray-400 focus:outline-none"
                    maxLength={250}
                  />
                  <button
                    type="button"
                    disabled={busyCode !== null || checkedCount === 0 || ackValue.trim().length === 0}
                    onClick={() => void runBatch(g)}
                    className="rounded-md px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
                    style={{ backgroundColor: "var(--brand)" }}
                    data-testid={`batch-ack-${g.code}`}
                  >
                    {busyCode === g.code ? "處理中…" : `一次填 ${checkedCount} 項`}
                  </button>
                </div>
                {checkedCount > 0 && ackValue.trim().length === 0 && (
                  <p className="mt-1 text-xs font-medium text-red-600">說明被清空了，補一句說明（或重新整理回復預填）就能按。</p>
                )}
                {checkedCount === 0 && (
                  <p className="mt-1 text-xs text-gray-400">展開明細勾選項目後，按鈕就會亮起來；說明已預填不用自己打。</p>
                )}
                {open && (
                  <div className="mt-2">
                    <label className="flex cursor-pointer items-center gap-2 border-b border-gray-100 py-1.5 text-sm font-medium text-gray-700">
                      <input
                        type="checkbox"
                        checked={allChecked}
                        ref={(el) => {
                          if (el) el.indeterminate = checkedCount > 0 && !allChecked;
                        }}
                        onChange={(e) => toggleAll(g, e.target.checked)}
                        aria-label={`全選 ${label}`}
                        className="h-4 w-4 shrink-0"
                      />
                      全選
                      <span className="text-xs font-normal tabular-nums text-gray-400">
                        已勾 {checkedCount}／共 {g.items.length} 項
                      </span>
                    </label>
                    <ul className="divide-y divide-gray-50 text-sm">
                      {g.items.map((i) => {
                        const k = keyOf(g.code, i.sheetId, i.date);
                        const isChecked = checked.has(k);
                        return (
                          <li key={k} className="flex items-center gap-2 py-1.5">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={(e) => toggleItem(g.code, i.sheetId, i.date, e.target.checked)}
                              aria-label={`勾選 ${i.employeeName} ${i.date} ${label}`}
                              className="h-4 w-4 shrink-0 cursor-pointer"
                            />
                            <span className="tabular-nums text-gray-400">{i.date.slice(5)}</span>
                            <button type="button" className="font-medium text-gray-900 hover:underline" onClick={() => onPickEmployee(i.employeeId)}>
                              {i.employeeName}
                            </button>
                            <span className="min-w-0 truncate text-gray-500">{i.message}</span>
                          </li>
                        );
                      })}
                      {g.truncated && <li className="py-1.5 text-xs text-gray-400">只顯示前 500 項，其餘處理完這批再重新整理</li>}
                    </ul>
                  </div>
                )}
              </div>
            );
          })}
        </div>}
      </div>
    </Card>
  );
}
