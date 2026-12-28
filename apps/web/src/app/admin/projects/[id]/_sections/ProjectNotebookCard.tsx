"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Card, Empty, ErrorText } from "@/components/admin-ui";
import {
  addProjectNote,
  deleteProjectNote,
  getProjectNotebook,
  type NotebookEventKind,
  type ProjectNotebook,
} from "@/lib/project-notebook-api";
import { fmtMoney } from "./shared";

/**
 * 專案筆記本（2026-12-27 業主：專案明細表＝每一個專案的筆記本，合約、數字、
 * 撥款、分潤過程都記錄在這邊）。
 *
 * 明細頁最上方一張卡：一眼看完本案全部歷程——
 *   上排摘要數字（合約額／已請款／已收款／未收款／已撥款／副委託已付），
 *   下方時間軸（合約含附件、請款、開票、收款、撥款、分潤變更、記事、狀態），
 *   可依種類篩選；記事可直接新增（作者或 HR 可刪）。
 * 資料自己抓 GET /projects/:id/notebook，不進 page.tsx 的 load()：
 * 存檔重抓時這張卡跟著 contentVersion 重掛、重新抓最新歷程。
 * 分潤事件後端已依權限遮蔽（會計看不到）；合約附件檔名同合約卡規則。
 */

const KIND_LABEL: Record<NotebookEventKind, string> = {
  contract: "合約",
  billed: "請款",
  invoiced: "開票",
  received: "收款",
  disbursement: "撥款",
  share: "分潤",
  note: "記事",
  status: "狀態",
};
const KIND_CLASS: Record<NotebookEventKind, string> = {
  contract: "bg-blue-100 text-blue-700",
  billed: "bg-amber-100 text-amber-700",
  invoiced: "bg-amber-100 text-amber-700",
  received: "bg-green-100 text-green-700",
  disbursement: "bg-red-100 text-red-700",
  share: "bg-purple-100 text-purple-700",
  note: "bg-gray-100 text-gray-700",
  status: "bg-slate-100 text-slate-700",
};
const FILTERS: Array<{ key: NotebookEventKind | "all"; label: string }> = [
  { key: "all", label: "全部" },
  { key: "contract", label: "合約" },
  { key: "billed", label: "請款收款" },
  { key: "disbursement", label: "撥款" },
  { key: "share", label: "分潤" },
  { key: "note", label: "記事" },
];

