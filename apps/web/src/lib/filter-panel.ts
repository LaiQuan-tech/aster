/**
 * 「可折疊篩選區」（components/CollapsibleFilters.tsx）的純邏輯：已套用條件的文字、折疊鈕標籤、
 * 以及「這一頁的篩選區目前是展開還是收起」的記憶。
 *
 * 記憶放哪裡：**sessionStorage、按頁分開記**（key＝`aster.filters.open:<pageKey>`）。
 *   - 同一個分頁裡重新整理、切到別頁再回來，都維持使用者上次的選擇，不會跳掉。
 *   - 關掉分頁／隔天重開＝回到預設（收起）。業主要的是「有需要才點開」，所以不用 localStorage
 *     永久記住「展開」——否則點開一次之後就永遠是開的，等於沒做折疊。
 *   - 瀏覽器不給用儲存空間（無痕模式、被停用）時退回記憶體，至少同一頁重抓資料不會跳掉。
 */

export const FILTER_PANEL_STORAGE_PREFIX = "aster.filters.open:";

export function filterPanelStorageKey(pageKey: string): string {
  return `${FILTER_PANEL_STORAGE_PREFIX}${pageKey}`;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** 儲存空間拿不到（SSR、無痕模式丟例外）就回 null，呼叫端退回記憶體。 */
function sessionStore(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

const memory = new Map<string, boolean>();
const listeners = new Set<() => void>();

/** 這一頁的篩選區是否展開；沒記過就用 `fallback`（預設收起）。 */
export function readFilterPanelOpen(pageKey: string, fallback = false): boolean {
  const remembered = memory.get(pageKey);
  if (remembered !== undefined) return remembered;
  try {
    const raw = sessionStore()?.getItem(filterPanelStorageKey(pageKey));
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    // 讀不到就當沒記過
  }
  return fallback;
}

export function writeFilterPanelOpen(pageKey: string, open: boolean): void {
  memory.set(pageKey, open);
  try {
    sessionStore()?.setItem(filterPanelStorageKey(pageKey), open ? "1" : "0");
  } catch {
    // 寫不進去（容量滿／被停用）：記憶體裡已經有，本頁不會跳掉
  }
  for (const listener of [...listeners]) listener();
}

/** 給 useSyncExternalStore 用。 */
export function subscribeFilterPanel(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 測試用：清掉記憶體裡的狀態（不動 sessionStorage）。 */
export function resetFilterPanelMemory(): void {
  memory.clear();
}

/**
 * 把「欄位名稱＋目前的值」整理成已套用條件的文字（「表單類型：請假」）；空值／false 的不算。
 * 值是 `true` 表示開關型條件，只顯示名稱（「有地點」）。
 */
export function appliedFilters(
  entries: ReadonlyArray<readonly [label: string, value: string | boolean | null | undefined]>,
): string[] {
  const out: string[] = [];
  for (const [label, value] of entries) {
    if (value === true) out.push(label);
    else if (typeof value === "string" && value.trim() !== "") out.push(`${label}：${value.trim()}`);
  }
  return out;
}

/** 折疊鈕上的字：沒條件「篩選」、有條件「篩選 · 2」。 */
export function filterToggleLabel(appliedCount: number): string {
  return appliedCount > 0 ? `篩選 · ${appliedCount}` : "篩選";
}

/** 讀屏用的完整說法（折疊鈕的 aria-label）。 */
export function filterToggleAriaLabel(appliedCount: number): string {
  return appliedCount > 0 ? `篩選條件，已套用 ${appliedCount} 個` : "篩選條件，未套用";
}

/**
 * 折疊列上的提醒：下面的清單不是全部資料。
 *   - 使用者有套用條件 →「已套用 N 個條件，下方不是全部資料」。
 *   - 沒套用條件、但頁面本來就只看一段預設範圍（`scope`，例：「近 7 天」）→ 中性說明目前範圍，
 *     不寫成像是使用者自己加了條件。
 *   - 都沒有 → null。
 */
export function filterAppliedNotice(appliedCount: number, scope?: string | null): string | null {
  if (appliedCount > 0) return `已套用 ${appliedCount} 個條件，下方不是全部資料`;
  if (scope) return `目前顯示${scope}的資料，不是全部歷史`;
  return null;
}
