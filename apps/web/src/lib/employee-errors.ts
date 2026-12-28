/**
 * 員工管理（列表與內頁共用）的 API 錯誤 → 中文。`apiFetch` 的訊息形如 `[422] weak_password`：
 * 先抽出代碼再查各對照表；查不到就用 apiErrorMessage 的白話說明，不顯示代碼。
 * 原本寫在 admin/employees/page.tsx 裡，2026-10-26 員工內頁上線後搬來共用。
 */
import { apiErrorMessage } from "./api-client";
import { accountErrorMessage } from "./auth-api";
import { companyErrorMessage } from "./employee-company";
import { parseApiErrorCode } from "./employee-actions";

export function describeEmployeeError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : "";
  const code = parseApiErrorCode(raw);
  const probe = code ?? raw;
  // 個人出勤設定（2026-10-13）的兩個錯誤碼。
  if (probe === "shift_not_found") return "選的班別不存在（可能剛被刪除），請重新選擇";
  // schema_not_ready：個人班別與在家打卡（0068）或所屬公司（0072）的資料庫更新還沒套。
  if (probe === "schema_not_ready") return "資料庫尚未套用最新更新（員工個人設定或所屬公司），請洽系統維護人員";
  // 可看集團財務（2026-10-26）：只有老闆或平台管理員能改。
  if (probe === "group_financials_grant_forbidden") return "只有平台管理員（老闆）可以設定「可看集團財務」";
  if (probe === "emp_no_taken") return "這個工號已經有人使用，請換一個";
  if (probe === "terminated_before_hire") return "離職日不能早於到職日";
  const companyMsg = companyErrorMessage(code);
  if (companyMsg) return companyMsg;
  const translated = accountErrorMessage(new Error(probe), "");
  if (translated && translated !== probe) return translated;
  return apiErrorMessage(err, fallback);
}

/** 單筆邀請被略過的原因（bulk-invite 的 row.error，格式「代碼: 中文說明」）→ 給人看的中文。 */
export function describeInviteRowError(rowError: string, fallback: string): string {
  const m = /^(emp_no_taken|emp_no_already_bound|ambiguous_emp_no|ambiguous_name):\s*(.+)$/.exec(rowError);
  return m?.[2] ?? describeEmployeeError(new Error(rowError), fallback);
}
