import { columnsExist } from "../lib/schema-compat.js"

/**
 * 加班超額另計：系統金額與手改金額分開存（sql/0212，2026-12-27 業主規則「系統算的金額都要能手動改，且不被重算蓋掉」）。
 *
 *   calculated_amount  系統依月表算的金額——月表重開、重新核准只更新這一欄
 *   override_amount    人資手改的金額（NULL＝沒改）；要附 override_reason
 *   amount             最終金額＝override_amount ?? calculated_amount；報表、首頁待發、匯出照舊讀這一欄
 *
 * 月表重開作廢期間 amount 歸 0（避免與薪資重複給付，判斷見 overtime-void.ts），override_amount 留著，
 * 重新核准（分鐘 > 0）時自動帶回。只有 source='beyond_cap'（月表自動產生）的列有「系統金額」；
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

/** 月表重算後的最終金額：沒有超額分鐘＝0；有手改就用手改的，否則用系統算的。 */
export function effectiveBeyondCapAmount(minutes: number, calculated: number | null, override: unknown): number | null {
  if (minutes <= 0) return 0
  return toNum(override) ?? calculated
}
