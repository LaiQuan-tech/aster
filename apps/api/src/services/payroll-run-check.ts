import { resolvePayrollGates, type RuleConfig } from "@hr/rules"
import { isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { fmtHm, unacknowledgedErrorsForPeriod, type UnacknowledgedAnomaly } from "./attendance-sheets.js"
import { applyEmployeeSalaryPolicy, applyNightPolicy } from "./employee-features.js"
import { adjustmentsStale, embeddedAdjustmentsOf } from "./payroll-adjustments.js"
import { loadEngineDays } from "./payroll-days.js"
import { loadPayrollInputs, toSalaryStructure } from "./payroll-inputs.js"
import { employedInPeriodOf, loadEmployeesLite } from "./payroll-period.js"
import { outdatedReasonOf, payslipInputsRef, unsettledBeyondCapMinutes } from "./payslip-finalize-checks.js"
import { getPeriodLockState } from "./period-lock.js"
import { salaryRaiseRefOf, salaryRaiseStale } from "./salary-raises.js"

/**
 * 執行薪資時「哪些人不能算」的共用判斷（POST /payroll/run 與 GET /payroll-periods/:period/run-check 用同一支）：
 *   • anomalies：月表還有 error 級、沒填說明的日級異常（規則 payroll.requireAnomalyAck）
 *   • settlements：月表未核准，卻有超額另計草稿／已付款列 → 照算會重複給付
 * 整批執行＝這些人略過、其他人照算；只指定一個人＝409；薪資單定案前（含寫入後複查）也用同一支 → 409（routes/payroll.ts）。
 */
export interface BeyondCapSettlement {
  employeeId: string
  status: string
  minutes: number
}

export interface RunGates {
  anomalies: UnacknowledgedAnomaly[]
  settlements: BeyondCapSettlement[]
}

export async function loadRunGates(
  tenantId: string,
  period: string,
  /** employeeIds＝還沒定案的人；unapprovedIds＝其中沒有核准月表快照的人。 */
  scope: { rules: RuleConfig; employeeIds: string[]; unapprovedIds: string[] },
): Promise<RunGates> {
  const anomalies = resolvePayrollGates(scope.rules).requireAnomalyAck
    ? await unacknowledgedErrorsForPeriod(tenantId, period, scope.employeeIds)
    : []
  if (scope.unapprovedIds.length === 0) return { anomalies, settlements: [] }
  const { data, error } = await supabaseAdmin
    .from("overtime_settlements")
    .select("employee_id, status, minutes")
    .eq("tenant_id", tenantId)
    .eq("period", period)
    .eq("source", "beyond_cap")
    .in("employee_id", scope.unapprovedIds)
    .in("status", ["draft", "paid"])
  if (error) {
    if (!isMissingTableError(error)) throw new Error(`loadRunGates (overtime_settlements): ${error.message}`)
    warnSchemaGapOnce("overtime_settlements", error)
    return { anomalies, settlements: [] }
  }
  return {
    anomalies,
    settlements: (data ?? []).map((r) => ({
      employeeId: r.employee_id as string,
      status: r.status as string,
      minutes: Number(r.minutes) || 0,
    })),
  }
}

/**
 * 定案被擋的 409 內容（錯誤碼與 POST /payroll/run 相同）；null＝沒有問題。有未說明的異常先講異常。純函式。
 * beyondCapMinutes（DraftReview.unsettledBeyondCap）只擋定案、不擋執行薪資：月表核准前本來就可以先算草稿。
 */
export function finalizeGateConflict(
  period: string,
  gates: RunGates,
  beyondCapMinutes: number,
): ({ error: RunBlockReason; period: string; message: string; count: number; beyondCapMinutes?: number } & Partial<RunGates>) | null {
  const { anomalies, settlements } = gates
  if (anomalies.length > 0) {
    const shown = anomalies.slice(0, MESSAGES_MAX).map((a) => `${a.date.slice(5)} ${a.message}`)
    return {
      error: "anomalies_unacknowledged",
      period,
      message: `${period} 還有 ${anomalies.length} 項出勤待確認沒有填說明（${shown.join("、")}${anomalies.length > shown.length ? " 等" : ""}），不能定案。請先到出勤月表填寫說明或修正出勤，重新執行薪資後再定案`,
      count: anomalies.length,
      anomalies,
    }
  }
  if (settlements.length > 0) {
    return {
      error: "beyond_cap_sheet_not_approved",
      period,
      message: `${period} 已有「超過加班上限另外給付」的紀錄，但出勤月表還沒核准；這時定案會重複給付加班費。請先核准出勤月表，重新執行薪資後再定案`,
      count: settlements.length,
      settlements,
    }
  }
  if (beyondCapMinutes > 0) {
    return {
      error: "beyond_cap_sheet_not_approved",
      period,
      message: `${period} 的加班超過每月上限 ${fmtHm(beyondCapMinutes)}，依公司規則超過的部分要另外給付，但出勤月表還沒核准，這張薪資單把超過的部分也算進去了；現在定案，之後核准月表會再付一次。請先核准月表、重跑薪資再定案`,
      count: 1,
      beyondCapMinutes,
    }
  }
  return null
}

export type RunBlockReason = "anomalies_unacknowledged" | "beyond_cap_sheet_not_approved" | "sheet_not_approved"

export interface RunCheck {
  period: string
  /** 現在執行薪資會被略過的人（一人可能有多個原因）。已定案的人不列。 */
  blocked: Array<{ employeeId: string; reason: RunBlockReason; count: number; messages: string[]; hasDraft: boolean }>
  /** 有草稿、執行薪資也照算，但月表核准前不能定案的人：草稿含加班上限外的加班費（分鐘）。已列在 blocked「月表還沒核准」的不重複。 */
  finalizeBlocked: Array<{ employeeId: string; beyondCapMinutes: number }>
  /** 草稿算完之後資料又變了，要重新執行才能定案。 */
  outdatedDrafts: Array<{ employeeId: string; reason: string }>
}

const MESSAGES_MAX = 3

/**
 * 月結頁重整後仍要看得到的「會被略過的人」與「需重跑的草稿」：全部由現有資料即時推導，唯讀。
 * 需重跑的判準與定案檢查相同（payslip-finalize-checks、加減項、調薪中），但整批查、不逐人查。已結算的月份＝沒有待辦。
 */
export async function evaluateRunCheck(tenantId: string, period: string): Promise<RunCheck> {
  const empty: RunCheck = { period, blocked: [], finalizeBlocked: [], outdatedDrafts: [] }
  if ((await getPeriodLockState(tenantId, period)) === "closed") return empty
  const inputs = await loadPayrollInputs(tenantId, period)
  const allIds = [...inputs.salaryByEmployee.keys()]
  if (allIds.length === 0) return empty

  const { data, error } = await supabaseAdmin
    .from("payslips")
    .select("employee_id, status, breakdown")
    .eq("tenant_id", tenantId)
    .eq("period", period)
  if (error) throw new Error(`evaluateRunCheck (payslips): ${error.message}`)
  const slips = new Map(((data ?? []) as Array<{ employee_id: string; status: string; breakdown: unknown }>).map((r) => [r.employee_id, r]))
  const ids = allIds.filter((id) => slips.get(id)?.status !== "finalized")
  if (ids.length === 0) return empty

  const { rules } = inputs
  const { daysByEmployee, fromSnapshot } = await loadEngineDays(tenantId, period, ids, {
    rules,
    leaveRatesOf: (id) => inputs.leavePayByEmployee?.get(id) ?? inputs.deductRateByCode,
  })
  const unapprovedIds = ids.filter((id) => !fromSnapshot.has(id))
  const gates = await loadRunGates(tenantId, period, { rules, employeeIds: ids, unapprovedIds })
  const hasDraft = (id: string) => slips.has(id)

  const blocked: RunCheck["blocked"] = []
  const anomaliesOf = new Map<string, string[]>()
  for (const a of gates.anomalies) anomaliesOf.set(a.employeeId, [...(anomaliesOf.get(a.employeeId) ?? []), `${a.date.slice(5)} ${a.message}`])
  for (const [employeeId, list] of anomaliesOf)
    blocked.push({ employeeId, reason: "anomalies_unacknowledged", count: list.length, messages: list.slice(0, MESSAGES_MAX), hasDraft: hasDraft(employeeId) })
  for (const employeeId of new Set(gates.settlements.map((s) => s.employeeId)))
    blocked.push({ employeeId, reason: "beyond_cap_sheet_not_approved", count: 1, messages: [], hasDraft: hasDraft(employeeId) })
  if (resolvePayrollGates(rules).requireApprovedSheet) {
    // 早已離職、還留著薪資設定的人本來就沒有月表，不列。
    const employed = new Set(employedInPeriodOf(await loadEmployeesLite(tenantId), period).map((e) => e.id))
    for (const employeeId of unapprovedIds)
      if (employed.has(employeeId) || hasDraft(employeeId)) blocked.push({ employeeId, reason: "sheet_not_approved", count: 1, messages: [], hasDraft: hasDraft(employeeId) })
  }

  const sheetListed = new Set(blocked.filter((b) => b.reason !== "anomalies_unacknowledged").map((b) => b.employeeId))
  const finalizeBlocked: RunCheck["finalizeBlocked"] = []
  const outdatedDrafts: RunCheck["outdatedDrafts"] = []
  for (const employeeId of ids) {
    const slip = slips.get(employeeId)
    const sal = inputs.salaryByEmployee.get(employeeId)
    if (!slip || !sal) continue
    // 以下輸入的組法與 POST /payroll/run 相同；只算摘要、不算薪資。
    const features = inputs.featuresByEmployee?.get(employeeId)
    const days = daysByEmployee.get(employeeId) ?? []
    const salary = toSalaryStructure(sal, inputs.dependentsByEmployee.get(employeeId) ?? 0, inputs.advanceRecoveryByEmployee.get(employeeId) ?? 0)
    const fixedAllowances = inputs.fixedAllowancesByEmployee?.get(employeeId) ?? []
    if (!fromSnapshot.has(employeeId) && !sheetListed.has(employeeId)) {
      const beyondCapMinutes = unsettledBeyondCapMinutes({ salary, rules, features: features ?? null, fixedAllowances, period }, days)
      if (beyondCapMinutes > 0) finalizeBlocked.push({ employeeId, beyondCapMinutes })
    }
    const policy = applyNightPolicy(features, days, rules)
    const now = payslipInputsRef({
      period,
      rules: policy.rules,
      days: policy.days,
      salary: applyEmployeeSalaryPolicy(features, salary),
      fixedAllowances,
      allowances: inputs.allowancesByEmployee.get(employeeId) ?? 0,
      expenses: inputs.expensesByEmployee.get(employeeId) ?? 0,
    })
    const reason = adjustmentsStale(embeddedAdjustmentsOf(slip.breakdown), inputs.adjustmentsByEmployee.get(employeeId))
      ? "加減項（前期更正）有異動"
      : salaryRaiseStale(slip.breakdown, salaryRaiseRefOf(sal))
        ? "「調薪中」狀態有異動"
        : outdatedReasonOf(slip.breakdown, now)
    if (reason) outdatedDrafts.push({ employeeId, reason })
  }
  // 薪資設定被刪掉的草稿（不在薪資設定名單裡）由畫面的「沒有薪資設定」列出，這裡不重複。
  return { period, blocked, finalizeBlocked, outdatedDrafts }
}
