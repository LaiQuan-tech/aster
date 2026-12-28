"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { inputCls as defaultInputCls } from "@/components/admin-ui";
import { keyIntent, placeListbox } from "@/lib/employee-combobox";
import {
  filterSearchableOptions,
  initialActiveIndex,
  nextActiveIndex,
  shouldOfferQuickCreate,
  type SearchableOption,
} from "@/lib/searchable-select";

export type { SearchableOption } from "@/lib/searchable-select";

/**
 * 共用可搜尋下拉（自繪 combobox，取代實體選擇的原生 <select>：廠商／客戶／專案／部門／公司主體…）。
 * 純邏輯在 lib/searchable-select.ts（有單元測試）；員工選擇維持用 EmployeeCombobox。
 *
 *   • 打字即時篩選（名稱／簡稱／編號等 searchText 模糊比對，多字都要命中）；↑↓＋Enter 選取；Esc／點外面關閉
 *   • 已選者顯示在輸入框；`clearable` 時右側有「×」清除（回到 ""）
 *   • `emptyLabel` 有給 → 清單第一列是空選項（例「全部廠商」「請選擇」），value 為 ""
 *   • `required` → 沒選時輸入框 setCustomValidity，表單送出會被瀏覽器擋（與原生 select required 一致）
 *   • 找不到方便新增：給了 `onQuickCreate`，打了名單沒有的名字時下拉底部出現「＋ 新增『xxx』」；
 *     點下去（或鍵盤移到該列按 Enter）呼叫它——可以就地建檔回傳新 id（自動選中），
 *     也可以開啟呼叫端的引導式新增表單（回傳 void，建好後由呼叫端選中）。
 *   • 給了 `footerLink` → 底部固定一列跳轉入口（例員工邀請流程、新增專案；另開分頁，不遺失目前表單）。
 *   • a11y：input role=combobox＋aria-expanded／aria-controls／aria-activedescendant；ul role=listbox；li role=option
 */
