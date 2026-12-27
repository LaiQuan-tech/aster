import { effectiveBillingAmount } from "./project-money.js"

/** 請款期別的發票／入帳狀態。規則同 migration 0222 的 GENERATED 欄位，兩邊要一起改。 */
export type InvoiceStatus = "not_required" | "pending" | "issued"
export type DepositStatus = "pending" | "partial" | "received"

export function invoiceStatusOf(row: { kind?: string | null; invoice_no: string | null; invoiced_on: string | null }): InvoiceStatus {
  if (row.invoiced_on || row.invoice_no) return "issued"
  return row.kind === "guild_advance" ? "not_required" : "pending"
}

export function depositStatusOf(
  row: Parameters<typeof effectiveBillingAmount>[0] & { received_on: string | null; received_amount: string | number | null },
): DepositStatus {
  if (!row.received_on) return "pending"
  const due = effectiveBillingAmount(row)
  if (row.received_amount === null || due === null) return "received"
  return Number(row.received_amount) < due ? "partial" : "received"
}
