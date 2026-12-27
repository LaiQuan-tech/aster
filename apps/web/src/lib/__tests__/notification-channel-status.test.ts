import { describe, expect, it } from "vitest";
import { channelStateText, punchReminderText } from "../notification-channel-status";

describe("通知管道狀態白話摘要", () => {
  it("簽核管道：就緒／未啟用／設定不全", () => {
    expect(channelStateText({ selected: true, configured: true, ready: true, missing: [] })).toBe("會外送");
    expect(channelStateText({ selected: false, configured: true, ready: false, missing: [] })).toBe("未啟用（只發站內）");
    expect(channelStateText({ selected: true, configured: false, ready: false, missing: ["LINE_CHANNEL_SECRET"] })).toContain(
      "LINE_CHANNEL_SECRET",
    );
  });

  it("未打卡提醒：未開／只站內／沿用收檔帳號推 LINE", () => {
    const base = { channels: [] as Array<"email" | "line">, lineAccount: "none" as const, lineReady: false, emailReady: false };
    expect(punchReminderText({ ...base, enabled: false })).toBe("尚未開啟");
    expect(punchReminderText({ ...base, enabled: true })).toBe("已開啟（只發站內）");
    expect(
      punchReminderText({ enabled: true, channels: ["line"], lineAccount: "files", lineReady: true, emailReady: false }),
    ).toContain("沿用收檔官方帳號");
  });
});
