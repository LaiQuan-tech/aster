import { randomUUID } from "node:crypto"
import { activeFixedAllowancesForPeriod, overtimeBaseAllowanceTotal, resolveAnnualLeavePolicy } from "@hr/rules"
import { chunk, fetchAllPages, selectAllPages } from "../lib/select-all-pages.js"
import { columnsExist, tablesExist } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { addDaysKey, diffDaysKey, localDateKey, todayKey } from "../lib/tz.js"
import { writeAuditLog } from "./audit.js"
import { leaveBalancesHavePeriod } from "./annual-leave.js"
import { loadFixedAllowanceRows, periodDateRange, type FixedAllowanceRow } from "./fixed-allowances.js"
import { createPayrollAdjustment, finalizedBlock } from "./payroll-adjustment-create.js"
import { loadRuleConfigFor, salarySelectCols, type SalaryRow } from "./payroll-inputs.js"
import { assertPeriodOpen, findClosedPeriods, shiftPeriod } from "./period-lock.js"
import { applySalaryRaiseRows, loadSalaryRaiseRows, type SalaryRaiseRow } from "./salary-raises.js"

/**
 * 特休到期與未休折現（2026-12-27）。
 *
 * 勞基法 §38 IV、施行細則 §24-1：年度終結或契約終止時沒休完的特休要折發工資；經勞雇雙方協商同意可延到次一年度，
 * 延過的再沒休完就一定要折發，而且用「原年度終結時」的工資算。一日工資：
 *   月薪制 ＝（本薪＋計入加班基數的固定津貼）÷ 30；日薪制＝日薪；時薪制＝時薪 × 每日正常工時。不含全勤獎金。
 *
 * 系統只列名單和試算，**人資逐筆確認才動作**：折現會建一筆 payroll_adjustments，薪資執行時帶入。不通知員工。
 */

/** 到期前幾天開始列。 */
export const EXPIRY_NOTICE_DAYS = 30
/** 折現紀錄已佔位、加減項還沒寫入的寬限；超過＝當時中斷了，可重做。 */
const IN_FLIGHT_MS = 2 * 60_000
/** 折現最遠可以放進幾個月後的薪資（防年份打錯，變成有紀錄卻沒付）。 */
const MAX_MONTHS_AHEAD = 12
const TABLE = "annual_leave_settlements"
const SETTLEMENT_COLS =
  "id, employee_id, balance_id, period_start, period_end, due_date, action, hours, daily_wage, amount, payroll_period, adjustment_id, deferred_balance_id, note, created_at"
/** 手動改金額的欄位（sql/0212）。還沒套用時折現照舊，只是不能改金額。 */
const OVERRIDE_COLS = "calculated_amount, override_reason, overridden_by_emp_id, overridden_at"
export const settlementsHaveOverride = () => columnsExist(TABLE, OVERRIDE_COLS)
const settlementCols = async () => ((await settlementsHaveOverride()) ? `${SETTLEMENT_COLS}, ${OVERRIDE_COLS}` : SETTLEMENT_COLS)
/** 改成低於系統試算時的提醒（不擋）。 */
export const BELOW_STATUTORY_WARNING = "低於系統依勞基法第 38 條算出的金額，請確認"

export type ExpiryAction = "payout" | "defer" | "dismiss"

export class LeaveExpiryError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "LeaveExpiryError"
  }
}

interface BalanceRow {
  id: string
  employee_id: string
  leave_type_id: string
  period_start: string
  period_end: string
  entitled: string | number | null
  used: string | number | null
  deferred: string | number | null
}
interface EmployeeRow {
  id: string
  emp_no: string | null
  name: string
  hire_date: string | null
  terminated_at: string | null
}
interface SettlementRow {
  id: string
  employee_id: string
  balance_id: string
  period_start: string
  period_end: string
  due_date: string
  action: ExpiryAction
  hours: string | number
  daily_wage: string | number | null
  amount: string | number | null
  payroll_period: string | null
  adjustment_id: string | null
  deferred_balance_id: string | null
  note: string | null
  created_at: string
  calculated_amount?: string | number | null
  override_reason?: string | null
  overridden_at?: string | null
}

export interface ExpiryItem {
  balanceId: string
  employeeId: string
  empNo: string | null
  name: string
  periodStart: string
  periodEnd: string
  /** 年度終結日；離職日更早就是離職日。 */
  dueDate: string
  reason: "year_end" | "termination"
  /** 今天已經過了到期日（可以處理）。 */
  expired: boolean
  /** 距到期日幾天；已到期為負數。 */
  daysLeft: number
  remainingHours: number
  /** 其中上一年度延過來的時數（不能再延，用原年度工資算）。 */
  deferredHours: number
  dailyWage: number | null
  amount: number | null
  /** 一日工資怎麼來的；算不出來時是原因。 */
  wageNote: string
  /** 還在簽核中的特休張數；> 0 要先簽完才能處理。 */
  pendingRequests: number
  /** 建議放進哪個月的薪資（還沒發薪鎖定、薪資單沒定稿）。 */
  suggestedPeriod: string
  canDefer: boolean
  /** 不能折現也不能延期的原因：下一年度已手動填了延期時數，再處理會付兩次。null＝可以處理。 */
  blockedReason: string | null
}

export interface SettledItem {
  id: string
  employeeId: string
  empNo: string | null
  name: string
  periodStart: string
  periodEnd: string
  action: ExpiryAction
  hours: number
  amount: number | null
  /** 系統試算的折現金額；null＝當時沒有薪資資料，金額是人工填的。 */
  calculatedAmount: number | null
  /** 人工改金額的原因；null＝沒改過，金額就是系統算的。 */
  overrideReason: string | null
  /** 折現金額低於系統試算（提醒用，不擋）。 */
  belowCalculated: boolean
  /** 可以在這裡改折現金額（已啟用手動改金額，且是折現）。 */
  canEditAmount: boolean
  payrollPeriod: string | null
  note: string | null
  createdAt: string
  /** 處理之後特休時數、延期時數或薪資裡的折現金額又被改過，請核對。 */
  changed: boolean
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? n : 0
}
const round2 = (n: number) => Math.round(n * 100) / 100

