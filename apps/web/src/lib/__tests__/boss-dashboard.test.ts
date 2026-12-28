import { describe, it, expect } from "vitest";
import {
  bossLinks,
  fmtCount,
  fmtPct1,
  fmtWan,
  headlineTiles,
  homeLinkModuleEnabled,
  homeViewerOf,
  lawWatchText,
  readOverviewParams,
  GROUP_OVERVIEW_ANCHOR,
  needsAttention,
  readEnumParam,
  readFlagParam,
  readPeriodParam,
  todoDataIncomplete,
  todoItems,
  type Load,
  type MyApprovals,
  type SummaryLoad,
} from "../boss-dashboard";
import { isAdminPathAllowed, roleNavOf } from "../admin-nav";
import type { BossSummary } from "../dashboard-api";
import type { PendingOut, PeriodMoney } from "../group-status";

// ⚠️ 數字、名稱都是明顯的假值（repo 是公開的）。

const HR_LINK = (href: string) => isAdminPathAllowed({ pathname: href, roleNav: roleNavOf("hr_admin", null), modules: null });
const ACC_LINK = (href: string) => isAdminPathAllowed({ pathname: href, roleNav: roleNavOf("accountant", null), modules: null });

const done = <T,>(data: T): Load<T> => ({ loading: false, error: null, data });
const loading = <T,>(): Load<T> => ({ loading: true, error: null, data: null });
const failed = <T,>(): Load<T> => ({ loading: false, error: "boom", data: null });
const NONE: Load<number> = { loading: false, error: null, data: null };
const mineOf = (requests = 0, disbursements = 0, amount = 0, essOpen = true): MyApprovals => ({ requests: done(requests), disbursements: done({ count: disbursements, amount }), essOpen });
const MINE = mineOf();

function hrSummary(extra: Partial<BossSummary> = {}): BossSummary {
  return {
    period: "2026-10",
    today: "2026-10-25",
    scope: {
      leaveApprovals: true,
      disbursementApprovals: true,
      attendance: true,
      overtime: true,
      people: true,
      receivables: true,
      monthDisbursements: false,
    },
    approvals: { leave: 44, disbursements: 3, disbursementAmount: 123_456, total: 47 },
    attendance: {
      sheetCount: 20,
      anomalies: 27,
      anomalySheets: 9,
      compliance: { total: 3, sevenDayRule: 1, regularLeaveWork: 0, dailyOver12h: 2, monthlyOtOver46h: 0 },
    },
    overtime: { overCapPeople: 1, draftCount: 2, draftAmount: 12_000, draftMissingAmount: 0, latestDraftPeriod: "2026-09" },
    people: { active: 38, hires: 2, exits: 1 },
    receivables: { unreceivedTotal: 2_500_000, overdueCount: 4 },
    monthDisbursements: null,
    ...extra,
  };
}

function accSummary(extra: Partial<BossSummary> = {}): BossSummary {
  return hrSummary({
    scope: {
      leaveApprovals: false,
      disbursementApprovals: true,
      attendance: true,
      overtime: false,
      people: false,
      receivables: true,
      monthDisbursements: true,
    },
    approvals: { leave: null, disbursements: 3, disbursementAmount: 50_000, total: 3 },
    overtime: null,
    people: null,
    monthDisbursements: { count: 6, amount: 880_000 },
    ...extra,
  });
}

const MONEY: PeriodMoney = { received: 12_345_678, paidOut: 4_000_000, affiliatePaidOut: 0, qualityIssues: 0 };
const PENDING: PendingOut = { approved: { count: 2, amount: 300_000 }, pendingApproval: { count: 1, amount: 50_000 } };

const s = (data: BossSummary): SummaryLoad => done(data);

