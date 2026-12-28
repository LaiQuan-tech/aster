import { expect, it } from "vitest"
import { isScheduledNoticeEnabled } from "../scheduled-notices.js"

it("會發通知的排程預設關，明確 true 才開", () => {
  for (const f of [null, {}, { scheduledNotices: null }, { scheduledNotices: { dailyDigest: "true" } }, { scheduledNotices: { projectTaskReminders: true } }]) {
    expect(isScheduledNoticeEnabled(f, "dailyDigest")).toBe(false)
  }
  expect(isScheduledNoticeEnabled({ scheduledNotices: { dailyDigest: true } }, "dailyDigest")).toBe(true)
})
