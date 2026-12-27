import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { resolveSelf, isHrRole } from "../middleware/scope.js"
import { loadGroupFinancialsAccess, loadSharePctAccess } from "../services/financial-visibility.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingTableError } from "../lib/schema-compat.js"
import { resolveProjectAccess, canSeeContractDocs } from "../services/project-scope.js"
import { loadProjectNotebook } from "../services/project-notebook.js"
import { writeAuditLog } from "../services/audit.js"

/**
 * 專案筆記本（2026-12-27 業主：專案明細表＝專案筆記本）。
 *   GET    /projects/:id/notebook          摘要數字＋時間軸（合約／請款收款／
 *                                          撥款／分潤變更／記事／狀態）＋記事清單
 *   POST   /projects/:id/notes             新增記事 { body }
 *   DELETE /projects/:id/notes/:noteId     刪除記事（軟刪除；作者本人或 HR）
 *
 * 權限：筆記本含金流數字，要有本案 finance 權限（resolveProjectAccess；
 * 會計可看金流但分潤事件被遮蔽）。記事新增同 finance；刪除限作者或 HR。
 * sql/0207 未套用：notebook 照常回（notesAvailable=false），新增記事回
 * 409 project_notes_not_ready 提示待套用，不崩。
 */
export const projectNotebookRouter = Router()

async function loadAccess(req: Request, res: Response) {
  const tenantId = res.locals.tenantId as string
  const projectId = String(req.params.id)
  const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
  if (!self) return { error: { status: 403, body: { error: "forbidden" } } } as const
  const { data: proj, error } = await supabaseAdmin
    .from("projects")
    .select("id, dept_id, lead_emp_id, archived_at, replaced_by_project_id")
    .eq("tenant_id", tenantId)
    .eq("id", projectId)
    .is("deleted_at", null)
    .maybeSingle()
  if (error) throw new Error(`project-notebook scope: ${error.message}`)
  if (!proj) return { error: { status: 404, body: { error: "not_found" } } } as const
  const access = await resolveProjectAccess(tenantId, self, proj as never)
  if (!access.finance) return { error: { status: 403, body: { error: "forbidden" } } } as const
  const [sharePct, profit] = await Promise.all([
    loadSharePctAccess(tenantId, self),
    loadGroupFinancialsAccess(tenantId, self).then((a) => a.canSee),
  ])
  const contractDocs = await canSeeContractDocs(tenantId, self, {
    id: projectId,
    lead_emp_id: (proj as { lead_emp_id: string | null }).lead_emp_id,
  })
  return { tenantId, projectId, self, access: { finance: access.finance, bonus: access.bonus, contractDocs, sharePct, profit } } as const
}

projectNotebookRouter.get(
  "/projects/:id/notebook",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await loadAccess(req, res)
      if ("error" in ctx && ctx.error) {
        res.status(ctx.error.status).json(ctx.error.body)
        return
      }
      const notebook = await loadProjectNotebook(ctx.tenantId, ctx.projectId, ctx.access)
      if (!notebook) {
        res.status(404).json({ error: "not_found" })
        return
      }
      res.status(200).json(notebook)
    } catch (err) {
      next(err)
    }
  },
)

const noteSchema = z.object({ body: z.string().trim().min(1).max(4000) })

projectNotebookRouter.post(
  "/projects/:id/notes",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = noteSchema.safeParse(req.body ?? {})
      if (!parsed.success) {
        res.status(400).json({ error: "invalid_body" })
        return
      }
      const ctx = await loadAccess(req, res)
      if ("error" in ctx && ctx.error) {
        res.status(ctx.error.status).json(ctx.error.body)
        return
      }
      const { data, error } = await supabaseAdmin
        .from("project_notes")
        .insert({
          tenant_id: ctx.tenantId,
          project_id: ctx.projectId,
          body: parsed.data.body,
          created_by_emp_id: ctx.self.id,
        })
        .select("id, body, created_by_emp_id, created_at")
        .single()
      if (error) {
        if (isMissingTableError(error)) {
          res.status(409).json({ error: "project_notes_not_ready", hint: "記事功能待套用 sql/0207" })
          return
        }
        throw new Error(`project-notes insert: ${error.message}`)
      }
      await writeAuditLog({
        tenantId: ctx.tenantId, tableName: "project_notes", recordId: String(data.id),
        action: "INSERT", newRow: { project_id: ctx.projectId }, actorEmpId: ctx.self.id,
        context: "projects/:id/notes",
      })
      res.status(201).json({ note: data })
    } catch (err) {
      next(err)
    }
  },
)

projectNotebookRouter.delete(
  "/projects/:id/notes/:noteId",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await loadAccess(req, res)
      if ("error" in ctx && ctx.error) {
        res.status(ctx.error.status).json(ctx.error.body)
        return
      }
      const { data: note, error: readErr } = await supabaseAdmin
        .from("project_notes")
        .select("id, created_by_emp_id")
        .eq("tenant_id", ctx.tenantId)
        .eq("project_id", ctx.projectId)
        .eq("id", String(req.params.noteId))
        .is("deleted_at", null)
        .maybeSingle()
      if (readErr) {
        if (isMissingTableError(readErr)) {
          res.status(409).json({ error: "project_notes_not_ready", hint: "記事功能待套用 sql/0207" })
          return
        }
        throw new Error(`project-notes read: ${readErr.message}`)
      }
      if (!note) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (note.created_by_emp_id !== ctx.self.id && !isHrRole(ctx.self.role)) {
        res.status(403).json({ error: "forbidden", reason: "only_author_or_hr" })
        return
      }
      const { error } = await supabaseAdmin
        .from("project_notes")
        .update({ deleted_at: new Date().toISOString(), deleted_by_emp_id: ctx.self.id })
        .eq("tenant_id", ctx.tenantId)
        .eq("id", String(req.params.noteId))
      if (error) throw new Error(`project-notes delete: ${error.message}`)
      await writeAuditLog({
        tenantId: ctx.tenantId, tableName: "project_notes", recordId: String(req.params.noteId),
        action: "UPDATE", newRow: { deleted: true }, actorEmpId: ctx.self.id,
        context: "projects/:id/notes/:noteId",
      })
      res.status(200).json({ ok: true })
    } catch (err) {
      next(err)
    }
  },
)
