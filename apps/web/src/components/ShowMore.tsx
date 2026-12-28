"use client";

import { useState } from "react";

/**
 * 長表格分批顯示：先畫前 `step` 列，按「顯示更多」再多 `step` 列。
 * 只影響畫面畫幾列——篩選、合計、匯出、勾選一律由呼叫端用全部資料算。
 * `resetKey` 變了（換篩選、換排序）就回到第一批。`atLeast`＝至少要畫到第幾列（例：網址指定要捲到的那一筆）。
 */
export function useShowMore(total: number, step: number, resetKey = "", atLeast = 0) {
  const [state, setState] = useState({ key: resetKey, limit: step });
  const limit = Math.max(state.key === resetKey ? state.limit : step, atLeast);
  return {
    /** 目前畫幾列（不超過總數）。 */
    shown: Math.min(total, limit),
    more: () => setState({ key: resetKey, limit: limit + step }),
  };
}

export function ShowMore({ total, shown, unit = "筆", onMore }: { total: number; shown: number; unit?: string; onMore: () => void }) {
  if (shown >= total) return null;
  return (
    <div className="mt-3 text-center">
      <button type="button" onClick={onMore} className="min-h-10 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
        顯示更多（還有 {total - shown} {unit}）
      </button>
    </div>
  );
}
