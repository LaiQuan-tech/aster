/** 舊階段「被取代前沒發的獎金」：後端 routes/project-duplicate.ts。 */
import { apiFetch } from "./api-client"

export type ReplacedUnpaidDecision = "include" | "exclude"

export interface ReplacedUnpaidResponse {
  /** null＝沒有未發。 */
  unpaid: {
    replacedOn: string
    total: number
    /** null＝待老闆確認。 */
    decision: ReplacedUnpaidDecision | null
    members: Array<{ employeeId: string; name: string | null; amount: number }>
  } | null
  /** 只有老闆（或平台管理員）能決定。 */
  canDecide: boolean
}

export function getReplacedUnpaid(projectId: string) {
  return apiFetch<ReplacedUnpaidResponse>(`/projects/${projectId}/replaced-unpaid-bonus`)
}

export function putReplacedUnpaid(projectId: string, body: { decision: ReplacedUnpaidDecision | null; expectedTotal: number }) {
  return apiFetch<ReplacedUnpaidResponse>(`/projects/${projectId}/replaced-unpaid-bonus`, { method: "PUT", body: JSON.stringify(body) })
}
