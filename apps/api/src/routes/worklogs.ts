import { Router, type NextFunction, type Request, type Response } from "express"
import { z } from "zod"
import { isWorklogModuleEnabled, type WorkLog, type WorkPlan } from "@hr/rules"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { resolveSelf, type SelfEmployee } from "../middleware/scope.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { worklogTablesExist } from "../lib/schema-compat.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { addDaysKey, diffDaysKey, todayKey, type DateKey } from "../lib/tz.js"
import { WORKLOG_LOOKBACK_DAYS, computeWorklogStatus, loadLoggedDates, loadRequiredDates, mondayOf } from "../services/worklog-status.js"
import {
  INTERVIEW_COLS,
  WORK_LOG_COLS,
  WORK_PLAN_COLS,
  WorklogInputError,
  createWorklogInterview,
  deptNames,
  myWorklogProjects,
  saveWorkLog,
  saveWorkPlan,
  scopeAllows,
  scopedEmployees,
  toInterview,
  toWorkLog,
  toWorkPlan,
  worklogScope,
  type WorklogScope,
} from "../services/worklog-store.js"
import { readTenantFeatures } from "../lib/tenant-features.js"

/**
 * 工作日誌＋每週工作計畫＋面談紀錄（2026-12-07，migration 0123；契約見工作日誌 API 契約）。
 *
 * 員工端（只碰本人；ESS 分頁 key `worklog`，middleware/ess-tab-guard.ts 對應 /my/worklog*、/my/work-plans*）：
 *   GET  /my/worklog/status                 → WorklogStatus（模組關閉或表不存在 → enabled:false）
 *   GET  /my/worklogs?from&to               → { logs, requiredDates }（區間最多 93 天；省略＝近 31 天）
 *   PUT  /my/worklogs/:date                 → WorkLog（400 future_date／empty／invalid_project）
 *   GET  /my/worklog/projects               → { projects: {id, code, name}[] }
 *   GET  /my/work-plans/:weekStart          → { plan: WorkPlan | null }
 *   PUT  /my/work-plans/:weekStart          → WorkPlan（400 invalid_week_start／invalid_project）
 *   POST /my/worklog/office-visit           → { interview }（冪等；新建 201、已存在 200；通知直屬主管＋老闆）
 *                                             daily 日期要近 14 天內、有上班卡、未寫（否則 400 invalid_dates）；
 *                                             weekly 只能本週或上週且未交（否則 400 invalid_week）
 * 後台（老闆／HR／platform_admin 全部；主管看所轄部門含子部門；其他 403 forbidden）：
 *   GET   /worklogs?from&to&empId?&deptId?  → { rows }（有打卡的日子＋有寫的日子；log=null＝缺寫）
 *   GET   /work-plans?weekStart&deptId?     → { rows }（範圍內在職員工＋當週有交計畫的人）
 *   GET   /worklog-interviews?status?       → { interviews }
 *   PATCH /worklog-interviews/:id           → { interview }（安排時間、完成、取消、備註；不能處理自己的）
 *
 * 模組關閉（tenants.features.adminModules.worklog === false）→ 403 module_disabled（status 例外，回 enabled:false）；
 * 表不存在（migration 未套）→ 503 worklog_not_migrated。
 */
export const worklogsRouter = Router()

const dateRe = /^\d{4}-\d{2}-\d{2}$/
const dateKey = z.string().regex(dateRe)
const MAX_RANGE_DAYS = 93

type Ctx = { tenantId: string; self: SelfEmployee; today: DateKey; tz: string }

