import { createHash, timingSafeEqual } from "node:crypto"
import { Router, type NextFunction, type Request, type Response } from "express"
import { z } from "zod"
import { supabaseAdmin } from "../lib/supabase.js"
import { requireAuth } from "../middleware/auth.js"
import { requireHrAdmin, requireRole } from "../middleware/role.js"
import { resolveSelf } from "../middleware/scope.js"
import { requireTenant } from "../middleware/tenant.js"
import { writeAuditLog } from "../services/audit.js"
import { getBuiltinStatutoryInfo, officialAhead } from "../services/law-watch/builtin.js"
import { awaitedYear, cronStatus, isOverdue, lawWatchEnabled } from "../services/law-watch/health.js"
import {
  annualGap,
  CHANGE_COLS,
  isDailySeason,
  lawWatchReady,
  loadSourceRows,
  runLawWatch,
  taipeiDate,
  type ChangeRow,
  type SourceRow,
} from "../services/law-watch/run.js"
import { LAW_SOURCE_BY_KEY, LAW_SOURCES } from "../services/law-watch/sources.js"

/**
 * 法規更新監測（2026-12-24）。只作提醒，不改任何費率或計薪。
 *
 *   GET  /internal/cron/law-watch         Vercel Cron（apps/api/vercel.json），驗 Authorization: Bearer CRON_SECRET
 *                                         （ENABLE_INTERNAL_JOBS 不是 true ＝ 409，不執行）
 *   GET  /law-watch                       後台「法規更新」頁（HR／平台管理員）
 *   POST /law-watch/check                 立即檢查（平台管理員，10 分鐘一次）
 *   POST /law-watch/changes/:id/resolve   標為已處理（平台管理員；全平台共用一份，留處理人與備註）
 */
export const lawWatchRouter = Router()

/** 頁面上列出最近幾筆公告的來源。 */
const LISTED: ReadonlySet<string> = new Set(["dot_list", "nhi_dataset", "news"])

const requirePlatformAdmin = requireRole(["platform_admin"])

function secretMatches(given: string, expected: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest()
  return timingSafeEqual(digest(given), digest(expected))
}

lawWatchRouter.get("/internal/cron/law-watch", async (req: Request, res: Response, next: NextFunction) => {
  res.setHeader("Cache-Control", "no-store")
  const expected = process.env.CRON_SECRET?.trim()
  if (!expected) {
    res.status(503).json({ error: "cron_not_configured" })
    return
  }
  if (!secretMatches(req.header("authorization") ?? "", `Bearer ${expected}`)) {
    res.status(401).json({ error: "unauthorized" })
    return
  }
  if (!lawWatchEnabled()) {
    res.status(409).json({ error: "internal_jobs_paused" })
    return
  }
  try {
    res.status(200).json(await runLawWatch({ trigger: "cron" }))
  } catch (err) {
    next(err)
  }
})

