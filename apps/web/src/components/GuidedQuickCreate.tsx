"use client";

import type { ReactNode } from "react";
import { inputCls, labelCls } from "@/components/admin-ui";
import type { GuidedFormCheck } from "@/lib/quick-create-validation";

/**
 * 引導式快速新增表單的共用零件（廠商／客戶）：完成度條＋缺項清單、欄位外框（必填標示＋即時錯誤）。
 * 必填規則在 lib/quick-create-validation.ts。
 */

/** 完成度＋缺項清單：缺什麼一眼看見；全齊時顯示可以儲存。 */
export function GuidedProgress({ check, saveLabel }: { check: GuidedFormCheck; saveLabel: string }) {
  return (
    <div className="rounded-lg bg-slate-50 p-3" data-testid="guided-progress">
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="font-medium text-gray-700">
          {check.complete ? "必填都填好了，可以儲存" : `還缺 ${check.issues.length} 項必填`}
        </span>
        <span className="text-gray-500">{check.percent}%</span>
      </div>
      <div
        className="mt-1.5 h-2 overflow-hidden rounded-full bg-gray-200"
        role="progressbar"
        aria-valuenow={check.percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="必填完成度"
      >
        <div
          className="h-full rounded-full transition-all"
          style={{ width: `${check.percent}%`, background: check.complete ? "#16a34a" : "var(--brand)" }}
        />
      </div>
      {!check.complete && (
        <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="缺項清單">
          {check.issues.map((issue) => (
            <li key={issue.field} className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800">
              {issue.label}
              {issue.message !== "尚未填寫" && issue.message !== "尚未選擇" ? `：${issue.message}` : ""}
            </li>
          ))}
        </ul>
      )}
      {check.complete && <p className="mt-1 text-xs text-gray-500">按下方「{saveLabel}」就會建檔並自動選中，不會離開目前表單。</p>}
    </div>
  );
}

/** 欄位外框：label（必填加 ＊）、即時錯誤（碰過欄位才顯示，避免一打開整片紅）。 */
export function GuidedField({
  label,
  required,
  error,
  hint,
  wide,
  children,
}: {
  label: string;
  required?: boolean;
  error?: string | null;
  hint?: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={wide ? "sm:col-span-2" : undefined}>
      <span className={labelCls}>
        {label}
        {required && <span className="text-red-500"> ＊</span>}
      </span>
      {children}
      {hint && !error && <p className="mt-1 text-xs text-gray-400">{hint}</p>}
      {error && (
        <p role="alert" className="mt-1 text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}

/** 文字輸入欄（受控）；touched 後才顯示該欄錯誤。 */
export function GuidedTextInput({
  value,
  onChange,
  onBlur,
  placeholder,
  ariaLabel,
  maxLength,
  inputMode,
  list,
  invalid,
}: {
  value: string;
  onChange: (v: string) => void;
  onBlur?: () => void;
  placeholder?: string;
  ariaLabel: string;
  maxLength?: number;
  inputMode?: "numeric" | "tel" | "email" | "text";
  list?: string;
  invalid?: boolean;
}) {
  return (
    <input
      aria-label={ariaLabel}
      aria-invalid={invalid || undefined}
      className={`${inputCls} ${invalid ? "border-red-400" : ""}`}
      value={value}
      placeholder={placeholder}
      maxLength={maxLength}
      inputMode={inputMode}
      list={list}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur}
    />
  );
}

/** 分區標題。 */
export function GuidedSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-semibold text-gray-700">{title}</legend>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{children}</div>
    </fieldset>
  );
}
