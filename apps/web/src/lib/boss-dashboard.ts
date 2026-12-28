/**
 * 後台首頁（app/admin/page.tsx，目前公司的總覽）與集團總覽（app/admin/group-overview）的純函式：數字格式、款項大數字、
 * 「待處理事項」清單、下鑽連結、下游頁面讀網址篩選。全部無 React、無 IO，有 vitest（lib/__tests__/boss-dashboard.test.ts）。
 *
 * 首頁（2026-12-27 業主：「一進來就是該公司的總覽表，要可以看到待處理的事項，照各權限顯示不同項目」）：
 *   待處理事項（todoItems）在最上面，下面是公司總覽，依 homeViewerOf 分版：
 *   • group（在職 platform_admin）：已收款／未收款／待匯出／已匯出、專案、人員與出缺勤、發薪、最近款項；
 *   • hr：未收款、人員與今天出缺勤；   • finance（會計）：本月放款支出、未收款。
 *   待簽核、出勤異常已經在待處理事項裡，不再另外放一格。
 * 每塊各自降級：讀不到就說讀不到，不擋其他塊、不顯示成 0。
 */
import { GROUP_OVERVIEW_PATH, isModuleEnabled, resolveAdminPath, type AdminModulesConfig } from "./admin-nav";
import type { BossSummary } from "./dashboard-api";
import { fmtMoney, yearOptions } from "./group-overview";
import type { PendingOut, PeriodMoney } from "./group-status";

/* ------------------------------------------------------------- 格式 --- */

/**
 * 首頁統一的金額格式：絕對值滿一萬改用「萬」（最多一位小數，千分位），未滿一萬顯示到元（千分位）；
 * null／undefined／非有限數 →「—」。四捨五入成 0 的負數不顯示「-0」。
 */
export function fmtWan(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 10_000) {
    const wan = Math.round(n / 1_000) / 10;
    return `${wan.toLocaleString("zh-TW", { maximumFractionDigits: 1 })} 萬`;
  }
  const rounded = Math.round(n);
  return (rounded === 0 ? 0 : rounded).toLocaleString("zh-TW");
}

/** 件數／人數：千分位；null →「—」。 */
export function fmtCount(n: number | null | undefined): string {
  return n == null || !Number.isFinite(n) ? "—" : n.toLocaleString("zh-TW");
}

/** 百分比一位小數；null →「—」。 */
export function fmtPct1(p: number | null | undefined): string {
  return p == null || !Number.isFinite(p) ? "—" : `${p.toFixed(1)}%`;
}

/** 數字要不要標成「需要處理」的顏色：> 0 才標。 */
export function needsAttention(n: number | null | undefined): boolean {
  return n != null && n > 0;
}

/* ---------------------------------------------------------- 載入狀態 --- */

export type Load<T> = { loading: boolean; error: string | null; data: T | null };

/** boss-summary 的載入狀態；outdated＝API 還是舊版（404）。 */
export type SummaryLoad = Load<BossSummary> & { outdated?: boolean };

/** 首頁、款項往來選的期間；month null＝全年。 */
export type HomePeriod = { year: number; month: number | null };

/** 連到的後台頁能不能開（角色 isAdminPathAllowed ＋ 租戶模組開關 homeLinkModuleEnabled）；page.tsx 組好傳進來。 */
export type LinkOn = (href: string) => boolean;

/* ---------------------------------------------------------- 下鑽連結 --- */

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 舊連結 /admin#group-overview 的錨點：集團總覽已是獨立頁，首頁看到就轉過去。 */
export const GROUP_OVERVIEW_ANCHOR = "group-overview";

