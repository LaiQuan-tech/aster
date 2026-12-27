"use client";

import { useEffect, useRef } from "react";
import { ErrorText } from "@/components/admin-ui";
import type { RuleSettings } from "./useRuleSettings";

/** 存檔結果、錯誤、需要重新載入、別人也改過的欄位。同一時間只畫在一個地方（視窗裡／剛改的那一列／頁面上方）。 */
export function RuleFeedback({ s }: { s: RuleSettings }) {
  const ref = useRef<HTMLDivElement>(null);
  const { error, message, needReload, conflicts } = s;
  useEffect(() => {
    if (error || message) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [error, message]);
  if (s.loadError) {
    return (
      <div className="space-y-2">
        <ErrorText>{`規則參數載入失敗：${s.loadError}`}</ErrorText>
        <button type="button" className="min-h-9 text-sm font-medium text-blue-700 underline" onClick={s.loadAll}>
          重新載入
        </button>
      </div>
    );
  }
  if (!error && !message && !needReload && conflicts.length === 0) return null;
  return (
    <div ref={ref} className="space-y-2">
      {message && <p role="status" className="rounded-md bg-green-50 px-3 py-2 text-sm leading-6 text-green-800">{message}</p>}
      {error && <ErrorText>{error}</ErrorText>}
      {needReload && !error && <p className="text-sm text-amber-800">規則剛才有變動，請先重新載入再修改。</p>}
      {needReload && (
        <button type="button" className="min-h-9 text-sm font-medium text-blue-700 underline" disabled={s.saving} onClick={() => void s.reloadKeepingEdits()}>
          重新載入（保留還沒儲存的修改）
        </button>
      )}
      {conflicts.length > 0 && (
        <div className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
          <p>這些欄位別人也改過，畫面保留你填的值，存檔後會以你的為準（倍率表、年資表、警示門檻、晚餐扣除方式不同時會擋下）：</p>
          <ul className="list-disc pl-5">
            {conflicts.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
