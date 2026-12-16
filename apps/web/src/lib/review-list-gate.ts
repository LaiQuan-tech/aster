/**
 * 員工端出勤月表頁「待我審核」清單（GET /attendance-sheets?status=submitted&scope=mine）什麼時候可以不抓。
 *
 * 依據後端實際規則（apps/api/src/routes/attendance-sheets.ts，2026-12-16 讀碼）：scope=mine 不論角色（含 HR／會計）
 * 只列「本人＋我管的部門（managedDeptIds：departments.manager_emp_id／manager_emp_ids 含我、連子部門；非在職不算）」，
 * 而頁面會再濾掉本人 → 清單能有東西的唯一條件是「我管至少一個部門」。/me 的 isManager 正是同一張 departments 表、
 * 同兩個欄位、同樣要求在職算出來的（apps/api/src/routes/me.ts isDeptManager）。
 *
 * 所以只有 /me 已經拿到、而且明確回 isManager === false 時才跳過（結果必定是空清單）；/me 還沒回來、失敗、
 * 舊版 API 沒這個欄位（undefined）→ 照常抓，寧可多打一支也不漏掉該審的單。代理人／自訂簽核鏈不走這個清單
 * （那些在「簽核」分頁），不受影響。
 */
export function canSkipReviewList(me: { isManager?: boolean | null } | null | undefined): boolean {
  return !!me && me.isManager === false;
}
