import { onApiMutation } from "./api-client";

/**
 * 「在途請求」共用（2026-12-26 效能）：同一時間兩個元件要同一支 GET 時只打一次。
 *
 * 不是快取、沒有 TTL：
 *   - 請求一結束（成功或失敗）就丟掉，下一個呼叫一律重打。
 *   - 本分頁任何寫入（apiFetch 的非 GET）回來後立刻清空：寫入前發出、還在路上的讀取不會給寫入後的呼叫端用。
 *   - 登出／換人（ess-state resetEssState）清空，不跨使用者。
 * 呼叫端拿到同一個物件，不可就地修改。
 */
const slots = new Map<string, Promise<unknown>>();

export function clearInflightShares() {
  slots.clear();
}

onApiMutation(clearInflightShares);

export function shareInflight<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const hit = slots.get(key);
  if (hit) return hit as Promise<T>;
  const p = fetcher();
  slots.set(key, p);
  const drop = () => {
    if (slots.get(key) === p) slots.delete(key);
  };
  p.then(drop, drop);
  return p;
}
