"use client";

/**
 * 可折疊篩選區——後台「上面一大塊搜尋條件＋下面長清單」的頁面共用（業主 2026-12：搜尋條件太佔位置，
 * 收起來、有需要才點開）。
 *
 * - 預設收起，只剩一列：［篩選 · N ▾］＋已套用條件＋「清除條件」＋右側動作鈕（匯出等）。
 * - **有套用條件時不能讓人以為看到的是全部資料**：折疊鈕變品牌色並帶數量、列上逐一列出套用了哪些條件、
 *   再加一句「已套用 N 個條件，下方不是全部資料」。收起、展開都看得到。
 *   提醒的 role="status" 容器**常駐**、只換內容——live region 要先存在，內容變了讀屏才會唸。
 * - `scope`：頁面本來就只看一段預設範圍（例：打卡紀錄預設「近 7 天」）時用。那不是使用者加的條件，
 *   不算進數量、不會讓「清除條件」出現，只以灰色標籤＋中性的一句話說明目前範圍。
 * - `actions`（匯出 CSV 之類）放在折疊列上，收起時照樣按得到。
 * - 收起只是 `hidden`，不卸載：填到一半的欄位會保留；頁面重抓資料時開合狀態也不會跳掉
 *   （狀態存在 lib/filter-panel，不在會被重畫掉的地方）。
 * - 開合狀態按頁分開記在 sessionStorage（`pageKey`），理由見 lib/filter-panel.ts。
 * - 折疊鈕是原生 button（Tab 得到、Enter／Space 可操作），帶 `aria-expanded`／`aria-controls`。
 *
 * 本元件不包 Card：要獨立一張卡就在外面包 `<Card>`；要放進現有的卡片裡就直接放。
 * 篩選行為本身（什麼時候查、查什麼）完全留在頁面，這裡只管版面。
 */
import { useCallback, useId, useSyncExternalStore, type ReactNode } from "react";
import {
  filterAppliedNotice,
  filterToggleAriaLabel,
  filterToggleLabel,
  readFilterPanelOpen,
  subscribeFilterPanel,
  writeFilterPanelOpen,
} from "@/lib/filter-panel";

export type CollapsibleFiltersProps = {
  /** 這一頁（或這個分頁）專用的代號，開合狀態按它分開記。例：`approvals`。 */
  pageKey: string;
  /** 目前「已經套用在清單上」的條件，一條一句（用 lib/filter-panel 的 `appliedFilters` 產生）。 */
  applied: readonly string[];
  /** 預設就在看的範圍（例：「近 7 天」）；中性說明，不算條件。 */
  scope?: string | null;
  /** 一鍵清除；不傳就不顯示「清除條件」。 */
  onClear?: () => void;
  /** 放在折疊列右側、收起時也要按得到的動作（匯出 CSV 等）。 */
  actions?: ReactNode;
  /** 沒記過時是否展開。預設收起。 */
  defaultOpen?: boolean;
  className?: string;
  /** 篩選欄位本體。 */
  children: ReactNode;
};

export function CollapsibleFilters({ pageKey, defaultOpen = false, ...rest }: CollapsibleFiltersProps) {
  const panelId = useId();
  const open = useSyncExternalStore(
    subscribeFilterPanel,
    () => readFilterPanelOpen(pageKey, defaultOpen),
    () => defaultOpen, // SSR／hydration 先用預設，掛上後才換成記住的狀態
  );
  const onToggle = useCallback(() => {
    writeFilterPanelOpen(pageKey, !readFilterPanelOpen(pageKey, defaultOpen));
  }, [defaultOpen, pageKey]);
  return <CollapsibleFiltersView {...rest} open={open} onToggle={onToggle} panelId={panelId} />;
}

/** 純顯示（沒有 hook，測試直接呼叫）；頁面請用上面的 `CollapsibleFilters`。 */
export function CollapsibleFiltersView({
  applied,
  scope,
  onClear,
  actions,
  className,
  children,
  open,
  onToggle,
  panelId,
}: Omit<CollapsibleFiltersProps, "pageKey" | "defaultOpen"> & {
  open: boolean;
  onToggle: () => void;
  panelId: string;
}) {
  const count = applied.length;
  const active = count > 0;
  const notice = filterAppliedNotice(count, scope);
  return (
    <div className={className} data-filters-open={open ? "true" : "false"}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={filterToggleAriaLabel(count)}
          className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] md:min-h-10 ${
            active ? "border-transparent text-white" : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
          }`}
          style={active ? { backgroundColor: "var(--brand)" } : undefined}
        >
          <svg aria-hidden="true" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
            <path d="M3 5.25A.75.75 0 013.75 4.5h12.5a.75.75 0 010 1.5H3.75A.75.75 0 013 5.25zm2.5 4.75a.75.75 0 01.75-.75h7.5a.75.75 0 010 1.5h-7.5A.75.75 0 015.5 10zm2.5 4.75a.75.75 0 01.75-.75h2.5a.75.75 0 010 1.5h-2.5a.75.75 0 01-.75-.75z" />
          </svg>
          <span aria-hidden="true">{filterToggleLabel(count)}</span>
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            fill="currentColor"
            className={`h-4 w-4 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
          >
            <path
              fillRule="evenodd"
              d="M5.23 7.21a.75.75 0 011.06.02L10 11.17l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
              clipRule="evenodd"
            />
          </svg>
        </button>

        {(active || scope) && (
          <ul aria-label={active ? "已套用的篩選條件" : "目前顯示範圍"} className="flex min-w-0 flex-wrap items-center gap-1.5">
            {scope ? (
              <li
                data-scope="true"
                className="max-w-[16rem] truncate rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium leading-5 text-gray-600"
                title={scope}
              >
                {scope}
              </li>
            ) : null}
            {applied.map((text) => (
              <li
                key={text}
                className="max-w-[16rem] truncate rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-medium leading-5 text-amber-800"
                title={text}
              >
                {text}
              </li>
            ))}
          </ul>
        )}

        {active && onClear && (
          <button
            type="button"
            onClick={onClear}
            className="min-h-11 shrink-0 rounded-lg px-2 text-sm font-medium text-gray-600 underline hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] md:min-h-10"
          >
            清除條件
          </button>
        )}

        {actions ? <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
      </div>

      {/* 常駐的 live region：沒有提醒時留空（不佔版面），內容出現／改變時讀屏才唸得到。 */}
      <p
        role="status"
        className={notice ? `mt-2 text-xs font-medium ${active ? "text-amber-800" : "text-gray-500"}` : "sr-only"}
      >
        {notice ?? ""}
      </p>

      <div id={panelId} hidden={!open} className="mt-4">
        {children}
      </div>
    </div>
  );
}
