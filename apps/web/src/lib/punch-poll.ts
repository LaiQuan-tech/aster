/**
 * 打卡首頁背景輪詢的節奏（2026-12-16 降頻）：今日打卡每 PUNCH_POLL_MS 一次；待簽核補卡單每 PENDING_FIX_POLL_EVERY 輪才一起抓。
 * 畫面隱藏時整個停（lib/visible-interval.ts runWhileVisible），回到前景立刻照舊整個對齊一次；進頁、打卡前後也都現抓，
 * 所以只有「畫面開著、使用者沒動作」時才變慢：主管核准補卡最慢 90 秒反映（以前 60 秒）。
 */
export const PUNCH_POLL_MS = 90_000;
export const PENDING_FIX_POLL_EVERY = 2;

/** 第 n 輪（從 0 起算）輪詢要不要一起抓待簽核補卡單。 */
export function pendingFixDueOnPoll(n: number, every: number = PENDING_FIX_POLL_EVERY): boolean {
  return n % every === 0;
}
