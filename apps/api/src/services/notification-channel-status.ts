import type { PunchReminderSettings } from "./punch-reminder-settings.js"

/**
 * 通知管道狀態（2026-12-27 系統定位盤點補齊）。
 *
 * 背景：加班／請假等申請送出後，簽核通知一律先進站內通知；Email／LINE 是否真的外送，
 * 取決於伺服器環境變數（NOTIFICATION_DEFAULT_CHANNELS＋Resend／LINE 金鑰），後台原本
 * 看不到，管理員容易以為「有通知」其實只有站內。這支把現況算成白話狀態給後台顯示。
 *
 * 只回「有沒有設定」與缺少的變數名稱，**絕不回任何金鑰值**。純函式，環境由呼叫端傳入。
 */

export interface ChannelState {
  /** NOTIFICATION_DEFAULT_CHANNELS 有沒有勾這個管道（簽核等一般通知適用）。 */
  selected: boolean
  /** 需要的金鑰／寄件設定是否齊全。 */
  configured: boolean
  /** selected && configured：一般通知（加班簽核等）真的會走這個管道外送。 */
  ready: boolean
  /** 缺少的環境變數名稱（不含值）。 */
  missing: string[]
}

export interface NotificationChannelStatus {
  /** 站內通知永遠有（申請送出即入列，員工／主管在系統內看得到）。 */
  inApp: { enabled: true }
  /** 一般通知（簽核、核准結果等）預設外送管道；空陣列＝只發站內。 */
  defaultChannels: Array<"email" | "line">
  approval: { email: ChannelState; line: ChannelState }
  punchReminders: {
    enabled: boolean
    channels: Array<"email" | "line">
    /** 未打卡提醒實際會用哪個 LINE 官方帳號：notify＝通知專用；files＝沿用收檔帳號（只發打卡提醒）；none＝尚未接。 */
    lineAccount: "notify" | "files" | "none"
    /** 提醒有開、勾了 LINE、而且有可用帳號。 */
    lineReady: boolean
    /** 提醒有開、勾了 Email、而且 Resend 設定齊全。 */
    emailReady: boolean
  }
  /** 給管理員看的白話提醒（沒有問題就是空陣列）。 */
  warnings: string[]
}

const present = (env: Record<string, string | undefined>, name: string) => !!env[name]?.trim()

function defaultChannelsOf(env: Record<string, string | undefined>): Array<"email" | "line"> {
  const raw = (env.NOTIFICATION_DEFAULT_CHANNELS ?? "").split(",").map((s) => s.trim().toLowerCase())
  return (["email", "line"] as const).filter((c) => raw.includes(c))
}

export function notificationChannelStatus(input: {
  env: Record<string, string | undefined>
  /** 通知專用 LINE 帳號（LINE_CHANNEL_SECRET＋LINE_CHANNEL_ACCESS_TOKEN）是否齊全。 */
  lineDedicatedConfigured: boolean
  /** 這個租戶能否沿用收檔的 LINE 官方帳號（只限打卡提醒）。 */
  lineFilesAccountAvailable: boolean
  punchReminders: PunchReminderSettings
}): NotificationChannelStatus {
  const { env, punchReminders } = input
  const defaultChannels = defaultChannelsOf(env)

  const emailMissing = ["RESEND_API_KEY", "NOTIFICATION_EMAIL_FROM"].filter((n) => !present(env, n))
  const email: ChannelState = {
    selected: defaultChannels.includes("email"),
    configured: emailMissing.length === 0,
    ready: defaultChannels.includes("email") && emailMissing.length === 0,
    missing: emailMissing,
  }
  // 簽核等一般通知的 LINE 只認通知專用帳號；沿用收檔帳號時投遞層會略過非打卡提醒的通知
  // （services/notification-delivery.ts），所以這裡不能把 files 帳號算成 configured。
  const lineMissing = ["LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN"].filter((n) => !present(env, n))
  const line: ChannelState = {
    selected: defaultChannels.includes("line"),
    configured: input.lineDedicatedConfigured,
    ready: defaultChannels.includes("line") && input.lineDedicatedConfigured,
    missing: input.lineDedicatedConfigured ? [] : lineMissing,
  }

  const lineAccount = input.lineDedicatedConfigured ? "notify" : input.lineFilesAccountAvailable ? "files" : "none"
  const punch = {
    enabled: punchReminders.enabled,
    channels: punchReminders.channels,
    lineAccount,
    lineReady: punchReminders.enabled && punchReminders.channels.includes("line") && lineAccount !== "none",
    emailReady: punchReminders.enabled && punchReminders.channels.includes("email") && email.configured,
  } as const

  const warnings: string[] = []
  if (defaultChannels.length === 0) {
    warnings.push("加班、請假等簽核通知目前只發站內通知，不會寄 Email 也不會推 LINE（伺服器未設定 NOTIFICATION_DEFAULT_CHANNELS）。")
  }
  if (email.selected && !email.configured) {
    warnings.push(`簽核通知有勾 Email，但伺服器缺少 ${email.missing.join("、")}，Email 寄不出去。`)
  }
  if (line.selected && !line.configured) {
    warnings.push(
      input.lineFilesAccountAvailable
        ? "簽核通知有勾 LINE，但目前只有收檔用的官方帳號（只發未打卡提醒），加班等簽核通知不會推 LINE；要推需另外設定通知專用 LINE 帳號（LINE_CHANNEL_SECRET、LINE_CHANNEL_ACCESS_TOKEN）。"
        : `簽核通知有勾 LINE，但伺服器缺少 ${line.missing.join("、")}，LINE 推不出去。`,
    )
  }
  if (!punch.enabled) {
    warnings.push("未打卡提醒尚未開啟：員工超過上班時間沒打卡，系統目前不會提醒（在「模組設定」打開並勾選 LINE／Email）。")
  } else if (punch.channels.length === 0) {
    warnings.push("未打卡提醒已開啟，但沒有勾 LINE 或 Email，只會發站內通知，員工沒開系統就看不到。")
  } else {
    if (punch.channels.includes("line") && lineAccount === "none") {
      warnings.push("未打卡提醒有勾 LINE，但沒有可用的 LINE 官方帳號（通知專用或收檔帳號皆未接），LINE 推不出去。")
    }
    if (punch.channels.includes("email") && !email.configured) {
      warnings.push(`未打卡提醒有勾 Email，但伺服器缺少 ${email.missing.join("、")}，Email 寄不出去。`)
    }
  }

  return { inApp: { enabled: true }, defaultChannels, approval: { email, line }, punchReminders: punch, warnings }
}
