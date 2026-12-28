import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingColumnError, isMissingTableError } from "../lib/schema-compat.js"
import { monthRangeKeys } from "../lib/tz.js"

/**
 * 季獎金 → 當月薪資（2026-12-27 業主政策：專案分潤在每一季獎金結算時，
 * 撥款到員工的當月薪資當中——不是獨立給付、不是另外開匯款單）。
 *
 * 接法：獎金批次走完 HR 送審 → 老闆核准後，HR 按「發放」（payRun）當下，
 * 把本批每位員工在每個專案的金額寫成一筆薪資加減項（payroll_adjustments，
 * 課稅、進應發），薪資執行時自動併進該月薪資單，明細逐列看得到
 * 「專案獎金（2026-Q3）· 專案代號 專案名」與金額（季獎金比例制＋每期款
 * 獎金同案合併一列，note 記兩種來源各多少）。
 *
 * 月份歸屬：發放日（paidOn）所在月。若該月已發薪鎖定（period_closes
 * closed）或任一受款員工該月薪資單已定稿，整批順延到下一個可寫的月份
 * （最多順延 12 個月；薪資單定稿的月份不能再塞錢進去，硬寫會讓獎金
 * 靜默不發）。順延時 note 會寫明原發放月。
 *
 * 防重複撥入：payroll_adjustments.bonus_run_id＋project_id（sql/0208）
 * 唯一鍵 (bonus_run_id, employee_id, project_id)。重發（上次發放中斷、
 * 金額又重算過）時以**最新批次為準**：同鍵的列更新成新金額與新月份，
 * 新批次裡已經沒有的舊列刪掉，不會寫第二份、也不會留下舊金額。
 * 例外：舊列若已算進定稿的薪資單（或該月已鎖定）就一律不動——金額跟
 * 這次相同就沿用，不同就整批擋下（BonusPayrollLockedError）請人處理。
 * 沖銷批次（kind='reversal'，金額為負）同樣寫入，變成該月
 * 薪資的扣回列；原批與沖銷批是不同 run，各寫各的、淨額歸零。
 *
 * 寫入時機在 payRun 把狀態改 paid「之前」：寫不進去（migration 0208
 * 未套用等）就整批不發放、回 409，不會出現「批次已凍結發放、錢卻沒
 * 進薪資」的狀態；寫入成功但狀態更新失敗時重按發放，唯一鍵擋住重複。
 */

export interface BonusPayrollItemInput {
  projectId: string
  employeeId: string
  amount: number
  projectCode?: string | null
  projectName?: string | null
  /** 'pool'＝季獎金比例制明細；'billing'＝每期款獎金帶入列。 */
  source: "pool" | "billing"
}

export interface BonusPayrollRow {
  employeeId: string
  projectId: string
  label: string
  amount: number
  note: string
}

/** 這位員工在獎金落入的那個月不會有薪資單。 */
export interface NoPayslipEmployee {
  employeeId: string
  name: string
  /** left＝已離職；inactive＝停用；not_hired＝該月還沒到職；no_salary＝沒有薪資設定。 */
  reason: "left" | "inactive" | "not_hired" | "no_salary"
}

