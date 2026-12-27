/**
 * 員工生命週期狀態的唯一口徑（2026-12-27 盤點簡化）。
 *
 * employees 只存三個「事實」，不存推導出來的狀態：
 *   • hire_date      到職日（NULL＝舊資料沒填，視為一直在職）
 *   • terminated_at  離職日（最後上班日；NULL＝沒排定離職）
 *   • status         帳號／權限開關：'active' | 'inactive'。
 *                    ⚠️ 它不是「在不在職」——停用只收回管理／簽核權限，
 *                    不停用登入（見 apps/api lib/actor-status.ts），
 *                    而且可以跟離職日獨立組合：
 *                      active ＋ 未來離職日 ＝ 已排定離職、到期前照常上班簽核
 *                      inactive ＋ 未來離職日 ＝ 離職日前先收權限（交接期）
 *                      inactive ＋ 無離職日 ＝ 單純停用（舊資料／暫停）
 *                      active ＋ 已過離職日 ＝ HR 只填了日期、還沒按停用（不一致的舊資料）
 *                    「現在處於哪個階段」一律用 deriveEmploymentState 推導，
 *                    不要再新增欄位存它，也不要各頁自己拼 status＋日期判斷。
 *
 * 試用期：系統沒有試用期欄位／狀態（2026-12-27 全庫盤點確認），
 * 到職後直接是在職；要加試用期請先在這裡定義階段，不要另開布林欄位。
 */

/** employees.status 的合法值（帳號／權限開關）。寫入端一律收斂成這兩個。 */
export const EMPLOYEE_ACCOUNT_STATUSES = ["active", "inactive"] as const;
export type EmployeeAccountStatus = (typeof EMPLOYEE_ACCOUNT_STATUSES)[number];

/**
 * 舊資料／外部匯入可能出現的同義字 → 標準值。'terminated' 等在所有既有判斷裡
 * 本來就被當成「非 active」，收斂成 'inactive' 不改變任何權限／顯示語意。
 * 認不得的值回 null（寫入端應擋下，不要默默存進去變成一個沒人認得的狀態）。
 */
const STATUS_SYNONYMS: Record<string, EmployeeAccountStatus> = {
  active: "active",
  inactive: "inactive",
  terminated: "inactive",
  disabled: "inactive",
  resigned: "inactive",
  left: "inactive",
};

export function canonicalEmployeeStatus(
  value: string | null | undefined,
): EmployeeAccountStatus | null {
  if (value === null || value === undefined) return null;
  return STATUS_SYNONYMS[value.trim().toLowerCase()] ?? null;
}

/**
 * 權限閘門用：status 是不是 active。缺值（null/undefined，舊資料／假資料沒帶）
 * 視為 active（DB 欄位 NOT NULL DEFAULT 'active'）；空字串與其他任何值都不是
 * active——存了值就照值判斷。顯示／選人判斷請用 isEmployeeActiveOn，兩者對
 * 空字串的處理不同是刻意的（見該函式註解），sql/0203 會把空字串正規化掉。
 */
export function isActiveEmployeeStatus(status: string | null | undefined): boolean {
  return (status ?? "active") === "active";
}

export type EmploymentLifecycleFields = {
  status?: string | null;
  hire_date?: string | null;
  terminated_at?: string | null;
};

/**
 * 推導出的生命週期階段（不存 DB）：
 *   pre_hire    未到職（到職日在未來）
 *   active      在職
 *   leaving     已排定離職（離職日在未來，含離職當天；仍在職、照常簽核）
 *   deactivated 已停用（帳號開關關了，但離職日還沒到／沒填離職日）
 *   terminated  已離職（離職日已過，不論 status 還寫什麼）
 */
export type EmploymentState = "pre_hire" | "active" | "leaving" | "deactivated" | "terminated";

export const EMPLOYMENT_STATE_LABELS: Record<EmploymentState, string> = {
  pre_hire: "未到職",
  active: "在職",
  leaving: "已排定離職",
  deactivated: "已停用",
  terminated: "已離職",
};

