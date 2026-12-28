import { createHash, timingSafeEqual } from "node:crypto"
import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireInternalToken } from "../lib/internal-token.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { realignLeaveYears } from "../services/leave-year.js"
import { AnnualLeaveError, grantAnnualLeave } from "../services/annual-leave.js"
import { CalendarImportNotMigratedError, runHolidayImportJob } from "../services/holiday-import.js"
import { runVehicleReminders } from "../services/vehicle-reminders.js"
import { VehicleSchemaMissingError } from "../services/vehicle-settings.js"
import { isScheduledNoticeEnabled, isWorklogModuleEnabled, isWorklogNotificationsEnabled, type ScheduledNoticeKey } from "@hr/rules"
import { worklogTablesExist } from "../lib/schema-compat.js"
import { runPunchRemindersForAll } from "../services/punch-reminders.js"
import { runWorklogOverdueScan, runWorklogWeeklyReminder, type WorklogJobResult } from "../services/worklog-jobs.js"
import { runDailyDigest } from "../services/daily-digest.js"
import { runProjectTaskReminders } from "../services/project-task-reminders.js"

/**
 * 排程端點（worker 呼叫；W1 年度給假、國定假日匯入）——2026-09-23 WP9。
 *
 *   POST /internal/leave/annual-grant        body {asOf?, dryRun?}   worker 每日 01:30 台北
 *   POST /internal/calendar/holiday-import   body {date?, force?}    worker 每日 07:30 台北（國定假日年度匯入草稿，2026-10-17）
 *   POST /internal/vehicles/reminders        body {date?, dryRun?}   worker 每日 08:00 台北（公務車到期提醒，2026-11-05）
 *   POST /internal/worklog/weekly-reminder   body {date?, dryRun?}   worker 每週二 12:00 台北（本週工作計畫未交提醒，2026-12-07）
 *   POST /internal/worklog/overdue-scan      body {date?, dryRun?}   worker 每日 07:30 台北（日誌連續缺寫 > 2 日建面談紀錄，2026-12-07）
 *   POST /internal/attendance/punch-reminders body {dryRun?}        worker 每 5 分鐘（未打卡提醒，到點才發，2026-12-24；deliver-pending 開頭也會跑，重疊只發一次）
 *   GET  /internal/cron/punch-reminders      同上，給 Vercel Cron（Authorization: Bearer CRON_SECRET；一樣要 ENABLE_INTERNAL_JOBS=true）
 *
 * 兩支都是「迴圈所有 `tenants.status='active'` 租戶、逐租戶 try/catch、一個租戶失敗
 * 不影響其他租戶」。日期一律**用租戶自己的時區**算今天（不是伺服器時區也不是寫死台北）：
 * `asOf` 省略時由 service（年度給假）取 `todayKey(tenantTz)`。
 *
 *   POST /internal/daily-digest              worker 每日 08:30 台北（每日待辦摘要；租戶開關 scheduledNotices.dailyDigest，預設關）
 *   POST /internal/project-tasks/reminders   worker 每日 08:40 台北（專案任務到期提醒；scheduledNotices.projectTaskReminders，預設關）
 *
 * 守門：`requireInternalToken`（lib/internal-token.ts，共用）：token 未設＝404、不符＝401；
 * `ENABLE_INTERNAL_JOBS` 非 'true' ＝409。
 */
export const internalCronRouter = Router()

const dateRe = /^\d{4}-\d{2}-\d{2}$/

/** 與 routes/internal-jobs.ts 同一條規則（見檔頭說明）。 */
function requireInternalJobsEnabled(res: Response): boolean {
  if (process.env.ENABLE_INTERNAL_JOBS === "true") return true
  res.status(409).json({ error: "internal_jobs_paused" })
  return false
}

async function activeTenantIds(context: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin.from("tenants").select("id").eq("status", "active")
  if (error) throw new Error(`${context} (tenants): ${error.message}`)
  return (data ?? []).map((row) => row.id as string)
}

// ── W1 年度給假 ───────────────────────────────────────────────────────

const annualGrantSchema = z.object({
  /** 基準日；省略＝各租戶自己時區的今天（由 service 決定）。 */
  asOf: z.string().regex(dateRe).optional(),
  /** 只算不寫，給人工補跑前先看清單用；排程不會帶。 */
  dryRun: z.boolean().optional(),
})

type AnnualGrantJobResult =
  | {
      tenantId: string
      ok: true
      asOf: string
      basis: string
      granted: number
      migrated: number
      skipped: number
    }
  | { tenantId: string; ok: false; error: string; code?: string }