/** 共用前置：登入員工、模組開關、資料表。失敗時已回應並回 null。 */
async function prepare(req: Request, res: Response): Promise<Ctx | null> {
  const tenantId = res.locals.tenantId as string
  const userId = req.auth?.userId
  if (!userId) {
    res.status(401).json({ error: "unauthorized" })
    return null
  }
  const self = await resolveSelf(tenantId, userId)
  if (!self) {
    res.status(403).json({ error: "not_an_employee" })
    return null
  }
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`worklogs (tenant): ${error.message}`)
  if (!isWorklogModuleEnabled((data?.features as Record<string, unknown> | null) ?? null)) {
    res.status(403).json({ error: "module_disabled", module: "worklog" })
    return null
  }
  if (!(await worklogTablesExist())) {
    res.status(503).json({ error: "worklog_not_migrated" })
    return null
  }
  const tz = await getTenantTimezone(tenantId)
  return { tenantId, self, today: todayKey(tz), tz }
}

function sendInputError(res: Response, err: unknown): boolean {
  if (err instanceof WorklogInputError) {
    res.status(400).json({ error: err.code })
    return true
  }
  return false
}

/** from／to 檢查：格式、順序、區間上限。失敗時已回 400 並回 null。 */
function parseRange(res: Response, raw: { from?: unknown; to?: unknown }, today: DateKey, defaultDays: number) {
  const parsed = z.object({ from: dateKey.optional(), to: dateKey.optional() }).safeParse(raw)
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
    return null
  }
  const to = parsed.data.to ?? today
  const from = parsed.data.from ?? addDaysKey(to, -(defaultDays - 1))
  if (from > to || diffDaysKey(from, to) + 1 > MAX_RANGE_DAYS) {
    res.status(400).json({ error: "invalid_range", maxDays: MAX_RANGE_DAYS })
    return null
  }
  return { from, to }
}

/* ── 員工端 ─────────────────────────────────────────────────────────── */

worklogsRouter.get("/my/worklog/status", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const self = await resolveSelf(tenantId, userId)
    if (!self) {
      res.status(403).json({ error: "not_an_employee" })
      return
    }
    res.status(200).json(await computeWorklogStatus(tenantId, self.id))
  } catch (err) {
    next(err)
  }
})

worklogsRouter.get("/my/worklogs", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ctx = await prepare(req, res)
    if (!ctx) return
    const range = parseRange(res, req.query, ctx.today, 31)
    if (!range) return
    const [logsRes, required] = await Promise.all([
      supabaseAdmin
        .from("work_logs")
        .select(WORK_LOG_COLS)
        .eq("tenant_id", ctx.tenantId)
        .eq("employee_id", ctx.self.id)
        .gte("work_date", range.from)
        .lte("work_date", range.to)
        .order("work_date", { ascending: false }),
      loadRequiredDates(ctx.tenantId, [ctx.self.id], range.from, range.to, ctx.tz),
    ])
    if (logsRes.error) throw new Error(`GET /my/worklogs: ${logsRes.error.message}`)
    const logs: WorkLog[] = ((logsRes.data ?? []) as unknown as Array<Record<string, unknown>>).map(toWorkLog)
    const requiredDates = Array.from(required.get(ctx.self.id) ?? []).sort().reverse()
    res.status(200).json({ logs, requiredDates })
  } catch (err) {
    next(err)
  }
})

const logItemSchema = z.object({
  project_id: z.string().uuid().nullable(),
  project_code: z.string().max(100).nullable().optional(),
  project_name: z.string().max(300).nullable().optional(),
  note: z.string().max(2000),
  hours: z.number().min(0).max(24).nullable().optional(),
})
const logBodySchema = z.object({
  content: z.string().max(5000),
  items: z.array(logItemSchema).max(30),
})

worklogsRouter.put("/my/worklogs/:date", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const date = String(req.params.date ?? "")
    if (!dateRe.test(date)) {
      res.status(400).json({ error: "invalid_date" })
      return
    }
    const body = logBodySchema.safeParse(req.body)
    if (!body.success) {
      res.status(400).json({ error: "invalid_body", details: body.error.flatten() })
      return
    }
    const ctx = await prepare(req, res)
    if (!ctx) return
    try {
      const log = await saveWorkLog({
        tenantId: ctx.tenantId,
        employeeId: ctx.self.id,
        workDate: date,
        today: ctx.today,
        content: body.data.content,
        items: body.data.items.map((i) => ({
          project_id: i.project_id,
          project_code: i.project_code ?? null,
          project_name: i.project_name ?? null,
          note: i.note,
          ...(typeof i.hours === "number" ? { hours: i.hours } : {}),
        })),
      })
      res.status(200).json(log)
    } catch (err) {
      if (sendInputError(res, err)) return
      throw err
    }
  } catch (err) {
    next(err)
  }
})