export interface BonusPayrollResult {
  /** 實際寫入的薪資月份 'YYYY-MM'。 */
  period: string
  /** 全部月份（重發時沿用已定稿的舊列，可能不只一個月）。 */
  periods?: string[]
  /** 給人看的一句話：實際進哪個月薪資、為什麼順延。 */
  message?: string
  /** 該月不會有薪資單的人：錢寫進加項了，但不會隨薪資發出去，要另外處理。 */
  noPayslip?: NoPayslipEmployee[]
  /** 發放日所在月（period 不同＝因鎖定／定稿順延）。 */
  paidPeriod: string
  rowCount: number
  employeeCount: number
  total: number
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** 'YYYY-MM-DD' → 'YYYY-MM'。 */
export function bonusPayrollPeriodOf(paidOn: string): string {
  return paidOn.slice(0, 7)
}

export function nextPeriod(period: string): string {
  const [y, m] = period.split("-").map(Number) as [number, number]
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`
}

function projectText(code?: string | null, name?: string | null): string {
  const text = [code, name].map((s) => (s ?? "").trim()).filter(Boolean).join(" ")
  return text || "專案"
}

/**
 * 本批明細 → 薪資加減項列（純函式）：同員工同專案合併一列（季獎金＋
 * 每期款），合計 0 的列不寫（DB 擋 amount=0，也沒必要出現在薪資單）。
 * label 上限 100 字（payroll_adjustments_label_chk），專案名太長截尾。
 */
export function buildBonusPayrollRows(
  run: { label: string; kind: string },
  items: readonly BonusPayrollItemInput[],
  paidPeriod: string,
  period: string,
): BonusPayrollRow[] {
  const byKey = new Map<string, { row: BonusPayrollRow; pool: number; billing: number }>()
  for (const item of items) {
    const amount = round2(Number(item.amount) || 0)
    if (amount === 0) continue
    const key = `${item.employeeId}|${item.projectId}`
    let entry = byKey.get(key)
    if (!entry) {
      const head = run.kind === "reversal" ? `專案獎金沖銷（${run.label}）` : `專案獎金（${run.label}）`
      entry = {
        row: {
          employeeId: item.employeeId,
          projectId: item.projectId,
          label: `${head}· ${projectText(item.projectCode, item.projectName)}`.slice(0, 100),
          amount: 0,
          note: "",
        },
        pool: 0,
        billing: 0,
      }
      byKey.set(key, entry)
    }
    entry.row.amount = round2(entry.row.amount + amount)
    if (item.source === "billing") entry.billing = round2(entry.billing + amount)
    else entry.pool = round2(entry.pool + amount)
  }
  const rows: BonusPayrollRow[] = []
  for (const { row, pool, billing } of byKey.values()) {
    if (row.amount === 0) continue
    const parts: string[] = []
    if (pool !== 0) parts.push(`季獎金分潤 ${pool}`)
    if (billing !== 0) parts.push(`每期款獎金 ${billing}`)
    if (period !== paidPeriod) parts.push(`原發放月 ${paidPeriod} 已鎖定／定稿，順延至 ${period} 薪資`)
    row.note = parts.join("；")
    rows.push(row)
  }
  return rows.sort((a, b) => a.employeeId.localeCompare(b.employeeId) || a.label.localeCompare(b.label))
}

/** migration 0208 未套用（bonus_run_id 欄不存在）——payRun 轉 409，不發放。 */
export class BonusPayrollSchemaError extends Error {
  constructor() {
    super("bonus_payroll_schema_not_ready")
    this.name = "BonusPayrollSchemaError"
  }
}

/** 上次寫進薪資的列已經進了定稿的薪資單（或該月已鎖定），跟這次的金額不同：不能改，也不能再寫一份。 */
export class BonusPayrollLockedError extends Error {
  constructor(
    public readonly periods: string[],
    public readonly names: string[],
  ) {
    super(
      `這批獎金先前已經寫進 ${periods.join("、")} 的薪資，而且那個月的薪資單已定稿或已鎖定，現在的金額跟當時不同（${names.join("、")}）。` +
        "系統不會改已定稿的薪資，這次沒有發放；請先重新開放該月薪資，再重新發放。",
    )
    this.name = "BonusPayrollLockedError"
  }
}

/** 已寫進薪資的列沒清乾淨：批次沒發放，薪資裡卻還留著這筆錢，一定要讓人知道。 */
export class BonusPayrollCleanupError extends Error {
  constructor(detail: string) {
    super(`這批獎金沒有發放成功，但已寫進薪資的獎金加項沒有清掉（${detail}）。請先不要執行薪資，重新按一次「發放」或通知管理員處理。`)
    this.name = "BonusPayrollCleanupError"
  }
}

type LockedPeriods = { closed: Set<string>; finalized: Set<string> }
const slipKey = (period: string, employeeId: string) => `${period}|${employeeId}`

/** 這些月份哪些已鎖定、哪些人的薪資單已定稿。 */
async function loadLocks(tenantId: string, periods: readonly string[], employeeIds: readonly string[]): Promise<LockedPeriods> {
  const out: LockedPeriods = { closed: new Set(), finalized: new Set() }
  if (periods.length === 0 || employeeIds.length === 0) return out
  const [close, slips] = await Promise.all([
    supabaseAdmin.from("period_closes").select("period, status").eq("tenant_id", tenantId).in("period", [...periods]),
    supabaseAdmin
      .from("payslips")
      .select("employee_id, period")
      .eq("tenant_id", tenantId)
      .eq("status", "finalized")
      .in("period", [...periods])
      .in("employee_id", [...employeeIds]),
  ])
  if (close.error && !isMissingTableError(close.error)) throw new Error(`bonus-payroll period_closes: ${close.error.message}`)
  if (slips.error) throw new Error(`bonus-payroll payslips: ${slips.error.message}`)
  for (const c of (close.data ?? []) as Array<{ period: string; status: string }>) if (c.status === "closed") out.closed.add(c.period)
  for (const p of (slips.data ?? []) as Array<{ employee_id: string; period: string }>) out.finalized.add(slipKey(p.period, p.employee_id))
  return out
}

const isLocked = (locks: LockedPeriods, period: string, employeeId: string) =>
  locks.closed.has(period) || locks.finalized.has(slipKey(period, employeeId))

type ExistingRow = { id: string; employee_id: string; project_id: string; period: string; amount: string | number; deleted_at: string | null }

async function loadRunRows(tenantId: string, runId: string): Promise<ExistingRow[]> {
  const { data, error } = await supabaseAdmin
    .from("payroll_adjustments")
    .select("id, employee_id, project_id, period, amount, deleted_at")
    .eq("tenant_id", tenantId)
    .eq("bonus_run_id", runId)
  if (error) {
    if (isMissingColumnError(error) || isMissingTableError(error)) throw new BonusPayrollSchemaError()
    throw new Error(`bonus-payroll existing rows: ${error.message}`)
  }
  return (data ?? []) as ExistingRow[]
}

async function deleteRows(tenantId: string, runId: string, ids: readonly string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 100) {
    const { error } = await supabaseAdmin
      .from("payroll_adjustments")
      .delete()
      .eq("tenant_id", tenantId)
      .eq("bonus_run_id", runId)
      .in("id", ids.slice(i, i + 100))
    if (error) throw new BonusPayrollCleanupError(error.message)
  }
}

type PersonRow = { id: string; name: string | null; status?: string | null; hire_date?: string | null; terminated_at?: string | null }

async function loadPeople(tenantId: string, employeeIds: readonly string[]): Promise<PersonRow[]> {
  if (employeeIds.length === 0) return []
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, name, status, hire_date, terminated_at")
    .eq("tenant_id", tenantId)
    .in("id", [...employeeIds])
  if (error) throw new Error(`bonus-payroll employees: ${error.message}`)
  return (data ?? []) as PersonRow[]
}

const nameOf = (people: readonly PersonRow[], id: string) => people.find((p) => p.id === id)?.name?.trim() || id.slice(0, 8)

/**
 * 該月不會有薪資單的人（在職判準同薪資作業的 employedInPeriodOf：在職，或離職日在該月 1 日以後，且已到職；
 * 另外沒有薪資設定的人薪資作業也算不到）。
 */
export async function employeesWithoutPayslip(tenantId: string, period: string, employeeIds: readonly string[]): Promise<NoPayslipEmployee[]> {
  if (employeeIds.length === 0) return []
  const [people, salaries] = await Promise.all([
    loadPeople(tenantId, employeeIds),
    supabaseAdmin.from("salary_structures").select("employee_id").eq("tenant_id", tenantId).in("employee_id", [...employeeIds]),
  ])
  if (salaries.error) throw new Error(`bonus-payroll salary_structures: ${salaries.error.message}`)
  const hasSalary = new Set(((salaries.data ?? []) as Array<{ employee_id: string }>).map((r) => r.employee_id))
  const { from, to } = monthRangeKeys(period)
  const out: NoPayslipEmployee[] = []
  for (const p of people) {
    const left = p.terminated_at?.slice(0, 10) ?? null
    const reason: NoPayslipEmployee["reason"] | null =
      (p.status || "active") !== "active" && !(left && left >= from)
        ? left ? "left" : "inactive"
        : p.hire_date && p.hire_date.slice(0, 10) > to
          ? "not_hired"
          : hasSalary.has(p.id) ? null : "no_salary"
    if (reason) out.push({ employeeId: p.id, name: nameOf(people, p.id), reason })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"))
}

/**
 * 把一批已核准的獎金寫進薪資加減項（可重跑，以最新批次為準，見檔頭）。回傳實際月份與列數；
 * 本批沒有非零金額 → rowCount 0（先前留下的舊列照樣清掉，照樣可以發放凍結）。
 */
export async function postBonusRunToPayroll(
  tenantId: string,
  run: { id: string; label: string; kind: string },
  items: readonly BonusPayrollItemInput[],
  paidOn: string,
  actorEmpId: string | null,
): Promise<BonusPayrollResult> {
  const paidPeriod = bonusPayrollPeriodOf(paidOn)
  // 先用 paidPeriod 試算列（note 的順延說明要等月份確定後重組）。
  const probe = buildBonusPayrollRows(run, items, paidPeriod, paidPeriod)
  const existing = await loadRunRows(tenantId, run.id)
  const rowKey = (employeeId: string, projectId: string) => `${employeeId}|${projectId}`
  const wanted = new Map(probe.map((r) => [rowKey(r.employeeId, r.projectId), r]))

  // 舊列已進定稿薪資單／鎖定月份：金額相同就沿用、不同（或這次已沒有這筆）就擋下，一律不改不刪。
  const active = existing.filter((r) => !r.deleted_at)
  const oldLocks = await loadLocks(tenantId, [...new Set(active.map((r) => r.period))], [...new Set(active.map((r) => r.employee_id))])
  const lockedRows = active.filter((r) => isLocked(oldLocks, r.period, r.employee_id))
  const conflicts = lockedRows.filter((r) => wanted.get(rowKey(r.employee_id, r.project_id))?.amount !== round2(Number(r.amount)))
  if (conflicts.length > 0) {
    const ids = [...new Set(conflicts.map((r) => r.employee_id))]
    const people = await loadPeople(tenantId, ids)
    throw new BonusPayrollLockedError([...new Set(conflicts.map((r) => r.period))].sort(), ids.map((id) => nameOf(people, id)))
  }
  const lockedKeys = new Set(lockedRows.map((r) => rowKey(r.employee_id, r.project_id)))
  const toWrite = probe.filter((r) => !lockedKeys.has(rowKey(r.employeeId, r.projectId)))

  let period = paidPeriod
  let blockedBy: string[] = []
  if (toWrite.length > 0) {
    const writeIds = [...new Set(toWrite.map((r) => r.employeeId))]
    const candidates = [paidPeriod]
    while (candidates.length < 13) candidates.push(nextPeriod(candidates[candidates.length - 1]!))
    const locks = await loadLocks(tenantId, candidates, writeIds)
    const open = candidates.find((p) => !writeIds.some((id) => isLocked(locks, p, id)))
    if (!open) throw new Error(`bonus-payroll: ${paidPeriod} 起連續 12 個月都已鎖定／定稿，獎金無法寫入薪資`)
    period = open
    if (period !== paidPeriod && !locks.closed.has(paidPeriod)) {
      const ids = writeIds.filter((id) => locks.finalized.has(slipKey(paidPeriod, id)))
      const people = await loadPeople(tenantId, ids)
      blockedBy = ids.map((id) => nameOf(people, id))
    }
    const rows = buildBonusPayrollRows(run, items, paidPeriod, period).filter((r) => !lockedKeys.has(rowKey(r.employeeId, r.projectId)))
    const now = new Date().toISOString()
    const { error } = await supabaseAdmin.from("payroll_adjustments").upsert(
      rows.map((r) => ({
        tenant_id: tenantId,
        employee_id: r.employeeId,
        period,
        label: r.label,
        amount: r.amount,
        taxable: true,
        related_period: null,
        note: r.note || null,
        created_by_emp_id: actorEmpId,
        bonus_run_id: run.id,
        project_id: r.projectId,
        updated_at: now,
        deleted_at: null,
      })),
      { onConflict: "bonus_run_id,employee_id,project_id" },
    )
    if (error) {
      if (isMissingColumnError(error) || isMissingTableError(error)) throw new BonusPayrollSchemaError()
      throw new Error(`bonus-payroll upsert: ${error.message}`)
    }
  }
  // 這次批次已經沒有的舊列：移除（鎖定的列在上面已確認都還在這次批次裡）。
  await deleteRows(
    tenantId,
    run.id,
    active.filter((r) => !wanted.has(rowKey(r.employee_id, r.project_id))).map((r) => r.id),
  )

  if (probe.length === 0) return { period: paidPeriod, paidPeriod, rowCount: 0, employeeCount: 0, total: 0, message: "本批沒有要發的金額，沒有寫入薪資", noPayslip: [] }
  if (toWrite.length === 0) period = lockedRows.map((r) => r.period).sort()[0]!
  const periods = [...new Set([...lockedRows.map((r) => r.period), ...(toWrite.length > 0 ? [period] : [])])].sort()
  const noPayslip = toWrite.length > 0 ? await employeesWithoutPayslip(tenantId, period, [...new Set(toWrite.map((r) => r.employeeId))]) : []
  const deferred = toWrite.length > 0 && period !== paidPeriod
  const message = deferred
    ? `${paidPeriod} ${blockedBy.length > 0 ? `已有人的薪資單定稿（${blockedBy.join("、")}）` : "薪資已鎖定"}，整批獎金改進 ${period} 薪資`
    : `獎金已寫入 ${periods.join("、")} 薪資`
  return {
    period,
    paidPeriod,
    periods,
    rowCount: probe.length,
    employeeCount: new Set(probe.map((r) => r.employeeId)).size,
    total: round2(probe.reduce((sum, r) => sum + r.amount, 0)),
    message,
    noPayslip,
  }
}

/**
 * 批次沒有發放（狀態更新失敗、退回草稿、刪除草稿）時，把先寫進薪資的列清掉——薪資裡不能先有這筆錢。
 * 已進定稿薪資單／鎖定月份的列不動。清不掉或有不能動的列 → 丟 BonusPayrollCleanupError，由呼叫端告訴使用者。
 * 回傳刪掉幾列。
 */
export async function removeBonusRunFromPayroll(tenantId: string, runId: string): Promise<number> {
  let rows: ExistingRow[]
  try {
    rows = (await loadRunRows(tenantId, runId)).filter((r) => !r.deleted_at)
    if (rows.length === 0) return 0
    const locks = await loadLocks(tenantId, [...new Set(rows.map((r) => r.period))], [...new Set(rows.map((r) => r.employee_id))])
    const locked = rows.filter((r) => isLocked(locks, r.period, r.employee_id))
    const removable = rows.filter((r) => !locked.includes(r))
    await deleteRows(tenantId, runId, removable.map((r) => r.id))
    if (locked.length > 0) {
      throw new BonusPayrollCleanupError(`${[...new Set(locked.map((r) => r.period))].sort().join("、")} 薪資單已定稿或已鎖定，有 ${locked.length} 筆不能移除`)
    }
    return removable.length
  } catch (err) {
    if (err instanceof BonusPayrollSchemaError) return 0
    if (err instanceof BonusPayrollCleanupError) throw err
    throw new BonusPayrollCleanupError(err instanceof Error ? err.message : String(err))
  }
}

export interface BonusPayrollSummary {
  periods: string[]
  rowCount: number
  total: number
  /** 該月到現在仍不會有薪資單的人（已經有薪資單的不列）。 */
  noPayslip?: NoPayslipEmployee[]
}

/**
 * 已發放批次實際寫進哪個月薪資（批次明細頁顯示用）。migration 未套用
 * 或查不到 → null（舊批次在連動上線前發放的，本來就沒有薪資列）。
 */
export async function bonusRunPayrollSummary(tenantId: string, runId: string): Promise<BonusPayrollSummary | null> {
  let rows: ExistingRow[]
  try {
    rows = (await loadRunRows(tenantId, runId)).filter((r) => !r.deleted_at)
  } catch (err) {
    if (err instanceof BonusPayrollSchemaError) return null
    throw err
  }
  if (rows.length === 0) return null
  const periods = [...new Set(rows.map((r) => r.period))].sort()
  const noPayslip: NoPayslipEmployee[] = []
  for (const period of periods) {
    const ids = [...new Set(rows.filter((r) => r.period === period).map((r) => r.employee_id))]
    const { data, error } = await supabaseAdmin.from("payslips").select("employee_id").eq("tenant_id", tenantId).eq("period", period).in("employee_id", ids)
    if (error) throw new Error(`bonus-payroll summary payslips: ${error.message}`)
    const has = new Set(((data ?? []) as Array<{ employee_id: string }>).map((r) => r.employee_id))
    noPayslip.push(...(await employeesWithoutPayslip(tenantId, period, ids.filter((id) => !has.has(id)))))
  }
  return { periods, rowCount: rows.length, total: round2(rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0)), noPayslip }
}
