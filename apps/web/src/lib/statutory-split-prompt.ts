/**
 * 法定額度超過時要人確認的 409（2026-12-24，API services/statutory-leave-split.ts）：
 *   • 送單 statutory_split_confirm_required：員工確認「拆成哪兩段、各扣多少」。
 *   • 核准 personal_over_limit_consent_required：事假一年超過 14 日，主管要明確同意。
 *   • 核准 statutory_leave_review_required：請假期限已過、事件資料不全，簽核人看過後同意（同上，帶 overLimitConsent）。
 *   • 核准 statutory_split_employee_confirm_required：員工還沒確認拆分，簽核人不能代為同意，只顯示說明。
 * 說明文字由 API 組好放在 body.message，這裡只負責認錯誤碼與取文字。
 */

export const STATUTORY_SPLIT_CONFIRM_REQUIRED = "statutory_split_confirm_required";
export const PERSONAL_OVER_LIMIT_CONSENT_REQUIRED = "personal_over_limit_consent_required";
export const STATUTORY_REVIEW_CONSENT_REQUIRED = "statutory_leave_review_required";
export const SPLIT_EMPLOYEE_CONFIRM_REQUIRED = "statutory_split_employee_confirm_required";

const FALLBACK: Record<string, string> = {
  [STATUTORY_SPLIT_CONFIRM_REQUIRED]: "要確認：這張假單已達法定額度，超過的部分會改以事假計（不給薪）。",
  [PERSONAL_OVER_LIMIT_CONSENT_REQUIRED]: "這張單會讓事假一年超過 14 日，建議先請員工改請特休；要核准需由你明確同意。",
  [STATUTORY_REVIEW_CONSENT_REQUIRED]: "這張假單的請假期限或事件資料需要你確認，確認無誤再核准。",
  [SPLIT_EMPLOYEE_CONFIRM_REQUIRED]: "這張單要拆成兩段，員工還沒確認，已通知員工確認；確認後再核准。",
};

const textOf = (message: unknown, code: string) => (typeof message === "string" && message.trim() ? message : FALLBACK[code]!);

/** apiFetch 丟出的錯誤是不是指定的確認碼；是 → 要顯示的說明，不是 → null。 */
export function statutoryPromptText(err: unknown, code: string): string | null {
  if (!(err instanceof Error)) return null;
  const e = err as Error & { code?: string; body?: { message?: unknown } | null };
  return e.code === code ? textOf(e.body?.message, code) : null;
}

const CONSENT_CODES: readonly unknown[] = [PERSONAL_OVER_LIMIT_CONSENT_REQUIRED, STATUTORY_REVIEW_CONSENT_REQUIRED];

/** 核准失敗是不是「簽核人同意就可以過」；是 → 要顯示的說明。 */
export const consentPromptText = (err: unknown): string | null =>
  statutoryPromptText(err, PERSONAL_OVER_LIMIT_CONSENT_REQUIRED) ?? statutoryPromptText(err, STATUTORY_REVIEW_CONSENT_REQUIRED);

/** 批次核准逐張結果（{ error, message }）是不是需要主管同意。 */
export function overLimitConsentItemText(item: unknown): string | null {
  const r = item as { error?: unknown; message?: unknown } | null;
  return r && CONSENT_CODES.includes(r.error) ? textOf(r.message, r.error as string) : null;
}

/** 核准失敗（丟出的錯誤或批次逐張結果）是因為員工還沒確認拆分 → 說明；不是 → null。 */
export function employeeConfirmText(errOrItem: unknown): string | null {
  const r = errOrItem as { error?: unknown; message?: unknown } | null;
  if (r && !(r instanceof Error) && r.error === SPLIT_EMPLOYEE_CONFIRM_REQUIRED) return textOf(r.message, SPLIT_EMPLOYEE_CONFIRM_REQUIRED);
  return statutoryPromptText(errOrItem, SPLIT_EMPLOYEE_CONFIRM_REQUIRED);
}

/** 409 說明附的拆分時數（確認時一併送回，API 比對畫面看到的跟現在算的一不一樣）。 */
export function promptSplitHours(err: unknown): number {
  const hours = Number((err as { body?: { split?: { hours?: unknown } | null } | null } | null)?.body?.split?.hours ?? 0);
  return Number.isFinite(hours) ? hours : 0;
}
