import { Router, type NextFunction, type Request, type Response } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireHrAdmin } from "../middleware/role.js"
import { resolveSelf } from "../middleware/scope.js"
import { requireTenant } from "../middleware/tenant.js"
import { tablesExist } from "../lib/schema-compat.js"
import { selectAllPages } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { acknowledgePunchNotice, loadPunchNotice, punchNoticeFor } from "../services/punch-notice.js"

/**
 * 打卡宣導彈窗（services/punch-notice.ts）。
 *   GET  /punch/notice        本人現在要不要看到 → { show, title, body, version }
 *   POST /punch/notice/ack    { version, dismiss? } 留存已告知；內容剛改版 → 409 notice_changed
 *   GET  /punch/notice/acks   HR：誰、何時、哪一版已告知（新到舊）＋目前版本 currentVersion
 */
export const punchNoticeRouter = Router()

async function selfOr403(req: Request, res: Response): Promise<string | null> {
  const self = req.auth?.userId ? await resolveSelf(res.locals.tenantId as string, req.auth.userId) : null
  if (!self) res.status(403).json({ error: "not_an_employee" })
  return self?.id ?? null
}

punchNoticeRouter.get("/punch/notice", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const empId = await selfOr403(req, res)
    if (!empId) return
    res.status(200).json(await punchNoticeFor(res.locals.tenantId as string, empId))
  } catch (err) {
    next(err)
  }
})

const ackSchema = z.object({ version: z.string().trim().min(1).max(64), dismiss: z.boolean().optional() })

punchNoticeRouter.post("/punch/notice/ack", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const parsed = ackSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    return
  }
  try {
    const empId = await selfOr403(req, res)
    if (!empId) return
    const result = await acknowledgePunchNotice(res.locals.tenantId as string, empId, {
      version: parsed.data.version,
      dismiss: parsed.data.dismiss === true,
    })
    if (result === "changed") {
      res.status(409).json({ error: "notice_changed" })
      return
    }
    res.status(200).json({ ok: result === "ok" })
  } catch (err) {
    next(err)
  }
})

punchNoticeRouter.get(
  "/punch/notice/acks",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (_req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      // currentVersion：畫面據此分辨按的是現在這份宣導，還是改版前的舊內容。
      const { version: currentVersion } = await loadPunchNotice(tenantId)
      if (!(await tablesExist("punch_notice_acks"))) {
        res.status(200).json({ currentVersion, acks: [] })
        return
      }
      const [acks, emps] = await Promise.all([
        selectAllPages<{ employee_id: string; version: string; title: string; body: string; acknowledged_at: string; dismissed_at: string | null }>(
          (from, to) =>
            supabaseAdmin
              .from("punch_notice_acks")
              .select("employee_id, version, title, body, acknowledged_at, dismissed_at")
              .eq("tenant_id", tenantId)
              .order("acknowledged_at", { ascending: false })
              .order("id", { ascending: true })
              .range(from, to),
          "punch-notice acks",
        ),
        supabaseAdmin.from("employees").select("id, name").eq("tenant_id", tenantId),
      ])
      const names = new Map(((emps.data ?? []) as Array<{ id: string; name: string | null }>).map((e) => [e.id, e.name]))
      res.status(200).json({
        currentVersion,
        acks: acks.map((a) => ({
          employeeId: a.employee_id,
          employeeName: names.get(a.employee_id) ?? null,
          version: a.version,
          title: a.title,
          body: a.body,
          acknowledgedAt: a.acknowledged_at,
          dismissedAt: a.dismissed_at,
        })),
      })
    } catch (err) {
      next(err)
    }
  },
)
