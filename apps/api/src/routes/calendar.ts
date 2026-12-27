import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingTableError } from "../lib/schema-compat.js"
import { assertPeriodOpen, isRealDateKey } from "../services/period-lock.js"
import type { DateKey } from "../lib/tz.js"
import { recalcSpecialDayRange, type RecalcResult } from "./special-leave-days.js"
import {
  CalendarNotMigratedError,
  CalendarSchemaNotReadyError,
  generateTenantCalendar,
  isDayTypeCheckViolation,
} from "../services/imports/writers.js"

export const calendarRouter = Router()

/**
 * Tenant calendar (tenant_calendar_days) — the per-day ruling the settlement
 * reads to decide a work_date's DayType. Days with no row fall back to the
 * weekly 一例一休 pattern (services/day-type.ts：tenants.features.attendance
 * .regularLeaveWeekday／restDayWeekday, default Sun = regular_leave 例假,
 * Sat = rest_day 休息日; an employee's personal setting wins).
 *
 *   GET    /calendar?year=YYYY      any member — the year's rows
 *   PUT    /calendar/days           HR — upsert explicit rulings (source 'manual')
 *   POST   /calendar/generate       HR — weekends → regular_leave／rest_day
 *                                   (source 'generated') + the given (or, for
 *                                   2026／2027, the built-in 行政機關辦公日曆表)
 *                                   holidays → fixed_holiday (source 'import');
 *                                   a holiday on a weekend keeps the weekend type
 *                                   (only its 補假 day is fixed_holiday). Manual
 *                                   rows are never touched. See writers.ts.
 *   DELETE /calendar/days/:date     HR — remove one ruling
 *
 * The calendar is configuration, not evidence, so hard delete is fine. Every
 * query is pinned to res.locals.tenantId (supabaseAdmin bypasses RLS).
 * Until packages/db migration 0038 creates the table, the routes answer 503
 * `calendar_not_migrated` instead of a generic 500.
 */

const dateRe = /^\d{4}-\d{2}-\d{2}$/
const DAY_TYPES = ["workday", "rest_day", "regular_leave", "fixed_holiday"] as const

const yearQuerySchema = z.object({
  year: z.coerce.number().int().min(1970).max(2100),
})

const daySchema = z.object({
  // 不只格式：2026-02-30 這種不存在的日期要在這裡擋（400），不要進 DB 才 500。
  date: z.string().regex(dateRe, "date must be YYYY-MM-DD").refine(isRealDateKey, "date must be a real calendar date"),
  dayType: z.enum(DAY_TYPES),
  label: z.string().trim().max(120).nullable().optional(),
})

const putDaysSchema = z.object({
  days: z.array(daySchema).min(1).max(400),
})

const generateSchema = z.object({
  year: z.number().int().min(1970).max(2100),
  holidays: z
    .array(
      z.object({
        date: z.string().regex(dateRe, "date must be YYYY-MM-DD"),
        label: z.string().trim().max(120).nullable().optional(),
      }),
    )
    .max(400)
    .optional(),
})

const SELECT_COLS = "id, tenant_id, date, day_type, label, source, created_at"

/** 409 schema_not_ready：日別 CHECK 還不認得 regular_leave（需先套 migration 0069）。 */
function schemaNotReady(res: Response, detail: string): void {
  res.status(409).json({ error: "schema_not_ready", detail })
}

function notMigrated(res: Response, err: { code?: string | null; message?: string | null }): boolean {
  if (!isMissingTableError(err)) return false
  res.status(503).json({ error: "calendar_not_migrated", detail: "tenant_calendar_days is not available yet (packages/db migration 0038)" })
  return true
}

/**
 * 日別改了之後把受影響月份的出勤結算＋草稿月表重算（同特殊假日的 recalcSpecialDayRange）。
 * 不重算的話 attendance_days（薪資即時路徑）是舊日別、月表畫面（即時 facts）是新日別，兩邊對不起來。
 * 逐月呼叫（該函式一次最多展開 3 個月）；重算失敗不擋寫入，回應 recalc 標 failed。
 */