/**
 * POST /internal/leave/annual-grant — 每日補發到職週年那天該給的特休。
 *
 * 同一支 service 也給 HR 的 `POST /leave-balances/annual-grant` 用；冪等（同期間已有列
 * 就 skip），所以每天跑、補跑、重跑都安全。`migrate` 刻意**不開放**給排程：曆年列搬遷是
 * 上線一次性、要 HR 先看 dryRun 清單核對的動作（§3.6 步驟 9）。
 *
 * 可預期的失敗（`AnnualLeaveError`：遷移沒套、找不到假別 code、asOf 不合法）只記在該租戶
 * 那列的 `code`，不讓整批 500——正式租戶以外的租戶沒設特休 code 是常態。
 */
internalCronRouter.post(
  "/internal/leave/annual-grant",
  async (req: Request, res: Response, next: NextFunction) => {
    if (!requireInternalToken(req, res)) return
    if (!requireInternalJobsEnabled(res)) return
    const parsed = annualGrantSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    try {
      const tenantIds = await activeTenantIds("POST /internal/leave/annual-grant")
      const results: AnnualGrantJobResult[] = []
      for (const tenantId of tenantIds) {
        try {
          const result = await grantAnnualLeave(tenantId, {
            ...(parsed.data.asOf ? { asOf: parsed.data.asOf } : {}),
            ...(parsed.data.dryRun === true ? { dryRun: true } : {}),
          })
          // 到職日補填或更正後，事假、病假的記帳桶換到新的年度；失敗不影響特休給假。
          if (parsed.data.dryRun !== true) {
            await realignLeaveYears(tenantId).catch((err: unknown) => logger.error({ err, tenantId }, "leave year realign failed"))
          }
          results.push({
            tenantId,
            ok: true,
            asOf: result.asOf,
            basis: result.basis,
            granted: result.granted.length,
            migrated: result.migrated.length,
            skipped: result.skipped.length,
          })
        } catch (err) {
          results.push({
            tenantId,
            ok: false,
            error: err instanceof Error ? err.message : "annual_grant_failed",
            ...(err instanceof AnnualLeaveError ? { code: err.code } : {}),
          })
        }
      }

      res.status(200).json({
        ...(parsed.data.asOf ? { asOf: parsed.data.asOf } : {}),
        dryRun: parsed.data.dryRun === true,
        tenants: results.length,
        granted: results.reduce((sum, item) => sum + (item.ok ? item.granted : 0), 0),
        migrated: results.reduce((sum, item) => sum + (item.ok ? item.migrated : 0), 0),
        skipped: results.reduce((sum, item) => sum + (item.ok ? item.skipped : 0), 0),
        failed: results.filter((item) => !item.ok).length,
        results,
      })
    } catch (err) {
      next(err)
    }
  },
)

// ── 國定假日年度匯入（2026-10-17）──────────────────────────────────────

const holidayImportSchema = z.object({
  /** 基準日；省略＝台北今天（假日資料只有台灣，跟租戶時區無關）。 */
  date: z.string().regex(dateRe).optional(),
  /** 當成每月重抓日（當年＋下一年都抓、比對官方修正）；人工補跑用。 */
  force: z.boolean().optional(),
})

/**
 * POST /internal/calendar/holiday-import — 每日排程（services/holiday-import.ts runHolidayImportJob）：
 *   7/1 起下一年沒有已核准行事曆 → 抓政府資料建草稿並通知 HR；每月 1 日重抓當年與下一年，
 *   官方修正版與已核准不同 → 建新草稿並通知。只建草稿、從不自動核准或改行事曆。
 * 官方還沒公布那一年 → 該年 fetch='not_published'（正常，隔天再試）。表未建（sql/0061）→ 200 skipped。
 */
internalCronRouter.post(
  "/internal/calendar/holiday-import",
  async (req: Request, res: Response, next: NextFunction) => {
    if (!requireInternalToken(req, res)) return
    if (!requireInternalJobsEnabled(res)) return
    const parsed = holidayImportSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const result = await runHolidayImportJob({
        ...(parsed.data.date ? { today: parsed.data.date } : {}),
        ...(parsed.data.force === true ? { force: true } : {}),
      })
      res.status(200).json({
        today: result.today,
        created: result.years.reduce((sum, y) => sum + y.created, 0),
        notified: result.years.reduce((sum, y) => sum + y.notified, 0),
        failed: result.years.reduce((sum, y) => sum + y.tenants.filter((t) => t.action === "error").length, 0),
        years: result.years,
      })
    } catch (err) {
      if (err instanceof CalendarImportNotMigratedError) {
        res.status(200).json({ skipped: "calendar_import_not_migrated", detail: err.message })
        return
      }
      next(err)
    }
  },
)

// ── 公務車到期提醒（2026-11-05）────────────────────────────────────────

