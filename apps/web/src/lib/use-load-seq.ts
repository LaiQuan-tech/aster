import { useCallback, useRef } from "react";

/**
 * 換條件（月份、篩選、關鍵字）很快時，慢回來的舊回應不能蓋掉新的（2026-12-28）。
 * `begin()` 回一個 `isLatest()`：每次 await 之後先問一次，false 就直接結束，不動畫面。
 * 條件換掉之後，舊條件的收尾重讀（例如存檔後 `await load()`）也會拿到 false。
 */
export function useLoadSeq(...conditions: readonly unknown[]): () => () => boolean {
  const key = JSON.stringify(conditions);
  const currentKey = useRef(key);
  currentKey.current = key;
  const seq = useRef(0);
  return useCallback(() => {
    if (currentKey.current !== key) return () => false;
    const mine = ++seq.current;
    return () => mine === seq.current && currentKey.current === key;
  }, [key]);
}
