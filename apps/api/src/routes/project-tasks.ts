import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import crypto from "node:crypto"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { callerCapability } from "../middleware/capability.js"
import { matrixDeniedMessage } from "../middleware/matrix-guard.js"
import { resolveSelf, type SelfEmployee } from "../middleware/scope.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { writeAuditLog } from "../services/audit.js"
import { logger } from "../lib/logger.js"
import { isMissingTableError } from "../lib/schema-compat.js"
import { fetchAllPages } from "../lib/select-all-pages.js"
import { bossNotificationRecipients, loadConfiguredBossEmpId } from "../lib/boss.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { todayKey } from "../lib/tz.js"
import { enqueue } from "../services/notify.js"
import { loadProjectScope, membershipRoleOf } from "../services/project-scope.js"
import { buildReceivables, loadP3Settings } from "../services/project-application-store.js"
import { runProjectTaskReminders } from "../services/project-task-reminders.js"

export const projectTasksRouter = Router()

/**
 * 專案管理（2026-12-27）：任務／子任務＋負責人＋到期日、留言＋附件交付、範本、
 * 客戶唯讀進度頁＋里程碑確認、提醒（逾期／等客戶逾時）、結案檢查。
 * 客戶確認里程碑只發站內通知給會計與老闆「可以安排請款」，**不動請款資料**（免登入的端點不能改到錢）。
 * 能看能改的範圍（2026-12-28）：HR／會計／老闆／專案負責人／部門主管、專案成員、被指派任務的人；其他人一律 404。
 * 新增與編輯另需「專案檢視」的可編輯權限；被指派人沒有編輯權時只能改自己任務的狀態。
 * 資料表 sql/0211；未套用時回空清單＋migrationRequired，不崩。
 */

const TASK_COLS = "id, project_id, parent_id, title, description, assignee_emp_id, due_on, status, is_milestone, client_visible, client_confirmed_at, client_confirmed_name, waiting_since, completed_at, sort_order, created_by_emp_id, created_at, updated_at"

const COMMENT_COLS = "id, task_id, author_emp_id, body, attachment_name, attachment_path, client_visible, created_at"

type TaskScope = { self: SelfEmployee; archived: boolean; canEdit: boolean }

/**
 * 這位呼叫者在這個專案的任務範圍；不在範圍（或專案不存在、已刪除、別的租戶）→ 直接回 404 並回傳 null。
 * `edit`＝這支端點需要編輯權：在範圍內但沒有編輯權 → 403。
 */
async function taskScope(req: Request, res: Response, edit: boolean): Promise<TaskScope | null> {
  const tenantId = res.locals.tenantId as string
  const projectId = String(req.params.id)
  const userId = req.auth?.userId
  if (!userId || !z.string().uuid().safeParse(projectId).success) {
    res.status(404).json({ error: "not_found", message: "找不到這個專案" })
    return null
  }
  const scope = await loadProjectScope(tenantId, userId, projectId)
  if (!scope.ok) {
    res.status(scope.status).json({ error: scope.error })
    return null
  }
  const active = scope.self.active !== false
  const inScope =
    scope.finance ||
    (active && ((await membershipRoleOf(tenantId, projectId, scope.self.id)) !== null || (await hasAssignedTask(tenantId, projectId, scope.self.id))))
  if (!inScope) {
    res.status(404).json({ error: "not_found", message: "找不到這個專案，或你不是專案成員" })
    return null
  }
  const canEdit = active && (await callerCapability(tenantId, userId, "projects.view", "edit"))
  if (edit && !canEdit) {
    res.status(403).json({ error: "forbidden", message: matrixDeniedMessage("projects.view", "edit") })
    return null
  }
  return { self: scope.self, archived: scope.project.archived_at !== null, canEdit }
}

async function hasAssignedTask(tenantId: string, projectId: string, empId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.from("project_tasks").select("id")
    .eq("tenant_id", tenantId).eq("project_id", projectId).eq("assignee_emp_id", empId).is("deleted_at", null).limit(1)
  if (error) {
    if (isMissingTableError(error)) return false
    throw new Error(`project tasks (assigned): ${error.message}`)
  }
  return (data ?? []).length > 0
}

