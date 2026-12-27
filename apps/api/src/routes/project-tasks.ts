import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import crypto from "node:crypto"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { callerCapability } from "../middleware/capability.js"
import { resolveSelf } from "../middleware/scope.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { writeAuditLog } from "../services/audit.js"
import { isMissingTableError } from "../lib/schema-compat.js"

export const projectTasksRouter = Router()

/**
 * 專案管理（2026-12-27）：任務／子任務＋負責人＋到期日、留言＋附件交付、範本、
 * 客戶唯讀進度頁＋里程碑確認、提醒（逾期／等客戶逾時）、固定自動化草稿
 * （里程碑確認→請款要確認、結案檢查→結算分潤要確認；都不直接送出／發放，兩步原則）。
 * 資料表 sql/0211；未套用時回空清單＋migrationRequired，不崩。
 */

const TASK_COLS = "id, project_id, parent_id, title, description, assignee_emp_id, due_on, status, is_milestone, client_visible, client_confirmed_at, client_confirmed_name, waiting_since, completed_at, sort_order, created_by_emp_id, created_at, updated_at"

async function canEditProjects(req: Request, tenantId: string): Promise<boolean> {
  return callerCapability(tenantId, req.auth?.userId, "projects.view", "edit")
}

const taskBody = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).nullable().optional(),
  parentId: z.string().uuid().nullable().optional(),
  assigneeEmpId: z.string().uuid().nullable().optional(),
  dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  status: z.enum(["todo", "doing", "waiting_client", "done", "cancelled"]).optional(),
  isMilestone: z.boolean().optional(),
  clientVisible: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
})

function taskRow(b: z.infer<typeof taskBody>): Record<string, unknown> {
  const row: Record<string, unknown> = {}
  const map: Array<[keyof z.infer<typeof taskBody>, string]> = [
    ["title", "title"], ["description", "description"], ["parentId", "parent_id"],
    ["assigneeEmpId", "assignee_emp_id"], ["dueOn", "due_on"], ["status", "status"],
    ["isMilestone", "is_milestone"], ["clientVisible", "client_visible"], ["sortOrder", "sort_order"],
  ]
  for (const [k, col] of map) if (b[k] !== undefined) row[col] = b[k]
  if (b.status === "waiting_client") row.waiting_since = new Date().toISOString()
  if (b.status && b.status !== "waiting_client") row.waiting_since = null
  if (b.status === "done") row.completed_at = new Date().toISOString()
  if (b.status && b.status !== "done") row.completed_at = null
  return row
}

projectTasksRouter.get("/projects/:id/tasks", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    const { data, error } = await supabaseAdmin.from("project_tasks").select(TASK_COLS)
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).is("deleted_at", null)
      .order("sort_order", { ascending: true }).order("created_at", { ascending: true })
    if (error) {
      if (isMissingTableError(error)) { res.status(200).json({ tasks: [], comments: [], migrationRequired: "0211" }); return }
      throw new Error(error.message)
    }
    const { data: comments } = await supabaseAdmin.from("project_task_comments")
      .select("id, task_id, author_emp_id, body, attachment_name, attachment_path, client_visible, created_at")
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).is("deleted_at", null)
      .order("created_at", { ascending: true })
    res.status(200).json({ tasks: data ?? [], comments: comments ?? [], counts: { tasks: (data ?? []).length, comments: (comments ?? []).length } })
  } catch (err) { next(err) }
})

projectTasksRouter.post("/projects/:id/tasks", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  const parsed = taskBody.safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() }); return }
  try {
    if (!(await canEditProjects(req, tenantId))) { res.status(403).json({ error: "forbidden", message: "你的角色不能編輯專案任務" }); return }
    const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
    const { data, error } = await supabaseAdmin.from("project_tasks").insert({
      tenant_id: tenantId, project_id: req.params.id, created_by_emp_id: self?.id ?? null, ...taskRow(parsed.data),
    }).select(TASK_COLS).single()
    if (error) {
      if (isMissingTableError(error)) { res.status(409).json({ error: "migration_required", message: "專案任務資料表尚未套用（migration 0211），要確認後再用" }); return }
      throw new Error(error.message)
    }
    res.status(201).json({ task: data })
  } catch (err) { next(err) }
})