worklogsRouter.get("/my/worklog/projects", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ctx = await prepare(req, res)
    if (!ctx) return
    res.status(200).json({ projects: await myWorklogProjects(ctx.tenantId, ctx.self.id) })
  } catch (err) {
    next(err)
  }
})

worklogsRouter.get("/my/work-plans/:weekStart", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const weekStart = String(req.params.weekStart ?? "")
    if (!dateRe.test(weekStart) || mondayOf(weekStart) !== weekStart) {
      res.status(400).json({ error: "invalid_week_start" })
      return
    }
    const ctx = await prepare(req, res)
    if (!ctx) return
    const { data, error } = await supabaseAdmin
      .from("work_plans")
      .select(WORK_PLAN_COLS)
      .eq("tenant_id", ctx.tenantId)
      .eq("employee_id", ctx.self.id)
      .eq("week_start", weekStart)
      .maybeSingle()
    if (error) throw new Error(`GET /my/work-plans: ${error.message}`)
    res.status(200).json({ plan: data ? toWorkPlan(data as unknown as Record<string, unknown>) : null })
  } catch (err) {
    next(err)
  }
})

const planBodySchema = z.object({
  project_items: z
    .array(
      z.object({
        project_id: z.string().uuid(),
        code: z.string().max(100).optional(),
        name: z.string().max(300).optional(),
        tasks: z.array(z.object({ text: z.string().max(500), done: z.boolean() })).max(50),
      }),
    )
    .max(30),
  todos: z.array(z.object({ text: z.string().max(500), done: z.boolean(), due: dateKey.nullable().optional() })).max(100),
})

worklogsRouter.put("/my/work-plans/:weekStart", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const weekStart = String(req.params.weekStart ?? "")
    if (!dateRe.test(weekStart) || mondayOf(weekStart) !== weekStart) {
      res.status(400).json({ error: "invalid_week_start" })
      return
    }
    const body = planBodySchema.safeParse(req.body)
    if (!body.success) {
      res.status(400).json({ error: "invalid_body", details: body.error.flatten() })
      return
    }
    const ctx = await prepare(req, res)
    if (!ctx) return
    try {
      const plan: WorkPlan = await saveWorkPlan({
        tenantId: ctx.tenantId,
        employeeId: ctx.self.id,
        weekStart,
        today: ctx.today,
        projectItems: body.data.project_items.map((p) => ({ project_id: p.project_id, code: p.code ?? "", name: p.name ?? "", tasks: p.tasks })),
        todos: body.data.todos.map((t) => ({ text: t.text, done: t.done, ...(t.due !== undefined ? { due: t.due } : {}) })),
      })
      res.status(200).json(plan)
    } catch (err) {
      if (sendInputError(res, err)) return
      throw err
    }
  } catch (err) {
    next(err)
  }
})

const officeVisitSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("daily"), dates: z.array(dateKey).min(1).max(31) }),
  z.object({ kind: z.literal("weekly"), weekStart: dateKey }),
])

