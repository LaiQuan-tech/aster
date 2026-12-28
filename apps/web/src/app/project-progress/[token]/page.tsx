"use client";

/** 客戶唯讀進度頁（2026-12-27）：token 連結、只看客戶可見任務、確認里程碑。 */
import { apiErrorMessage } from "@/lib/api-client";
import { use, useCallback, useEffect, useState } from "react";

interface Task {
  id: string; title: string; due_on: string | null; status: string;
  is_milestone: boolean; client_confirmed_at: string | null; client_confirmed_name: string | null;
}
const STATUS: Record<string, string> = { todo: "待辦", doing: "進行中", waiting_client: "等您確認", done: "完成", cancelled: "取消" };

export default function ProjectProgressPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [data, setData] = useState<{ project: { name: string } | null; tasks: Task[]; comments: Array<{ id: string; body: string; created_at: string }>; counts: { total: number; done: number } } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const apiBase = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${apiBase}/api/public/project-progress/${token}`);
      const body = await r.json();
      if (!r.ok) throw new Error(body.message ?? "連結已失效");
      setData(body);
    } catch (err) { setError(apiErrorMessage(err, "載入失敗")); }
  }, [apiBase, token]);
  useEffect(() => { void load(); }, [load]);

  async function confirm(t: Task) {
    if (!name.trim()) { alert("請先填您的姓名，再確認里程碑"); return; }
    if (!window.confirm(`確認里程碑「${t.title}」已完成？`)) return;
    const r = await fetch(`${apiBase}/api/public/project-progress/${token}/confirm/${t.id}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: name.trim() }),
    });
    if (!r.ok) { alert("確認失敗，請聯絡專案負責人"); return; }
    await load();
  }

  if (error) return <main className="mx-auto max-w-2xl p-6"><h1 className="text-xl font-semibold">專案進度</h1><p className="mt-2 text-red-600">{error}</p></main>;
  if (!data) return <main className="mx-auto max-w-2xl p-6">載入中…</main>;
  return (
    <main className="mx-auto max-w-2xl p-4 sm:p-6">
      <h1 className="text-xl font-semibold text-gray-900">{data.project?.name ?? "專案"} 進度</h1>
      <p className="mt-1 text-sm tabular-nums text-gray-600">共 {data.counts.total} 項・完成 {data.counts.done} 項</p>
      <div className="mt-4">
        <label className="text-sm text-gray-600" htmlFor="confirm-name">您的姓名（確認里程碑時用）</label>
        <input id="confirm-name" className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2" value={name}
          onChange={(e) => setName(e.target.value)} placeholder="例如：王小明" autoComplete="name" />
      </div>
      <div className="mt-4 space-y-2">
        {data.tasks.map((t) => (
          <div key={t.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 p-3">
            <span className={t.status === "done" ? "text-gray-400 line-through" : "font-medium text-gray-900"}>{t.title}</span>
            {t.is_milestone && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800">里程碑</span>}
            <span className="text-sm text-gray-500">{STATUS[t.status] ?? t.status}{t.due_on ? `・預計 ${t.due_on}` : ""}</span>
            {t.client_confirmed_at
              ? <span className="ml-auto text-sm text-green-700">已確認（{t.client_confirmed_name}）</span>
              : t.is_milestone && (
                <button type="button" onClick={() => void confirm(t)}
                  className="ml-auto rounded-md bg-blue-600 px-3 py-1.5 text-sm text-white">確認完成</button>
              )}
          </div>
        ))}
        {data.tasks.length === 0 && <p className="text-gray-500">目前沒有公開的進度項目。</p>}
      </div>
      {data.comments.length > 0 && (
        <section className="mt-6">
          <h2 className="text-base font-semibold text-gray-900">交付與留言</h2>
          {data.comments.map((c) => (
            <p key={c.id} className="mt-2 text-sm text-gray-700"><span className="tabular-nums text-gray-400">{c.created_at.slice(0, 10)}</span> {c.body}</p>
          ))}
        </section>
      )}
    </main>
  );
}
