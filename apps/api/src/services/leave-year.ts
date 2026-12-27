/**
 * 事假、病假（含家庭照顧假、生理假、安胎假）的年度起算（2026-12-27）。規則在 @hr/rules leave-year.ts，這裡只讀資料。
 *   loadLeaveYear／loadLeaveYears：這位員工的「一年」怎麼算（公司設週年制＋有到職日 → 到職日起算，否則曆年）。
 *   leaveYearForType：建記帳桶用——不是這幾種假 → 曆年。
 *   realignLeaveYears：年度起算改了（補填或更正到職日、切換制度）→ 把舊的記帳桶換成新的年度（每日給假排程呼叫）。
 */
import { randomUUID } from "node:crypto"
import type { SupabaseClient } from "@supabase/supabase-js"
import { calendarLeaveYear, leaveYearFor, resolveAnnualLeavePolicy, statutoryLeaveKindOf, usesLeaveYear, type LeaveYearOf } from "@hr/rules"
import { logger } from "../lib/logger.js"
import { isMissingColumnError } from "../lib/schema-compat.js"
import { fetchAllPages } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"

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
  year?: number | string | null
  period_start: string | null
  period_end: string | null
}
interface UsedRequest {
  employee_id: string
  leave_type_id: string
  status?: string | null
  hours: string | number | null
  start_at: string
  end_at: string
  segments?: unknown
  statutory_split?: unknown
  menstrual_sick_merge?: unknown
}