worklogsRouter.post("/my/worklog/office-visit", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = officeVisitSchema.safeParse(req.body)
    if (!body.success) {
      res.status(400).json({ error: "invalid_body", details: body.error.flatten() })
      return
    }
    const ctx = await prepare(req, res)
    if (!ctx) return
    // 驗證（2026-12-07 驗收）：daily 每個日期都要在近 14 天內（含今天）、那天有上班卡、還沒寫日誌 → 否則 400 invalid_dates；
    // weekly 只能是本週或上週、且計畫還沒交 → 否則 400 invalid_week。
    if (body.data.kind === "daily") {
      const dates = Array.from(new Set(body.data.dates))
      const from = addDaysKey(ctx.today, -WORKLOG_LOOKBACK_DAYS)
      if (dates.some((d) => d < from || d > ctx.today)) {
        res.status(400).json({ error: "invalid_dates" })
        return
      }
      const [required, logged] = await Promise.all([
        loadRequiredDates(ctx.tenantId, [ctx.self.id], from, ctx.today, ctx.tz),
        loadLoggedDates(ctx.tenantId, [ctx.self.id], from, ctx.today),
      ])
      const req = required.get(ctx.self.id) ?? new Set<string>()
      const done = logged.get(ctx.self.id) ?? new Set<string>()
      if (dates.some((d) => !req.has(d) || done.has(d))) {
        res.status(400).json({ error: "invalid_dates" })
        return
      }
    } else {
      const thisWeek = mondayOf(ctx.today)
      const ws = body.data.weekStart
      if (ws !== thisWeek && ws !== addDaysKey(thisWeek, -7)) {
        res.status(400).json({ error: "invalid_week" })
        return
      }
      const { data: plan, error: planErr } = await supabaseAdmin
        .from("work_plans")
        .select("id")
        .eq("tenant_id", ctx.tenantId)
        .eq("employee_id", ctx.self.id)
        .eq("week_start", ws)
        .maybeSingle()
      if (planErr) throw new Error(`POST /my/worklog/office-visit (plan): ${planErr.message}`)
      if (plan) {
        res.status(400).json({ error: "invalid_week" })
        return
      }
    }
    const refDates = body.data.kind === "daily" ? Array.from(new Set(body.data.dates)) : [body.data.weekStart]
    const { interview, created } = await createWorklogInterview({
      tenantId: ctx.tenantId,
      employeeId: ctx.self.id,
      kind: body.data.kind,
      trigger: "chose_office",
      refDates,
    })
    res.status(created ? 201 : 200).json({ interview })
  } catch (err) {
    next(err)
  }
})

/* ── 後台 ───────────────────────────────────────────────────────────── */

async function prepareAdmin(req: Request, res: Response): Promise<(Ctx & { scope: WorklogScope }) | null> {
  const ctx = await prepare(req, res)
  if (!ctx) return null
  const scope = await worklogScope(ctx.tenantId, ctx.self)
  if (!scope) {
    res.status(403).json({ error: "forbidden" })
    return null
  }
  return { ...ctx, scope }
}

const uuid = z.string().uuid()

worklogsRouter.get("/worklogs", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const filters = z.object({ empId: uuid.optional(), deptId: uuid.optional() }).safeParse({ empId: req.query.empId, deptId: req.query.deptId })
    if (!filters.success) {
      res.status(400).json({ error: "invalid_query", details: filters.error.flatten() })
      return
    }
    const ctx = await prepareAdmin(req, res)
    if (!ctx) return
    const range = parseRange(res, req.query, ctx.today, 7)
    if (!range) return
    const employees = await scopedEmployees(ctx.tenantId, ctx.scope, filters.data)
    if (employees.length === 0) {
      res.status(200).json({ rows: [] })
      return
    }
    const ids = employees.map((e) => e.id)
    const [required, logsRes, depts] = await Promise.all([
      loadRequiredDates(ctx.tenantId, ids, range.from, range.to, ctx.tz),
      supabaseAdmin
        .from("work_logs")
        .select(`employee_id, ${WORK_LOG_COLS}`)
        .eq("tenant_id", ctx.tenantId)
        .in("employee_id", ids)
        .gte("work_date", range.from)
        .lte("work_date", range.to),
      deptNames(ctx.tenantId),
    ])
    if (logsRes.error) throw new Error(`GET /worklogs: ${logsRes.error.message}`)
    const logByKey = new Map<string, WorkLog>()
    for (const r of (logsRes.data ?? []) as unknown as Array<Record<string, unknown>>) {
      logByKey.set(`${r.employee_id}|${r.work_date}`, toWorkLog(r))
    }
    const rows: Array<Record<string, unknown>> = []
    for (const e of employees) {
      const dates = new Set<string>(required.get(e.id) ?? [])
      for (const key of logByKey.keys()) if (key.startsWith(`${e.id}|`)) dates.add(key.slice(e.id.length + 1))
      for (const d of dates) {
        rows.push({
          employee_id: e.id,
          employee_code: e.emp_no ?? "",
          employee_name: e.name,
          dept_name: e.dept_id ? (depts.get(e.dept_id) ?? "") : "",
          work_date: d,
          required: required.get(e.id)?.has(d) ?? false,
          log: logByKey.get(`${e.id}|${d}`) ?? null,
        })
      }
    }
    rows.sort((a, b) =>
      a.work_date === b.work_date
        ? String(a.employee_code).localeCompare(String(b.employee_code))
        : String(b.work_date).localeCompare(String(a.work_date)),
    )
    res.status(200).json({ rows })
  } catch (err) {
    next(err)
  }
})