lawWatchRouter.get("/law-watch", requireAuth, requireTenant, requireHrAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const tenantId = res.locals.tenantId as string
    const now = new Date()
    const [ready, self] = await Promise.all([lawWatchReady(), resolveSelf(tenantId, req.auth?.userId)])
    const builtin = getBuiltinStatutoryInfo()
    const rows = ready ? await loadSourceRows() : new Map<string, SourceRow>()
    const cron = ready ? await cronStatus(rows.values(), now) : { enabled: lawWatchEnabled(), lastRunAt: null, stale: false }
    let changes: ChangeRow[] = []
    if (ready) {
      const open = supabaseAdmin.from("law_watch_changes").select(CHANGE_COLS).eq("status", "open").order("detected_at", { ascending: false }).limit(100)
      const done = supabaseAdmin.from("law_watch_changes").select(CHANGE_COLS).eq("status", "resolved").order("resolved_at", { ascending: false }).limit(20)
      const [o, d] = await Promise.all([open, done])
      if (o.error ?? d.error) throw new Error(`GET /law-watch (changes): ${(o.error ?? d.error)!.message}`)
      changes = [...((o.data ?? []) as unknown as ChangeRow[]), ...((d.data ?? []) as unknown as ChangeRow[])]
    }
    // 處理人姓名只顯示給同租戶；別家公司處理的只寫「平台管理員」。
    const ids = [...new Set(changes.filter((c) => c.resolved_by_tenant_id === tenantId && c.resolved_by_emp_id).map((c) => c.resolved_by_emp_id!))]
    const names = new Map<string, string>()
    if (ids.length > 0) {
      const { data, error } = await supabaseAdmin.from("employees").select("id, name").eq("tenant_id", tenantId).in("id", ids)
      if (error) throw new Error(`GET /law-watch (names): ${error.message}`)
      for (const e of (data ?? []) as Array<{ id: string; name: string | null }>) names.set(e.id, e.name ?? "")
    }
    const openCount = new Map<string, number>()
    for (const c of changes) if (c.status === "open") openCount.set(c.source_id, (openCount.get(c.source_id) ?? 0) + 1)

    res.setHeader("Cache-Control", "no-store")
    res.status(200).json({
      ready,
      canManage: self?.role === "platform_admin",
      cadence: isDailySeason(taipeiDate(now)) ? "daily" : "weekly",
      cron,
      builtin: { connected: builtin.connected, coveredYears: builtin.coveredYears, pending: builtin.pending },
      annualGap: annualGap(now),
      sources: LAW_SOURCES.map((s) => {
        const row = rows.get(s.key)
        const version = builtin.bySource[s.key] ?? null
        const amendedOn: string | null = row?.amended_on ?? null
        const items = row?.snapshot?.mode === "additive" && LISTED.has(s.parser.kind) ? row.snapshot.items.slice(0, 3) : []
        return {
          key: s.key,
          name: s.name,
          group: s.group,
          url: s.url,
          purpose: s.purpose,
          method: s.method,
          impacts: s.impacts,
          status: !row || row.status === "pending" ? "never" : row.status,
          overdue: isOverdue(row, s, now),
          awaitedYear: awaitedYear(s, row?.snapshot, now),
          lastAttemptAt: row?.last_attempt_at ?? null,
          lastSuccessAt: row?.last_success_at ?? null,
          amendedOn,
          effectiveNote: row?.snapshot?.mode === "law" ? row.snapshot.effectiveNote || null : null,
          latestItems: items,
          consecutiveFailures: row?.consecutive_failures ?? 0,
          lastError: row?.last_error ?? null,
          builtinLabel: version?.label ?? null,
          officialNewer: !!row?.snapshot && officialAhead(row.snapshot, version ?? undefined) !== null,
          openChanges: openCount.get(s.key) ?? 0,
        }
      }),
      changes: changes.map((c) => ({
        id: c.id,
        sourceKey: c.source_id,
        sourceName: LAW_SOURCE_BY_KEY.get(c.source_id)?.name ?? c.source_id,
        impacts: LAW_SOURCE_BY_KEY.get(c.source_id)?.impacts ?? [],
        amendedOn: c.amended_on,
        previousAmendedOn: c.previous_amended_on,
        summary: c.summary,
        items: c.items ?? [],
        officialUrl: c.official_url,
        detectedAt: c.detected_at,
        status: c.status,
        resolvedAt: c.resolved_at,
        resolvedBy: c.status !== "resolved" ? null : !c.resolved_by_tenant_id ? "系統" : (c.resolved_by_tenant_id === tenantId && names.get(c.resolved_by_emp_id ?? "")) || "平台管理員",
        resolveNote: !c.resolved_by_tenant_id || c.resolved_by_tenant_id === tenantId ? c.resolve_note : null,
      })),
    })
  } catch (err) {
    next(err)
  }
})

const NOT_MIGRATED = { error: "law_watch_not_migrated", message: "法規更新功能的資料表尚未建立" }

lawWatchRouter.post("/law-watch/check", requireAuth, requireTenant, requirePlatformAdmin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await runLawWatch({ trigger: "manual" })
    if (result.state === "not_migrated") res.status(503).json(NOT_MIGRATED)
    else if (result.state === "busy") res.status(409).json({ error: "law_watch_running", message: "正在檢查中，請稍後重新整理" })
    else if (result.state === "throttled") {
      res.setHeader("Retry-After", String(result.retryAfterSeconds))
      res.status(429).json({ error: "law_watch_throttled", message: `10 分鐘內只能檢查一次，請約 ${Math.ceil(result.retryAfterSeconds / 60)} 分鐘後再試` })
    } else res.status(200).json(result)
  } catch (err) {
    next(err)
  }
})

const resolveSchema = z.object({ note: z.string().trim().max(500).optional() })

lawWatchRouter.post(
  "/law-watch/changes/:id/resolve",
  requireAuth,
  requireTenant,
  requirePlatformAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = z.string().uuid().safeParse(req.params.id)
      const body = resolveSchema.safeParse(req.body ?? {})
      if (!id.success || !body.success) {
        res.status(400).json({ error: "invalid_body" })
        return
      }
      if (!(await lawWatchReady())) {
        res.status(503).json(NOT_MIGRATED)
        return
      }
      const tenantId = res.locals.tenantId as string
      const self = await resolveSelf(tenantId, req.auth?.userId)
      const nowIso = new Date().toISOString()
      const patch = {
        status: "resolved",
        resolved_at: nowIso,
        resolved_by_tenant_id: tenantId,
        resolved_by_emp_id: self?.id ?? null,
        resolve_note: body.data.note || null,
        updated_at: nowIso,
      }
      // 只有還開著的才改：重複按或兩人同時按，保留第一筆處理紀錄。
      const { data, error } = await supabaseAdmin
        .from("law_watch_changes")
        .update(patch)
        .eq("id", id.data)
        .eq("status", "open")
        .select("id, source_id, summary")
      if (error) throw new Error(`POST /law-watch/changes/:id/resolve: ${error.message}`)
      const row = (data ?? [])[0] as { id: string; source_id: string; summary: string } | undefined
      if (!row) {
        res.status(409).json({ error: "already_resolved_or_missing", message: "這筆變動已處理或不存在，請重新整理" })
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "law_watch_changes",
        recordId: row.id,
        action: "UPDATE",
        oldRow: { status: "open" },
        newRow: { ...patch, source_id: row.source_id, summary: row.summary },
        actorEmpId: self?.id ?? null,
        context: "法規更新：標為已處理",
      })
      res.status(200).json({ ok: true })
    } catch (err) {
      next(err)
    }
  },
)
