/**
 * 只採用「最後一次」請求的結果（2026-12-26）：專案列表換排序／年度／封存時舊回應不會蓋掉新的。
 * 舊的那次不論成功失敗都回 `{ stale: true }`，呼叫端直接略過（不動畫面、不顯示錯誤）。
 */
export type LatestResult<T> = { stale: true } | { stale: false; value: T };

export function latestOnly() {
  let seq = 0;
  return async function run<T>(fetcher: () => Promise<T>): Promise<LatestResult<T>> {
    const mine = ++seq;
    try {
      const value = await fetcher();
      return mine === seq ? { stale: false, value } : { stale: true };
    } catch (err) {
      if (mine !== seq) return { stale: true };
      throw err;
    }
  };
}
