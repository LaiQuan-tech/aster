"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Card } from "@/components/admin-ui";
import type { AttentionGroup, AttentionItem } from "@/lib/payroll-attention";

/** 每組預設只露前幾列，其餘收合——管理員先看計數，要處理才展開（兩步內到達）。 */
const SHOW_MAX = 5;

const GROUP_TONE: Record<AttentionGroup["key"], string> = {
  skipped: "bg-red-500",
  salary: "bg-red-500",
  rerun: "bg-amber-500",
  beyondCap: "bg-amber-500",
  unapproved: "bg-amber-500",
  uninsured: "bg-amber-500",
  review: "bg-sky-500",
};

function Rows({ items, nameOf, onPick }: { items: readonly AttentionItem[]; nameOf: (id: string) => string; onPick: (id: string) => void }) {
  const cls = "shrink-0 rounded-full border border-gray-200 px-2.5 py-1 text-xs font-medium hover:bg-gray-50";
  return (
    <ul className="divide-y divide-gray-100">
      {items.map((it, i) => {
        const id = it.employeeId;
        return (
          <li key={`${id ?? "all"}-${i}`} className="flex items-center justify-between gap-3 py-2 text-sm">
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

/**
 * 月結發薪頁「需要處理」：預設收合成一行（總項數＋各類計數），展開後點開分組才看誰、什麼事、去哪裡處理。
 * 說明文字收進分組內（hint），預設不佔版面。判斷都在 lib/payroll-attention.ts。
 */
export function PayrollAttentionCard({
  groups,
  notes,
  loading,
  errors,
  nameOf,
  onPick,
  openKey = 0,
}: {
  /** 變動（>0）＝從頁面頂列的數字點進來，把收合的明細打開。 */
  openKey?: number;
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
  const total = groups.reduce((sum, g) => sum + g.items.length, 0);
  const hasDetail = groups.length > 0 || notes.length > 0;
  // 2026-12-28 業主：「這下面好複雜，簡化他」——整張預設收合成一行（項數＋各類計數），要處理才展開。
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (openKey > 0) setOpen(true);
  }, [openKey]);
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold text-gray-900">需要處理</h2>
        {!loading && total > 0 && (
          <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold tabular-nums text-red-700">{total} 項</span>
        )}
        {loading && groups.length === 0 && <span className="text-xs text-gray-400">檢查中…</span>}
        {clear && <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-semibold text-green-700">✓ 沒有需要處理的項目</span>}
        {groups.length > 0 && (
          <span className="min-w-0 truncate text-xs text-gray-400">{groups.map((g) => `${g.title} ${g.items.length}`).join("・")}</span>
        )}
        {hasDetail && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="ml-auto shrink-0 rounded-md border border-gray-200 px-3 py-1 text-xs font-medium"
            data-testid="payroll-attention-toggle"
          >
            {open ? "收合" : "展開明細"}
          </button>
        )}
      </div>
      {errors.map((e) => (
        <p key={e} role="alert" className="mt-1 py-1 text-sm text-red-600">
          {e}
        </p>
      ))}
      {/* 收合時明細仍在畫面結構裡（hidden），展開不用重抓。 */}
      <div className={open ? "mt-2" : "hidden"} data-testid="payroll-attention">
        {groups.length > 0 && (
          <div className="divide-y divide-gray-100">
            {groups.map((g) => (
              <details key={g.key} data-testid={`attention-${g.key}`} className="group py-1">
                <summary className="flex cursor-pointer select-none items-center gap-2 py-1.5" title={g.hint}>
                  <span className={`h-2 w-2 shrink-0 rounded-full ${GROUP_TONE[g.key]}`} aria-hidden />
                  <span className="text-sm font-medium text-gray-900">
                    {g.title}（{g.items.length}）
                  </span>
                  <span className="ml-auto text-xs text-gray-400 group-open:hidden">展開</span>
                  <span className="ml-auto hidden text-xs text-gray-400 group-open:inline">收合</span>
                </summary>
                {g.hint && <p className="pb-1 pl-4 text-xs text-gray-400">{g.hint}</p>}
                <div className="pl-4">
                  <Rows items={g.items.slice(0, SHOW_MAX)} nameOf={nameOf} onPick={onPick} />
                  {g.items.length > SHOW_MAX && (
                    <details>
                      <summary className="cursor-pointer select-none py-1 text-xs text-gray-500">還有 {g.items.length - SHOW_MAX} 項</summary>
                      <Rows items={g.items.slice(SHOW_MAX)} nameOf={nameOf} onPick={onPick} />
                    </details>
                  )}
                </div>
              </details>
            ))}
          </div>
        )}
        {notes.length > 0 && (
          <details data-testid="attention-notes" className="pt-1">
            <summary className="cursor-pointer select-none text-sm text-gray-600">這次執行的其他提醒（{notes.length}）</summary>
            <Rows items={notes} nameOf={nameOf} onPick={onPick} />
          </details>
        )}
      </div>
    </Card>
  );
}