describe("格式", () => {
  it("fmtWan：滿一萬用萬（一位小數、千分位），未滿到元，null →「—」", () => {
    expect(fmtWan(null)).toBe("—");
    expect(fmtWan(undefined)).toBe("—");
    expect(fmtWan(Number.NaN)).toBe("—");
    expect(fmtWan(0)).toBe("0");
    expect(fmtWan(-0.4)).toBe("0");
    expect(fmtWan(9_999)).toBe("9,999");
    expect(fmtWan(10_000)).toBe("1 萬");
    expect(fmtWan(123_456)).toBe("12.3 萬");
    expect(fmtWan(-250_000)).toBe("-25 萬");
    expect(fmtWan(123_456_789)).toBe("12,345.7 萬");
  });

  it("fmtCount／fmtPct1／needsAttention", () => {
    expect(fmtCount(null)).toBe("—");
    expect(fmtCount(1234)).toBe("1,234");
    expect(fmtPct1(null)).toBe("—");
    expect(fmtPct1(33.333)).toBe("33.3%");
    expect(needsAttention(0)).toBe(false);
    expect(needsAttention(null)).toBe(false);
    expect(needsAttention(2)).toBe(true);
  });
});

describe("頂部大數字 headlineTiles", () => {
  const groupTiles = (summary: SummaryLoad, money: Load<PeriodMoney> = done(MONEY), pendingOut: Load<PendingOut> = done(PENDING)) =>
    headlineTiles({ viewer: "group", summary, money, pendingOut, linkOn: HR_LINK, period: { year: 2026, month: 10 } });

  it("平台管理員：已收款／未收款／待匯出／已匯出，各自帶期間連到明細", () => {
    const tiles = groupTiles(s(hrSummary()));
    expect(tiles.map((t) => t.key)).toEqual(["received", "receivables", "pendingOut", "paidOut"]);
    const [received, recv, pendingOut, paidOut] = tiles;
    expect(received).toMatchObject({ value: "1,234.6 萬", sub: "未稅，不含關係企業", href: "/admin/cashflow?year=2026&month=10&dir=in&status=received" });
    expect(received.title).toContain("12,345,678 元");
    expect(paidOut).toMatchObject({ value: "400 萬", sub: "代扣前，不含關係企業", href: "/admin/cashflow?year=2026&month=10&dir=out&status=paid" });
    expect(recv).toMatchObject({ value: "250 萬", sub: "目前逾期 4 筆，含關係企業", subTone: "danger", tone: "normal", href: bossLinks.receivables });
    expect(pendingOut).toMatchObject({ value: "35 萬", sub: "共 3 筆，1 筆待簽核，含關係企業", href: "/admin/cashflow?dir=out&status=payable" });
    // 只有逾期會標色
    expect(tiles.every((t) => t.tone === "normal")).toBe(true);
  });

  it("平台管理員：支出 0 寫「尚無支出紀錄」、不出現毛利率；沒有逾期、沒有待匯出照實寫", () => {
    const none = { count: 0, amount: 0 };
    const tiles = groupTiles(
      s(hrSummary({ receivables: { unreceivedTotal: 0, overdueCount: 0 } })),
      done({ ...MONEY, received: 10, paidOut: 0 }),
      done({ approved: none, pendingApproval: none }),
    );
    expect(tiles.map((t) => [t.value, t.sub])).toEqual([
      ["10", "未稅，不含關係企業"],
      ["0", "目前沒有逾期，含關係企業"],
      ["0", "目前沒有"],
      ["0", "尚無支出紀錄"],
    ]);
    expect(tiles[1].subTone).toBe("normal");
    expect(JSON.stringify(tiles)).not.toMatch(/毛利|100/);
  });

  it("平台管理員：某塊讀不到只有那格「—」，不會變成 0", () => {
    const none = { loading: false, error: null, data: null };
    const values = (...args: Parameters<typeof groupTiles>) => groupTiles(...args).map((t) => t.value);
    expect(values(s(hrSummary()), none)).toEqual(["—", "250 萬", "35 萬", "—"]);
    expect(values(s(hrSummary()), done(MONEY), none)).toEqual(["1,234.6 萬", "250 萬", "—", "400 萬"]);
    expect(values(failed())).toEqual(["1,234.6 萬", "—", "35 萬", "400 萬"]);
    expect(values(s(hrSummary()), failed(), failed())).toEqual(["—", "250 萬", "—", "—"]);
  });

  it("平台管理員：只付過關係企業時不說「尚無支出紀錄」", () => {
    const paid = groupTiles(s(hrSummary()), done({ ...MONEY, paidOut: 0, affiliatePaidOut: 20_000 }))[3];
    expect(paid).toMatchObject({ value: "0", sub: "只付過關係企業，未計入" });
    expect(paid.title).toContain("20,000 元");
  });

  it("平台管理員：換期間時留著上一份數字並標成淡化，不退回骨架", () => {
    const tiles = groupTiles(s(hrSummary()), { loading: true, error: null, data: MONEY });
    // 待匯出與期間無關，不跟著淡化
    expect(tiles[2].stale).toBeUndefined();
    expect(tiles[0]).toMatchObject({ loading: false, stale: true, value: "1,234.6 萬" });
    expect(groupTiles(loading(), loading(), loading()).every((t) => t.loading)).toBe(true);
  });

  it("會計：本月放款支出、未收款；scope 關掉的格子不畫", () => {
    const tiles = headlineTiles({ viewer: "finance", summary: s(accSummary()), linkOn: ACC_LINK });
    expect(tiles.map((t) => t.key)).toEqual(["monthDisbursements", "receivables"]);
    expect(tiles[0]).toMatchObject({ label: "本月放款支出", value: "88 萬", sub: "6 筆已匯款", href: bossLinks.disbursements });
    const noRecv = accSummary({ scope: { ...accSummary().scope, receivables: false }, receivables: null });
    expect(headlineTiles({ viewer: "finance", summary: s(noRecv), linkOn: ACC_LINK }).map((t) => t.key)).toEqual(["monthDisbursements"]);
  });

  it("一般 HR：只有未收款（沒有收入、匯出）；載入中是骨架，讀不到是「—」", () => {
    const hr = (summary: SummaryLoad) => headlineTiles({ viewer: "hr", summary, linkOn: HR_LINK });
    expect(hr(s(hrSummary()))).toMatchObject([{ key: "receivables", value: "250 萬", sub: "逾期 4 筆" }]);
    expect(hr(loading())).toMatchObject([{ key: "receivables", loading: true }]);
    const { receivables: _r, ...scope } = hrSummary().scope;
    const outdated: SummaryLoad = { loading: false, error: null, data: null, outdated: true };
    for (const bad of [failed<BossSummary>(), outdated, s(hrSummary({ receivables: null })), s(hrSummary({ scope, receivables: undefined }))]) {
      expect(hr(bad)).toMatchObject([{ value: "—", sub: null }]);
    }
  });
});

