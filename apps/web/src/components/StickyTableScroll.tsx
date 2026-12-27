"use client";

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
 *
 * 鍵盤：框內真的有東西可捲時才 `tabIndex=0`（讓鍵盤使用者能聚焦後用方向鍵捲）；資料少、不用捲時
 * 不放進 Tab 順序，免得多一個沒用的停駐點。是否可捲要量實際尺寸（掛上後量一次，之後框或表格大小變了再量）。
 */
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";

export const STICKY_TABLE_SCROLL_CLASS = "table-sticky-scroll";

/** 內容比框大（任一方向）才算可捲；差 1px 以內當作量測誤差。 */
export function isScrollable(box: { scrollHeight: number; clientHeight: number; scrollWidth: number; clientWidth: number }): boolean {
  return box.scrollHeight - box.clientHeight > 1 || box.scrollWidth - box.clientWidth > 1;
}

type Props = {
  /** 表格名稱（例：「簽核清單」）。有給就把外框標成具名區域；內容可捲時可用鍵盤聚焦。 */
  label?: string;
  className?: string;
  children: ReactNode;
};

export function StickyTableScroll(props: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrollable, setScrollable] = useState(false);
  // 業主 2026-12-27：不往下拉會沒發現還有資料——框內還有內容沒捲到時，底部/右側浮提示，捲到底自動消失。
  const [more, setMore] = useState({ down: false, right: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      setScrollable(isScrollable(el));
      setMore({
        down: el.scrollHeight - el.clientHeight - el.scrollTop > 4,
        right: el.scrollWidth - el.clientWidth - el.scrollLeft > 4,
      });
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    if (typeof ResizeObserver === "undefined") return () => el.removeEventListener("scroll", measure);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild); // 表格本身：資料列增減時高度會變
    return () => {
      el.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, []);
  return <StickyTableScrollView {...props} scrollable={scrollable} moreDown={more.down} moreRight={more.right} boxRef={ref} />;
}

/** 純顯示（沒有 hook，測試直接呼叫）；頁面請用上面的 `StickyTableScroll`。 */
export function StickyTableScrollView({
  label,
  className,
  children,
  scrollable,
  moreDown,
  moreRight,
  boxRef,
}: Props & { scrollable: boolean; moreDown?: boolean; moreRight?: boolean; boxRef?: Ref<HTMLDivElement> }) {
  const cls = [STICKY_TABLE_SCROLL_CLASS, className].filter(Boolean).join(" ");
  const box = !label ? (
    <div ref={boxRef} className={cls}>
      {children}
    </div>
  ) : (
    <div
      ref={boxRef}
      className={cls}
      role="region"
      aria-label={scrollable ? `${label}（可捲動）` : label}
      tabIndex={scrollable ? 0 : undefined}
    >
      {children}
    </div>
  );
  if (!moreDown && !moreRight) return box;
  return (
    <div className="relative">
      {box}
      {moreDown && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-gray-900/75 px-3 py-1 text-xs font-medium text-white shadow print:hidden"
        >
          往下捲還有更多 ↓
        </span>
      )}
      {moreRight && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-2 top-2 rounded-full bg-gray-900/75 px-3 py-1 text-xs font-medium text-white shadow print:hidden"
        >
          往右捲還有欄位 →
        </span>
      )}
    </div>
  );
}
