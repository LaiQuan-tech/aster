import type { AttendanceDay } from "./admin-api";

/**
 * 出勤結算頁的結算狀態。出勤日（attendance_days）只由結算寫入，created_at＝第一次結算的時間，
 * 所以狀態看 API 回的這一欄，不記在畫面上（重新整理不會不見）。
 */
export type SettlementStatus = "unsettled" | "settled";

export const SETTLEMENT_STATUS_LABEL: Record<SettlementStatus, string> = { unsettled: "未結算", settled: "已結算" };

export function settlementStatusOf(row: Pick<AttendanceDay, "created_at">): SettlementStatus {
  return row.created_at ? "settled" : "unsettled";
}

export function filterBySettlement<T extends Pick<AttendanceDay, "created_at">>(rows: readonly T[], filter: "all" | SettlementStatus): T[] {
  return rows.filter((row) => filter === "all" || settlementStatusOf(row) === filter);
}
