import { isEmployedOn as isEmployedOnRules } from "@hr/rules"

/**
 * 「某天在不在職」的日期口徑（後台首頁人事區 boss-summary、集團總覽在職人數共用）：
 * 到職日 ≤ 那天，且（沒有離職日，或離職日 ≥ 那天）；沒填到職日視為一直在職，
 * 離職日當天仍算在職。不看 employees.status（停用但沒填離職日照算在職，
 * 與 /dashboard/headcount 一致）。terminated_at 早於 hire_date 是上一段任職的
 * 殘留，不排除本段期間（2026-12-27 與薪資 loadInsuredPeriods 對齊）。
 * 實作在 @hr/rules employment-lifecycle（前後端同一口徑），這裡只保留舊 import 路徑。
 */
export type EmploymentDates = { hire_date?: string | null; terminated_at?: string | null }

export function isEmployedOn(e: EmploymentDates, day: string): boolean {
  return isEmployedOnRules(e, day)
}