/** 上層任務要在同一專案、不能指到自己或自己的下層；負責人要是本公司在職同仁。回白話錯誤，沒問題回 null。 */
async function validateLinks(
  tenantId: string,
  projectId: string,
  b: { parentId?: string | null; assigneeEmpId?: string | null },
  taskId?: string,
): Promise<{ error: string; message: string } | null> {
  if (b.assigneeEmpId) {
    const { data, error } = await supabaseAdmin.from("employees").select("id")
      .eq("tenant_id", tenantId).eq("id", b.assigneeEmpId).eq("status", "active").maybeSingle()
    if (error) throw new Error(`project tasks (assignee): ${error.message}`)
    if (!data) return { error: "invalid_assignee", message: "負責人不是公司在職同仁，請重新選擇" }
  }
  // 往上走到最上層：途中找不到＝不是這個專案的任務；走回自己＝繞成一圈。
  const seen = new Set<string>()
  for (let parentId = b.parentId ?? null; parentId; ) {
    if (parentId === taskId || seen.has(parentId)) return { error: "invalid_parent", message: "上層任務不能是自己或自己底下的任務" }
    seen.add(parentId)
    const { data, error } = await supabaseAdmin.from("project_tasks").select("id, parent_id")
      .eq("tenant_id", tenantId).eq("project_id", projectId).eq("id", parentId).is("deleted_at", null).maybeSingle()
    if (error) throw new Error(`project tasks (parent): ${error.message}`)
    if (!data) {
      // 上層的上層已刪除：不影響這次設定；直接指定的上層不存在才擋。
      if (seen.size > 1) break
      return { error: "invalid_parent", message: "上層任務不在這個專案裡，請重新選擇" }
    }
    parentId = (data as { parent_id: string | null }).parent_id
  }
  return null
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
    if (!(await taskScope(req, res, false))) return
    const { data, error } = await fetchAllPages<Record<string, unknown>>((from, to) => supabaseAdmin.from("project_tasks").select(TASK_COLS)
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).is("deleted_at", null)
      .order("sort_order", { ascending: true }).order("created_at", { ascending: true }).order("id", { ascending: true }).range(from, to), "project tasks")
    if (error) {
      if (isMissingTableError(error)) { res.status(200).json({ tasks: [], comments: [], migrationRequired: "0211" }); return }
      throw new Error(error.message)
    }
    const { data: comments, error: commentsError } = await fetchAllPages<Record<string, unknown>>((from, to) => supabaseAdmin.from("project_task_comments")
      .select(COMMENT_COLS)
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).is("deleted_at", null)
      .order("created_at", { ascending: true }).order("id", { ascending: true }).range(from, to), "project task comments")
    if (commentsError) throw new Error(`project task comments: ${commentsError.message}`)
    res.status(200).json({ tasks: data, comments, counts: { tasks: data.length, comments: comments.length } })
  } catch (err) { next(err) }
})

projectTasksRouter.post("/projects/:id/tasks", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  const parsed = taskBody.safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() }); return }
  try {
    const scope = await taskScope(req, res, true)
    if (!scope) return
    const { self } = scope
    const invalid = await validateLinks(tenantId, String(req.params.id), parsed.data)
    if (invalid) { res.status(400).json(invalid); return }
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
    const scope = await taskScope(req, res, false)
    if (!scope) return
    const taskId = String(req.params.taskId)
    if (!z.string().uuid().safeParse(taskId).success) { res.status(404).json({ error: "not_found", message: "找不到這個任務" }); return }
    const { data: existing, error: loadError } = await supabaseAdmin.from("project_tasks").select("id, assignee_emp_id")
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).eq("id", taskId).is("deleted_at", null).maybeSingle()
    if (loadError) throw new Error(loadError.message)
    if (!existing) { res.status(404).json({ error: "not_found", message: "找不到這個任務，可能已被刪除" }); return }
    if (!scope.canEdit) {
      const isAssignee = (existing as { assignee_emp_id: string | null }).assignee_emp_id === scope.self.id
      if (!isAssignee) { res.status(403).json({ error: "forbidden", message: matrixDeniedMessage("projects.view", "edit") }); return }
      if (Object.keys(parsed.data).some((k) => k !== "status")) {
        res.status(403).json({ error: "status_only", message: "你是這個任務的負責人，可以更新進度狀態；其他欄位請找專案負責人修改" })
        return
      }
    }
    const invalid = await validateLinks(tenantId, String(req.params.id), parsed.data, taskId)
    if (invalid) { res.status(400).json(invalid); return }
    const { data, error } = await supabaseAdmin.from("project_tasks")
      .update({ ...taskRow(parsed.data as z.infer<typeof taskBody>), updated_at: new Date().toISOString() })
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).eq("id", taskId).is("deleted_at", null)
      .select(TASK_COLS).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) { res.status(404).json({ error: "not_found", message: "找不到這個任務，可能已被刪除" }); return }
    res.status(200).json({ task: data })
  } catch (err) { next(err) }
})