const vehicleRemindersSchema = z.object({
  /** 基準日；省略＝各租戶自己時區的今天。 */
  date: z.string().regex(dateRe).optional(),
  /** 只算不寫（不寫去重紀錄、不發通知）。 */
  dryRun: z.boolean().optional(),
})

type VehicleReminderJobResult =
  | { tenantId: string; ok: true; sent: number; skipped: number }
  | { tenantId: string; ok: false; error: string }

/**
 * POST /internal/vehicles/reminders — 保養（日期／里程）、保險、牌照稅到期與逾時未還車提醒。
 * 只跑 `features.adminModules.vehicles === true` 的 active 租戶；逐租戶 try/catch。
 * 冪等：vehicle_reminder_log unique(vehicle_id, kind, due_key)，同一到期點只通知一次（同日重跑＝全部 skipped）。
 */
internalCronRouter.post(
  "/internal/vehicles/reminders",
  async (req: Request, res: Response, next: NextFunction) => {
    if (!requireInternalToken(req, res)) return
    if (!requireInternalJobsEnabled(res)) return
    const parsed = vehicleRemindersSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const { data, error } = await supabaseAdmin.from("tenants").select("id, features").eq("status", "active")
      if (error) throw new Error(`POST /internal/vehicles/reminders (tenants): ${error.message}`)
      const tenantIds = ((data ?? []) as Array<{ id: string; features: unknown }>)
        .filter((t) => {
          const modules = (t.features as { adminModules?: Record<string, unknown> } | null)?.adminModules
          return !!modules && modules.vehicles === true
        })
        .map((t) => t.id)
      const results: VehicleReminderJobResult[] = []
      for (const tenantId of tenantIds) {
        try {
          const r = await runVehicleReminders(tenantId, {
            ...(parsed.data.date ? { date: parsed.data.date } : {}),
            ...(parsed.data.dryRun === true ? { dryRun: true } : {}),
          })
          results.push({ tenantId, ok: true, sent: r.sent, skipped: r.skipped })
        } catch (err) {
          results.push({
            tenantId,
            ok: false,
            error: err instanceof VehicleSchemaMissingError ? "migration_required" : err instanceof Error ? err.message : "vehicle_reminders_failed",
          })
        }
      }
      res.status(200).json({
        ...(parsed.data.date ? { date: parsed.data.date } : {}),
        dryRun: parsed.data.dryRun === true,
        tenants: results.length,
        sent: results.reduce((sum, r) => sum + (r.ok ? r.sent : 0), 0),
        skipped: results.reduce((sum, r) => sum + (r.ok ? r.skipped : 0), 0),
        failed: results.filter((r) => !r.ok).length,
        results,
      })
    } catch (err) {
      next(err)
    }
  },
)

// ── 工作日誌（2026-12-07）──────────────────────────────────────────────

const worklogJobSchema = z.object({
  /** 基準日；省略＝各租戶自己時區的今天。 */
  date: z.string().regex(dateRe).optional(),
  /** 只算不寫（不發通知、不建面談紀錄）。 */
  dryRun: z.boolean().optional(),
})

type WorklogJobRow = ({ tenantId: string; ok: true } & Omit<WorklogJobResult, "date">) | { tenantId: string; ok: false; error: string }

/** 工作日誌模組開著、且主動通知沒有暫停（features.worklog.notificationsEnabled，預設暫停）的 active 租戶。 */
async function worklogTenantIds(context: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin.from("tenants").select("id, features").eq("status", "active")
  if (error) throw new Error(`${context} (tenants): ${error.message}`)
  return ((data ?? []) as Array<{ id: string; features: unknown }>)
    .filter((t) => {
      const f = (t.features as Record<string, unknown> | null) ?? null
      return isWorklogModuleEnabled(f) && isWorklogNotificationsEnabled(f)
    })
    .map((t) => t.id)
}

function worklogJobHandler(path: string, run: typeof runWorklogWeeklyReminder) {
  internalCronRouter.post(path, async (req: Request, res: Response, next: NextFunction) => {
    if (!requireInternalToken(req, res)) return
    if (!requireInternalJobsEnabled(res)) return
    const parsed = worklogJobSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      // 表還沒建（migration 0123 未套）：整批略過，不讓排程失敗重試。
      if (!(await worklogTablesExist())) {
        res.status(200).json({ skipped: "worklog_not_migrated" })
        return
      }
      const tenantIds = await worklogTenantIds(`POST ${path}`)
      const results: WorklogJobRow[] = []
      for (const tenantId of tenantIds) {
        try {
          const r = await run(tenantId, {
            ...(parsed.data.date ? { date: parsed.data.date } : {}),
            ...(parsed.data.dryRun === true ? { dryRun: true } : {}),
          })
          results.push({ tenantId, ok: true, sent: r.sent, skipped: r.skipped })
        } catch (err) {
          results.push({ tenantId, ok: false, error: err instanceof Error ? err.message : "worklog_job_failed" })
        }
      }
      res.status(200).json({
        ...(parsed.data.date ? { date: parsed.data.date } : {}),
        dryRun: parsed.data.dryRun === true,
        tenants: results.length,
        sent: results.reduce((sum, r) => sum + (r.ok ? r.sent : 0), 0),
        skipped: results.reduce((sum, r) => sum + (r.ok ? r.skipped : 0), 0),
        failed: results.filter((r) => !r.ok).length,
        results,
      })
    } catch (err) {
      next(err)
    }
  })
}

