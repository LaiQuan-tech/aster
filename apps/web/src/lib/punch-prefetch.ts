/**
 * 打卡首頁冷啟動預抓（2026-12-16，稽核 A3）：AuthGate 一拿到登入者就跟 /me 同時發 GET /punch/today，
 * 首頁第一次載入直接取用，不必等 /me 回來、頁面掛上後才開始抓（省 1 個 RTT）。
 *
 * 安全界線：
 *   - 只預抓**讀取**（今日打卡狀態）。打卡本身（POST /punch、請求 id、時間戳記）一律在按下去那一刻才產生；
 *     定位另由頁面即時取得，這裡完全不碰。
 *   - 只給「第一次、非背景」的載入用一次，而且要夠新（PREFETCH_MAX_AGE_MS 內發出）；之後的對齊／輪詢／打卡後重抓都現抓。
 *   - 預抓失敗（401、逾時、斷線）不影響任何事：取用端拿到 reject 就照舊現抓一次。
 */
export const PREFETCH_MAX_AGE_MS = 10_000;

let slot: { at: number; userId: string; p: Promise<unknown> } | null = null;

export function prefetchPunchToday<T>(userId: string, fetcher: () => Promise<T>, now: number = Date.now()) {
  const p = fetcher();
  p.catch(() => {}); // 沒人取用時不留 unhandled rejection
  slot = { at: now, userId, p };
}

/** 取用一次（拿了就清掉）。太舊、或不是同一位登入者 → null（呼叫端現抓）。 */
export function takePrefetchedPunchToday<T>(userId: string | null, now: number = Date.now()): Promise<T> | null {
  const s = slot;
  slot = null;
  if (!s || !userId || s.userId !== userId || now - s.at > PREFETCH_MAX_AGE_MS) return null;
  return s.p as Promise<T>;
}

/**
 * 首頁第一次載入用：有新鮮的預抓就用，預抓失敗就退回現抓（不會因預抓失敗而擋住打卡）。
 */
export async function punchTodayWithPrefetch<T>(userId: string | null, fetcher: () => Promise<T>): Promise<T> {
  const pre = takePrefetchedPunchToday<T>(userId);
  if (pre) {
    try {
      return await pre;
    } catch {
      /* 預抓失敗：照舊現抓 */
    }
  }
  return fetcher();
}
