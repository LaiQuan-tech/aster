"use client";

import { PAY_STATUS_INFO, PAY_STATUS_ORDER, payStatusTitle, type PayStatusInfo, type PayStatusKey } from "@/lib/payroll-month-api";

/**
 * 薪資狀態標籤與人數統計（2026-12-28 業主：「怎麼知道誰的薪資資料表已鎖定？或是在哪狀態」
 * 「各狀態的說明要寫上去，滑鼠移過去要顯示」）。狀態判斷與說明文字在 lib/payroll-month-api.ts。
 * 滑鼠移到標籤上（title）顯示該狀態的意思與下一步；觸控裝置看「狀態說明」展開的對照表。
 */

const TONE_CLASS: Record<PayStatusInfo["tone"], string> = {
  bad: "bg-red-50 text-red-700 ring-red-200",
  warn: "bg-amber-50 text-amber-800 ring-amber-200",
  info: "bg-sky-50 text-sky-700 ring-sky-200",
  ok: "bg-green-50 text-green-700 ring-green-200",
  none: "bg-gray-50 text-gray-500 ring-gray-200",
};

export function PayStatusTag({ status, size = "md" }: { status: PayStatusKey; size?: "sm" | "md" }) {
  const info = PAY_STATUS_INFO[status];
  return (
    <span
      title={payStatusTitle(status)}
      aria-label={`薪資狀態：${payStatusTitle(status)}`}
      data-pay-status={status}
      className={`inline-flex cursor-help items-center whitespace-nowrap rounded-full font-medium ring-1 ring-inset ${TONE_CLASS[info.tone]} ${size === "sm" ? "px-1.5 py-0.5 text-[11px]" : "px-2 py-0.5 text-xs"}`}
    >
      {status === "locked" ? "🔒 " : ""}
      {info.label}
    </span>
  );
}

/**
 * 各狀態人數：只列有人的狀態。給了 onSelect 就是可點的篩選（再點一次取消）。
 * legend＝附「狀態說明」對照表（收合）。
 */
export function PayStatusStats({
  counts,
  selected = null,
  onSelect,
  size = "md",
  legend = false,
}: {
  counts: Record<PayStatusKey, number>;
  selected?: PayStatusKey | null;
  onSelect?: (key: PayStatusKey | null) => void;
  size?: "sm" | "md";
  legend?: boolean;
}) {
  const shown = PAY_STATUS_ORDER.filter((k) => counts[k] > 0);
  if (shown.length === 0) return null;
  const chip = size === "sm" ? "px-1.5 py-0.5 text-[11px]" : "px-2 py-0.5 text-xs";
  return (
    <div data-testid="pay-status-stats">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="各薪資狀態人數">
        {shown.map((k) => {
          const info = PAY_STATUS_INFO[k];
          const cls = `inline-flex items-center gap-1 whitespace-nowrap rounded-full font-medium tabular-nums ring-1 ring-inset ${TONE_CLASS[info.tone]} ${chip}`;
          const body = (
            <>
              {k === "locked" ? "🔒 " : ""}
              {info.label} <span className="font-bold">{counts[k]}</span>
            </>
          );
          return onSelect ? (
            <button
              key={k}
              type="button"
              title={`${payStatusTitle(k)}\n（點一下只看這個狀態的人）`}
              aria-pressed={selected === k}
              onClick={() => onSelect(selected === k ? null : k)}
              className={`${cls} ${selected === k ? "ring-2 ring-gray-900" : "hover:brightness-95"}`}
            >
              {body}
            </button>
          ) : (
            <span key={k} title={payStatusTitle(k)} className={`${cls} cursor-help`}>
              {body}
            </span>
          );
        })}
        {onSelect && selected && (
          <button type="button" onClick={() => onSelect(null)} className="text-xs text-gray-500 underline hover:text-gray-800">
            看全部
          </button>
        )}
      </div>
      {legend && (
        <details className="mt-1.5">
          <summary className="cursor-pointer select-none text-xs text-gray-400 hover:text-gray-600">狀態說明</summary>
          <dl className="mt-1.5 space-y-1.5 text-xs text-gray-600">
            {PAY_STATUS_ORDER.map((k) => (
              <div key={k} className="flex flex-wrap items-baseline gap-x-2">
                <dt className="shrink-0">
                  <PayStatusTag status={k} size="sm" />
                </dt>
                <dd className="min-w-0">
                  {PAY_STATUS_INFO[k].meaning}
                  <span className="text-gray-400">下一步：{PAY_STATUS_INFO[k].next}</span>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </div>
  );
}
