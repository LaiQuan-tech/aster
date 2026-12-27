"use client";

import { useRef } from "react";
import { SearchableSelect } from "@/components/SearchableSelect";
import { clientOptionsOf } from "@/lib/entity-options";
import { optionLabel, useOptionList } from "@/lib/option-lists-api";
import type { Client } from "@/lib/projects-ext-api";

/** 比對用的名稱：去頭尾空白、全形半形統一（NFKC）、英文不分大小寫、連續空白縮成一個。 */
export function clientNameKey(name: string | null | undefined): string {
  return (name ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * 打的字對回名冊哪一筆客戶：先比全名，對不到再比簡稱（簡稱只在唯一時才算）。
 * 對不到回 null。
 */
export function matchClientByText(clients: readonly Client[], text: string): Client | null {
  const key = clientNameKey(text);
  if (!key) return null;
  const byName = clients.find((c) => clientNameKey(c.name) === key);
  if (byName) return byName;
  const byShort = clients.filter((c) => c.shortName && clientNameKey(c.shortName) === key);
  return byShort.length === 1 ? byShort[0] : null;
}

/**
 * 輸入框每次變動要怎麼回報給呼叫端：
 *   • 清空 → 選「無客戶」（null）
 *   • 對到名冊某一筆 → 選它
 *   • 對不到（打到一半、或名冊裡還沒有這個名字）→ **不動**呼叫端目前的值（undefined），
 *     免得打一個字就把專案原本的客戶清掉，也不會讓「看起來選到了、其實沒有」的狀態被存出去。
 */
export function clientComboChange(clients: readonly Client[], text: string): string | null | undefined {
  if (!clientNameKey(text)) return null;
  const match = matchClientByText(clients, text);
  return match ? match.id : undefined;
}

/** 名冊重新整理的節流間隔：聚焦就重抓，但連續點來點去不要一直打 API。 */
const REFRESH_INTERVAL_MS = 10_000;

/**
 * 客戶挑選：共用可搜尋下拉（SearchableSelect）——打字即篩選（簡稱／全名／編號／統編）、
 * 鍵盤 ↑↓＋Enter、Esc 關閉。客戶一定要對回名冊既有的 id，不會憑空生出不存在的客戶。
 *
 * 找不到方便新增：給了 `onCreateNew` 時，下拉底部出現「＋ 新增客戶『xxx』」，
 * 點下去呼叫端開啟引導式新增表單（QuickNewClientForm）並預填名稱，建好自動選中、不離開表單。
 *
 * 名冊是頁面載入時抓的一份：給了 `onRefresh` 就在聚焦時重抓（別的分頁剛新增的客戶也選得到），
 * 10 秒內不重複。分類標籤顯示在輸入框旁（選項清單「客戶分類」）。
 */
export function ClientCombo({
  clients,
  clientId,
  onChange,
  onRefresh,
  onCreateNew,
  placeholder = "輸入客戶名稱搜尋",
}: {
  clients: Client[];
  clientId: string | null | undefined;
  onChange: (clientId: string | null) => void;
  /** 重新抓客戶名冊（例如別的分頁剛新增了客戶）。聚焦時呼叫，10 秒內不重複。 */
  onRefresh?: () => void | Promise<void>;
  /**
   * 打了名冊沒有的名字時，下拉底部「＋ 新增客戶『X』」把打的名字交給呼叫端開引導式新增表單。
   * 省略＝不顯示新增列。
   */
  onCreateNew?: (typedName: string) => void;
  placeholder?: string;
}) {
  const categories = useOptionList("client_category");
  /** 分類名稱；清單還沒載入完回 undefined（不顯示）。 */
  const categoryName = (code: string | null | undefined) =>
    code && !categories.loading ? optionLabel(categories.items, code) : undefined;
  const selected = clients.find((c) => c.id === clientId) ?? null;
  const lastRefreshRef = useRef(0);

  function refresh() {
    if (!onRefresh) return;
    const now = Date.now();
    if (now - lastRefreshRef.current < REFRESH_INTERVAL_MS) return;
    lastRefreshRef.current = now;
    void Promise.resolve(onRefresh()).catch(() => {});
  }

  return (
    <div className="flex flex-col gap-1" onFocus={refresh}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <SearchableSelect
            options={clientOptionsOf(clients)}
            value={clientId ?? ""}
            onChange={(id) => onChange(id || null)}
            placeholder={placeholder}
            emptyLabel="不指定客戶"
            notFoundText="名冊裡找不到這個客戶"
            ariaLabel="客戶"
            onQuickCreate={onCreateNew ? (name) => onCreateNew(name) : undefined}
            quickCreateLabel={(name) => `＋ 新增客戶「${name}」`}
          />
        </div>
        {categoryName(selected?.category) && (
          <span className="shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600">
            {categoryName(selected?.category)}
          </span>
        )}
      </div>
    </div>
  );
}
