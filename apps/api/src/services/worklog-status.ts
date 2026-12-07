import {
  isWorklogModuleEnabled,
  type WeeklyPlanState,
  type WorklogPrompt,
  type WorklogStatus,
} from "@hr/rules"
import { supabaseAdmin } from "../lib/supabase.js"
import { worklogTablesExist } from "../lib/schema-compat.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { addDaysKey, dayWindowUtc, localDateKey, todayKey, weekdayOfKey, type DateKey } from "../lib/tz.js"
import { fetchAllPages } from "../lib/select-all-pages.js"

/**
 * 工作日誌／每週計畫的狀態與打卡提示（2026-12-07，migration 0123）。
 *
 * 規則（業主需求＋計畫的預設決定）：
 *   • 只有「當天有上班打卡（type='in'）」的日子要寫日誌（休假、例假、整天請假沒打卡都不算）。
 *   • 缺寫日＝近 14 天（不含今天）有上班打卡、但沒有 work_logs 的日子；連續缺寫數＝從最近一個要寫的日子往回、
 *     連續沒寫的天數（遇到有寫的日子就停）。只數「要寫的日子」，沒打卡的日子跳過、不打斷也不計入。
 *   • 日誌提示（打卡成功後）：
 *       上班卡：有缺寫日 → daily_overdue（請補寫）。
 *       下班卡：有缺寫日 → daily_last_chance（缺寫日之後的第一個上班日下班＝最後機會；只能「現在填寫」或
 *               「明早至主管辦公室」）；沒有缺寫、今天還沒寫 → daily_today。
 *   • 每週計畫：當週（週一起算）有上班打卡就要交。下班卡：週一 → weekly_monday；週二（含之後）仍未交 →
 *     weekly_last_chance（只能「現在填寫」或「明早至主管辦公室」）。
 *   • 已選「至主管辦公室」（有未結案的面談紀錄涵蓋那些日子／那一週）的就不再提示，避免天天追著問。
 *   • 同一張下班卡同時有好幾種提示時只回一個，優先序：daily_last_chance > weekly_last_chance > weekly_monday > daily_today
 *     （週計畫一週只提醒一次、日誌隔天上班還會再補寫提醒，所以週一下班先提醒週計畫）。
 *
 * 模組關閉（tenants.features.adminModules.worklog === false）或資料表還沒建（migration 未套）→ 一律不提示、
 * status.enabled=false。所有 IO 失敗由呼叫端（打卡）吞掉，絕不影響打卡本身。
 */

/** 往回看幾天找缺寫日。 */
export const WORKLOG_LOOKBACK_DAYS = 14
/** 連續缺寫「超過」幾天由排程自動建面談紀錄（> 2，即第 3 個連續缺寫日）。 */
export const OVERDUE_INTERVIEW_THRESHOLD = 2

const DAILY_PRIORITY = ["daily_last_chance", "weekly_last_chance", "weekly_monday", "daily_today"] as const

/* ── 純函式 ─────────────────────────────────────────────────────────── */

/** 那天所在週的週一（'YYYY-MM-DD'）。 */
export function mondayOf(date: DateKey): DateKey {
  const dow = weekdayOfKey(date) // 0＝週日
  return addDaysKey(date, dow === 0 ? -6 : 1 - dow)
}

/** 'YYYY-MM-DD' 是不是週一。 */
export function isMonday(date: DateKey): boolean {
  return weekdayOfKey(date) === 1
}

/**
 * 缺寫日（新到舊、不含今天）與連續缺寫數。
 * `requiredDates`：有上班打卡的日子；`loggedDates`：已寫日誌的日子。
 */
export function dailyMissing(input: {
  today: DateKey
  requiredDates: Iterable<DateKey>
  loggedDates: Iterable<DateKey>
}): { missingDates: DateKey[]; consecutiveMissing: number; streak: DateKey[] } {
  const logged = new Set(input.loggedDates)
  const past = Array.from(new Set(input.requiredDates))
    .filter((d) => d < input.today)
    .sort()
    .reverse()
  const missingDates = past.filter((d) => !logged.has(d))
  const streak: DateKey[] = []
  for (const d of past) {
    if (logged.has(d)) break
    streak.push(d)
  }
  return { missingDates, consecutiveMissing: streak.length, streak }
}

/** 本週計畫狀態。 */
export function weeklyStateOf(input: { today: DateKey; required: boolean; submitted: boolean }): WeeklyPlanState {
  if (input.submitted) return "done"
  if (!input.required) return "not_due"
  const dow = weekdayOfKey(input.today)
  if (dow === 1) return "monday"
  if (dow === 2) return "last_chance"
  return "overdue"
}