export function ProjectNotebookCard({ projectId }: { projectId: string }) {
  const [data, setData] = useState<ProjectNotebook | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<NotebookEventKind | "all">("all");
  const [noteBody, setNoteBody] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await getProjectNotebook(projectId));
      setError(null);
    } catch (err) {
      // 沒有 finance 權限的人整張卡不顯示（後端 403）；其他錯誤顯示訊息不擋整頁。
      const msg = err instanceof Error ? err.message : "載入失敗";
      if (msg.includes("403") || msg.includes("forbidden")) setData(null);
      else setError(apiErrorMessage(err, "載入失敗"));
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const events = useMemo(() => {
    if (!data) return [];
    if (filter === "all") return data.events;
    if (filter === "billed") return data.events.filter((e) => ["billed", "invoiced", "received"].includes(e.kind));
    return data.events.filter((e) => e.kind === filter);
  }, [data, filter]);

  if (!data && !error) return null;
  if (error) {
    return (
      <Card title="專案筆記本">
        <ErrorText>筆記本載入失敗：{error}</ErrorText>
      </Card>
    );
  }
  if (!data) return null;

  const s = data.summary;
  const stats: Array<{ label: string; value: number; hint?: string }> = [
    { label: "合約額", value: s.contractTotal },
    { label: "已請款", value: s.billedTotal },
    { label: "已收款", value: s.receivedTotal },
    { label: "未收款", value: s.unreceivedTotal, hint: "已請款未入帳" },
    { label: "已撥款", value: s.disbursedTotal, hint: "放款／匯款合計" },
    { label: "副委託已付", value: s.subcontractPaidTotal, hint: `副委託總額 ${fmtMoney(s.subcontractTotal)}` },
  ];
  const visible = showAll ? events : events.slice(0, 30);

  async function onAddNote() {
    const body = noteBody.trim();
    if (!body) return;
    setSavingNote(true);
    try {
      await addProjectNote(projectId, body);
      setNoteBody("");
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "記事儲存失敗"));
    } finally {
      setSavingNote(false);
    }
  }

  async function onDeleteNote(noteId: string) {
    if (!window.confirm("確定刪除這則記事？")) return;
    try {
      await deleteProjectNote(projectId, noteId);
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "記事刪除失敗"));
    }
  }

  return (
    <div id="project-notebook" className="scroll-mt-20">
      <Card title={`專案筆記本（歷程 ${s.eventCount} 筆 · 記事 ${s.noteCount} 則）`}>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          {stats.map((stat) => {
            const pct = s.contractTotal > 0 && ["已請款", "已收款"].includes(stat.label)
              ? Math.min(100, Math.round((stat.value / s.contractTotal) * 100)) : null;
            return (
              <div key={stat.label} className="rounded-xl bg-slate-50 px-3 py-2">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs text-gray-500">{stat.label}</span>
                  {pct !== null && <span className="text-[11px] tabular-nums text-gray-400">{pct}%</span>}
                </div>
                <div className="truncate text-right text-lg font-semibold tabular-nums text-gray-900">{fmtMoney(stat.value)}</div>
                {pct !== null && (
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-gray-200">
                    <div className={`h-full rounded-full ${stat.label === "已收款" ? "bg-green-500" : "bg-blue-500"}`} style={{ width: `${pct}%` }} />
                  </div>
                )}
                {stat.hint && <div className="mt-0.5 text-[11px] text-gray-400">{stat.hint}</div>}
              </div>
            );
          })}
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          {FILTERS.filter((f) => f.key !== "share" || data.access.bonus).map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => setFilter(f.key)}
              className={`rounded-full px-3 py-1 text-xs ${filter === f.key ? "bg-slate-800 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {visible.length === 0 ? (
          <Empty>尚無歷程紀錄</Empty>
        ) : (
          <ol className="mt-3 space-y-0">
            {visible.map((e) => (
              <li key={e.key} className="flex flex-wrap gap-x-3 gap-y-1 border-b border-gray-50 py-2 last:border-0 sm:flex-nowrap">
                <div className="w-20 shrink-0 text-xs tabular-nums text-gray-500 sm:w-24">{e.date || "—"}</div>
                <span className={`h-fit shrink-0 rounded-full px-2 py-0.5 text-[11px] ${KIND_CLASS[e.kind]}`}>
                  {KIND_LABEL[e.kind]}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-gray-800">
                    {e.title}
                    {e.actorName && <span className="ml-2 text-xs text-gray-400">{e.actorName}</span>}
                  </div>
                  {e.detail && <div className="whitespace-pre-wrap text-xs text-gray-500">{e.detail}</div>}
                </div>
                {e.amount != null && (
                  <div className={`shrink-0 text-sm font-medium tabular-nums ${e.kind === "received" ? "text-green-700" : e.kind === "disbursement" ? "text-red-700" : "text-gray-800"}`}>
                    {e.kind === "disbursement" ? "−" : ""}{fmtMoney(e.amount)}
                  </div>
                )}
                {e.kind === "note" && (
                  <button
                    type="button"
                    className="h-fit shrink-0 text-xs text-gray-400 hover:text-red-600"
                    onClick={() => void onDeleteNote(e.key.slice("note:".length))}
                  >
                    刪除
                  </button>
                )}
              </li>
            ))}
          </ol>
        )}
        {events.length > 30 && (
          <button type="button" className="mt-2 text-sm text-gray-600 hover:underline" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "收合" : `顯示全部 ${events.length} 筆`}
          </button>
        )}

        <div className="mt-4 border-t border-gray-100 pt-3">
          {data.notesAvailable ? (
            <div className="flex flex-wrap items-start gap-2">
              <textarea
                value={noteBody}
                onChange={(ev) => setNoteBody(ev.target.value)}
                rows={2}
                placeholder="新增記事：例如客戶確認追加、撥款約定、分潤談判過程…"
                className="min-w-64 flex-1 rounded-lg border border-gray-200 px-3 py-2 text-sm"
              />
              <Button variant="secondary" size="sm" onClick={() => void onAddNote()} disabled={savingNote || !noteBody.trim()}>
                {savingNote ? "儲存中…" : "新增記事"}
              </Button>
            </div>
          ) : (
            <p className="text-xs text-amber-700">記事功能待開通（資料庫待套用 sql/0207），時間軸與數字不受影響。</p>
          )}
        </div>
      </Card>
    </div>
  );
}
