"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { canSeeGroupOverviewOf } from "@/lib/admin-nav";
import { readOverviewParams } from "@/lib/boss-dashboard";
import { currentYearTaipei } from "@/lib/current-month";
import { useEssState } from "@/lib/ess-state";
import { GroupOverviewSection } from "../_group-overview-section";

/** 集團總覽明細：由首頁「看明細」進入，只給在職平台管理員（AdminShell 先擋，API 再擋一次）。 */
function GroupOverview() {
  const { me } = useEssState();
  const search = useSearchParams().toString();
  if (!canSeeGroupOverviewOf(me)) return null;
  return <GroupOverviewSection initial={readOverviewParams(search, currentYearTaipei())} />;
}

export default function GroupOverviewPage() {
  return (
    <Suspense fallback={null}>
      <GroupOverview />
    </Suspense>
  );
}