worklogsRouter.get("/work-plans", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ weekStart: dateKey.optional(), deptId: uuid.optional() }).safeParse({ weekStart: req.query.weekStart, deptId: req.query.deptId })
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const ctx = await prepareAdmin(req, res)
    if (!ctx) return
    const weekStart = parsed.data.weekStart ?? mondayOf(ctx.today)
    if (mondayOf(weekStart) !== weekStart) {
      res.status(400).json({ error: "invalid_week_start" })
      return
    }
    const weekEnd = addDaysKey(weekStart, 6)
    const all = await scopedEmployees(ctx.tenantId, ctx.scope, { ...(parsed.data.deptId ? { deptId: parsed.data.deptId } : {}) })
    if (all.length === 0) {
      res.status(200).json({ rows: [] })
      return
    }
    const ids = all.map((e) => e.id)
    const [required, plansRes, depts] = await Promise.all([
      loadRequiredDates(ctx.tenantId, ids, weekStart, weekEnd, ctx.tz),
      supabaseAdmin
        .from("work_plans")
        .select(`employee_id, ${WORK_PLAN_COLS}`)
        .eq("tenant_id", ctx.tenantId)
        .in("employee_id", ids)
        .eq("week_start", weekStart),
      deptNames(ctx.tenantId),
    ])
    if (plansRes.error) throw new Error(`GET /work-plans: ${plansRes.error.message}`)
    const planBy = new Map<string, WorkPlan>()
    for (const r of (plansRes.data ?? []) as unknown as Array<Record<string, unknown>>) planBy.set(String(r.employee_id), toWorkPlan(r))
    const rows = all
      .filter((e) => (e.status ?? "active") === "active" || planBy.has(e.id) || required.has(e.id))
      .map((e) => ({
        employee_id: e.id,
        employee_code: e.emp_no ?? "",
        employee_name: e.name,
        dept_name: e.dept_id ? (depts.get(e.dept_id) ?? "") : "",
        required: required.has(e.id),
        plan: planBy.get(e.id) ?? null,
      }))
      .sort((a, b) => a.employee_code.localeCompare(b.employee_code))
    res.status(200).json({ rows })
  } catch (err) {
    next(err)
  }
})

const interviewStatus = z.enum(["pending", "scheduled", "done", "cancelled"])

