"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { inputCls as defaultInputCls } from "@/components/admin-ui";
import {
  CLOSED,
  comboReduce,
  filterEmployeeOptions,
  keyIntent,
  placeListbox,
  type ComboAction,
  type ComboState,
  type EmployeeOption,
} from "@/lib/employee-combobox";

export type { EmployeeOption } from "@/lib/employee-combobox";

/**
 * 可搜尋的員工選單（自繪 combobox；取代原生 <select>）。邏輯在 lib/employee-combobox.ts（純函式、有單元測試）。
 *
 *   • 輸入即篩選（label＋searchText：工號、姓名、身分證、員工 ID…）；點選或 ↑↓＋Enter 選取；Esc／點外面關閉
 *   • 已選者顯示在輸入框；`clearable` 時右側有「×」清除（回到 emptyValue）
 *   • `emptyLabel` 有給 → 清單第一列是空選項（例「全部員工」「請選擇」），value 為 ""
 *   • `required` → 沒選時輸入框 setCustomValidity，表單送出會被瀏覽器擋（與原生 select required 一致）
 *   • 選項可帶 group（顯示組標題，例部門／已離職）、note（右側小字）、disabled
 *   • 底部固定「＋ 新增員工（邀請流程）」跳轉列（另開分頁到員工名冊的新增／邀請表單，
 *     不在這裡亂建員工；`hideCreateLink` 可關掉，例篩選情境不想要時）
 *   • a11y：input role=combobox＋aria-expanded／aria-controls／aria-activedescendant；ul role=listbox；li role=option
 */
