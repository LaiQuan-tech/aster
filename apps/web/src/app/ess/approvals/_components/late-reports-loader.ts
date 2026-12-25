import { getBrandingCached, getMeCached } from "@/lib/ess-state";
import { getLateReports, getUndecidedLateReports, type LateReport, type LateReportList } from "@/lib/late-reports-api";
import { periodOf } from "@/lib/late-reason";
import { isBossOrPlatformAdmin } from "@/lib/payroll-periods-api";

export interface LateReportsData {
  reports: LateReport[];
  canDecide: boolean;
}

/**
 * 簽核頁「遲到說明」段的資料（2026-12-16 起並行）。
 *
 * 結果與舊版逐支序列逐字相同：本月清單；後端說 canDecide（老闆）才再併入「以前還沒決定」的（去重、本月在前）。
 * 差別只在時間：看起來是老闆（ess-state 的 /me＋branding，通常已快取）就跟本月那支同時發「未決定」；
 * 本月回來 canDecide=false 就丟掉它；猜錯（不是老闆卻 canDecide）就照舊補抓一次。
 */
export async function loadLateReportsData(deps: {
  fetchMonth: () => Promise<LateReportList>;
  fetchUndecided: () => Promise<LateReportList>;
  looksLikeBoss: () => Promise<boolean>;
}): Promise<LateReportsData> {
  const monthP = deps.fetchMonth();
  const undecidedP = deps
    .looksLikeBoss()
    .catch(() => false)
    .then((boss) => (boss ? deps.fetchUndecided() : null));
  undecidedP.catch(() => {}); // 不是老闆時沒人 await，避免 unhandled rejection
  const month = await monthP;
  let list = month.lateReports;
  if (month.canDecide) {
    // 老闆：以前的月份還沒決定的也要看得到（沒決定＝影響全勤）。
    const undecided = (await undecidedP) ?? (await deps.fetchUndecided());
    const seen = new Set(list.map((r) => r.id));
    list = [...list, ...undecided.lateReports.filter((r) => !seen.has(r.id))];
  }
  return { reports: list, canDecide: month.canDecide };
}

function fetchLateReportsData(): Promise<LateReportsData> {
  return loadLateReportsData({
    fetchMonth: () => getLateReports({ period: periodOf() }),
    fetchUndecided: getUndecidedLateReports,
    looksLikeBoss: async () => {
      const [me, brand] = await Promise.all([getMeCached(), getBrandingCached()]);
      return isBossOrPlatformAdmin(brand.features ?? null, me);
    },
  });
}

/** 簽核頁一掛載就先發（和待簽清單並行）；段落掛載時取用一次。超過 30 秒沒人取用就作廢。 */
let prefetched: { at: number; p: Promise<LateReportsData> } | null = null;
const PREFETCH_TTL_MS = 30_000;

export function prefetchLateReports() {
  const p = fetchLateReportsData();
  p.catch(() => {});
  prefetched = { at: Date.now(), p };
}

/** 段落載入：有剛預抓的就用（只用一次），否則現抓。 */
export function takeLateReports(): Promise<LateReportsData> {
  const hit = prefetched && Date.now() - prefetched.at < PREFETCH_TTL_MS ? prefetched.p : null;
  prefetched = null;
  return hit ?? fetchLateReportsData();
}
