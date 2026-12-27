"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, ErrorText } from "@/components/admin-ui";
import {
  batchAckAnomalies,
  friendlyError,
  getAnomalyGroups,
  type AnomalyGroup,
} from "@/lib/attendance-sheets-api";
import { ANOMALY_CODE_LABEL, DEFAULT_BATCH_ACK } from "@/lib/month-close-flow";

/**
 * 待確認同類批次處理（2026-12-27）：40 項不用逐人逐項填——依種類分組，
 * 加班類一組一句說明、勾選範圍一次填完；缺卡／曠職／一例一休等真異常不給批次，
 * 點人逐筆看（onPickEmployee）。已有說明的不會被覆寫（後端重查）。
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
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    try {
      const res = await getAnomalyGroups(period);
      setGroups(res.groups);
      setTotal(res.total);
      setError(null);
    } catch (err) {
      setGroups(null);
      setError(friendlyError(err, "讀取待確認清單失敗"));
    }
  }, [period]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  if (groups !== null && total === 0) return null;

  const keyOf = (sheetId: string, date: string) => `${sheetId}|${date}`;

  async function runBatch(group: AnomalyGroup) {
    const ack = (acks[group.code] ?? DEFAULT_BATCH_ACK[group.code] ?? "").trim();
    const items = group.items.filter((i) => !unchecked.has(keyOf(i.sheetId, i.date)));
    if (!ack || items.length === 0 || busyCode) return;
    const people = new Set(items.map((i) => i.employeeId)).size;
    if (
      !window.confirm(
        `把「${ANOMALY_CODE_LABEL[group.code] ?? group.message}」${items.length} 項（${people} 人）一次填上說明：\n「${ack}」\n\n已有說明的不會覆寫；取消勾選的 ${group.items.length - items.length} 項不動。確定？`,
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
          <span className="text-xs text-gray-400">同類一次處理；真異常逐筆看</span>
        </div>
        {message && <p className="mt-2 text-sm text-green-700">{message}</p>}
        {error && (
          <div className="mt-2">
            <ErrorText>{error}</ErrorText>
          </div>
        )}
        <div className="mt-3 space-y-3">
          {(groups ?? []).map((g) => {
            const checkedCount = g.items.filter((i) => !unchecked.has(keyOf(i.sheetId, i.date))).length;
            const open = expanded.has(g.code);
            return (
              <div key={g.code} className="rounded-xl border border-gray-100 p-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium text-gray-900">{ANOMALY_CODE_LABEL[g.code] ?? g.message}</span>
                  <span className="tabular-nums text-gray-500">
                    {g.count} 項 · {g.people} 人
                  </span>
                  {g.batchable ? (
                    <span className="rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700">可批次</span>
                  ) : (
                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">逐筆處理</span>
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
                {g.batchable && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <input
                      value={acks[g.code] ?? DEFAULT_BATCH_ACK[g.code] ?? ""}
                      onChange={(e) => setAcks((prev) => ({ ...prev, [g.code]: e.target.value }))}
                      aria-label={`${ANOMALY_CODE_LABEL[g.code] ?? g.code} 批次說明`}
                      className="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-1.5 text-sm focus:border-gray-400 focus:outline-none"
                      maxLength={250}
                    />
                    <button
                      type="button"
                      disabled={busyCode !== null || checkedCount === 0}
                      onClick={() => void runBatch(g)}
                      className="rounded-md px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
                      style={{ backgroundColor: "var(--brand)" }}
                      data-testid={`batch-ack-${g.code}`}
                    >
                      {busyCode === g.code ? "處理中…" : `一次填 ${checkedCount} 項`}
                    </button>
                  </div>
                )}
                {open && (
                  <ul className="mt-2 max-h-64 divide-y divide-gray-50 overflow-y-auto text-sm">
                    {g.items.map((i) => (
                      <li key={keyOf(i.sheetId, i.date)} className="flex items-center gap-2 py-1.5">
                        {g.batchable && (
                          <input
                            type="checkbox"
                            checked={!unchecked.has(keyOf(i.sheetId, i.date))}
                            onChange={(e) =>
                              setUnchecked((prev) => {
                                const n = new Set(prev);
                                if (e.target.checked) n.delete(keyOf(i.sheetId, i.date));
                                else n.add(keyOf(i.sheetId, i.date));
                                return n;
                              })
                            }
                            aria-label={`包含 ${i.employeeName} ${i.date}`}
                          />
                        )}
                        <span className="tabular-nums text-gray-400">{i.date.slice(5)}</span>
                        <button type="button" className="font-medium text-gray-900 hover:underline" onClick={() => onPickEmployee(i.employeeId)}>
                          {i.employeeName}
                        </button>
                        <span className="min-w-0 truncate text-gray-500">{i.message}</span>
                      </li>
                    ))}
                    {g.truncated && <li className="py-1.5 text-xs text-gray-400">只顯示前 500 項，其餘處理完這批再重新整理</li>}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </Card>
  );
}
