/**
 * 申請單列表的三種附加資訊一起讀：顯示欄位（request-enrich）、剩餘假摘要（leave-balance-summary）、
 * 法定假資訊（statutory-request-info）。三者只看原始列、互不依賴 → 同時發出，再照原順序合併；
 * 欄位與鍵的順序跟「補齊 → 附剩餘假 → 附法定假」逐步做完全相同。
 */
import { early } from "../lib/parallel.js"
import { attachLeaveBalances, type SummarizableRow } from "./leave-balance-summary.js"
import { enrichRequestRows, type EnrichableRow } from "./request-enrich.js"
import { loadStatutoryInfo, mergeStatutoryInfo } from "./statutory-request-info.js"

/** `balances` 不帶＝不附剩餘假（員工看自己的單）。 */
export async function withRequestExtras<T extends EnrichableRow & SummarizableRow>(
  tenantId: string,
  rows: T[],
  balances?: { only?: (r: T) => boolean; hr: boolean },
) {
  const enrichedP = early(() => enrichRequestRows(tenantId, rows))
  const balancedP = balances ? early(() => attachLeaveBalances(tenantId, rows, balances)) : null
  const statutoryP = early(() => loadStatutoryInfo(tenantId, rows))

  const enriched = await enrichedP
  const balanced = balancedP ? await balancedP : null
  // 兩支都逐列對應（同長度、同順序）；沒有摘要的列不加鍵。
  const merged = enriched.map((r, i) => {
    const b = balanced?.[i]
    return b?.leaveBalance ? { ...r, leaveBalance: b.leaveBalance, leaveBalancesByType: b.leaveBalancesByType } : r
  })
  return mergeStatutoryInfo(merged, await statutoryP)
}
