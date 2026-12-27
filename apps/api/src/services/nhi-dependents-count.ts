/**
 * 健保眷屬人數（2026-11-17）：HR 可在員工資料頁直接輸入人數（employees.nhi_dependents_override，migration 0108），
 * 不必逐筆建眷屬明細。
 *
 * 計算採用人數規則（resolveNhiDependents）：
 *   • 有填直接輸入值（0–10）→ 以它為準；
 *   • 沒填（NULL）→ 沿用明細 nhi_dependents 中 insured=true 的筆數（2026-11-17 前的行為）。
 * 這裡回傳的是「實際眷屬人數」；健保自付額的法定 3 口上限由 @hr/rules nhiEmployeePremium 裁切（第 4 口起免繳），
 * 不在這裡先裁，避免兩份上限邏輯分岔。
 *
 * 試算（出勤統計表／月表的 buildPayrollInputs）與正式薪資執行（routes/payroll.ts）都走 loadPayrollInputs，
 * 眷屬數只在 loadPayrollInputs 組一次 → 兩條路徑的健保欄一定一致。
 *
 * migration 未套用時（欄位不存在）：讀取退回只看明細（schema-compat），寫入回 503。
 */
import { supabaseAdmin } from "../lib/supabase.js"
import { columnsExist, isMissingColumnError, warnSchemaGapOnce } from "../lib/schema-compat.js"

/** 直接輸入值的合法範圍（與 DB CHECK 一致）。 */
export const NHI_DEPENDENTS_OVERRIDE_MIN = 0
export const NHI_DEPENDENTS_OVERRIDE_MAX = 10

/** 計算採用的眷屬人數：有直接輸入值就用它，否則用明細筆數。 */
export function resolveNhiDependents(override: number | null | undefined, detailCount: number): number {
  if (override != null && Number.isFinite(Number(override))) return Math.max(0, Math.floor(Number(override)))
  return Math.max(0, Math.floor(detailCount))
}

/**
 * 讀 scope 內員工的直接輸入值（只收有填的人）。欄位不存在（migration 0108 未套用）→ 空 Map（退回只看明細）。
 */
export async function loadNhiDependentsOverrides(
  tenantId: string,
  employeeIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (employeeIds.length === 0) return out
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, nhi_dependents_override")
    .eq("tenant_id", tenantId)
    .in("id", employeeIds)
  if (error) {
    if (isMissingColumnError(error)) {
      warnSchemaGapOnce("employees.nhi_dependents_override", error)
      return out
    }
    throw new Error(`loadNhiDependentsOverrides: ${error.message}`)
  }
  for (const row of (data ?? []) as unknown as Array<{ id: string; nhi_dependents_override: number | string | null }>) {
    if (row.nhi_dependents_override != null) out.set(row.id, Number(row.nhi_dependents_override))
  }
  return out
}

/* ── 眷屬加保／退保日逐月計費（2026-12-27，sql/0210）───────────────────────────────
 *
 * 業主：「員工新增自己的眷屬，掛在他的這邊勞健保，要聯動到每個月的薪資明細表。」
 * 明細逐筆帶 enrolled_from（加保日）／enrolled_to（退保日）後，薪資結算依「薪資月份」
 * 判斷這一口該月要不要計費，規則與員工本人健保相同（健保法 §30 第 2 項，
 * @hr/rules insuranceCoverageFor 的 healthCharged）：
 *   • 加保當月起繳全月（月中加保也繳整月，不按日）
 *   • 退保當月免繳；退保日是月底最後一日（月底仍在保）→ 當月照繳
 *   • insured=false 一律不計（HR 標記未投保，優先於日期）
 *   • 日期皆空（舊資料）→ 照舊計入，行為不變
 * 這樣下個月才加保的眷屬不會提前扣、退保後重跑舊月份仍算得到當時的口數。
 */

export interface NhiDependentEnrollment {
  insured?: boolean | null
  enrolled_from?: string | null
  enrolled_to?: string | null
}

/** 'YYYY-MM' 的月底最後一日 'YYYY-MM-DD'。 */
export function periodLastDay(period: string): string {
  const [y, m] = period.split("-").map(Number)
  const last = new Date(Date.UTC(y!, m!, 0)).getUTCDate()
  return `${period}-${String(last).padStart(2, "0")}`
}

/** 這位眷屬在該薪資月份（'YYYY-MM'）是否計入健保自付額。純函式。 */
export function nhiDependentBillableInPeriod(row: NhiDependentEnrollment, period: string): boolean {
  if (row.insured === false) return false
  const last = periodLastDay(period)
  const from = row.enrolled_from?.slice(0, 10) || null
  const to = row.enrolled_to?.slice(0, 10) || null
  if (from && from > last) return false // 還沒加保（加保當月才開始計）
  if (to && to < last) return false // 退保當月免繳；to＝月底最後一日 → 照繳
  return true
}