export const bossLinks = {
  /** 集團總覽，帶首頁選的期間（companyId＝直接展開那家公司）。 */
  groupOverview: (p: { year: number; month: number | null; companyId?: string }) =>
    `${GROUP_OVERVIEW_PATH}?year=${p.year}${p.month === null ? "" : `&month=${p.month}`}${p.companyId ? `&company=${encodeURIComponent(p.companyId)}` : ""}`,
  /** 款項往來；status 是該頁的篩選鍵（lib/group-status.ts CashflowStatusFilter）。 */
  cashflow: (p: { year?: number; month?: number | null; dir?: "in" | "out"; status?: string } = {}) => {
    const q = new URLSearchParams();
    if (p.year) q.set("year", String(p.year));
    if (p.month) q.set("month", String(p.month));
    if (p.dir) q.set("dir", p.dir);
    if (p.status) q.set("status", p.status);
    return `/admin/cashflow${q.size ? `?${q}` : ""}`;
  },
  punchToday: (filter?: string) => `/admin/punch-records${filter ? `?filter=${filter}` : ""}`,
  payroll: (period?: string) => `/admin/attendance-statements${period ? `?period=${period}` : ""}`,
  project: (id: string) => `/admin/projects/${id}`,
  projects: "/admin/projects",
  lawWatch: "/admin/law-tracking?view=updates",
  leaveApprovals: "/admin/approvals?status=pending",
  /** 這一頁預設列「輪到我簽」。 */
  disbursementApprovals: "/admin/disbursements/approvals",
  disbursements: "/admin/disbursements",
  receivables: "/admin/disbursements?view=receivables",
  leaveExpiry: "/admin/leave-balances?tab=expiry",
  attendanceSheets: "/admin/attendance-statements",
  attendanceAnomalies: (period: string) => `/admin/attendance-statements?period=${encodeURIComponent(period)}&anomaly=1`,
  /** 待發加班另計是「所有月份」的草稿合計 → 另計頁開「未付款＋所有月份」。 */
  overtimeDrafts: "/admin/expenses?section=overtime&status=draft&all=1",
  employees: "/admin/employees",
  /** 老闆專屬：獎金批次列表（「獎金分潤」分頁上方的發放批次，老闆點進批次核准）；角色開不了後台那頁時改連 ESS 簽核頁。 */
  bonusRuns: "/admin/bonus-sheet",
  /** 老闆專屬：遲到說明（老闆在這頁決定是否影響全勤）；開不了時改連 ESS 簽核頁。 */
  lateReports: "/admin/punch-records?view=late",
  essApprovals: "/ess/approvals",
} as const;

/* ------------------------------------------------------- 頂部大數字 --- */

export type Tone = "normal" | "attention" | "danger";

export interface HeadlineTile {
  key: "received" | "paidOut" | "pendingOut" | "monthDisbursements" | "receivables";
  label: string;
  loading: boolean;
  /** 讀不到（錯誤、舊 API、子查詢失敗）→「—」。 */
  value: string;
  sub: string | null;
  /** 小字要不要標色（只有逾期用）；省略＝一般。 */
  subTone?: Tone;
  /** 滑鼠停留：完整金額與口徑。 */
  title?: string;
  /** 正在換期間：先留著上一份數字、淡化顯示。 */
  stale?: boolean;
  /** 角色／模組開不了那一頁 → null（格子照畫、不能點）。 */
  href: string | null;
  tone: Tone;
}

/**
 * 首頁版本（2026-10-26 業主：老闆與一般 HR 分開；2026-10-27 起 group 只給平台管理員）：
 *   • group＝在職 platform_admin（/me.canSeeGroupOverview）：4 格款項＋專案、出缺勤、發薪、最近款項；
 *   • hr＝其他 HR（含不是 platform_admin 的老闆、被授權看集團財務的 HR）：不顯示收入，也不打集團的 API；
 *   • finance＝會計。
 * 老闆專屬待辦不看版本，看 summary.bossTodo（後端 scope.isBoss＝老闆或 platform_admin 才給；todoItems）。
 */
export type HomeViewer = "group" | "hr" | "finance";

/**
 * 決定首頁版本。可不可以看集團總覽：先看 /me.canSeeGroupOverview（最早知道，收入那格不用等 boss-summary），
 * 沒有就看 boss-summary 的 scope.groupFinancials（2026-10-27 起後端同樣只給在職 platform_admin）；兩個都還沒有 → null
 * （畫骨架、先不打集團的 API）。舊 API／boss-summary 失敗 → 退回「角色是 platform_admin」（不再含一般 HR；
 * 真正的防線是 API 的 403）。會計（及其他非 HR 角色）一律 finance。
 * 刻意不看 /me.canSeeGroupFinancials（那是專案毛利／獎金分潤的授權，老闆與授權 HR 也是 true）。
 */
