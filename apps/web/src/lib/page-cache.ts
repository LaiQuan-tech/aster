/**
 * 列表頁的「先顯示舊資料、背景更新」（列表 ↔ 明細來回不用整頁重等）。以請求網址為 key，只放記憶體。
 *
 *   const old = peekPage<T>(key);            // 有就先畫，並標成「更新中」
 *   const now = await fetchPage(key, fetcher); // 一定重抓；回來才算最新
 *
 * 呼叫端的規矩：更新完成前（含更新失敗）畫面上是舊資料，批次與簽核按鈕一律停用。
 * 不會拿到的舊值：
 *   - 本分頁任何寫入（api-client onApiMutation）→ 全清；寫入前發出、寫入後才回來的讀取也不存。
 *   - 登出、換帳號（ess-state resetEssState）、切換公司（company-scope）→ 全清。
 *   - 同一個 key 較早發出的回應不蓋過較晚發出的；超過 5 分鐘的不拿來畫。
 * 只依賴 api-client。
 */
import { onApiMutation } from "./api-client";

export const PAGE_MAX_AGE_MS = 5 * 60_000;
const MAX_PAGES = 40;

let generation = 0;
let ticket = 0;
const pages = new Map<string, { at: number; ticket: number; data: unknown }>();

export function clearPageCache() {
  generation += 1;
  pages.clear();
}

onApiMutation(clearPageCache);

/** 上一次成功讀到的內容（深拷貝）；沒有、已失效或太舊 → undefined。 */
export function peekPage<T>(key: string): T | undefined {
  const hit = pages.get(key);
  if (!hit || Date.now() - hit.at >= PAGE_MAX_AGE_MS) return undefined;
  return structuredClone(hit.data) as T;
}

/** 重抓並記住。失敗照樣丟出，原本記住的不動。 */
export async function fetchPage<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const gen = generation;
  const mine = ++ticket;
  const data = await fetcher();
  if (gen === generation && (pages.get(key)?.ticket ?? 0) < mine) {
    pages.delete(key); // 重新排到最後，滿了先丟最久沒用的
    pages.set(key, { at: Date.now(), ticket: mine, data: structuredClone(data) });
    if (pages.size > MAX_PAGES) pages.delete(pages.keys().next().value as string);
  }
  return data;
}
