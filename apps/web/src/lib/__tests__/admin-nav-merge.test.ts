import { accountantTabAllowed } from "@hr/rules";
import { describe, expect, it } from "vitest";
import { ACCOUNTANT_DEFAULT_NAV, ADMIN_MODULES, ADMIN_SECTIONS, isAdminPathAllowed, isModuleEnabled, nextRoleTabs, roleNavOf, sectionsForRole, tabsForSection, toggleRoleSection, type AdminModulesConfig, type RoleNavConfig } from "../admin-nav";

/**
 * 2026-12-27 側欄合併（出勤與簽核、人事與薪資）前後對照：會計看得到的分頁與可直開的網址必須完全相同。
 * BEFORE 是合併前（b1a276e9）的分區與分頁，**凍結不更新**；before*() 是當時 admin-nav.ts 的讀法。
 */
type OldTab = { key: string; href: string; module?: string; hrOnly?: boolean; personal?: boolean };
const BEFORE: Record<string, OldTab[]> = {
  finance: [
    { key: "projects", href: "/admin/projects" },
    { key: "disbursements", href: "/admin/disbursements" },
    { key: "cashflow", href: "/admin/cashflow", hrOnly: true },
    { key: "bonus", href: "/admin/bonus-sheet" },
    { key: "directory", href: "/admin/clients" },
  ],
  approvals: [
    { key: "approvals", href: "/admin/approvals" },
    { key: "balances", href: "/admin/leave-balances" },
    { key: "settlement", href: "/admin/leave-settlement" },
    { key: "lawTracking", href: "/admin/law-tracking", hrOnly: true },
  ],
  attendance: [
    { key: "punches", href: "/admin/punch-records" },
    { key: "statements", href: "/admin/attendance-statements" },
    { key: "duty", href: "/admin/duty-rosters" },
    { key: "settlement", href: "/admin/attendance-settlement", module: "attendanceSettlement" },
    { key: "special", href: "/admin/special-leave-days", hrOnly: true },
    { key: "worklog", href: "/admin/punch-records?view=worklog", module: "worklog" },
  ],
  payroll: [
    { key: "payroll", href: "/admin/payroll", hrOnly: true },
    { key: "expenses", href: "/admin/expenses" },
  ],
  people: [
    { key: "employees", href: "/admin/employees" },
    { key: "departments", href: "/admin/departments" },
    { key: "recruitment", href: "/admin/recruitment", module: "recruitment" },
    { key: "kpi", href: "/admin/kpi", module: "kpi" },
    { key: "employeeMail", href: "/admin/employee-mail", module: "employeeMail" },
  ],
  settings: [
    { key: "leaveTypes", href: "/admin/leave-types" },
    { key: "shifts", href: "/admin/shifts" },
    { key: "calendar", href: "/admin/calendar" },
    { key: "rules", href: "/admin/module-settings" },
    { key: "lawWatch", href: "/admin/settings/law-watch", hrOnly: true },
    { key: "essTabs", href: "/admin/module-settings/ess-tabs" },
    { key: "site", href: "/admin/company-space" },
    { key: "optionLists", href: "/admin/option-lists" },
    { key: "aiAccess", href: "/admin/settings/ai-access", personal: true },
    { key: "vehicles", href: "/admin/vehicles", module: "vehicles" },
    { key: "advanced", href: "/admin/settings/advanced" },
  ],
};
const ALL_BEFORE = Object.values(BEFORE).flat();
const BEFORE_ALIASES: Record<string, string> = { receivables: "disbursements", sheets: "statements", advances: "expenses" };
const BEFORE_DEFAULT = {
  sections: ["home", "finance", "attendance", "payroll", "people", "settings"],
  tabs: { finance: ["projects", "disbursements", "directory"], attendance: ["statements"], payroll: ["expenses"], people: ["employees"], settings: ["optionLists"] },
};
type Saved = { sections?: string[]; tabs?: Record<string, string[]> };

function beforeTabs(saved: Saved | null, modules: AdminModulesConfig): OldTab[] {
  const nav: Saved = saved ?? BEFORE_DEFAULT;
  return Object.entries(BEFORE).flatMap(([section, tabs]) => {
    if (!(nav.sections ?? BEFORE_DEFAULT.sections).includes(section)) return [];
    const listed = nav.tabs?.[section]?.map((key) => BEFORE_ALIASES[key] ?? key);
    return tabs.filter((t) => isModuleEnabled(modules, t.module as never) && (!listed || listed.includes(t.key) || t.personal) && !t.hrOnly);
  });
}
const featuresOf = (saved: Saved | null) => (saved ? { roles: { accountant: saved } } : {});
const navOf = (saved: Saved | null) => roleNavOf("accountant", featuresOf(saved)) as RoleNavConfig;
const visible = (roleNav: RoleNavConfig, modules: AdminModulesConfig) =>
  sectionsForRole(roleNav, modules).flatMap((s) => tabsForSection(s.key, modules, { roleNav }).map((t) => t.href)).sort();

