import type { AttendanceDay } from "@hr/rules"
import type { computePayslip } from "./premium-override.js"
import { applyEmployeeSalaryPolicy, applyNightPolicy } from "./employee-features.js"
import { toSalaryStructure, type PayrollInputs, type SalaryRow } from "./payroll-inputs.js"

/**
 * 一位員工一個月的薪資引擎參數（2026-12-28 抽出）。正式執行薪資（routes/payroll.ts POST /payroll/run）與即時薪資
 * （services/live-pay.ts）都從這裡拿：以前各組一份，即時薪資漏了所得稅代扣，實發比薪資單高。
 */
export function payslipEngineArgs(inputs: PayrollInputs, sal: SalaryRow, days: AttendanceDay[], period: string) {
  const id = sal.employee_id
  const features = inputs.featuresByEmployee?.get(id)
  // 個人開關「不計夜間加給」（employees.features.noNightPremium）：夜間分鐘歸 0、倍率 0——連已核准月表快照
  // 裡殘留的夜間分鐘也不計（services/employee-features.ts applyNightPolicy，月表試算用同一支）。
  const policy = applyNightPolicy(features, days, inputs.rules)
  const salaryInput = applyEmployeeSalaryPolicy(
    features,
    toSalaryStructure(sal, inputs.dependentsByEmployee.get(id) ?? 0, inputs.advanceRecoveryByEmployee.get(id) ?? 0),
  )
  const args: Parameters<typeof computePayslip> = [
    policy.days,
    salaryInput,
    policy.rules,
    inputs.expensesByEmployee.get(id) ?? 0,
    inputs.allowancesByEmployee.get(id) ?? 0,
    // 一次性加減項（前期更正）：課稅補發進 gross、扣回進應扣、不課稅補發只加實發（引擎檔頭）。
    inputs.adjustmentsByEmployee.get(id) ?? [],
    {
      // 員工固定津貼（2026-11-08）：當月有效的自動帶入；應稅進 gross、伙食費 2,400 內免稅只加實發（引擎檔頭）。
      fixedAllowances: inputs.fixedAllowancesByEmployee?.get(id) ?? [],
      period,
      incomeTax: inputs.incomeTaxByEmployee?.get(id),
    },
  ]
  return { policy, salaryInput, args }
}
