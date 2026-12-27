/**
 * 事假、病假（含家庭照顧假、生理假、安胎假）的年度起算（2026-12-27）。規則在 @hr/rules leave-year.ts，這裡只讀資料。
 *   loadLeaveYear／loadLeaveYears：這位員工的「一年」怎麼算（公司設週年制＋有到職日 → 到職日起算，否則曆年）。
 *   leaveYearForType：建記帳桶用——不是這幾種假 → 曆年。
 *   realignLeaveYears：年度起算改了（補填或更正到職日、切換制度）→ 把舊的記帳桶換成新的年度（每日給假排程呼叫）。
 */
import type { SupabaseClient } from "@supabase/supabase-js"
import { calendarLeaveYear, leaveYearFor, resolveAnnualLeavePolicy, statutoryLeaveKindOf, usesLeaveYear, type LeaveYearOf } from "@hr/rules"
import { logger } from "../lib/logger.js"
import { isMissingColumnError } from "../lib/schema-compat.js"
import { fetchAllPages } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { localDateKey, todayKey } from "../lib/tz.js"

const round2 = (n: number) => Math.round(n * 100) / 100
const num = (v: unknown) => Number(v ?? 0) || 0

/** 公司的年度制度：跟特休同一個設定（規則參數 → 假別年度）。 */
export async function leaveYearIsAnniversary(tenantId: string): Promise<boolean> {
  const { loadRuleConfig } = await import("./payroll-inputs.js")
  return resolveAnnualLeavePolicy((await loadRuleConfig(tenantId)).rules).basis === "anniversary"
}

export async function loadLeaveYears(tenantId: string, employeeIds: string[], supabase: SupabaseClient = supabaseAdmin): Promise<Map<string, LeaveYearOf>> {
  const out = new Map<string, LeaveYearOf>()
  if (employeeIds.length === 0 || !(await leaveYearIsAnniversary(tenantId))) return out
  const { data, error } = await supabase.from("employees").select("id, hire_date").eq("tenant_id", tenantId).in("id", employeeIds)
  if (error) {
    if (isMissingColumnError(error)) return out
    throw new Error(`leave year (hire_date): ${error.message}`)
  }
  for (const e of (data ?? []) as Array<{ id: string; hire_date: string | null }>) out.set(e.id, leaveYearFor(e.hire_date))
  return out
}

export async function loadLeaveYear(tenantId: string, employeeId: string, supabase: SupabaseClient = supabaseAdmin): Promise<LeaveYearOf> {
  return (await loadLeaveYears(tenantId, [employeeId], supabase)).get(employeeId) ?? calendarLeaveYear
}

type TypeRow = { id: string; code?: string | null; name?: string | null; statutory_kind?: string | null }

async function leaveYearTypeIds(tenantId: string, supabase: SupabaseClient): Promise<Set<string>> {
  const { leaveTypeColsWithKind } = await import("./menstrual-leave.js")
  const { data, error } = await supabase.from("leave_types").select(await leaveTypeColsWithKind("id, code, name")).eq("tenant_id", tenantId)
  if (error) throw new Error(`leave year (types): ${error.message}`)
  return new Set(((data ?? []) as unknown as TypeRow[]).filter((t) => usesLeaveYear(statutoryLeaveKindOf(t))).map((t) => t.id))
}

export async function leaveYearForType(tenantId: string, employeeId: string, leaveTypeId: string, supabase: SupabaseClient = supabaseAdmin): Promise<LeaveYearOf> {
  return (await leaveYearTypeIds(tenantId, supabase)).has(leaveTypeId) ? loadLeaveYear(tenantId, employeeId, supabase) : calendarLeaveYear
}

interface TrackingRow {
  id: string
  employee_id: string
  leave_type_id: string
  used: string | number | null
  entitled: string | number | null
  deferred: string | number | null
  period_start: string | null
  period_end: string | null
}
interface UsedRequest {
  employee_id: string
  leave_type_id: string
  hours: string | number | null
  start_at: string
  end_at: string
  segments?: unknown
  statutory_split?: unknown
  menstrual_sick_merge?: unknown
}

/**
 * 把年度起訖跟現在的起算方式不同的「記帳桶」換成新的年度，已請時數依已核准假單的日期重新分。
 * 只動沒有額度的桶（人資設過額度的照人資的期間）。已請時數跟假單合計對不起來（手動登記過、拆段或生理假併入記在上面）、
 * 或新年度已經有桶 → 不動並記下來，不猜。冪等。
 */
