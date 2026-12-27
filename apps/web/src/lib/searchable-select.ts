/**
 * SearchableSelect（共用可搜尋下拉）的純邏輯：篩選、快速新增列的顯示規則、鍵盤移動。
 * 不 import React／DOM，單元測試在 __tests__/searchable-select.test.ts。
 * 元件本體在 components/SearchableSelect.tsx；員工專用的 EmployeeCombobox 維持原樣
 * （它的篩選規則在 lib/employee-combobox.ts），兩者共用 placeListbox／keyIntent。
 */

export interface SearchableOption {
  /** 選項值；"" 只用在「全部／請選擇」這類空選項（或呼叫端自訂的哨兵值）。 */
  id: string;
  /** 顯示文字，例「簡稱（全名）」「P001 專案名稱」。 */
  label: string;
  /** 額外可搜尋的文字（簡稱、全名、編號、統編…）；label 一定會被搜尋。 */
  searchText?: string;
  /** 分組標題；同組要排在一起，清單照輸入順序顯示組標題。 */
  group?: string;
  disabled?: boolean;
  /** 顯示在選項右側的小字（例：「已停用」）。 */
  note?: string;
}

/** 比對正規化：全形半形統一（NFKC）、英文不分大小寫、連續空白縮成一個。 */
export function normalizeSearchText(text: string | null | undefined): string {
  return (text ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * 依關鍵字篩選：空白分隔的多個字都要命中（label＋searchText＋note）。
 * 空選項（id ""）在打字時不顯示（它不是一個「找得到的名單」），沒打字時保留在原位。
 */
export function filterSearchableOptions(options: readonly SearchableOption[], query: string): SearchableOption[] {
  const terms = normalizeSearchText(query).split(" ").filter(Boolean);
  if (terms.length === 0) return [...options];
  return options.filter((o) => {
    if (o.id === "") return false;
    const hay = normalizeSearchText(`${o.label} ${o.searchText ?? ""} ${o.note ?? ""}`);
    return terms.every((t) => hay.includes(t));
  });
}

/**
 * 打的字是否已經「完全對到」名單裡的一筆（label 或 searchText 的任一別名逐字相等，
 * 正規化後比對）。對到了就不必再給「＋ 新增」——選既有的就好，避免重複建檔。
 * searchText 以空白分隔多個別名（例：簡稱 全名 編號），任一別名全等就算對到；
 * label 含括號時（例「簡稱（全名）」）打全名靠 searchText 別名對到。
 */
export function hasExactMatch(options: readonly SearchableOption[], query: string): boolean {
  const key = normalizeSearchText(query);
  if (!key) return false;
  return options.some((o) => {
    if (o.id === "") return false;
    if (normalizeSearchText(o.label) === key) return true;
    return (o.searchText ?? "").split(/\s+/).some((alias) => normalizeSearchText(alias) === key);
  });
}

/** 要不要在下拉底部顯示「＋ 新增『xxx』」：有打字、且名單裡沒有完全同名的。 */
export function shouldOfferQuickCreate(options: readonly SearchableOption[], query: string): boolean {
  return normalizeSearchText(query).length > 0 && !hasExactMatch(options, query);
}

/**
 * 鍵盤反白移動（純函式）：在「篩選後選項」＋（可選的）底部動作列之間循環移動，
 * 跳過 disabled。動作列（快速新增／跳轉入口）的索引＝list.length。
 * from=-1（沒有反白）時 ↓ 去第一個可選、↑ 去最後一個（動作列優先於最後一個選項）。
 * 回 -1＝沒有任何可選的列。
 */
export function nextActiveIndex(
  list: readonly SearchableOption[],
  from: number,
  step: 1 | -1,
  hasFooterAction: boolean,
): number {
  const total = list.length + (hasFooterAction ? 1 : 0);
  if (total === 0) return -1;
  const selectable = (i: number) => i === list.length || !list[i]!.disabled;
  let i = from < 0 && step === -1 ? total : from;
  for (let n = 0; n < total; n++) {
    i = (((i + step) % total) + total) % total;
    if (selectable(i)) return i;
  }
  return -1;
}

/** 開啟清單時預設反白：目前選到的那筆，沒有就第一個可選的（不含動作列）。 */
export function initialActiveIndex(list: readonly SearchableOption[], value: string): number {
  const idx = list.findIndex((o) => o.id === value && !o.disabled);
  return idx >= 0 ? idx : nextActiveIndex(list, -1, 1, false);
}
