"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { canSeeGroupOverviewOf } from "@/lib/admin-nav";
import { csvText } from "@/lib/approval-view";
import { readOverviewParams, type HomePeriod, type Load } from "@/lib/boss-dashboard";
import { currentYearTaipei } from "@/lib/current-month";
import { useEssState } from "@/lib/ess-state";
import {
  cashflowCsvMatrix,
  cashflowProjectOptions,
  cashflowSearch,
  getCashflow,
  readCashflowFilters,
  type Cashflow,
  type CashflowFilters,
  type CashflowRow,
} from "@/lib/group-status";
import { loadErrorText } from "@/lib/load-error";
import { CashflowView } from "./_view";

/** 看過的公司、專案名稱（只在這個分頁的記憶體裡）：換到沒有那個專案的年度、或從明細頁返回時，仍顯示得出名字。 */
const seenNames = new Map<string, string>();

/**
 * 款項往來（2026-12-27 業主：「集團專案每筆款項匯出＆收入的狀況」）：每筆收入與匯出一張表，唯讀。
 * 只給在職平台管理員（AdminShell 先擋，API 再擋一次）；口徑見 apps/api/src/services/cashflow.ts。
 * 年月與篩選以網址為準（改了就取代目前網址，不多留上一頁紀錄），所以返回上一頁會保留、再點分頁會回到預設。
 */
function CashflowScreen() {
  const search = useSearchParams().toString();
  const [thisYear] = useState(() => currentYearTaipei());
  const period = useMemo<HomePeriod>(() => {
    const { year, month } = readOverviewParams(search, thisYear);
    return { year: year ?? thisYear, month };
  }, [search, thisYear]);
  const [keyword, setKeyword] = useState("");
  const filters = useMemo<CashflowFilters>(() => ({ ...readCashflowFilters(search), keyword }), [search, keyword]);
  const [state, setState] = useState<Load<Cashflow>>({ loading: true, error: null, data: null });

  // 網址不是這一頁自己改的（點了分頁、上一頁）→ 關鍵字一起清掉，畫面與網址才一致。
  const written = useRef(search);
  useEffect(() => {
    if (search === written.current) return;
    written.current = search;
    setKeyword("");
  }, [search]);

  function update(p: HomePeriod, f: CashflowFilters) {
    setKeyword(f.keyword);
    const next = cashflowSearch(p, f);
    if (next === cashflowSearch(period, filters)) return;
    written.current = next;
    window.history.replaceState(null, "", `/admin/cashflow?${next}`);
  }

  useEffect(() => {
    let active = true;
    setState((prev) => ({ loading: true, error: null, data: prev.data }));
    getCashflow(period.year, period.month)
      .then((data) => {
        if (!active) return;
        for (const c of data.companies) seenNames.set(c.id, c.name);
        for (const p of cashflowProjectOptions(data.rows)) seenNames.set(p.id, p.label);
        setState({ loading: false, error: null, data });
      })
      .catch((err) => active && setState({ loading: false, error: loadErrorText(err), data: null }));
    return () => {
      active = false;
    };
  }, [period.year, period.month]);

  function exportCsv(rows: CashflowRow[]) {
    const url = URL.createObjectURL(new Blob([csvText(cashflowCsvMatrix(rows))], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `款項往來-${period.year}${period.month === null ? "" : `-${String(period.month).padStart(2, "0")}`}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <CashflowView
      state={state}
      period={period}
      onPeriodChange={(p) => update(p, filters)}
      thisYear={thisYear}
      filters={filters}
      onFiltersChange={(f) => update(period, f)}
      names={seenNames}
      onExport={exportCsv}
    />
  );
}

export default function CashflowPage() {
  const { me } = useEssState();
  if (!canSeeGroupOverviewOf(me)) return null;
  return (
    <Suspense fallback={null}>
      <CashflowScreen />
    </Suspense>
  );
}