projectTasksRouter.patch("/projects/:id/tasks/:taskId", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  const parsed = taskBody.partial().safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() }); return }
  try {
    const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
    const { data: existing } = await supabaseAdmin.from("project_tasks").select("id, assignee_emp_id")
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).eq("id", req.params.taskId).is("deleted_at", null).maybeSingle()
    if (!existing) { res.status(404).json({ error: "not_found" }); return }
    const isAssignee = !!self && (existing as { assignee_emp_id: string | null }).assignee_emp_id === self.id
    if (!isAssignee && !(await canEditProjects(req, tenantId))) { res.status(403).json({ error: "forbidden" }); return }
    const { data, error } = await supabaseAdmin.from("project_tasks")
      .update({ ...taskRow(parsed.data as z.infer<typeof taskBody>), updated_at: new Date().toISOString() })
      .eq("tenant_id", tenantId).eq("id", req.params.taskId).select(TASK_COLS).single()
    if (error) throw new Error(error.message)
    res.status(200).json({ task: data })
  } catch (err) { next(err) }
})

projectTasksRouter.delete("/projects/:id/tasks/:taskId", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    if (!(await canEditProjects(req, tenantId))) { res.status(403).json({ error: "forbidden" }); return }
    const { error } = await supabaseAdmin.from("project_tasks")
      .update({ deleted_at: new Date().toISOString() })
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).eq("id", req.params.taskId)
    if (error) throw new Error(error.message)
    res.status(200).json({ id: req.params.taskId })
  } catch (err) { next(err) }
})

const commentBody = z.object({
  taskId: z.string().uuid().nullable().optional(),
  body: z.string().trim().min(1).max(4000),
  attachmentName: z.string().trim().max(300).nullable().optional(),
  attachmentPath: z.string().trim().max(1000).nullable().optional(),
  clientVisible: z.boolean().optional(),
})

projectTasksRouter.post("/projects/:id/task-comments", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  const parsed = commentBody.safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() }); return }
  try {
    if (!(await canEditProjects(req, tenantId))) { res.status(403).json({ error: "forbidden" }); return }
    const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
    const { data, error } = await supabaseAdmin.from("project_task_comments").insert({
      tenant_id: tenantId, project_id: req.params.id, task_id: parsed.data.taskId ?? null,
      author_emp_id: self?.id ?? null, body: parsed.data.body,
      attachment_name: parsed.data.attachmentName ?? null, attachment_path: parsed.data.attachmentPath ?? null,
      client_visible: parsed.data.clientVisible ?? false,
    }).select("id, task_id, author_emp_id, body, attachment_name, attachment_path, client_visible, created_at").single()
    if (error) {
      if (isMissingTableError(error)) { res.status(409).json({ error: "migration_required", message: "專案任務資料表尚未套用（migration 0211）" }); return }
      throw new Error(error.message)
    }
    res.status(201).json({ comment: data })
  } catch (err) { next(err) }
})

// ── 範本 ──────────────────────────────────────────────────────────────
const templateBody = z.object({
  name: z.string().trim().min(1).max(100),
  items: z.array(z.object({
    title: z.string().trim().min(1).max(200),
    offsetDays: z.number().int().min(0).max(3650).optional(),
    isMilestone: z.boolean().optional(),
    clientVisible: z.boolean().optional(),
  })).min(1).max(100),
})

projectTasksRouter.get("/project-templates", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    const { data, error } = await supabaseAdmin.from("project_templates").select("id, name, items, created_at")
      .eq("tenant_id", tenantId).is("deleted_at", null).order("created_at", { ascending: true })
    if (error && isMissingTableError(error)) { res.status(200).json({ templates: [], migrationRequired: "0211" }); return }
    if (error) throw new Error(error.message)
    res.status(200).json({ templates: data ?? [] })
  } catch (err) { next(err) }
})

projectTasksRouter.post("/project-templates", requireAuth, requireTenant, requireHrAdmin, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  const parsed = templateBody.safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() }); return }
  try {
    const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
    const { data, error } = await supabaseAdmin.from("project_templates").insert({
      tenant_id: tenantId, name: parsed.data.name, items: parsed.data.items, created_by_emp_id: self?.id ?? null,
    }).select("id, name, items, created_at").single()
    if (error) {
      if (isMissingTableError(error)) { res.status(409).json({ error: "migration_required", message: "專案範本資料表尚未套用（migration 0211）" }); return }
      throw new Error(error.message)
    }
    res.status(201).json({ template: data })
  } catch (err) { next(err) }
})

