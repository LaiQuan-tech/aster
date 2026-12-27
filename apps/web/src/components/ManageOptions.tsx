"use client";

import { useEffect, useRef, useState } from "react";
import { BottomSheet, Button, ErrorText, inputCls } from "@/components/admin-ui";
import {
  deleteOptionItem,
  getOptionList,
  humanizeOptionListError,
  invalidateOptionList,
  putOptionList,
  useOptionList,
  type OptionListDetail,
} from "@/lib/option-lists-api";
import {
  OPTION_LABEL_MAX,
  buildPutItems,
  moveRow,
  newOptionRow,
  removeOptionRow,
  restoreOptionRow,
  rowsFromDetail,
  validateOptionRows,
  type OptionRow,
} from "@/lib/option-lists-edit";

/**
 * 下拉旁邊的「管理選項」（2026-12-27 業主：選項在用到它的表單就地維護，原本設定區的「選項清單」頁移除）。
 * 沒有管理權限的人看不到。按下跳小視窗：改名、排序、新增、移除，按「儲存」一次送出，表單的下拉立刻更新、
 * 表單已填的內容不動。
 *
 * 「移除」只有一顆：沒用過的直接刪掉；用過的改成不再出現在下拉（舊資料照常顯示原名稱），收在「已移除」可以恢復。
 */
export function ManageOptionsButton({ listKey, label = "管理選項", className = "" }: { listKey: string; label?: string; className?: string }) {
  const { canManage } = useOptionList(listKey);
  const [open, setOpen] = useState(false);
  if (!canManage) return null;
  return (
    <>
      <button
        type="button"
        className={`shrink-0 whitespace-nowrap text-xs font-medium hover:underline print:hidden ${className}`}
        style={{ color: "var(--brand)" }}
        onClick={() => setOpen(true)}
      >
        {label}
      </button>
      {open && <ManageOptionsSheet listKey={listKey} title={label} onClose={() => setOpen(false)} />}
    </>
  );
}

