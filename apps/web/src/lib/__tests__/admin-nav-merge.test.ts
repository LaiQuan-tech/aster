import { accountantTabAllowed } from "@hr/rules";
import { describe, expect, it } from "vitest";
import { ACCOUNTANT_DEFAULT_NAV, ADMIN_MODULES, ADMIN_SECTIONS, isAdminPathAllowed, isModuleEnabled, nextRoleTabs, roleNavOf, sectionsForRole, tabsForSection, toggleRoleSection, type AdminModulesConfig, type RoleNavConfig } from "../admin-nav";

/**
 * 2026-12-27 側欄合併（角色分區＋子分頁群組）前後對照：會計看得到的**頁面**（葉頁 href）與
 * 可直開的網址必須完全相同（新增的老闆總覽與審核中心明示排除）。
 * BEFORE 是合併前（b1a276e9）的分區與分頁，**凍結不更新**；before*() 是當時 admin-nav.ts 的讀法。
 * 當時已有子分頁的分頁（請款與放款、名冊、知識庫、公務車）以 LEAF_HREFS 展開成葉頁比對。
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
const LEAF_HREFS: Record<string, string[]> = {
  disbursements: ["/admin/disbursements", "/admin/disbursements/approvals", "/admin/disbursements/pivot"],
  directory: ["/admin/clients", "/admin/vendors", "/admin/companies"],
  knowledge: ["/admin/knowledge", "/admin/knowledge/ask"],
  vehicles: ["/admin/vehicles", "/admin/vehicles/bookings", "/admin/vehicles/trips", "/admin/vehicles/settings"],
  approvals: ["/admin/approvals"],
};
const leafHrefsOf = (tab: OldTab): string[] => LEAF_HREFS[tab.key] ?? [tab.href];
/**
 * 現在看得到的葉頁（子分頁 href 去掉 ?status=all 這類檢視參數；工作日誌的 ?view=worklog 是頁面本身，保留）。
 * 2026-12-28 會計選單合併：請款與放款頁（/admin/disbursements）的四個檢視拆成請款／放款底下的子分頁（?view=），
 * 都是同一頁（合併前的 disbursements／list），去掉 ?view= 後去重再比。
 */
const visible = (roleNav: RoleNavConfig, modules: AdminModulesConfig) => [
  ...new Set(
    sectionsForRole(roleNav, modules)
      .flatMap((s) =>
        tabsForSection(s.key, modules, { roleNav }).flatMap((t) =>
          t.children && t.children.length > 0 ? t.children.map((c) => c.href) : [t.href],
        ),
      )
      .map((href) => href.replace("?status=all", "").replace(/^\/admin\/disbursements\?view=(receivables|payables|records)$/, "/admin/disbursements")),
  ),
].sort();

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
  ["設定區勾公務車", { sections: ["settings"], tabs: { settings: ["vehicles"] } }],
  ["設定區全開", { sections: ["settings"] }],
];
const ALL_ON: AdminModulesConfig = Object.fromEntries(ADMIN_MODULES.map((m) => [m.key, true]));
const MODULES: AdminModulesConfig[] = [{}, ALL_ON, { worklog: false }];

