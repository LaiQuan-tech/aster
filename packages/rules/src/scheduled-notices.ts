/**
 * 會主動發通知給同仁的排程開關（2026-12-28）：存 `tenants.features.scheduledNotices[key]`，
 * **明確設成 true 才開**（沒設＝關），開關在「管理 → 站台設定 → 進階功能」。
 * API 排程端點與後台設定頁讀同一份。
 */
export const SCHEDULED_NOTICE_KEYS = ["dailyDigest", "projectTaskReminders"] as const
export type ScheduledNoticeKey = (typeof SCHEDULED_NOTICE_KEYS)[number]

export function isScheduledNoticeEnabled(features: unknown, key: ScheduledNoticeKey): boolean {
  if (!features || typeof features !== "object" || Array.isArray(features)) return false
  const raw = (features as Record<string, unknown>).scheduledNotices
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  return (raw as Record<string, unknown>)[key] === true
}
