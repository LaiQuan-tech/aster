/**
 * 報銷單列表補「憑證數」（attachment_count）——後台費用核銷「本期單據」有憑證才顯示「憑證（N）」連結
 * （2026-12 業主：有資料才顯示）。
 *
 * 批次查詢：`expense_claim_attachments` 以 tenant_id ＋ `in(claim_id, …)` 撈 claim_id，在記憶體裡數
 * （id 多時每 200 張一批；每批用 `.range()` 分頁撈完，不被 max-rows 1000 截斷），不會一張單打一次（無 N+1）。
 * 查詢失敗只記 log、不帶 attachment_count，不讓整個列表 500。
 * 只補欄位、不改列：呼叫端已做好租戶與權限過濾（財務角色全租戶／其他人只看自己），這裡只對「已經可見的單」計數，
 * 而且同樣帶 tenant_id，不會數到別租戶的附件。
 */
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { chunk, selectAllPages } from "../lib/select-all-pages.js"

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

/**
 * 撈出這些單的全部附件列並計數。每批 `in()` 都用 `.range()` 分頁撈完（selectAllPages）——
 * PostgREST max-rows（預設 1000）會靜默截斷，附件多時會被算少、甚至誤判「缺憑證」。
 */
async function loadAttachmentCounts(tenantId: string, ids: string[]): Promise<Map<string, number>> {
  const all: Array<{ claim_id: unknown }> = []
  for (const batch of chunk(ids, IN_CHUNK)) {
    const rows = await selectAllPages<{ claim_id: unknown }>(
      (from, to) =>
        supabaseAdmin
          .from("expense_claim_attachments")
          .select("id, claim_id")
          .eq("tenant_id", tenantId)
          .in("claim_id", batch)
          .order("id", { ascending: true })
          .range(from, to),
      "expense attachment counts",
    )
    all.push(...rows)
  }
  return countAttachmentsByClaim(all)
}

/**
 * 每列加上 `attachment_count`（沒有附件＝0）；空陣列不查 DB。
 * 計數查詢失敗**不擋列表**：記 log、原列照回（不帶 attachment_count），前端退回顯示不帶數字的「憑證」連結。
 */
export async function withAttachmentCounts<T extends { id: string }>(
  tenantId: string,
  claims: T[],
): Promise<Array<T & { attachment_count?: number }>> {
  if (claims.length === 0) return []
  let counts: Map<string, number>
  try {
    counts = await loadAttachmentCounts(tenantId, [...new Set(claims.map((c) => c.id))])
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), tenantId }, "GET /expenses: 憑證數計算失敗，略過 attachment_count")
    return claims
  }
  return claims.map((c) => ({ ...c, attachment_count: counts.get(c.id) ?? 0 }))
}
