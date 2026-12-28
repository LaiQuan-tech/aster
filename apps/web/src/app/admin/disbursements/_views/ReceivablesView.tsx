"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { formatMoney3 as fmtMoney } from "@/lib/money";
import Link from "next/link";
import { Card, Empty, ErrorText } from "@/components/admin-ui";
import {
  getReceivables,
  BILLING_KIND_LABELS,
  receivableBadges,
  RECEIVABLE_SORT_LABELS,
  RECEIVABLE_SORT_DEFAULT_DIR,
  type ReceivableSort,
  type ReceivablesResponse,
  type ReceivableState,
} from "@/lib/projects-ext-api";
import { currentCompanyId, useCompanyScope } from "@/lib/company-scope";
import { matchesKeyword, RECEIVABLE_STATE_HINTS } from "@/lib/billing-disbursement";
import { columnHasData } from "@/lib/visible-columns";

/** B5 篩選 chips。I-5：「已開票未入帳」「已請款未開票」含已逾期的；「逾期」＝所有逾期，兩種篩選會重疊。 */
const STATE_CHIPS: Array<{ value: ReceivableState | "all"; label: string }> = [
  { value: "all", label: "全部" },
  { value: "billed", label: "已請款未開票" },
  { value: "invoiced", label: "已開票未入帳" },
  { value: "overdue", label: "逾期" },
];

/**
 * 「請款與放款」頁的「應收催收」子檢視（原「請款與未收款」分頁 /admin/projects/receivables，2026-10-27 併入；
 * 舊網址轉到 /admin/disbursements?view=receivables）。
 * 每期一列的應收／未收清單，預設只看還沒收完的。
 * 排序（後端排好）：預設專案未收比例 desc → 逾期天數 desc → 編號 → 期別——
 * 「先追誰」看比例，不是看金額大小。I-6：可改依拖欠時間／專案名稱／開案日期，並可只看某個歸屬年度；
 * 還沒建付款階段的案也列（整案一列，標「尚未建期款」），才不會漏掉完全沒請過款的案。
 * B5：加了狀態篩選 chips 與三段狀態＋逾期的顏色 badge，逾期基準由後端讀租戶設定。
 * 合併後：頁首統計卡改由整頁共用（未收合計／逾期），這裡只在篩選列顯示本次篩選的筆數與未收；
 * 關鍵字框整頁共用（`q`，比對專案序號／合約編號／名稱／客戶）。
 */
const selectCls = "rounded-lg border border-gray-200 px-2 py-1 text-sm";

