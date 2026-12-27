"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { adminModulesOf, isAdminPathAllowed, roleNavOf } from "@/lib/admin-nav";
import { getBossSummary, getPendingRequestsCount, type BossSummary } from "@/lib/dashboard-api";
import {
  bossLinks,
  GROUP_OVERVIEW_ANCHOR,
  headlineTiles,
  homeLinkModuleEnabled,
  homeViewerOf,
  todoDataIncomplete,
  todoItems,
  type HomePeriod,
  type Load,
  type SummaryLoad,
} from "@/lib/boss-dashboard";
import type { ApiError } from "@/lib/api-client";
import { currentYearTaipei } from "@/lib/current-month";
import { useEssState } from "@/lib/ess-state";
import { getGroupMoney, getGroupStatus, type GroupStatus, type PendingOut, type PeriodMoney } from "@/lib/group-status";
import { loadErrorText } from "@/lib/load-error";
import { GroupHome } from "./_group-home";
import { HeadlineGrid, HeadlineSkeleton, TodoList } from "./_home-sections";

/* -------------------------------------------------------------- 後台首頁 -- */
// 依身分分版（lib homeViewerOf）：
//   • 在職平台管理員＝「集團狀況」（_group-home.tsx，2026-12-27 業主）：4 個錢的數字、專案、出缺勤、最近發薪、最近款項、需要你處理。
//     趨勢圖、公司表、口徑說明在 /admin/group-overview，逐筆款項在 /admin/cashflow。
//   • 一般 HR／會計＝4 個大數字＋法規提醒橫幅＋「需要你處理」，不打集團的 API（會 403）。
// 資料最多 3 支：GET /dashboard/boss-summary（全部角色，後端依角色裁切）；平台管理員另有 GET /dashboard/group-money（金額，
// 換年月只重打這支）與 GET /dashboard/group-status（專案、出缺勤、發薪、最近款項，與期間無關）；
// boss-summary 404（API 舊版）時多打一支假單數。每塊各自降級，讀不到就說讀不到。計算在 lib/boss-dashboard.ts。

function initLoad<T>(): Load<T> {
  return { loading: true, error: null, data: null };
}