export function EmployeeCombobox({
  options,
  value,
  onChange,
  placeholder = "輸入工號、姓名搜尋",
  emptyLabel,
  clearable = true,
  disabled,
  required,
  id,
  name,
  ariaLabel,
  className,
  inputClassName,
  testId,
  title,
  labelledBy,
  hideCreateLink,
}: {
  options: readonly EmployeeOption[];
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
  /** 空選項的文字（例「全部員工」「請選擇」）；不給＝沒有空選項。 */
  emptyLabel?: string;
  clearable?: boolean;
  disabled?: boolean;
  required?: boolean;
  id?: string;
  /** 有給就帶一個 hidden input（表單用 FormData 讀值的頁面）。 */
  name?: string;
  ariaLabel?: string;
  className?: string;
  inputClassName?: string;
  testId?: string;
  /** 輸入框的 title（例：唯讀原因提示）。 */
  title?: string;
  /** 可見 label 的 id（有就用 aria-labelledby；有可見 label 時請不要再給 ariaLabel）。 */
  labelledBy?: string;
  /** 關掉底部「＋ 新增員工（邀請流程）」跳轉列。 */
  hideCreateLink?: boolean;
}) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-input`;
  const listId = `${autoId}-list`;
  const optionId = (i: number) => `${autoId}-opt-${i}`;
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [state, setState] = useState<ComboState>(CLOSED);
  /** 鍵盤反白是否在底部新增員工列（state.active 只管選項列）。 */
  const [footerActive, setFooterActive] = useState(false);
  // 清單用 position: fixed 依輸入框位置擺放：放在表格（overflow-x-auto）或卡片（overflow-hidden）裡也不會被裁掉。
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);

  const allOptions = useMemo<EmployeeOption[]>(
    () => (emptyLabel !== undefined ? [{ id: "", label: emptyLabel }, ...options] : [...options]),
    [emptyLabel, options],
  );
  const list = useMemo(() => filterEmployeeOptions(allOptions, state.query), [allOptions, state.query]);
  const selected = allOptions.find((o) => o.id === value) ?? null;

  function dispatch(action: ComboAction) {
    const r = comboReduce(state, action, allOptions, value);
    setState(r.state);
    if (r.select !== undefined && r.select !== value) onChange(r.select);
  }

  const showCreateLink = !hideCreateLink;
  function openCreateLink() {
    setState(CLOSED);
    setFooterActive(false);
    window.open("/admin/employees?create=1", "_blank", "noopener");
  }

  // 點外面關閉
  useEffect(() => {
    if (!state.open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setState(CLOSED);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [state.open]);

  useEffect(() => {
    if (!state.open) {
      setPos(null);
      return;
    }
    const place = () => {
      const r = inputRef.current?.getBoundingClientRect?.();
      if (!r) return;
      const p = placeListbox(r, window.innerHeight);
      // 輸入框捲出可視範圍 → 關閉清單（不要留一塊浮在畫面上的清單）
      if (p.close) setState(CLOSED);
      else setPos({ top: p.top, left: p.left, width: p.width, maxHeight: p.maxHeight });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [state.open]);

  // 反白的選項捲進可視範圍
  useEffect(() => {
    if (!state.open || state.active < 0) return;
    const el = typeof CSS !== "undefined" ? listRef.current?.querySelector<HTMLElement>(`#${CSS.escape(optionId(state.active))}`) : null;
    el?.scrollIntoView?.({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.open, state.active]);

  // required：沒選（value 空）就讓瀏覽器擋表單送出
  useEffect(() => {
    inputRef.current?.setCustomValidity?.(required && !value ? "請選擇員工" : "");
  }, [required, value]);

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    // 規則在 lib keyIntent（有單元測試）：Enter 一律不送出表單；Home／End 不攔截（讓游標移動）。
    const intent = keyIntent(e.key);
    if (intent.preventDefault) e.preventDefault();
    if (!intent.dispatch) return;
    // 底部新增員工列的鍵盤導覽：最後一個選項再 ↓ 到新增列，↑ 回選項，Enter 開邀請表單。
    if (showCreateLink && state.open && footerActive) {
      if (e.key === "Enter") return openCreateLink();
      if (e.key === "ArrowUp") {
        setFooterActive(false);
        return;
      }
      if (e.key === "ArrowDown") {
        setFooterActive(false);
        dispatch({ type: "key", key: "ArrowDown" });
        return;
      }
      if (e.key === "Escape" || e.key === "Tab") setFooterActive(false);
    } else if (showCreateLink && state.open && e.key === "ArrowDown" && state.active >= 0) {
      const next = comboReduce(state, { type: "key", key: "ArrowDown" }, allOptions, value);
      // 下一步會繞回第一個選項 → 先停在底部新增列。
      if (next.state.active <= state.active) {
        setFooterActive(true);
        return;
      }
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") setFooterActive(false);
    dispatch({ type: "key", key: e.key });
  }

  const shownText = state.open ? state.query : (selected && selected.id !== "" ? selected.label : "");
  const showEmptyPlaceholder = !state.open && selected?.id === "" && emptyLabel ? emptyLabel : placeholder;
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
          aria-expanded={state.open}
          aria-controls={state.open ? listId : undefined}
          aria-activedescendant={state.open && state.active >= 0 ? optionId(state.active) : undefined}
          aria-label={ariaLabel}
          aria-labelledby={labelledBy}
          aria-required={required || undefined}
          title={title}
          className={[inputClassName ?? defaultInputCls, "pr-14"].join(" ")}
          value={shownText}
          placeholder={showEmptyPlaceholder}
          disabled={disabled}
          required={required}
          onFocus={() => dispatch({ type: "focus" })}
          onClick={() => {
            if (!state.open) dispatch({ type: "focus" });
          }}
          onChange={(e) => dispatch({ type: "type", query: e.target.value })}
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
                setState(CLOSED);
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
      {state.open && !disabled && (
        <div
          className="fixed z-[60] overflow-hidden rounded-md border border-gray-200 bg-white text-sm shadow-lg"
          style={pos ? { top: pos.top, left: pos.left, width: pos.width } : { visibility: "hidden" }}
        >
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={ariaLabel ?? "員工"}
          className="overflow-y-auto py-1"
          style={pos ? { maxHeight: Math.max(80, pos.maxHeight - (showCreateLink ? 44 : 0)) } : undefined}
        >
          {list.length === 0 && (
            <li role="presentation" className="px-3 py-2 text-gray-400">
              找不到員工（新進同仁請用下方邀請流程新增）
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
                    i === state.active ? "bg-sky-50" : "",
                    o.id === value ? "font-medium text-gray-900" : "text-gray-700",
                    o.disabled ? "cursor-not-allowed opacity-50" : "",
                  ].join(" ")}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => { setFooterActive(false); dispatch({ type: "hover", index: i }); }}
                  onClick={() => {
                    if (o.disabled) return;
                    setState(CLOSED);
                    if (o.id !== value) onChange(o.id);
                  }}
                >
                  <span className="min-w-0 break-words">{o.label}</span>
                  {o.note && <span className="shrink-0 text-xs text-gray-400">{o.note}</span>}
                </div>
              </li>
            );
          })}
        </ul>
        {showCreateLink && (
          <div className="border-t border-gray-100">
            <a
              href="/admin/employees?create=1"
              target="_blank"
              rel="noopener noreferrer"
              data-testid="employee-create-link"
              className={["block px-3 py-2 font-medium", footerActive ? "bg-sky-50" : ""].join(" ")}
              style={{ color: "var(--brand)" }}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setFooterActive(true)}
              onClick={() => {
                setState(CLOSED);
                setFooterActive(false);
              }}
            >
              ＋ 新增員工（邀請流程，另開分頁）
            </a>
          </div>
        )}
        </div>
      )}
    </div>
  );
}
