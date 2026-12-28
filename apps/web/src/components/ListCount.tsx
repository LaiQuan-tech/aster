"use client";

/**
 * 長列表筆數列（業主 2026-12-27：不往下拉會沒發現還有資料）。
 *
 * 用法：列表/表格上方放 `<ListCount total={shown.length} />`，
 * 底部放 `<ListCountFooter total={shown.length} />`。
 * 分頁/載入更多時傳 shown（已顯示）與 total（全部，用 API 回傳的 total，
 * 不要只數當前頁）；關鍵狀態數用 extra 傳入（例：待處理 N 筆，alert 時紅字）。
 */
import type { ReactNode } from "react";

export type ListCountExtra = {
  label: string;
  value: number;
  /** 大於 0 時紅字提醒（待處理類）。 */
  alert?: boolean;
};

type Props = {
  /** 全部筆數（分頁時是 API total）。 */
  total: number;
  /** 已顯示筆數；未傳＝全部已顯示。 */
  shown?: number;
  /** 筆數單位，預設「筆」。 */
  unit?: string;
  /** 名詞，例「專案」→「共 N 個專案」；未傳用「目前檢視共 N 筆」。 */
  noun?: string;
  extra?: ListCountExtra[];
  className?: string;
  children?: ReactNode;
  /** 看其餘列的按鈕文字，跟頁面上的按鈕一致。 */
  moreLabel?: string;
};

export function ListCount({ total, shown, unit = "筆", noun, extra, className, children, moreLabel = "載入更多" }: Props) {
  const shownCount = shown ?? total;
  const partial = shownCount < total;
  return (
    <p
      role="status"
      className={`mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-600 ${className ?? ""}`}
    >
      <span>
        {noun ? (
          <>
            共 <strong className="text-gray-900">{total}</strong> {unit}
            {noun}
          </>
        ) : (
          <>
            目前檢視共 <strong className="text-gray-900">{total}</strong> {unit}
          </>
        )}
      </span>
      {extra?.map((e) => (
        <span key={e.label}>
          {e.label}{" "}
          <strong className={e.alert && e.value > 0 ? "text-red-600" : "text-gray-900"}>{e.value}</strong> {unit}
        </span>
      ))}
      {partial ? (
        <span className="text-gray-400">
          已顯示 {shownCount} {unit}，往下捲或按「{moreLabel}」看其餘 {total - shownCount} {unit}
        </span>
      ) : (
        total > 0 && <span className="text-gray-400">往下捲可看全部 {total} {unit}</span>
      )}
      {children}
    </p>
  );
}

/** 列表底部：捲到底的人確認「真的看完了」；分頁未載完時講還剩多少。 */
export function ListCountFooter({ total, shown, unit = "筆" }: Pick<Props, "total" | "shown" | "unit">) {
  if (total === 0) return null;
  const shownCount = shown ?? total;
  return (
    <p className="mt-3 text-center text-xs text-gray-400">
      {shownCount < total
        ? `— 已顯示 ${shownCount} / 共 ${total} ${unit}，還有 ${total - shownCount} ${unit}未載入 —`
        : `— 共 ${total} ${unit}，已全部顯示 —`}
    </p>
  );
}