/** 到期日：年度終結日；離職日落在這個年度（含最後一天）就是離職日。早於到職日的離職日是上一段任職留下的，不看。 */
export function dueDateOf(
  bucket: { period_start: string; period_end: string },
  employee: { hire_date: string | null; terminated_at: string | null },
): { dueDate: string; reason: ExpiryItem["reason"] } | null {
  const end = employee.terminated_at
  if (end && !(employee.hire_date && end < employee.hire_date)) {
    if (end < bucket.period_start) return null
    if (end <= bucket.period_end) return { dueDate: end, reason: "termination" }
  }
  return { dueDate: bucket.period_end, reason: "year_end" }
}

/** 剩餘時數；延期時數先扣（施行細則 §24-1 II），所以剩下的延期＝延期 − 已用。 */
export function remainingOf(b: Pick<BalanceRow, "entitled" | "used" | "deferred">): { remaining: number; deferred: number } {
  const remaining = Math.max(0, round2(num(b.entitled) + num(b.deferred) - num(b.used)))
  return { remaining, deferred: Math.min(remaining, Math.max(0, round2(num(b.deferred) - num(b.used)))) }
}

/** 折現金額（元，無條件進位，不會低於法定）。延期的部分用原年度的一日工資。 */
export function payoutAmount(input: { remaining: number; deferred: number; dailyWage: number; originDailyWage: number | null; hoursPerDay: number }): number {
  const { remaining, deferred, dailyWage, originDailyWage, hoursPerDay } = input
  const raw = (deferred * (originDailyWage ?? dailyWage) + (remaining - deferred) * dailyWage) / hoursPerDay
  return Math.ceil(Math.round(raw * 10_000) / 10_000)
}

/* ── 一日工資 ───────────────────────────────────────────────────────── */

type AdjustmentRow = { employee_id: string; effective_date: string; prev_salary: unknown; new_salary: unknown }

/**
 * 算一日工資要的資料，一次批次讀齊（2026-12-28；以前每一筆到期各查 2–4 次）：
 * 薪資列、調薪中、調薪歷程、固定津貼。月份各自的套用（調薪中、津貼生效期間）在 dailyWageOf 裡做，和逐筆查的結果相同。
 */
export async function loadWageSource(tenantId: string, targets: ReadonlyArray<{ employeeId: string; date: string }>) {
  const ids = [...new Set(targets.map((t) => t.employeeId))]
  const salaries = new Map<string, SalaryRow>()
  const adjustments = new Map<string, AdjustmentRow[]>()
  const allowances = new Map<string, FixedAllowanceRow[]>()
  if (ids.length === 0) return { salaries, raises: [] as SalaryRaiseRow[], adjustments, allowances }
  const cols = await salarySelectCols()
  const periods = targets.map((t) => t.date.slice(0, 7)).sort()
  const range = { from: periodDateRange(periods[0]!).from, to: periodDateRange(periods.at(-1)!).to }
  const [salaryRows, raises, adjustmentRows, allowanceRows] = await Promise.all([
    Promise.all(
      chunk(ids).map((part) =>
        selectAllPages<SalaryRow>(
          (from, to) => supabaseAdmin.from("salary_structures").select(cols).eq("tenant_id", tenantId).in("employee_id", part).order("id", { ascending: true }).range(from, to),
          "leave-expiry (salary_structures)",
        ),
      ),
    ),
    loadSalaryRaiseRows(tenantId, ids),
    Promise.all(
      chunk(ids).map((part) =>
        selectAllPages<AdjustmentRow>(
          (from, to) =>
            supabaseAdmin
              .from("salary_adjustments")
              .select("employee_id, effective_date, prev_salary, new_salary")
              .eq("tenant_id", tenantId)
              .in("employee_id", part)
              .order("effective_date", { ascending: true })
              .order("created_at", { ascending: true })
              .order("id", { ascending: true })
              .range(from, to),
          "leave-expiry (salary_adjustments)",
        ),
      ),
    ),
    loadFixedAllowanceRows(tenantId, ids, range),
  ])
  const group = <T extends { employee_id: string }>(out: Map<string, T[]>, rows: T[]) => {
    for (const r of rows) {
      const list = out.get(r.employee_id)
      if (list) list.push(r)
      else out.set(r.employee_id, [r])
    }
  }
  for (const r of salaryRows.flat()) salaries.set(r.employee_id, r)
  group(adjustments, adjustmentRows.flat())
  group(allowances, allowanceRows)
  return { salaries, raises, adjustments, allowances }
}
export type WageSource = Awaited<ReturnType<typeof loadWageSource>>

