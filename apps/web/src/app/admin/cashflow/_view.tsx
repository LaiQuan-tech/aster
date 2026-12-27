"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Button, Card, Empty, ErrorText, inputCls, labelCls } from "@/components/admin-ui";
import { CompanyHiddenNote } from "@/components/CompanySwitcher";
import { CollapsibleFilters } from "@/components/CollapsibleFilters";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { ListCount, ListCountFooter } from "@/components/ListCount";
import { fmtCount, type HomePeriod, type Load } from "@/lib/boss-dashboard";
import { appliedFilters } from "@/lib/filter-panel";
import { fmtMoney, MONTH_OPTIONS, yearOptions } from "@/lib/group-overview";
import {
  CASHFLOW_STATUS_FILTERS,
  cashflowHref,
  cashflowProjectOptions,
  cashflowProjectText,
  cashflowStatusLabel,
  EMPTY_CASHFLOW_FILTERS,
  filterCashflow,
  hasCashflowFilter,
  keepSelectedOption,
  sumCashflow,
  undatedReceivedOf,
  type Cashflow,
  type CashflowFilters,
  type CashflowRow,
} from "@/lib/group-status";

/** 一次先畫幾列；其餘按「顯示更多」（合計與匯出永遠算全部）。 */
const PAGE = 200;

const statusCls = (r: CashflowRow) => (r.status === "overdue" ? "text-red-600" : r.status === "pending_approval" || r.status === "approved" ? "text-amber-700" : "text-gray-600");
const amountText = (r: CashflowRow) => (r.amount === null ? "金額未定" : `${r.direction === "in" ? "+" : "−"}${fmtMoney(r.amount)}`);
const projectTitle = (r: CashflowRow) => r.projects.map((p) => [p.code, p.name].filter(Boolean).join(" ")).join("、");
const dateText = (r: CashflowRow) => r.date?.replaceAll("-", "/") ?? "沒有日期";

const th = "whitespace-nowrap px-3 py-2.5 text-left text-xs font-medium text-gray-500";
const td = "px-3 py-2.5 align-top text-sm text-gray-700";

