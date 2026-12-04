/**
 * 費用核銷「本期單據」每列的憑證格（components/finance/ExpensesSection.tsx ClaimList）。
 *
 * 2026-12 業主「有資料才顯示」：GET /expenses 每張單帶 attachment_count（API 一次批次查詢）。
 *   • 有憑證（N > 0）           → 「憑證（N）」連結（展開才抓 signed URL）
 *   • 沒憑證、類別要求憑證      → 紅字「缺憑證」，不給連結（合規警示保留，點開也沒東西）
 *   • 沒憑證、類別免附          → 「免附」
 *   • 舊版 API 沒帶數字（未知） → 照舊：要求憑證的給「憑證」連結，免附的顯示「免附」
 */
import { hasCount } from "./visible-columns";

export type ReceiptCell = { kind: "link"; label: string } | { kind: "missing" } | { kind: "exempt" };

export function receiptCellOf(
  count: number | null | undefined,
  needsReceipt: boolean,
  open = false,
): ReceiptCell {
  if (typeof count !== "number") return needsReceipt ? { kind: "link", label: open ? "收合" : "憑證" } : { kind: "exempt" };
  if (hasCount(count)) return { kind: "link", label: open ? `收合（${count}）` : `憑證（${count}）` };
  return needsReceipt ? { kind: "missing" } : { kind: "exempt" };
}