describe("待處理事項 todoItems", () => {
  it("HR：只列 > 0 的項目、先急後緩，合規警示彙總成一行", () => {
    const items = todoItems({ summary: s(hrSummary()), pendingLeave: NONE, linkOn: HR_LINK, mine: mineOf(10, 2, 123_456) });
    expect(items.map((i) => [i.key, i.count])).toEqual([
      ["overdue", "4 筆"],
      ["compliance", "3 筆"],
      ["leave", "44 張"],
      ["disbursements", "2 張"],
      ["overCap", "1 人"],
      ["overtimeDrafts", "2 筆"],
      ["anomalies", "27 件"],
    ]);
    expect(items[0]).toMatchObject({ text: "逾期未收款", tone: "danger", href: bossLinks.receivables });
    expect(items[1]).toMatchObject({ tone: "attention", href: bossLinks.attendanceAnomalies("2026-10") });
    expect(items[2]).toMatchObject({ text: "假單待簽核", detail: "10 張等你簽", href: bossLinks.leaveApprovals });
    expect(items.find((i) => i.key === "overtimeDrafts")).toMatchObject({ text: "加班另計待發放・NT$ 1.2 萬", href: bossLinks.overtimeDrafts });
    expect(items.find((i) => i.key === "disbursements")?.text).toBe("放款單待你簽核・NT$ 12.3 萬");
  });

  it("看單一公司時，不分公司的筆數標「（全集團）」；沒選公司不標", () => {
    const of = (oneCompany: boolean) =>
      todoItems({ summary: s(hrSummary()), pendingLeave: NONE, linkOn: HR_LINK, mine: mineOf(10, 2, 123_456), oneCompany });
    const marked = of(true).filter((i) => `${i.text}${i.detail ?? ""}`.includes("（全集團）")).map((i) => i.key);
    expect(marked).toContain("disbursements");
    expect(marked).toContain("leave");
    expect(marked).not.toContain("overdue");
    expect(JSON.stringify(of(false))).not.toContain("全集團");
  });

  it("全部為 0 → 空清單（畫面顯示「目前沒有要處理的事」）", () => {
    const zero = hrSummary({
      approvals: { leave: 0, disbursements: 0, disbursementAmount: 0, total: 0 },
      attendance: { sheetCount: 3, anomalies: 0, anomalySheets: 0, compliance: { total: 0, sevenDayRule: 0, regularLeaveWork: 0, dailyOver12h: 0, monthlyOtOver46h: 0 } },
      overtime: { overCapPeople: 0, draftCount: 0, draftAmount: 0, draftMissingAmount: 0, latestDraftPeriod: null },
      receivables: { unreceivedTotal: 0, overdueCount: 0 },
    });
    expect(todoItems({ summary: s(zero), pendingLeave: NONE, linkOn: HR_LINK, mine: MINE })).toEqual([]);
  });

  it("會計：沒有全公司假單、加班另計；只列輪到自己簽的假單（連審核中心）與放款單；開不了的頁不列", () => {
    const acc = (mine: MyApprovals, linkOn = ACC_LINK) => todoItems({ summary: s(accSummary()), pendingLeave: NONE, linkOn, mine });
    expect(acc(MINE).map((i) => i.key)).toEqual(["overdue", "compliance", "anomalies"]);
    const items = acc(mineOf(2, 1, 50_000));
    expect(items.map((i) => i.key)).toEqual(["overdue", "compliance", "leave", "disbursements", "anomalies"]);
    expect(items[2]).toMatchObject({ text: "假單待你簽核", count: "2 張", href: bossLinks.leaveApprovals });
    expect(items[3]).toMatchObject({ text: "放款單待你簽核・NT$ 5 萬", count: "1 張", href: bossLinks.disbursementApprovals });
    // 後台頁開不了 → 改連員工端簽核頁；員工端也沒開 → 不列
    expect(acc(mineOf(2, 1), () => false).map((i) => i.href)).toEqual([bossLinks.essApprovals, bossLinks.essApprovals]);
    expect(acc(mineOf(2, 1, 0, false), () => false)).toEqual([]);
  });

  it("別人關卡的放款單不列：全公司有 3 張待簽、輪到自己 0 張", () => {
    expect(hrSummary().approvals.disbursements).toBe(3);
    expect(todoItems({ summary: s(hrSummary()), pendingLeave: NONE, linkOn: HR_LINK, mine: MINE }).some((i) => i.key === "disbursements")).toBe(false);
  });

  it("彙總讀不到時，輪到自己簽的照列，並標為不完整；自己那份讀不到也標", () => {
    const list = todoItems({ summary: failed(), pendingLeave: NONE, linkOn: HR_LINK, mine: mineOf(2, 1) });
    expect(list.map((i) => i.key)).toEqual(["leave", "disbursements"]);
    expect(todoDataIncomplete({ summary: failed(), pendingLeave: NONE, mine: MINE })).toBe(true);
    expect(todoDataIncomplete({ summary: s(hrSummary()), pendingLeave: NONE, mine: { ...MINE, disbursements: failed() } })).toBe(true);
    expect(todoDataIncomplete({ summary: s(accSummary()), pendingLeave: NONE, mine: { ...MINE, requests: failed() } })).toBe(true);
  });

  it("加班另計有未填金額 → 一併註明；載入中／錯誤 → 空清單", () => {
    const sum = hrSummary({ overtime: { overCapPeople: 0, draftCount: 2, draftAmount: 0, draftMissingAmount: 2, latestDraftPeriod: "2026-09" } });
    expect(todoItems({ summary: s(sum), pendingLeave: NONE, linkOn: HR_LINK, mine: MINE }).find((i) => i.key === "overtimeDrafts")?.text).toBe("加班另計待發放（2 筆未填金額）");
    expect(todoItems({ summary: loading(), pendingLeave: NONE, linkOn: HR_LINK, mine: MINE })).toEqual([]);
    expect(todoItems({ summary: failed(), pendingLeave: NONE, linkOn: HR_LINK, mine: MINE })).toEqual([]);
  });

  it("todoDataIncomplete：有權限的清單欄位為 null 才算不完整（清單空時改顯示「部分資料讀不到」）", () => {
    expect(todoDataIncomplete({ summary: s(hrSummary()), pendingLeave: NONE, mine: MINE })).toBe(false);
    expect(todoDataIncomplete({ summary: s(hrSummary({ attendance: null })), pendingLeave: NONE, mine: MINE })).toBe(true);
    expect(
      todoDataIncomplete({ summary: s(hrSummary({ overtime: { overCapPeople: 0, draftCount: null, draftAmount: null, draftMissingAmount: null, latestDraftPeriod: null } })), pendingLeave: NONE, mine: MINE }),
    ).toBe(true);
    expect(todoDataIncomplete({ summary: s(hrSummary({ approvals: { leave: null, disbursements: 0, disbursementAmount: 0, total: 0 } })), pendingLeave: NONE, mine: MINE })).toBe(true);
    // 會計沒權限的欄位本來就是 null → 不算
    expect(todoDataIncomplete({ summary: s(accSummary()), pendingLeave: NONE, mine: MINE })).toBe(false);
    // 逾期未收款讀不到
    expect(todoDataIncomplete({ summary: s(hrSummary({ receivables: null })), pendingLeave: NONE, mine: MINE })).toBe(true);
    // 載入中、舊 API
    expect(todoDataIncomplete({ summary: loading(), pendingLeave: NONE, mine: MINE })).toBe(false);
    const outdated: SummaryLoad = { loading: false, error: null, data: null, outdated: true };
    expect(todoDataIncomplete({ summary: outdated, pendingLeave: failed(), mine: MINE })).toBe(true);
    expect(todoDataIncomplete({ summary: outdated, pendingLeave: done(0), mine: MINE })).toBe(false);
  });

  it("舊 API（404）→ 只剩假單", () => {
    const outdated: SummaryLoad = { loading: false, error: null, data: null, outdated: true };
    expect(todoItems({ summary: outdated, pendingLeave: done(5), linkOn: HR_LINK, mine: MINE }).map((i) => [i.key, i.count])).toEqual([["leave", "5 張"]]);
    expect(todoItems({ summary: outdated, pendingLeave: done(0), linkOn: HR_LINK, mine: MINE })).toEqual([]);
  });
});

