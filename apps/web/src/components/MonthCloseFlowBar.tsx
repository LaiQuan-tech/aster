"use client";

import Link from "next/link";
import { MONTH_CLOSE_STEPS, type MonthCloseStepKey } from "@/lib/month-close-flow";

/**
 * 月結一條龍進度條（出勤統計表頁＋月結發薪頁共用）：六步一眼看清走到哪，
 * 點任一步直達處理處，不用在兩頁之間來回找。counts＝各步的待處理數（0 不顯示）。
 */
export function MonthCloseFlowBar({
  period,
  current,
  counts = {},
}: {
  period: string;
  current: MonthCloseStepKey;
  counts?: Partial<Record<MonthCloseStepKey, number>>;
}) {
  const currentIdx = MONTH_CLOSE_STEPS.findIndex((s) => s.key === current);
  return (
    <nav aria-label="月結流程" className="flex flex-wrap items-center gap-1" data-testid="month-close-flow">
      {MONTH_CLOSE_STEPS.map((s, i) => {
        const n = counts[s.key] ?? 0;
        const state = i < currentIdx ? "done" : i === currentIdx ? "current" : "todo";
        return (
          <span key={s.key} className="flex items-center gap-1">
            {i > 0 && <span aria-hidden className="text-gray-300">→</span>}
            <Link
              href={s.href(period)}
              aria-current={state === "current" ? "step" : undefined}
              className={`rounded-full px-2.5 py-1 text-xs tabular-nums ${
                state === "current"
                  ? "font-semibold text-white"
                  : state === "done"
                    ? "bg-green-50 font-medium text-green-700 hover:bg-green-100"
                    : "bg-gray-50 text-gray-500 hover:bg-gray-100"
              }`}
              style={state === "current" ? { backgroundColor: "var(--brand)" } : undefined}
            >
              {i + 1}. {s.label}
              {n > 0 ? `（${n}）` : ""}
            </Link>
          </span>
        );
      })}
    </nav>
  );
}
