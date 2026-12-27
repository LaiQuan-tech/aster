"use client";

import { SearchableSelect } from "@/components/SearchableSelect";
import { Button, Field, Input, Textarea } from "@/components/ess-ui";
import {
  OTHER_PROJECT_LABEL,
  OTHER_PROJECT_VALUE,
  projectLabel,
  type LogFormRow,
  type LogFormValue,
  type WorklogProject,
} from "@/lib/worklog";

/**
 * 工作日誌表單（受控、無內部狀態）：多列「專案下拉＋內容」＋一個總述文字框。
 * 打卡後彈窗（WorklogPromptSheet）與 /ess/worklog 的補寫共用。
 * 專案下拉來自 GET /my/worklog/projects（載入失敗＝只剩「其他／非專案」）；`extraProjects`
 * 是既有日誌裡、已不在我的專案清單的專案（編輯時保留原選項）。
 */
export function WorkLogEditor({
  value,
  onChange,
  projects,
  extraProjects = [],
  idPrefix,
  disabled,
}: {
  value: LogFormValue;
  onChange: (next: LogFormValue) => void;
  projects: readonly WorklogProject[];
  extraProjects?: readonly WorklogProject[];
  idPrefix: string;
  disabled?: boolean;
}) {
  const options = [...projects, ...extraProjects.filter((e) => !projects.some((p) => p.id === e.id))];
  const setRow = (idx: number, patch: Partial<LogFormRow>) =>
    onChange({ ...value, rows: value.rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)) });
  const removeRow = (idx: number) => {
    const rows = value.rows.filter((_, i) => i !== idx);
    onChange({ ...value, rows: rows.length > 0 ? rows : [{ project: "", note: "" }] });
  };
  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <p className="text-[13px] font-medium text-gray-600">工作項目</p>
        {value.rows.map((row, idx) => (
          <div key={idx} className="space-y-2 rounded-xl bg-[var(--ios-fill)] p-2.5">
            <div className="flex items-center gap-2">
              <label htmlFor={`${idPrefix}-p-${idx}`} className="sr-only">
                專案
              </label>
              <div className="min-w-0 flex-1">
                <SearchableSelect
                  id={`${idPrefix}-p-${idx}`}
                  options={[
                    ...options.map((p) => ({ id: p.id, label: projectLabel(p), searchText: projectLabel(p) })),
                    { id: OTHER_PROJECT_VALUE, label: OTHER_PROJECT_LABEL },
                  ]}
                  value={row.project}
                  disabled={disabled}
                  onChange={(id) => setRow(idx, { project: id })}
                  placeholder="輸入專案編號／名稱搜尋"
                  emptyLabel="選擇專案…"
                  ariaLabel="專案"
                />
              </div>
              {value.rows.length > 1 && (
                <button
                  type="button"
                  aria-label={`刪除第 ${idx + 1} 列`}
                  disabled={disabled}
                  onClick={() => removeRow(idx)}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl text-gray-400 hover:text-red-500"
                >
                  ×
                </button>
              )}
            </div>
            <label htmlFor={`${idPrefix}-n-${idx}`} className="sr-only">
              工作內容
            </label>
            <Input
              id={`${idPrefix}-n-${idx}`}
              value={row.note}
              disabled={disabled}
              maxLength={500}
              placeholder="做了什麼（例如：完成施工圖修正）"
              onChange={(e) => setRow(idx, { note: e.target.value })}
            />
          </div>
        ))}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={() => onChange({ ...value, rows: [...value.rows, { project: "", note: "" }] })}
        >
          ＋ 再加一項
        </Button>
      </div>
      <Field label="今日總述（選填）" htmlFor={`${idPrefix}-content`}>
        <Textarea
          id={`${idPrefix}-content`}
          rows={3}
          value={value.content}
          disabled={disabled}
          maxLength={4000}
          placeholder="整體進度、遇到的問題、明天預計"
          onChange={(e) => onChange({ ...value, content: e.target.value })}
        />
      </Field>
    </div>
  );
}
