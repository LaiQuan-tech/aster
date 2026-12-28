"use client";
import { useLoadSeq } from "@/lib/use-load-seq";
import { apiErrorMessage } from "@/lib/api-client";
import { SearchableSelect } from "@/components/SearchableSelect";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Card, Empty, ErrorText, Pill, inputCls } from "@/components/admin-ui";
import { listClients, deleteClient, updateClient, PAYMENT_METHOD_LABELS, type Client, type ClientCategory } from "@/lib/projects-ext-api";
import { ManageOptionsButton } from "@/components/ManageOptions";
import { OPTION_INACTIVE_MARK, optionLabel, useOptionList } from "@/lib/option-lists-api";
import { useRosterRoles } from "@/components/roster-detail";
import { CLIENT_EXCEL_COLUMNS, clientCellText, sortClientsByRegion } from "@/lib/roster-columns";
import { columnHasData } from "@/lib/visible-columns";
import { NEW_ROSTER_ID, rosterDetailHref } from "@/lib/roster-forms";
import { buttonClass } from "@/components/ess-ui";
import {
  ROSTER_BODY_ROW, ROSTER_HEAD_ROW, ROSTER_TABLE, ROSTER_TABLE_WRAP, ROSTER_TD_ACTIONS, ROSTER_TD_FROZEN, ROSTER_TD_HOVER, ROSTER_TH, ROSTER_TH_FROZEN,
} from "@/lib/roster-table";

/** 區域欄固定 5rem（含左內距）；簡稱欄黏在它右邊（left-20＝5rem）。 */
const REGION_COL = "left-0 w-20 min-w-20 max-w-20 pl-2";
const SHORT_COL = "left-20 whitespace-nowrap border-r border-r-gray-200";
/** 凍結兩欄之後的第一欄（目前是「編號」）。 */
/** 一定顯示的欄：凍結兩欄＋公司名稱；其餘選填欄整批都沒填就隱藏（畫面用，Excel 匯出欄位不變）。 */
const ALWAYS_SHOWN_CLIENT_KEYS = new Set<string>(["region", "shortName", "name"]);

/**
 * 客戶名冊（模組五）。建案表單的客戶下拉、專案申請單列印都吃這裡的資料。
 * 統編非必填（自然人業主或尚未取得統編的案子可以先建檔），比照廠商名冊
 * 的軟刪除慣例——刪除只是從列表收起來，往來紀錄不會消失。
 *
 * 關係企業（2026-10-11）：表單可勾「關係企業（集團內姊妹公司）」，列表名稱旁顯示徽章。集團總覽的集團合計
 * 會剔除這類客戶的專案收入（各公司自己的數字照常包含）。這個標記會改變老闆看的集團數字，所以只有
 * HR／平台管理員能設定（API 對會計回 403 affiliate_hr_only）；會計看得到但勾選框是停用的，
 * 存檔時也只在旗標有變動才送出，免得會計改別的欄位被擋。
 *
 * 分類（2026-10-10）：選項不再寫死，吃選項清單「客戶分類」、旁邊的「管理分類」就地維護（`useOptionList("client_category")`），
 * 管理員可自行新增。篩選下拉列出全部項目（含已停用的——舊客戶可能還用著）；表單下拉只列啟用的項目，
 * 外加這位客戶目前已選的停用項（標「（已停用）」，開舊客戶編輯時下拉不會悄悄換成「未分類」）。
 *
 * 欄位對齊 Excel（2026-10-27）：列表欄位與順序＝業主「客供商基本資料／客戶資料」（lib/roster-columns.ts），
 * 可橫向捲動、第一欄（簡稱）凍結。Excel 沒有的欄位（分類、發票聯式、結帳日、付款日、關係企業）只在編輯表單的「其他」區；
 * 分類仍可在上方篩選。刪除限 HR（API requireHrAdmin），會計看不到刪除鈕。
 *
 * 內頁編輯（2026-10-27 業主）：「編輯」、簡稱、公司名稱都連到客戶內頁 /admin/clients/[id]，「新增客戶」連到
 * /admin/clients/new（app/admin/clients/[id]/page.tsx，表單欄位與權限都在那裡）；列表本身不再有表單。
 * 表頭列往下捲時釘在上方，左側區域＋簡稱兩欄凍結（lib/roster-table.ts）。
 */