export function homeViewerOf(input: {
  role: string | null | undefined;
  /** /me.canSeeGroupOverview；舊 API 沒有 → undefined。 */
  canSeeGroupOverview: boolean | null | undefined;
  summary: SummaryLoad;
}): HomeViewer | null {
  const { role, canSeeGroupOverview, summary } = input;
  if (role !== "hr_admin" && role !== "platform_admin") return "finance";
  // 只有 platform_admin 可能是 group：hr_admin 不論旗標怎麼說都是 hr（防舊 API／欄位錯置時把收入格露給 HR）。
  if (role !== "platform_admin") return "hr";
  if (typeof canSeeGroupOverview === "boolean") return canSeeGroupOverview ? "group" : "hr";
  const fromSummary = summary.data?.scope.groupFinancials;
  if (typeof fromSummary === "boolean") return fromSummary ? "group" : "hr";
  if (summary.loading) return null;
  return "group";
}

/** 明細頁讀首頁帶來的期間；不合法的值一律當沒帶。 */
export function readOverviewParams(search: string, thisYear: number): { year: number | null; month: number | null; companyId: string | null } {
  const q = new URLSearchParams(search);
  const year = Number(q.get("year"));
  const month = Number(q.get("month"));
  return {
    year: yearOptions(thisYear).includes(year) ? year : null,
    month: Number.isInteger(month) && month >= 1 && month <= 12 ? month : null,
    companyId: q.get("company") || null,
  };
}

type ScopeKey = keyof BossSummary["scope"];

/**
 * 款項大數字（最多 4 格，順序依版本固定，見 HomeViewer）。
 * 格子要不要畫：boss-summary 回來後看 scope（false＝這個角色沒權限 → 不畫）；還沒回來／失敗／舊 API → 看角色開不開得了那一頁。
 */