worklogsRouter.get("/worklog-interviews", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ status: interviewStatus.optional() }).safeParse({ status: req.query.status })
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const ctx = await prepareAdmin(req, res)
    if (!ctx) return
    if (!ctx.scope.all && ctx.scope.employeeIds.length === 0) {
      res.status(200).json({ interviews: [] })
      return
    }
    let q = supabaseAdmin.from("worklog_interviews").select(INTERVIEW_COLS).eq("tenant_id", ctx.tenantId)
    if (!ctx.scope.all) q = q.in("employee_id", ctx.scope.employeeIds)
    if (parsed.data.status) q = q.eq("status", parsed.data.status)
    const { data, error } = await q.order("created_at", { ascending: false })
    if (error) throw new Error(`GET /worklog-interviews: ${error.message}`)
    const rows = (data ?? []) as unknown as Array<Record<string, unknown>>
    const empIds = Array.from(new Set(rows.map((r) => String(r.employee_id))))
    const emps = new Map<string, { name: string | null; emp_no: string | null }>()
    if (empIds.length > 0) {
      const { data: e, error: eErr } = await supabaseAdmin.from("employees").select("id, name, emp_no").eq("tenant_id", ctx.tenantId).in("id", empIds)
      if (eErr) throw new Error(`GET /worklog-interviews (employees): ${eErr.message}`)
      for (const r of (e ?? []) as Array<Record<string, unknown>>) emps.set(String(r.id), { name: (r.name as string) ?? "", emp_no: (r.emp_no as string | null) ?? "" })
    }
    res.status(200).json({ interviews: rows.map((r) => toInterview(r, emps.get(String(r.employee_id)) ?? { name: "", emp_no: "" })) })
  } catch (err) {
    next(err)
  }
})

const patchSchema = z
  .object({
    status: interviewStatus.optional(),
    scheduled_at: z.string().datetime({ offset: true }).nullable().optional(),
    note: z.string().max(2000).nullable().optional(),
  })
  .refine((b) => b.status !== undefined || b.scheduled_at !== undefined || b.note !== undefined, { message: "nothing_to_update" })

worklogsRouter.patch("/worklog-interviews/:id", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = uuid.safeParse(req.params.id)
    if (!id.success) {
      res.status(404).json({ error: "not_found" })
      return
    }
    const body = patchSchema.safeParse(req.body)
    if (!body.success) {
      res.status(400).json({ error: "invalid_body", details: body.error.flatten() })
      return
    }
    const ctx = await prepareAdmin(req, res)
    if (!ctx) return
    const { data: row, error } = await supabaseAdmin
      .from("worklog_interviews")
      .select(INTERVIEW_COLS)
      .eq("tenant_id", ctx.tenantId)
      .eq("id", id.data)
      .maybeSingle()
    if (error) throw new Error(`PATCH /worklog-interviews (load): ${error.message}`)
    const current = row as unknown as Record<string, unknown> | null
    if (!current || !scopeAllows(ctx.scope, String(current.employee_id))) {
      res.status(404).json({ error: "not_found" })
      return
    }
    if (String(current.employee_id) === ctx.self.id) {
      res.status(403).json({ error: "own_interview" })
      return
    }
    const closed = current.status === "done" || current.status === "cancelled"
    const b = body.data
    if (closed && (b.status !== undefined || b.scheduled_at !== undefined)) {
      res.status(409).json({ error: "interview_closed" })
      return
    }
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (b.note !== undefined) patch.note = b.note === null ? null : b.note.trim() || null
    if (b.scheduled_at !== undefined) patch.scheduled_at = b.scheduled_at
    let status = b.status
    // 只排時間沒給狀態：待面談 → 已安排。
    if (status === undefined && b.scheduled_at && current.status === "pending") status = "scheduled"
    if (status !== undefined) {
      patch.status = status
      if (status === "done") {
        patch.completed_at = new Date().toISOString()
        patch.completed_by = ctx.self.id
      }
    }
    const { data: updated, error: uErr } = await supabaseAdmin
      .from("worklog_interviews")
      .update(patch)
      .eq("tenant_id", ctx.tenantId)
      .eq("id", id.data)
      .select(INTERVIEW_COLS)
      .single()
    if (uErr || !updated) throw new Error(`PATCH /worklog-interviews: ${uErr?.message}`)
    res.status(200).json({ interview: toInterview(updated as unknown as Record<string, unknown>) })
  } catch (err) {
    next(err)
  }
})
