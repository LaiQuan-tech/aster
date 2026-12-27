/**
 * 值日生／總機換班 client（後端 apps/api/src/routes/duty-swaps.ts，sql/0206）。
 * 型別手抄：web 與 api 是各自的 build 邊界（比照 people-extras-api）。
 */
import { apiFetch } from "./api-client";
import type { DutyType } from "./people-extras-api";

export type SwapMode = "swap_date" | "ask_person" | "open_claim";
export type SwapStatus = "pending" | "accepted" | "rejected" | "cancelled" | "expired";

export const SWAP_MODE_LABEL: Record<SwapMode, string> = {
  swap_date: "互換日期",
  ask_person: "請同事代班",
  open_claim: "開放認領",
};

export const SWAP_STATUS_LABEL: Record<SwapStatus, string> = {
  pending: "待回覆",
  accepted: "已成立",
  rejected: "已拒絕",
  cancelled: "已取消",
  expired: "已過期",
};

export interface DutyBoardRow {
  id: string;
  duty_type: DutyType;
  work_date: string;
  employee_id: string;
  employeeName: string | null;
}

export interface DutySwap {
  id: string;
  duty_type: DutyType;
  mode: SwapMode;
  roster_id: string;
  work_date: string;
  requester_emp_id: string;
  target_roster_id: string | null;
  target_work_date: string | null;
  target_emp_id: string | null;
  note: string | null;
  status: Exclude<SwapStatus, "expired">;
  effective_status: SwapStatus;
  accepted_by_emp_id: string | null;
  decided_at: string | null;
  created_at: string;
  requesterName: string | null;
  counterpartId: string | null;
  counterpartName: string | null;
  acceptedByName: string | null;
}

export interface DutySwapOverview {
  /** false＝sql/0206 未套用（換班待啟用），排班本身照常顯示。 */
  ready: boolean;
  meId: string;
  today: string;
  mine: DutyBoardRow[];
  board: DutyBoardRow[];
  colleagues: { id: string; name: string }[];
  swaps: DutySwap[];
  counts: { awaitingMe: number; openClaims: number; myPending: number };
  message?: string;
}

export function getDutySwapOverview() {
  return apiFetch<DutySwapOverview>("/duty-swaps/overview");
}

export function createDutySwap(body: {
  rosterId: string;
  mode: SwapMode;
  targetRosterId?: string;
  targetEmpId?: string;
  note?: string;
}) {
  return apiFetch<{ swap: DutySwap }>("/duty-swaps", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function decideDutySwap(id: string, action: "accept" | "reject" | "cancel") {
  return apiFetch<{ id?: string; status?: string }>(`/duty-swaps/${id}/${action}`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function listDutySwapsAdmin() {
  return apiFetch<{ ready: boolean; swaps: DutySwap[]; message?: string }>("/duty-swaps/admin");
}
