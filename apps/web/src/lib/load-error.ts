import type { ApiError } from "./api-client";

/**
 * 讀取失敗時給人看的中文，不露出 `[403] group_overview_forbidden` 這類代碼。
 * 伺服器有附中文說明就用它；否則依狀態碼給一句「發生什麼事、可以怎麼做」。
 */
export function loadErrorText(err: unknown): string {
  const { status, serverMessage } = (err ?? {}) as Partial<ApiError>;
  if (serverMessage && /[\u4e00-\u9fff]/.test(serverMessage)) return serverMessage;
  if (status === 401) return "登入已過期，請重新登入";
  if (status === 403) return "這個帳號沒有權限看這份資料";
  if (status === undefined) return "連不上伺服器，請檢查網路後重新整理";
  return "系統暫時讀不到資料，請稍後重新整理";
}