/** 某員工在 date（到期日）的一日工資；純函式，資料由 loadWageSource 批次讀好。 */
export function dailyWageOf(source: WageSource, employeeId: string, date: string, hoursPerDay: number, rules: Awaited<ReturnType<typeof loadRuleConfigFor>>["rules"]): { wage: number | null; note: string } {
  const period = date.slice(0, 7)
  const stored = source.salaries.get(employeeId)
  if (!stored) return { wage: null, note: "還沒有薪資資料" }
  const effective = new Map([[employeeId, stored]])
  const raises = source.raises.filter((r) => r.employee_id === employeeId)
  applySalaryRaiseRows(raises, period, effective, rules)
  const row = effective.get(employeeId)!
  const fmt = (n: number) => n.toLocaleString("zh-TW", { maximumFractionDigits: 2 })

  // 到期後才生效的調薪不算。先找到期日之後第一筆調薪的「原本薪」，沒有就用到期日以前最近一筆的「新本薪」。
  const history = source.adjustments.get(employeeId) ?? []
  const after = history.find((h) => h.effective_date > date)
  const before = history.filter((h) => h.effective_date <= date).at(-1)
  const past = after ? num(after.prev_salary) || num(before?.new_salary) : 0
  const check = !after || num(after.prev_salary) > 0 ? "" : past > 0 ? `；依 ${before!.effective_date} 的調薪紀錄推算，請核對` : "；到期後有調薪，這裡用的是現在的薪資，請核對"

  if (row.method === "hourly") {
    const hourly = num(row.hourly_wage)
    return hourly > 0
      ? { wage: hourly * hoursPerDay, note: `時薪 ${fmt(hourly)} × ${hoursPerDay} 小時${after ? "；到期後有調薪，這裡用的是現在的時薪，請核對" : ""}` }
      : { wage: null, note: "還沒填時薪" }
  }
  if (row.method === "by_attendance_days") {
    const daily = num(row.daily_wage)
    return daily > 0 ? { wage: daily, note: `日薪 ${fmt(daily)}${after ? "；到期後有調薪，這裡用的是現在的日薪，請核對" : ""}` } : { wage: null, note: "還沒填日薪" }
  }
  let base = past > 0 ? past : num(row.base_salary)
  // 調薪中（還沒按完成）整個月都套新本薪；生效日在到期日之後就用舊本薪，和完成後算出來的一樣。
  const raise = row.salary_raise
  if (past <= 0 && raise && raise.mode !== "revert" && raise.prev_base > 0) {
    if ((raises.find((r) => r.id === raise.raise_id)?.effective_on ?? "") > date) base = raise.prev_base
  }
  if (base <= 0) return { wage: null, note: "還沒填本薪" }
  const allowances = overtimeBaseAllowanceTotal(activeFixedAllowancesForPeriod(source.allowances.get(employeeId) ?? [], period))
  return {
    wage: (base + allowances) / 30,
    note: (allowances > 0 ? `（本薪 ${fmt(base)} ＋ 固定津貼 ${fmt(allowances)}）÷ 30` : `本薪 ${fmt(base)} ÷ 30`) + check,
  }
}

/* ── 讀取 ───────────────────────────────────────────────────────────── */

async function annualLeaveTypeId(tenantId: string, today: string) {
  const { rules } = await loadRuleConfigFor(tenantId, today.slice(0, 7))
  const { data, error } = await supabaseAdmin
    .from("leave_types")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("code", resolveAnnualLeavePolicy(rules).typeCode)
    .maybeSingle()
  if (error) throw new Error(`leave-expiry (leave type): ${error.message}`)
  return { rules, leaveTypeId: (data as { id: string } | null)?.id ?? null }
}

/** 折現紀錄是否還有效：對應的薪資加減項被刪掉就不算處理過。`processing`＝正在寫入。`amount`＝薪資裡現在的金額。 */
interface SettlementState {
  status: "live" | "void" | "processing"
  amount?: number
}
async function settlementStates(tenantId: string, rows: SettlementRow[]): Promise<Map<string, SettlementState>> {
  const out = new Map<string, SettlementState>()
  const ids = rows.flatMap((r) => (r.action === "payout" && r.adjustment_id ? [r.adjustment_id] : []))
  const adjustments = new Map<string, { deleted_at: string | null; amount: unknown }>()
  const pages = await Promise.all(
    chunk(ids).map((part) => supabaseAdmin.from("payroll_adjustments").select("id, deleted_at, amount").eq("tenant_id", tenantId).in("id", part)),
  )
  for (const { data, error } of pages) {
    if (error) throw new Error(`leave-expiry (payroll_adjustments): ${error.message}`)
    for (const a of (data ?? []) as Array<{ id: string; deleted_at: string | null; amount: unknown }>) adjustments.set(a.id, a)
  }
  for (const r of rows) {
    const adjustment = adjustments.get(r.adjustment_id ?? "")
    if (r.action !== "payout") out.set(r.id, { status: "live" })
    else if (adjustment) out.set(r.id, { status: adjustment.deleted_at ? "void" : "live", amount: num(adjustment.amount) })
    else out.set(r.id, { status: Date.now() - new Date(r.created_at).getTime() < IN_FLIGHT_MS ? "processing" : "void" })
  }
  return out
}

async function loadCore(tenantId: string) {
  const tz = await getTenantTimezone(tenantId)
  const today = todayKey(tz)
  const { rules, leaveTypeId } = await annualLeaveTypeId(tenantId, today)
  const base = { tz, today, rules, leaveTypeId, balances: [] as BalanceRow[], employees: new Map<string, EmployeeRow>(), settlements: [] as SettlementRow[], states: new Map<string, SettlementState>() }
  if (!leaveTypeId || !(await leaveBalancesHavePeriod())) return base
  const cols = await settlementCols()

  const [balances, employees, settlements] = await Promise.all([
    fetchAllPages<BalanceRow>(
      (from, to) =>
        supabaseAdmin
          .from("leave_balances")
          .select("id, employee_id, leave_type_id, period_start, period_end, entitled, used, deferred")
          .eq("tenant_id", tenantId)
          .eq("leave_type_id", leaveTypeId)
          .order("id", { ascending: true })
          .range(from, to),
      "leave-expiry balances",
    ),
    fetchAllPages<EmployeeRow>(
      (from, to) =>
        supabaseAdmin.from("employees").select("id, emp_no, name, hire_date, terminated_at").eq("tenant_id", tenantId).order("id", { ascending: true }).range(from, to),
      "leave-expiry employees",
    ),
    fetchAllPages<SettlementRow>(
      (from, to) =>
        supabaseAdmin.from(TABLE).select(cols).eq("tenant_id", tenantId).is("cancelled_at", null).order("id", { ascending: true }).range(from, to),
      "leave-expiry settlements",
    ),
  ])
  for (const [part, res] of [["balances", balances], ["employees", employees], ["settlements", settlements]] as const) {
    if (res.error) throw new Error(`leave-expiry (${part}): ${res.error.message}`)
  }
  base.balances = (balances.data ?? []).filter((b) => b.period_start && b.period_end)
  base.employees = new Map((employees.data ?? []).map((e) => [e.id, e]))
  base.settlements = settlements.data ?? []
  base.states = await settlementStates(tenantId, base.settlements)
  return base
}
type Core = Awaited<ReturnType<typeof loadCore>>