const PRODUCTION: Saved = {
  sections: ["home", "finance", "attendance", "payroll", "people", "settings"],
  tabs: { people: ["employees"], finance: ["projects", "disbursements", "directory"], payroll: ["expenses"], settings: ["optionLists"], attendance: ["statements"] },
};
const CASES: Array<[string, Saved | null]> = [
  ["沒設定（預設）", null],
  ["正式站目前的設定", PRODUCTION],
  ["只有出勤", { sections: ["attendance"] }],
  ["只有假單與簽核", { sections: ["approvals"] }],
  ["出勤＋假單與簽核", { sections: ["attendance", "approvals"] }],
  ["出勤限縮 tabs", { sections: ["attendance"], tabs: { attendance: ["punches", "duty"] } }],
  ["假單與簽核限縮、出勤全開", { sections: ["approvals", "attendance"], tabs: { approvals: ["balances"] } }],
  ["出勤的 settlement＝結算作業", { sections: ["attendance"], tabs: { attendance: ["settlement"] } }],
  ["假單的 settlement＝月底核銷", { sections: ["approvals"], tabs: { approvals: ["settlement"] } }],
  ["兩區都勾 settlement", { sections: ["approvals", "attendance"], tabs: { approvals: ["settlement"], attendance: ["settlement"] } }],
  ["沒開的分區留著 tabs", { sections: ["approvals"], tabs: { approvals: ["approvals"], attendance: ["punches"] } }],
  ["HR 限定的分頁被寫進清單", { sections: ["attendance", "payroll"], tabs: { attendance: ["special"], payroll: ["payroll"] } }],
  ["更早的舊分頁 key", { sections: ["attendance", "payroll", "finance"], tabs: { attendance: ["sheets", "lateReports"], payroll: ["advances", "payslips"], finance: ["receivables"] } }],
  ["只有薪資與費用", { sections: ["payroll"] }],
  ["只有人員", { sections: ["people"] }],
  ["人員全開、薪資與費用清空", { sections: ["people", "payroll"], tabs: { payroll: [] } }],
  ["只帶 tabs", { tabs: { people: ["departments"] } }],
  ["空物件", {}],
  ["空的 sections", { sections: [] }],
];
const ALL_ON: AdminModulesConfig = Object.fromEntries(ADMIN_MODULES.map((m) => [m.key, true]));
const MODULES: AdminModulesConfig[] = [{}, ALL_ON, { worklog: false }];

