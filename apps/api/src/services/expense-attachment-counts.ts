/**
 * 報銷單列表補「憑證數」（attachment_count）——後台費用核銷「本期單據」有憑證才顯示「憑證（N）」連結
 * （2026-12 業主：有資料才顯示）。
 *
 * 只做一次批次查詢：`expense_claim_attachments` 以 tenant_id ＋ `in(claim_id, …)` 撈 claim_id，
 * 在記憶體裡數（id 多時分批，避免 query string 過長），不會一張單打一次（無 N+1）。
 * 只補欄位、不改列：呼叫端已做好租戶與權限過濾（財務角色全租戶／其他人只看自己），這裡只對「已經可見的單」計數，
 * 而且同樣帶 tenant_id，不會數到別租戶的附件。
 */
import { supabaseAdmin } from "../lib/supabase.js"

/** PostgREST 的 `in()` 走 query string；id 太多會撞 URL 長度上限，分批查（與 request-enrich 相同）。 */
const IN_CHUNK = 200

/** 純函式：附件列 → 每張單的附件數。 */
export function countAttachmentsByClaim(rows: ReadonlyArray<{ claim_id: unknown }>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const r of rows) {
    if (typeof r.claim_id !== "string") continue
    counts.set(r.claim_id, (counts.get(r.claim_id) ?? 0) + 1)
  }
  return counts
}

/** 每列加上 `attachment_count`（沒有附件＝0）；空陣列不查 DB。 */
export async function withAttachmentCounts<T extends { id: string }>(
  tenantId: string,
  claims: T[],
): Promise<Array<T & { attachment_count: number }>> {
  if (claims.length === 0) return []
  const ids = [...new Set(claims.map((c) => c.id))]
  const all: Array<{ claim_id: unknown }> = []
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data, error } = await supabaseAdmin
      .from("expense_claim_attachments")
      .select("claim_id")
      .eq("tenant_id", tenantId)
      .in("claim_id", ids.slice(i, i + IN_CHUNK))
    if (error) throw new Error(`expense attachment counts: ${error.message}`)
    all.push(...((data ?? []) as Array<{ claim_id: unknown }>))
  }
  const counts = countAttachmentsByClaim(all)
  return claims.map((c) => ({ ...c, attachment_count: counts.get(c.id) ?? 0 }))
}
