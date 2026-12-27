import { apiFetch } from "./api-client";

/**
 * 通知管道狀態（GET /notifications/channel-status，2026-12-27）。
 * 後端只回有沒有設定與缺少的變數名稱，不回金鑰；這裡只負責型別與白話摘要。
 */
export interface ChannelState {
  selected: boolean;
  configured: boolean;
  ready: boolean;
  missing: string[];
}

export interface NotificationChannelStatus {
  inApp: { enabled: true };
  defaultChannels: Array<"email" | "line">;
  approval: { email: ChannelState; line: ChannelState };
  punchReminders: {
    enabled: boolean;
    channels: Array<"email" | "line">;
    lineAccount: "notify" | "files" | "none";
    lineReady: boolean;
    emailReady: boolean;
  };
  warnings: string[];
}

export const getNotificationChannelStatus = () =>
  apiFetch<NotificationChannelStatus>("/notifications/channel-status");

/** 一列管道的白話狀態（畫面不可只靠顏色）。 */
export function channelStateText(state: ChannelState): string {
  if (state.ready) return "會外送";
  if (!state.selected) return "未啟用（只發站內）";
  return `已啟用但設定不全，缺 ${state.missing.join("、")}`;
}

export function punchReminderText(s: NotificationChannelStatus["punchReminders"]): string {
  if (!s.enabled) return "尚未開啟";
  if (s.channels.length === 0) return "已開啟（只發站內）";
  const parts: string[] = [];
  if (s.channels.includes("line")) {
    parts.push(
      s.lineReady
        ? `LINE 會推播（${s.lineAccount === "files" ? "沿用收檔官方帳號" : "通知專用官方帳號"}）`
        : "LINE 已勾選但沒有可用官方帳號",
    );
  }
  if (s.channels.includes("email")) parts.push(s.emailReady ? "Email 會寄送" : "Email 已勾選但寄信設定不全");
  return `已開啟：${parts.join("；")}`;
}
