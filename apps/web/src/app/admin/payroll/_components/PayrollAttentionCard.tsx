"use client";

import Link from "next/link";
import { Card } from "@/components/admin-ui";
import type { AttentionGroup, AttentionItem } from "@/lib/payroll-attention";

const SHOW_MAX = 8;

function Rows({ items, nameOf, onPick }: { items: readonly AttentionItem[]; nameOf: (id: string) => string; onPick: (id: string) => void }) {
  const cls = "shrink-0 text-xs font-medium hover:underline";
  return (
    <ul className="divide-y divide-gray-100">
      {items.map((it, i) => {
        const id = it.employeeId;
        return (
          <li key={`${id ?? "all"}-${i}`} className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
            <span className="min-w-0 break-words text-gray-600">
              {id && <span className="mr-2 font-medium text-gray-900">{nameOf(id)}</span>}
              {it.text}
            </span>
            {it.href ? (
              <Link href={it.href} className={cls} style={{ color: "var(--brand)" }} aria-label={`${id ? nameOf(id) : ""} ${it.action}`}>
                {it.action} →
              </Link>
            ) : id ? (
              <button type="button" onClick={() => onPick(id)} className={cls} style={{ color: "var(--brand)" }} aria-label={`${nameOf(id)} ${it.action}`}>
                {it.action} →
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** 月結發薪頁「需要處理」：每一列＝誰、什麼事、去哪裡處理。沒有項目只寫一句話。判斷都在 lib/payroll-attention.ts。 */
export function PayrollAttentionCard({
  groups,
  notes,
  loading,
  errors,
  nameOf,
  onPick,
}: {
  groups: readonly AttentionGroup[];
  /** 剛執行薪資那一次的其他提醒（收合）。 */
  notes: readonly AttentionItem[];
  loading: boolean;
  /** 沒讀到的部分；有錯就不能說「沒有需要處理的項目」。 */
  errors: readonly string[];
  nameOf: (employeeId: string) => string;
  /** 在本頁打開這位員工的明細。 */
  onPick: (employeeId: string) => void;
}) {
  const clear = !loading && groups.length === 0 && errors.length === 0;
  return (
    <Card>
      <h2 className="text-sm font-medium text-gray-500">需要處理</h2>
      <div className="mt-2 space-y-4" data-testid="payroll-attention">
        {errors.map((e) => (
          <p key={e} role="alert" className="text-sm text-red-600">
            {e}
          </p>
        ))}
        {loading && groups.length === 0 && <p className="text-sm text-gray-400">檢查中…</p>}
        {clear && <p className="text-sm text-gray-500">沒有需要處理的項目</p>}
        {groups.map((g) => (
          <section key={g.key} data-testid={`attention-${g.key}`}>
            <h3 className="text-sm font-semibold text-gray-900">
              {g.title}（{g.items.length}）
            </h3>
            <p className="text-xs text-gray-500">{g.hint}</p>
            <Rows items={g.items.slice(0, SHOW_MAX)} nameOf={nameOf} onPick={onPick} />
            {g.items.length > SHOW_MAX && (
              <details>
                <summary className="cursor-pointer select-none text-xs text-gray-500">還有 {g.items.length - SHOW_MAX} 項</summary>
                <Rows items={g.items.slice(SHOW_MAX)} nameOf={nameOf} onPick={onPick} />
              </details>
            )}
          </section>
        ))}
        {notes.length > 0 && (
          <details data-testid="attention-notes">
            <summary className="cursor-pointer select-none text-sm text-gray-600">這次執行的其他提醒（{notes.length}）</summary>
            <Rows items={notes} nameOf={nameOf} onPick={onPick} />
          </details>
        )}
      </div>
    </Card>
  );
}