/** 明細列 → 該月份計費口數（不裁 3 口上限，裁切在 @hr/rules nhiEmployeePremium）。 */
export function countNhiDependentsForPeriod(rows: readonly NhiDependentEnrollment[], period: string): number {
  return rows.reduce((n, r) => n + (nhiDependentBillableInPeriod(r, period) ? 1 : 0), 0)
}

/** nhi_dependents 是否已有加保／退保日欄位（sql/0210）。未套用 → 舊行為，不崩。 */
export function nhiDependentsHaveEnrollmentDates(): Promise<boolean> {
  return columnsExist("nhi_dependents", "enrolled_from, enrolled_to")
}

/**
 * scope 內員工「該薪資月份」的明細計費口數（只收 >0 的人）。
 * sql/0210 未套用（欄位不存在）→ 退回舊行為：insured=true 全計，不分月份。
 */
export async function loadNhiDependentDetailCounts(
  tenantId: string,
  employeeIds: string[],
  period: string,
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (employeeIds.length === 0) return out
  const withDates = await nhiDependentsHaveEnrollmentDates()
  const cols = withDates ? "employee_id, insured, enrolled_from, enrolled_to" : "employee_id, insured"
  const { data, error } = await supabaseAdmin
    .from("nhi_dependents")
    .select(cols)
    .eq("tenant_id", tenantId)
    .in("employee_id", employeeIds)
  if (error) {
    // 探測說有、實際查詢卻缺欄位（套用中途／快取）→ 退回不帶日期再查一次，不讓薪資作業失敗。
    if (withDates && isMissingColumnError(error)) {
      warnSchemaGapOnce("nhi_dependents.enrolled_from", error)
      const retry = await supabaseAdmin
        .from("nhi_dependents")
        .select("employee_id, insured")
        .eq("tenant_id", tenantId)
        .in("employee_id", employeeIds)
      if (retry.error) throw new Error(`loadNhiDependentDetailCounts: ${retry.error.message}`)
      for (const row of (retry.data ?? []) as Array<{ employee_id: string; insured: boolean | null }>) {
        if (row.insured !== false) out.set(row.employee_id, (out.get(row.employee_id) ?? 0) + 1)
      }
      return out
    }
    throw new Error(`loadNhiDependentDetailCounts: ${error.message}`)
  }
  const byEmployee = new Map<string, NhiDependentEnrollment[]>()
  for (const row of (data ?? []) as unknown as Array<{ employee_id: string } & NhiDependentEnrollment>) {
    const list = byEmployee.get(row.employee_id) ?? []
    list.push(row)
    byEmployee.set(row.employee_id, list)
  }
  for (const [employeeId, rows] of byEmployee) {
    const n = countNhiDependentsForPeriod(rows, period)
    if (n > 0) out.set(employeeId, n)
  }
  return out
}

/* ── 存檔後提示（2026-11-17 驗收）：本月／上月的薪資單與月表狀態 ─────────────────────────── */

export interface NhiPeriodImpact {
  period: string
  /** 該月薪資單狀態：draft／finalized；沒有薪資單＝null。 */
  payslipStatus: string | null
  /** 該月出勤月表狀態（draft／submitted／…／approved／locked）；沒有月表＝null。 */
  sheetStatus: string | null
}

/** 'YYYY-MM' 的上一個月。 */
export function previousPeriod(period: string): string {
  const [y, m] = period.split("-").map(Number)
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`
}

/**
 * 該員工本月與上月（依租戶時區）的薪資單／月表狀態，給前端存檔後提示「需重跑薪資才會套用」等。
 * 查詢失敗不擋存檔：回空陣列（呼叫端照常回 200）。
 */
export async function loadNhiPeriodImpacts(
  tenantId: string,
  employeeId: string,
  currentPeriod: string,
): Promise<NhiPeriodImpact[]> {
  const periods = [currentPeriod, previousPeriod(currentPeriod)]
  try {
    const [slips, sheets] = await Promise.all([
      supabaseAdmin
        .from("payslips")
        .select("period, status")
        .eq("tenant_id", tenantId)
        .eq("employee_id", employeeId)
        .in("period", periods),
      supabaseAdmin
        .from("attendance_sheets")
        .select("period, status")
        .eq("tenant_id", tenantId)
        .eq("employee_id", employeeId)
        .in("period", periods),
    ])
    if (slips.error || sheets.error) return []
    const slipOf = new Map(((slips.data ?? []) as Array<{ period: string; status: string | null }>).map((r) => [r.period, r.status]))
    const sheetOf = new Map(((sheets.data ?? []) as Array<{ period: string; status: string | null }>).map((r) => [r.period, r.status]))
    return periods.map((period) => ({
      period,
      payslipStatus: slipOf.get(period) ?? null,
      sheetStatus: sheetOf.get(period) ?? null,
    }))
  } catch {
    return []
  }
}