export function headlineTiles(input: {
  viewer: HomeViewer;
  summary: SummaryLoad;
  /** 選定期間的已收、已匯出；只有 group 版會用到（其他版本不打集團的 API）。 */
  money?: Load<PeriodMoney>;
  /** 待匯出，與期間無關；同樣只有 group 版用。 */
  pendingOut?: Load<PendingOut>;
  linkOn: LinkOn;
  /** group 版目前選的期間（連到款項往來用）。 */
  period?: { year: number; month: number | null };
}): HeadlineTile[] {
  const { viewer, summary, linkOn, period } = input;
  const s = summary.outdated || summary.error ? null : summary.data;
  const href = (path: string, gate = path) => (linkOn(gate) ? path : null);
  const visible = (key: ScopeKey, gate: string) => (s ? s.scope[key] !== false : linkOn(gate));
  const tile = (t: HeadlineTile): HeadlineTile => t;

  const { loading: moneyLoading = false, data: money = null } = input.money ?? {};
  // 連結不經 linkOn：看得到這幾格的人（group 版）一定開得了款項往來。
  const received = (): HeadlineTile => ({
    key: "received",
    label: "已收款",
    loading: moneyLoading && !money,
    stale: moneyLoading && !!money,
    value: fmtWan(money?.received),
    sub: money ? "未稅，不含關係企業" : null,
    title: money ? `${fmtMoney(money.received)} 元（實際入帳、未稅，不含關係企業往來）` : undefined,
    href: bossLinks.cashflow({ ...period, dir: "in", status: "received" }),
    tone: "normal",
  });

  const paidOut = (): HeadlineTile => ({
    key: "paidOut",
    label: "已匯出",
    loading: moneyLoading && !money,
    stale: moneyLoading && !!money,
    value: fmtWan(money?.paidOut),
    sub: !money ? null : money.paidOut !== 0 ? "代扣前，不含關係企業" : money.affiliatePaidOut !== 0 ? "只付過關係企業，未計入" : "尚無支出紀錄",
    title: money
      ? `${fmtMoney(money.paidOut)} 元（已匯款、代扣前，不含關係企業往來${money.affiliatePaidOut !== 0 ? ` ${fmtMoney(money.affiliatePaidOut)} 元` : ""}）`
      : undefined,
    href: bossLinks.cashflow({ ...period, dir: "out", status: "paid" }),
    tone: "normal",
  });

  // 不隨年度／月份變：現在還沒匯出的放款單。
  const pendingOut = (): HeadlineTile => {
    const p = input.pendingOut?.data ?? null;
    return {
      key: "pendingOut",
      label: "待匯出",
      loading: input.pendingOut?.loading ?? false,
      value: fmtWan(p ? p.approved.amount + p.pendingApproval.amount : null),
      sub: !p
        ? null
        : p.approved.count + p.pendingApproval.count === 0
          ? "目前沒有"
          : p.pendingApproval.count === 0
            ? `${fmtCount(p.approved.count)} 筆已核准，含關係企業`
            : `共 ${fmtCount(p.approved.count + p.pendingApproval.count)} 筆，${fmtCount(p.pendingApproval.count)} 筆待簽核，含關係企業`,
      title: p ? `已核准 ${fmtMoney(p.approved.amount)} 元、待簽核 ${fmtMoney(p.pendingApproval.amount)} 元（代扣前，含關係企業）` : undefined,
      href: bossLinks.cashflow({ dir: "out", status: "payable" }),
      tone: "normal",
    };
  };

  const monthDisbursements = (): HeadlineTile | null => {
    if (!visible("monthDisbursements", bossLinks.disbursements)) return null;
    const d = s?.monthDisbursements ?? null;
    return tile({
      key: "monthDisbursements",
      label: "本月放款支出",
      loading: summary.loading,
      value: fmtWan(d?.amount),
      sub: d ? `${fmtCount(d.count)} 筆已匯款` : null,
      href: href(bossLinks.disbursements),
      tone: "normal",
    });
  };

  const receivables = (): HeadlineTile | null => {
    if (!visible("receivables", bossLinks.receivables)) return null;
    const r = s?.receivables ?? null;
    return tile({
      key: "receivables",
      label: "未收款",
      loading: summary.loading,
      value: fmtWan(r?.unreceivedTotal),
      // 這格不隨首頁的年度／月份變，group 版要寫明「目前」。
      sub: !r ? null : viewer !== "group" ? `逾期 ${fmtCount(r.overdueCount)} 筆` : `${r.overdueCount > 0 ? `目前逾期 ${fmtCount(r.overdueCount)} 筆` : "目前沒有逾期"}，含關係企業`,
      title: r ? `${fmtMoney(r.unreceivedTotal)} 元` : undefined,
      href: href(bossLinks.receivables),
      ...(viewer === "group"
        ? { tone: "normal" as const, subTone: needsAttention(r?.overdueCount) ? ("danger" as const) : ("normal" as const) }
        : { tone: needsAttention(r?.overdueCount) ? ("attention" as const) : ("normal" as const) }),
    });
  };

  const layout: Record<HomeViewer, Array<() => HeadlineTile | null>> = {
    group: [received, receivables, pendingOut, paidOut],
    hr: [receivables],
    finance: [monthDisbursements, receivables],
  };
  return layout[viewer].map((build) => build()).filter((t): t is HeadlineTile => t !== null);
}

/* ------------------------------------------------------ 待處理事項 --- */

export interface TodoItem {
  key: "overdue" | "lawWatch" | "bonusRuns" | "lateReports" | "compliance" | "leave" | "disbursements" | "overCap" | "overtimeDrafts" | "anomalies" | "leaveExpiry";
  text: string;
  /** 文字後面的淡色補充，例如「10 張等你簽」。 */
  detail?: string;
  /** 滑鼠停留的完整說明。 */
  title?: string;
  /** 數字＋單位，例如「44 張」；沒有數字可講 → 空字串。 */
  count: string;
  href: string;
  /** quiet＝低調的提醒，不標色。 */
  tone: "danger" | "attention" | "quiet";
}

/** 輪到登入者自己簽的單。 */
export interface MyApprovals {
  /** 假單等申請單。 */
  requests: Load<number>;
  /** 放款單（GET /disbursements/pending-approvals，後端依關卡候選決定輪到誰）。 */
  disbursements: Load<{ count: number; amount: number }>;
  /** 員工端簽核頁開不開得了（後台那頁開不了時改連那裡）。 */
  essOpen: boolean;
}

