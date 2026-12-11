import { priceOvertimeDay, resolveOvertimeRule, type AttendanceDay, type RuleConfig } from "@hr/rules"
import type { EmployeeFeatures } from "./employee-features.js"

/**
 * 凌晨加班至少 2 倍（2026-12-11 個人開關 earlyMorningDouble）的純函式。不碰 DB：月表版型
 * （hourly-sheet-layout）與薪資引擎入口（employee-features.applyNightPolicy）共用。
 */

/** 凌晨加班的保底倍率（2026-12-11 業主：凌晨 00–06 的加班至少 ×2）。 */
export const EARLY_MORNING_MULTIPLIER = 2

/** 引擎入口的日資料：toAttendanceDay 會多帶 earlyMorningMinutes（結算旗標，只有開了凌晨 ×2 的人才有）。 */
export type PolicyDay = Pick<AttendanceDay, "nightMinutes" | "overtimeMinutes" | "workedMinutes" | "dayType"> &
  Partial<Pick<AttendanceDay, "ptoWork" | "compTimeMinutes" | "overtimeBeyondCapMinutes">> & { earlyMorningMinutes?: number }

/**
 * 某一天實際改以「×2」計的凌晨加班分鐘（純函式；月表／出勤統計表與薪資引擎入口共用同一個判斷，數字一致）。
 *   • 只有開了 earlyMorningDouble、平日、非特休出勤、沒轉補休的日子。
 *   • earlyMorningMinutes（結算旗標）＝「加班那一段」∩ 00–06（從下班往前推的最後幾分鐘）。月加班超額另計
 *     （overtimeBeyondCapMinutes）拿掉的也是當天最晚的分鐘 → 先從凌晨段扣掉超額，剩下留在薪資單的才 ×2。
 *   • 取高者（驗收 B2）：凌晨那段若照原規則＝加班分段倍率（這幾分鐘落在當天最後、最高的那幾段）＋夜間加給倍率
 *     （有「不計夜間加給」＝0）；×2 比較高才換，否則 0（照原規則）。固定加班時薪（overtimeFlatHourly）無法在這裡
 *     比較 → 不換（照原規則，不會少領）。
 */
export function earlyMorningDoubledMinutes(
  features: EmployeeFeatures | null | undefined,
  day: PolicyDay,
  rules: RuleConfig,
): number {
  if (!features?.earlyMorningDouble) return 0
  if (day.dayType !== "workday" || day.ptoWork || (day.compTimeMinutes ?? 0) > 0) return 0
  const kept = Math.max(0, day.overtimeMinutes)
  const beyond = Math.max(0, day.overtimeBeyondCapMinutes ?? 0)
  const early = Math.max(0, Math.min(day.earlyMorningMinutes ?? 0, kept + beyond))
  const x = Math.max(0, Math.min(kept, early - beyond))
  if (x <= 0) return 0
  if (rules.payroll.overtimeFlatHourly !== undefined) return 0
  const rule = resolveOvertimeRule(rules, "weekday_ot")
  if (!rule || rule.compTime) return 0
  const price = (m: number) => priceOvertimeDay(rule, m, undefined, 1, undefined).amount
  const original = price(kept) - price(kept - x) + (features.noNightPremium ? 0 : (x / 60) * rules.night.multiplier)
  const doubled = (x / 60) * EARLY_MORNING_MULTIPLIER
  return doubled > original + 1e-9 ? x : 0
}