export function ManageOptionsSheet({ listKey, title, onClose }: { listKey: string; title: string; onClose: () => void }) {
  const [info, setInfo] = useState<OptionListDetail | null>(null);
  const [rows, setRows] = useState<OptionRow[]>([]);
  /** 按了移除、還沒存檔的代碼（都是沒被用過的）。 */
  const [removed, setRemoved] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [showInactive, setShowInactive] = useState(false);
  const seq = useRef(0);
  const focusKey = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    getOptionList(listKey, { manage: true })
      .then((detail) => {
        if (!active) return;
        setInfo(detail);
        setRows(rowsFromDetail(detail));
      })
      .catch((err) => {
        if (active) setError(humanizeOptionListError(err, "載入失敗"));
      });
    return () => {
      active = false;
    };
  }, [listKey]);

  const labelMax = info?.labelMax ?? OPTION_LABEL_MAX;
  const visible = rows.filter((r) => r.isActive);
  const inactive = rows.filter((r) => !r.isActive);
  const full = info?.maxItems !== undefined && rows.length >= info.maxItems;

  function change(next: OptionRow[]) {
    setRows(next);
    setDirty(true);
    setError(null);
  }
  function add() {
    if (full || saving) return;
    const key = `new-${(seq.current += 1)}`;
    focusKey.current = key;
    change([...visible, newOptionRow(key), ...inactive]);
  }
  function remove(row: OptionRow) {
    if (row.code && row.usage === 0) setRemoved((codes) => [...codes, row.code!]);
    change(removeOptionRow(rows, row.key));
  }
  function close() {
    if (saving) return;
    if (dirty && !window.confirm("修改還沒儲存，確定關閉？")) return;
    onClose();
  }

  async function save() {
    const problem = validateOptionRows(rows, labelMax, info?.maxItems);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    let left = removed;
    try {
      // 先刪再存：刪掉「甲」又新增同名「甲」才不會撞名。
      for (const code of removed) {
        await deleteOptionItem(listKey, code);
        left = left.filter((c) => c !== code);
      }
      const items = buildPutItems([...visible, ...inactive]);
      if (items.length > 0) await putOptionList(listKey, items);
      invalidateOptionList(listKey);
      onClose();
    } catch (err) {
      setRemoved(left);
      if (left.length !== removed.length) invalidateOptionList(listKey);
      setError(humanizeOptionListError(err, "儲存失敗"));
      setSaving(false);
    }
  }

  return (
    <BottomSheet
      open
      onClose={close}
      title={title}
      footer={
        <div className="grid grid-cols-2 gap-3">
          <Button type="button" variant="secondary" onClick={close} disabled={saving}>取消</Button>
          <Button type="button" onClick={() => void save()} disabled={saving || !info || !dirty}>{saving ? "儲存中…" : "儲存"}</Button>
        </div>
      }
    >
      <ErrorText>{error}</ErrorText>
      {!info ? (
        error ? null : <p className="py-6 text-center text-sm text-gray-500">載入中…</p>
      ) : (
        <div className="space-y-2">
          {visible.map((row, index) => {
            const name = row.label.trim() || "未命名";
            return (
              <div key={row.key} className="flex items-center gap-1">
                <input
                  className={inputCls}
                  value={row.label}
                  maxLength={labelMax}
                  placeholder="選項名稱"
                  aria-label={`第 ${index + 1} 個選項`}
                  disabled={saving}
                  ref={(el) => {
                    if (el && focusKey.current === row.key) {
                      focusKey.current = null;
                      el.focus();
                    }
                  }}
                  onChange={(e) => change(rows.map((r) => (r.key === row.key ? { ...r, label: e.target.value } : r)))}
                />
                <MoveButton label={`「${name}」往上移`} disabled={saving || index === 0} onClick={() => change([...moveRow(visible, index, -1), ...inactive])}>↑</MoveButton>
                <MoveButton label={`「${name}」往下移`} disabled={saving || index === visible.length - 1} onClick={() => change([...moveRow(visible, index, 1), ...inactive])}>↓</MoveButton>
                <button type="button" aria-label={`移除「${name}」`} className="shrink-0 px-2 py-2 text-sm text-gray-500 hover:text-red-600 disabled:opacity-30" disabled={saving} onClick={() => remove(row)}>移除</button>
              </div>
            );
          })}
          {visible.length === 0 && <p className="py-3 text-center text-sm text-gray-500">還沒有選項</p>}
          <button
            type="button"
            className="w-full rounded-[10px] border border-dashed border-gray-300 py-2.5 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50"
            disabled={saving || full}
            onClick={add}
          >
            {full ? `最多 ${info.maxItems} 項` : "＋ 新增選項"}
          </button>
          {inactive.length > 0 && (
            <div className="pt-2 text-sm">
              <button type="button" className="text-gray-500 hover:underline" aria-expanded={showInactive} onClick={() => setShowInactive((v) => !v)}>
                已移除 {inactive.length} 項（舊資料仍顯示原名稱）{showInactive ? "▴" : "▾"}
              </button>
              {showInactive && (
                <ul className="mt-1 divide-y divide-gray-100">
                  {inactive.map((row) => (
                    <li key={row.key} className="flex items-center justify-between py-2 text-gray-600">
                      <span className="min-w-0 truncate">{row.label}{row.usage > 0 ? `・${row.usage} 筆使用中` : ""}</span>
                      <button type="button" className="shrink-0 px-2 font-medium hover:underline" style={{ color: "var(--brand)" }} disabled={saving} aria-label={`恢復「${row.label}」`} onClick={() => change(restoreOptionRow(rows, row.key))}>恢復</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </BottomSheet>
  );
}

function MoveButton({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: string }) {
  return (
    <button type="button" aria-label={label} className="shrink-0 rounded px-2 py-2 text-gray-500 hover:bg-gray-100 disabled:opacity-30" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}