describe("平台管理員的待辦清單", () => {
  const items = (summary: BossSummary, myPendingApprovals = 10) => todoItems({ summary: s(summary), pendingLeave: NONE, linkOn: HR_LINK, mine: mineOf(myPendingApprovals) });

  it("逾期未收款排第一；全公司待簽與輪到我簽分開寫；0 張不寫", () => {
    const list = items(hrSummary());
    expect(list[0]).toMatchObject({ key: "overdue", text: "逾期未收款", count: "4 筆", href: bossLinks.receivables, tone: "danger" });
    expect(list.find((i) => i.key === "leave")).toMatchObject({ count: "44 張", detail: "10 張等你簽" });
    expect(items(hrSummary(), 0).find((i) => i.key === "leave")).not.toHaveProperty("detail");
    expect(items(hrSummary({ receivables: { unreceivedTotal: 9, overdueCount: 0 } })).some((i) => i.key === "overdue")).toBe(false);
  });

  it("法規檢查提醒是最後一行、不標色、連到法規更新；停擺與關閉照實寫", () => {
    const notice = "2 個法規來源逾期未檢查，請確認排程設定";
    expect(items(hrSummary({ lawWatchNotice: notice })).at(-1)).toEqual({
      key: "lawWatch",
      text: "法規檢查有 2 個來源逾期未檢查",
      title: notice,
      count: "",
      href: "/admin/law-tracking?view=updates",
      tone: "quiet",
    });
    expect(items(hrSummary({ lawWatchNotice: null })).some((i) => i.key === "lawWatch")).toBe(false);
    expect(lawWatchText("法規檢查已關閉，目前無法確認法規有沒有變動")).toBe("法規檢查已關閉");
    expect(lawWatchText("法規檢查已停擺 9 天")).toBe("法規檢查已停擺 9 天");
  });
});

