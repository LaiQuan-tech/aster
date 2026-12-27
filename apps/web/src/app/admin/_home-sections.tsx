"use client";

import Link from "next/link";
import { Card } from "@/components/admin-ui";
import type { HeadlineTile, TodoItem, Tone } from "@/lib/boss-dashboard";

/* 後台首頁共用的兩塊（款項大數字／待處理事項）。資料由 _home-data.ts 讀好、lib/boss-dashboard.ts 算好傳進來，這裡只負責畫。 */

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden className={["block animate-pulse rounded bg-slate-200/80", className].filter(Boolean).join(" ")} />;
}

const VALUE_TONE: Record<Tone, string> = {
  normal: "text-gray-900",
  attention: "text-amber-600",
  danger: "text-red-600",
};

const TILE_CLS = "ios-card block min-w-0 rounded-2xl bg-white p-4 md:p-5";

/* ------------------------------------------------------- 款項大數字 --- */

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
          <p className={`mt-1 truncate text-2xl font-semibold tabular-nums xl:text-3xl ${VALUE_TONE[tile.tone]}`}>{tile.value}</p>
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

const GRID_COLS = ["grid-cols-1", "grid-cols-2", "grid-cols-2 md:grid-cols-3", "grid-cols-2 md:grid-cols-4"] as const;

/** 最多 4 格（手機 2×2），格數少就平分；角色／scope 沒有的格子 lib 已經拿掉。 */
export function HeadlineGrid({ tiles }: { tiles: HeadlineTile[] }) {
  if (tiles.length === 0) return null;
  return (
    <div className={`grid gap-3 md:gap-4 ${GRID_COLS[Math.min(tiles.length, 4) - 1]}`}>
      {tiles.map((t) => (
        <Tile key={t.key} tile={t} />
      ))}
    </div>
  );
}

/* ------------------------------------------------------ 待處理事項 --- */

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
  loading,
  incomplete,
}: {
  items: TodoItem[];
  loading: boolean;
  /** 有讀不到的部分（lib todoDataIncomplete）：清單空時不能說沒有。 */
  incomplete: boolean;
}) {
  return (
    <Card>
      <h2 className="text-base font-semibold text-gray-900">
        待處理事項
        {!loading && items.length > 0 ? <span className="ml-2 text-sm font-normal text-gray-500">{items.length} 項</span> : null}
      </h2>
      {loading ? (
        <div className="mt-3 space-y-3">
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-2/3" />
        </div>
      ) : items.length === 0 ? (
        incomplete ? (
          <p role="alert" className="mt-3 text-sm text-amber-700">
            待處理事項讀取失敗，請重新整理
          </p>
        ) : (
          <p className="mt-3 text-sm text-gray-500">目前沒有要處理的事</p>
        )
      ) : (
        <>
          <ul className="mt-2 md:grid md:grid-cols-2 md:gap-x-10">
            {items.map((item) => (
              <TodoRow key={item.key} item={item} />
            ))}
          </ul>
          {incomplete ? <p className="mt-2 text-xs text-amber-700">部分資料讀不到，可能還有其他要處理的事，請重新整理</p> : null}
        </>
      )}
    </Card>
  );
}
