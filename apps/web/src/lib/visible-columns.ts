/**
 * 「有資料才顯示」共用判斷（2026-12 業主：附件、單位、備註這類選填欄位，沒資料就別佔版面）。
 *
 * 規則（全站列表／卡片一致）：
 *   • 選填資訊欄位：這批資料裡**每一列都沒值** → 整欄隱藏；只有部分列有值 → 空格留白（不顯示「—」）。
 *   • 動作連結（查看附件／下載／查看明細）：真的有東西才顯示。
 *   • 卡片／明細裡的空欄位（「備註：—」）整行不顯示。
 *
 * 不適用：金額、數量、時數、狀態、日期、姓名、工號等核心欄位（「0」與空值意義不同，金額的「—」照舊）；
 * 列印頁、Excel／CSV 匯出、表單輸入欄位。
 *
 * 「有值」的定義見 `hasValue`：null／undefined／空白字串／佔位符（—、-）／空陣列＝沒值；
 * 數字（含 0）與布林一律算有值——數字欄位是否該隱藏請呼叫端自己決定（通常不該）。
 * 計數型欄位（附件數）請用 `hasCount`：只有 > 0 才算有。
 */
import { useMemo } from "react";

/** 被當成「沒填」的顯示佔位符。 */
const PLACEHOLDERS = new Set(["—", "-", "–", "－"]);

/** 單一值是否「有內容」。 */
export function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 && !PLACEHOLDERS.has(trimmed);
  }
  if (Array.isArray(value)) return value.some(hasValue);
  if (typeof value === "number") return !Number.isNaN(value);
  return true;
}

/** 計數（附件數等）：是有限正數才算有。null／undefined／0／負數／NaN 都是沒有。 */
export function hasCount(count: number | null | undefined): boolean {
  return typeof count === "number" && Number.isFinite(count) && count > 0;
}

/** 這批資料裡，至少一列的 accessor 取到有值。 */
export function columnHasData<T>(rows: readonly T[], accessor: (row: T) => unknown): boolean {
  return rows.some((row) => hasValue(accessor(row)));
}

/**
 * 一次判斷多個選填欄位：回傳 `{ 欄位鍵: 是否顯示 }`。
 *
 * @example
 *   const show = visibleColumns(rows, { dept: (r) => r.deptName, note: (r) => r.note });
 *   {show.dept && <th>單位</th>}
 */
export function visibleColumns<T, K extends string>(
  rows: readonly T[],
  accessors: Record<K, (row: T) => unknown>,
): Record<K, boolean> {
  const out = {} as Record<K, boolean>;
  for (const key of Object.keys(accessors) as K[]) out[key] = columnHasData(rows, accessors[key]);
  return out;
}

/**
 * `visibleColumns` 的 hook 版（依 rows 重算）。accessors 每次 render 都是新物件也沒關係——
 * 只拿 rows 當依賴；accessor 應該是純取值函式。
 */
export function useVisibleColumns<T, K extends string>(
  rows: readonly T[],
  accessors: Record<K, (row: T) => unknown>,
): Record<K, boolean> {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => visibleColumns(rows, accessors), [rows]);
}

/**
 * 先濾掉沒值的項目，再在相鄰項目之間插入分隔符（例如「｜」）。
 * 保證輸出不會以分隔符開頭／結尾，也不會有連續分隔符。
 * 「沒值」沿用 `hasValue`，另外把 `false`（`cond && <x/>` 的結果）也視為沒值。
 */
export function joinPresent<T, S>(items: readonly T[], separator: S): (T | S)[] {
  const out: (T | S)[] = [];
  for (const item of items) {
    if (item === false || !hasValue(item)) continue;
    if (out.length > 0) out.push(separator);
    out.push(item);
  }
  return out;
}

/** 顯示用：有值回原字串（trim 後），沒值回空字串——空格子留白、不畫「—」。 */
export function blankIfEmpty(value: string | null | undefined): string {
  return hasValue(value) ? String(value).trim() : "";
}
