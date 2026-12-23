import type { BillingRow } from "./billing-store.js"
import { isAdvanceBillingKind } from "./billing-shares.js"
import { isInvoicedBilling } from "./invoiced-guard.js"
import { effectiveBillingAmount } from "./project-money.js"

/**
 * 「已請款」的口徑與舊階段鎖定後還能入帳的期款一致（已請款或已開票，見 routes/billings.ts）——
 * 舊階段收得到的錢＋新階段的合約＝原合約，兩邊不重疊。
 */
export function claimedTotalOf(rows: readonly BillingRow[]): number {
  const cents = rows
    .filter((r) => !isAdvanceBillingKind(r.kind ?? "installment"))
    .filter((r) => !!r.billed_on || isInvoicedBilling(r))
    .reduce((sum, r) => sum + Math.round((effectiveBillingAmount(r) ?? 0) * 100), 0)
  return cents / 100
}
