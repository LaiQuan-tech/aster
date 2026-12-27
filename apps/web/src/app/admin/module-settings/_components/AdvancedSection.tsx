"use client";

/**
 * 卡片內的「進階」區塊：平常不用改的設定預設收起，標題列直接寫目前的值。
 * 收起只是隱藏，裡面的內容照樣一起存；填錯時就算收著，錯誤也會顯示在外面。
 */
import { useId, useState, type ReactNode } from "react";
import { ErrorText } from "@/components/admin-ui";

export function AdvancedSection({ summary, error, children }: { summary: string; error?: string | null; children: ReactNode }) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-md border border-gray-200">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-gray-50"
      >
        <span className="min-w-0">
          <span className="font-medium text-gray-800">進階</span>
          <span className="ml-2 text-xs text-gray-500">{summary}</span>
        </span>
        <span aria-hidden="true" className="shrink-0 text-gray-500">{open ? "收起" : "展開"}</span>
      </button>
      {error && (
        <div className="px-3 pb-2">
          <ErrorText>{error}</ErrorText>
        </div>
      )}
      <div id={panelId} hidden={!open} className="space-y-6 border-t border-gray-100 p-3">
        {children}
      </div>
    </div>
  );
}