interface OpenBucket {
  balance: BalanceRow
  employee: EmployeeRow
  dueDate: string
  reason: ExpiryItem["reason"]
  remaining: number
  deferred: number
}

/** 還有效（含寫入中）的處理紀錄。 */
const activeSettlement = (core: Core, balanceId: string) => core.settlements.find((s) => s.balance_id === balanceId && core.states.get(s.id)?.status !== "void")

/** 下一年度的餘額桶。 */
const nextBucketOf = (core: Core, b: BalanceRow) =>
  core.balances.find((n) => n.employee_id === b.employee_id && n.period_start === addDaysKey(b.period_end, 1))

/** 30 天內到期或已到期、還有剩餘、還沒處理的餘額桶。 */
function openBuckets(core: Core): OpenBucket[] {
  const settled = new Set(core.settlements.filter((s) => core.states.get(s.id)?.status !== "void").map((s) => s.balance_id))
  const limit = addDaysKey(core.today, EXPIRY_NOTICE_DAYS)
  return core.balances.flatMap((balance) => {
    const employee = core.employees.get(balance.employee_id)
    if (!employee || settled.has(balance.id)) return []
    const due = dueDateOf(balance, employee)
    const { remaining, deferred } = remainingOf(balance)
    return due && due.dueDate <= limit && remaining > 0 ? [{ balance, employee, ...due, remaining, deferred }] : []
  })
}

/** 首頁待處理：已到期沒處理、30 天內到期的筆數。 */
export async function countLeaveExpiry(tenantId: string, employeeIds: ReadonlySet<string> | null): Promise<{ expired: number; upcoming: number }> {
  if (!(await tablesExist(TABLE))) return { expired: 0, upcoming: 0 }
  const core = await loadCore(tenantId)
  const rows = openBuckets(core).filter((r) => !employeeIds || employeeIds.has(r.employee.id))
  const expired = rows.filter((r) => r.dueDate < core.today).length
  return { expired, upcoming: rows.length - expired }
}

async function toItems(tenantId: string, core: Core, rows: OpenBucket[]): Promise<ExpiryItem[]> {
  if (rows.length === 0) return []
  const hoursPerDay = core.rules.payroll.dailyRegularHours
  const current = core.today.slice(0, 7)
  const last = rows.reduce((max, r) => (r.dueDate.slice(0, 7) > max ? r.dueDate.slice(0, 7) : max), current)
  const horizon = shiftPeriod(last, 12)
  const [pending, closed, finalized, wages] = await Promise.all([
    selectAllPages<{ employee_id: string; start_at: string }>(
      (from, to) =>
        supabaseAdmin
          .from("leave_requests")
          .select("employee_id, start_at")
          .eq("tenant_id", tenantId)
          .eq("leave_type_id", core.leaveTypeId!)
          .eq("status", "pending")
          .is("deleted_at", null)
          .order("id", { ascending: true })
          .range(from, to),
      "leave-expiry (pending requests)",
    ),
    findClosedPeriods(tenantId, { ranges: [{ from: current, to: horizon }] }),
    selectAllPages<{ employee_id: string; period: string }>(
      (from, to) =>
        supabaseAdmin
          .from("payslips")
          .select("employee_id, period")
          .eq("tenant_id", tenantId)
          .eq("status", "finalized")
          .gte("period", current)
          .order("id", { ascending: true })
          .range(from, to),
      "leave-expiry (payslips)",
    ),
    loadWageSource(tenantId, rows.map((r) => ({ employeeId: r.employee.id, date: r.dueDate }))),
  ])
  const pendingDays = pending.map((r) => ({ id: r.employee_id, day: localDateKey(r.start_at, core.tz) }))
  const done = new Set(finalized.map((r) => `${r.employee_id}|${r.period}`))

  return rows.map(({ balance, employee, dueDate, reason, remaining, deferred }) => {
    const { wage, note } = dailyWageOf(wages, employee.id, dueDate, hoursPerDay, core.rules)
    const origin = core.settlements.find((s) => s.action === "defer" && s.deferred_balance_id === balance.id)
    const originDailyWage = origin && num(origin.daily_wage) > 0 ? num(origin.daily_wage) : null
    const next = nextBucketOf(core, balance)
    const manualDeferred = next && num(next.deferred) > 0 && !core.settlements.some((s) => s.action === "defer" && s.deferred_balance_id === next.id)
    const nextOpen = !next || (!activeSettlement(core, next.id) && (dueDateOf(next, employee)?.dueDate ?? "") >= core.today)
    let suggestedPeriod = dueDate.slice(0, 7) > current ? dueDate.slice(0, 7) : current
    while (suggestedPeriod < horizon && (closed.includes(suggestedPeriod) || done.has(`${employee.id}|${suggestedPeriod}`))) suggestedPeriod = shiftPeriod(suggestedPeriod, 1)
    return {
      balanceId: balance.id,
      employeeId: employee.id,
      empNo: employee.emp_no,
      name: employee.name,
      periodStart: balance.period_start,
      periodEnd: balance.period_end,
      dueDate,
      reason,
      expired: dueDate < core.today,
      daysLeft: diffDaysKey(core.today, dueDate),
      remainingHours: remaining,
      deferredHours: deferred,
      dailyWage: wage === null ? null : round2(wage),
      amount: wage === null ? null : payoutAmount({ remaining, deferred, dailyWage: wage, originDailyWage, hoursPerDay }),
      wageNote: deferred > 0 && originDailyWage !== null ? `${note}；延期的部分用原年度一日工資 ${round2(originDailyWage)}` : note,
      pendingRequests: pendingDays.filter((p) => p.id === employee.id && p.day >= balance.period_start && p.day <= balance.period_end).length,
      suggestedPeriod,
      canDefer: reason === "year_end" && deferred === 0 && wage !== null && nextOpen,
      blockedReason: manualDeferred
        ? `下一年度已經手動填了延期 ${num(next.deferred)} 小時。如果就是這一筆，請選「不用折現」；如果不是，請先把下一年度的延期改回 0`
        : null,
    }
  })
}

