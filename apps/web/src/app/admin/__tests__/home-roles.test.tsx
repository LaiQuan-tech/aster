import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/admin-api";
import type { Load, SummaryLoad } from "@/lib/boss-dashboard";
import type { BossSummary } from "@/lib/dashboard-api";
import type { EssState } from "@/lib/ess-state";

// 各角色進後台看到的待處理事項、區塊、側欄（整頁含 AdminShell／AdminGate）。資料都是假的（repo 是公開的）。
const done = <T,>(data: T): Load<T> => ({ loading: false, error: null, data });
const failed = { loading: false, error: "boom", data: null };

const h = vi.hoisted(() => ({
  path: "/admin",
  state: {} as Partial<EssState>,
  summary: {} as unknown,
  mine: { requests: 0, disbursements: 0 },
  mineFails: false,
  company: "範例工程顧問" as string | null,
  overviewOn: [] as boolean[],
  attendanceOn: [] as boolean[],
}));

vi.mock("next/navigation", () => ({
  usePathname: () => h.path,
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/AuthGate", () => ({ AuthGate: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/lib/ess-state", async (original) => ({
  ...(await original<typeof import("@/lib/ess-state")>()),
  useEssState: () => h.state,
  peekMeCached: () => h.state.me ?? null,
}));
// 靜態渲染不跑 effect，公司名冊不會載入 → 直接給「名冊已就緒、沒有選公司」。
vi.mock("@/lib/company-scope", async (original) => ({
  ...(await original<typeof import("@/lib/company-scope")>()),
  useCompanyScope: () => ({ companyId: null, companies: [], ready: true }),
}));
vi.mock("../_home-data", () => ({
  useSummary: () => h.summary,
  useOverview: (on: boolean, period: unknown) => {
    h.overviewOn.push(on);
    const status = { today: "2026-03-10", multiCompany: false, projects: { active: 2, attention: [] }, attendance: null, payroll: { latest: null, previous: null }, recent: [] };
    return { period, setPeriod: () => {}, money: done({ received: 1, paidOut: 1, affiliatePaidOut: 0, qualityIssues: 0 }), pendingOut: done(null), status: done(status) };
  },
  useTodayAttendance: (on: boolean) => {
    h.attendanceOn.push(on);
    return done({ dayOff: null, expected: 9, arrived: 8, onLeave: 0, late: 0, absent: 1, notYet: 0, holidayWork: 0 });
  },
  useTodoSources: () => ({
    mine: { requests: done(h.mine.requests), disbursements: h.mineFails ? failed : done({ count: h.mine.disbursements, amount: 0 }), essOpen: true },
    pendingLeave: done(null),
    loading: false,
  }),
  useCompanyName: () => done(h.company),
}));

const { AdminGate } = await import("@/components/AdminGate");
const { AdminShell } = await import("@/components/AdminShell");
const { default: Home } = await import("../page");
const { default: GroupOverview } = await import("../group-overview/page");

type Who = "platform" | "boss" | "hr" | "accountant" | "manager";
const ROLE: Record<Who, string> = { platform: "platform_admin", boss: "hr_admin", hr: "hr_admin", accountant: "accountant", manager: "employee" };

function summaryFor(who: Who, n: number): SummaryLoad {
  const hr = who !== "accountant";
  const boss = who === "platform" || who === "boss";
  const data: BossSummary = {
    period: "2026-03",
    today: "2026-03-10",
    scope: { leaveApprovals: hr, disbursementApprovals: true, attendance: true, overtime: hr, people: hr, receivables: true, monthDisbursements: !hr, groupFinancials: who === "platform", isBoss: boss },
    approvals: { leave: hr ? n : null, disbursements: n, disbursementAmount: n, total: n },
    attendance: { sheetCount: 1, anomalies: n, anomalySheets: n, compliance: { total: n, sevenDayRule: n, regularLeaveWork: 0, dailyOver12h: 0, monthlyOtOver46h: 0 } },
    overtime: hr ? { overCapPeople: n, draftCount: n, draftAmount: 0, draftMissingAmount: 0, latestDraftPeriod: null } : null,
    people: hr ? { active: 9, hires: 0, exits: 0 } : null,
    receivables: { unreceivedTotal: n, overdueCount: n },
    monthDisbursements: hr ? null : { count: n, amount: n },
    bossTodo: boss ? { bonusRunsPendingApproval: n, lateReportsPending: n } : null,
    lawWatchNotice: hr && n > 0 ? "2 個法規來源逾期未檢查，請確認排程設定" : null,
  };
  return done(data);
}

function render(who: Who, path = "/admin"): string {
  const role = ROLE[who];
  h.path = path;
  h.state = { loaded: true, me: { id: "m", name: "測試員工", role, canSeeGroupOverview: who === "platform" } as Me & EssState["me"], essTabs: null, branding: { appName: "範例集團" }, features: null, pendingApprovals: h.mine.requests };
  const Page = path === "/admin" ? Home : GroupOverview;
  return renderToStaticMarkup(<AdminGate>{(me) => <AdminShell me={me}><Page /></AdminShell>}</AdminGate>);
}
const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const sidebar = (html: string) => [...(/<nav aria-label="後台分區".*?<\/nav>/.exec(html)?.[0] ?? "").matchAll(/<span class="truncate">(.*?)<\/span>/g)].map((m) => m[1]);
const activeItem = (html: string) => /aria-current="page"[^>]*>.*?<span class="truncate">(.*?)<\/span>/.exec(/<nav aria-label="後台分區".*?<\/nav>/.exec(html)![0])?.[1];
/** 待處理事項每一列的文字與連結。 */
const todos = (html: string) => {
  const card = html.slice(html.indexOf("待處理事項"));
  const list = card.slice(0, card.indexOf("公司總覽"));
  return [...list.matchAll(/<a [^>]*href="([^"]+)"[^>]*><span[^>]*>([^<]+)/g)].map((m) => `${m[2]} ${m[1].split("?")[0]}`);
};

beforeEach(() => {
  h.mine = { requests: 1, disbursements: 1 };
  h.mineFails = false;
  h.company = "範例工程顧問";
  h.overviewOn = [];
  h.attendanceOn = [];
});
const show = (who: Who, n = 3) => {
  h.summary = summaryFor(who, n);
  return render(who);
};

const HR_TODOS = [
  "逾期未收款 /admin/disbursements",
  "待確認（七休一、工時等） /admin/attendance-statements",
  "假單待簽核 /admin/approvals",
  "放款單待你簽核 /admin/disbursements/approvals",
  "待確認：加班達月上限 /admin/attendance-statements",
  "加班另計待發放 /admin/expenses",
  "出勤待確認 /admin/attendance-statements",
  "法規檢查有 2 個來源逾期未檢查 /admin/law-tracking",
];
const BOSS_TODOS = [HR_TODOS[0], "獎金批次待你核准 /admin/bonus-sheet", "遲到說明待你決定 /admin/punch-records", ...HR_TODOS.slice(1)];

describe("首頁：各角色看到的內容", () => {
  it("平台管理員：待處理含老闆專屬；公司總覽全部區塊；有集團總覽入口與側欄第二項", () => {
    const html = show("platform");
    const t = text(html);
    expect(html).toMatch(/<h1[^>]*>範例工程顧問<\/h1>/);
    expect(todos(html)).toEqual(BOSS_TODOS);
    expect(t).toContain("|待處理事項|10 項|");
    expect(t.indexOf("待處理事項")).toBeLessThan(t.indexOf("公司總覽"));
    for (const block of ["已收款", "已匯出", "未收款", "待匯出", "專案　進行中 2 案", "人員與今天出缺勤", "最近一期發薪", "最近款項"]) expect(t).toContain(block);
    expect(html).toMatch(/href="\/admin\/group-overview\?year=\d{4}"[^>]*>集團總覽</);
    expect(sidebar(html).slice(0, 3)).toEqual(["首頁", "集團總覽", "審核中心"]);
    expect(activeItem(html)).toBe("首頁");
    expect(t).not.toMatch(/集團狀況|看明細|需要你處理/);
    expect(h.attendanceOn).toEqual([false]);
  });

  it("老闆（HR 角色、非平台管理員）：多獎金批次、遲到說明；沒有收入、集團入口，也不打集團的 API", () => {
    const html = show("boss");
    expect(todos(html)).toEqual(BOSS_TODOS);
    expect(html).not.toContain("group-overview");
    expect(text(html)).not.toMatch(/集團總覽|已收款|已匯出|待匯出|最近款項|發薪/);
    expect(h.overviewOn).toEqual([false]);
  });

  it("人資：沒有老闆專屬項；公司總覽是未收款、人員與今天出缺勤", () => {
    const html = show("hr");
    const t = text(html);
    expect(todos(html)).toEqual(HR_TODOS);
    expect(t).toContain("|未收款|");
    expect(t).toContain("應到 9 人");
    expect(t).not.toMatch(/獎金批次|遲到說明|集團總覽|已收款|最近款項|發薪/);
    expect(h.overviewOn).toEqual([false]);
    expect(h.attendanceOn).toEqual([true]);
  });

  it("會計（兼主管）：只有自己能處理的；輪到自己的假單連審核中心；沒有人員、出缺勤", () => {
    const html = show("accountant");
    const t = text(html);
    expect(todos(html)).toEqual([HR_TODOS[0], HR_TODOS[1], "假單待你簽核 /admin/approvals", HR_TODOS[3], HR_TODOS[6]]);
    expect(t).toContain("|本月放款支出|");
    expect(t).toContain("|未收款|");
    expect(t).not.toMatch(/在職|出缺勤|集團總覽|已收款|發薪|最近款項/);
    expect(sidebar(html)).toEqual(["首頁", "審核中心", "會計", "專案", "人資", "總務", "管理"]); // 總務＝名冊（2026-12-28 由會計區搬入）
    expect([h.overviewOn, h.attendanceOn]).toEqual([[false], [false]]);
  });

  it("部門主管（一般員工角色）：本來就進不了後台，兩頁都擋", () => {
    h.summary = summaryFor("hr", 3);
    for (const path of ["/admin", "/admin/group-overview"]) {
      const t = text(render("manager", path));
      expect(t).toContain("無權限");
      expect(t).not.toMatch(/待處理事項|集團總覽/);
    }
    expect(h.overviewOn).toEqual([]);
  });

  it("沒有待處理、讀取失敗、部分失敗三種說法分開", () => {
    h.mine = { requests: 0, disbursements: 0 };
    expect(text(show("hr", 0))).toContain("目前沒有要處理的事");
    h.mineFails = true;
    const partial = text(show("hr", 0));
    expect(partial).toContain("待處理事項讀取失敗");
    expect(partial).not.toContain("目前沒有要處理的事");
    expect(text(show("hr", 3))).toContain("可能還有其他要處理的事");
    h.mineFails = false;
    h.summary = failed;
    expect(text(render("platform"))).toContain("待處理事項讀取失敗");
  });

  it("公司名稱讀不到 → 用站台名稱", () => {
    h.company = null;
    expect(show("hr")).toMatch(/<h1[^>]*tracking-tight[^>]*>範例集團<\/h1>/);
  });
});

describe("集團總覽頁", () => {
  it("平台管理員：標題集團總覽、側欄亮自己、有年度月份與集團狀況", () => {
    h.summary = summaryFor("platform", 3);
    const html = render("platform", "/admin/group-overview");
    expect(html).toMatch(/<h1[^>]*>集團總覽<\/h1>/);
    expect(activeItem(html)).toBe("集團總覽");
    expect(html.match(/aria-label="年度"/g)).toHaveLength(1);
    expect(text(html)).toContain("已收款");
    expect(text(html)).toContain("各公司明細");
  });

  it("老闆、人資、會計直接輸入網址：整頁被擋，不載入任何集團資料", () => {
    for (const who of ["boss", "hr", "accountant"] as const) {
      h.summary = summaryFor(who, 3);
      const t = text(render(who, "/admin/group-overview"));
      expect(t).toContain("此頁僅限平台管理員");
      expect(t).not.toContain("已收款");
    }
    expect(h.overviewOn).toEqual([]);
  });
});
