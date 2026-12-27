/**
 * 長清單表格的外框：表頭釘在上方（業主 2026-12：往下捲時要一直看得到欄位名稱）。
 *
 * 用法：把原本包表格的 `<div className="overflow-x-auto">` 換成 `<StickyTableScroll>`，裡面直接放 `<table>`。
 *
 * 為什麼是「框內捲動」而不是釘在整頁上方：
 *   - 表格在手機要能左右捲，外層一定有 `overflow-x: auto`；CSS 規定只要一個方向不是 visible，另一個方向也會
 *     變成 auto，這個外框就成了表頭 sticky 的參考容器——跟著整頁捲時表頭根本不會黏（後台 Card 的
 *     `overflow-hidden` 也一樣會擋）。
 *   - 所以讓這個外框自己也負責直向捲動（高度上限＝視窗高度扣掉頁首），表頭釘在「框的頂端」。
 *     框一定在頁面內容區裡，不會跑到手機版固定頂列（AdminShell 的 sticky header）底下被蓋住。
 *   - 與員工列表（admin/employees）、專案總表、打卡日／週檢視既有的做法一致。
 *
 * 樣式在 globals.css 的 `.table-sticky-scroll`：只鎖定「直屬」那張表的表頭（`> table > thead > tr > th`），
 * 展開列裡的巢狀小表格不受影響；列印時取消高度上限與釘選，整張表照常印完。
 * 資料列少、沒超過高度上限時不會出現框內捲軸，看起來跟原本一樣。
 */
import type { ReactNode } from "react";

export const STICKY_TABLE_SCROLL_CLASS = "table-sticky-scroll";

export function StickyTableScroll({
  label,
  className,
  children,
}: {
  /** 表格名稱（例：「簽核清單」）。有給就把外框標成可用鍵盤聚焦、捲動的區域。 */
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  const cls = [STICKY_TABLE_SCROLL_CLASS, className].filter(Boolean).join(" ");
  if (!label) return <div className={cls}>{children}</div>;
  return (
    <div className={cls} role="region" aria-label={`${label}（可捲動）`} tabIndex={0}>
      {children}
    </div>
  );
}