projectTasksRouter.delete("/projects/:id/tasks/:taskId", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    if (!(await taskScope(req, res, true))) return
    const { data, error } = await supabaseAdmin.from("project_tasks")
      .update({ deleted_at: new Date().toISOString() })
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).eq("id", req.params.taskId).is("deleted_at", null).select("id")
    if (error) throw new Error(error.message)
    if (!data || data.length === 0) { res.status(404).json({ error: "not_found", message: "找不到這個任務，可能已被刪除" }); return }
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
    const scope = await taskScope(req, res, true)
    if (!scope) return
    const { self } = scope
    if (parsed.data.taskId) {
      const { data: task, error: taskError } = await supabaseAdmin.from("project_tasks").select("id")
        .eq("tenant_id", tenantId).eq("project_id", req.params.id).eq("id", parsed.data.taskId).is("deleted_at", null).maybeSingle()
      if (taskError) throw new Error(taskError.message)
      if (!task) { res.status(404).json({ error: "task_not_found", message: "找不到要留言的任務，可能已被刪除" }); return }
    }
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
    const scope = await taskScope(req, res, true)
    if (!scope) return
    const { self } = scope
    const { data: tpl, error: tplError } = await supabaseAdmin.from("project_templates").select("id, name, items")
      .eq("tenant_id", tenantId).eq("id", parsed.data.templateId).is("deleted_at", null).maybeSingle()
    if (tplError) throw new Error(tplError.message)
    if (!tpl) { res.status(404).json({ error: "template_not_found", message: "找不到這個範本" }); return }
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
    const scope = await taskScope(req, res, true)
    if (!scope) return
    const { self } = scope
    if (scope.archived) { res.status(409).json({ error: "project_archived", message: "專案已封存，客戶連結打不開；請先取消封存再產生連結" }); return }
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
    if (!(await taskScope(req, res, true))) return
    const { data, error } = await supabaseAdmin.from("project_client_links")
      .update({ revoked_at: new Date().toISOString() })
      .eq("tenant_id", tenantId).eq("project_id", req.params.id).eq("id", req.params.linkId).select("id")
    if (error) throw new Error(error.message)
    if (!data || data.length === 0) { res.status(404).json({ error: "not_found", message: "找不到這個客戶連結" }); return }
    res.status(200).json({ id: req.params.linkId, revoked: true })
  } catch (err) { next(err) }
})

/** 有效的客戶連結（未撤銷、未過期、專案未刪除也未封存）；否則 null → 一律 404，不透露原因。 */
async function resolveClientLink(token: string): Promise<{ tenantId: string; projectId: string; projectName: string } | null> {
  const { data, error } = await supabaseAdmin.from("project_client_links")
    .select("id, tenant_id, project_id, expires_at, revoked_at").eq("token_hash", sha256(token)).maybeSingle()
  if (error) throw new Error(`client link: ${error.message}`)
  if (!data) return null
  const link = data as { tenant_id: string; project_id: string; expires_at: string | null; revoked_at: string | null }
  if (link.revoked_at) return null
  if (link.expires_at && new Date(link.expires_at) < new Date()) return null
  const { data: project, error: projectError } = await supabaseAdmin.from("projects").select("id, name, archived_at")
    .eq("tenant_id", link.tenant_id).eq("id", link.project_id).is("deleted_at", null).maybeSingle()
  if (projectError) throw new Error(`client link (project): ${projectError.message}`)
  if (!project || (project as { archived_at: string | null }).archived_at) return null
  return { tenantId: link.tenant_id, projectId: link.project_id, projectName: (project as { name: string }).name }
}

const LINK_INVALID = { error: "link_invalid", message: "連結已失效或過期，請聯絡專案負責人" }

/** 客戶頁打的是 `/api/public/…`；兩種路徑都收（2026-12-28：原本只註冊沒有 /api 的，客戶頁打不開）。 */
const publicPaths = (path: string) => [`/public/project-progress/:token${path}`, `/api/public/project-progress/:token${path}`]

type PublicTask = { id: string; parent_id: string | null; status: string }

