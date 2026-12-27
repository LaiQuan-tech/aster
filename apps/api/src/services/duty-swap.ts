/**
 * 值日生／總機換班（sql/0206 duty_swap_requests）的純邏輯。
 *
 * 三種換法（mode）：
 *   swap_date   跟同事互換日期（對方格子 target_roster_id，同職務）
 *   ask_person  請特定同事代班（target_emp_id，不回換）
 *   open_claim  開放認領（任一同事接）
 *
 * 這裡只放不碰 DB 的判準（建立時防呆、誰能同意／拒絕／取消、待處理筆數），
 * 讓規則可單元測試；真正換格子走 DB 函式 duty_swap_accept()（交易＋鎖列），
 * 請假檢查在 route 以租戶時區查 leave_requests。
 */

export type DutyType = "duty" | "reception"
export type SwapMode = "swap_date" | "ask_person" | "open_claim"
export type SwapStatus = "pending" | "accepted" | "rejected" | "cancelled"

export const DUTY_LABEL: Record<DutyType, string> = {
  duty: "值日",
  reception: "總機",
}

export interface RosterLike {
  id: string
  duty_type: string
  work_date: string
  employee_id: string
}

export interface SwapLike {
  id: string
  duty_type: string
  mode: string
  roster_id: string
  work_date: string
  requester_emp_id: string
  target_roster_id: string | null
  target_work_date: string | null
  target_emp_id: string | null
  status: string
}

/** sql/0206 還沒套用時 PostgREST／Postgres 的錯誤長相（比照其他功能的降級判讀）。 */
export function isSwapTableMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false
  if (error.code === "42P01" || error.code === "PGRST205" || error.code === "PGRST202") return true
  const msg = (error.message ?? "").toLowerCase()
  return msg.includes("duty_swap_requests") || msg.includes("duty_swap_accept")
}

export type CreateSwapError =
  | "not_your_roster"
  | "roster_in_past"
  | "target_required"
  | "target_is_self"
  | "target_type_mismatch"
  | "target_in_past"
  | "target_same_roster"

/**
 * 建立申請前的防呆（不含請假／同日重複輪值，那兩個要查 DB，route 做）：
 * 只能換自己的格子、已過日期不可換、互換必須同職務（值日換值日、總機換總機，
 * 不可跨職務）、對象不能是自己。
 */
export function validateCreateSwap(input: {
  meId: string
  today: string
  mode: SwapMode
  roster: RosterLike
  targetRoster?: RosterLike | null
  targetEmpId?: string | null
}): CreateSwapError | null {
  const { meId, today, mode, roster } = input
  if (roster.employee_id !== meId) return "not_your_roster"
  if (roster.work_date < today) return "roster_in_past"

  if (mode === "swap_date") {
    const target = input.targetRoster
    if (!target) return "target_required"
    if (target.id === roster.id) return "target_same_roster"
    if (target.employee_id === meId) return "target_is_self"
    if (target.duty_type !== roster.duty_type) return "target_type_mismatch"
    if (target.work_date < today) return "target_in_past"
  }
  if (mode === "ask_person") {
    if (!input.targetEmpId) return "target_required"
    if (input.targetEmpId === meId) return "target_is_self"
  }
  return null
}

/** pending 但日期已過＝已過期（不寫回 DB，判讀就好；不可再同意／拒絕）。 */
export function effectiveStatus(swap: Pick<SwapLike, "status" | "work_date">, today: string): SwapStatus | "expired" {
  if (swap.status === "pending" && swap.work_date < today) return "expired"
  return swap.status as SwapStatus
}

/**
 * 誰能處理這筆：
 *   accept  swap_date＝對方格子現任主人；ask_person＝被請的人；
 *           open_claim＝任一非申請人同事。
 *   reject  同 accept 的指定對象（open_claim 沒指定對象，無人可拒絕）。
 *   cancel  只有申請人本人。
 * targetOwnerId＝target_roster 目前的 employee_id（swap_date 才需要）。
 */
export function canDecide(
  swap: SwapLike,
  actorId: string,
  action: "accept" | "reject" | "cancel",
  targetOwnerId?: string | null,
): boolean {
  if (swap.status !== "pending") return false
  if (action === "cancel") return actorId === swap.requester_emp_id
  if (actorId === swap.requester_emp_id) return false
  if (swap.mode === "ask_person") return actorId === swap.target_emp_id
  if (swap.mode === "swap_date") return !!targetOwnerId && actorId === targetOwnerId
  // open_claim
  return action === "accept"
}

/** ESS 首頁／換班頁的待處理筆數：等我決定、開放認領中、我提出待回覆。 */
export function swapCounts(
  swaps: readonly SwapLike[],
  meId: string,
  today: string,
  targetOwnerBySwapId: ReadonlyMap<string, string> = new Map(),
): { awaitingMe: number; openClaims: number; myPending: number } {
  let awaitingMe = 0
  let openClaims = 0
  let myPending = 0
  for (const swap of swaps) {
    if (effectiveStatus(swap, today) !== "pending") continue
    if (swap.requester_emp_id === meId) {
      myPending += 1
    } else if (swap.mode === "open_claim") {
      openClaims += 1
    } else if (canDecide(swap, meId, "accept", targetOwnerBySwapId.get(swap.id))) {
      awaitingMe += 1
    }
  }
  return { awaitingMe, openClaims, myPending }
}