projectTasksRouter.post("/projects/:id/tasks/apply-template", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  const parsed = z.object({
    templateId: z.string().uuid(),
    startOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }).safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: "invalid_body" }); return }
  try {
    if (!(await canEditProjects(req, tenantId))) { res.status(403).json({ error: "forbidden" }); return }
    const { data: tpl } = await supabaseAdmin.from("project_templates").select("id, name, items")
      .eq("tenant_id", tenantId).eq("id", parsed.data.templateId).is("deleted_at", null).maybeSingle()
    if (!tpl) { res.status(404).json({ error: "template_not_found" }); return }
    const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
    const items = ((tpl as { items: unknown[] }).items ?? []) as Array<{ title: string; offsetDays?: number; isMilestone?: boolean; clientVisible?: boolean }>
    const start = new Date(`${parsed.data.startOn}T00:00:00Z`)
    const rows = items.map((item, i) => {
      const due = new Date(start.getTime() + (item.offsetDays ?? 0) * 86400_000)
      return {
        tenant_id: tenantId, project_id: req.params.id, title: item.title,
        due_on: due.toISOString().slice(0, 10), is_milestone: !!item.isMilestone,
        client_visible: !!item.clientVisible, sort_order: i, created_by_emp_id: self?.id ?? null,
      }
    })
    const { data, error } = await supabaseAdmin.from("project_tasks").insert(rows).select("id")
    if (error) throw new Error(error.message)
    res.status(201).json({ created: (data ?? []).length, template: (tpl as { name: string }).name })
  } catch (err) { next(err) }
})

// ── 客戶唯讀進度連結 ──────────────────────────────────────────────────
const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

projectTasksRouter.post("/projects/:id/client-link", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    if (!(await canEditProjects(req, tenantId))) { res.status(403).json({ error: "forbidden" }); return }
    const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
    const token = crypto.randomBytes(24).toString("base64url")
    const expiresAt = new Date(Date.now() + 90 * 86400_000).toISOString()
    const { data, error } = await supabaseAdmin.from("project_client_links").insert({
      tenant_id: tenantId, project_id: req.params.id, token_hash: sha256(token),
      expires_at: expiresAt, created_by_emp_id: self?.id ?? null,
    }).select("id, expires_at").single()
    if (error) {
      if (isMissingTableError(error)) { res.status(409).json({ error: "migration_required", message: "客戶進度連結資料表尚未套用（migration 0211）" }); return }
      throw new Error(error.message)
    }
    await writeAuditLog({
      tenantId, tableName: "project_client_links", recordId: (data as { id: string }).id, action: "INSERT",
      newRow: { projectId: req.params.id, expiresAt }, actorEmpId: self?.id ?? null, context: "產生客戶唯讀進度連結（90 天）",
    })
    res.status(201).json({ id: (data as { id: string }).id, token, expiresAt, path: `/project-progress/${token}` })
  } catch (err) { next(err) }
})

projectTasksRouter.delete("/projects/:id/client-link/:linkId", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    if (!(await canEditProjects(req, tenantId))) { res.status(403).json({ error: "forbidden" }); return }
    const { error } = await supabaseAdmin.from("project_client_links")
      .update({ revoked_at: new Date().toISOString() })
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).eq("id", req.params.linkId)
    if (error) throw new Error(error.message)
    res.status(200).json({ id: req.params.linkId, revoked: true })
  } catch (err) { next(err) }
})

async function resolveClientLink(token: string) {
  const { data } = await supabaseAdmin.from("project_client_links")
    .select("id, tenant_id, project_id, expires_at, revoked_at").eq("token_hash", sha256(token)).maybeSingle()
  if (!data) return null
  const link = data as { id: string; tenant_id: string; project_id: string; expires_at: string | null; revoked_at: string | null }
  if (link.revoked_at) return null
  if (link.expires_at && new Date(link.expires_at) < new Date()) return null
  return link
}