/** 公開唯讀進度（不需登入，token 即憑證）：只給客戶可見的任務與留言，不含金額／分潤／內部留言／同仁資料。 */
projectTasksRouter.get(publicPaths(""), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const link = await resolveClientLink(String(req.params.token))
    if (!link) { res.status(404).json(LINK_INVALID); return }
    const [tasks, comments] = await Promise.all([
      fetchAllPages<PublicTask>((from, to) => supabaseAdmin.from("project_tasks")
        .select("id, parent_id, title, due_on, status, is_milestone, client_confirmed_at, client_confirmed_name, completed_at")
        .eq("tenant_id", link.tenantId).eq("project_id", link.projectId)
        .eq("client_visible", true).is("deleted_at", null)
        .order("sort_order", { ascending: true }).order("created_at", { ascending: true }).order("id", { ascending: true }).range(from, to), "public progress tasks"),
      fetchAllPages<{ id: string; task_id: string | null }>((from, to) => supabaseAdmin.from("project_task_comments")
        .select("id, task_id, body, attachment_name, created_at")
        .eq("tenant_id", link.tenantId).eq("project_id", link.projectId)
        .eq("client_visible", true).is("deleted_at", null)
        .order("created_at", { ascending: true }).order("id", { ascending: true }).range(from, to), "public progress comments"),
    ])
    if (tasks.error) throw new Error(tasks.error.message)
    if (comments.error) throw new Error(comments.error.message)
    const visible = new Set(tasks.data.map((t) => t.id))
    // 上層任務客戶看不到 → 當作最上層，不給內部任務的 id；掛在內部任務底下的留言也不給。
    const list = tasks.data.map((t) => (t.parent_id && !visible.has(t.parent_id) ? { ...t, parent_id: null } : t))
    res.status(200).json({
      project: { name: link.projectName },
      tasks: list,
      comments: comments.data.filter((c) => !c.task_id || visible.has(c.task_id)),
      counts: { total: list.length, done: list.filter((t) => t.status === "done").length },
    })
  } catch (err) { next(err) }
})

/** 在職會計＋老闆／平台管理員：客戶確認里程碑後通知他們安排請款。 */
async function billingNoticeRecipients(tenantId: string): Promise<string[]> {
  const [accountants, bossId] = await Promise.all([
    supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).eq("role", "accountant").eq("status", "active"),
    loadConfiguredBossEmpId(tenantId),
  ])
  if (accountants.error) throw new Error(`milestone recipients: ${accountants.error.message}`)
  const ids = ((accountants.data ?? []) as Array<{ id: string }>).map((e) => e.id.toLowerCase())
  return Array.from(new Set([...ids, ...(await bossNotificationRecipients(tenantId, bossId))]))
}

