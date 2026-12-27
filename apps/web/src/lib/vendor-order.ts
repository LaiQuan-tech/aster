/**
 * 廠商名冊拖曳排序（2026-12-27 業主：序不顯示、上下拖曳）的順序合併。
 *
 * 拖曳只發生在目前顯示的列（類別頁籤篩選後）；未顯示的廠商相對順序不變——
 * 顯示列依新順序佔據它們原本在全體順序裡的位置，再把全體 ids 送 API 存 sort_order。
 */
export function mergeShownOrder<T extends { id: string }>(all: readonly T[], shownNewOrder: readonly T[]): T[] {
  const shownIds = new Set(shownNewOrder.map((v) => v.id));
  let next = 0;
  return all.map((v) => (shownIds.has(v.id) ? shownNewOrder[next++] : v));
}

/** 把 shown 裡的 dragId 移到 targetId 的位置（before＝插在 target 前，否則插在後）。找不到任一者回原陣列。 */
export function moveShown<T extends { id: string }>(shown: readonly T[], dragId: string, targetId: string, before: boolean): T[] {
  if (dragId === targetId) return [...shown];
  const from = shown.findIndex((v) => v.id === dragId);
  const to = shown.findIndex((v) => v.id === targetId);
  if (from < 0 || to < 0) return [...shown];
  const out = [...shown];
  const [moved] = out.splice(from, 1);
  const targetIdx = out.findIndex((v) => v.id === targetId);
  out.splice(before ? targetIdx : targetIdx + 1, 0, moved);
  return out;
}
