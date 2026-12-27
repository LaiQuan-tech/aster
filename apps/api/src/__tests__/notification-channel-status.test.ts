import { describe, expect, it } from "vitest"
import { notificationChannelStatus } from "../services/notification-channel-status.js"
import { resolvePunchReminders } from "../services/punch-reminder-settings.js"

/** 通知管道狀態（2026-12-27）：只算有沒有設定，不碰 DB、不寄任何通知；金鑰全是假值且不應出現在結果裡。 */
const punch = (features: unknown) => resolvePunchReminders(features)
const base = { lineDedicatedConfigured: false, lineFilesAccountAvailable: false, punchReminders: punch(null) }

describe("notificationChannelStatus", () => {
  it("金鑰都沒設、提醒關閉：簽核只發站內、未打卡提醒未開，兩條白話提醒", () => {
    const s = notificationChannelStatus({ env: {}, ...base, punchReminders: punch({ punchReminders: { enabled: false } }) })
    expect(s.inApp.enabled).toBe(true)
    expect(s.defaultChannels).toEqual([])
    expect(s.approval.email.ready).toBe(false)
    expect(s.approval.line.ready).toBe(false)
    expect(s.punchReminders).toMatchObject({ enabled: false, lineAccount: "none", lineReady: false, emailReady: false })
    expect(s.warnings).toHaveLength(2)
    expect(s.warnings[0]).toContain("只發站內通知")
    expect(s.warnings[1]).toContain("未打卡提醒尚未開啟")
  })

  it("沒設定過提醒：預設開啟並勾 LINE；沒有 LINE 帳號 → lineReady false＋說明推不出去（I-15）", () => {
    const s = notificationChannelStatus({ env: {}, ...base })
    expect(s.punchReminders).toMatchObject({ enabled: true, channels: ["line"], lineAccount: "none", lineReady: false })
    expect(s.warnings.join()).toContain("LINE 推不出去")
  })

  it("Email＋LINE 都設齊且有勾：簽核外送就緒、沒有提醒；結果不含金鑰值", () => {
    const env = {
      NOTIFICATION_DEFAULT_CHANNELS: "email,line",
      RESEND_API_KEY: "fake-resend-key",
      NOTIFICATION_EMAIL_FROM: "hr@example.com",
      LINE_CHANNEL_SECRET: "fake-secret",
      LINE_CHANNEL_ACCESS_TOKEN: "fake-token",
    }
    const s = notificationChannelStatus({
      env,
      lineDedicatedConfigured: true,
      lineFilesAccountAvailable: false,
      punchReminders: punch({ punchReminders: { enabled: true, channels: ["line", "email"] } }),
    })
    expect(s.approval.email).toMatchObject({ selected: true, configured: true, ready: true, missing: [] })
    expect(s.approval.line).toMatchObject({ selected: true, configured: true, ready: true, missing: [] })
    expect(s.punchReminders).toMatchObject({ enabled: true, lineAccount: "notify", lineReady: true, emailReady: true })
    expect(s.warnings).toEqual([])
    expect(JSON.stringify(s)).not.toContain("fake-")
  })

  it("只有收檔 LINE 帳號：打卡提醒可推 LINE，但加班簽核 LINE 不算就緒並講清楚", () => {
    const s = notificationChannelStatus({
      env: { NOTIFICATION_DEFAULT_CHANNELS: "line" },
      lineDedicatedConfigured: false,
      lineFilesAccountAvailable: true,
      punchReminders: punch({ punchReminders: { enabled: true, channels: ["line"] } }),
    })
    expect(s.approval.line).toMatchObject({ selected: true, configured: false, ready: false })
    expect(s.approval.line.missing).toEqual(["LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN"])
    expect(s.punchReminders).toMatchObject({ lineAccount: "files", lineReady: true })
    expect(s.warnings).toHaveLength(1)
    expect(s.warnings[0]).toContain("只發未打卡提醒")
  })

  it("勾了 Email 但缺寄件設定、提醒開了卻沒勾管道：逐項指出缺什麼", () => {
    const s = notificationChannelStatus({
      env: { NOTIFICATION_DEFAULT_CHANNELS: "email", RESEND_API_KEY: "fake" },
      ...base,
      punchReminders: punch({ punchReminders: { enabled: true, channels: [] } }),
    })
    expect(s.approval.email.missing).toEqual(["NOTIFICATION_EMAIL_FROM"])
    expect(s.warnings.some((w) => w.includes("NOTIFICATION_EMAIL_FROM"))).toBe(true)
    expect(s.warnings.some((w) => w.includes("沒有勾 LINE 或 Email"))).toBe(true)
  })
})