export function SearchableSelect({
  options,
  value,
  onChange,
  placeholder = "輸入名稱搜尋",
  emptyLabel,
  clearable = true,
  disabled,
  required,
  requiredMessage = "請選擇",
  id,
  name,
  ariaLabel,
  className,
  inputClassName,
  testId,
  title,
  labelledBy,
  notFoundText = "找不到符合的項目",
  onQuickCreate,
  quickCreateLabel,
  footerLink,
}: {
  options: readonly SearchableOption[];
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
  /** 空選項的文字（例「全部廠商」「請選擇」）；不給＝沒有空選項。 */
  emptyLabel?: string;
  clearable?: boolean;
  disabled?: boolean;
  required?: boolean;
  /** required 沒選時瀏覽器擋送出的提示文字。 */
  requiredMessage?: string;
  id?: string;
  /** 有給就帶一個 hidden input（表單用 FormData 讀值的頁面）。 */
  name?: string;
  ariaLabel?: string;
  className?: string;
  inputClassName?: string;
  testId?: string;
  title?: string;
  /** 可見 label 的 id（有就用 aria-labelledby；有可見 label 時請不要再給 ariaLabel）。 */
  labelledBy?: string;
  notFoundText?: string;
  /**
   * 快速新增：收到使用者打的名字。回傳新項目的 id → 自動選中；回傳 void/null →
   * 呼叫端自行處理（例開啟引導式表單，建好後再選中）。丟出錯誤會顯示在下拉底部。
   */
  onQuickCreate?: (typedName: string) => Promise<string | null | void> | string | null | void;
  /** 底部新增列的文字；預設「＋ 新增『xxx』」。 */
  quickCreateLabel?: (typedName: string) => string;
  /** 底部跳轉入口（另開分頁）；與 onQuickCreate 同時給時，新增列優先、跳轉列在它下面。 */
  footerLink?: { href: string; label: string };
}) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-input`;
  const listId = `${autoId}-list`;
  const optionId = (i: number) => `${autoId}-opt-${i}`;
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // 清單用 position: fixed 依輸入框位置擺放：放在表格（overflow-x-auto）或卡片（overflow-hidden）裡也不會被裁掉。
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);

  const allOptions = useMemo<SearchableOption[]>(
    () => (emptyLabel !== undefined ? [{ id: "", label: emptyLabel }, ...options] : [...options]),
    [emptyLabel, options],
  );
  const list = useMemo(() => filterSearchableOptions(allOptions, query), [allOptions, query]);
  const selected = allOptions.find((o) => o.id === value) ?? null;
  const typedName = query.trim();
  const offerCreate = !!onQuickCreate && shouldOfferQuickCreate(allOptions, query);
  const hasFooter = offerCreate || !!footerLink;
  /** 底部動作列在鍵盤導覽中的索引（接在選項之後）；沒有動作列回 -1。 */
  const footerIndex = hasFooter ? list.length : -1;

  function close() {
    setOpen(false);
    setQuery("");
    setActive(-1);
    setCreateError(null);
  }

  function openList() {
    if (disabled) return;
    setOpen(true);
    setQuery("");
    setCreateError(null);
    setActive(initialActiveIndex(allOptions, value));
  }

  function pick(id: string) {
    close();
    // 點目前已選的那筆也要通知：呼叫端靠 onChange 標記「人選過」（例放款單付款公司不再自動帶入）。
    onChange(id);
  }

  async function runQuickCreate() {
    if (!onQuickCreate || creating || !typedName) return;
    setCreating(true);
    setCreateError(null);
    try {
      const newId = await onQuickCreate(typedName);
      close();
      if (typeof newId === "string" && newId && newId !== value) onChange(newId);
    } catch (err) {
      setCreateError(apiErrorMessage(err, "新增失敗，請稍後再試"));
    } finally {
      setCreating(false);
    }
  }

  function runFooter() {
    if (offerCreate) void runQuickCreate();
    else if (footerLink) {
      close();
      window.open(footerLink.href, "_blank", "noopener");
    }
  }

  // 點外面關閉
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const r = inputRef.current?.getBoundingClientRect?.();
      if (!r) return;
      const p = placeListbox(r, window.innerHeight);
      if (p.close) close();
      else setPos({ top: p.top, left: p.left, width: p.width, maxHeight: p.maxHeight });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 反白的選項捲進可視範圍
  useEffect(() => {
    if (!open || active < 0 || active >= list.length) return;
    const el = typeof CSS !== "undefined" ? listRef.current?.querySelector<HTMLElement>(`#${CSS.escape(optionId(active))}`) : null;
    el?.scrollIntoView?.({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, active, list.length]);

  // required：沒選（value 空）就讓瀏覽器擋表單送出
  useEffect(() => {
    inputRef.current?.setCustomValidity?.(required && !value ? requiredMessage : "");
  }, [required, requiredMessage, value]);

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    // 規則同 EmployeeCombobox（lib keyIntent）：Enter 一律不送出表單；Home／End 不攔截。
    const intent = keyIntent(e.key);
    if (intent.preventDefault) e.preventDefault();
    if (!intent.dispatch) return;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        if (!open) openList();
        else setActive((cur) => nextActiveIndex(list, cur, e.key === "ArrowDown" ? 1 : -1, hasFooter));
        break;
      }
      case "Enter": {
        if (!open) openList();
        else if (active === footerIndex && footerIndex >= 0) runFooter();
        else {
          const picked = list[active];
          if (picked && !picked.disabled) pick(picked.id);
        }
        break;
      }
      case "Escape":
      case "Tab":
        if (open) close();
        break;
    }
  }

  const shownText = open ? query : selected && selected.id !== "" ? selected.label : "";
  const showEmptyPlaceholder = !open && selected?.id === "" && emptyLabel ? emptyLabel : placeholder;
  let lastGroup: string | undefined;

  return (
    <div ref={rootRef} className={["relative w-full min-w-0", className].filter(Boolean).join(" ")} data-testid={testId}>
      <div className="relative">
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          role="combobox"
          autoComplete="off"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && active >= 0 && active < list.length ? optionId(active) : undefined}
          aria-label={ariaLabel}
          aria-labelledby={labelledBy}
          aria-required={required || undefined}
          title={title}
          className={[inputClassName ?? defaultInputCls, "pr-14"].join(" ")}
          value={shownText}
          placeholder={showEmptyPlaceholder}
          disabled={disabled}
          required={required}
          onFocus={() => {
            if (!open) openList();
          }}
          onClick={() => {
            if (!open) openList();
          }}
          onChange={(e) => {
            const q = e.target.value;
            setOpen(true);
            setQuery(q);
            setCreateError(null);
            const next = filterSearchableOptions(allOptions, q);
            setActive(nextActiveIndex(next, -1, 1, false));
          }}
          onKeyDown={onKeyDown}
        />
        <div className="pointer-events-none absolute inset-y-0 right-2 flex items-center gap-1">
          {clearable && value !== "" && !disabled && (
            <button
              type="button"
              tabIndex={-1}
              aria-label="清除選擇"
              className="pointer-events-auto rounded px-1 text-gray-400 hover:text-gray-700"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                close();
                onChange("");
                inputRef.current?.focus();
              }}
            >
              ×
            </button>
          )}
          <span aria-hidden="true" className="text-xs text-gray-400">
            ▾
          </span>
        </div>
      </div>
      {name && <input type="hidden" name={name} value={value} />}
      {open && !disabled && (
        <div
          className="fixed z-[60] overflow-hidden rounded-md border border-gray-200 bg-white text-sm shadow-lg"
          style={pos ? { top: pos.top, left: pos.left, width: pos.width } : { visibility: "hidden" }}
        >
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel ?? placeholder}
            className="overflow-y-auto py-1"
            style={pos ? { maxHeight: Math.max(80, pos.maxHeight - (hasFooter ? 44 : 0)) } : undefined}
          >
            {list.length === 0 && (
              <li role="presentation" className="px-3 py-2 text-gray-400">
                {notFoundText}
              </li>
            )}
            {list.map((o, i) => {
              const header = o.group !== undefined && o.group !== lastGroup ? o.group : null;
              lastGroup = o.group;
              return (
                <li key={`${o.id}-${i}`} role="presentation">
                  {header && <div className="px-3 pb-0.5 pt-2 text-xs font-semibold text-gray-400">{header}</div>}
                  <div
                    id={optionId(i)}
                    role="option"
                    aria-selected={o.id === value}
                    aria-disabled={o.disabled || undefined}
                    className={[
                      "flex cursor-pointer items-baseline justify-between gap-2 px-3 py-1.5",
                      i === active ? "bg-sky-50" : "",
                      o.id === value ? "font-medium text-gray-900" : "text-gray-700",
                      o.disabled ? "cursor-not-allowed opacity-50" : "",
                    ].join(" ")}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => {
                      if (!o.disabled) setActive(i);
                    }}
                    onClick={() => {
                      if (!o.disabled) pick(o.id);
                    }}
                  >
                    <span className="min-w-0 break-words">{o.label}</span>
                    {o.note && <span className="shrink-0 text-xs text-gray-400">{o.note}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
          {hasFooter && (
            <div className="border-t border-gray-100">
              {offerCreate ? (
                <button
                  type="button"
                  data-testid="searchable-quick-create"
                  disabled={creating}
                  className={[
                    "block w-full px-3 py-2 text-left font-medium disabled:opacity-50",
                    active === footerIndex ? "bg-sky-50" : "",
                  ].join(" ")}
                  style={{ color: "var(--brand)" }}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActive(footerIndex)}
                  onClick={() => void runQuickCreate()}
                >
                  {creating ? "新增中…" : (quickCreateLabel?.(typedName) ?? `＋ 新增「${typedName}」`)}
                </button>
              ) : null}
              {footerLink && (
                <a
                  href={footerLink.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="searchable-footer-link"
                  className={[
                    "block px-3 py-2 font-medium",
                    !offerCreate && active === footerIndex ? "bg-sky-50" : "",
                  ].join(" ")}
                  style={{ color: "var(--brand)" }}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => {
                    if (!offerCreate) setActive(footerIndex);
                  }}
                  onClick={() => close()}
                >
                  {footerLink.label}
                </a>
              )}
              {createError && (
                <p role="alert" className="px-3 pb-2 text-xs text-red-600">
                  {createError}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 可搜尋多選（例 KPI 受評者）：打字篩選、點選勾選／取消、已選以標籤列在下方可逐一移除。
 * 鍵盤 ↑↓ 移動、Enter 勾選／取消、Esc 關閉。純篩選邏輯同 SearchableSelect。
 */
export function SearchableMultiSelect({
  options,
  values,
  onChange,
  placeholder = "輸入名稱搜尋後勾選",
  ariaLabel,
  disabled,
}: {
  options: readonly SearchableOption[];
  values: readonly string[];
  onChange: (ids: string[]) => void;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  const autoId = useId();
  const listId = `${autoId}-list`;
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);
  const list = useMemo(() => filterSearchableOptions(options, query), [options, query]);
  const selectedSet = new Set(values);

  function toggle(id: string) {
    onChange(selectedSet.has(id) ? values.filter((v) => v !== id) : [...values, id]);
  }

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const r = inputRef.current?.getBoundingClientRect?.();
      if (!r) return;
      const p = placeListbox(r, window.innerHeight);
      if (p.close) setOpen(false);
      else setPos({ top: p.top, left: p.left, width: p.width, maxHeight: p.maxHeight });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    const intent = keyIntent(e.key);
    if (intent.preventDefault) e.preventDefault();
    if (!intent.dispatch) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!open) setOpen(true);
      else setActive((cur) => nextActiveIndex(list, cur, e.key === "ArrowDown" ? 1 : -1, false));
    } else if (e.key === "Enter") {
      if (!open) setOpen(true);
      else {
        const picked = list[active];
        if (picked && !picked.disabled) toggle(picked.id);
      }
    } else if (e.key === "Escape" || e.key === "Tab") {
      setOpen(false);
    }
  }

  return (
    <div ref={rootRef} className="relative w-full min-w-0">
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        className={`${defaultInputCls} pr-14`}
        value={open ? query : ""}
        placeholder={values.length > 0 ? `已選 ${values.length} 人，繼續搜尋加入` : placeholder}
        disabled={disabled}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onChange={(e) => {
          setOpen(true);
          setQuery(e.target.value);
          setActive(nextActiveIndex(filterSearchableOptions(options, e.target.value), -1, 1, false));
        }}
        onKeyDown={onKeyDown}
      />
      {values.length > 0 && (
        <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label="已選名單">
          {values.map((id) => {
            const opt = options.find((o) => o.id === id);
            return (
              <li key={id}>
                <button
                  type="button"
                  className="rounded-full bg-sky-50 px-2 py-0.5 text-xs text-sky-800 hover:bg-sky-100"
                  aria-label={`移除 ${opt?.label ?? id}`}
                  onClick={() => toggle(id)}
                >
                  {opt?.label ?? id} ×
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {open && !disabled && (
        <ul
          id={listId}
          role="listbox"
          aria-multiselectable="true"
          aria-label={ariaLabel ?? placeholder}
          className="fixed z-[60] overflow-y-auto rounded-md border border-gray-200 bg-white py-1 text-sm shadow-lg"
          style={pos ? { top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight } : { visibility: "hidden" }}
        >
          {list.length === 0 && (
            <li role="presentation" className="px-3 py-2 text-gray-400">
              找不到符合的項目
            </li>
          )}
          {list.map((o, i) => (
            <li key={o.id} role="presentation">
              <div
                role="option"
                aria-selected={selectedSet.has(o.id)}
                aria-disabled={o.disabled || undefined}
                className={[
                  "flex cursor-pointer items-center gap-2 px-3 py-1.5",
                  i === active ? "bg-sky-50" : "",
                  o.disabled ? "cursor-not-allowed opacity-50" : "",
                ].join(" ")}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => {
                  if (!o.disabled) setActive(i);
                }}
                onClick={() => {
                  if (!o.disabled) toggle(o.id);
                }}
              >
                <input type="checkbox" readOnly tabIndex={-1} checked={selectedSet.has(o.id)} aria-hidden="true" />
                <span className="min-w-0 break-words">{o.label}</span>
                {o.note && <span className="shrink-0 text-xs text-gray-400">{o.note}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