/** 公開唯讀進度（不需登入，token 即憑證）：只給客戶可見任務與留言，不含金額／分潤／內部留言。 */
projectTasksRouter.get("/public/project-progress/:token", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const link = await resolveClientLink(req.params.token as string)
    if (!link) { res.status(404).json({ error: "link_invalid", message: "連結已失效或過期，請聯絡專案負責人" }); return }
    const { data: project } = await supabaseAdmin.from("projects").select("id, name, status")
      .eq("tenant_id", link.tenant_id).eq("id", link.project_id).maybeSingle()
    const { data: tasks } = await supabaseAdmin.from("project_tasks")
      .select("id, parent_id, title, due_on, status, is_milestone, client_confirmed_at, client_confirmed_name, completed_at")
      .eq("tenant_id", link.tenant_id).eq("project_id", link.project_id)
      .eq("client_visible", true).is("deleted_at", null)
      .order("sort_order", { ascending: true }).order("created_at", { ascending: true })
    const { data: comments } = await supabaseAdmin.from("project_task_comments")
      .select("id, task_id, body, attachment_name, created_at")
      .eq("tenant_id", link.tenant_id).eq("project_id", link.project_id)
      .eq("client_visible", true).is("deleted_at", null).order("created_at", { ascending: true })
    const list = tasks ?? []
    res.status(200).json({
      project: project ?? null,
      tasks: list,
      comments: comments ?? [],
      counts: { total: list.length, done: list.filter((t) => (t as { status: string }).status === "done").length },
    })
  } catch (err) { next(err) }
})

/** 客戶確認里程碑 → 自動化草稿：下一期未請款標記「要確認請款」（不直接請款）。 */
projectTasksRouter.post("/public/project-progress/:token/confirm/:taskId", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: "invalid_body", message: "請填確認人姓名" }); return }
  try {
    const link = await resolveClientLink(req.params.token as string)
    if (!link) { res.status(404).json({ error: "link_invalid" }); return }
    const { data: task } = await supabaseAdmin.from("project_tasks")
      .select("id, title, is_milestone, client_confirmed_at")
      .eq("tenant_id", link.tenant_id).eq("project_id", link.project_id).eq("id", req.params.taskId)
      .eq("client_visible", true).is("deleted_at", null).maybeSingle()
    if (!task) { res.status(404).json({ error: "task_not_found" }); return }
    if ((task as { client_confirmed_at: string | null }).client_confirmed_at) {
      res.status(200).json({ confirmed: true, already: true })
      return
    }
    const now = new Date().toISOString()
    await supabaseAdmin.from("project_tasks")
      .update({ client_confirmed_at: now, client_confirmed_name: parsed.data.name, status: "done", completed_at: now, updated_at: now })
      .eq("tenant_id", link.tenant_id).eq("id", req.params.taskId)
    // 自動化：里程碑確認 → 請款要確認（只標記下一期未請款，不直接請款）
    let billingDraft: { id: string; installmentNo: number } | null = null
    const { data: nextBilling } = await supabaseAdmin.from("project_billings")
      .select("id, installment_no, note")
      .eq("tenant_id", link.tenant_id).eq("project_id", link.project_id)
      .is("billed_on", null).is("deleted_at", null)
      .order("installment_no", { ascending: true }).limit(1).maybeSingle()
    if (nextBilling) {
      const b = nextBilling as { id: string; installment_no: number; note: string | null }
      const mark = `里程碑「${(task as { title: string }).title}」客戶已確認（${parsed.data.name}），要確認請款`
      if (!(b.note ?? "").includes(mark)) {
        await supabaseAdmin.from("project_billings")
          .update({ note: [b.note, mark].filter(Boolean).join("\n"), planned_on: now.slice(0, 10) })
          .eq("tenant_id", link.tenant_id).eq("id", b.id)
      }
      billingDraft = { id: b.id, installmentNo: b.installment_no }
    }
    await writeAuditLog({
      tenantId: link.tenant_id, tableName: "project_tasks", recordId: req.params.taskId as string, action: "UPDATE",
      newRow: { clientConfirmedName: parsed.data.name, billingDraft }, actorEmpId: null,
      context: `客戶確認里程碑「${(task as { title: string }).title}」${billingDraft ? `，第 ${billingDraft.installmentNo} 期請款要確認` : ""}`,
    })
    res.status(200).json({ confirmed: true, billingDraft })
  } catch (err) { next(err) }
})

