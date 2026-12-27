/** 打卡宣導／未打卡提醒設定的純函式（2026-12-24）。預設值與 API 相同：宣導與未打卡提醒都預設開（下班 18:00、推 LINE）。 */
export interface PunchSettingsForm {
  noticeEnabled: boolean;
  noticeTitle: string;
  noticeBody: string;
  remindersEnabled: boolean;
  /** 上班提醒：第一次時間（HH:MM）、每隔幾分鐘、共幾次。 */
  startTime: string;
  intervalMinutes: string;
  count: string;
  outTime: string;
  excludeEmpIds: string[];
  /** 站內以外的通道（預設都不勾＝只發站內）。 */
  remindByEmail: boolean;
  remindByLine: boolean;
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

/** 上班提醒三個欄位；只有舊格式時間清單（inTimes）時換算成「第一次＋間隔＋次數」。沒開過、又是舊預設 10:05／11:00 → 用新預設。 */
function inReminderFrom(reminders: Record<string, unknown>): Pick<PunchSettingsForm, "startTime" | "intervalMinutes" | "count"> {
  const legacy = Array.from(new Set(strings(reminders.inTimes).filter((t) => HM.test(t)))).sort();
  const untouched = reminders.enabled !== true && legacy.join() === "10:05,11:00";
  if (!HM.test(str(reminders.startTime)) && legacy.length > 0 && !untouched) {
    const gap = legacy.length > 1 ? minutesOf(legacy[1]!) - minutesOf(legacy[0]!) : 5;
    return { startTime: legacy[0]!, intervalMinutes: String(Math.min(60, Math.max(5, gap))), count: String(legacy.length) };
  }
  const num = (v: unknown, fallback: number) => String(typeof v === "number" ? v : fallback);
  return {
    startTime: HM.test(str(reminders.startTime)) ? str(reminders.startTime) : "09:00",
    intervalMinutes: num(reminders.intervalMinutes, 5),
    count: num(reminders.count, 3),
  };
}

export function punchSettingsFrom(features: unknown): PunchSettingsForm {
  const notice = rec(rec(features).punchNotice);
  const reminders = rec(rec(features).punchReminders);
  return {
    noticeEnabled: notice.enabled !== false,
    noticeTitle: str(notice.title),
    noticeBody: str(notice.body),
    remindersEnabled: reminders.enabled === undefined || reminders.enabled === true,
    ...inReminderFrom(reminders),
    outTime: str(reminders.outTime) || "18:00",
    excludeEmpIds: strings(reminders.excludeEmpIds),
    remindByEmail: strings(reminders.channels).includes("email"),
    remindByLine: reminders.channels === undefined || strings(reminders.channels).includes("line"),
  };
}

/** 檢查並轉成要存的上班提醒；不合格 → 錯誤文字。 */
export function parseInReminder(form: Pick<PunchSettingsForm, "startTime" | "intervalMinutes" | "count">): { startTime: string; intervalMinutes: number; count: number } | string {
  const startTime = form.startTime.trim();
  const intervalMinutes = Number(form.intervalMinutes);
  const count = Number(form.count);
  if (!HM.test(startTime)) return "上班提醒的第一次時間請填 HH:MM";
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 60) return "間隔請填 5～60 分鐘";
  if (!Number.isInteger(count) || count < 1 || count > 6) return "次數請填 1～6 次";
  return { startTime, intervalMinutes, count };
}

export function isReminderTime(value: string): boolean {
  return HM.test(value.trim());
}

/** 每次提醒的時間（顯示用）："09:00、09:05、09:10"；設定不合格 → 空字串。 */
export function reminderTimesText(form: Pick<PunchSettingsForm, "startTime" | "intervalMinutes" | "count">): string {
  const parsed = parseInReminder(form);
  if (typeof parsed === "string") return "";
  return Array.from({ length: parsed.count }, (_, i) => minutesOf(parsed.startTime) + i * parsed.intervalMinutes)
    .filter((m) => m < 1440)
    .map((m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`)
    .join("、");
}

/** 每月上班日數（估則數用）。 */
export const WORKDAYS_PER_MONTH = 22;

/** 每月最多會用掉幾則 LINE：會收到的人 ×（上班次數＋下班提醒 1 次）× 22 個上班日（每個人每天都沒打卡的最壞情況）。 */
export function maxMonthlyPushes(people: number, inCount: number): number {
  return people * (inCount + 1) * WORKDAYS_PER_MONTH;
}

const FAILURE_LABEL: Record<string, string> = {
  quota_exceeded: "本月額度已用完",
  rate_limited: "LINE 限制傳送頻率",
  auth_failed: "官方帳號金鑰失效",
  blocked: "對方封鎖或沒加好友",
};

/** 失敗原因統計 → "本月額度已用完 3 次、其他錯誤 1 次"；沒有 → 空字串。 */
export function failureSummary(failures: Record<string, number>): string {
  return Object.entries(failures)
    .map(([reason, n]) => `${FAILURE_LABEL[reason] ?? "其他錯誤"} ${n} 次`)
    .join("、");
}

/** 「知道了」名單分成目前這份內容與改版前的；API 沒回目前版本（舊版）→ 全部算目前的。 */
export function splitNoticeAcks<T extends { version: string }>(acks: readonly T[], currentVersion?: string): { current: T[]; older: T[] } {
  if (!currentVersion) return { current: [...acks], older: [] };
  return { current: acks.filter((a) => a.version === currentVersion), older: acks.filter((a) => a.version !== currentVersion) };
}
