/**
 * 後台報銷明細（GET /expenses 財務視角）補上「綁定的出差單」與「綁定的預支」摘要。
 *
 * 財務角色在同一頁的預支清單（GET /advances）本來就看得到同樣的摘要，這裡沒有放寬可見範圍；
 * 出差單只給種類、日期、地點，不帶事由。讀取失敗只記 log、不帶摘要，不讓整個列表 500。
 */
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { chunk } from "../lib/select-all-pages.js"
import { loadRequestSummaries, withRequestSummaries, type AdvanceRequestSummary } from "./advance-settlement.js"

export interface ClaimLinkRow {
  id: string
  trip_request_id?: string | null
  advance_id?: string | null
}

export type ClaimTrip = Pick<AdvanceRequestSummary, "id" | "kind" | "start_at" | "end_at" | "location" | "trip_type" | "trip_scope">

export interface ClaimAdvance {
  id: string
  kind: string
  amount: string | number
  status: string
  paid_at: string | null
  created_at: string
  request: AdvanceRequestSummary | null
}

const uniqueIds = (ids: Array<string | null | undefined>): string[] => Array.from(new Set(ids.filter((id): id is string => !!id)))

async function loadAdvances(tenantId: string, ids: string[]): Promise<Map<string, ClaimAdvance>> {
  const rows: Array<Omit<ClaimAdvance, "request"> & { request_id: string | null }> = []
  for (const batch of chunk(ids, 100)) {
    const { data, error } = await supabaseAdmin
      .from("advances")
      .select("id, kind, amount, status, paid_at, created_at, request_id")
      .eq("tenant_id", tenantId)
      .in("id", batch)
    if (error) throw new Error(`expense claim links (advances): ${error.message}`)
    rows.push(...((data ?? []) as unknown as typeof rows))
  }
  const withRequests = await withRequestSummaries(tenantId, rows)
  return new Map(withRequests.map(({ request_id: _requestId, ...a }) => [a.id, a]))
}

export async function withClaimLinks<T extends ClaimLinkRow>(
  tenantId: string,
  claims: T[],
): Promise<Array<T & { trip?: ClaimTrip | null; advance?: ClaimAdvance | null }>> {
  const tripIds = uniqueIds(claims.map((c) => c.trip_request_id))
  const advanceIds = uniqueIds(claims.map((c) => c.advance_id))
  if (tripIds.length === 0 && advanceIds.length === 0) return claims
  try {
    const [trips, advances] = await Promise.all([loadRequestSummaries(tenantId, tripIds), loadAdvances(tenantId, advanceIds)])
    return claims.map((c) => {
      const t = c.trip_request_id ? trips.get(c.trip_request_id) : undefined
      return {
        ...c,
        trip: t
          ? { id: t.id, kind: t.kind, start_at: t.start_at, end_at: t.end_at, location: t.location, trip_type: t.trip_type, trip_scope: t.trip_scope }
          : null,
        advance: (c.advance_id && advances.get(c.advance_id)) || null,
      }
    })
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), tenantId }, "GET /expenses: 綁定的出差單／預支讀取失敗，略過")
    return claims
  }
}
