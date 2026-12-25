/**
 * 打卡首頁冷啟動預抓（2026-12-16，稽核 A3）：AuthGate 一拿到登入者就跟 /me 同時發 GET /punch/today，
 * 首頁第一次載入直接取用，不必等 /me 回來、頁面掛上後才開始抓（省 1 個 RTT）。
 * 2026-12-26：首頁要等「今日打卡＋本人待簽核補卡單」都到才會亮按鈕，所以待簽核補卡單（GET /requests）也一起預抓。
 *
 * 安全界線：
 *   - 只預抓**讀取**（今日打卡狀態、待簽核補卡單）。打卡本身（POST /punch、請求 id、時間戳記）一律在按下去那一刻才產生；
 *     定位另由頁面即時取得，這裡完全不碰。
 *   - 只給「第一次、非背景」的載入用一次，而且要夠新（PREFETCH_MAX_AGE_MS 內發出）；之後的對齊／輪詢／打卡後重抓都現抓。
 *   - 預抓失敗（401、逾時、斷線）不影響任何事：取用端拿到 reject 就照舊現抓一次。
 *     例外：待簽核補卡單的 403＝沒開「請假」分頁，是確定的答案，直接回給呼叫端、不重打。
 *   - 按下打卡前的預檢一律現抓，不用這裡的東西。
 */
export const PREFETCH_MAX_AGE_MS = 10_000;

interface Slot {
  at: number;
  userId: string;
  p: Promise<unknown>;
}

let slot: Slot | null = null;
let pendingFixSlot: Slot | null = null;

function startSlot(userId: string, fetcher: () => Promise<unknown>, now: number): Slot {
  const p = fetcher();
  p.catch(() => {}); // 沒人取用時不留 unhandled rejection
  return { at: now, userId, p };
}

function usable(s: Slot | null, userId: string | null, now: number): s is Slot {
  return !!s && !!userId && s.userId === userId && now - s.at <= PREFETCH_MAX_AGE_MS;
}

export function prefetchPunchToday<T>(userId: string, fetcher: () => Promise<T>, now: number = Date.now()) {
  slot = startSlot(userId, fetcher, now);
}

/** 本人待簽核的補卡單（GET /requests?scope=mine&status=pending&kind=fix_punch），同樣只給首頁第一次載入用一次。 */
export function prefetchPendingFixPunch<T>(userId: string, fetcher: () => Promise<T>, now: number = Date.now()) {
  pendingFixSlot = startSlot(userId, fetcher, now);
}

/** 取用一次（拿了就清掉）。太舊、或不是同一位登入者 → null（呼叫端現抓）。 */
export function takePrefetchedPunchToday<T>(userId: string | null, now: number = Date.now()): Promise<T> | null {
  const s = slot;
  slot = null;
  return usable(s, userId, now) ? (s.p as Promise<T>) : null;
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

/** 首頁第一次載入用的待簽核補卡單：同一套規則（一次性、綁登入者、夠新），403 直接往外丟（呼叫端當「沒開請假分頁」）。 */
export async function pendingFixPunchWithPrefetch<T>(
  userId: string | null,
  fetcher: () => Promise<T>,
  now: number = Date.now(),
): Promise<T> {
  const s = pendingFixSlot;
  pendingFixSlot = null;
  if (usable(s, userId, now)) {
    try {
      return (await s.p) as T;
    } catch (err) {
      if ((err as { status?: unknown } | null)?.status === 403) throw err;
      /* 其他失敗：照舊現抓 */
    }
  }
  return fetcher();
}
