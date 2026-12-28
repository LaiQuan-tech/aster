"use client";

/**
 * 專案任務（2026-12-27）：任務／子任務＋負責人＋到期日、留言＋附件交付、
 * 行事曆檢視、範本套用、客戶唯讀進度連結、結案檢查。API /projects/:id/tasks。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Card, Empty, Pill, PrimaryButton, Button, inputCls, labelCls, useToast } from "@/components/admin-ui";
import { apiFetch, apiErrorMessage } from "@/lib/api-client";
import { useLoadSeq } from "@/lib/use-load-seq";
import { TAIPEI_TZ, localDateKey, todayKey } from "@/lib/ess-format";
import { getEmployees, type Employee } from "@/lib/admin-api";

interface Task {
  id: string; parent_id: string | null; title: string; description: string | null;
  assignee_emp_id: string | null; due_on: string | null;
  status: "todo" | "doing" | "waiting_client" | "done" | "cancelled";
  is_milestone: boolean; client_visible: boolean;
  client_confirmed_at: string | null; client_confirmed_name: string | null;
}
interface Comment { id: string; task_id: string | null; body: string; attachment_name: string | null; client_visible: boolean; created_at: string }
interface Template { id: string; name: string; items: Array<{ title: string; offsetDays?: number }> }

const STATUS_LABEL: Record<Task["status"], string> = {
  todo: "待辦", doing: "進行中", waiting_client: "等客戶", done: "完成", cancelled: "取消",
};

export function ProjectTasksCard({ projectId }: { projectId: string }) {
  const toast = useToast();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [comments, setComments] = useState<Comment[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [migrationRequired, setMigrationRequired] = useState(false);
  const [view, setView] = useState<"list" | "calendar">("list");
  const [title, setTitle] = useState("");
  const [parentId, setParentId] = useState("");
  const [assignee, setAssignee] = useState("");
  const [dueOn, setDueOn] = useState("");
  const [isMilestone, setIsMilestone] = useState(false);
  const [clientVisible, setClientVisible] = useState(false);
  const [commentBody, setCommentBody] = useState("");
  const [commentClient, setCommentClient] = useState(false);
  const [templateId, setTemplateId] = useState("");
  const [startOn, setStartOn] = useState(() => todayKey(TAIPEI_TZ));
  const [clientLink, setClientLink] = useState<string | null>(null);
  const [closeMsg, setCloseMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 讀不到任務時不能寫成「尚無任務」；成功讀過才算有資料。 */
  const [loadState, setLoadState] = useState<"loading" | "ok" | "failed">("loading");
  const beginLoad = useLoadSeq(projectId);

  const load = useCallback(async () => {
    const isLatest = beginLoad();
    if (!isLatest()) return;
    try {
      const r = await apiFetch<{ tasks: Task[]; comments: Comment[]; migrationRequired?: string }>(`/projects/${projectId}/tasks`);
      if (!isLatest()) return;
      setLoadState("ok");
      setTasks(r.tasks); setComments(r.comments); setMigrationRequired(!!r.migrationRequired);
    } catch {
      // 任務載入失敗不擋專案頁其他區，只在本區塊顯示並可重試。
      if (!isLatest()) return;
      setLoadState("failed");
      setTasks([]); setComments([]);
    }
  }, [projectId, beginLoad]);

  function retry() {
    setLoadState("loading");
    void load();
  }

  useEffect(() => {
    void load();
    getEmployees().then((r) => setEmployees(r.employees)).catch(() => {});
    apiFetch<{ templates: Template[] }>("/project-templates").then((r) => setTemplates(r.templates)).catch(() => {});
  }, [load]);

  const empName = (id: string | null) => employees.find((e) => e.id === id)?.name ?? "未指派";
  const today = todayKey(TAIPEI_TZ);
  const overdue = tasks.filter((t) => t.due_on && t.due_on < today && t.status !== "done" && t.status !== "cancelled");
  const waiting = tasks.filter((t) => t.status === "waiting_client");
  const roots = tasks.filter((t) => !t.parent_id);
  const childrenOf = (id: string) => tasks.filter((t) => t.parent_id === id);

  const calendar = useMemo(() => {
    const byDate = new Map<string, Task[]>();
    for (const t of tasks) {
      if (!t.due_on) continue;
      byDate.set(t.due_on, [...(byDate.get(t.due_on) ?? []), t]);
    }
    return [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [tasks]);

  async function addTask() {
    if (!title.trim()) { toast.show("任務標題必填", "error"); return; }
    setBusy(true);
    try {
      await apiFetch(`/projects/${projectId}/tasks`, {
        method: "POST",
        body: JSON.stringify({
          title: title.trim(), parentId: parentId || null, assigneeEmpId: assignee || null,
          dueOn: dueOn || null, isMilestone, clientVisible,
        }),
      });
      setTitle(""); setParentId(""); setIsMilestone(false); setClientVisible(false);
      await load();
    } catch (err) { toast.show(apiErrorMessage(err, "新增任務失敗"), "error"); }
    finally { setBusy(false); }
  }

  async function setStatus(t: Task, status: Task["status"]) {
    try {
      await apiFetch(`/projects/${projectId}/tasks/${t.id}`, { method: "PATCH", body: JSON.stringify({ status }) });
      await load();
    } catch (err) { toast.show(apiErrorMessage(err, "更新狀態失敗"), "error"); }
  }

  async function addComment() {
    if (busy || !commentBody.trim()) return;
    setBusy(true);
    try {
      await apiFetch(`/projects/${projectId}/task-comments`, {
        method: "POST", body: JSON.stringify({ body: commentBody.trim(), clientVisible: commentClient }),
      });
      setCommentBody(""); setCommentClient(false);
      await load();
    } catch (err) { toast.show(apiErrorMessage(err, "留言失敗"), "error"); }
    finally { setBusy(false); }
  }

  async function applyTemplate() {
    if (!templateId) { toast.show("先選範本", "error"); return; }
    if (!confirm(`套用範本到這個專案？會依起始日 ${startOn} 推算到期日新增任務。`)) return;
    setBusy(true);
    try {
      const r = await apiFetch<{ created: number }>(`/projects/${projectId}/tasks/apply-template`, {
        method: "POST", body: JSON.stringify({ templateId, startOn }),
      });
      toast.show(`已套用範本，新增 ${r.created} 筆任務`, "success");
      await load();
    } catch (err) { toast.show(apiErrorMessage(err, "套用範本失敗"), "error"); }
    finally { setBusy(false); }
  }

  async function saveAsTemplate() {
    const name = prompt("範本名稱（會存目前任務清單，到期日轉成相對天數）");
    if (!name?.trim()) return;
    const base = tasks.filter((t) => t.due_on).map((t) => t.due_on!).sort()[0] ?? today;
    const items = tasks.filter((t) => !t.parent_id).map((t) => ({
      title: t.title,
      offsetDays: t.due_on ? Math.max(0, Math.round((Date.parse(t.due_on) - Date.parse(base)) / 86400_000)) : 0,
      isMilestone: t.is_milestone, clientVisible: t.client_visible,
    }));
    try {
      await apiFetch("/project-templates", { method: "POST", body: JSON.stringify({ name: name.trim(), items }) });
      toast.show(`範本「${name.trim()}」已存（${items.length} 筆）`, "success");
      const r = await apiFetch<{ templates: Template[] }>("/project-templates");
      setTemplates(r.templates);
    } catch (err) { toast.show(apiErrorMessage(err, "存範本失敗（限 HR）"), "error"); }
  }

  async function makeClientLink() {
    if (!confirm("產生客戶唯讀進度連結？客戶只能看標記「客戶可見」的任務與留言，可確認里程碑；連結 90 天有效。")) return;
    try {
      const r = await apiFetch<{ path: string }>(`/projects/${projectId}/client-link`, { method: "POST" });
      setClientLink(`${window.location.origin}${r.path}`);
    } catch (err) { toast.show(apiErrorMessage(err, "產生連結失敗"), "error"); }
  }

  async function closeCheck() {
    try {
      const r = await apiFetch<{ message: string }>(`/projects/${projectId}/close-check`, { method: "POST" });
      setCloseMsg(r.message);
    } catch (err) { toast.show(apiErrorMessage(err, "結案檢查失敗"), "error"); }
  }

  const taskRow = (t: Task, depth: number) => (
    <div key={t.id} className="flex flex-wrap items-center gap-2 border-b border-gray-100 py-2 text-sm" style={{ paddingLeft: depth * 24 }}>
      <span className={t.status === "done" ? "text-gray-400 line-through" : "font-medium text-gray-900"}>{t.title}</span>
      {t.is_milestone && <Pill tone="amber">里程碑</Pill>}
      {t.client_visible && <Pill tone="blue">客戶可見</Pill>}
      {t.client_confirmed_at && <Pill tone="green">客戶已確認（{t.client_confirmed_name}）</Pill>}
      <span className="text-gray-500">{empName(t.assignee_emp_id)}</span>
      {t.due_on && <span className={`tabular-nums ${t.due_on < today && t.status !== "done" ? "font-semibold text-red-600" : "text-gray-500"}`}>到期 {t.due_on}</span>}
      <select className="ml-auto rounded-md border border-gray-300 px-2 py-1 text-sm" value={t.status}
        aria-label={`任務狀態 ${t.title}`} onChange={(e) => void setStatus(t, e.target.value as Task["status"])}>
        {(Object.keys(STATUS_LABEL) as Task["status"][]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
      </select>
    </div>
  );

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-base font-semibold text-gray-900">專案任務</h2>
        <span className="text-sm tabular-nums text-gray-600">
          {loadState === "ok" ? `共 ${tasks.length} 筆・完成 ${tasks.filter((t) => t.status === "done").length} 筆` : loadState === "failed" ? "讀不到" : "載入中…"}
          {overdue.length > 0 && <span className="text-red-600">・逾期 {overdue.length} 筆</span>}
          {waiting.length > 0 && <span className="text-amber-700">・等客戶 {waiting.length} 筆</span>}
        </span>
        <div className="ml-auto flex gap-2">
          <Button type="button" onClick={() => setView(view === "list" ? "calendar" : "list")}>
            {view === "list" ? "行事曆檢視" : "清單檢視"}
          </Button>
          <Button type="button" onClick={() => void makeClientLink()}>客戶進度連結</Button>
          <Button type="button" onClick={() => void closeCheck()}>結案檢查</Button>
        </div>
      </div>
      {migrationRequired && <p className="mt-2 text-sm text-amber-700">專案任務資料表尚未套用（migration 0211），要確認套用後才能新增任務。</p>}
      {clientLink && (
        <p className="mt-2 break-all rounded-md bg-blue-50 p-2 text-sm text-blue-900">
          客戶唯讀進度連結（請複製傳給客戶）：{clientLink}
        </p>
      )}
      {closeMsg && <p className="mt-2 rounded-md bg-gray-50 p-2 text-sm text-gray-800">{closeMsg}</p>}

      {loadState === "failed" ? (
        <div className="mt-3 flex items-center gap-3 text-sm text-red-600" role="alert">
          讀不到，請重試
          <Button type="button" onClick={retry}>重試</Button>
        </div>
      ) : loadState === "loading" ? (
        <Empty>載入中…</Empty>
      ) : view === "calendar" ? (
        calendar.length === 0 ? <Empty>沒有設定到期日的任務。</Empty> : (
          <div className="mt-3 space-y-2">
            {calendar.map(([date, list]) => (
              <div key={date} className="flex gap-3 text-sm">
                <span className={`w-28 shrink-0 tabular-nums ${date < today ? "font-semibold text-red-600" : "text-gray-600"}`}>{date}</span>
                <span>{list.map((t) => `${t.title}（${STATUS_LABEL[t.status]}）`).join("、")}</span>
              </div>
            ))}
          </div>
        )
      ) : tasks.length === 0 ? (
        <Empty>尚無任務。用下方新增，或套用範本。</Empty>
      ) : (
        <div className="mt-2">
          {roots.map((t) => (<div key={t.id}>{taskRow(t, 0)}{childrenOf(t.id).map((c) => taskRow(c, 1))}</div>))}
        </div>
      )}

      <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <div className="lg:col-span-2">
          <label className={labelCls}>新任務標題（必填）</label>
          <input className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：交付初稿給客戶確認" />
        </div>
        <div>
          <label className={labelCls}>上層任務（子任務才選）</label>
          <select className={inputCls} value={parentId} onChange={(e) => setParentId(e.target.value)}>
            <option value="">無（主任務）</option>
            {roots.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls}>負責人</label>
          <select className={inputCls} value={assignee} onChange={(e) => setAssignee(e.target.value)}>
            <option value="">未指派</option>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls}>到期日</label>
          <input type="date" className={inputCls} value={dueOn} onChange={(e) => setDueOn(e.target.value)} />
        </div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={isMilestone} onChange={(e) => setIsMilestone(e.target.checked)} />里程碑</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={clientVisible} onChange={(e) => setClientVisible(e.target.checked)} />客戶可見（進度頁）</label>
        <div><PrimaryButton type="button" disabled={busy} onClick={() => void addTask()}>新增任務</PrimaryButton></div>
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-2 border-t border-gray-100 pt-3">
        <div>
          <label className={labelCls}>專案範本</label>
          <select className={inputCls} value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
            <option value="">選範本（共 {templates.length} 份）</option>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}（{t.items.length} 筆）</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls}>起始日</label>
          <input type="date" className={inputCls} value={startOn} onChange={(e) => setStartOn(e.target.value)} />
        </div>
        <Button type="button" disabled={busy} onClick={() => void applyTemplate()}>套用範本</Button>
        <Button type="button" disabled={tasks.length === 0} onClick={() => void saveAsTemplate()}>目前任務存成範本</Button>
      </div>

      <div className="mt-4 border-t border-gray-100 pt-3">
        <h3 className="text-sm font-semibold text-gray-900">留言與交付{loadState === "ok" ? `（${comments.length} 筆）` : ""}</h3>
        <div className="mt-2 space-y-2">
          {comments.map((c) => (
            <p key={c.id} className="text-sm text-gray-700">
              <span className="tabular-nums text-gray-400">{localDateKey(c.created_at, TAIPEI_TZ)}</span> {c.body}
              {c.attachment_name && <span className="text-gray-500">（附件：{c.attachment_name}）</span>}
              {c.client_visible && <Pill tone="blue" className="ml-1">客戶可見</Pill>}
            </p>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input className={`${inputCls} min-w-64 flex-1`} value={commentBody} onChange={(e) => setCommentBody(e.target.value)}
            placeholder="留言或交付說明（附件請先上傳到文件區，再把檔名寫在這裡）" />
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={commentClient} onChange={(e) => setCommentClient(e.target.checked)} />客戶可見</label>
          <Button type="button" disabled={busy} onClick={() => void addComment()}>送出留言</Button>
        </div>
      </div>
    </Card>
  );
}