export async function listLeaveExpiry(tenantId: string): Promise<{ today: string; dailyRegularHours: number; amountEditable: boolean; items: ExpiryItem[]; settled: SettledItem[] }> {
  await assertTable()
  const core = await loadCore(tenantId)
  const items = await toItems(tenantId, core, openBuckets(core))
  items.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || (a.empNo ?? "").localeCompare(b.empNo ?? ""))
  const balanceById = new Map(core.balances.map((b) => [b.id, b]))
  const canOverride = await settlementsHaveOverride()
  const settled = core.settlements
    .filter((s) => core.states.get(s.id)?.status === "live")
    .map((s): SettledItem => {
      const employee = core.employees.get(s.employee_id)
      const balance = balanceById.get(s.balance_id)
      const target = s.action === "defer" ? balanceById.get(s.deferred_balance_id ?? "") : undefined
      const changed =
        s.action !== "dismiss" &&
        ((!!balance && remainingOf(balance).remaining !== num(s.hours)) ||
          (s.action === "payout" && core.states.get(s.id)?.amount !== num(s.amount)) ||
          (s.action === "defer" && num(target?.deferred) !== num(s.hours)))
      return {
        id: s.id,
        employeeId: s.employee_id,
        empNo: employee?.emp_no ?? null,
        name: employee?.name ?? "",
        periodStart: s.period_start,
        periodEnd: s.period_end,
        action: s.action,
        hours: num(s.hours),
        amount: s.amount === null ? null : num(s.amount),
        ...overrideView(s),
        canEditAmount: canOverride && s.action === "payout" && !!s.adjustment_id,
        payrollPeriod: s.payroll_period,
        note: s.note,
        createdAt: s.created_at,
        changed,
      }
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return { today: core.today, dailyRegularHours: core.rules.payroll.dailyRegularHours, amountEditable: canOverride, items, settled }
}

/** 系統數字與手改原因。舊資料（兩欄都空）＝沒改過，系統數字就是 amount。 */
function overrideView(s: SettlementRow): Pick<SettledItem, "calculatedAmount" | "overrideReason" | "belowCalculated"> {
  const reason = s.override_reason?.trim() || null
  const amount = s.amount === null ? null : num(s.amount)
  const calculated = s.calculated_amount != null ? num(s.calculated_amount) : reason ? null : amount
  return { calculatedAmount: s.action === "payout" ? calculated : null, overrideReason: reason, belowCalculated: s.action === "payout" && amount !== null && calculated !== null && amount < calculated }
}

async function assertTable() {
  if (!(await tablesExist(TABLE))) throw new LeaveExpiryError(409, "migration_required", "特休到期處理尚未啟用（資料庫更新 0204 未套用）")
}

/* ── 處理 ───────────────────────────────────────────────────────────── */

export interface SettleInput {
  tenantId: string
  balanceId: string
  action: ExpiryAction
  /** 畫面上看到的剩餘時數與金額；和現在算出來的不同就擋下，避免確認到舊數字。 */
  expectedHours: number
  expectedAmount: number | null
  /** 人資改成的折現金額（和系統試算不同才算手改）；沒有薪資資料時用它人工填。expectedAmount 仍是畫面上的系統數字。 */
  overrideAmount?: number | null
  /** 改金額的原因（手改時必填）。 */
  overrideReason?: string | null
  payrollPeriod?: string
  note?: string | null
  actorEmpId: string | null
}

async function cancelRow(tenantId: string, id: string, actorEmpId: string | null): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({ cancelled_at: new Date().toISOString(), cancelled_by_emp_id: actorEmpId })
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .is("cancelled_at", null)
    .select("id")
  if (error) throw new Error(`leave-expiry (cancel): ${error.message}`)
  return ((data ?? []) as unknown[]).length > 0
}

/** 收回寫到一半的折現加減項。true＝確定薪資裡沒有這筆；false＝已被定稿帶走，紀錄要留著。查詢或刪除失敗會丟錯（紀錄同樣留著）。 */
async function retractAdjustment(tenantId: string, adjustmentId: string, employeeId: string, period: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.from("payroll_adjustments").select("id").eq("tenant_id", tenantId).eq("id", adjustmentId).is("deleted_at", null).maybeSingle()
  if (error) throw new Error(`leave-expiry (retract read ${adjustmentId}): ${error.message}`)
  if (!data) return true
  if (await finalizedBlock(tenantId, employeeId, period)) return false
  const now = new Date().toISOString()
  const { error: delErr } = await supabaseAdmin.from("payroll_adjustments").update({ deleted_at: now, updated_at: now }).eq("tenant_id", tenantId).eq("id", adjustmentId)
  if (delErr) throw new Error(`leave-expiry (retract ${adjustmentId}): ${delErr.message}`)
  return true
}

