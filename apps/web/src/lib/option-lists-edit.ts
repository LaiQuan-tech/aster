/**
 * 「管理選項」小視窗（components/ManageOptions.tsx）的編輯規則（純函式，無 React；有 vitest）。
 *
 * 頁面把一份清單攤成可編輯的列（`OptionRow`），使用者改名、上下移、勾停用、新增列之後按「儲存」，
 * 整批送 `PUT /option-lists/:key`：列的順序＝排序（sortOrder 依位置 10、20、30…），已存的列帶 code、
 * 新增的列不帶（code 由後端產生）。刪除不走這裡（獨立的 DELETE，只准刪沒被用過的）。
 */
import type { OptionItemInput, OptionListDetail } from "./option-lists-api";

/** 與後端 OPTION_LABEL_MAX 一致。 */
export const OPTION_LABEL_MAX = 40;
/** 排序值的間距：依位置 10、20、30…，之後後端新增的項目接在最大值＋10。 */
export const OPTION_SORT_STEP = 10;

export interface OptionRow {
  /** React key：已存的列用 code，新增的列用本地產生的 `new-…`。 */
  key: string;
  /** 已存的項目才有；新增的列沒有。 */
  code?: string;
  label: string;
  isActive: boolean;
  /** 載入時被資料引用的筆數（新增的列＝0）；刪除鈕看這個。 */
  usage: number;
}

/** 管理視圖 → 可編輯的列（順序照後端給的 sortOrder 排）。 */
export function rowsFromDetail(detail: Pick<OptionListDetail, "items" | "usage">): OptionRow[] {
  return detail.items.map((item) => ({
    key: item.code,
    code: item.code,
    label: item.label,
    isActive: item.isActive !== false,
    usage: detail.usage?.[item.code] ?? 0,
  }));
}

export function newOptionRow(key: string): OptionRow {
  return { key, label: "", isActive: true, usage: 0 };
}

/** 「移除」：用過的改成不再出現在下拉（舊資料照常顯示），沒用過的（含還沒存檔的新列）整列拿掉。 */
export function removeOptionRow(rows: readonly OptionRow[], key: string): OptionRow[] {
  return rows.flatMap((row) => (row.key !== key ? [row] : row.code && row.usage > 0 ? [{ ...row, isActive: false }] : []));
}

/** 「恢復」：重新出現在下拉，排在使用中的最後。 */
export function restoreOptionRow(rows: readonly OptionRow[], key: string): OptionRow[] {
  const target = rows.find((row) => row.key === key);
  if (!target) return [...rows];
  const rest = rows.filter((row) => row.key !== key);
  return [...rest.filter((r) => r.isActive), { ...target, isActive: true }, ...rest.filter((r) => !r.isActive)];
}

/** 新增的列和這次剛移除的選項同名 → 沿用原本那一筆（不刪、只更新），避免撞名。 */
export function reuseRemovedOptions(rows: readonly OptionRow[], removed: readonly OptionRow[]): { rows: OptionRow[]; removed: OptionRow[] } {
  let left = [...removed];
  const next = rows.map((row) => {
    const same = row.code ? undefined : left.find((r) => normalizeOptionLabel(r.label) === normalizeOptionLabel(row.label));
    if (!same) return row;
    left = left.filter((r) => r !== same);
    return { ...row, code: same.code };
  });
  return { rows: next, removed: left };
}

/** 把第 `index` 列往上（-1）或往下（+1）挪一格；已在邊界就原樣回（回新陣列，不改原陣列）。 */
export function moveRow<T>(rows: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  const next = [...rows];
  if (index < 0 || index >= rows.length || target < 0 || target >= rows.length) return next;
  [next[index], next[target]] = [next[target] as T, next[index] as T];
  return next;
}

/** 名稱比對用的正規化：與後端 optionLabelKey 同一套（trim、全形轉半形、轉小寫）——「ABC」「ａｂｃ」視為同名。 */
export function normalizeOptionLabel(label: string): string {
  return label.trim().normalize("NFKC").toLocaleLowerCase("en-US");
}

/**
 * 存檔前的檢查（後端仍是最後防線）：回第一個問題的說明，沒問題回 null。
 *   • 已存的項目名稱被清空 → 不能存（要拿掉請停用或刪除）；新增卻沒填名稱的空列直接略過。
 *   • 名稱超過 40 字、同清單名稱重複（正規化後比）。
 */
export function validateOptionRows(rows: readonly OptionRow[], labelMax: number = OPTION_LABEL_MAX, maxItems?: number): string | null {
  const seen = new Set<string>();
  for (const row of rows) {
    const label = row.label.trim();
    if (!label) {
      if (row.code) return "已存的選項名稱不能空白；要拿掉請按「移除」。";
      continue;
    }
    if (label.length > labelMax) return `名稱「${label.slice(0, 10)}…」超過 ${labelMax} 字。`;
    const key = normalizeOptionLabel(label);
    if (rows.some((r) => r !== row && !r.isActive && normalizeOptionLabel(r.label) === key)) return `「${label}」在下方「已移除」裡，請按「恢復」，不用重新新增。`;
    if (seen.has(key)) return `名稱重複：「${label}」，請改一下再存。`;
    seen.add(key);
  }
  if (maxItems !== undefined && seen.size > maxItems) return `最多 ${maxItems} 項，請先刪掉用不到的。`;
  return null;
}

/** 列 → PUT 的 items：略過空白的新增列；名稱 trim；排序依位置 10、20、30…；已存的列帶 code。 */
export function buildPutItems(rows: readonly OptionRow[]): OptionItemInput[] {
  const items: OptionItemInput[] = [];
  for (const row of rows) {
    const label = row.label.trim();
    if (!label) continue;
    items.push({
      ...(row.code ? { code: row.code } : {}),
      label,
      sortOrder: (items.length + 1) * OPTION_SORT_STEP,
      isActive: row.isActive,
    });
  }
  return items;
}