/**
 * POST /internal/worklog/weekly-reminder — 週二中午：本週有上班打卡、計畫還沒交的人 → 提醒（同人同週只發一次）。
 * POST /internal/worklog/overdue-scan    — 每天早上：日誌連續缺寫超過 2 日 → 建面談紀錄並通知主管（同一段缺寫只建一次）。
 * 規則見 services/worklog-jobs.ts。
 */
worklogJobHandler("/internal/worklog/weekly-reminder", runWorklogWeeklyReminder)
worklogJobHandler("/internal/worklog/overdue-scan", runWorklogOverdueScan)

// ── 未打卡每日提醒（2026-12-24）────────────────────────────────────────

const punchReminderSchema = z.object({ dryRun: z.boolean().optional() })

internalCronRouter.post("/internal/attendance/punch-reminders", async (req: Request, res: Response, next: NextFunction) => {
  if (!requireInternalToken(req, res)) return
  if (!requireInternalJobsEnabled(res)) return
  const parsed = punchReminderSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    return
  }
  try {
    res.status(200).json(await runPunchRemindersForAll({ dryRun: parsed.data.dryRun === true }))
  } catch (err) {
    next(err)
  }
})

/** Vercel Cron 守門：CRON_SECRET 沒設 503；不符 401。先雜湊成等長再常數時間比對。 */
function requireCronSecret(req: Request, res: Response): boolean {
  const expected = process.env.CRON_SECRET?.trim()
  if (!expected) {
    res.status(503).json({ error: "cron_not_configured" })
    return false
  }
  const digest = (v: string) => createHash("sha256").update(v).digest()
  if (!timingSafeEqual(digest(req.header("authorization") ?? ""), digest(`Bearer ${expected}`))) {
    res.status(401).json({ error: "unauthorized" })
    return false
  }
  return true
}

internalCronRouter.get("/internal/cron/punch-reminders", async (req: Request, res: Response, next: NextFunction) => {
  if (!requireCronSecret(req, res)) return
  if (!requireInternalJobsEnabled(res)) return
  try {
    res.setHeader("cache-control", "no-store")
    res.status(200).json(await runPunchRemindersForAll())
  } catch (err) {
    next(err)
  }
})

/**
 * 會發通知給真人的排程：逐租戶看開關（tenants.features.scheduledNotices，預設關），
 * 沒開的租戶回 `skipped`、什麼都不讀不寫；一個租戶失敗不影響其他租戶。
 */
function scheduledNoticeRoute(path: string, key: ScheduledNoticeKey, run: (tenantId: string) => Promise<{ queued: number }>) {
  internalCronRouter.post(path, async (req: Request, res: Response, next: NextFunction) => {
    if (!requireInternalToken(req, res)) return
    if (!requireInternalJobsEnabled(res)) return
    try {
      const { data, error } = await supabaseAdmin.from("tenants").select("id, features").eq("status", "active")
      if (error) throw new Error(`POST ${path} (tenants): ${error.message}`)
      const tenants = (data ?? []) as Array<{ id: string; features: unknown }>
      const results = []
      for (const { id: tenantId, features } of tenants) {
        if (!isScheduledNoticeEnabled(features, key)) {
          results.push({ tenantId, ok: true, skipped: true, reason: "disabled", queued: 0 })
          continue
        }
        try {
          results.push({ tenantId, ok: true, queued: (await run(tenantId)).queued })
        } catch (err) {
          logger.error({ err, tenantId, path }, "scheduled notice failed")
          results.push({ tenantId, ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      }
      res.status(200).json({ skipped: results.every((r) => "skipped" in r), results })
    } catch (err) {
      next(err)
    }
  })
}

scheduledNoticeRoute("/internal/daily-digest", "dailyDigest", runDailyDigest)
scheduledNoticeRoute("/internal/project-tasks/reminders", "projectTaskReminders", runProjectTaskReminders)