/** 樂觀鎖改延期時數：讀到的值沒變才寫。回傳成功與否。 */
async function addDeferred(tenantId: string, balanceId: string, delta: number): Promise<"ok" | "conflict" | "in_use"> {
  const { data, error } = await supabaseAdmin.from("leave_balances").select("id, entitled, used, deferred").eq("tenant_id", tenantId).eq("id", balanceId).maybeSingle()
  if (error) throw new Error(`leave-expiry (deferred read): ${error.message}`)
  if (!data) return "conflict"
  const row = data as Pick<BalanceRow, "entitled" | "used" | "deferred">
  // 收回時下一年度的延期可能已被手動改少：最多收到 0。
  const next = Math.max(0, round2(num(row.deferred) + delta))
  if (delta < 0 && num(row.entitled) + next < num(row.used)) return "in_use"
  const { data: updated, error: upErr } = await supabaseAdmin
    .from("leave_balances")
    .update({ deferred: next, updated_at: new Date().toISOString() })
    .eq("tenant_id", tenantId)
    .eq("id", balanceId)
    .eq("deferred", row.deferred as number)
    .eq("used", row.used as number)
    .select("id")
  if (upErr) {
    // 寫成功但回應斷線：讀回來確認，免得時數加了、紀錄卻作廢。
    const { data: check } = await supabaseAdmin.from("leave_balances").select("deferred").eq("tenant_id", tenantId).eq("id", balanceId).maybeSingle()
    if (check && num((check as { deferred: unknown }).deferred) === next && next !== num(row.deferred)) return "ok"
    throw new Error(`leave-expiry (deferred write): ${upErr.message}`)
  }
  return ((updated ?? []) as unknown[]).length > 0 ? "ok" : "conflict"
}

const conflict = () => new LeaveExpiryError(409, "conflict", "這筆特休剛被其他人修改，請重新整理後再試")

export async function settleLeaveExpiry(input: SettleInput): Promise<{ id: string; warnings: string[]; payslipStale: boolean }> {
  await assertTable()
  const { tenantId, balanceId, action, actorEmpId } = input
  const note = input.note?.trim() || null
  if (action === "dismiss" && !note) throw new LeaveExpiryError(400, "note_required", "請寫明不用折現的原因")

  const core = await loadCore(tenantId)
  const existing = core.settlements.find((s) => s.balance_id === balanceId)
  if (existing && core.states.get(existing.id)?.status !== "void") throw new LeaveExpiryError(409, "already_settled", "這筆特休已經處理過了，請重新整理")
  const bucket = openBuckets(core).find((b) => b.balance.id === balanceId)
  if (!bucket) throw new LeaveExpiryError(404, "not_found", "找不到這筆到期特休，可能已經休完或處理過，請重新整理")
  const [item] = await toItems(tenantId, core, [bucket])
  if (!item!.expired) throw new LeaveExpiryError(409, "not_expired", `${item!.dueDate} 才到期，到期後才能處理`)
  if (item!.pendingRequests > 0) throw new LeaveExpiryError(409, "pending_requests", "還有簽核中的特休假單，請先簽完再處理")
  if (action !== "dismiss" && item!.blockedReason) throw new LeaveExpiryError(409, "manual_deferred", item!.blockedReason)
  if (item!.remainingHours !== input.expectedHours || (action === "payout" && item!.amount !== input.expectedAmount)) {
    throw new LeaveExpiryError(409, "changed", "剩餘時數或金額剛剛變了，請重新整理後再確認")
  }

  const row: Record<string, unknown> = {
    tenant_id: tenantId,
    employee_id: item!.employeeId,
    balance_id: balanceId,
    period_start: item!.periodStart,
    period_end: item!.periodEnd,
    due_date: item!.dueDate,
    action,
    hours: item!.remainingHours,
    daily_wage: item!.dailyWage,
    note,
    created_by_emp_id: actorEmpId,
  }
  let nextBalanceId: string | null = null
  const adjustmentId = randomUUID()
  // 手改：有填金額、且和系統試算不同（系統算不出來時填的任何金額都算）。
  const manual = action === "payout" && input.overrideAmount != null && input.overrideAmount !== item!.amount
  const overrideReason = manual ? input.overrideReason?.trim() || null : null
  const finalAmount = manual ? input.overrideAmount! : item!.amount
  const hasOverrideCols = await settlementsHaveOverride()
  if (action === "payout") {
    if (manual && !hasOverrideCols) throw new LeaveExpiryError(409, "migration_required", "手動改折現金額尚未啟用（資料庫更新 0212 未套用），目前只能用系統試算的金額")
    if (manual && !overrideReason) throw new LeaveExpiryError(400, "override_reason_required", "改了折現金額，請寫明原因")
    if (finalAmount === null) throw new LeaveExpiryError(409, "wage_missing", `算不出一日工資：${item!.wageNote}。請先到員工資料補上，或直接填折現金額與原因`)
    if (!input.payrollPeriod) throw new LeaveExpiryError(400, "period_required", "請選擇放進哪個月的薪資")
    if (input.payrollPeriod < item!.dueDate.slice(0, 7)) throw new LeaveExpiryError(400, "invalid_period", "薪資月份不能早於特休到期的月份")
    if (input.payrollPeriod > shiftPeriod(item!.suggestedPeriod, MAX_MONTHS_AHEAD)) throw new LeaveExpiryError(400, "invalid_period", `薪資月份最多選到 ${MAX_MONTHS_AHEAD} 個月後，請確認年份`)
    await assertPeriodOpen(tenantId, input.payrollPeriod)
    Object.assign(row, { amount: finalAmount, payroll_period: input.payrollPeriod, adjustment_id: adjustmentId })
    if (hasOverrideCols) {
      Object.assign(row, { calculated_amount: item!.amount, override_reason: overrideReason }, manual ? { overridden_by_emp_id: actorEmpId, overridden_at: new Date().toISOString() } : {})
    }
  } else if (action === "defer") {
    const next = nextBucketOf(core, bucket.balance)
    if (!item!.canDefer) {
      const why =
        item!.reason === "termination"
          ? "已離職，不能延到下一年度"
          : item!.deferredHours > 0
            ? "這筆已經延過一次，依法要折發工資"
            : item!.dailyWage === null
              ? `要先記下原年度的一日工資才能延期：${item!.wageNote}`
              : "下一年度也已經到期或處理過，不能再延過去"
      throw new LeaveExpiryError(409, "cannot_defer", why)
    }
    if (!next) throw new LeaveExpiryError(409, "next_period_missing", "下一年度的特休還沒發放，暫時不能延期")
    nextBalanceId = next.id
    row.deferred_balance_id = nextBalanceId
  }

  // 失效的舊紀錄（薪資加減項被刪掉）先作廢，再佔位；唯一索引擋同時按兩次。
  if (existing) await cancelRow(tenantId, existing.id, actorEmpId)
  const { data: created, error: insErr } = await supabaseAdmin.from(TABLE).insert(row).select("id").single()
  if (insErr?.code === "23505") throw new LeaveExpiryError(409, "already_settled", "這筆特休已經處理過了，請重新整理")
  if (insErr || !created) throw new Error(`leave-expiry (insert): ${insErr?.message}`)
  const id = (created as { id: string }).id

  let warnings: string[] = []
  let payslipStale = false
  try {
    if (action === "payout") {
      const days = Math.round((item!.remainingHours / core.rules.payroll.dailyRegularHours) * 100) / 100
      const result = await createPayrollAdjustment({
        id: adjustmentId,
        tenantId,
        employeeId: item!.employeeId,
        period: input.payrollPeriod!,
        label: `特休未休折現 ${days} 日（${item!.periodStart}～${item!.dueDate}）`,
        amount: finalAmount!,
        taxable: true,
        relatedPeriod: null,
        note: manual ? [note, overrideNote(item!.amount, overrideReason!)].filter(Boolean).join("；") : note,
        actorEmpId,
        context: "POST /leave-expiry — 特休未休折現",
      })
      if (!result.ok) throw new LeaveExpiryError(result.status, result.body.error, result.body.message ?? "沒有放進薪資")
      warnings = [...(manual && item!.amount !== null && finalAmount! < item!.amount ? [BELOW_STATUTORY_WARNING] : []), ...result.warnings]
      payslipStale = result.payslip.stale
    } else if (action === "defer") {
      if ((await addDeferred(tenantId, nextBalanceId!, item!.remainingHours)) !== "ok") throw conflict()
    }
  } catch (err) {
    // 加減項可能已經寫進去、只是後面的查詢失敗：先收回，收得回來才作廢紀錄，否則重做會付兩次。
    if (action !== "payout" || (await retractAdjustment(tenantId, adjustmentId, item!.employeeId, input.payrollPeriod!))) await cancelRow(tenantId, id, actorEmpId)
    throw err
  }
  await writeAuditLog({ tenantId, tableName: TABLE, recordId: id, action: "INSERT", newRow: row, actorEmpId, context: "POST /leave-expiry — 特休到期處理" })
  return { id, warnings, payslipStale }
}

