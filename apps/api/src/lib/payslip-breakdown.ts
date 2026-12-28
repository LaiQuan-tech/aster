/**
 * 薪資單只取 breakdown 裡用得到的幾個鍵（PostgREST jsonb 路徑 `別名:breakdown->鍵`，保留數字型別），不搬整包明細。
 * 沒有那個鍵、breakdown 是 null 或不是物件 → null，和「整包讀回來再取」的結果相同（數字、字串才會被採用）。
 */
const ALIAS = "bd_"

export const breakdownCols = (keys: readonly string[]): string => keys.map((k) => `${ALIAS}${k}:breakdown->${k}`).join(", ")

/** 把別名欄位組回 `breakdown: { 鍵: 值 }`，計算端照原本的方式讀。 */
export function withBreakdown<T extends object>(row: T, keys: readonly string[]): Omit<T, "breakdown"> & { breakdown: Record<string, unknown> } {
  const out = { ...row } as Record<string, unknown>
  const breakdown: Record<string, unknown> = {}
  for (const k of keys) {
    breakdown[k] = out[`${ALIAS}${k}`] ?? null
    delete out[`${ALIAS}${k}`]
  }
  return { ...(out as T), breakdown } as Omit<T, "breakdown"> & { breakdown: Record<string, unknown> }
}
