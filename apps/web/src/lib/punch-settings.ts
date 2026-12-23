/** 打卡宣導／未打卡提醒設定的純函式（2026-12-24）。預設值與 API services/punch-reminders.ts 相同。 */
export interface PunchSettingsForm {
  noticeEnabled: boolean;
  noticeTitle: string;
  noticeBody: string;
  remindersEnabled: boolean;
  inTimes: string;
  outTime: string;
  excludeEmpIds: string[];
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function punchSettingsFrom(features: unknown): PunchSettingsForm {
  const notice = rec(rec(features).punchNotice);
  const reminders = rec(rec(features).punchReminders);
  const inTimes = strings(reminders.inTimes);
  return {
    noticeEnabled: notice.enabled !== false,
    noticeTitle: str(notice.title),
    noticeBody: str(notice.body),
    remindersEnabled: reminders.enabled !== false,
    inTimes: (inTimes.length > 0 ? inTimes : ["10:05", "11:00"]).join(", "),
    outTime: str(reminders.outTime) || "20:00",
    excludeEmpIds: strings(reminders.excludeEmpIds),
  };
}

/** "10:05, 11:00" → ["10:05","11:00"]（去重、排序）；格式不對、沒填或超過 4 個 → null。 */
export function parseReminderTimes(input: string): string[] | null {
  const parts = input.split(/[\s,，、]+/).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(p))) return null;
  const unique = Array.from(new Set(parts)).sort();
  return unique.length <= 4 ? unique : null;
}
