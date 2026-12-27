import { columnsExist } from "../lib/schema-compat.js"

/**
 * 加班超額另計：系統金額與手改金額分開存（sql/0213，2026-12-27 業主規則「系統算的金額都要能手動改，且不被重算蓋掉」）。
 *
 *   calculated_amount  系統依月表算的金額——月表重開、重新核准只更新這一欄
 *   override_amount    人資手改的金額（NULL＝沒改）；要附 override_reason
 *   amount             最終金額＝override_amount ?? calculated_amount；報表、首頁待發、匯出照舊讀這一欄
 *
 * 月表重開作廢期間 amount 歸 0（避免與薪資重複給付，判斷見 overtime-void.ts），calculated_amount、override_amount 留著。
 * 重新核准時（reapprovedAmounts）：
 *   • 系統金額和手改當時一樣 → 手改的帶回
 *   • 系統金額變了（超額時數或算法變了），或已經沒有超額 → 手改**不套用**並清掉，amount 回到新的系統金額，提醒人資重新確認
 *     （手改是針對「當時那個系統數字」談出來的，數字變了就不能默默沿用）。
 *
 * 鎖：只有「已付款」與「作廢中」不能改。已發薪鎖定的月份**不擋**——另計本來就是月結後才付現。
 *
 * 只有 source='beyond_cap'（月表自動產生）的列有「系統金額」；
 * source='manual' 是人資自己補登的數字，沒有系統金額可比。
 *
 * 欄位還沒套用時（columnsExist＝false）一律照舊只讀寫 amount。
 */
export const OT_OVERRIDE_COLS = "calculated_amount, override_amount, override_reason, overridden_by_emp_id, overridden_at"

export const overtimeSettlementsHaveOverride = () => columnsExist("overtime_settlements", OT_OVERRIDE_COLS)

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * 這一列的系統金額。舊資料（calculated_amount 沒填、也沒手改過）把現有 amount 當系統金額——
 * 那時候沒有分開存，第一次手改時才有東西可以還原。
 */
export function systemAmountOf(row: { calculated_amount?: unknown; override_amount?: unknown; amount?: unknown }): number | null {
  const calculated = toNum(row.calculated_amount)
  if (calculated !== null) return calculated
  return toNum(row.override_amount) === null ? toNum(row.amount) : null
}

/**
 * 月表重新核准後這一列的金額欄位。`previous`＝列上現有的系統金額與手改金額（作廢期間仍留著）。
 * `dropped`＝沒有套用、被清掉的手改金額（null＝沒有手改，或手改照舊帶回）。
 */
export function reapprovedAmounts(
  minutes: number,
  computed: number | null,
  previous: { calculated_amount?: unknown; override_amount?: unknown },
): { amount: number | null; calculated: number | null; keepOverride: boolean; dropped: number | null; reason: "no_beyond_cap" | "system_changed" | null } {
  const calculated = minutes > 0 ? computed : 0
  const override = toNum(previous.override_amount)
  if (override === null) return { amount: calculated, calculated, keepOverride: false, dropped: null, reason: null }
  if (minutes <= 0) return { amount: 0, calculated, keepOverride: false, dropped: override, reason: "no_beyond_cap" }
  if (toNum(previous.calculated_amount) !== calculated) return { amount: calculated, calculated, keepOverride: false, dropped: override, reason: "system_changed" }
  return { amount: override, calculated, keepOverride: true, dropped: null, reason: null }
}