describe("側欄合併前後，會計的範圍完全相同", () => {
  for (const [name, saved] of CASES) {
    it(name, () => {
      for (const modules of MODULES) {
        const before = beforeTabs(saved, modules);
        const roleNav = navOf(saved);
        // 2026-12-27 新增「老闆總覽」/admin/finance 與審核中心（會計預設可見）：凍結對照只排除這幾頁，其餘仍須完全相同。
        // 遲到說明子分頁（?view=late）是打卡紀錄的既有檢視：有打卡紀錄就會列，不算多開一頁。
        const added = ["/admin/finance", "/admin/review", "/admin/punch-records?view=late", "/admin/projects/board"];
        // 2026-12-28 月底核銷／特殊假別併入假別時數管理頁籤：葉頁收斂為 /admin/leave-balances。
        const expected = [...new Set(before.flatMap(leafHrefsOf).map((h) =>
          h === "/admin/leave-settlement" || h === "/admin/special-leave-days" ? "/admin/leave-balances" : h,
        ))];
        // 預設範圍新開審核中心，簽核紀錄（/admin/approvals）跟著進來；自訂設定沒有審核中心就不會多。
        if (saved === null) expected.push("/admin/approvals");
        expect(visible(roleNav, modules).filter((h) => !added.includes(h))).toEqual(expected.sort());
        // 直開只看 pathname：工作日誌與打卡紀錄同一頁，跟著打卡紀錄走（合併前就是這樣）。
        for (const { href } of ALL_BEFORE.filter((t) => t.key !== "worklog" && t.href !== "/admin/leave-settlement" && t.href !== "/admin/special-leave-days")) {
          const allowedBefore =
            href === "/admin/settings/ai-access" ||
            before.some((t) => t.href === href) ||
            // 2026-12-28 月底核銷併入假別頁籤：原本只有月底核銷，現在開假別頁（同一頁）
            (href === "/admin/leave-balances" && before.some((t) => t.href === "/admin/leave-settlement")) ||
            // 預設範圍新開審核中心：簽核紀錄頁跟著開（自訂設定不變）
            (saved === null && href === "/admin/approvals");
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
    // 值日／總機已搬入總務區：設定頁在總務區取消它
    const saved = { sections: nav.sections, tabs: { ...nav.tabs, generalAffairs: nextRoleTabs("generalAffairs", nav.tabs.generalAffairs, "duty", false) } };
    expect(visible(navOf(saved), {})).toEqual(visible(nav, {}).filter((href) => href !== "/admin/duty-rosters"));
  });

  it("新舊 key 混在一起：以新的為準，殘留的舊 key 不會加分頁", () => {
    const nav = navOf({ sections: ["hr", "approvals"], tabs: { hr: ["statements"] } });
    expect(tabsForSection("hr", null, { roleNav: nav }).map((t) => t.key)).toEqual(["attendanceStatements"]);
    expect(navOf({ sections: ["constructor", "__proto__"] }).sections).toEqual(["home"]);
  });

  it("新舊 key 混在一起：不會比舊 key 的範圍寬；沒列在 sections 的分區 tabs 不算數", () => {
    const tabs = (saved: Saved) => navOf(saved).tabs;
    expect(tabs({ sections: ["attendance"], tabs: { attendance: ["statements"], hr: ["approvals", "balances"] } })).toEqual({ hr: ["statements"] });
    expect(tabs({ sections: ["attendance", "hr"], tabs: { attendance: ["statements"] } })).toEqual({ hr: ["statements"] });
    expect(tabs({ sections: ["payroll", "peoplePayroll"], tabs: { payroll: ["expenses"] } })).toEqual({
      finance: ["expenses"],
      hr: ["employees", "departments", "recruitment", "kpi", "employeeMail"],
    });
    expect(tabs({ sections: ["finance"], tabs: { peoplePayroll: ["employees"], system: ["reports"] } })).toEqual({
      projects: ["projects", "bonus"], // finance 整區開放時專案與獎金分潤本來就在區內
      generalAffairs: ["directory"], // 名冊當時也在會計區裡（2026-12-28 搬到總務區），總務區其他頁不補
    });
    // 沒有 sections＝舊的預設分區（不含假單與簽核），再取新清單的交集
    expect(tabs({ tabs: { peoplePayroll: ["departments"], attendanceApprovals: ["approvals", "statements"] } })).toEqual({
      hr: ["statements", "departments"],
      admin: ["leaveTypes", "shifts", "calendar", "rules", "essTabs", "aiAccess", "advanced"], // site／optionLists 頁已移除，對照不列
      generalAffairs: ["directory", "duty", "vehicles"], // 名冊（finance 全開）、公務車與值日／總機搬入總務區（settings 全開＋attendanceApprovals 限縮）
      projects: ["projects", "bonus"],
    });
  });

  it("正式站目前的設定換算後的結果固定", () => {
    expect(navOf(PRODUCTION)).toEqual({
      // 2026-12-28 會計選單合併：disbursements 換成請款／放款底下的六個子分頁，名冊歸位總務區（看得到的頁不變）
      sections: ["home", "finance", "projects", "hr", "generalAffairs", "admin"],
      tabs: {
        finance: ["ledger", "collection", "payables", "records", "approvals", "pivot", "expenses"],
        generalAffairs: ["directory"],
        projects: ["projects"],
        hr: ["statements", "employees"],
        admin: ["aiAccess"], // 正式站勾的選項清單頁已移除，換算後管理區只剩個人頁 AI 連接
      },
    });
  });

  it("設定頁取消再勾回整個分區：一頁都不開（web 與 API 一致），逐項勾才開", () => {
    const off = toggleRoleSection(ACCOUNTANT_DEFAULT_NAV, "hr", false);
    expect(off.sections).not.toContain("hr");
    expect(off.tabs).not.toHaveProperty("hr");
    let nav = navOf(off);
    for (const key of ["hr", "finance"] as const) nav = toggleRoleSection(toggleRoleSection(nav, key, false), key, true);
    const reread = navOf(nav);
    expect(reread.sections).toEqual(expect.arrayContaining(["hr", "finance"]));
    // 總務區（預設只有名冊）沒被取消，照舊在
    expect(sectionsForRole(reread, ALL_ON).map((s) => s.key)).toEqual(["home", "review", "projects", "generalAffairs", "admin"]);
    for (const { key, href } of [...BEFORE.approvals, ...BEFORE.attendance, ...BEFORE.payroll, ...BEFORE.people]) {
      // 簽核紀錄在審核中心（沒被取消），其餘人資／費用頁都關了
      if (href !== "/admin/approvals") {
        expect(isAdminPathAllowed({ pathname: href, roleNav: reread, modules: ALL_ON }), href).toBe(false);
      }
      for (const section of ["hr", "finance"]) expect(accountantTabAllowed(featuresOf(nav), section, key), key).toBe(false);
    }
    const one = navOf({ sections: reread.sections, tabs: { ...reread.tabs, finance: nextRoleTabs("finance", reread.tabs.finance, "expenses", true) } });
    // 費用與給付是「放款」的子分頁：只開那一頁
    expect(tabsForSection("finance", ALL_ON, { roleNav: one }).map((t) => [t.key, t.children?.map((c) => c.key)])).toEqual([["payout", ["expenses"]]]);
  });

  it("會計的側欄入口：審核中心置頂、會計區在人資區前面；人資區進員工、管理區進 AI 連接", () => {
    const sections = sectionsForRole(ACCOUNTANT_DEFAULT_NAV);
    expect(sections.map((s) => s.label)).toEqual(["首頁", "審核中心", "會計", "專案", "人資", "總務", "管理"]);
    expect(Object.fromEntries(sections.map((s) => [s.label, s.href]))).toMatchObject({
      審核中心: "/admin/review",
      人資: "/admin/employees",
      管理: "/admin/settings/ai-access",
    });
    const payrollOnly = sectionsForRole(navOf({ sections: ["payroll"] }));
    expect(Object.fromEntries(payrollOnly.map((s) => [s.label, s.href]))).toEqual({ 首頁: "/admin", 會計: "/admin/expenses" });
  });
});

it("HR／平台管理員：合併前的每一頁都還在，也沒有多（新增老闆總覽、審核中心、遲到檢視明示列入）", () => {
  const now = ADMIN_SECTIONS.flatMap((s) =>
    tabsForSection(s.key, ALL_ON, { roleNav: null }).flatMap((t) =>
      t.children && t.children.length > 0 ? t.children.map((c) => c.href) : [t.href],
    ),
  );
  const others = [
    // 當時公告／系統分區的頁（BEFORE 只凍結財務與人事相關分區）
    "/admin/announcements",
    "/admin/company-info",
    "/admin/knowledge",
    "/admin/knowledge/ask",
    "/admin/reports",
    "/admin/reports/unapproved-overtime",
    "/admin/dashboard",
    "/admin/audit-logs",
    "/admin/backups",
    "/admin/notifications",
    "/admin/ai",
  ];
  const expected = [
    ...ALL_BEFORE.flatMap(leafHrefsOf),
    ...others,
    "/admin/finance", // 老闆總覽（2026-12-27 新增）
    "/admin/review", // 審核中心（2026-12-27 新增）
    "/admin/approvals?status=all", // 簽核紀錄子分頁（原簽核頁，href 帶檢視參數）
    "/admin/punch-records?view=late", // 遲到說明子分頁（原打卡紀錄檢視）
    "/admin/projects/board", // 專案看板（2026-12-27 新增）
    "/admin/departments?view=org", // 組織圖子分頁
    "/admin/permissions", // 權限設定
    // 2026-12-28 會計選單合併：請款與放款頁的檢視、款項往來的收入／匯出成為請款／放款的子分頁（同一頁，href 帶檢視參數）
    "/admin/disbursements?view=receivables",
    "/admin/disbursements?view=payables",
    "/admin/disbursements?view=records",
    "/admin/cashflow?dir=in",
    "/admin/cashflow?dir=out",
    "/admin/expenses?section=overtime", // C單（超過40小時）子分頁（2026-12-28 新增入口，同一頁的加班超額另計區塊）
  ].filter((href) => href !== "/admin/approvals" && href !== "/admin/settings/law-watch" && href !== "/admin/leave-settlement" && href !== "/admin/special-leave-days" && href !== "/admin/cashflow" && href !== "/admin/payroll"); // 法規更新併入法規追蹤；月底核銷／特殊假別併入假別頁籤；款項往來改列收入／匯出兩個子分頁；月結發薪併入發薪水頁
  expect([...now].sort()).toEqual(expected.sort());
});