/**
 * 「待處理事項」：只列數量 > 0、這個角色有權處理而且目標頁開得了的項目，先急後緩。
 *   • 看得到什麼由 boss-summary 依角色裁切（沒權限的欄位是 null），再用 linkOn 過濾；
 *   • 假單：HR 可處理全公司的，列總數並註明幾張輪到自己；其他角色只列輪到自己的，連到員工端簽核頁；
 *   • 放款單：一律只列輪到自己簽的（別人的關卡 HR 也不能代簽）；
 *   • 獎金批次、遲到說明只給老闆與平台管理員（summary.bossTodo）。
 * boss-summary 404（舊 API）時假單退回 pendingLeave。
 * oneCompany＝正在看單一公司：不分公司的筆數（獎金批次、輪到自己簽的單、加班另計）標「（全集團）」。
 */
export function todoItems(input: { summary: SummaryLoad; pendingLeave: Load<number>; linkOn: LinkOn; mine: MyApprovals; oneCompany?: boolean }): TodoItem[] {
  const { summary, pendingLeave, linkOn, mine } = input;
  const whole = input.oneCompany ? "（全集團）" : "";
  const s = summary.outdated ? null : summary.data;
  const items: TodoItem[] = [];
  /** href＝null：這個角色開不了，不列。 */
  const push = (href: string | null, n: number | null | undefined, item: Omit<TodoItem, "count" | "href"> & { unit: string }) => {
    if (!needsAttention(n) || href === null) return;
    const { unit, ...rest } = item;
    items.push({ ...rest, href, count: `${fmtCount(n)} ${unit}` });
  };
  const open = (path: string) => (linkOn(path) ? path : null);
  const openOrEss = (path: string) => open(path) ?? (mine.essOpen ? bossLinks.essApprovals : null);

  push(open(bossLinks.receivables), s?.receivables?.overdueCount, { key: "overdue", text: "逾期未收款", unit: "筆", tone: "danger" });
  const boss = s?.bossTodo;
  push(open(bossLinks.bonusRuns) ?? bossLinks.essApprovals, boss?.bonusRunsPendingApproval, { key: "bonusRuns", text: `獎金批次待你核准${whole}`, unit: "批", tone: "attention" });
  push(open(bossLinks.lateReports) ?? bossLinks.essApprovals, boss?.lateReportsPending, { key: "lateReports", text: "遲到說明待你決定", unit: "筆", tone: "attention" });

  const att = s?.attendance;
  const sheets = s && linkOn(bossLinks.attendanceSheets) ? bossLinks.attendanceAnomalies(s.period) : null;
  push(sheets, att?.compliance.total, { key: "compliance", text: "待確認（七休一、工時等）", unit: "筆", tone: "attention" });

  const companyLeave = summary.outdated ? pendingLeave.data : s?.approvals.leave;
  const myRequests = mine.requests.data ?? 0;
  if (needsAttention(companyLeave) && linkOn(bossLinks.leaveApprovals)) {
    // 筆數還沒回來或讀不到都是 0 → 不寫，免得說成「0 張等你簽」。
    const detail = myRequests > 0 ? { detail: `${fmtCount(myRequests)} 張等你簽${whole}` } : {};
    push(bossLinks.leaveApprovals, companyLeave, { key: "leave", text: "假單待簽核", ...detail, unit: "張", tone: "attention" });
  } else {
    push(openOrEss(bossLinks.leaveApprovals), myRequests, { key: "leave", text: `假單待你簽核${whole}`, unit: "張", tone: "attention" });
  }
  const disb = mine.disbursements.data;
  push(openOrEss(bossLinks.disbursementApprovals), disb?.count, {
    key: "disbursements",
    text: `放款單待你簽核${whole}${disb?.amount ? `・NT$ ${fmtWan(disb.amount)}` : ""}`,
    unit: "張",
    tone: "attention",
  });

  const ot = s?.overtime;
  push(sheets, ot?.overCapPeople, { key: "overCap", text: "待確認：加班達月上限", unit: "人", tone: "attention" });
  push(open(bossLinks.overtimeDrafts), ot?.draftCount, {
    key: "overtimeDrafts",
    text: `加班另計待發放${whole}${ot?.draftAmount ? `・NT$ ${fmtWan(ot.draftAmount)}` : ""}${ot?.draftMissingAmount ? `（${fmtCount(ot.draftMissingAmount)} 筆未填金額）` : ""}`,
    unit: "筆",
    tone: "attention",
  });
  push(sheets, att?.anomalies, { key: "anomalies", text: "出勤待確認", unit: "件", tone: "attention" });
  const expiry = s?.leaveExpiry;
  if (needsAttention(expiry?.expired)) {
    const detail = needsAttention(expiry?.upcoming) ? { detail: `另有 ${fmtCount(expiry?.upcoming)} 筆 30 天內到期` } : {};
    push(open(bossLinks.leaveExpiry), expiry?.expired, { key: "leaveExpiry", text: "特休已到期沒休完，待折現或處理", ...detail, unit: "筆", tone: "attention" });
  } else {
    push(open(bossLinks.leaveExpiry), expiry?.upcoming, { key: "leaveExpiry", text: "特休 30 天內到期還沒休完", unit: "筆", tone: "quiet" });
  }
  if (s?.lawWatchNotice && linkOn(bossLinks.lawWatch)) {
    items.push({ key: "lawWatch", text: lawWatchText(s.lawWatchNotice), title: s.lawWatchNotice, count: "", href: bossLinks.lawWatch, tone: "quiet" });
  }
  return items;
}