const fmtMoney = (n: number) => n.toLocaleString("zh-TW", { maximumFractionDigits: 2 })
/** 寫在薪資加減項備註裡，讓薪資頁也看得出這個數字是人改的。 */
const overrideNote = (calculated: number | null, reason: string) =>
  `人工調整金額（系統試算 ${calculated === null ? "無，沒有薪資資料" : `${fmtMoney(calculated)} 元`}）：${reason}`

export interface AmendInput {
  tenantId: string
  id: string
  /** 改成多少；null＝還原成系統試算的金額。 */
  amount: number | null
  reason?: string | null
  actorEmpId: string | null
}

/**
 * 處理之後再改折現金額（或還原成系統數字）：同時改薪資裡那筆加減項。
 * 薪資月份已發薪鎖定、薪資單已定稿就不能改（沿用薪資加減項的鎖）。系統試算的數字留在 calculated_amount，不會被蓋掉。
 */
export async function amendLeaveSettlementAmount(input: AmendInput): Promise<{ id: string; amount: number; calculatedAmount: number | null; warnings: string[] }> {
  await assertTable()
  const { tenantId, id, actorEmpId } = input
  if (!(await settlementsHaveOverride())) throw new LeaveExpiryError(409, "migration_required", "手動改折現金額尚未啟用（資料庫更新 0212 未套用）")
  const { data, error } = await supabaseAdmin.from(TABLE).select(await settlementCols()).eq("tenant_id", tenantId).eq("id", id).is("cancelled_at", null).maybeSingle()
  if (error) throw new Error(`leave-expiry (amend read): ${error.message}`)
  const row = data as unknown as SettlementRow | null
  if (!row) throw new LeaveExpiryError(404, "not_found", "找不到這筆紀錄，可能已經取消，請重新整理")
  if (row.action !== "payout" || !row.adjustment_id || !row.payroll_period) throw new LeaveExpiryError(409, "not_payout", "只有折現的紀錄可以改金額")
  const { calculatedAmount } = overrideView(row)
  const reason = input.reason?.trim() || null
  const restoring = input.amount === null || input.amount === calculatedAmount
  if (input.amount === null && calculatedAmount === null) throw new LeaveExpiryError(409, "no_calculated_amount", "這筆當時沒有薪資資料，系統沒有算出金額，無法還原；請直接填金額")
  if (!restoring && !reason) throw new LeaveExpiryError(400, "override_reason_required", "改了折現金額，請寫明原因")
  const amount = restoring ? calculatedAmount! : input.amount!
  const before = num(row.amount)

  await assertPeriodOpen(tenantId, row.payroll_period)
  const blocked = await finalizedBlock(tenantId, row.employee_id, row.payroll_period)
  if (blocked) throw new LeaveExpiryError(409, blocked.error, `${row.payroll_period} 的薪資單已定稿，不能再改金額；要更正請在下個月用薪資加減項調整`)

  // 先讀薪資裡這筆加減項現在的金額與備註：萬一要回復（剛好被定稿），回復成「讀到的現值」，不是折現紀錄上的數字——
  // 薪資頁可能另外改過這筆，兩邊不一定一樣。
  const { data: currentAdj, error: curErr } = await supabaseAdmin.from("payroll_adjustments").select("id, amount, note").eq("tenant_id", tenantId).eq("id", row.adjustment_id).is("deleted_at", null).maybeSingle()
  if (curErr) throw new Error(`leave-expiry (amend adjustment read): ${curErr.message}`)
  if (!currentAdj) throw new LeaveExpiryError(409, "adjustment_missing", "薪資裡的這筆折現已經被刪掉了，請重新整理後重新處理")
  const prior = currentAdj as { amount: unknown; note: string | null }
  const setAdjustment = (value: number, note: string | null) =>
    supabaseAdmin.from("payroll_adjustments").update({ amount: value, note, updated_at: new Date().toISOString() }).eq("tenant_id", tenantId).eq("id", row.adjustment_id!).is("deleted_at", null).select("id")
  const adjNote = (r: string | null, calc: number | null) => [row.note, r ? overrideNote(calc, r) : null].filter(Boolean).join("；") || null
  const { data: changed, error: adjErr } = await setAdjustment(amount, adjNote(restoring ? null : reason, calculatedAmount))
  if (adjErr) throw new Error(`leave-expiry (amend adjustment): ${adjErr.message}`)
  if (((changed ?? []) as unknown[]).length === 0) throw new LeaveExpiryError(409, "adjustment_missing", "薪資裡的這筆折現已經被刪掉了，請重新整理後重新處理")
  // 改的同時剛好被定稿 → 改回去，不留下「薪資單定稿了、數字卻又變了」。
  const late = await finalizedBlock(tenantId, row.employee_id, row.payroll_period)
  if (late) {
    const { error: backErr } = await setAdjustment(num(prior.amount), prior.note ?? null)
    if (backErr) throw new Error(`leave-expiry (amend revert ${row.adjustment_id}): ${backErr.message}`)
    throw new LeaveExpiryError(409, late.error, late.message)
  }
  const patch = {
    amount,
    calculated_amount: calculatedAmount,
    override_reason: restoring ? null : reason,
    overridden_by_emp_id: actorEmpId,
    overridden_at: new Date().toISOString(),
  }
  const { error: upErr } = await supabaseAdmin.from(TABLE).update(patch).eq("tenant_id", tenantId).eq("id", id).is("cancelled_at", null)
  if (upErr) throw new Error(`leave-expiry (amend): ${upErr.message}`)
  await writeAuditLog({
    tenantId,
    tableName: TABLE,
    recordId: id,
    action: "UPDATE",
    oldRow: { amount: before, calculated_amount: calculatedAmount, override_reason: row.override_reason ?? null },
    newRow: patch,
    actorEmpId,
    context: restoring ? "PATCH /leave-expiry/settlements — 折現金額還原成系統試算" : "PATCH /leave-expiry/settlements — 人工修改折現金額",
  })
  return { id, amount, calculatedAmount, warnings: calculatedAmount !== null && amount < calculatedAmount ? [BELOW_STATUTORY_WARNING] : [] }
}