describe("側欄合併前後，會計的範圍完全相同", () => {
  for (const [name, saved] of CASES) {
    it(name, () => {
      for (const modules of MODULES) {
        const before = beforeTabs(saved, modules);
        const roleNav = navOf(saved);
        // 2026-12-27 新增「老闆總覽」/admin/finance（會計預設可見）：凍結對照只排除這一頁，其餘仍須完全相同。
        expect(visible(roleNav, modules).filter((h) => h !== "/admin/finance")).toEqual(before.map((t) => t.href).sort());
        // 直開只看 pathname：工作日誌與打卡紀錄同一頁，跟著打卡紀錄走（合併前就是這樣）。
        for (const { href } of ALL_BEFORE.filter((t) => t.key !== "worklog")) {
          const allowedBefore = href === "/admin/settings/ai-access" || before.some((t) => t.href === href);
          expect(isAdminPathAllowed({ pathname: href, roleNav, modules }), href).toBe(allowedBefore);
          expect(isAdminPathAllowed({ pathname: `${href}/x1`, roleNav, modules }), `${href}/x1`).toBe(allowedBefore);
        }
        // 設定頁讀進來再原樣存回去：不變
        expect(navOf(JSON.parse(JSON.stringify(roleNav)))).toEqual(roleNav);
      }
    });
  }

  it("設定頁只動一個分頁時，存回去的範圍只差那一個", () => {
    const nav = navOf({ sections: ["attendance"] });
    const saved = { sections: nav.sections, tabs: { ...nav.tabs, attendanceApprovals: nextRoleTabs("attendanceApprovals", nav.tabs.attendanceApprovals, "duty", false) } };
    expect(visible(navOf(saved), {})).toEqual(visible(nav, {}).filter((href) => href !== "/admin/duty-rosters"));
  });

  it("新舊 key 混在一起：以新的為準，殘留的舊 key 不會加分頁", () => {
    const nav = navOf({ sections: ["attendanceApprovals", "approvals"], tabs: { attendanceApprovals: ["statements"] } });
    expect(tabsForSection("attendanceApprovals", null, { roleNav: nav }).map((t) => t.key)).toEqual(["statements"]);
    expect(navOf({ sections: ["constructor", "__proto__"] }).sections).toEqual(["home"]);
  });

  it("新舊 key 混在一起：不會比舊 key 的範圍寬；沒列在 sections 的分區 tabs 不算數", () => {
    const tabs = (saved: Saved) => navOf(saved).tabs;
    expect(tabs({ sections: ["attendance"], tabs: { attendance: ["statements"], attendanceApprovals: ["approvals", "balances"] } })).toEqual({ attendanceApprovals: ["statements"] });
    expect(tabs({ sections: ["attendance", "attendanceApprovals"], tabs: { attendance: ["statements"] } })).toEqual({ attendanceApprovals: ["statements"] });
    expect(tabs({ sections: ["payroll", "peoplePayroll"], tabs: { payroll: ["expenses"] } })).toEqual({ peoplePayroll: ["expenses"] });
    expect(tabs({ sections: ["finance"], tabs: { peoplePayroll: ["employees"], system: ["reports"] } })).toEqual({});
    // 沒有 sections＝舊的預設分區（不含假單與簽核），再取新清單的交集
    expect(tabs({ tabs: { peoplePayroll: ["departments"], attendanceApprovals: ["approvals", "statements"] } })).toEqual({
      peoplePayroll: ["departments"],
      attendanceApprovals: ["statements"],
    });
  });

  it("正式站目前的設定換算後的結果固定", () => {
    expect(navOf(PRODUCTION)).toEqual({
      sections: ["home", "finance", "attendanceApprovals", "peoplePayroll", "settings"],
      tabs: { finance: ["projects", "disbursements", "directory"], attendanceApprovals: ["statements"], peoplePayroll: ["expenses", "employees"], settings: ["optionLists"] },
    });
  });

  it("設定頁取消再勾回整個分區：一頁都不開（web 與 API 一致），逐項勾才開", () => {
    const off = toggleRoleSection(ACCOUNTANT_DEFAULT_NAV, "peoplePayroll", false);
    expect(off.sections).not.toContain("peoplePayroll");
    expect(off.tabs).not.toHaveProperty("peoplePayroll");
    let nav = navOf(off);
    for (const key of ["peoplePayroll", "attendanceApprovals"] as const) nav = toggleRoleSection(toggleRoleSection(nav, key, false), key, true);
    const reread = navOf(nav);
    expect(reread.sections).toEqual(expect.arrayContaining(["attendanceApprovals", "peoplePayroll"]));
    expect(sectionsForRole(reread, ALL_ON).map((s) => s.key)).toEqual(["home", "finance", "settings"]);
    for (const { key, href } of [...BEFORE.approvals, ...BEFORE.attendance, ...BEFORE.payroll, ...BEFORE.people]) {
      expect(isAdminPathAllowed({ pathname: href, roleNav: reread, modules: ALL_ON }), href).toBe(false);
      for (const section of ["attendanceApprovals", "peoplePayroll"]) expect(accountantTabAllowed(featuresOf(nav), section, key), key).toBe(false);
    }
    const one = navOf({ sections: reread.sections, tabs: { ...reread.tabs, peoplePayroll: nextRoleTabs("peoplePayroll", reread.tabs.peoplePayroll, "expenses", true) } });
    expect(tabsForSection("peoplePayroll", ALL_ON, { roleNav: one }).map((t) => t.key)).toEqual(["expenses"]);
  });

  it("會計的側欄入口：出勤與簽核進出勤統計表、人事與薪資進員工；只看得到費用與給付的進費用與給付", () => {
    const hrefs = (nav: RoleNavConfig) => Object.fromEntries(sectionsForRole(nav).map((s) => [s.label, s.href]));
    expect(hrefs(ACCOUNTANT_DEFAULT_NAV)).toMatchObject({ 出勤與簽核: "/admin/attendance-statements", 人事與薪資: "/admin/employees" });
    expect(hrefs(navOf({ sections: ["payroll"] }))).toEqual({ 首頁: "/admin", 人事與薪資: "/admin/expenses" });
  });
});

it("HR／平台管理員：合併前的每一頁都還在，也沒有多", () => {
  const now = ADMIN_SECTIONS.flatMap((s) => tabsForSection(s.key, ALL_ON, { roleNav: null }).map((t) => t.href));
  const others = ["announce", "system"].flatMap((key) => tabsForSection(key as "announce" | "system", ALL_ON).map((t) => t.href));
  // 2026-12-27 新增老闆總覽一頁，明示列入；其餘不得多頁。
  expect([...now].sort()).toEqual([...ALL_BEFORE.map((t) => t.href), ...others, "/admin/finance"].sort());
});