// ── 結案檢查（結案→結算分潤要確認）與提醒掃描 ────────────────────────
projectTasksRouter.post("/projects/:id/close-check", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    if (!(await canEditProjects(req, tenantId))) { res.status(403).json({ error: "forbidden" }); return }
    const count = async (table: string, build: (q: any) => any) => {
      const { count: n, error } = await build(supabaseAdmin.from(table).select("id", { count: "exact", head: true }).eq("tenant_id", tenantId).eq("project_id", req.params.id))
      return error ? 0 : (n ?? 0)
    }
    const [openTasks, unbilled, unreceived] = await Promise.all([
      count("project_tasks", (q) => q.is("deleted_at", null).neq("status", "done").neq("status", "cancelled")),
      count("project_billings", (q) => q.is("deleted_at", null).is("billed_on", null)),
      count("project_billings", (q) => q.is("deleted_at", null).not("billed_on", "is", null).is("received_on", null)),
    ])
    const ready = openTasks === 0 && unbilled === 0 && unreceived === 0
    res.status(200).json({
      ready, openTasks, unbilled, unreceived,
      message: ready
        ? "任務、請款、收款都完成，可以結案並結算分潤（要確認後在分潤頁結算，不自動發放）"
        : `還不能結案：未完成任務 ${openTasks} 筆、未請款 ${unbilled} 期、已請款未收款 ${unreceived} 期`,
    })
  } catch (err) { next(err) }
})

/** 提醒掃描（HR 手動或排程呼叫）：逾期／3 天內到期／等客戶逾 3 天 → 站內通知負責人（同日去重）。 */
projectTasksRouter.post("/project-tasks/reminders/run", requireAuth, requireTenant, requireHrAdmin, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    const soon = new Date(Date.now() + 8 * 3600_000 + 3 * 86400_000).toISOString().slice(0, 10)
    const { data: tasks, error } = await supabaseAdmin.from("project_tasks")
      .select("id, project_id, title, assignee_emp_id, due_on, status, waiting_since")
      .eq("tenant_id", tenantId).is("deleted_at", null)
      .neq("status", "done").neq("status", "cancelled")
      .not("assignee_emp_id", "is", null)
    if (error) {
      if (isMissingTableError(error)) { res.status(200).json({ queued: 0, migrationRequired: "0211" }); return }
      throw new Error(error.message)
    }
    type T = { id: string; project_id: string; title: string; assignee_emp_id: string; due_on: string | null; status: string; waiting_since: string | null }
    const hits = ((tasks ?? []) as T[]).flatMap((t) => {
      if (t.status === "waiting_client" && t.waiting_since && Date.now() - new Date(t.waiting_since).getTime() > 3 * 86400_000)
        return [{ t, kind: "waiting_client_overdue", label: "等客戶逾 3 天" }]
      if (t.due_on && t.due_on < today) return [{ t, kind: "overdue", label: `已逾期（到期 ${t.due_on}）` }]
      if (t.due_on && t.due_on <= soon) return [{ t, kind: "due_soon", label: `即將到期（${t.due_on}）` }]
      return []
    })
    // 同日去重：今天已通知過同一任務就不再發
    const { data: sent } = await supabaseAdmin.from("notifications").select("payload")
      .eq("tenant_id", tenantId).eq("type", "project_task_reminder")
      .gte("created_at", `${today}T00:00:00+08:00`)
    const sentKeys = new Set(((sent ?? []) as Array<{ payload: { taskId?: string; kind?: string } | null }>)
      .map((n) => `${n.payload?.taskId}:${n.payload?.kind}`))
    const rows = hits.filter((h) => !sentKeys.has(`${h.t.id}:${h.kind}`)).map((h) => ({
      tenant_id: tenantId, employee_id: h.t.assignee_emp_id, type: "project_task_reminder",
      title: `專案任務提醒：${h.label}`, body: `「${h.t.title}」${h.label}，請處理或更新狀態。`,
      channel: "inapp", status: "pending",
      payload: { taskId: h.t.id, projectId: h.t.project_id, kind: h.kind, date: today },
    }))
    if (rows.length > 0) {
      const { error: insErr } = await supabaseAdmin.from("notifications").insert(rows)
      if (insErr) throw new Error(insErr.message)
    }
    res.status(200).json({ scanned: (tasks ?? []).length, hits: hits.length, queued: rows.length })
  } catch (err) { next(err) }
})
