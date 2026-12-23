import {
  insurableFixedAllowanceTotal,
  resolveInsuredSalaries,
  statutoryOfRules,
  type FixedAllowanceInput,
  type InsuredSalaries,
  type RuleConfig,
  type SalaryStructure,
  type StatutoryTwVersion,
} from "@hr/rules"

/**
 * 某月份適用的投保薪資（勞保／就保／健保）：規則、薪資結構、當月固定津貼 → 與薪資引擎同一支 resolveInsuredSalaries。
 * 報表、即時健保費、存薪資後的提示、固定津貼頁、調薪建議都走這裡。
 * 沒有法定規則（薪資月份早於 2026-01）或沒有薪資結構 → null。
 */
export function insuredSalariesOf(
  rules: RuleConfig,
  salary: SalaryStructure | null | undefined,
  fixedAllowances: readonly FixedAllowanceInput[] | undefined,
): { insured: InsuredSalaries; version: StatutoryTwVersion } | null {
  const version = statutoryOfRules(rules)
  if (!version || !salary) return null
  const method = salary.method ?? rules.payroll.method
  return { version, insured: resolveInsuredSalaries(salary, insurableFixedAllowanceTotal([...(fixedAllowances ?? [])]), version, { method }) }
}