/** 打卡提示（見檔頭規則）。`excludeDates`／`weeklyCovered`＝已選「至主管辦公室」而不再追問的。 */
export function pickWorklogPrompt(input: {
  punchType: "in" | "out"
  today: DateKey
  missingDates: DateKey[]
  todayLogged: boolean
  weekStart: DateKey
  weeklyRequired: boolean
  weeklySubmitted: boolean
  excludeDates?: Iterable<DateKey>
  weeklyCovered?: boolean
}): WorklogPrompt | null {
  const excluded = new Set(input.excludeDates ?? [])
  const missing = input.missingDates.filter((d) => !excluded.has(d))
  if (input.punchType === "in") {
    return missing.length > 0 ? { kind: "daily_overdue", dates: missing, weekStart: null, mustChoose: false } : null
  }
  const candidates: WorklogPrompt[] = []
  if (missing.length > 0) candidates.push({ kind: "daily_last_chance", dates: missing, weekStart: null, mustChoose: true })
  if (input.weeklyRequired && !input.weeklySubmitted && !input.weeklyCovered) {
    const monday = isMonday(input.today)
    candidates.push(
      monday
        ? { kind: "weekly_monday", dates: [], weekStart: input.weekStart, mustChoose: false }
        : { kind: "weekly_last_chance", dates: [], weekStart: input.weekStart, mustChoose: true },
    )
  }
  if (!input.todayLogged && !excluded.has(input.today)) {
    candidates.push({ kind: "daily_today", dates: [input.today], weekStart: null, mustChoose: false })
  }
  for (const kind of DAILY_PRIORITY) {
    const hit = candidates.find((c) => c.kind === kind)
    if (hit) return hit
  }
  return null
}

/* ── IO ─────────────────────────────────────────────────────────────── */

/** 模組開關（程式預設開）＋資料表都在。 */
export async function worklogEnabled(tenantId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.from("tenants").select("features").eq("id", tenantId).maybeSingle()
  if (error) throw new Error(`worklog (tenant features): ${error.message}`)
  if (!isWorklogModuleEnabled((data?.features as Record<string, unknown> | null) ?? null)) return false
  return worklogTablesExist()
}

/** 某些員工在 [from, to]（租戶時區）有上班打卡的日子：employeeId → Set<date>。 */
export async function loadRequiredDates(
  tenantId: string,
  employeeIds: string[] | null,
  from: DateKey,
  to: DateKey,
  tz: string,
): Promise<Map<string, Set<DateKey>>> {
  const out = new Map<string, Set<DateKey>>()
  if (employeeIds && employeeIds.length === 0) return out
  const startIso = dayWindowUtc(from, tz).startIso
  const endIso = dayWindowUtc(to, tz).endIso
  const result = await fetchAllPages<{ employee_id: string; punch_at: string }>((a, b) => {
    let q = supabaseAdmin
      .from("punch_records")
      .select("employee_id, punch_at")
      .eq("tenant_id", tenantId)
      .eq("type", "in")
      .gte("punch_at", startIso)
      .lt("punch_at", endIso)
    if (employeeIds) q = q.in("employee_id", employeeIds)
    return q.order("punch_at", { ascending: true }).range(a, b)
  }, "worklog (punches)")
  if (result.error) throw new Error(`worklog (punches): ${result.error.message}`)
  for (const row of result.data) {
    const date = localDateKey(row.punch_at, tz)
    const set = out.get(row.employee_id) ?? new Set<DateKey>()
    set.add(date)
    out.set(row.employee_id, set)
  }
  return out
}

/** 某些員工在 [from, to] 已寫日誌的日子：employeeId → Set<date>。 */
export async function loadLoggedDates(
  tenantId: string,
  employeeIds: string[] | null,
  from: DateKey,
  to: DateKey,
): Promise<Map<string, Set<DateKey>>> {
  const out = new Map<string, Set<DateKey>>()
  if (employeeIds && employeeIds.length === 0) return out
  const result = await fetchAllPages<{ employee_id: string; work_date: string }>((a, b) => {
    let q = supabaseAdmin
      .from("work_logs")
      .select("employee_id, work_date")
      .eq("tenant_id", tenantId)
      .gte("work_date", from)
      .lte("work_date", to)
    if (employeeIds) q = q.in("employee_id", employeeIds)
    return q.order("work_date", { ascending: true }).range(a, b)
  }, "worklog (logs)")
  if (result.error) throw new Error(`worklog (logs): ${result.error.message}`)
  for (const row of result.data) {
    const set = out.get(row.employee_id) ?? new Set<DateKey>()
    set.add(row.work_date)
    out.set(row.employee_id, set)
  }
  return out
}

export interface OpenInterviewRow {
  id: string
  employee_id: string
  kind: "daily" | "weekly"
  ref_dates: string[]
  status: string
}

/** 未結案（pending／scheduled）的面談紀錄。 */
export async function loadOpenInterviews(tenantId: string, employeeIds: string[] | null): Promise<OpenInterviewRow[]> {
  if (employeeIds && employeeIds.length === 0) return []
  let q = supabaseAdmin
    .from("worklog_interviews")
    .select("id, employee_id, kind, ref_dates, status")
    .eq("tenant_id", tenantId)
    .in("status", ["pending", "scheduled"])
  if (employeeIds) q = q.in("employee_id", employeeIds)
  const { data, error } = await q
  if (error) throw new Error(`worklog (open interviews): ${error.message}`)
  return ((data ?? []) as OpenInterviewRow[]).map((r) => ({ ...r, ref_dates: Array.isArray(r.ref_dates) ? r.ref_dates : [] }))
}

