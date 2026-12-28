/**
 * 錯誤 → 給人看的白話中文，不露出 `[403] forbidden`、`Failed to fetch` 這類代碼（2026-12-28）。
 * 純函式：api-client 的 apiErrorMessage 與 period-closed 的 errorMessageOf 共用，所以不能反過來 import 它們。
 */
const CJK_RE = /[\u3400-\u9fff]/;
const STATUS_RE = /^\[(\d{3})\]\s*([\s\S]*)$/;
const NETWORK_RE = /^(failed to fetch|load failed|network ?error|fetch failed)/i;

function statusText(status: number): string | null {
  if (status === 401) return "登入已過期，請重新登入";
  if (status === 403) return "你的帳號沒有這個權限，需要的話請洽管理員";
  if (status === 404) return "找不到這筆資料，可能已被刪除，請重新整理";
  if (status === 409) return "資料狀態已經改變，請重新整理後再試";
  if (status === 413) return "檔案太大，請換小一點的檔案";
  if (status === 429) return "操作太頻繁，請稍等一下再試";
  if (status >= 500) return "系統暫時有問題，請稍後再試";
  return null;
}

/** 已經只剩文字的錯誤（各頁的錯誤碼對照沒對到時會原樣回來）→ 白話中文。 */
export function friendlyMessageText(message: string, fallback: string): string {
  return friendlyErrorText(new Error(message), fallback);
}

/** 伺服器的中文說明 → 訊息本身的中文 → 依狀態碼 → 斷線 → fallback。 */
export function friendlyErrorText(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  const { status, serverMessage } = err as { status?: unknown; serverMessage?: unknown };
  if (typeof serverMessage === "string" && CJK_RE.test(serverMessage)) return serverMessage;
  const text = err.message.trim();
  const match = STATUS_RE.exec(text);
  const rest = match ? match[2]! : text;
  if (CJK_RE.test(rest)) return rest;
  const code = typeof status === "number" ? status : match ? Number(match[1]) : null;
  if (code !== null) return statusText(code) ?? fallback;
  return NETWORK_RE.test(text) ? "連不上伺服器，請檢查網路後再試" : fallback;
}
