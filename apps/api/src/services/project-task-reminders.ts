import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingTableError } from "../lib/schema-compat.js"
import { fetchAllPages, selectAllPages } from "../lib/select-all-pages.js"

/**
 * 專案任務到期提醒（2026-12-27；2026-12-28 抽出給手動與排程共用）：逾期／3 天內到期／等客戶逾 3 天 → 站內通知負責人。
 * 同一天同一任務同一種提醒只發一次；停用／離職的負責人、已刪除或已封存專案的任務不提醒。
 */
export interface ProjectTaskReminderResult {
  scanned: number
  hits: number
  queued: number
  migrationRequired?: string
}

interface TaskRow {
  id: string
  project_id: string
  title: string
  assignee_emp_id: string
  due_on: string | null
  status: string
  waiting_since: string | null
}

const DAY_MS = 86_400_000
const taipeiDay = (offset: number) => new Date(Date.now() + 8 * 3600_000 + offset * DAY_MS).toISOString().slice(0, 10)

/** 沒刪除、沒封存的專案 id（提醒與每日摘要共用）。 */
export async function loadLiveProjectIds(tenantId: string): Promise<Set<string>> {
  const rows = await selectAllPages<{ id: string }>(
    (from, to) =>
      supabaseAdmin.from("projects").select("id")
        .eq("tenant_id", tenantId).is("deleted_at", null).is("archived_at", null)
        .order("id", { ascending: true }).range(from, to),
    "live projects",
  )
  return new Set(rows.map((r) => r.id))
}

export async function runProjectTaskReminders(tenantId: string): Promise<ProjectTaskReminderResult> {
  const today = taipeiDay(0)
  const soon = taipeiDay(3)
  const tasks = await fetchAllPages<TaskRow>(
    (from, to) =>
      supabaseAdmin.from("project_tasks")
        .select("id, project_id, title, assignee_emp_id, due_on, status, waiting_since")
        .eq("tenant_id", tenantId).is("deleted_at", null)
        .neq("status", "done").neq("status", "cancelled")
        .not("assignee_emp_id", "is", null)
        .order("id", { ascending: true }).range(from, to),
    "project task reminders",
  )
  if (tasks.error) {
    if (isMissingTableError(tasks.error)) return { scanned: 0, hits: 0, queued: 0, migrationRequired: "0211" }
    throw new Error(`project task reminders: ${tasks.error.message}`)
  }
  const [projects, staff, sent] = await Promise.all([
    loadLiveProjectIds(tenantId),
    selectAllPages<{ id: string }>(
      (from, to) => supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).eq("status", "active").order("id", { ascending: true }).range(from, to),
      "project task reminders (employees)",
    ),
    // 今天已通知過的不再發。讀不到就報錯，不當作沒發過——否則會重複通知。
    selectAllPages<{ payload: { taskId?: string; kind?: string } | null }>(
      (from, to) =>
        supabaseAdmin.from("notifications").select("id, payload")
          .eq("tenant_id", tenantId).eq("type", "project_task_reminder").gte("created_at", `${today}T00:00:00+08:00`)
          .order("id", { ascending: true }).range(from, to),
      "project task reminders (sent)",
    ),
  ])
  const active = new Set(staff.map((e) => e.id))
  const hits = tasks.data
    .filter((t) => projects.has(t.project_id) && active.has(t.assignee_emp_id))
    .flatMap((t) => {
      if (t.status === "waiting_client" && t.waiting_since && Date.now() - new Date(t.waiting_since).getTime() > 3 * DAY_MS)
        return [{ t, kind: "waiting_client_overdue", label: "等客戶逾 3 天" }]
      if (t.due_on && t.due_on < today) return [{ t, kind: "overdue", label: `已逾期（到期 ${t.due_on}）` }]
      if (t.due_on && t.due_on <= soon) return [{ t, kind: "due_soon", label: `即將到期（${t.due_on}）` }]
      return []
    })
  const sentKeys = new Set(sent.map((n) => `${n.payload?.taskId}:${n.payload?.kind}`))
  const rows = hits
    .filter((h) => !sentKeys.has(`${h.t.id}:${h.kind}`))
    .map((h) => ({
      tenant_id: tenantId, employee_id: h.t.assignee_emp_id, type: "project_task_reminder",
      title: `專案任務提醒：${h.label}`, body: `「${h.t.title}」${h.label}，請處理或更新狀態。`,
      channel: "inapp", status: "pending",
      payload: { channels: [], taskId: h.t.id, projectId: h.t.project_id, kind: h.kind, date: today },
    }))
  if (rows.length > 0) {
    const { error } = await supabaseAdmin.from("notifications").insert(rows)
    if (error) throw new Error(`project task reminders (insert): ${error.message}`)
  }
  return { scanned: tasks.data.length, hits: hits.length, queued: rows.length }
}