/** 款項往來的畫面（資料與篩選狀態由 page.tsx 傳入）。 */
export function CashflowView({
  state,
  period,
  onPeriodChange,
  thisYear,
  filters,
  onFiltersChange,
  names,
  onExport,
}: {
  state: Load<Cashflow>;
  period: HomePeriod;
  onPeriodChange: (p: HomePeriod) => void;
  thisYear: number;
  filters: CashflowFilters;
  onFiltersChange: (f: CashflowFilters) => void;
  /** 看過的公司、專案名稱；選中的那一項不在這個期間時用來顯示。 */
  names: ReadonlyMap<string, string>;
  onExport: (rows: CashflowRow[]) => void;
}) {
  const [limit, setLimit] = useState(PAGE);
  const data = state.error ? null : state.data;
  const rows = useMemo(() => filterCashflow(data?.rows ?? [], filters), [data, filters]);
  const sums = useMemo(() => sumCashflow(rows), [rows]);
  const projectName = names.get(filters.projectId) ?? "已選的專案";
  const companyName = names.get(filters.companyId) ?? "已選的公司";
  const projects = useMemo(
    () => keepSelectedOption(cashflowProjectOptions(data?.rows ?? []), filters.projectId, projectName, data !== null),
    [data, filters.projectId, projectName],
  );
  const multiCompany = (data?.companies.length ?? 0) > 1;
  const companies = keepSelectedOption((data?.companies ?? []).map((c) => ({ id: c.id, label: c.name })), filters.companyId, companyName, data !== null);
  const undatedReceived = undatedReceivedOf(data?.rows ?? [], filters);
  const undated = rows.filter((r) => r.date === null).length;
  const shown = rows.slice(0, limit);
  const firstUndated = shown.findIndex((r) => r.date === null);
  const set = (patch: Partial<CashflowFilters>) => onFiltersChange({ ...filters, ...patch });
  const periodText = `${period.year} 年${period.month === null ? "全年" : ` ${period.month} 月`}`;
  const applied = appliedFilters([
    ["收／付", filters.dir === "in" ? "收" : filters.dir === "out" ? "付" : ""],
    ["狀態", CASHFLOW_STATUS_FILTERS.find((s) => s.key === filters.status)?.label],
    ["專案", filters.projectId ? projectName : ""],
    ["關鍵字", filters.keyword],
  ]);
  const notCounted = [sums.openIn > 0 ? `未收 ${fmtMoney(sums.openIn)}` : "", sums.payableOut > 0 ? `待匯出 ${fmtMoney(sums.payableOut)}` : ""].filter(Boolean).join("、");
  const undatedText = `沒有日期（${fmtCount(undated)} 筆，不計入合計）`;

  return (
    <Card>
      <p role="status" className="sr-only">
        {state.loading ? "款項載入中" : ""}
      </p>
      <CollapsibleFilters
        pageKey="cashflow"
        scope={periodText}
        applied={applied}
        onClear={() => onFiltersChange({ ...EMPTY_CASHFLOW_FILTERS, companyId: filters.companyId })}
        actions={
          <Button variant="secondary" onClick={() => onExport(rows)} disabled={state.loading || rows.length === 0}>
            匯出 CSV
          </Button>
        }
      >
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <label>
            <span className={labelCls}>年度</span>
            <select className={inputCls} value={period.year} onChange={(e) => onPeriodChange({ ...period, year: Number(e.target.value) })}>
              {yearOptions(thisYear).map((y) => (
                <option key={y} value={y}>
                  {y} 年
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className={labelCls}>月份</span>
            <select className={inputCls} value={period.month ?? ""} onChange={(e) => onPeriodChange({ ...period, month: e.target.value ? Number(e.target.value) : null })}>
              {MONTH_OPTIONS.map((m) => (
                <option key={m.label} value={m.value ?? ""}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className={labelCls}>收／付</span>
            <select className={inputCls} value={filters.dir} onChange={(e) => set({ dir: e.target.value as CashflowFilters["dir"] })}>
              <option value="">全部</option>
              <option value="in">收</option>
              <option value="out">付</option>
            </select>
          </label>
          <label>
            <span className={labelCls}>狀態</span>
            <select className={inputCls} value={filters.status} onChange={(e) => set({ status: e.target.value as CashflowFilters["status"] })}>
              <option value="">全部</option>
              {CASHFLOW_STATUS_FILTERS.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          {/* 只剩一家公司時平常不用選；但已經選了就要看得到、清得掉。 */}
          {(multiCompany || filters.companyId) && (
            <label>
              <span className={labelCls}>公司</span>
              <select className={inputCls} value={filters.companyId} onChange={(e) => set({ companyId: e.target.value })}>
                <option value="">全集團</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            <span className={labelCls}>專案</span>
            <select className={inputCls} value={filters.projectId} onChange={(e) => set({ projectId: e.target.value })}>
              <option value="">全部</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label className="col-span-2">
            <span className={labelCls}>關鍵字</span>
            <input type="search" className={inputCls} value={filters.keyword} placeholder="專案、對象、期別或用途" onChange={(e) => set({ keyword: e.target.value })} />
          </label>
        </div>
      </CollapsibleFilters>

      {state.error ? (
        <div className="mt-4">
          <ErrorText>款項讀不到：{state.error}</ErrorText>
        </div>
      ) : !data ? (
        <div className="mt-4">
          <Empty>載入中…</Empty>
        </div>
      ) : (
        <div className={state.loading ? "opacity-50" : undefined} aria-busy={state.loading || undefined}>
          <p className="mt-4 flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm text-gray-500">
            <span>
              收入合計 <b className="ml-1 text-base font-semibold tabular-nums text-gray-900">{fmtMoney(sums.income)}</b>
            </span>
            <span>
              匯出合計 <b className="ml-1 text-base font-semibold tabular-nums text-gray-900">{fmtMoney(sums.expense)}</b>
            </span>
            <span>
              差額 <b className="ml-1 text-base font-semibold tabular-nums text-gray-900">{fmtMoney(sums.net)}</b>
            </span>
          </p>
          <p className="mt-1 text-xs leading-5 text-gray-500">
            只加總已收與已匯款；收入未稅、匯出為代扣前金額{sums.hasAffiliate ? "；關係企業往來不計入" : ""}
            {notCounted ? `。清單內另有${notCounted}，不在合計內` : ""}
            {/* 這個數字只跟著公司走，套了其他篩選就不顯示，免得被看成篩選後的未收款。 */}
            {data.outsideOpen.count > 0 && !hasCashflowFilter({ ...filters, companyId: "" }) ? (
              <>
                。另有 {fmtCount(data.outsideOpen.count)} 筆其他期間請款的未收款（{fmtMoney(data.outsideOpen.amount)} 元）不在此期間，
                <Link href="/admin/disbursements?view=receivables" className="underline">
                  看全部未收款
                </Link>
              </>
            ) : null}
          </p>

          <CompanyHiddenNote className="mt-1">{data.companies.some((c) => c.id === "unassigned") && filters.companyId !== "unassigned" && "另有未歸屬公司的款項，不在這裡。"}</CompanyHiddenNote>

          {undatedReceived.count > 0 ? (
            <p className="mt-1 text-xs leading-5 text-amber-700">
              有 {fmtCount(undatedReceived.count)} 筆收款（{fmtMoney(undatedReceived.amount)} 元）填了入帳金額、沒填入帳日：這裡列在「沒有日期」，首頁與應收頁仍算未收款。補上入帳日後就會一致。
            </p>
          ) : null}

          <div className="mt-3">
            <ListCount total={rows.length} shown={shown.length} />
          </div>
          {rows.length === 0 ? (
            <div className="mt-6">
              <Empty>{hasCashflowFilter(filters) ? "沒有符合條件的款項" : `${periodText}沒有款項`}</Empty>
            </div>
          ) : (
            <>
              <div className="mt-4 hidden md:block">
                <StickyTableScroll label="款項往來">
                  <table className="w-full min-w-[860px] border-collapse">
                    <thead>
                      <tr>
                        <th className={th}>日期</th>
                        <th className={th}>收／付</th>
                        {multiCompany && <th className={th}>公司</th>}
                        <th className={th}>專案</th>
                        <th className={th}>期別或項目</th>
                        <th className={th}>對象</th>
                        <th className={`${th} !text-right`}>金額</th>
                        <th className={th}>狀態</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((r, i) => [
                        i === firstUndated ? (
                          <tr key="undated">
                            <td colSpan={multiCompany ? 8 : 7} className="bg-gray-50 px-3 py-2 text-xs font-medium text-gray-600">
                              {undatedText}
                            </td>
                          </tr>
                        ) : null,
                        <tr key={r.id} className="border-t border-gray-100 hover:bg-gray-50">
                          <td className={`${td} whitespace-nowrap tabular-nums`}>{r.date ? dateText(r) : "—"}</td>
                          <td className={td}>{r.direction === "in" ? "收" : "付"}</td>
                          {multiCompany && <td className={td}>{r.companyName}</td>}
                          <td className={td} title={projectTitle(r)}>
                            <Link href={cashflowHref(r)} className="font-medium text-gray-900 hover:underline">
                              {cashflowProjectText(r)}
                            </Link>
                          </td>
                          <td className={td}>{r.item}</td>
                          <td className={td}>
                            {r.party}
                            {r.affiliate ? <span className="ml-1 whitespace-nowrap text-xs text-gray-500">（關係企業）</span> : null}
                          </td>
                          <td
                            className={`${td} whitespace-nowrap text-right font-medium tabular-nums text-gray-900`}
                            title={r.withheld > 0 && r.amount !== null ? `代扣 ${fmtMoney(r.withheld)}，實際匯出 ${fmtMoney(r.amount - r.withheld)}` : undefined}
                          >
                            {amountText(r)}
                          </td>
                          <td className={`${td} whitespace-nowrap ${statusCls(r)}`}>{cashflowStatusLabel(r)}</td>
                        </tr>,
                      ])}
                    </tbody>
                  </table>
                </StickyTableScroll>
              </div>
              <ul className="mt-3 md:hidden">
                {shown.map((r, i) => [
                  i === firstUndated ? (
                    <li key="undated" className="pb-1 pt-4 text-xs font-medium text-gray-600">
                      {undatedText}
                    </li>
                  ) : null,
                  <li key={r.id} className="border-t border-gray-100">
                    <Link href={cashflowHref(r)} className="flex items-start justify-between gap-3 py-3">
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-gray-900">{cashflowProjectText(r)}</span>
                        <span className="block truncate text-xs leading-5 text-gray-500">
                          {[r.item, r.party].join("・")}
                          {r.affiliate ? "（關係企業）" : ""}
                        </span>
                        <span className="block truncate text-xs leading-5 text-gray-500">
                          {[r.date ? dateText(r) : null, multiCompany ? r.companyName : null].filter(Boolean).join("・")}
                        </span>
                      </span>
                      <span className="shrink-0 text-right">
                        <span className="block text-sm font-semibold tabular-nums text-gray-900">{amountText(r)}</span>
                        <span className={`block text-xs leading-5 ${statusCls(r)}`}>{cashflowStatusLabel(r)}</span>
                      </span>
                    </Link>
                  </li>,
                ])}
              </ul>
              {rows.length > shown.length ? (
                <div className="mt-4 text-center">
                  <Button variant="secondary" onClick={() => setLimit((n) => n + PAGE)}>
                    顯示更多（還有 {fmtCount(rows.length - shown.length)} 筆）
                  </Button>
                </div>
              ) : null}
              <ListCountFooter total={rows.length} shown={shown.length} />
            </>
          )}
        </div>
      )}
    </Card>
  );
}
