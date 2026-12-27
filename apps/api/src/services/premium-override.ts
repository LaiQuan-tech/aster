import { computePayslip as engineComputePayslip, type PayslipBreakdown, type SalaryStructure } from "@hr/rules"

/**
 * 勞健保自付額手填覆寫（I-14）：HR 在員工薪資頁填「每月實扣金額」，計薪就用它，不看級距。
 *   • 填的是當月實扣（元），月中到離職也不再按日折算；健保填的是含眷屬的總額。
 *   • 本月不在保（勞保計費 0 日／健保免繳）不扣——離職後的月份不會因為手填而多扣。
 *   • 保費由公司負擔的人：仍不從薪資扣，只改「公司負擔」的金額。
 * 放在引擎外層：保費不影響應發、加班費、勞退與扣繳基礎，算完再換即可。沒有手填＝引擎結果原樣（同一個物件）。
 * 薪資執行、月表試算、即時薪資都從這裡拿 computePayslip，不要直接用 @hr/rules 的。
 */
export interface PremiumOverride {
  labor: number | null
  health: number | null
}
export type SalaryWithPremiumOverride = SalaryStructure & { premiumOverride?: PremiumOverride }

/** salary_structures 的手填欄位（migration 0221）。 */
export const SALARY_PREMIUM_COLS = "labor_premium_override, health_premium_override, premium_override_reason"

export function premiumOverrideOf(row: { labor_premium_override?: string | number | null; health_premium_override?: string | number | null }): PremiumOverride | null {
  const read = (v: string | number | null | undefined) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.max(0, Number(v)))
  const labor = read(row.labor_premium_override)
  const health = read(row.health_premium_override)
  return labor === null && health === null ? null : { labor, health }
}

const cents = (n: number) => Math.round(n * 100) / 100

export function applyPremiumOverride<T extends PayslipBreakdown>(b: T, override: PremiumOverride | null | undefined, borneByEmployer = false): T {
  if (!override) return b
  const labor = override.labor !== null && b.insuredSalary?.laborDays !== 0 ? override.labor : null
  const health = override.health !== null && b.insuredSalary?.healthCharged !== false ? override.health : null
  if (labor === null && health === null) return b
  const manual = { premiumManual: { ...(labor !== null ? { labor } : {}), ...(health !== null ? { health } : {}) } }

  if (borneByEmployer) {
    const auto = b.insuredSalary as { laborOrdinaryPremium?: number; employmentPremium?: number } | undefined
    const autoLabor = (auto?.laborOrdinaryPremium ?? 0) + (auto?.employmentPremium ?? 0)
    const autoHealth = (b.insuranceBorneByEmployer ?? 0) - autoLabor
    return { ...b, ...manual, insuranceBorneByEmployer: cents((labor ?? autoLabor) + (health ?? autoHealth)) }
  }

  const nextLabor = labor ?? b.laborInsurance
  const nextHealth = health ?? b.healthInsurance
  const delta = nextLabor + nextHealth - b.laborInsurance - b.healthInsurance
  // 保費列換掉原本那兩列、位置不變；原本沒有這列（自動算是 0）就插在扣款區最前面。
  const isPremium = (label: string) => /^(勞保費|健保費)/.test(label)
  const at = b.lines.findIndex((l) => isPremium(l.label) || l.amount < 0)
  const rest = b.lines.filter((l) => !isPremium(l.label))
  const kept = (prefix: string) => b.lines.filter((l) => l.label.startsWith(prefix))
  const lineOf = (prefix: string, manualAmount: number | null) =>
    manualAmount === null ? kept(prefix) : manualAmount === 0 ? [] : [{ label: `${prefix}(手填)`, amount: -manualAmount }]
  const premiumLines = [...lineOf("勞保費", labor), ...lineOf("健保費", health)]
  const index = at < 0 ? rest.length : at
  const { insuredSalaryMissing, ...others } = b
  return {
    ...others,
    ...(insuredSalaryMissing && !(labor !== null && health !== null) ? { insuredSalaryMissing } : {}),
    ...manual,
    laborInsurance: nextLabor,
    healthInsurance: nextHealth,
    totalDeductions: cents(b.totalDeductions + delta),
    net: cents(b.net - delta),
    lines: [...rest.slice(0, index), ...premiumLines, ...rest.slice(index)],
  } as unknown as T
}

/** 引擎＋手填覆寫。參數、回傳與 @hr/rules 的 computePayslip 相同。 */
export const computePayslip: typeof engineComputePayslip = (...args) => {
  const salary = args[1] as SalaryWithPremiumOverride
  return applyPremiumOverride(engineComputePayslip(...args), salary.premiumOverride, salary.employerPaysInsurance === true)
}