/** 已選「至主管辦公室」的日子（daily）與週（weekly）。 */
export function coveredByInterviews(rows: ReadonlyArray<Pick<OpenInterviewRow, "kind" | "ref_dates">>): {
  dates: Set<DateKey>
  weeks: Set<DateKey>
} {
  const dates = new Set<DateKey>()
  const weeks = new Set<DateKey>()
  for (const r of rows) {
    for (const d of r.ref_dates) (r.kind === "weekly" ? weeks : dates).add(d)
  }
  return { dates, weeks }
}

async function planSubmitted(tenantId: string, employeeId: string, weekStart: DateKey): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("work_plans")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("week_start", weekStart)
    .maybeSingle()
  if (error) throw new Error(`worklog (plan): ${error.message}`)
  return !!data
}

interface WorklogSnapshot {
  today: DateKey
  weekStart: DateKey
  missingDates: DateKey[]
  consecutiveMissing: number
  todayLogged: boolean
  weeklyRequired: boolean
  weeklySubmitted: boolean
  open: OpenInterviewRow[]
}

async function snapshotFor(tenantId: string, employeeId: string, now: Date): Promise<WorklogSnapshot> {
  const tz = await getTenantTimezone(tenantId)
  const today = todayKey(tz, now)
  const from = addDaysKey(today, -WORKLOG_LOOKBACK_DAYS)
  const weekStart = mondayOf(today)
  const [required, logged, submitted, open] = await Promise.all([
    loadRequiredDates(tenantId, [employeeId], from, today, tz),
    loadLoggedDates(tenantId, [employeeId], from, today),
    planSubmitted(tenantId, employeeId, weekStart),
    loadOpenInterviews(tenantId, [employeeId]),
  ])
  const requiredDates = required.get(employeeId) ?? new Set<DateKey>()
  const loggedDates = logged.get(employeeId) ?? new Set<DateKey>()
  const { missingDates, consecutiveMissing } = dailyMissing({ today, requiredDates, loggedDates })
  return {
    today,
    weekStart,
    missingDates,
    consecutiveMissing,
    todayLogged: loggedDates.has(today),
    weeklyRequired: Array.from(requiredDates).some((d) => d >= weekStart && d <= today),
    weeklySubmitted: submitted,
    open,
  }
}

/** 模組關閉／表不存在時回的空狀態。 */
export function disabledWorklogStatus(today: DateKey): WorklogStatus {
  return {
    enabled: false,
    missingDates: [],
    consecutiveMissing: 0,
    weekStart: mondayOf(today),
    weeklyPlanRequired: false,
    weeklyPlanSubmitted: false,
    weeklyState: "not_due",
    pendingInterviews: 0,
  }
}

/** GET /my/worklog/status。 */
export async function computeWorklogStatus(tenantId: string, employeeId: string, now: Date = new Date()): Promise<WorklogStatus> {
  if (!(await worklogEnabled(tenantId))) return disabledWorklogStatus(todayKey(await getTenantTimezone(tenantId), now))
  const s = await snapshotFor(tenantId, employeeId, now)
  return {
    enabled: true,
    missingDates: s.missingDates,
    consecutiveMissing: s.consecutiveMissing,
    weekStart: s.weekStart,
    weeklyPlanRequired: s.weeklyRequired,
    weeklyPlanSubmitted: s.weeklySubmitted,
    weeklyState: weeklyStateOf({ today: s.today, required: s.weeklyRequired, submitted: s.weeklySubmitted }),
    pendingInterviews: s.open.length,
  }
}

/**
 * 打卡後要跳的提示。回 `undefined`＝不帶欄位（模組關閉或表不存在）；`null`＝帶 null（沒有要提示的）。
 * 出錯一律丟出，由打卡路由 try/catch 吞掉。
 */
export async function worklogPromptForPunch(input: {
  tenantId: string
  employeeId: string
  punchType: "in" | "out"
  now?: Date
}): Promise<WorklogPrompt | null | undefined> {
  if (!(await worklogEnabled(input.tenantId))) return undefined
  const s = await snapshotFor(input.tenantId, input.employeeId, input.now ?? new Date())
  const covered = coveredByInterviews(s.open)
  return pickWorklogPrompt({
    punchType: input.punchType,
    today: s.today,
    missingDates: s.missingDates,
    todayLogged: s.todayLogged,
    weekStart: s.weekStart,
    weeklyRequired: s.weeklyRequired,
    weeklySubmitted: s.weeklySubmitted,
    excludeDates: covered.dates,
    weeklyCovered: covered.weeks.has(s.weekStart),
  })
}
