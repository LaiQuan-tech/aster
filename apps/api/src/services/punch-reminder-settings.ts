/**
 * 未打卡提醒的設定（tenants.features.punchReminders）與時間判斷。全部純函式。
 *
 * 上班提醒＝第一次時間＋間隔分鐘＋次數（2026-12-27；預設 09:00／5／3）。舊格式 inTimes（時間清單）仍能讀：
 * 沒有 startTime 才看它，每一次的時間照原清單。
 *
 * 2026-12-27（I-15，會議：六點提醒下班）：沒設定過＝**開啟**、下班 18:00、推 LINE。後台明確關掉（enabled:false）或自己選過
 * 通道的照設定。LINE 金鑰沒設＝自動只發站內通知（notification-delivery.ts），不會失敗。
 */
export interface PunchReminderSettings {
  enabled: boolean
  /** 上班提醒第一次的時間（HH:MM，租戶時區）；班別較晚上班的人從他的上班時間起算。 */
  startTime: string
  /** 每一次提醒距離第一次幾分鐘（遞增，第一個是 0）；長度＝次數。 */
  offsets: number[]
  /** 下班未打卡的提醒時間；班別較晚下班的人從他的下班時間起算。 */
  outTime: string
  /** 不提醒的員工（例如不打卡的老闆）。 */
  excludeEmpIds: string[]
  /** 站內以外還要發哪些通道；沒設定過＝LINE；明確存空清單＝只發站內。不看 NOTIFICATION_DEFAULT_CHANNELS。 */
  channels: Array<"email" | "line">
}

export const DEFAULT_PUNCH_REMINDERS: PunchReminderSettings = { enabled: true, startTime: "09:00", offsets: [0, 5, 10], outTime: "18:00", excludeEmpIds: [], channels: ["line"] }
/** 上班提醒：某一次的時間過了這麼久就不再補發（排程晚到用；錯過就算了，不連發）。 */
export const IN_WINDOW_MINUTES = 15
/** 下班提醒：到點後多久內仍補發。 */
export const OUT_WINDOW_MINUTES = 45

const HM = /^([01]\d|2[0-3]):[0-5]\d$/
const isHm = (v: unknown): v is string => typeof v === "string" && HM.test(v)
const intIn = (v: unknown, min: number, max: number, fallback: number) => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : fallback)
export const minutesOf = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5))

/** 租戶設定 → 提醒設定（缺的、壞的用預設）。 */
export function resolvePunchReminders(features: unknown): PunchReminderSettings {
  const raw = (features as Record<string, unknown> | null)?.punchReminders
  const cfg = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const legacy = Array.isArray(cfg.inTimes) ? Array.from(new Set(cfg.inTimes.filter(isHm))).sort() : []
  let startTime = DEFAULT_PUNCH_REMINDERS.startTime
  let offsets = Array.from({ length: intIn(cfg.count, 1, 6, 3) }, (_, i) => i * intIn(cfg.intervalMinutes, 5, 60, 5))
  if (isHm(cfg.startTime)) startTime = cfg.startTime
  else if (legacy.length > 0) {
    startTime = legacy[0]!
    offsets = legacy.map((t) => minutesOf(t) - minutesOf(startTime))
  }
  return {
    enabled: cfg.enabled === undefined ? DEFAULT_PUNCH_REMINDERS.enabled : cfg.enabled === true,
    startTime,
    offsets,
    outTime: isHm(cfg.outTime) ? cfg.outTime : DEFAULT_PUNCH_REMINDERS.outTime,
    excludeEmpIds: Array.isArray(cfg.excludeEmpIds) ? cfg.excludeEmpIds.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase()) : [],
    channels:
      cfg.channels === undefined
        ? [...DEFAULT_PUNCH_REMINDERS.channels]
        : (["email", "line"] as const).filter((c) => Array.isArray(cfg.channels) && cfg.channels.includes(c)),
  }
}

/**
 * 現在輪到第幾次上班提醒（1 起算）；還沒到、或最近那一次已超過補發窗 → null。
 * 只回「目前這一次」：排程晚到不會把錯過的補成連發。
 * @param shiftStart 本人班別的上班時間（HH:MM）；沒有班別 → null。比設定時間晚才採用。
 */
export function dueInAttempt(settings: PunchReminderSettings, shiftStart: string | null, minutesOfDay: number): number | null {
  if (!settings.enabled) return null
  const base = Math.max(minutesOf(settings.startTime), shiftStart ? minutesOf(shiftStart) : 0)
  let attempt = 0
  while (attempt < settings.offsets.length && base + settings.offsets[attempt]! <= minutesOfDay) attempt++
  if (attempt === 0 || minutesOfDay >= base + settings.offsets[attempt - 1]! + IN_WINDOW_MINUTES) return null
  return attempt
}

/** @param shiftEnd 本人班別的下班時間（HH:MM）；沒有班別 → null。比設定時間晚才採用（六點半下班的人六點半才提醒）。 */
export function outDue(settings: PunchReminderSettings, minutesOfDay: number, shiftEnd: string | null = null): boolean {
  const at = Math.max(minutesOf(settings.outTime), shiftEnd ? minutesOf(shiftEnd) : 0)
  return settings.enabled && minutesOfDay >= at && minutesOfDay < at + OUT_WINDOW_MINUTES
}
