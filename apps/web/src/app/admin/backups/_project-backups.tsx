"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { useCallback, useEffect, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { Button, Card, Empty, ErrorText } from "@/components/admin-ui";
import { formatBytes } from "@/lib/backup-api";
import {
  listProjectBackups,
  openProjectBackupFile,
  runProjectBackupNow,
  viewProjectBackup,
  type ProjectBackupRecord,
  type ProjectBackupView,
} from "@/lib/project-notebook-api";
import { fmtLocaleDateTime as fmtDateTime } from "@/lib/ess-format";
import { formatMoney3 as fmtMoney } from "@/lib/money";

/**
 * 專案明細每月備份（2026-12-27 業主：專案明細表＝專案筆記本，每個月備份、
 * 備份紀錄要有、隨時調出之前的備份）。
 *
 * 每月 1 日 06:30 排程自動產生（全專案明細：年度總表 Excel＋JSON 快照），
 * 管理員也可手動立即備份；每份都是一筆紀錄（何時、自動／手動誰、範圍、
 * 筆數、大小），可調出檢視備份當下的專案清單、或下載 Excel／JSON。
 * 備份不可刪除（後端沒有刪除端點）。
 */
export function ProjectBackupsSection() {
  const [available, setAvailable] = useState(true);
  const [records, setRecords] = useState<ProjectBackupRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [view, setView] = useState<ProjectBackupView | null>(null);
  const [viewingId, setViewingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listProjectBackups();
      setAvailable(res.available);
      setRecords(res.records);
      setError(null);
    } catch (err) {
      setError(apiErrorMessage(err, "載入失敗"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function onRun() {
    if (!window.confirm("確定要立即備份全專案明細？會新增一筆備份紀錄（Excel 總表＋JSON 快照），不覆蓋舊備份。")) return;
    setRunning(true);
    setError(null);
    setMessage(null);
    try {
      const { record } = await runProjectBackupNow();
      setMessage(`備份完成：${record.projectCount} 個專案、${record.totalRows.toLocaleString()} 筆、${formatBytes(record.totalBytes)}。`);
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "備份失敗";
      setError(msg.includes("project_backup_not_ready") ? "專案備份待開通（資料庫待套用 sql/0207）。" : apiErrorMessage(err, "備份失敗"));
    } finally {
      setRunning(false);
    }
  }

  async function onView(record: ProjectBackupRecord) {
    setViewingId(record.id);
    setError(null);
    try {
      setView(await viewProjectBackup(record.id));
    } catch (err) {
      setError(apiErrorMessage(err, "調出備份失敗"));
    } finally {
      setViewingId(null);
    }
  }

  async function onDownload(record: ProjectBackupRecord, name: string) {
    setError(null);
    try {
      await openProjectBackupFile(record.id, name);
    } catch (err) {
      setError(err instanceof Error ? (err.message.includes("share_pct_restricted") ? "這份檔案含獎金趴數，只有老闆與算獎金的人可以下載；其他人請改用 Excel。" : apiErrorMessage(err, "下載失敗")) : "下載失敗");
    }
  }

  return (
    <Card title="專案明細每月備份">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Button variant="primary" size="sm" onClick={() => void onRun()} disabled={running || !available}>
          {running ? "備份中…" : "立即備份專案明細"}
        </Button>
        <p className="text-xs text-gray-500">
          每月 1 日 06:30 自動備份全專案明細（年度總表 Excel＋JSON 快照）；每份備份都留紀錄，可隨時調出檢視或下載，備份不可刪除。
        </p>
      </div>
      {!available && (
        <p className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          專案備份待開通（資料庫待套用 sql/0207）；套用後每月排程會自動開始備份，也可手動立即備份。
        </p>
      )}
      {message && <p className="mb-3 text-sm text-green-600">{message}</p>}
      {error && (
        <div className="mb-3">
          <ErrorText>{error}</ErrorText>
        </div>
      )}
      {loading ? (
        <Empty>載入中…</Empty>
      ) : records.length === 0 ? (
        <Empty>{available ? "尚無專案明細備份。排程會在每月 1 日自動產生，或點上方「立即備份專案明細」。" : "尚無備份紀錄。"}</Empty>
      ) : (
        <StickyTableScroll>
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-xs text-gray-500">
                <th className="py-2 pr-3">備份時間</th>
                <th className="py-2 pr-3">月份</th>
                <th className="py-2 pr-3">來源</th>
                <th className="py-2 pr-3">範圍</th>
                <th className="py-2 pr-3 text-right">專案數</th>
                <th className="py-2 pr-3 text-right">總筆數</th>
                <th className="py-2 pr-3 text-right">大小</th>
                <th className="py-2 pr-3">狀態</th>
                <th className="py-2">調出／下載</th>
              </tr>
            </thead>
            <tbody>
              {records.map((r) => (
                <tr key={r.id} className="border-b border-gray-50 align-top">
                  <td className="py-2 pr-3 tabular-nums text-gray-700">{fmtDateTime(r.completedAt ?? r.createdAt)}</td>
                  <td className="py-2 pr-3 tabular-nums text-gray-700">{r.period}</td>
                  <td className="py-2 pr-3 text-gray-700">
                    {r.trigger === "auto" ? "自動（每月排程）" : `手動${r.createdByName ? `（${r.createdByName}）` : ""}`}
                  </td>
                  <td className="max-w-64 py-2 pr-3 text-xs text-gray-500">{r.scope}</td>
                  <td className="py-2 pr-3 text-right tabular-nums text-gray-700">{r.projectCount}</td>
                  <td className="py-2 pr-3 text-right tabular-nums text-gray-700">{r.totalRows.toLocaleString()}</td>
                  <td className="py-2 pr-3 text-right tabular-nums text-gray-700">{formatBytes(r.totalBytes)}</td>
                  <td className="py-2 pr-3">
                    {r.status === "complete" && <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-700">完成</span>}
                    {r.status === "running" && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-700">進行中</span>}
                    {r.status === "failed" && (
                      <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-700" title={r.error ?? undefined}>失敗</span>
                    )}
                  </td>
                  <td className="py-2">
                    <div className="flex flex-wrap gap-2 text-xs">
                      {r.status === "complete" && (
                        <button type="button" className="hover:underline" style={{ color: "var(--brand)" }}
                          disabled={viewingId === r.id} onClick={() => void onView(r)}>
                          {viewingId === r.id ? "調出中…" : "調出檢視"}
                        </button>
                      )}
                      {r.files.map((f) => (
                        <button key={f.name} type="button" className="text-gray-600 hover:underline"
                          onClick={() => void onDownload(r, f.name)}>
                          {f.kind === "xlsx" ? "下載 Excel" : f.kind === "json" ? "下載 JSON" : "manifest"}
                          {r.files.filter((x) => x.kind === "xlsx").length > 1 && f.kind === "xlsx" ? `（${f.name}）` : ""}
                        </button>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </StickyTableScroll>
      )}

      {view && (
        <div className="mt-4 rounded-xl border border-gray-200 p-3">
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h3 className="text-sm font-semibold text-gray-800">
              {view.record.period} 備份內容（{view.record.trigger === "auto" ? "自動" : "手動"} · {fmtDateTime(view.generatedAt ?? view.record.createdAt)}）
            </h3>
            <span className="text-xs text-gray-500">
              共 {view.projects.length} 個專案 · 各表筆數：
              {Object.entries(view.rowCounts).map(([t, n]) => `${t} ${n}`).join("、")}
            </span>
            <button type="button" className="ml-auto text-xs text-gray-500 hover:underline" onClick={() => setView(null)}>
              關閉
            </button>
          </div>
          <StickyTableScroll>
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  <th className="py-2 pr-3">專案</th>
                  <th className="py-2 pr-3">年度</th>
                  <th className="py-2 pr-3">狀態</th>
                  <th className="py-2 pr-3 text-right">合約額</th>
                  <th className="py-2 pr-3 text-right">已請款</th>
                  <th className="py-2 pr-3 text-right">已收款</th>
                  <th className="py-2 pr-3 text-right">已撥款</th>
                  <th className="py-2 text-right">記事</th>
                </tr>
              </thead>
              <tbody>
                {view.projects.map((p) => (
                  <tr key={p.id} className="border-b border-gray-50">
                    <td className="py-2 pr-3 text-gray-800">{p.code ? `${p.code} ` : ""}{p.name}</td>
                    <td className="py-2 pr-3 tabular-nums text-gray-600">{p.fiscalYear ?? "—"}</td>
                    <td className="py-2 pr-3 text-gray-600">{p.status}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-gray-700">{fmtMoney(p.contractTotal)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-gray-700">{fmtMoney(p.billedTotal)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-gray-700">{fmtMoney(p.receivedTotal)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-gray-700">{fmtMoney(p.disbursedTotal)}</td>
                    <td className="py-2 text-right tabular-nums text-gray-700">{p.noteCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        </div>
      )}
    </Card>
  );
}
