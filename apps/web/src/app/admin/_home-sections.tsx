"use client";

import { useState } from "react";
import Link from "next/link";
import { Card } from "@/components/admin-ui";
import { TODO_LIMIT, type HeadlineTile, type Load, type TodoItem, type Tone } from "@/lib/boss-dashboard";

/* 後台首頁共用的兩塊（頂部大數字／需要你處理）。資料由 page.tsx 讀好、lib/boss-dashboard.ts 算好傳進來，這裡只負責畫。 */

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden className={["block animate-pulse rounded bg-slate-200/80", className].filter(Boolean).join(" ")} />;
}

const VALUE_TONE: Record<Tone, string> = {
  normal: "text-gray-900",
  attention: "text-amber-600",
  danger: "text-red-600",
};

const TILE_CLS = "ios-card block min-w-0 rounded-2xl bg-white p-4 md:p-5";

/* ------------------------------------------------------- 頂部大數字 --- */

function Tile({ tile }: { tile: HeadlineTile }) {
  const body = (
    <>
      <p className="text-sm text-gray-500">{tile.label}</p>
      {tile.loading ? (
        <>
          <Skeleton className="mt-2 h-8 w-20" />
          <Skeleton className="mt-2 h-3 w-24" />
        </>
      ) : (
        <div className={tile.stale ? "opacity-40 transition-opacity" : undefined} aria-busy={tile.stale || undefined}>
          <p className={`mt-1 truncate text-2xl font-semibold tabular-nums sm:text-3xl ${VALUE_TONE[tile.tone]}`}>{tile.value}</p>
          {/* 沒有小字也佔一行，載入前後不跳版；手機放不下就換行，不截斷口徑。 */}
          <p className={`mt-1 min-h-4 text-xs leading-4 ${tile.subTone === "danger" ? "text-red-600" : "text-gray-500"}`}>
            {tile.value === "—" ? "暫時讀不到" : tile.sub}
          </p>
        </div>
      )}
    </>
  );
  return tile.href && !tile.loading ? (
    <Link href={tile.href} title={tile.title} className={`${TILE_CLS} transition hover:bg-gray-50`}>
      {body}
    </Link>
  ) : (
    <div className={TILE_CLS} title={tile.title}>
      {body}
    </div>
  );
}

const GRID_CLS = "grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4";

/** 4 格（手機 2×2）；角色／scope 沒有的格子 lib 已經拿掉。 */
export function HeadlineGrid({ tiles }: { tiles: HeadlineTile[] }) {
  if (tiles.length === 0) return null;
  return (
    <div className={GRID_CLS}>
      {tiles.map((t) => (
        <Tile key={t.key} tile={t} />
      ))}
    </div>
  );
}

/** 角色（/me）還不知道時的骨架：先佔 4 格，不閃版。 */
export function HeadlineSkeleton() {
  return (
    <div className={GRID_CLS}>
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className={TILE_CLS}>
          <Skeleton className="h-5 w-16" />
          <Skeleton className="mt-2 h-8 w-20" />
          <Skeleton className="mt-2 h-3 w-24" />
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------ 需要你處理 --- */

const COUNT_TONE: Record<TodoItem["tone"], string> = {
  danger: "text-red-600",
  attention: "text-gray-900",
  quiet: "text-gray-500",
};

function TodoRow({ item }: { item: TodoItem }) {
  return (
    <li>
      <Link href={item.href} title={item.title} className="-mx-2 flex min-h-11 items-center gap-3 rounded-lg px-2 py-2 transition hover:bg-gray-50">
        <span className={`min-w-0 flex-1 text-sm ${item.tone === "quiet" ? "text-gray-500" : "text-gray-800"}`}>
          {item.text}
          {item.detail ? <span className="ml-2 whitespace-nowrap text-xs text-gray-500">{item.detail}</span> : null}
        </span>
        {item.count ? <span className={`shrink-0 text-sm font-semibold tabular-nums ${COUNT_TONE[item.tone]}`}>{item.count}</span> : null}
        <span aria-hidden className="shrink-0 text-gray-300">
          ›
        </span>
      </Link>
    </li>
  );
}

export function TodoList({
  items,
  state,
  incomplete,
  className,
}: {
  items: TodoItem[];
  state: Pick<Load<unknown>, "loading" | "error">;
  /** 有權限的欄位讀不到（lib todoDataIncomplete）：清單空時不能說「沒有待處理」。 */
  incomplete: boolean;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  // 低調提醒（法規檢查）排在最後，但不能因此被收起來看不到。
  const quiet = items.filter((i) => i.tone === "quiet");
  const main = items.filter((i) => i.tone !== "quiet");
  const shown = expanded ? main : main.slice(0, TODO_LIMIT);
  const hidden = main.length - shown.length;
  return (
    <Card className={className}>
      <h2 className="text-base font-semibold text-gray-900">需要你處理</h2>
      {state.loading ? (
        <div className="mt-3 space-y-3">
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-2/3" />
        </div>
      ) : items.length === 0 ? (
        state.error ? (
          <p className="mt-3 text-sm text-gray-500" title={state.error}>
            待處理事項暫時讀不到
          </p>
        ) : incomplete ? (
          <p className="mt-3 text-sm text-amber-700">部分資料讀不到，請稍後重新整理</p>
        ) : (
          <p className="mt-3 text-sm text-gray-500">目前沒有待處理事項</p>
        )
      ) : (
        <>
          <ul className="mt-2">
            {[...shown, ...quiet].map((item) => (
              <TodoRow key={item.key} item={item} />
            ))}
          </ul>
          {hidden > 0 || expanded ? (
            <button type="button" onClick={() => setExpanded((v) => !v)} className="mt-2 min-h-11 text-sm font-medium hover:underline md:min-h-0" style={{ color: "var(--brand)" }}>
              {expanded ? "收合" : `查看全部（還有 ${hidden} 項）`}
            </button>
          ) : null}
          {incomplete ? <p className="mt-2 text-xs text-amber-700">部分資料讀不到，清單可能不完整</p> : null}
        </>
      )}
    </Card>
  );
}
