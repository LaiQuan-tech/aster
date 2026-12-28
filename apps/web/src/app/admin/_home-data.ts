"use client";

import { useEffect, useRef, useState } from "react";
import type { ApiError } from "@/lib/api-client";
import type { HomePeriod, HomeViewer, Load, LinkOn, MyApprovals, SummaryLoad } from "@/lib/boss-dashboard";
import { bossLinks } from "@/lib/boss-dashboard";
import { defaultActiveCompanyId } from "@/lib/company-options";
import { getBossSummary, getPendingRequestsCount, type BossSummary } from "@/lib/dashboard-api";
import { getMyPendingDisbursementsShared } from "@/lib/disbursements-api";
import { getPendingApprovalsCount } from "@/lib/ess-api";
import { attendanceOf, getGroupMoney, getGroupStatus, type AttendanceStatus, type GroupStatus, type PendingOut, type PeriodMoney } from "@/lib/group-status";
import { loadErrorText } from "@/lib/load-error";
import { listCompanies } from "@/lib/projects-ext-api";
import { getPunchOverview } from "@/lib/punch-overview";

/**
 * 首頁（目前公司的總覽）與集團總覽頁的讀取都在這裡。
 * `companyId`：目前公司，省略＝全部。公司切換上線前都不帶；接上時由頁面把選到的公司傳進來，並用 `key={companyId}` 重掛整頁，
 * 不會留著上一家公司的數字。集團總覽頁永遠不帶。
 */

const init = <T,>(): Load<T> => ({ loading: true, error: null, data: null });
const ok = <T,>(data: T): Load<T> => ({ loading: false, error: null, data });
const fail = <T,>(err: unknown): Load<T> => ({ loading: false, error: loadErrorText(err), data: null });

/** `on` 為 true 時讀一次；卸載後才到的回應丟棄。`read` 只在開始讀的那一刻使用。 */
function useLoad<T>(on: boolean, read: () => Promise<T>): Load<T> {
  const [state, setState] = useState<Load<T>>(init<T>());
  const readRef = useRef(read);
  useEffect(() => {
    if (!on) return;
    let active = true;
    readRef
      .current()
      .then((data) => active && setState(ok(data)))
      .catch((err) => active && setState(fail<T>(err)));
    return () => {
      active = false;
    };
  }, [on]);
  return state;
}

/** 依角色裁切的彙總（全部角色）。404＝API 還是舊版。 */
export function useSummary(companyId?: string): SummaryLoad {
  const [state, setState] = useState<SummaryLoad>(init<BossSummary>());
  useEffect(() => {
    let active = true;
    getBossSummary(companyId)
      .then((data) => active && setState(ok(data)))
      .catch((err) => {
        if (!active) return;
        const outdated = (err as ApiError | null)?.status === 404;
        setState(outdated ? { loading: false, error: null, data: null, outdated } : fail<BossSummary>(err));
      });
    return () => {
      active = false;
    };
  }, [companyId]);
  return state;
}

/** 款項、專案、出缺勤、發薪、最近款項；只有在職平台管理員打得到，其他人 `on` 給 false。 */
export function useOverview(on: boolean, initial: HomePeriod, companyId?: string) {
  const [period, setPeriod] = useState<HomePeriod>(initial);
  const [money, setMoney] = useState<Load<PeriodMoney>>(init<PeriodMoney>());
  const [pendingOut, setPendingOut] = useState<Load<PendingOut>>(init<PendingOut>());
  const status = useLoad<GroupStatus>(on, () => getGroupStatus(companyId));
  /** 待匯出已經拿到了：之後換年月不必再查。 */
  const hasPendingOut = useRef(false);

  useEffect(() => {
    if (!on) return;
    // 換期間後，較早發出的回應一律丟棄（active），不會蓋掉新的。
    let active = true;
    const askPending = !hasPendingOut.current;
    // 先留著上一份（數字淡化），讀不到就拿掉，不讓舊期間的數字冒充新的。
    setMoney((prev) => ({ loading: true, error: null, data: prev.data }));
    getGroupMoney(period.year, period.month, askPending, companyId)
      .then((res) => {
        if (!active) return;
        setMoney({ loading: false, error: null, data: res.money });
        if (!askPending) return;
        hasPendingOut.current = !!res.pendingOut;
        setPendingOut({ loading: false, error: null, data: res.pendingOut ?? null });
      })
      .catch((err) => {
        if (!active) return;
        setMoney(fail<PeriodMoney>(err));
        if (askPending) setPendingOut(fail<PendingOut>(err));
      });
    return () => {
      active = false;
    };
  }, [on, period, companyId]);

  return { period, setPeriod, money, pendingOut, status };
}

/** HR 的今天出缺勤：沿用打卡紀錄頁的 API（group-status 只給平台管理員）。 */
export function useTodayAttendance(on: boolean, companyId?: string): Load<AttendanceStatus> {
  return useLoad(on, () => getPunchOverview({}, { companyId }).then(attendanceOf));
}

/**
 * 待處理事項裡「輪到我簽」的部分，加上 boss-summary 404 時退回的假單數。
 * `navPending`：側欄紅點那份筆數，HR 用它就好（全公司待簽另有 boss-summary，讀不到會說）；會計沒有全公司那份，
 * 自己讀一次才分得出「沒有」和「讀不到」。
 */
export function useTodoSources(input: { viewer: HomeViewer | null; navPending: number; essOpen: boolean; summary: SummaryLoad; linkOn: LinkOn }): {
  mine: MyApprovals;
  pendingLeave: Load<number>;
  loading: boolean;
} {
  const { viewer, navPending, essOpen, summary, linkOn } = input;
  const readsOwn = viewer === "finance";
  const own = useLoad(readsOwn, getPendingApprovalsCount);
  const disbursements = useLoad(true, async () => {
    const rows = (await getMyPendingDisbursementsShared()).disbursements.filter((d) => d.mine !== false);
    return { count: rows.length, amount: rows.reduce((sum, d) => sum + Math.round(Number(d.amount) * 100), 0) / 100 };
  });
  const needsFallback = summary.outdated === true && viewer !== null && linkOn(bossLinks.leaveApprovals);
  const fallback = useLoad(needsFallback, getPendingRequestsCount);
  const requests = readsOwn ? own : ok(navPending);
  return {
    mine: { requests, disbursements, essOpen },
    pendingLeave: needsFallback ? fallback : { loading: false, error: null, data: null },
    loading: viewer === null || summary.loading || requests.loading || disbursements.loading || (needsFallback && fallback.loading),
  };
}

/** 目前公司的名稱：指定的那家，沒指定就是預設公司；讀不到 → null（頁面改用站台名稱）。 */
export function useCompanyName(companyId?: string): Load<string | null> {
  return useLoad(true, async () => {
    const { companies } = await listCompanies();
    const id = companyId ?? defaultActiveCompanyId(companies);
    return companies.find((c) => c.id === id)?.name ?? null;
  });
}
