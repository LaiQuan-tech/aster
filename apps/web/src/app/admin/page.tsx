"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { adminModulesOf, GROUP_OVERVIEW_PATH, isAdminPathAllowed, roleNavOf } from "@/lib/admin-nav";
import {
  bossLinks,
  GROUP_OVERVIEW_ANCHOR,
  headlineTiles,
  homeLinkModuleEnabled,
  homeViewerOf,
  todoDataIncomplete,
  todoItems,
  type LinkOn,
} from "@/lib/boss-dashboard";
import { currentYearTaipei } from "@/lib/current-month";
import { useCompanyScope } from "@/lib/company-scope";
import { useEssState } from "@/lib/ess-state";
import { useCompanyName, useOverview, useSummary, useTodayAttendance, useTodoSources } from "./_home-data";
import { HeadlineGrid, Skeleton, TodoList } from "./_home-sections";
import { OverviewFigures, PeopleCard, PeriodPicker, peopleOf } from "./_overview-figures";

/* -------------------------------------------------------------- 後台首頁 -- */
// 目前公司的總覽（2026-12-27 業主）：最上面是待處理事項（照角色列不同項目），下面是公司總覽。
// 看得到哪些區塊依身分分版（lib homeViewerOf），沒權限的整塊不畫、也不打那支 API（會 403）。
// 讀取都在 _home-data.ts，計算在 lib/boss-dashboard.ts；每塊各自降級，讀不到就說讀不到。
// 全集團的數字在 /admin/group-overview（只有平台管理員）。

export default function AdminOverview() {
  // 左下角選到的公司；切換時以 key 重掛，不留上一家的數字（見 _home-data.ts）。null＝全集團。
  const { companyId, companies } = useCompanyScope();
  return <CompanyHome key={companyId ?? "all"} companyId={companyId ?? undefined} wholeGroup={companyId === null && companies.length > 1} />;
}

function CompanyHome({ companyId, wholeGroup }: { companyId?: string; wholeGroup: boolean }) {
  const essState = useEssState();
  const router = useRouter();
  const role = essState.me?.role ?? null;
  const roleNav = useMemo(() => roleNavOf(role, essState.features), [role, essState.features]);
  const modules = useMemo(() => adminModulesOf(essState.features), [essState.features]);
  // 連到的後台頁：角色開得了、且那一頁所屬模組有啟用（tenants.features.adminModules）才給連結。
  const linkOn = useMemo<LinkOn>(
    () => (href) => isAdminPathAllowed({ pathname: href, roleNav, modules }) && homeLinkModuleEnabled(href, modules),
    [roleNav, modules],
  );

  const summary = useSummary(companyId);
  // 首頁版本：/me.canSeeGroupOverview 優先，沒有再看 boss-summary 的 scope.groupFinancials；還不知道 → null（骨架）。
  const viewer = essState.loaded ? homeViewerOf({ role, canSeeGroupOverview: essState.me?.canSeeGroupOverview, summary }) : null;
  const isGroupViewer = viewer === "group";
  const isHr = viewer === "hr";

  const [thisYear] = useState(() => currentYearTaipei());
  const { period, setPeriod, money, pendingOut, status } = useOverview(isGroupViewer, { year: thisYear, month: null }, companyId);
  const attendance = useTodayAttendance(isHr, companyId);
  const company = useCompanyName(companyId);
  const essOpen = !essState.essTabs || essState.essTabs.includes("approvals");
  const { mine, pendingLeave, loading: todoLoading } = useTodoSources({ viewer, navPending: essState.pendingApprovals, essOpen, summary, linkOn });

  // 舊連結 /admin#group-overview：集團那一塊已是獨立頁。
  useEffect(() => {
    if (isGroupViewer && window.location.hash === `#${GROUP_OVERVIEW_ANCHOR}`) router.replace(GROUP_OVERVIEW_PATH);
  }, [isGroupViewer, router]);

  const tiles = viewer ? headlineTiles({ viewer, summary, money, pendingOut, linkOn, period }) : [];
  const people = peopleOf(summary);
  const title = wholeGroup ? "全集團" : company.data ?? essState.branding?.appName ?? "公司總覽";

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        {company.loading ? (
          <Skeleton className="h-8 w-48" />
        ) : (
          <h1 className="min-w-0 truncate text-xl font-bold tracking-tight text-gray-900 md:text-2xl">{title}</h1>
        )}
        {isGroupViewer ? (
          <Link href={bossLinks.groupOverview(period)} className="shrink-0 text-sm font-medium hover:underline" style={{ color: "var(--brand)" }}>
            集團總覽
          </Link>
        ) : null}
      </div>

      <TodoList
        items={viewer ? todoItems({ summary, pendingLeave, linkOn, mine, oneCompany: companyId !== undefined }) : []}
        loading={todoLoading}
        incomplete={todoDataIncomplete({ summary, pendingLeave, mine })}
      />

      {isGroupViewer ? (
        <>
          <PeriodPicker title="公司總覽" period={period} onChange={setPeriod} thisYear={thisYear} qualityIssues={money.data?.qualityIssues ?? 0} />
          <OverviewFigures tiles={tiles} status={status} people={people} thisYear={thisYear} />
        </>
      ) : viewer ? (
        <>
          <h2 className="text-base font-semibold text-gray-900">公司總覽</h2>
          <div className={isHr ? "grid items-start gap-3 md:gap-4 lg:grid-cols-[1fr_2fr]" : undefined}>
            <HeadlineGrid tiles={tiles} />
            {isHr ? <PeopleCard people={people} loading={attendance.loading} data={attendance.data} /> : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
