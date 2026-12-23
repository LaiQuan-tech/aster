import type { SheetMoney } from "../../services/attendance-sheet-types.js"
import type { StatementMoney } from "./types.js"

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** breakdown.salaryRaise／SheetMoney.salaryRaise（調薪中，2026-11-17）→ StatementMoney.salaryRaise；沒有或格式不對＝undefined。 */
export function salaryRaiseOf(v: unknown): StatementMoney["salaryRaise"] {
  if (!v || typeof v !== "object") return undefined
  const r = v as Record<string, unknown>
  if (typeof r.prevBase !== "number" || typeof r.newBase !== "number") return undefined
  return {
    prevBase: r.prevBase,
    newBase: r.newBase,
    diff: typeof r.diff === "number" ? r.diff : Math.round((r.newBase - r.prevBase) * 100) / 100,
    ...(typeof r.since === "string" ? { since: r.since } : {}),
  }
}

/** 月表試算（SheetView.money）→ StatementMoney：沒有逐段加班費與逐假別扣款。 */
export function moneyFromPreview(m: SheetMoney): StatementMoney {
  return {
    source: "preview",
    payslipStatus: null,
    base: num(m.base),
    ...(salaryRaiseOf(m.salaryRaise) ? { salaryRaise: salaryRaiseOf(m.salaryRaise) } : {}),
    hourlyWage: num(m.hourlyWage),
    ...(typeof m.overtimeHourlyBase === "number" ? { overtimeHourlyBase: m.overtimeHourlyBase } : {}),
    ...(typeof m.hourlyRegularMinutes === "number" ? { hourlyRegularMinutes: m.hourlyRegularMinutes } : {}),
    ...(typeof m.overtimeBaseIncludesAllowances === "boolean" ? { overtimeBaseIncludesAllowances: m.overtimeBaseIncludesAllowances } : {}),
    ...(typeof m.overtimeBaseIncludesAttendanceBonus === "boolean" ? { overtimeBaseIncludesAttendanceBonus: m.overtimeBaseIncludesAttendanceBonus } : {}),
    overtimePay: num(m.otPay),
    nightPay: num(m.nightPay),
    attendanceBonus: num(m.attendanceBonus),
    attendanceDeduction: 0,
    allowances: num(m.allowances),
    adjustmentEarnings: num(m.adjustmentEarnings),
    adjustmentDeductions: 0,
    adjustmentNonTaxable: 0,
    laborInsurance: num(m.laborInsurance),
    ...(typeof m.laborInsuranceDays === "number" ? { laborInsuranceDays: m.laborInsuranceDays } : {}),
    ...(m.healthInsuranceExempt === true ? { healthInsuranceExempt: true as const } : {}),
    ...(num(m.insuranceBorneByEmployer) > 0 ? { insuranceBorneByEmployer: num(m.insuranceBorneByEmployer) } : {}),
    healthInsurance: num(m.healthInsurance),
    pensionVoluntary: num(m.pensionVoluntary),
    advance: num(m.advance),
    leaveDeduction: num(m.leaveDeduction),
    ...(num(m.hourlyLeavePay) !== 0 ? { hourlyLeavePay: num(m.hourlyLeavePay) } : {}),
    ...(num(m.ptoWorkTopUp) !== 0 ? { ptoWorkTopUp: num(m.ptoWorkTopUp) } : {}),
    leaveByCode: null,
    lateEarlyDeduction: num(m.lateEarlyDeduction),
    gross: num(m.gross),
    totalDeductions: num(m.totalDeductions),
    expenses: num(m.expenses),
    netWithExpenses: num(m.netPlusExpenses),
    segments: null,
    // 月表試算的 allowances 已含固定津貼應稅部分（attendance-sheets toMoney），免稅部分另帶，實領／支出才算得對。
    fixedAllowancesTaxFree: num(m.fixedAllowancesTaxFree),
  }
}