/** 客戶確認里程碑 → 任務標完成，通知會計與老闆可以安排請款（不動請款資料）。重複按只算第一次。 */
projectTasksRouter.post(publicPaths("/confirm/:taskId"), async (req: Request, res: Response, next: NextFunction) => {
  const parsed = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: "invalid_body", message: "請填確認人姓名" }); return }
  try {
    const link = await resolveClientLink(String(req.params.token))
    if (!link) { res.status(404).json(LINK_INVALID); return }
    const taskId = String(req.params.taskId)
    const notFound = { error: "task_not_found", message: "找不到這個確認項目，可能已被調整，請重新整理頁面" }
    if (!z.string().uuid().safeParse(taskId).success) { res.status(404).json(notFound); return }
    const load = async () => {
      const { data, error } = await supabaseAdmin.from("project_tasks")
        .select("id, title, status, client_confirmed_at")
        .eq("tenant_id", link.tenantId).eq("project_id", link.projectId).eq("id", taskId)
        .eq("client_visible", true).eq("is_milestone", true).is("deleted_at", null).maybeSingle()
      if (error) throw new Error(`milestone confirm (load): ${error.message}`)
      return data as { id: string; title: string; status: string; client_confirmed_at: string | null } | null
    }
    const task = await load()
    if (!task) { res.status(404).json(notFound); return }
    if (task.client_confirmed_at) { res.status(200).json({ confirmed: true, already: true }); return }
    const closed = { error: "task_closed", message: "這個里程碑已經結束，不需要再確認；有疑問請聯絡專案負責人" }
    if (task.status === "done" || task.status === "cancelled") { res.status(409).json(closed); return }
    const now = new Date().toISOString()
    // 條件式更新：同時按兩次只有一次會寫進去、也只發一次通知。
    const { data: updated, error: updateError } = await supabaseAdmin.from("project_tasks")
      .update({ client_confirmed_at: now, client_confirmed_name: parsed.data.name, status: "done", completed_at: now, waiting_since: null, updated_at: now })
      .eq("tenant_id", link.tenantId).eq("project_id", link.projectId).eq("id", taskId)
      .eq("client_visible", true).eq("is_milestone", true).is("deleted_at", null)
      .is("client_confirmed_at", null).neq("status", "done").neq("status", "cancelled").select("id")
    if (updateError) throw new Error(`milestone confirm: ${updateError.message}`)
    if (!updated || updated.length === 0) {
      const current = await load()
      if (!current) { res.status(404).json(notFound); return }
      if (current.client_confirmed_at) { res.status(200).json({ confirmed: true, already: true }); return }
      res.status(409).json(closed)
      return
    }
    await writeAuditLog({
      tenantId: link.tenantId, tableName: "project_tasks", recordId: taskId, action: "UPDATE",
      newRow: { clientConfirmedName: parsed.data.name, status: "done" }, actorEmpId: null,
      context: `客戶確認里程碑「${task.title}」`,
    })
    // 確認已經成立；通知盡力而為，名單查不到只記 log，不讓客戶看到失敗。
    try {
      await enqueue({
        tenantId: link.tenantId,
        employeeIds: await billingNoticeRecipients(link.tenantId),
        type: "project_milestone_confirmed",
        title: `客戶已確認里程碑：${link.projectName}`,
        body: `「${task.title}」已由客戶（${parsed.data.name}）確認完成，可以安排請款。系統沒有更動請款日期，請到專案的請款頁處理。`,
        payload: { channels: [], projectId: link.projectId, taskId },
      })
    } catch (err) {
      logger.warn({ err, projectId: link.projectId, taskId }, "milestone confirmed but billing notice failed")
    }
    res.status(200).json({ confirmed: true })
  } catch (err) { next(err) }
})

// ── 結案檢查（結案→結算分潤要確認）與提醒掃描 ────────────────────────
projectTasksRouter.post("/projects/:id/close-check", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    if (!(await taskScope(req, res, true))) return
    const projectId = String(req.params.id)
    const [{ count: openCount, error: tasksError }, settings, tz] = await Promise.all([
      supabaseAdmin.from("project_tasks").select("id", { count: "exact" })
        .eq("tenant_id", tenantId).eq("project_id", projectId).is("deleted_at", null)
        .neq("status", "done").neq("status", "cancelled").limit(1),
      loadP3Settings(tenantId),
      getTenantTimezone(tenantId),
    ])
    // 查不到就報錯：當成 0 會讓沒做完的案子顯示「可以結案」。任務表還沒建立＝真的沒有任務。
    if (tasksError && !isMissingTableError(tasksError)) throw new Error(`close-check (tasks): ${tasksError.message}`)
    const openTasks = tasksError ? 0 : (openCount ?? 0)
    // 公會代墊（guild_advance）不是案子的收入，不影響結案；部分入帳（還有餘額）仍算未收。
    const billings = (await buildReceivables(tenantId, { projectIds: new Set([projectId]), status: "all", today: todayKey(tz), settings }))
      .filter((b) => b.kind !== "guild_advance")
    const unbilled = billings.filter((b) => !b.billedOn && !b.receivedOn).length
    const unreceived = billings.filter((b) => (b.billedOn || b.receivedOn) && (!b.receivedOn || (b.unreceived ?? 0) > 0)).length
    const ready = openTasks === 0 && unbilled === 0 && unreceived === 0
    res.status(200).json({
      ready, openTasks, unbilled, unreceived,
      message: ready
        ? "任務、請款、收款都完成，可以結案並結算分潤（要確認後在分潤頁結算，不自動發放）"
        : `還不能結案：未完成任務 ${openTasks} 筆、未請款 ${unbilled} 期、已請款未收齊 ${unreceived} 期`,
    })
  } catch (err) { next(err) }
})

/** 提醒掃描（HR 手動；排程走 /internal/project-tasks/reminders，要先開開關）：逾期／3 天內到期／等客戶逾 3 天 → 站內通知負責人（同日去重）。 */
projectTasksRouter.post("/project-tasks/reminders/run", requireAuth, requireTenant, requireHrAdmin, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    res.status(200).json(await runProjectTaskReminders(tenantId))
  } catch (err) { next(err) }
})