export default function ReceivablesView({ q }: { q: string }) {
  const [status, setStatus] = useState<"open" | "all">("open");
  const [stateFilter, setStateFilter] = useState<ReceivableState | "all">("all");
  const [sort, setSort] = useState<ReceivableSort>("unreceived_pct");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  const [year, setYear] = useState<number | null>(null);
  const [data, setData] = useState<ReceivablesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { companyId } = useCompanyScope();
  /** 換公司／篩選很快時，慢回來的舊回應不能蓋掉新的。 */
  const reqSeq = useRef(0);
  const load = useCallback(async () => {
    void companyId; // 換公司就重抓
    const seq = ++reqSeq.current;
    setLoading(true);
    setError(null);
    try {
      const res = await getReceivables(status, stateFilter, currentCompanyId(), { sort, dir, year, includeNoBillings: true });
      if (seq === reqSeq.current) setData(res);
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setData(null);
      setError(apiErrorMessage(err, "載入失敗"));
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [status, stateFilter, sort, dir, year, companyId]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(
    () => (data?.receivables ?? []).filter((r) => matchesKeyword(q, r.code, r.projectNo, r.projectName, r.clientName, r.invoiceNo)),
    [data, q],
  );
  /** 有資料才顯示（lib/visible-columns）：這批期別都沒填階段 → 「階段」欄整欄隱藏。 */
  const showMilestone = useMemo(() => columnHasData(rows, (r) => r.milestone), [rows]);
  const showPlanned = useMemo(() => columnHasData(rows, (r) => r.plannedOn), [rows]);
  const shownUnreceived = rows.reduce((s, r) => s + (r.unreceived ?? 0), 0);
  const shownOverdue = rows.filter((r) => r.state === "overdue").length;

  return (
    <>
      <Card>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5 text-sm text-gray-600">
            <input type="radio" name="status" checked={status === "open"} onChange={() => setStatus("open")} />
            只看未收完
          </label>
          <label className="flex items-center gap-1.5 text-sm text-gray-600">
            <input type="radio" name="status" checked={status === "all"} onChange={() => setStatus("all")} />
            全部期別
          </label>
          <label className="flex items-center gap-1.5 text-sm text-gray-600">
            年度
            <select className={selectCls} value={year ?? ""} onChange={(e) => setYear(e.target.value ? Number(e.target.value) : null)}>
              <option value="">全部</option>
              {[...new Set([...(data?.years ?? []), ...(year ? [year] : [])])].sort((a, b) => b - a).map((y) => (
                <option key={y} value={y}>{y - 1911} 年（{y}）</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-sm text-gray-600">
            排序
            <select
              className={selectCls}
              value={sort}
              onChange={(e) => {
                const next = e.target.value as ReceivableSort;
                setSort(next);
                setDir(RECEIVABLE_SORT_DEFAULT_DIR[next]);
              }}
            >
              {(Object.keys(RECEIVABLE_SORT_LABELS) as ReceivableSort[]).map((k) => <option key={k} value={k}>{RECEIVABLE_SORT_LABELS[k]}</option>)}
            </select>
            <select className={selectCls} aria-label="排序方向" value={dir} onChange={(e) => setDir(e.target.value as "asc" | "desc")}>
              <option value="desc">遞減</option>
              <option value="asc">遞增</option>
            </select>
          </label>
          {data && (
            <span className="text-xs text-gray-400">
              資料時間 {data.today}
              {data.scope === "mine" && "（僅顯示您有財務權限的專案）"}
            </span>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-xs text-gray-500">狀態篩選</span>
          {STATE_CHIPS.map((chip) => (
            <button
              key={chip.value}
              type="button"
              onClick={() => setStateFilter(chip.value)}
              className={`rounded-full px-2.5 py-1 text-xs ${
                stateFilter === chip.value
                  ? "bg-gray-800 text-white"
                  : "bg-gray-100 text-gray-600 hover:bg-gray-200"
              }`}
            >
              {chip.label}
            </button>
          ))}
          {data && (
            <span className="text-xs text-gray-400">
              逾期基準：{data.basis === "invoiced" ? "開票日" : "請款日"}
            </span>
          )}
          {data && (
            <span className="ml-auto text-xs text-gray-600">
              {rows.length} 筆・未收 <span className="font-semibold text-red-600">{fmtMoney(shownUnreceived)}</span>
              {shownOverdue > 0 && <span className="ml-2 text-amber-600">逾期 {shownOverdue} 筆</span>}
            </span>
          )}
        </div>
        <ErrorText>{error}</ErrorText>
      </Card>

      <Card>
        {loading ? (
          <Empty>載入中…</Empty>
        ) : !data || rows.length === 0 ? (
          <Empty>{q.trim() ? "沒有符合關鍵字的期別" : status === "open" ? "目前沒有未收完的期別" : "沒有資料"}</Empty>
        ) : (
          <StickyTableScroll>
            {/* 1280px 桌機不需左右捲動：編號／客戶併入專案欄、發票號碼併入開票日欄；長文字換行，日期與金額不換行。 */}
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b text-left text-xs text-gray-500">
                  <th className="py-2 pr-2">專案／客戶</th>
                  <th className="whitespace-nowrap py-2 pr-2">狀態</th>
                  <th className="whitespace-nowrap py-2 pr-2">期別</th>
                  {showMilestone && <th className="py-2 pr-2">階段</th>}
                  <th className="py-2 pr-2 text-right">%</th>
                  <th className="whitespace-nowrap py-2 pr-2 text-right">金額</th>
                  {showPlanned && <th className="whitespace-nowrap py-2 pr-2" title="專案付款階段填的「預計日」，只供參考，不影響逾期">預計收款日</th>}
                  <th className="whitespace-nowrap py-2 pr-2">請款日</th>
                  <th className="whitespace-nowrap py-2 pr-2">開票日／發票</th>
                  <th className="whitespace-nowrap py-2 pr-2">入帳日</th>
                  <th className="whitespace-nowrap py-2 pr-2 text-right">已收</th>
                  <th className="whitespace-nowrap py-2 pr-2 text-right">未收</th>
                  <th className="whitespace-nowrap py-2 text-right">逾期天數</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.billingId || `project:${r.projectId}`} className="border-b align-top last:border-0">
                    <td className="min-w-[12rem] py-1.5 pr-2">
                      <div className="flex flex-wrap items-baseline gap-x-1.5">
                        <Link href={`/admin/projects/${r.projectId}`} className="font-mono text-xs hover:underline" style={{ color: "var(--brand)" }}>
                          {r.code ?? "—"}
                        </Link>
                        <span className="font-medium text-gray-900">{r.projectName}</span>
                        {r.archived && (
                          <span className="rounded bg-gray-100 px-1 text-[10px] font-normal text-gray-500" title="此案已封存（例如已被追加減案取代），但這期還沒收到款，仍要追">
                            已封存
                          </span>
                        )}
                      </div>
                      {r.clientName && <div className="text-xs text-gray-500">{r.clientName}</div>}
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-2">
                      {r.noBillings ? (
                        <span className="cursor-help rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600" title="這案還沒建付款階段，金額是整案未稅合約額；請到專案頁建付款階段">尚未建期款</span>
                      ) : (
                        <span className="flex flex-col items-start gap-1">
                          {receivableBadges(r).map((b) => <span key={b.key} title={RECEIVABLE_STATE_HINTS[b.key]} className={`cursor-help rounded-full px-2 py-0.5 text-xs ${b.className}`}>{b.label}</span>)}
                        </span>
                      )}
                    </td>
                    <td className="py-1.5 pr-2 text-gray-600">
                      {r.noBillings ? "—" : r.installmentNo}
                      {r.kind === "guild_advance" && <span className="ml-1 inline-block whitespace-nowrap rounded bg-purple-50 px-1 text-[10px] text-purple-700">{BILLING_KIND_LABELS.guild_advance}</span>}
                    </td>
                    {showMilestone && <td className="min-w-[4.5rem] py-1.5 pr-2 text-gray-600">{r.milestone ?? ""}</td>}
                    <td className="whitespace-nowrap py-1.5 pr-2 text-right tabular-nums text-gray-600">{r.percentage ?? "—"}</td>
                    <td className="whitespace-nowrap py-1.5 pr-2 text-right tabular-nums text-gray-700">{fmtMoney(r.amount)}</td>
                    {showPlanned && <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums text-gray-500">{r.plannedOn ?? ""}</td>}
                    <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums text-gray-500">{r.billedOn ?? "—"}</td>
                    <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums text-gray-500">
                      <div>{r.invoicedOn ?? "—"}</div>
                      {r.invoiceNo && <div className="text-xs text-gray-400">{r.invoiceNo}</div>}
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums text-gray-500">{r.receivedOn ?? "—"}</td>
                    <td className="whitespace-nowrap py-1.5 pr-2 text-right tabular-nums text-gray-600">{fmtMoney(r.receivedAmount)}</td>
                    <td className="whitespace-nowrap py-1.5 pr-2 text-right font-medium tabular-nums text-red-600">{fmtMoney(r.unreceived)}</td>
                    <td className="whitespace-nowrap py-1.5 text-right tabular-nums">
                      {r.overdueDays != null && r.overdueDays > 0 ? (
                        <span className="font-medium text-red-600">{r.overdueDays}</span>
                      ) : (
                        <span className="text-gray-400">{r.overdueDays ?? "—"}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>
    </>
  );
}