/** 取消處理：折現 → 刪掉那筆薪資加減項（已定稿或已發薪不行）；延期 → 收回加到下一年度的時數（已用掉不行）。 */
export async function undoLeaveSettlement(tenantId: string, id: string, actorEmpId: string | null): Promise<void> {
  await assertTable()
  const { data, error } = await supabaseAdmin.from(TABLE).select(SETTLEMENT_COLS).eq("tenant_id", tenantId).eq("id", id).is("cancelled_at", null).maybeSingle()
  if (error) throw new Error(`leave-expiry (undo read): ${error.message}`)
  if (!data) throw new LeaveExpiryError(404, "not_found", "找不到這筆紀錄，可能已經取消，請重新整理")
  const row = data as unknown as SettlementRow
  if (row.action === "payout" && row.adjustment_id) {
    await assertPeriodOpen(tenantId, row.payroll_period!)
    const blocked = await finalizedBlock(tenantId, row.employee_id, row.payroll_period!)
    if (blocked) throw new LeaveExpiryError(409, blocked.error, `${row.payroll_period} 的薪資單已定稿，不能取消；要更正請在下個月用薪資加減項調整`)
    const now = new Date().toISOString()
    const setDeleted = (deleted_at: string | null) =>
      supabaseAdmin.from("payroll_adjustments").update({ deleted_at, updated_at: new Date().toISOString() }).eq("tenant_id", tenantId).eq("id", row.adjustment_id!)
    const { error: delErr } = await setDeleted(now).is("deleted_at", null)
    if (delErr) throw new Error(`leave-expiry (undo adjustment): ${delErr.message}`)
    // 刪除時剛好被定稿 → 還原，不留下「薪資單有、紀錄沒有」。
    const late = await finalizedBlock(tenantId, row.employee_id, row.payroll_period!)
    if (late) {
      const { error: backErr } = await setDeleted(null).eq("deleted_at", now)
      if (backErr) throw new Error(`leave-expiry (undo revert ${row.adjustment_id}): ${backErr.message}`)
      throw new LeaveExpiryError(409, late.error, late.message)
    }
  } else if (row.action === "defer" && row.deferred_balance_id) {
    // 下一年度已經處理過（折現或再處理）就不能收回。
    const core = await loadCore(tenantId)
    if (activeSettlement(core, row.deferred_balance_id)) throw new LeaveExpiryError(409, "in_use", "下一年度的特休已經處理過，請先取消那一筆")
    // 先作廢紀錄再收回時數：同時按兩次只有一個會成功，時數不會扣兩次。
    if (!(await cancelRow(tenantId, id, actorEmpId))) throw conflict()
    const result = await addDeferred(tenantId, row.deferred_balance_id, -num(row.hours)).catch(() => "conflict" as const)
    if (result !== "ok") {
      const { error: backErr } = await supabaseAdmin.from(TABLE).update({ cancelled_at: null, cancelled_by_emp_id: null }).eq("tenant_id", tenantId).eq("id", id)
      if (backErr) throw new Error(`leave-expiry (undo revert ${id}): ${backErr.message}`)
      throw result === "in_use" ? new LeaveExpiryError(409, "in_use", "延過去的特休已經休掉了，不能收回") : conflict()
    }
    return
  }
  await cancelRow(tenantId, id, actorEmpId)
}