export default function AdminOverview() {
  const essState = useEssState();
  const roleNav = useMemo(() => roleNavOf(essState.me?.role, essState.features), [essState.me?.role, essState.features]);
  const modules = useMemo(() => adminModulesOf(essState.features), [essState.features]);
  // 格子／清單連到的後台頁：角色開得了、且那一頁所屬模組有啟用（tenants.features.adminModules）才給連結。
  const linkOn = useMemo(
    () => (href: string) => isAdminPathAllowed({ pathname: href, roleNav, modules }) && homeLinkModuleEnabled(href, modules),
    [roleNav, modules],
  );
  // 載入 effect 只在掛載時跑一次；用 ref 讀「當下」的 linkOn（/me 走 AdminGate 的共用快取，掛載時多半已知）。
  const linkOnRef = useRef(linkOn);
  useEffect(() => {
    linkOnRef.current = linkOn;
  }, [linkOn]);

  const role = essState.me?.role ?? null;

  const [summary, setSummary] = useState<SummaryLoad>(initLoad<BossSummary>());
  const [pendingLeave, setPendingLeave] = useState<Load<number>>(initLoad<number>());
  const [status, setStatus] = useState<Load<GroupStatus>>(initLoad<GroupStatus>());
  const [money, setMoney] = useState<Load<PeriodMoney>>(initLoad<PeriodMoney>());
  const [pendingOut, setPendingOut] = useState<Load<PendingOut>>(initLoad<PendingOut>());
  /** 待匯出已經拿到了：之後換年月不必再查。 */
  const hasPendingOut = useRef(false);
  const [thisYear] = useState(() => currentYearTaipei());
  const [period, setPeriod] = useState<HomePeriod>({ year: thisYear, month: null });

  useEffect(() => {
    let active = true;
    getBossSummary()
      .then((data) => active && setSummary({ loading: false, error: null, data }))
      .catch((err) => {
        if (!active) return;
        const outdated = (err as ApiError | null)?.status === 404;
        setSummary({ loading: false, error: outdated ? null : loadErrorText(err), data: null, outdated });
        if (outdated && linkOnRef.current("/admin/approvals")) {
          getPendingRequestsCount()
            .then((count) => active && setPendingLeave({ loading: false, error: null, data: count }))
            .catch((e) => active && setPendingLeave({ loading: false, error: loadErrorText(e), data: null }));
        } else {
          setPendingLeave({ loading: false, error: null, data: null });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  // 首頁版本：/me.canSeeGroupOverview 優先，沒有再看 boss-summary 的 scope.groupFinancials；還不知道 → null（骨架）。
  const canSeeGroupOverview = essState.me?.canSeeGroupOverview;
  const viewer = useMemo(
    () => (essState.loaded ? homeViewerOf({ role, canSeeGroupOverview, summary }) : null),
    [essState.loaded, role, canSeeGroupOverview, summary],
  );
  const isGroupViewer = viewer === "group";

  useEffect(() => {
    if (!isGroupViewer) return;
    let active = true;
    getGroupStatus()
      .then((data) => active && setStatus({ loading: false, error: null, data }))
      .catch((err) => active && setStatus({ loading: false, error: loadErrorText(err), data: null }));
    return () => {
      active = false;
    };
  }, [isGroupViewer]);

  useEffect(() => {
    if (!isGroupViewer) return;
    // 換期間後，較早發出的回應一律丟棄（active），不會蓋掉新的。
    let active = true;
    const askPending = !hasPendingOut.current;
    // 先留著上一份（數字淡化），讀不到就拿掉，不讓舊期間的數字冒充新的。
    setMoney((prev) => ({ loading: true, error: null, data: prev.data }));
    getGroupMoney(period.year, period.month, askPending)
      .then((res) => {
        if (!active) return;
        setMoney({ loading: false, error: null, data: res.money });
        if (!askPending) return;
        hasPendingOut.current = !!res.pendingOut;
        setPendingOut({ loading: false, error: null, data: res.pendingOut ?? null });
      })
      .catch((err) => {
        if (!active) return;
        setMoney({ loading: false, error: loadErrorText(err), data: null });
        if (askPending) setPendingOut({ loading: false, error: loadErrorText(err), data: null });
      });
    return () => {
      active = false;
    };
  }, [isGroupViewer, period]);

  // 舊連結 /admin#group-overview：這一塊等 /me 回來才掛上，瀏覽器自己捲不到，掛上後補捲一次。
  useEffect(() => {
    if (isGroupViewer && window.location.hash === `#${GROUP_OVERVIEW_ANCHOR}`) document.getElementById(GROUP_OVERVIEW_ANCHOR)?.scrollIntoView();
  }, [isGroupViewer]);

  const tiles = useMemo(
    () => (viewer ? headlineTiles({ viewer, summary, money, pendingOut, pendingLeave, linkOn, period }) : []),
    [viewer, summary, money, pendingOut, pendingLeave, linkOn, period],
  );
  const group = useMemo(() => (isGroupViewer ? { myPendingApprovals: essState.pendingApprovals } : undefined), [isGroupViewer, essState.pendingApprovals]);
  const items = useMemo(() => todoItems({ summary, pendingLeave, linkOn, group }), [summary, pendingLeave, linkOn, group]);
  const listState = summary.outdated ? pendingLeave : summary;
  const incomplete = useMemo(() => todoDataIncomplete({ summary, pendingLeave, group: isGroupViewer }), [summary, pendingLeave, isGroupViewer]);

  if (isGroupViewer) {
    return (
      <GroupHome
        period={period}
        onPeriodChange={setPeriod}
        thisYear={thisYear}
        status={status}
        qualityIssues={money.data?.qualityIssues ?? 0}
        tiles={tiles}
        people={{ loading: summary.loading, error: summary.error, data: summary.data?.people ?? null }}
        todo={{ items, state: listState, incomplete }}
      />
    );
  }
  return (
    <>
      {viewer ? <HeadlineGrid tiles={tiles} /> : <HeadlineSkeleton />}
      {summary.data?.lawWatchNotice && linkOn(bossLinks.lawWatch) && (
        <Link
          href={bossLinks.lawWatch}
          className="block rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-6 text-amber-900 hover:underline"
        >
          {summary.data.lawWatchNotice}。查看法規更新
        </Link>
      )}
      <TodoList items={items} state={listState} incomplete={incomplete} />
    </>
  );
}