/**
 * 把年度起訖跟現在的起算方式不同的「記帳桶」換成新的年度，已請時數依已核准假單的日期重新分。
 * 以「員工＋假別」為單位，一次算出所有記帳桶換完後的樣子，再用一句寫入（要嘛全換、要嘛都沒動，時數不會多也不會少）。
 * 只動沒有額度的桶。這幾種情況不動並記下來，不猜：桶被假單的拆段或生理假併入紀錄引用、已請時數合計跟假單對不起來
 * （手動登記過）、同一段時間另有人資設額度的桶。冪等。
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
        .select("id, employee_id, leave_type_id, used, entitled, deferred, year, period_start, period_end")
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
  const isTracking = (r: TrackingRow) => !!r.period_start && !!r.period_end && num(r.entitled) + num(r.deferred) === 0
  const isStale = (r: TrackingRow) => {
    if (!isTracking(r)) return false
    const y = yearOf(r.employee_id)(r.period_start!)
    return y.start !== r.period_start || y.end !== r.period_end
  }
  const byGroup = new Map<string, TrackingRow[]>()
  for (const r of rows) {
    const key = `${r.employee_id}|${r.leave_type_id}`
    byGroup.set(key, [...(byGroup.get(key) ?? []), r])
  }
  const groups = [...byGroup.values()].filter((g) => g.some(isStale))
  if (groups.length === 0) return result

  const [tz, { spreadLeaveHours }, { loadDailyRegularHours }, { leaveRequestsHaveMenstrualMerge }, { leaveRequestsHaveStatutorySplit }] = await Promise.all([
    getTenantTimezone(tenantId),
    import("./leave-hours-by-date.js"),
    import("./daily-regular-hours.js"),
    import("./menstrual-leave.js"),
    import("./statutory-split-record.js"),
  ])
  const [hoursPerDay, hasMerge, hasSplit] = await Promise.all([loadDailyRegularHours(tenantId), leaveRequestsHaveMenstrualMerge(), leaveRequestsHaveStatutorySplit()])
  // 不限狀態：退回簽核中的單仍留著併入紀錄，再核准時會照上面的桶 id 補回。
  const { data: reqRaw, error: reqErr } = await fetchAllPages<UsedRequest>(
    (a, b) =>
      supabaseAdmin
        .from("leave_requests")
        .select(`employee_id, leave_type_id, status, hours, start_at, end_at, segments${hasSplit ? ", statutory_split" : ""}${hasMerge ? ", menstrual_sick_merge" : ""}`)
        .eq("tenant_id", tenantId)
        .eq("kind", "leave")
        .is("deleted_at", null)
        .in("employee_id", [...new Set(groups.map((g) => g[0]!.employee_id))])
        .order("id", { ascending: true })
        .range(a, b) as never,
    "leave year requests",
  )
  if (reqErr) throw new Error(`leave year (requests): ${reqErr.message}`)
  const requests = reqRaw ?? []
  const referenced = requests.map((r) => JSON.stringify([r.statutory_split ?? null, r.menstrual_sick_merge ?? null])).join("\n")
  const approved = requests.filter((r) => r.status === "approved")

  for (const group of groups) {
    const { employee_id: employeeId, leave_type_id: leaveTypeId } = group[0]!
    const skip = (why: string) => {
      result.skipped += 1
      logger.info({ tenantId, employeeId, leaveTypeId, why }, "leave year realign skipped")
    }
    const tracking = group.filter(isTracking)
    const covered = (date: string) => tracking.some((r) => r.period_start! <= date && date <= r.period_end!)
    if (tracking.some((r) => referenced.includes(r.id))) {
      skip("split_or_merge")
      continue
    }
    const of = yearOf(employeeId)
    const targets = new Map<string, { end: string; hours: number }>()
    for (const r of approved) {
      if (r.employee_id !== employeeId || r.leave_type_id !== leaveTypeId) continue
      for (const [date, hours] of spreadLeaveHours(r, tz, hoursPerDay)) {
        if (!covered(date)) continue
        const y = of(date)
        targets.set(y.start, { end: y.end, hours: round2((targets.get(y.start)?.hours ?? 0) + hours) })
      }
    }
    const requested = round2([...targets.values()].reduce((s, g) => s + g.hours, 0))
    const recorded = round2(tracking.reduce((s, r) => s + num(r.used), 0))
    if (Math.abs(requested - recorded) > 0.001) {
      skip("used_mismatch")
      continue
    }
    // 換完後會碰到人資設額度（或沒有期間）的桶 → 不動。
    const others = group.filter((r) => !isTracking(r))
    const overlaps = (start: string, end: string) =>
      others.some((o) => {
        const s = o.period_start ?? `${o.year}-01-01`
        const e = o.period_end ?? `${o.year}-12-31`
        return s <= end && start <= e
      })
    if ([...targets].some(([start, g]) => overlaps(start, g.end))) {
      skip("quota_overlap")
      continue
    }

    const now = new Date().toISOString()
    const write = (id: string, start: string, end: string, used: number) => ({
      id, tenant_id: tenantId, employee_id: employeeId, leave_type_id: leaveTypeId, year: Number(start.slice(0, 4)), entitled: 0, deferred: 0, used, period_start: start, period_end: end, updated_at: now,
    })
    const writes: Array<ReturnType<typeof write>> = []
    const holders = new Set<string>()
    const pending: Array<[string, { end: string; hours: number }]> = []
    for (const [start, g] of [...targets].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const holder = tracking.find((r) => r.period_start === start)
      if (!holder) pending.push([start, g])
      else {
        holders.add(holder.id)
        if (holder.period_end !== g.end || Math.abs(num(holder.used) - g.hours) > 0.001) writes.push(write(holder.id, start, g.end, g.hours))
      }
    }
    // 沒對到新年度的舊桶：拿去當還沒有桶的年度；再多的清成 0 後刪掉。年度對、只是沒時數了的桶 → 歸 0 留著。
    const spare = tracking.filter((r) => !holders.has(r.id) && isStale(r))
    for (const r of tracking) if (!holders.has(r.id) && !isStale(r) && num(r.used) !== 0) writes.push(write(r.id, r.period_start!, r.period_end!, 0))
    for (const [start, g] of pending) writes.push(write(spare.shift()?.id ?? randomUUID(), start, g.end, g.hours))
    for (const r of spare) writes.push(write(r.id, r.period_start!, r.period_end!, 0))

    // 寫入前再讀一次：剛好有核准記進來 → 這次不動，明天再換。
    const { data: fresh, error: freshErr } = await supabaseAdmin.from("leave_balances").select("id, used, period_start").eq("tenant_id", tenantId).eq("employee_id", employeeId).eq("leave_type_id", leaveTypeId)
    const before = new Map(group.map((r) => [r.id, r]))
    const same =
      !freshErr &&
      (fresh ?? []).length === group.length &&
      ((fresh ?? []) as Array<{ id: string; used: string | number | null; period_start: string | null }>).every((f) => {
        const b = before.get(f.id)
        return !!b && b.period_start === f.period_start && num(b.used) === num(f.used)
      })
    if (!same) {
      skip("changed")
      continue
    }
    const { error: upErr } = await supabaseAdmin.from("leave_balances").upsert(writes, { onConflict: "id" })
    if (upErr) {
      logger.warn({ err: upErr, tenantId, employeeId, leaveTypeId }, "leave year realign write failed")
      skip("write_failed")
      continue
    }
    if (spare.length > 0) {
      // 已是 0 的舊桶；中途有人記了時數就留著，明天重算。
      const { error: delErr } = await supabaseAdmin.from("leave_balances").delete().eq("tenant_id", tenantId).eq("used", 0).eq("entitled", 0).in("id", spare.map((r) => r.id))
      if (delErr) logger.warn({ err: delErr, tenantId, employeeId, leaveTypeId }, "leave year realign cleanup failed")
    }
    result.moved += 1
  }
  return result
}
