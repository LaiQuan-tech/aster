import {
  isWorklogModuleEnabled,
  isWorklogNotificationsEnabled,
  sortWorklogPrompts,
  type WeeklyPlanState,
  type WorklogPrompt,
  type WorklogStatus,
} from "@hr/rules"
import { supabaseAdmin } from "../lib/supabase.js"
import { worklogTablesExist } from "../lib/schema-compat.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { addDaysKey, dayWindowUtc, localDateKey, todayKey, weekdayOfKey, type DateKey } from "../lib/tz.js"
import { fetchAllPages } from "../lib/select-all-pages.js"
import { readTenantFeatures } from "../lib/tenant-features.js"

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
 *   • 同一張卡有好幾種提示時全部回（`worklogPrompts`，@hr/rules sortWorklogPrompts 排序：所有 last_chance 在前，
 *     其餘 weekly_monday → daily_today）；`worklogPrompt`＝第一個（相容舊前端）。
 *   • 跨午夜下班（2026-12-07 驗收）：下班卡算的是「它配對的上班卡那天」（workDate；routes/punch.ts 沿用
 *     services/punch-carry-over.ts 的配對）。D 09:00 上班、D+1 01:00 下班 → 以 D 當「今天」：回 daily_today（D），
 *     不會把 D 當成缺寫日，也不會替 D+1 產生候選日期。
 *
 * 模組關閉（tenants.features.adminModules.worklog === false）或資料表還沒建（migration 未套）→ 一律不提示、
 * status.enabled=false。所有 IO 失敗由呼叫端（打卡）吞掉，絕不影響打卡本身。
 */

/** 往回看幾天找缺寫日。 */
export const WORKLOG_LOOKBACK_DAYS = 14
/** 連續缺寫「超過」幾天由排程自動建面談紀錄（> 2，即第 3 個連續缺寫日）。 */
export const OVERDUE_INTERVIEW_THRESHOLD = 2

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

/** 打卡提示（見檔頭規則），已排序；沒有＝空陣列。`excludeDates`／`weeklyCovered`＝已選「至主管辦公室」而不再追問的。 */
export function pickWorklogPrompts(input: {
  punchType: "in" | "out"
  /** 這張卡所屬的工作日（下班卡＝配對上班卡那天）。 */
  today: DateKey
  missingDates: DateKey[]
  todayLogged: boolean
  weekStart: DateKey
  weeklyRequired: boolean
  weeklySubmitted: boolean
  excludeDates?: Iterable<DateKey>
  weeklyCovered?: boolean
  /**
   * 工作日當天有沒有上班卡（2026-12-07 驗收）：false → 不產生 daily_today（例如忘了打上班卡、
   * 或跨午夜的重複下班卡落到隔天）。省略＝true（相容）。
   */
  todayRequired?: boolean
}): WorklogPrompt[] {
  const excluded = new Set(input.excludeDates ?? [])
  const missing = input.missingDates.filter((d) => !excluded.has(d))
  if (input.punchType === "in") {
    return missing.length > 0 ? [{ kind: "daily_overdue", dates: missing, weekStart: null, mustChoose: false }] : []
  }
  const candidates: WorklogPrompt[] = []
  if (missing.length > 0) candidates.push({ kind: "daily_last_chance", dates: missing, weekStart: null, mustChoose: true })
  if (input.weeklyRequired && !input.weeklySubmitted && !input.weeklyCovered) {
    candidates.push(
      isMonday(input.today)
        ? { kind: "weekly_monday", dates: [], weekStart: input.weekStart, mustChoose: false }
        : { kind: "weekly_last_chance", dates: [], weekStart: input.weekStart, mustChoose: true },
    )
  }
  if (input.todayRequired !== false && !input.todayLogged && !excluded.has(input.today)) {
    candidates.push({ kind: "daily_today", dates: [input.today], weekStart: null, mustChoose: false })
  }
  return sortWorklogPrompts(candidates)
}

/** 相容：只要第一個（沒有＝null）。 */
export function pickWorklogPrompt(input: Parameters<typeof pickWorklogPrompts>[0]): WorklogPrompt | null {
  return pickWorklogPrompts(input)[0] ?? null
}

/* ── IO ─────────────────────────────────────────────────────────────── */

/** 模組開關（程式預設開）＋資料表都在。 */
export async function worklogEnabled(tenantId: string): Promise<boolean> {
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`worklog (tenant features): ${error.message}`)
  if (!isWorklogModuleEnabled((data?.features as Record<string, unknown> | null) ?? null)) return false
  return worklogTablesExist()
}

/** 主動通知是否開啟（預設暫停，見 @hr/rules isWorklogNotificationsEnabled）。 */
export async function worklogNotificationsEnabled(tenantId: string): Promise<boolean> {
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`worklog (tenant features): ${error.message}`)
  return isWorklogNotificationsEnabled((data?.features as Record<string, unknown> | null) ?? null)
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
  /** 工作日當天有上班卡。 */
  todayRequired: boolean
  weeklyRequired: boolean
  weeklySubmitted: boolean
  open: OpenInterviewRow[]
}