/**
 * 後端 lawWatchNotice（services/law-watch/health.ts）縮成一行：去掉句尾的說明（全文放滑鼠提示），
 * 停擺、已關閉、尚未執行過照原文；只有來源逾期時換成「法規檢查有 N 個來源逾期未檢查」。
 */
export function lawWatchText(notice: string): string {
  const short = notice.replace(/，(目前無法確認法規有沒有變動|請確認排程設定)$/, "");
  const only = /^(\d+) 個法規來源逾期未檢查$/.exec(short);
  return only ? `法規檢查有 ${only[1]} 個來源逾期未檢查` : short;
}

/**
 * 「待處理事項」是否有讀不到的部分：整支失敗，或有權限（scope true）的欄位卻是 null（子查詢失敗）。
 * 讀不到不代表沒事，畫面據此說明，不可以顯示成「目前沒有要處理的事」。
 */
export function todoDataIncomplete(input: { summary: SummaryLoad; pendingLeave: Load<number>; mine: MyApprovals }): boolean {
  const { summary, pendingLeave, mine } = input;
  if (summary.error || mine.requests.error || mine.disbursements.error) return true;
  if (summary.outdated) return !!pendingLeave.error;
  const s = summary.data;
  if (!s) return false;
  const sc = s.scope;
  return (
    (sc.receivables !== false && s.receivables == null) ||
    (sc.leaveApprovals && (s.approvals.leave === null || s.leaveExpiry === null)) ||
    (sc.attendance && s.attendance === null) ||
    (sc.overtime && (s.overtime === null || s.overtime.overCapPeople === null || s.overtime.draftCount === null)) ||
    (sc.isBoss === true && (!s.bossTodo || s.bossTodo.bonusRunsPendingApproval === null || s.bossTodo.lateReportsPending === null))
  );
}

/* ---------------------------------------------------------- 模組開關 --- */

/**
 * 首頁卡片連到的後台頁所屬分頁是否啟用（tenants.features.adminModules；分頁沒掛 module＝永遠啟用）。
 * 不看角色（角色另由 isAdminPathAllowed 判斷）；未知路徑、首頁 → true。
 */
export function homeLinkModuleEnabled(href: string, modules: AdminModulesConfig | null | undefined): boolean {
  const resolved = resolveAdminPath(href);
  if (resolved.route.exact || resolved.tab === null) return true;
  // module 可能掛在子分頁上（工作日誌、專屬 Email…），路由表已把 child 的 module 帶出來。
  return isModuleEnabled(modules, resolved.module);
}

/* -------------------------------------------- 下游頁面讀網址篩選（首頁帶過去的） --- */

/** `?period=YYYY-MM`；格式不對或沒帶 → null。 */
export function readPeriodParam(search: string): string | null {
  const v = new URLSearchParams(search).get("period");
  return v && PERIOD_RE.test(v) ? v : null;
}

/** `?name=1`／`true` → true。 */
export function readFlagParam(search: string, name: string): boolean {
  const v = new URLSearchParams(search).get(name);
  return v === "1" || v === "true";
}

/** `?name=` 屬於 allowed 之一才回傳，否則 null。 */
export function readEnumParam<T extends string>(search: string, name: string, allowed: readonly T[]): T | null {
  const v = new URLSearchParams(search).get(name);
  return v && (allowed as readonly string[]).includes(v) ? (v as T) : null;
}