describe("依身分分版（2026-10-26：老闆／一般 HR／會計／平台管理員）", () => {
  const withScope = (sum: BossSummary, extra: Partial<BossSummary["scope"]>, rest: Partial<BossSummary> = {}): BossSummary => ({
    ...sum,
    scope: { ...sum.scope, ...extra },
    ...rest,
  });
  const bossSum = withScope(hrSummary(), { groupFinancials: true, isBoss: true }, { bossTodo: { bonusRunsPendingApproval: 2, lateReportsPending: 4 } });
  const plainHrSum = withScope(hrSummary(), { groupFinancials: false, isBoss: false }, { bossTodo: null });
  const platformSum = withScope(hrSummary(), { groupFinancials: true, isBoss: false }, { bossTodo: null });
  const accountantSum = withScope(accSummary(), { groupFinancials: false, isBoss: false }, { bossTodo: null });
  const PLATFORM_LINK = (href: string) => isAdminPathAllowed({ pathname: href, roleNav: roleNavOf("platform_admin", null), modules: null });

  it("homeViewerOf（2026-10-27 只有平台管理員）：platform_admin 看 /me.canSeeGroupOverview，其次 boss-summary scope；都不知道 → null；舊 API／失敗退回 platform_admin＝group；hr_admin 一律 hr；會計一律 finance", () => {
    // platform_admin
    expect(homeViewerOf({ role: "platform_admin", canSeeGroupOverview: true, summary: loading() })).toBe("group");
    expect(homeViewerOf({ role: "platform_admin", canSeeGroupOverview: false, summary: s(platformSum) })).toBe("hr"); // 例如離職
    expect(homeViewerOf({ role: "platform_admin", canSeeGroupOverview: undefined, summary: s(platformSum) })).toBe("group");
    expect(homeViewerOf({ role: "platform_admin", canSeeGroupOverview: undefined, summary: s(plainHrSum) })).toBe("hr");
    expect(homeViewerOf({ role: "platform_admin", canSeeGroupOverview: undefined, summary: loading() })).toBeNull();
    const outdated: SummaryLoad = { loading: false, error: null, data: null, outdated: true };
    expect(homeViewerOf({ role: "platform_admin", canSeeGroupOverview: undefined, summary: outdated })).toBe("group");
    expect(homeViewerOf({ role: "platform_admin", canSeeGroupOverview: undefined, summary: failed() })).toBe("group");
    // hr_admin（含老闆、被授權看集團財務的 HR）：不論旗標／scope 怎麼說都是 hr——收入格與集團總覽區塊不露
    expect(homeViewerOf({ role: "hr_admin", canSeeGroupOverview: true, summary: s(bossSum) })).toBe("hr");
    expect(homeViewerOf({ role: "hr_admin", canSeeGroupOverview: undefined, summary: s(bossSum) })).toBe("hr");
    expect(homeViewerOf({ role: "hr_admin", canSeeGroupOverview: undefined, summary: loading() })).toBe("hr");
    expect(homeViewerOf({ role: "hr_admin", canSeeGroupOverview: undefined, summary: outdated })).toBe("hr");
    expect(homeViewerOf({ role: "hr_admin", canSeeGroupOverview: undefined, summary: failed() })).toBe("hr");
    // 會計
    expect(homeViewerOf({ role: "accountant", canSeeGroupOverview: undefined, summary: loading() })).toBe("finance");
    expect(homeViewerOf({ role: "accountant", canSeeGroupOverview: true, summary: s(accountantSum) })).toBe("finance");
  });

  it("集團明細、款項往來的連結帶首頁選的期間；舊錨點 id 不變", () => {
    expect(GROUP_OVERVIEW_ANCHOR).toBe("group-overview");
    expect(bossLinks.groupOverview({ year: 2026, month: null })).toBe("/admin/group-overview?year=2026");
    expect(bossLinks.groupOverview({ year: 2026, month: 3, companyId: "c1" })).toBe("/admin/group-overview?year=2026&month=3&company=c1");
    expect(bossLinks.cashflow()).toBe("/admin/cashflow");
  });

  it("老闆專屬：緊接在逾期未收款後面的是獎金批次待核准、遲到說明待決定", () => {
    const items = todoItems({ summary: s(bossSum), pendingLeave: NONE, linkOn: HR_LINK, mine: MINE });
    expect(items.map((i) => [i.key, i.count])).toEqual([
      ["overdue", "4 筆"],
      ["bonusRuns", "2 批"],
      ["lateReports", "4 筆"],
      ["compliance", "3 筆"],
      ["leave", "44 張"],
      ["overCap", "1 人"],
      ["overtimeDrafts", "2 筆"],
      ["anomalies", "27 件"],
    ]);
    expect(items[1]).toMatchObject({ text: "獎金批次待你核准", href: bossLinks.bonusRuns });
    expect(items[2]).toMatchObject({ text: "遲到說明待你決定", href: bossLinks.lateReports });
    expect(todoDataIncomplete({ summary: s(bossSum), pendingLeave: NONE, mine: MINE })).toBe(false);
  });

  it("老闆專屬待辦：後台頁開不了 → 改連 ESS 簽核頁（照樣列出）；數量 0 不列", () => {
    const items = todoItems({ summary: s(bossSum), pendingLeave: NONE, linkOn: () => false, mine: MINE });
    expect(items.map((i) => [i.key, i.href])).toEqual([
      ["bonusRuns", bossLinks.essApprovals],
      ["lateReports", bossLinks.essApprovals],
    ]);
    const zero = { ...bossSum, bossTodo: { bonusRunsPendingApproval: 0, lateReportsPending: 0 } };
    expect(todoItems({ summary: s(zero), pendingLeave: NONE, linkOn: HR_LINK, mine: MINE }).some((i) => i.key === "bonusRuns" || i.key === "lateReports")).toBe(false);
  });

  it("特休到期：已到期的標色、即將到期當補充；只有即將到期時低調列出；0 筆不列；讀不到算不完整", () => {
    const find = (leaveExpiry: { expired: number; upcoming: number } | null) =>
      todoItems({ summary: s({ ...bossSum, leaveExpiry }), pendingLeave: NONE, linkOn: () => true, mine: MINE }).find((i) => i.key === "leaveExpiry");
    expect(find({ expired: 2, upcoming: 1 })).toMatchObject({ count: "2 筆", tone: "attention", detail: "另有 1 筆 30 天內到期", href: "/admin/leave-balances?tab=expiry" });
    expect(find({ expired: 0, upcoming: 1 })).toMatchObject({ count: "1 筆", tone: "quiet" });
    expect(find({ expired: 0, upcoming: 0 })).toBeUndefined();
    expect(todoDataIncomplete({ summary: s({ ...bossSum, leaveExpiry: null }), pendingLeave: NONE, mine: MINE })).toBe(true);
  });

  it("老闆專屬待辦降級：某個數字 null → 那項不列、其他照列，清單標為不完整；bossTodo 整個 null 也算不完整", () => {
    const half = { ...bossSum, bossTodo: { bonusRunsPendingApproval: null, lateReportsPending: 4 } };
    const items = todoItems({ summary: s(half), pendingLeave: NONE, linkOn: HR_LINK, mine: MINE });
    expect(items.map((i) => i.key)).not.toContain("bonusRuns");
    expect(items[1]?.key).toBe("lateReports");
    expect(todoDataIncomplete({ summary: s(half), pendingLeave: NONE, mine: MINE })).toBe(true);
    expect(todoDataIncomplete({ summary: s({ ...bossSum, bossTodo: null }), pendingLeave: NONE, mine: MINE })).toBe(true);
    // 不是老闆：bossTodo null 是正常的
    expect(todoDataIncomplete({ summary: s(plainHrSum), pendingLeave: NONE, mine: MINE })).toBe(false);
  });

  it("一般 HR、會計的清單沒有老闆專屬項", () => {
    for (const [sum, linkOn] of [[plainHrSum, HR_LINK], [accountantSum, ACC_LINK]] as const) {
      const keys = todoItems({ summary: s(sum), pendingLeave: NONE, linkOn, mine: MINE }).map((i) => i.key);
      expect(keys).not.toContain("bonusRuns");
      expect(keys).not.toContain("lateReports");
    }
  });

  it("平台管理員但 bossTodo 沒給 → 沒有老闆專屬待辦", () => {
    const items = todoItems({ summary: s(platformSum), pendingLeave: NONE, linkOn: PLATFORM_LINK, mine: MINE });
    expect(items.some((i) => i.key === "bonusRuns" || i.key === "lateReports")).toBe(false);
  });
});

