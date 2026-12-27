import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { loadSharePctAccess } from "../services/financial-visibility.js"
import { resolveSelf } from "../middleware/scope.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { todayKey } from "../lib/tz.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { writeAuditLog } from "../services/audit.js"
import {
  ProjectBackupNotReadyError,
  backupPeriodOf,
  findAutoBackup,
  getProjectBackup,
  listProjectBackups,
  runProjectBackup,
  signedProjectBackupUrl,
  viewProjectBackup,
} from "../services/project-backup.js"

/**
 * 專案明細每月備份（2026-12-27 業主：每個月備份、備份紀錄要有、隨時調出）。
 *   GET  /project-backups                          備份紀錄清單（HR）
 *   POST /project-backups/run                      手動立即備份（HR 管理員）
 *   GET  /project-backups/:id/view                 調出檢視：該份備份當下的專案清單
 *   GET  /project-backups/:id/files/:name/url      下載 Excel／JSON／manifest（短效連結）
 *   POST /internal/project-backups/monthly         每月排程（worker，internal token）
 * **刻意沒有 DELETE**：備份不可被一般使用者（含 HR）刪除；清理由維護人員
 * 依保留政策手動處理（DB 另有 no_hard_delete trigger，見 sql/0207）。
 * sql/0207 未套用：清單回 available:false、手動回 409 提示待套用、排程略過。
 */
export const projectBackupsRouter = Router()

function sendNotReady(res: Response, err: unknown): boolean {
  if (err instanceof ProjectBackupNotReadyError) {
    res.status(409).json({ error: "project_backup_not_ready", hint: "專案備份待套用 sql/0207" })
    return true
  }
  return false
}

projectBackupsRouter.get(
  "/project-backups",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = res.locals.tenantId as string
      res.status(200).json(await listProjectBackups(tenantId))
    } catch (err) {
      next(err)
    }
  },
)

projectBackupsRouter.post(
  "/project-backups/run",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = res.locals.tenantId as string
      const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
      const record = await runProjectBackup(tenantId, { trigger: "manual", actorEmpId: self?.id ?? null })
      await writeAuditLog({
        tenantId, tableName: "project_backup_records", recordId: record.id,
        action: "INSERT",
        newRow: { period: record.period, trigger: "manual", projectCount: record.projectCount, totalRows: record.totalRows },
        actorEmpId: self?.id ?? null, context: "project-backups/run",
      })
      res.status(201).json({ record })
    } catch (err) {
      if (!sendNotReady(res, err)) next(err)
    }
  },
)

projectBackupsRouter.get(
  "/project-backups/:id/view",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = res.locals.tenantId as string
      const record = await getProjectBackup(tenantId, String(req.params.id))
      if (!record) {
        res.status(404).json({ error: "not_found" })
        return
      }
      res.status(200).json(await viewProjectBackup(record))
    } catch (err) {
      if (!sendNotReady(res, err)) next(err)
    }
  },
)

projectBackupsRouter.get(
  "/project-backups/:id/files/:name/url",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = res.locals.tenantId as string
      const record = await getProjectBackup(tenantId, String(req.params.id))
      if (!record) {
        res.status(404).json({ error: "not_found" })
        return
      }
      // I-1：JSON 快照是資料表全列（含成員趴數、分潤調整），只給看得到趴數的人下載；Excel 與調出檢視照舊。
      const file = record.files.find((f) => f.name === String(req.params.name))
      const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
      if (file?.kind === "json" && !(self && (await loadSharePctAccess(tenantId, self)))) {
        res.status(403).json({ error: "share_pct_restricted", message: "這份檔案含獎金趴數，只有老闆與算獎金的人可以下載" })
        return
      }
      const url = await signedProjectBackupUrl(record, String(req.params.name))
      if (!url) {
        res.status(404).json({ error: "file_not_found" })
        return
      }
      res.status(200).json({ url, expiresIn: 900 })
    } catch (err) {
      if (!sendNotReady(res, err)) next(err)
    }
  },
)

/**
 * 每月自動備份：worker 每月 1 日 06:30（台北）觸發（apps/worker jobs.ts
 * monthly-project-backup；Railway 需手動 `railway up -s worker -c` 部署新版）。
 * 沒給 tenantId＝所有 active 租戶各一份；同月已有 complete 的 auto 紀錄就
 * 略過（冪等）。sql/0207 未套用時回 skipped 不讓排程失敗重試。
 */
const monthlySchema = z.object({
  tenantId: z.string().uuid().optional(),
  force: z.boolean().optional(),
})

projectBackupsRouter.post(
  "/internal/project-backups/monthly",
  async (req: Request, res: Response, next: NextFunction) => {
    const expected = process.env.INTERNAL_JOB_TOKEN
    if (!expected) {
      res.status(404).json({ error: "not_found" })
      return
    }
    const token = req.header("x-internal-job-token") ?? req.header("authorization")?.replace(/^Bearer\s+/i, "")
    if (token !== expected) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    if (process.env.ENABLE_INTERNAL_JOBS !== "true") {
      res.status(409).json({ error: "internal_jobs_paused" })
      return
    }
    const parsed = monthlySchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body" })
      return
    }
    try {
      let tenantIds: string[]
      if (parsed.data.tenantId) {
        tenantIds = [parsed.data.tenantId]
      } else {
        const { data, error } = await supabaseAdmin.from("tenants").select("id").eq("status", "active")
        if (error) throw new Error(`project-backups tenants: ${error.message}`)
        tenantIds = ((data ?? []) as Array<{ id: string }>).map((t) => t.id)
      }
      const results: Array<{ tenantId: string; status: string; recordId?: string }> = []
      for (const tenantId of tenantIds) {
        try {
          const tz = await getTenantTimezone(tenantId).catch(() => "Asia/Taipei")
          const period = backupPeriodOf(todayKey(tz))
          if (!parsed.data.force) {
            const existing = await findAutoBackup(tenantId, period)
            if (existing) {
              results.push({ tenantId, status: "skipped_existing", recordId: existing.id })
              continue
            }
          }
          const record = await runProjectBackup(tenantId, { trigger: "auto", actorEmpId: null })
          results.push({ tenantId, status: "complete", recordId: record.id })
        } catch (err) {
          if (err instanceof ProjectBackupNotReadyError) {
            logger.warn({ tenantId }, "project-backup monthly skipped: sql/0207 not applied yet")
            results.push({ tenantId, status: "skipped_not_ready" })
          } else {
            logger.error({ tenantId, err }, "project-backup monthly failed")
            results.push({ tenantId, status: "failed" })
          }
        }
      }
      res.status(200).json({ results })
    } catch (err) {
      next(err)
    }
  },
)