export default function ClientsPage() {
  const categories = useOptionList("client_category");
  /** 分類 code → 名稱；清單載入中先顯示「…」，免得閃過原始代碼。 */
  const categoryText = (code: string) => (categories.loading ? "…" : optionLabel(categories.items, code));
  const [clients, setClients] = useState<Client[]>([]);
  const [q, setQ] = useState("");
  const [pickedCategory, setCategoryFilter] = useState<ClientCategory | "">("");
  // 正在篩的分類被移除了 → 當作沒篩，不然下拉寫「全部分類」、列表卻是空的。
  const categoryFilter = !categories.loading && !categories.error && !categories.items.some((i) => i.code === pickedCategory) ? "" : pickedCategory;
  const [error, setError] = useState<string | null>(null);
  // 刪除只限 HR／平台管理員（API requireHrAdmin）；取不到角色就當不能。
  const { isHr: canDelete } = useRosterRoles();

  const [loadFailed, setLoadFailed] = useState(false);
  const beginLoad = useLoadSeq(q);
  const load = useCallback(async () => {
    const isLatest = beginLoad();
    if (!isLatest()) return;
    try {
      const r = await listClients(q.trim() || undefined);
      if (!isLatest()) return;
      setLoadFailed(false);
      setClients(r.clients);
    } catch (err) {
      if (!isLatest()) return;
      setLoadFailed(true);
      setClients([]);
      setError(apiErrorMessage(err, "載入失敗"));
    }
  }, [q, beginLoad]);
  useEffect(() => {
    const t = setTimeout(() => void load(), 200);
    return () => clearTimeout(t);
  }, [load]);

  const [regionSort, setRegionSort] = useState<"asc" | "desc" | null>(null);
  const filtered = categoryFilter ? clients.filter((c) => c.category === categoryFilter) : clients;
  const shown = regionSort ? sortClientsByRegion(filtered, regionSort) : filtered;
  /** 有資料才顯示（2026-12 業主）：TEL／FAX／窗口／e-mail／統編／備註…這批客戶都沒填 → 整欄隱藏。 */
  const columns = CLIENT_EXCEL_COLUMNS.filter(
    (col) => ALWAYS_SHOWN_CLIENT_KEYS.has(col.key) || columnHasData(shown, (c) => clientCellText(c, col.key, PAYMENT_METHOD_LABELS)),
  );
  const firstScrollKey = columns.find((c) => c.key !== "region" && c.key !== "shortName")?.key;

  async function toggleActive(c: Client) {
    const next = c.isActive === false;
    if (!confirm(next ? `重新啟用客戶「${c.name}」？` : `停用客戶「${c.name}」？停用後新建專案的客戶下拉不會列出，往來紀錄保留。`)) return;
    try {
      await updateClient(c.id, { name: c.name, isActive: next });
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "停用失敗（要確認資料庫更新 0211 是否已套用）"));
    }
  }

  async function remove(c: Client) {
    if (!confirm(`刪除客戶「${c.name}」？有往來紀錄（專案／合約／請款）的客戶不能刪除，系統會擋下並提示改停用。`)) return;
    try {
      await deleteClient(c.id);
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "刪除失敗"));
    }
  }

  /**
   * 左側凍結兩欄：區域（固定 5rem，過長以…截斷，不會溢到簡稱欄）＋簡稱（接在區域右邊，右緣加分隔線）。
   * 沒填簡稱時以灰字帶出公司名稱，捲到右邊仍認得是哪一家。
   */
  const headClass = (key: string) =>
    key === "region" ? `${ROSTER_TH_FROZEN} left-0 ${REGION_COL}` : key === "shortName" ? `${ROSTER_TH_FROZEN} ${SHORT_COL}` : `${ROSTER_TH} ${afterFrozen(key)}`;
  /** 凍結欄右邊第一欄多一點左內距，不要貼著分隔線。 */
  const afterFrozen = (key: string) => (key === firstScrollKey ? "pl-3" : "");

  return (
    <>
      {error && <div className="mb-3"><ErrorText>{error}</ErrorText></div>}

      <Card>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <input className={`${inputCls} max-w-xs`} value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜尋名稱 / 簡稱 / 統編 / 承辦 / 電話" />
          <div className="w-48">
            <SearchableSelect
              options={categories.items.map((item) => ({ id: item.code, label: `${item.label}${item.isActive ? "" : OPTION_INACTIVE_MARK}`, searchText: item.label }))}
              value={categoryFilter}
              onChange={(id) => setCategoryFilter(id as ClientCategory | "")}
              placeholder="輸入分類搜尋"
              emptyLabel="全部分類"
              ariaLabel="客戶分類篩選"
              inputClassName="rounded-lg border border-gray-200 px-2 py-1.5 text-sm"
            />
          </div>
          <ManageOptionsButton listKey="client_category" label="管理分類" />
          {categories.error && (
            <button type="button" onClick={categories.reload} className="text-xs text-red-600 underline">分類載入失敗，點此重試</button>
          )}
          <Link href={rosterDetailHref("clients", NEW_ROSTER_ID)} className={`${buttonClass("primary")} md:min-h-10`} style={{ backgroundColor: "var(--brand)" }}>新增客戶</Link>
          <span className="text-sm text-gray-500">{shown.length} 家{categoryFilter ? `（共 ${clients.length} 家）` : ""}</span>
        </div>
        {shown.length === 0 ? (
          <Empty>{loadFailed ? "讀不到資料，請重試" : q || categoryFilter ? "沒有符合的客戶" : "尚無客戶，請先新增。"}</Empty>
        ) : (
          <div className={ROSTER_TABLE_WRAP}>
            <table className={ROSTER_TABLE}>
              <thead>
                <tr className={ROSTER_HEAD_ROW}>
                  {columns.map((col) => (
                    <th
                      key={col.key}
                      scope="col"
                      className={headClass(col.key)}
                      aria-sort={col.key === "region" && regionSort ? (regionSort === "asc" ? "ascending" : "descending") : undefined}
                    >
                      {col.key === "region" ? (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 hover:text-gray-900"
                          onClick={() => setRegionSort((s) => (s === null ? "asc" : s === "asc" ? "desc" : null))}
                          title="依區域排序（再按一次反向，第三次取消）"
                        >
                          {col.header}
                          <span aria-hidden className={regionSort ? "text-[var(--brand)]" : "text-gray-400"}>{regionSort === "asc" ? "▲" : regionSort === "desc" ? "▼" : "↕"}</span>
                        </button>
                      ) : (
                        col.header
                      )}
                    </th>
                  ))}
                  <th scope="col" className={`${ROSTER_TH_FROZEN} right-0 border-l border-l-gray-200 pl-3 pr-2`}><span className="sr-only">操作</span></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => {
                  const href = rosterDetailHref("clients", c.id);
                  return (
                    <tr key={c.id} className={ROSTER_BODY_ROW}>
                      {columns.map((col) => {
                        const value = clientCellText(c, col.key, PAYMENT_METHOD_LABELS);
                        if (col.key === "region") {
                          return (
                            <td key={col.key} className={`${ROSTER_TD_FROZEN} ${REGION_COL} py-2 pr-3 text-gray-600`} title={value || undefined}>
                              <div className="w-[3.75rem] truncate">{value}</div>
                            </td>
                          );
                        }
                        if (col.key === "shortName") {
                          return (
                            <th key={col.key} scope="row" className={`${ROSTER_TD_FROZEN} ${SHORT_COL} py-2 pr-3 text-left font-medium text-gray-900`}>
                              <Link href={href} className="hover:text-[var(--brand)] hover:underline">
                                {value || <span className="font-normal text-gray-400" title="未填簡稱，顯示公司名稱">{c.name}</span>}
                              </Link>
                            </th>
                          );
                        }
                        if (col.key === "name") {
                          return (
                            <td key={col.key} className={`${ROSTER_TD_HOVER} min-w-[10rem] py-2 pr-3 text-gray-900`}>
                              <Link href={href} className="hover:text-[var(--brand)] hover:underline">{value}</Link>
                              {c.isAffiliate === true && <Pill tone="blue" className="ml-1.5 align-middle">關係企業</Pill>}
                              {c.isActive === false && <Pill tone="gray" className="ml-1.5 align-middle">已停用</Pill>}
                              {c.category && (
                                <span className="ml-1.5 rounded-full bg-gray-100 px-2 py-0.5 align-middle text-xs text-gray-600">{categoryText(c.category)}</span>
                              )}
                            </td>
                          );
                        }
                        return (
                          <td
                            key={col.key}
                            className={`${ROSTER_TD_HOVER} ${afterFrozen(col.key)} py-2 pr-3 text-gray-600 ${col.multiline ? "min-w-[9rem] max-w-[18rem] whitespace-pre-line break-words" : "whitespace-nowrap"}`}
                          >
                            {value}
                          </td>
                        );
                      })}
                      <td className={ROSTER_TD_ACTIONS}>
                        <Link href={href} className="mr-3 text-xs text-gray-600 hover:underline">編輯</Link>
                        {canDelete && (
                          <>
                            <button type="button" onClick={() => void toggleActive(c)} className="mr-3 text-xs text-gray-600 hover:underline">{c.isActive === false ? "啟用" : "停用"}</button>
                            <button type="button" onClick={() => void remove(c)} className="text-xs text-gray-400 hover:text-red-600">刪除</button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

    </>
  );
}
