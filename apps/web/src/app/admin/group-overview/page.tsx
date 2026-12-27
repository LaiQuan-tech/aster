"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { canSeeGroupOverviewOf } from "@/lib/admin-nav";
import { headlineTiles, readOverviewParams } from "@/lib/boss-dashboard";
import { currentYearTaipei } from "@/lib/current-month";
import { useEssState } from "@/lib/ess-state";
import { GroupOverviewSection } from "../_group-overview-section";
import { useOverview, useSummary } from "../_home-data";
import { OverviewFigures, PeriodPicker, peopleOf } from "../_overview-figures";

/**
 * 集團總覽（側欄第二項）：上方是全集團的款項、專案、人員、發薪與最近款項，下方是各公司明細，共用同一組年度／月份。
 * 永遠是全集團，不跟著目前公司。只給在職平台管理員（AdminShell 先擋，API 再擋一次）。
 */
function GroupOverview() {
  const search = useSearchParams().toString();
  const [thisYear] = useState(() => currentYearTaipei());
  const [initial] = useState(() => readOverviewParams(search, thisYear));
  const summary = useSummary();
  const { period, setPeriod, money, pendingOut, status } = useOverview(true, { year: initial.year ?? thisYear, month: initial.month });
  // 看得到這一頁的人，每一格連到的頁都開得了。
  const tiles = headlineTiles({ viewer: "group", summary, money, pendingOut, linkOn: () => true, period });
  return (
    <div className="space-y-4">
      <PeriodPicker title="集團狀況" period={period} onChange={setPeriod} thisYear={thisYear} />
      <OverviewFigures tiles={tiles} status={status} people={peopleOf(summary)} thisYear={thisYear} />
      <GroupOverviewSection period={period} initialCompanyId={initial.companyId} />
    </div>
  );
}

export default function GroupOverviewPage() {
  const { me } = useEssState();
  if (!canSeeGroupOverviewOf(me)) return null;
  return (
    <Suspense fallback={null}>
      <GroupOverview />
    </Suspense>
  );
}