describe("模組開關", () => {
  it("homeLinkModuleEnabled：分頁掛了 module 的要啟用才 true；沒掛 module 的永遠 true", () => {
    expect(homeLinkModuleEnabled("/admin/attendance-statements?period=2026-10&anomaly=1", {})).toBe(true);
    expect(homeLinkModuleEnabled("/admin/approvals?status=pending", null)).toBe(true);
    expect(homeLinkModuleEnabled("/admin/attendance-settlement", {})).toBe(false);
    expect(homeLinkModuleEnabled("/admin/attendance-settlement", { attendanceSettlement: true })).toBe(true);
    expect(homeLinkModuleEnabled("/admin", {})).toBe(true);
  });
});

describe("下鑽連結與下游頁讀網址", () => {
  it("bossLinks 帶篩選", () => {
    expect(bossLinks.attendanceAnomalies("2026-10")).toBe("/admin/attendance-statements?period=2026-10&anomaly=1");
    expect(bossLinks.overtimeDrafts).toBe("/admin/expenses?section=overtime&status=draft&all=1");
    expect(bossLinks.leaveApprovals).toBe("/admin/approvals?status=pending");
    expect(bossLinks.disbursementApprovals).toBe("/admin/disbursements/approvals");
  });

  it("readOverviewParams：不合法的年月當沒帶", () => {
    expect(readOverviewParams("year=2025&month=3&company=c1", 2026)).toEqual({ year: 2025, month: 3, companyId: "c1" });
    expect(readOverviewParams("year=1800&month=13", 2026)).toEqual({ year: null, month: null, companyId: null });
    expect(readOverviewParams("", 2026)).toEqual({ year: null, month: null, companyId: null });
  });

  it("readPeriodParam／readFlagParam／readEnumParam 擋掉格式不對的值", () => {
    expect(readPeriodParam("?period=2026-10&anomaly=1")).toBe("2026-10");
    expect(readPeriodParam("?period=2026-13")).toBeNull();
    expect(readPeriodParam("")).toBeNull();
    expect(readFlagParam("?anomaly=1", "anomaly")).toBe(true);
    expect(readFlagParam("?anomaly=true", "anomaly")).toBe(true);
    expect(readFlagParam("?anomaly=0", "anomaly")).toBe(false);
    expect(readEnumParam("?status=draft", "status", ["draft", "paid", "all"] as const)).toBe("draft");
    expect(readEnumParam("?status=hack", "status", ["draft", "paid", "all"] as const)).toBeNull();
  });
});
