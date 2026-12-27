"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { canSeeGroupOverviewOf } from "@/lib/admin-nav";
import { csvText } from "@/lib/approval-view";
import { readOverviewParams, type HomePeriod, type Load } from "@/lib/boss-dashboard";
import { useEssState } from "@/lib/ess-state";
import { cashflowCsvMatrix, getCashflow, readCashflowFilters, type Cashflow, type CashflowRow } from "@/lib/group-status";
import { CashflowView } from "./_view";

/**
 * 款項往來（2026-12-27 業主：「集團專案每筆款項匯出＆收入的狀況」）：每筆收入與匯出一張表，唯讀。
 * 只給在職平台管理員（AdminShell 先擋，API 再擋一次）；口徑見 apps/api/src/services/cashflow.ts。
 */
function CashflowScreen() {
  const search = useSearchParams().toString();
  const [thisYear] = useState(() => new Date().getFullYear());
  const [period, setPeriod] = useState<HomePeriod>(() => {
    const { year, month } = readOverviewParams(search, thisYear);
    return { year: year ?? thisYear, month };
  });
  const [filters, setFilters] = useState(() => readCashflowFilters(search));
  const [state, setState] = useState<Load<Cashflow>>({ loading: true, error: null, data: null });

  useEffect(() => {
    let active = true;
    setState((prev) => ({ loading: true, error: null, data: prev.data }));
    getCashflow(period.year, period.month)
      .then((data) => active && setState({ loading: false, error: null, data }))
      .catch((err) => active && setState({ loading: false, error: err instanceof Error ? err.message : "載入失敗", data: null }));
    return () => {
      active = false;
    };
  }, [period]);

  function exportCsv(rows: CashflowRow[]) {
    const url = URL.createObjectURL(new Blob([csvText(cashflowCsvMatrix(rows))], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `款項往來-${period.year}${period.month === null ? "" : `-${String(period.month).padStart(2, "0")}`}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <CashflowView state={state} period={period} onPeriodChange={setPeriod} thisYear={thisYear} filters={filters} onFiltersChange={setFilters} onExport={exportCsv} />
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