async function recalcCalendarDates(tenantId: string, dates: readonly string[]): Promise<RecalcResult[]> {
  const periods = [...new Set(dates.map((d) => d.slice(0, 7)))].sort()
  const out: RecalcResult[] = []
  for (const period of periods) {
    const inPeriod = dates.filter((d) => d.startsWith(period)).sort()
    out.push(...(await recalcSpecialDayRange(tenantId, [{ from: inPeriod[0] as DateKey, to: inPeriod[inPeriod.length - 1] as DateKey }], null)))
  }
  return out
}

calendarRouter.get(
  "/calendar",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = yearQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const { year } = parsed.data
    try {
      const { data, error } = await supabaseAdmin
        .from("tenant_calendar_days")
        .select(SELECT_COLS)
        .eq("tenant_id", tenantId)
        .gte("date", `${year}-01-01`)
        .lte("date", `${year}-12-31`)
        .order("date", { ascending: true })
      if (error) {
        if (notMigrated(res, error)) return
        next(new Error(`GET /calendar: ${error.message}`))
        return
      }
      res.status(200).json({ year, days: data ?? [] })
    } catch (err) {
      next(err)
    }
  },
)

calendarRouter.put(
  "/calendar/days",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = putDaysSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    // Last occurrence of a duplicated date wins (a batch upsert cannot touch
    // the same row twice in one statement).
    const byDate = new Map<string, z.infer<typeof daySchema>>()
    for (const d of parsed.data.days) byDate.set(d.date, d)
    const rows = Array.from(byDate.values()).map((d) => ({
      tenant_id: tenantId,
      date: d.date,
      day_type: d.dayType,
      label: d.label ?? null,
      source: "manual",
    }))
    try {
      // 發薪鎖定：已結算月份的日別不可改（同特殊假日；改了薪資已發、結算又不重跑，帳會對不起來）。
      await assertPeriodOpen(tenantId, rows.map((r) => r.date))
      const { data, error } = await supabaseAdmin
        .from("tenant_calendar_days")
        .upsert(rows, { onConflict: "tenant_id,date" })
        .select(SELECT_COLS)
      if (error) {
        if (notMigrated(res, error)) return
        if (isDayTypeCheckViolation(error)) {
          schemaNotReady(res, new CalendarSchemaNotReadyError().message)
          return
        }
        next(new Error(`PUT /calendar/days: ${error.message}`))
        return
      }
      const recalc = await recalcCalendarDates(tenantId, rows.map((r) => r.date))
      res.status(200).json({ upserted: rows.length, days: data ?? [], recalc })
    } catch (err) {
      next(err)
    }
  },
)

calendarRouter.post(
  "/calendar/generate",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = generateSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { year } = parsed.data
    // Caller's list wins; otherwise the built-in 行政機關 calendar for years we
    // ship (2026, 2027). A year we have no list for imports nothing (not an error —
    // HR can PUT the days later). 週末→rest_day、假日→fixed_holiday 的邏輯在
    // services/imports/writers.ts 的 generateTenantCalendar（xlsx 匯入 POST /imports/holidays 共用）。
    try {
      const result = await generateTenantCalendar(tenantId, year, parsed.data.holidays, "POST /calendar/generate", { skipClosedPeriods: true })
      res.status(200).json(result)
    } catch (err) {
      if (err instanceof CalendarNotMigratedError) {
        res.status(503).json({ error: "calendar_not_migrated", detail: err.message })
        return
      }
      if (err instanceof CalendarSchemaNotReadyError) {
        schemaNotReady(res, err.message)
        return
      }
      next(err)
    }
  },
)

calendarRouter.delete(
  "/calendar/days/:date",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const date = req.params.date
    if (typeof date !== "string" || !dateRe.test(date) || !isRealDateKey(date)) {
      res.status(400).json({ error: "invalid_date" })
      return
    }
    try {
      await assertPeriodOpen(tenantId, date)
      const { data, error } = await supabaseAdmin
        .from("tenant_calendar_days")
        .delete()
        .eq("tenant_id", tenantId)
        .eq("date", date)
        .select("id")
      if (error) {
        if (notMigrated(res, error)) return
        next(new Error(`DELETE /calendar/days/${date}: ${error.message}`))
        return
      }
      if (!data || data.length === 0) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const recalc = await recalcCalendarDates(tenantId, [date])
      res.status(200).json({ deleted: data.length, recalc })
    } catch (err) {
      next(err)
    }
  },
)
