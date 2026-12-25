import { computePayslip, resolveOvertimeExcludeUnapproved, type AttendanceDay, type PayrollMethod, type RuleConfig } from "@hr/rules"
import { early } from "../lib/parallel.js"
import { isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import type { SheetSnapshot } from "./attendance-sheets.js"
import { exemptDatesOf, loadLateReportsForPeriod } from "./late-reports.js"
import { loadAttendanceDays, nextPeriodFirstDay, toAttendanceDay } from "./payroll-inputs.js"
import type { LeaveRates } from "./leave-pay-context.js"
import { applyUnapprovedOvertimePolicy } from "./unapproved-overtime-report.js"

/**
 * 薪資引擎吃的出勤資料（2026-12-24）。薪資執行與定案前的比對都從這裡取，兩邊口徑一致：
 *   • 有核准／鎖定月表快照的人 → 快照的 payrollDays（核准當下已凍結加班覆寫、假別比例、遲到免扣）
 *   • 其他人 → attendance_days，依序套假別扣薪比例、未核准加班排除、遲到免扣
 */
export interface EngineDays {
  daysByEmployee: Map<string, AttendanceDay[]>
  /** 用月表快照的人。 */
  fromSnapshot: Set<string>
  /** 核准快照的金額（SheetMoney）；沒有金額＝null。 */
  approvedMoneyByEmployee: Map<string, unknown>
  lateReportsByEmployee: Awaited<ReturnType<typeof loadLateReportsForPeriod>>
}

export async function loadEngineDays(
  tenantId: string,
  period: string,
  employeeIds: string[],
  inputs: { rules: RuleConfig; leaveRatesOf: (employeeId: string) => LeaveRates },
): Promise<EngineDays> {
  const daysByEmployee = new Map<string, AttendanceDay[]>()
  const fromSnapshot = new Set<string>()
  const approvedMoneyByEmployee = new Map<string, unknown>()
  // 遲到說明只依賴員工與月份 → 與月表快照同時讀，用到時再 await（錯誤仍排在出勤資料之後）。
  const lateReportsP = early(() => loadLateReportsForPeriod(tenantId, period, employeeIds))
  const { data: sheets, error } = await supabaseAdmin
    .from("attendance_sheets")
    .select("employee_id, status, snapshot")
    .eq("tenant_id", tenantId)
    .eq("period", period)
    .in("employee_id", employeeIds)
    .in("status", ["approved", "locked"])
  if (error) {
    if (!isMissingTableError(error)) throw new Error(`loadEngineDays (attendance_sheets): ${error.message}`)
    warnSchemaGapOnce("attendance_sheets", error)
  }
  for (const row of (sheets ?? []) as Array<{ employee_id: string; snapshot: SheetSnapshot | null }>) {
    approvedMoneyByEmployee.set(row.employee_id, row.snapshot?.money ?? null)
    const days = row.snapshot?.payrollDays
    if (!Array.isArray(days)) continue
    daysByEmployee.set(row.employee_id, days as AttendanceDay[])
    fromSnapshot.add(row.employee_id)
  }

  const live = employeeIds.filter((id) => !fromSnapshot.has(id))
  for (const row of await loadAttendanceDays(tenantId, live, `${period}-01`, nextPeriodFirstDay(period))) {
    const day = toAttendanceDay(row, inputs.leaveRatesOf(row.employee_id))
    const list = daysByEmployee.get(row.employee_id)
    if (list) list.push(day)
    else daysByEmployee.set(row.employee_id, [day])
  }
  // 規則「未核准不計入」（預設關）：HR 在月表覆寫過的日子照覆寫計，與月表試算相同。
  if (resolveOvertimeExcludeUnapproved(inputs.rules)) await applyUnapprovedOvertimePolicy(tenantId, period, live, daysByEmployee)
  // 老闆決定「不影響全勤」的遲到日，全勤不累計。
  const lateReportsByEmployee = await lateReportsP
  for (const id of live) {
    const days = daysByEmployee.get(id)
    const exempt = exemptDatesOf(lateReportsByEmployee.get(id))
    if (days && exempt.size > 0) daysByEmployee.set(id, days.map((d) => (exempt.has(d.date) ? { ...d, lateExempt: true } : d)))
  }
  return { daysByEmployee, fromSnapshot, approvedMoneyByEmployee, lateReportsByEmployee }
}

/**
 * 出勤資料裡會影響這張薪資單的部分（取摘要用）。日期、假別排序固定；稽核欄、0 與空值、整天沒有任何計薪項目的日子都拿掉，
 * 月薪制沒加班的工時長短、日薪制的出勤分鐘數不影響金額，也不列入 → 資料只是重算一次、或改了不影響薪水的欄位不會被當成異動。純函式。
 */
export function payableDays(days: readonly AttendanceDay[], method: PayrollMethod): unknown[] {
  const out: Array<Record<string, unknown>> = []
  for (const d of days) {
    const overtime = d.overtimeMinutes > 0 || (d.overtimeBeyondCapMinutes ?? 0) > 0
    const leaves = (d.leaves ?? [])
      // 月薪、日薪制的不扣薪假不影響金額；時薪制的給薪假要付工資，照列。
      .filter((l) => l.minutes > 0 && (method === "hourly" || l.deductRate > 0))
      .map((l) => ({
        code: l.code,
        minutes: l.minutes,
        rate: l.deductRate,
        ...(l.wageBase ? { wageBase: l.wageBase } : {}),
        ...(l.monthlyOnly ? { monthlyOnly: true } : {}),
        ...(l.unknownType ? { unknownType: true } : {}),
      }))
      .sort((a, b) => a.code.localeCompare(b.code) || a.rate - b.rate || a.minutes - b.minutes)
    const worked = d.workedMinutes > 0 ? (method === "hourly" || overtime ? d.workedMinutes : method === "by_attendance_days" ? 1 : 0) : 0
    const late = d.lateMinutes > 0
    const day: Record<string, unknown> = {
      worked,
      late: d.lateMinutes,
      early: d.earlyLeaveMinutes,
      overtime: d.overtimeMinutes,
      beyondCap: d.overtimeBeyondCapMinutes,
      night: d.nightMinutes,
      compTime: overtime ? d.compTimeMinutes : 0,
      compDayOwed: d.compDayOwed,
      paidDayOff: method === "by_attendance_days" && d.paidDayOff,
      lateExempt: late && d.lateExempt,
      leaves: leaves.length > 0 ? leaves : null,
    }
    for (const k of Object.keys(day)) if (!day[k]) delete day[k]
    if (Object.keys(day).length === 0) continue
    out.push({
      date: d.date,
      ...day,
      ...(d.dayType !== "workday" ? { dayType: d.dayType } : {}),
      ...(d.ptoWork ? { ptoWork: true } : {}),
      ...(overtime && d.dinnerTaken !== undefined ? { dinner: d.dinnerTaken } : {}),
    })
  }
  return out.sort((a, b) => String(a.date).localeCompare(String(b.date)))
}

/**
 * 日薪制請假重複扣的金額（既有算法，未改）：整天沒出勤的日子本俸已經少算一天，請假扣款又扣一次。
 * 有出勤、只請幾小時的日子本俸照算一整天，那幾小時的扣款不算重複。純函式；args＝這張薪資單交給引擎的同一份參數。
 */
export function dailyWageDoubleDeducted(leaveDeduction: number, args: Parameters<typeof computePayslip>): number {
  const [days, ...rest] = args
  const once = days.map((d) => (d.workedMinutes > 0 || d.paidDayOff ? d : { ...d, leaves: undefined }))
  return Math.max(0, Math.round((leaveDeduction - computePayslip(once, ...rest).leaveDeduction) * 100) / 100)
}
