/**
 * GET /notifications 分頁（2026-12）：後端一次最多回 1000 則，回應帶 `nextOffset`（還有更舊的通知時是下一頁的 offset，
 * 否則 null；舊版後端沒有這個欄位＝當作沒有下一頁）。前端用「載入更多」接著讀，超過 1000 則也看得到。
 * ESS（ess-api）與後台（admin-api）共用。
 */

/** 回應的 nextOffset；缺欄位（舊後端）或不是數字 → null（沒有下一頁）。 */
export function nextOffsetOf(res: { nextOffset?: number | null }): number | null {
  return typeof res.nextOffset === "number" && Number.isFinite(res.nextOffset) ? res.nextOffset : null;
}

/**
 * 把下一頁接在目前清單後面。依 id 去重：讀第一頁之後若有新通知進來，offset 會整體往後推一格，
 * 下一頁開頭會重複上一頁的最後幾則——重複的略過。
 */
export function appendNotificationPage<T extends { id: string }>(current: T[], page: T[]): T[] {
  if (page.length === 0) return current;
  const seen = new Set(current.map((row) => row.id));
  const fresh = page.filter((row) => !seen.has(row.id));
  return fresh.length === 0 ? current : [...current, ...fresh];
}