export async function realignLeaveYears(tenantId: string): Promise<{ moved: number; skipped: number }> {
  const result = { moved: 0, skipped: 0 }
  const { leaveBalancesHavePeriod } = await import("./annual-leave.js")
  if (!(await leaveBalancesHavePeriod())) return result
  const typeIds = await leaveYearTypeIds(tenantId, supabaseAdmin)
  if (typeIds.size === 0) return result
  const { data: rowsRaw, error } = await fetchAllPages<TrackingRow>(
    (a, b) =>
      supabaseAdmin
        .from("leave_balances")
        .select("id, employee_id, leave_type_id, used, entitled, deferred, period_start, period_end")
        .eq("tenant_id", tenantId)
        .in("leave_type_id", [...typeIds])
        .order("id", { ascending: true })
        .range(a, b),
    "leave year balances",
  )
  if (error) throw new Error(`leave year (balances): ${error.message}`)
  const rows = rowsRaw ?? []
  const years = await loadLeaveYears(tenantId, [...new Set(rows.map((r) => r.employee_id))])
  const yearOf = (employeeId: string) => years.get(employeeId) ?? calendarLeaveYear
  const stale = rows.filter((r) => {
    if (!r.period_start || !r.period_end || num(r.entitled) + num(r.deferred) !== 0) return false
    const y = yearOf(r.employee_id)(r.period_start)
    return y.start !== r.period_start || y.end !== r.period_end
  })
  if (stale.length === 0) return result

  const [tz, { spreadLeaveHours }, { loadDailyRegularHours }, { leaveRequestsHaveMenstrualMerge }, { leaveRequestsHaveStatutorySplit }] = await Promise.all([
    getTenantTimezone(tenantId),
    import("./leave-hours-by-date.js"),
    import("./daily-regular-hours.js"),
    import("./menstrual-leave.js"),
    import("./statutory-split-record.js"),
  ])
  const [hoursPerDay, hasMerge, hasSplit] = await Promise.all([loadDailyRegularHours(tenantId), leaveRequestsHaveMenstrualMerge(), leaveRequestsHaveStatutorySplit()])
  const { data: reqRaw, error: reqErr } = await fetchAllPages<UsedRequest>(
    (a, b) =>
      supabaseAdmin
        .from("leave_requests")
        .select(`employee_id, leave_type_id, hours, start_at, end_at, segments${hasSplit ? ", statutory_split" : ""}${hasMerge ? ", menstrual_sick_merge" : ""}`)
        .eq("tenant_id", tenantId)
        .eq("kind", "leave")
        .eq("status", "approved")
        .is("deleted_at", null)
        .in("employee_id", [...new Set(stale.map((r) => r.employee_id))])
        .order("id", { ascending: true })
        .range(a, b) as never,
    "leave year requests",
  )
  if (reqErr) throw new Error(`leave year (requests): ${reqErr.message}`)
  const requests = reqRaw ?? []
  const referenced = requests.map((r) => JSON.stringify([r.statutory_split ?? null, r.menstrual_sick_merge ?? null])).join("\n")

  for (const row of stale) {
    const skip = (why: string) => {
      result.skipped += 1
      logger.warn({ tenantId, employeeId: row.employee_id, balanceId: row.id, why }, "leave year realign skipped")
    }
    if (referenced.includes(row.id)) {
      skip("split_or_merge")
      continue
    }
    const groups = new Map<string, { end: string; hours: number }>()
    for (const r of requests) {
      if (r.employee_id !== row.employee_id || r.leave_type_id !== row.leave_type_id) continue
      for (const [date, hours] of spreadLeaveHours(r, tz, hoursPerDay)) {
        if (date < row.period_start! || date > row.period_end!) continue
        const y = yearOf(row.employee_id)(date)
        groups.set(y.start, { end: y.end, hours: round2((groups.get(y.start)?.hours ?? 0) + hours) })
      }
    }
    const total = round2([...groups.values()].reduce((s, g) => s + g.hours, 0))
    if (Math.abs(total - num(row.used)) > 0.001) {
      skip("used_mismatch")
      continue
    }
    if (groups.size === 0) {
      const today = todayKey(tz)
      const y = yearOf(row.employee_id)(today < row.period_start! ? row.period_start! : today > row.period_end! ? row.period_end! : today)
      groups.set(y.start, { end: y.end, hours: 0 })
    }
    if (rows.some((o) => o.id !== row.id && o.employee_id === row.employee_id && o.leave_type_id === row.leave_type_id && groups.has(o.period_start ?? ""))) {
      skip("target_exists")
      continue
    }
    const [first, ...rest] = [...groups].sort(([a], [b]) => (a < b ? -1 : 1))
    const added: string[] = []
    let ok = true
    for (const [start, g] of rest) {
      const { data, error: insErr } = await supabaseAdmin
        .from("leave_balances")
        .insert({ tenant_id: tenantId, employee_id: row.employee_id, leave_type_id: row.leave_type_id, year: Number(start.slice(0, 4)), entitled: 0, deferred: 0, used: g.hours, period_start: start, period_end: g.end })
        .select("id")
        .single()
      if (insErr || !data) {
        ok = false
        break
      }
      added.push((data as { id: string }).id)
    }
    if (ok) {
      const [start, g] = first!
      let q = supabaseAdmin
        .from("leave_balances")
        .update({ year: Number(start.slice(0, 4)), used: g.hours, period_start: start, period_end: g.end, updated_at: new Date().toISOString() })
        .eq("id", row.id)
        .eq("period_start", row.period_start!)
      // 剛好有新的核准記進來 → 這次不動，明天再換。
      q = row.used === null ? q.is("used", null) : q.eq("used", row.used)
      const { data, error: upErr } = await q.select("id")
      ok = !upErr && (data ?? []).length > 0
    }
    if (ok) {
      result.moved += 1
      continue
    }
    if (added.length > 0) {
      const { error: delErr } = await supabaseAdmin.from("leave_balances").delete().in("id", added)
      if (delErr) logger.error({ err: delErr, tenantId, added }, "leave year realign undo FAILED — 多出的記帳桶需人工刪除")
    }
    skip("write_conflict")
  }
  return result
}