function day(value: string | null | undefined): string | null {
  return value ? value.slice(0, 10) : null;
}

/**
 * 某員工在 `today`（'YYYY-MM-DD'，呼叫端給租戶當地日期）處於哪個階段。
 * 優先序：離職日已過 ＞ 已停用 ＞ 未到職 ＞ 已排定離職 ＞ 在職。
 *   • 離職日已過最優先：HR 只填日期沒按停用的舊資料也算已離職（與 web 列表一致）。
 *   • 已停用次之：離職日前先收權限的人，階段是「已停用」不是「已排定離職」。
 *   • status 缺值／空字串視為 active（舊 API 沒帶欄位時不要把所有人藏掉）。
 *   • terminated_at 早於 hire_date＝上一段任職留下的舊離職日（再任後沒清掉的
 *     舊資料，見 web defaultTerminationDate）：不算已離職，忽略該日期。
 */
export function deriveEmploymentState(
  employee: EmploymentLifecycleFields,
  today: string,
): EmploymentState {
  const hire = day(employee.hire_date);
  let term = day(employee.terminated_at);
  if (term && hire && term < hire) term = null;
  if (term && term < today) return "terminated";
  const status = employee.status ?? "active";
  if (status !== "" && status !== "active") return "deactivated";
  if (hire && hire > today) return "pre_hire";
  if (term) return "leaving";
  return "active";
}

/**
 * 顯示／選人用「今天還算不算在職」：在職、已排定離職（含離職當天）、未到職
 * 都算（未到職者本來就會出現在選人清單，行為與簡化前一致）；
 * 已停用、已離職不算。等價於舊 web isEmployeeActive。
 */
export function isEmployeeActiveOn(
  employee: EmploymentLifecycleFields,
  today: string,
): boolean {
  const state = deriveEmploymentState(employee, today);
  return state === "active" || state === "leaving" || state === "pre_hire";
}

/**
 * 「某天在不在職」的日期口徑（人數統計、薪資在職日數用）：
 * 到職日 ≤ 那天，且（沒有離職日，或離職日 ≥ 那天）。沒填到職日視為一直在職。
 * 不看 status：停用帳號但沒填離職日的人照算在職（與 /dashboard/headcount 一致）。
 * 與 deriveEmploymentState 的差別：這裡問的是「那一天的在職事實」，
 * 那裡問的是「現在的階段（含帳號開關）」。
 */
export function isEmployedOn(
  employee: { hire_date?: string | null; terminated_at?: string | null },
  dayKey: string,
): boolean {
  const hire = day(employee.hire_date);
  const hired = hire ?? "0000-01-01";
  let term = day(employee.terminated_at);
  // terminated_at 早於 hire_date＝上一段任職的殘留（hire_date 是本段到職日）：
  // 本段期間內不該被它排除，空檔期本來就被 hired <= dayKey 擋掉。
  if (term && hire && term < hire) term = null;
  return hired <= dayKey && (!term || term >= dayKey);
}

/**
 * 招募管線的單一真相：offers.status 是事實，candidates.status 是它的投影。
 * offer 送出 → 候選人至少到 'offered'；offer 被接受 → 'hired'。
 * 只往前推、不倒退：已 'hired'／'rejected' 的候選人不被後來的 offer 動作改掉
 * （拒絕一張 offer 不代表候選人被淘汰，可能還有另一張）。
 * 回傳候選人應該變成的狀態；不用變回 null。
 */
export function candidateStatusAfterOffer(
  candidateStatus: string | null | undefined,
  offerStatus: string | null | undefined,
): "offered" | "hired" | null {
  const current = candidateStatus ?? "new";
  if (current === "hired" || current === "rejected") return null;
  if (offerStatus === "accepted") return "hired";
  if (offerStatus === "sent" && current !== "offered") return "offered";
  return null;
}
