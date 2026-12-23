/**
 * 法定額度超過時要人確認的兩種 409（2026-12-24，API services/statutory-leave-split.ts）：
 *   • 送單 statutory_split_confirm_required：員工確認「拆成哪兩段、各扣多少」。
 *   • 核准 personal_over_limit_consent_required：事假一年超過 14 日，主管要明確同意。
 * 說明文字由 API 組好放在 body.message，這裡只負責認錯誤碼與取文字。
 */

export const STATUTORY_SPLIT_CONFIRM_REQUIRED = "statutory_split_confirm_required";
export const PERSONAL_OVER_LIMIT_CONSENT_REQUIRED = "personal_over_limit_consent_required";

const FALLBACK: Record<string, string> = {
  [STATUTORY_SPLIT_CONFIRM_REQUIRED]: "這張假單超過法定額度，超過的部分會改以事假計（不給薪）。",
  [PERSONAL_OVER_LIMIT_CONSENT_REQUIRED]: "這張單會讓事假一年超過 14 日，建議先請員工改請特休；要核准需由你明確同意。",
};

const textOf = (message: unknown, code: string) => (typeof message === "string" && message.trim() ? message : FALLBACK[code]!);

/** apiFetch 丟出的錯誤是不是指定的確認碼；是 → 要顯示的說明，不是 → null。 */
export function statutoryPromptText(err: unknown, code: string): string | null {
  if (!(err instanceof Error)) return null;
  const e = err as Error & { code?: string; body?: { message?: unknown } | null };
  return e.code === code ? textOf(e.body?.message, code) : null;
}

/** 批次核准逐張結果（{ error, message }）是不是需要主管同意。 */
export function overLimitConsentItemText(item: unknown): string | null {
  const r = item as { error?: unknown; message?: unknown } | null;
  return r && r.error === PERSONAL_OVER_LIMIT_CONSENT_REQUIRED ? textOf(r.message, PERSONAL_OVER_LIMIT_CONSENT_REQUIRED) : null;
}
