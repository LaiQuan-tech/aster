import { toSalaryStructure, type EmployeePayrollInputs, type PayrollInputs } from "./payroll-inputs.js"

/**
 * 從整批薪資輸入（loadPayrollInputs）取出一位員工的份；欄位與 buildPayrollInputs（單人版）逐項相同，
 * 由 attendance-export-batch.test.ts 逐人比對，單人版加了欄位而這裡漏了會失敗。
 */
export function employeePayrollInputsOf(batch: PayrollInputs, employeeId: string, period: string): EmployeePayrollInputs {
  const salaryRow = batch.salaryByEmployee.get(employeeId) ?? null
  return {
    period,
    rules: batch.rules,
    ruleConfigVersion: batch.ruleConfigVersion,
    salaryRow,
    salary: salaryRow
      ? toSalaryStructure(salaryRow, batch.dependentsByEmployee.get(employeeId) ?? 0, batch.advanceRecoveryByEmployee.get(employeeId) ?? 0)
      : null,
    deductRateByCode: batch.deductRateByCode,
    leavePay: batch.leavePayByEmployee?.get(employeeId),
    expenses: batch.expensesByEmployee.get(employeeId) ?? 0,
    allowances: batch.allowancesByEmployee.get(employeeId) ?? 0,
    adjustments: batch.adjustmentsByEmployee.get(employeeId) ?? [],
    features: batch.featuresByEmployee?.get(employeeId) ?? null,
    fixedAllowances: batch.fixedAllowancesByEmployee?.get(employeeId) ?? [],
    incomeTax: batch.incomeTaxByEmployee?.get(employeeId),
    leaveNameByCode: batch.leaveNameByCode,
  }
}