/**
 * `workDate`：以哪一天當「今天」算（跨午夜下班＝配對上班卡那天）；省略＝租戶時區的今天。
 * 打卡與日誌一律只讀到 workDate 為止，所以 workDate 之後（日曆上的今天）的日子不會變成候選日期。
 */
async function snapshotFor(tenantId: string, employeeId: string, now: Date, workDate?: DateKey): Promise<WorklogSnapshot> {
  const tz = await getTenantTimezone(tenantId)
  const today = workDate ?? todayKey(tz, now)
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
    todayRequired: requiredDates.has(today),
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

/** GET /my/worklog/status（只有 ESS 首頁提醒卡在用；通知暫停中 → 回空狀態，卡片不顯示）。 */
export async function computeWorklogStatus(tenantId: string, employeeId: string, now: Date = new Date()): Promise<WorklogStatus> {
  if (!(await worklogNotificationsEnabled(tenantId)) || !(await worklogEnabled(tenantId))) return disabledWorklogStatus(todayKey(await getTenantTimezone(tenantId), now))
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
 * 打卡後要跳的提示（已排序）。回 `undefined`＝不帶欄位（模組關閉或表不存在）；`[]`＝沒有要提示的。
 * `workDate`＝這張卡所屬的工作日（下班卡＝配對上班卡那天，見 routes/punch.ts）；省略＝今天。
 * 出錯一律丟出，由打卡路由 try/catch 吞掉。
 */
export async function worklogPromptsForPunch(input: {
  tenantId: string
  employeeId: string
  punchType: "in" | "out"
  workDate?: DateKey
  now?: Date
}): Promise<WorklogPrompt[] | undefined> {
  if (!(await worklogNotificationsEnabled(input.tenantId))) return undefined
  if (!(await worklogEnabled(input.tenantId))) return undefined
  const s = await snapshotFor(input.tenantId, input.employeeId, input.now ?? new Date(), input.workDate)
  const covered = coveredByInterviews(s.open)
  return pickWorklogPrompts({
    punchType: input.punchType,
    today: s.today,
    missingDates: s.missingDates,
    todayLogged: s.todayLogged,
    todayRequired: s.todayRequired,
    weekStart: s.weekStart,
    weeklyRequired: s.weeklyRequired,
    weeklySubmitted: s.weeklySubmitted,
    excludeDates: covered.dates,
    weeklyCovered: covered.weeks.has(s.weekStart),
  })
}

/**
 * 日誌專用的下班卡配對上限（2026-12-07 驗收）：往回最多找 24 小時。刻意不共用 punch-guard 的
 * CARRY_OVER_MAX_MS（16 小時，管打卡本身能不能接著打下班卡）——日誌只是要知道這張下班卡算哪一天，
 * 09:00 上班、隔天 01:00 下班這種長班也要算回上班那天。
 */
export const WORKLOG_OUT_PAIR_MAX_MS = 24 * 60 * 60_000

/**
 * 純函式：`outAt` 這張下班卡所屬的工作日。`prior`＝同員工在 (outAt − 24h, outAt) 的 in／out 卡（順序不拘、
 * 不含這張下班卡本身）。最後一張若是上班卡（＝還沒配到下班卡）→ 它那天；最後一張是下班卡、或 24 小時內沒有卡
 * → 下班卡自己那天（工作日當天沒有上班卡 → pickWorklogPrompts 不會產生 daily_today）。
 */
export function pairOutWorkDate(
  prior: ReadonlyArray<{ type: string; punch_at: string }>,
  outAt: Date,
  tz: string,
): DateKey {
  const outMs = outAt.getTime()
  let last: { type: string; ms: number; punch_at: string } | null = null
  for (const r of prior) {
    if (r.type !== "in" && r.type !== "out") continue
    const ms = Date.parse(r.punch_at)
    if (!Number.isFinite(ms) || ms >= outMs || outMs - ms > WORKLOG_OUT_PAIR_MAX_MS) continue
    if (!last || ms > last.ms || (ms === last.ms && r.type === "out")) last = { type: r.type, ms, punch_at: r.punch_at }
  }
  if (last && last.type === "in") return localDateKey(last.punch_at, tz)
  return localDateKey(outAt.toISOString(), tz)
}

/** 查 DB 版：撈 outAt 前 24 小時的 in／out，交給 pairOutWorkDate。查詢失敗丟出（呼叫端吞掉）。 */
export async function worklogOutWorkDate(input: { tenantId: string; employeeId: string; outAt: Date }): Promise<DateKey> {
  const tz = await getTenantTimezone(input.tenantId)
  const { data, error } = await supabaseAdmin
    .from("punch_records")
    .select("type, punch_at")
    .eq("tenant_id", input.tenantId)
    .eq("employee_id", input.employeeId)
    .in("type", ["in", "out"])
    .gte("punch_at", new Date(input.outAt.getTime() - WORKLOG_OUT_PAIR_MAX_MS).toISOString())
    .lt("punch_at", input.outAt.toISOString())
    .order("punch_at", { ascending: true })
  if (error) throw new Error(`worklog (pair out): ${error.message}`)
  return pairOutWorkDate((data ?? []) as Array<{ type: string; punch_at: string }>, input.outAt, tz)
}
