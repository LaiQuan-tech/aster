import { describe, it, expect } from "vitest";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import nextConfig from "../../../next.config";
import {
  ACCOUNTANT_DEFAULT_NAV,
  ADMIN_MODULES,
  ADMIN_REDIRECTS,
  ADMIN_ROUTES,
  ADMIN_SECTIONS,
  ADMIN_TABS,
  adminModulesOf,
  configurableTabsForRole,
  isAdminPathAllowed,
  isHrOnlyAdminPath,
  isModuleEnabled,
  LEGACY_TAB_ALIASES,
  nextRoleTabs,
  normalizeAdminPath,
  offLimitsCopy,
  parentPathFor,
  queryTabFor,
  resolveAdminPath,
  roleNavOf,
  sectionForPath,
  sectionsForRole,
  subTabsFor,
  tabsForSection,
  type AdminSectionKey,
  type RoleNavConfig,
} from "../admin-nav";

const SECTION_KEYS: AdminSectionKey[] = [
  "home",
  "finance",
  "attendanceApprovals",
  "peoplePayroll",
  "announce",
  "settings",
  "system",
];

/** apps/web/src/app/admin */
const ADMIN_APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "admin");

/** 遍歷 app/admin 底下所有 page.tsx 的靜態 URL 路徑；含 `[param]` 的目錄整條略過、`_` 開頭的私有目錄略過。 */
function staticAdminPages(dir: string, urlPath: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.includes("[") || entry.name.startsWith("_")) continue;
      staticAdminPages(join(dir, entry.name), `${urlPath}/${entry.name}`, out);
    } else if (entry.name === "page.tsx") {
      out.push(urlPath);
    }
  }
  return out.sort();
}

describe("normalizeAdminPath", () => {
  it("去 query／hash／尾斜線；空字串回 /", () => {
    expect(normalizeAdminPath("/admin")).toBe("/admin");
    expect(normalizeAdminPath("/admin/")).toBe("/admin");
    expect(normalizeAdminPath("/admin?x=1")).toBe("/admin");
    expect(normalizeAdminPath("/admin/projects/#top")).toBe("/admin/projects");
    expect(normalizeAdminPath("/admin/approvals?status=all")).toBe("/admin/approvals");
    expect(normalizeAdminPath("")).toBe("/");
  });
});

describe("resolveAdminPath：首頁與未知路徑", () => {
  it("/admin、/admin/、/admin?x=1 同結果：section home、tab null、title 空字串、非 detail", () => {
    const home = resolveAdminPath("/admin");
    expect(home).toMatchObject({
      section: "home",
      tab: null,
      sub: null,
      title: "",
      narrow: false,
      isDetail: false,
      parentPath: null,
    });
    expect(home.desc).toBeUndefined();
    expect(home.route).toMatchObject({ prefix: "/admin", exact: true, section: "home", tab: null, title: "" });
    expect(resolveAdminPath("/admin/")).toEqual(home);
    expect(resolveAdminPath("/admin?x=1")).toEqual(home);
  });

  it("未知路徑 → home、title 空字串（route.prefix 是 /admin，不等於原路徑）", () => {
    for (const path of ["/admin/whatever", "/admin/no/such/page", "/login", "/ess/requests"]) {
      const resolved = resolveAdminPath(path);
      expect(resolved.section).toBe("home");
      expect(resolved.title).toBe("");
      expect(resolved.route.prefix).toBe("/admin");
      expect(resolved.isDetail).toBe(false);
      expect(resolved.parentPath).toBe(null);
    }
    expect(sectionForPath("/admin/whatever").key).toBe("home");
  });
});

describe("resolveAdminPath：最長前綴", () => {
  it("專案與財務的子分頁各自亮燈，不被 /admin/projects 搶走", () => {
    expect(resolveAdminPath("/admin/projects")).toMatchObject({ tab: "projects", sub: null, title: "專案與成員分潤" });
    // 2026-10-27「請款與未收款」併入「請款與放款」：舊網址不再有自己的路由（next.config 轉到 ?view=receivables）。
    expect(resolveAdminPath("/admin/projects/receivables").route.prefix).not.toBe("/admin/projects/receivables");
    expect(ADMIN_TABS.finance.map((t) => t.key)).not.toContain("receivables");
  });

  it("報表分頁（年度總表／印花稅／專案示警，2026-10-27 移除）：舊網址不再有自己的路由，落回專案列表", () => {
    for (const path of ["/admin/projects/annual", "/admin/stamp-duty", "/admin/projects/alerts"]) {
      expect(resolveAdminPath(path).route.prefix, path).not.toBe(path);
    }
    expect(ADMIN_TABS.finance.map((t) => t.key)).not.toContain("reports");
  });

  it("/admin/disbursements/pivot → disbursements 分頁 sub pivot；/admin/disbursements → sub list；/approvals → sub approvals（不是匯款單 detail）", () => {
    expect(resolveAdminPath("/admin/disbursements/pivot")).toMatchObject({
      section: "finance",
      tab: "disbursements",
      sub: "pivot",
      title: "放款年度總覽",
      isDetail: false,
    });
    expect(resolveAdminPath("/admin/disbursements")).toMatchObject({ tab: "disbursements", sub: "list", title: "請款與放款" });
    expect(resolveAdminPath("/admin/disbursements/approvals")).toMatchObject({
      tab: "disbursements",
      sub: "approvals",
      title: "放款單簽核",
      isDetail: false,
    });
  });

  it("值日／總機；2026-11-09 現金給付（三節獎金／加班超額另計）併入「費用與給付」", () => {
    expect(resolveAdminPath("/admin/duty-rosters")).toMatchObject({ section: "attendanceApprovals", tab: "duty", title: "值日生／總機輪播排班" });
    expect(resolveAdminPath("/admin/special-leave-days")).toMatchObject({ section: "attendanceApprovals", tab: "special", title: "特殊假別" });
    expect(resolveAdminPath("/admin/expenses")).toMatchObject({ section: "peoplePayroll", tab: "expenses", title: "費用與給付" });
    for (const path of ["/admin/expenses", "/admin/duty-rosters"]) {
      expect(resolveAdminPath(path).module, path).toBeUndefined();
      expect(resolveAdminPath(path).narrow, path).toBe(false);
    }
  });

  it("名冊三頁都是 directory 分頁的子分頁", () => {
    expect(resolveAdminPath("/admin/clients")).toMatchObject({ tab: "directory", sub: "clients", title: "客戶名冊" });
    expect(resolveAdminPath("/admin/vendors")).toMatchObject({ tab: "directory", sub: "vendors" });
    expect(resolveAdminPath("/admin/companies")).toMatchObject({ tab: "directory", sub: "companies" });
  });

  it("/admin/group-overview 是獨立頁（2026-12-27）：不在分頁列、沒有返回鍵，沒有轉址", () => {
    expect(resolveAdminPath("/admin/group-overview")).toMatchObject({ section: "home", tab: null, title: "集團總覽", parentPath: null });
    expect(ADMIN_REDIRECTS.some((r) => r.source === "/admin/group-overview")).toBe(false);
    expect(subTabsFor("finance", "groupOverview")).toEqual([]);
  });

  it("/admin/knowledge/ask → knowledge 的 ask 子分頁，且帶 module knowledge", () => {
    expect(resolveAdminPath("/admin/knowledge/ask")).toMatchObject({
      section: "announce",
      tab: "knowledge",
      sub: "ask",
      module: "knowledge",
      title: "AI 文件問答",
    });
    expect(resolveAdminPath("/admin/knowledge")).toMatchObject({ tab: "knowledge", sub: "docs", module: "knowledge" });
  });

  it("兩個尚未建立的新頁也有路由：/admin/module-settings/ess-tabs 與 /admin/settings/advanced（narrow）", () => {
    expect(resolveAdminPath("/admin/module-settings/ess-tabs")).toMatchObject({
      section: "settings",
      tab: "essTabs",
      narrow: true,
    });
    expect(resolveAdminPath("/admin/module-settings")).toMatchObject({ tab: "rules", title: "規則參數", narrow: false });
    expect(resolveAdminPath("/admin/settings/advanced")).toMatchObject({ section: "settings", tab: "advanced", narrow: true });
  });

  it("選項清單頁（2026-10-10）：/admin/option-lists 在設定區、narrow，標題「選項清單」、說明寫明用途；分區入口不變", () => {
    const resolved = resolveAdminPath("/admin/option-lists");
    expect(resolved).toMatchObject({ section: "settings", tab: "optionLists", title: "選項清單", narrow: true, isDetail: false });
    expect(resolved.desc).toContain("客戶分類");
    expect(resolved.desc).toContain("停用");
    expect(ADMIN_TABS.settings.map((t) => t.key)).toEqual([
      "leaveTypes",
      "shifts",
      "calendar",
      "rules",
      "lawWatch",
      "essTabs",
      
      "optionLists",
      "aiAccess",
      "vehicles",
      "advanced",
    ]);
    expect(ADMIN_SECTIONS.find((s) => s.key === "settings")?.href).toBe("/admin/leave-types");
    expect(tabsForSection("settings", null).map((t) => t.key)).toContain("optionLists");
  });

  it("出勤與簽核的分頁順序（2026-12-27 合併）；結算作業開啟後排在月底核銷後面", () => {
    const expected = [
      ["approvals", "簽核", "/admin/approvals"],
      ["punches", "打卡紀錄", "/admin/punch-records"],
      ["statements", "出勤統計表", "/admin/attendance-statements"],
      ["worklog", "工作日誌", "/admin/punch-records?view=worklog"],
      ["balances", "假別餘額", "/admin/leave-balances"],
      ["settlement", "月底核銷", "/admin/leave-settlement"],
      ["special", "特殊假別", "/admin/special-leave-days"],
      ["duty", "值日／總機", "/admin/duty-rosters"],
      ["lawTracking", "法規追蹤", "/admin/law-tracking"],
    ];
    const shape = (modules: Parameters<typeof tabsForSection>[1]) => tabsForSection("attendanceApprovals", modules).map((t) => [t.key, t.label, t.href]);
    expect(shape(null)).toEqual(expected);
    expect(shape({ attendanceSettlement: true })).toEqual([
      ...expected.slice(0, 6),
      ["attendanceSettlement", "結算作業", "/admin/attendance-settlement"],
      ...expected.slice(6),
    ]);
    expect(resolveAdminPath("/admin/law-tracking?view=payroll")).toMatchObject({ section: "attendanceApprovals", tab: "lawTracking", title: "法規追蹤", isDetail: false });
  });

  it("人事與薪資的分頁順序（2026-12-27 合併）；排在出勤與簽核下面", () => {
    expect(tabsForSection("peoplePayroll", { recruitment: true, kpi: true, employeeMail: true }).map((t) => [t.key, t.label, t.href])).toEqual([
      ["employees", "員工", "/admin/employees"],
      ["payroll", "月結發薪", "/admin/payroll"],
      ["expenses", "費用與給付", "/admin/expenses"],
      ["departments", "部門與組織圖", "/admin/departments"],
      ["recruitment", "招募", "/admin/recruitment"],
      ["kpi", "績效考核", "/admin/kpi"],
      ["employeeMail", "專屬 Email", "/admin/employee-mail"],
    ]);
    expect(ADMIN_SECTIONS.map((s) => s.label)).toEqual(["首頁", "專案與財務", "出勤與簽核", "人事與薪資", "公告與資訊", "設定", "系統"]);
  });

  it("法規追蹤只給 HR／平台管理員（比照法規更新）：會計的分頁列不列、直開網址被擋（含自訂成開放整個簽核分區）", () => {
    const wholeSection: RoleNavConfig = { sections: ["attendanceApprovals"], tabs: {} };
    for (const roleNav of [ACCOUNTANT_DEFAULT_NAV, wholeSection]) {
      expect(tabsForSection("attendanceApprovals", null, { roleNav }).map((t) => t.key)).not.toContain("lawTracking");
      expect(isAdminPathAllowed({ pathname: "/admin/law-tracking", roleNav, modules: {} })).toBe(false);
      expect(isAdminPathAllowed({ pathname: "/admin/law-tracking?view=updates", roleNav, modules: {} })).toBe(false);
    }
    // 開放整個新分區＝該區 HR 限定以外的全部分頁
    expect(tabsForSection("attendanceApprovals", null, { roleNav: wholeSection }).map((t) => t.key)).toEqual(["approvals", "punches", "statements", "worklog", "balances", "settlement", "duty"]);
    expect(isAdminPathAllowed({ pathname: "/admin/law-tracking", roleNav: null, modules: {} })).toBe(true);
    expect(isHrOnlyAdminPath("/admin/law-tracking")).toBe(true);
  });

  it("相似前綴不互相污染：payroll／leave-*／attendance-*", () => {
    expect(resolveAdminPath("/admin/payroll")).toMatchObject({ section: "peoplePayroll", tab: "payroll", title: "月結發薪" });
    expect(resolveAdminPath("/admin/leave-settlement")).toMatchObject({ section: "attendanceApprovals", tab: "settlement" });
    expect(resolveAdminPath("/admin/leave-types")).toMatchObject({ section: "settings", tab: "leaveTypes" });
    expect(resolveAdminPath("/admin/leave-balances")).toMatchObject({ section: "attendanceApprovals", tab: "balances" });
    // 員工假別內頁：歸在假別餘額底下、返回回總覽（2026-10-27）。
    expect(resolveAdminPath("/admin/leave-balances/abc")).toMatchObject({
      section: "attendanceApprovals",
      tab: "balances",
      isDetail: true,
      title: "員工假別明細",
      parentPath: "/admin/leave-balances",
    });
    expect(resolveAdminPath("/admin/attendance-settlement")).toMatchObject({
      section: "attendanceApprovals",
      tab: "attendanceSettlement",
      module: "attendanceSettlement",
    });
    expect(resolveAdminPath("/admin/attendance-statements")).toMatchObject({ section: "attendanceApprovals", tab: "statements", title: "出勤統計表" });
    // 2026-11-09 遲到說明併入打卡紀錄（?view=late）：轉址目標解析成打卡紀錄分頁。
    expect(resolveAdminPath("/admin/punch-records?view=late")).toMatchObject({ section: "attendanceApprovals", tab: "punches" });
    expect(ADMIN_ROUTES.some((r) => r.prefix === "/admin/late-reports")).toBe(false);
  });

  it("query／尾斜線不影響：/admin/approvals?status=all 是簽核分頁", () => {
    expect(resolveAdminPath("/admin/approvals?status=all")).toMatchObject({ section: "attendanceApprovals", tab: "approvals", title: "簽核" });
    expect(resolveAdminPath("/admin/approvals/")).toEqual(resolveAdminPath("/admin/approvals"));
  });

  it("隱藏模組的路由帶 module，一般分頁沒有", () => {
    expect(resolveAdminPath("/admin/kpi").module).toBe("kpi");
    expect(resolveAdminPath("/admin/recruitment").module).toBe("recruitment");
    expect(resolveAdminPath("/admin/employee-mail").module).toBe("employeeMail");
    expect(resolveAdminPath("/admin/dashboard").module).toBe("dashboard");
    expect(resolveAdminPath("/admin/ai").module).toBe("ai");
    expect(resolveAdminPath("/admin/employees").module).toBeUndefined();
    expect(sectionForPath("/admin/kpi").key).toBe("peoplePayroll");
  });
});

describe("resolveAdminPath：detail 頁（isDetail／parentPath／title）", () => {
  it("/admin/projects/[id] → 專案明細，父分頁 projects", () => {
    const resolved = resolveAdminPath("/admin/projects/abc-123");
    expect(resolved).toMatchObject({
      section: "finance",
      tab: "projects",
      sub: null,
      title: "專案明細",
      isDetail: true,
      parentPath: "/admin/projects",
      narrow: false,
    });
    expect(resolved.desc).toBeUndefined();
    expect(resolved.route.prefix).toBe("/admin/projects");
  });

  it("/admin/projects/[id]/application → pattern 路由：專案申請單，父路徑是專案明細", () => {
    const resolved = resolveAdminPath("/admin/projects/abc-123/application");
    expect(resolved).toMatchObject({
      section: "finance",
      tab: "projects",
      title: "專案申請單",
      isDetail: true,
      parentPath: "/admin/projects/abc-123",
    });
    expect(resolved.route.pattern).toBeInstanceOf(RegExp);
    expect(resolveAdminPath("/admin/projects/abc-123/application/")).toEqual(resolved);
    // 不是 application 的子路徑仍是專案明細
    expect(resolveAdminPath("/admin/projects/abc-123/other")).toMatchObject({ title: "專案明細", isDetail: true });
  });

  it("/admin/disbursements/[id] → 匯款單，父分頁 disbursements／list", () => {
    expect(resolveAdminPath("/admin/disbursements/9f")).toMatchObject({
      tab: "disbursements",
      sub: "list",
      title: "匯款單",
      isDetail: true,
      parentPath: "/admin/disbursements",
    });
  });

  it("/admin/bonus-runs/[id] → 獎金批次", () => {
    expect(resolveAdminPath("/admin/bonus-runs/2026-q1")).toMatchObject({
      tab: "bonus",
      title: "獎金批次",
      isDetail: true,
      // 2026-10-27 獎金季發放併入獎金分潤：返回鍵回合併頁
      parentPath: "/admin/bonus-sheet",
    });
  });

  it("/admin/bonus-sheet → 獎金分潤（併入獎金季發放後的單一分頁）", () => {
    expect(resolveAdminPath("/admin/bonus-sheet")).toMatchObject({ section: "finance", tab: "bonus", title: "獎金分潤", isDetail: false });
  });

  it("2026-11-09 出勤月表併入出勤統計表：/admin/attendance-sheets 不再是分頁（走轉址）", () => {
    expect(resolveAdminPath("/admin/attendance-sheets").tab).not.toBe("sheets");
    expect(ADMIN_ROUTES.some((r) => r.prefix.startsWith("/admin/attendance-sheets"))).toBe(false);
  });

  it("/admin/employees/[id] → 員工資料（2026-10-26 員工內頁）", () => {
    expect(resolveAdminPath("/admin/employees/e1")).toMatchObject({
      section: "peoplePayroll",
      tab: "employees",
      title: "員工資料",
      isDetail: true,
      parentPath: "/admin/employees",
    });
  });

  it("/admin/clients/[id]、/admin/vendors/[id] → 名冊底下的內頁，返回鍵回原列表（2026-10-27）", () => {
    expect(resolveAdminPath("/admin/clients/c1")).toMatchObject({
      section: "finance",
      tab: "directory",
      sub: "clients",
      title: "客戶資料",
      isDetail: true,
      parentPath: "/admin/clients",
    });
    expect(resolveAdminPath("/admin/clients/new")).toMatchObject({ sub: "clients", isDetail: true, parentPath: "/admin/clients" });
    expect(resolveAdminPath("/admin/vendors/v1")).toMatchObject({
      section: "finance",
      tab: "directory",
      sub: "vendors",
      title: "廠商資料",
      isDetail: true,
      parentPath: "/admin/vendors",
    });
    expect(resolveAdminPath("/admin/vendors/new?kind=technician")).toMatchObject({ sub: "vendors", parentPath: "/admin/vendors" });
    // 列表本身不是 detail（頁首照舊是名冊標題）。
    expect(resolveAdminPath("/admin/clients")).toMatchObject({ title: "客戶名冊", isDetail: false, parentPath: null });
    expect(resolveAdminPath("/admin/vendors")).toMatchObject({ title: "廠商名冊 · 名片建檔", isDetail: false, parentPath: null });
  });

  it("會計能開名冊列表就能開名冊內頁（跟著父分頁走）", () => {
    const nav = roleNavOf("accountant", null);
    expect(isAdminPathAllowed({ pathname: "/admin/clients", roleNav: nav })).toBe(isAdminPathAllowed({ pathname: "/admin/clients/c1", roleNav: nav }));
    expect(isAdminPathAllowed({ pathname: "/admin/vendors", roleNav: nav })).toBe(isAdminPathAllowed({ pathname: "/admin/vendors/new", roleNav: nav }));
  });

  it("/admin/announcements/[id] → 公告版本與簽收", () => {
    expect(resolveAdminPath("/admin/announcements/a1")).toMatchObject({
      section: "announce",
      tab: "announcements",
      title: "公告版本與簽收",
      isDetail: true,
      parentPath: "/admin/announcements",
    });
  });

  it("沒有 detail 的分頁其子路徑不是 detail（title 沿用分頁、parentPath null）", () => {
    expect(resolveAdminPath("/admin/departments/zzz")).toMatchObject({
      tab: "departments",
      isDetail: false,
      parentPath: null,
    });
  });

  it("parentPathFor：非 detail → null；detail → 去掉最後一段（query／尾斜線不影響）", () => {
    expect(parentPathFor("/admin/projects")).toBe(null);
    expect(parentPathFor("/admin")).toBe(null);
    expect(parentPathFor("/admin/whatever")).toBe(null);
    expect(parentPathFor("/admin/employees")).toBe(null);
    expect(parentPathFor("/admin/projects/abc")).toBe("/admin/projects");
    expect(parentPathFor("/admin/projects/abc/application?print=1")).toBe("/admin/projects/abc");
    expect(parentPathFor("/admin/leave-balances/9f/")).toBe("/admin/leave-balances");
  });
});

describe("ADMIN_SECTIONS", () => {
  it("7 個分區、順序固定、href 不重複且都解析回自己的分區", () => {
    expect(ADMIN_SECTIONS).toHaveLength(7);
    expect(ADMIN_SECTIONS.map((s) => s.key)).toEqual(SECTION_KEYS);
    const hrefs = ADMIN_SECTIONS.map((s) => s.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
    for (const section of ADMIN_SECTIONS) {
      expect(section.icon).toBe(section.key);
      expect(section.label.length).toBeGreaterThan(0);
      expect(section.desc.length).toBeGreaterThan(0);
      expect(resolveAdminPath(section.href).section).toBe(section.key);
    }
  });

  it("分區 href 是該區第一個非隱藏分頁（home 是 /admin）", () => {
    expect(ADMIN_SECTIONS[0]).toMatchObject({ key: "home", href: "/admin" });
    for (const section of ADMIN_SECTIONS.slice(1)) {
      expect(tabsForSection(section.key, null)[0]?.href).toBe(section.href);
    }
  });
});

describe("ADMIN_TABS／tabsForSection／subTabsFor", () => {
  it("finance 6 個分頁 key 順序固定（2026-12-27 老闆總覽置頂；（請款與放款合一；款項往來只給平台管理員；獎金季發放併入獎金分潤，key 沿用 bonus；集團總覽 2026-10-27 移到首頁）", () => {
    expect(ADMIN_TABS.finance.find((t) => t.key === "disbursements")).toMatchObject({ label: "請款與放款", href: "/admin/disbursements" });
    expect(ADMIN_TABS.finance.map((t) => t.key)).toEqual([
      "overview",
      "projects",
      "disbursements",
      "cashflow",
      "bonus",
      "directory",
    ]);
    expect(tabsForSection("finance", null).map((t) => t.key)).toEqual(ADMIN_TABS.finance.map((t) => t.key));
  });

  it("每個分區的分頁 key 與 href（含子分頁）全站不重複，且都在 /admin/ 下", () => {
    const hrefs: string[] = [];
    for (const key of SECTION_KEYS) {
      const tabs = ADMIN_TABS[key];
      expect(new Set(tabs.map((t) => t.key)).size).toBe(tabs.length);
      for (const tab of tabs) {
        expect(tab.href.startsWith("/admin/")).toBe(true);
        if (tab.children && tab.children.length > 0) {
          expect(tab.children[0]?.href).toBe(tab.href);
          for (const child of tab.children) hrefs.push(child.href);
        } else {
          hrefs.push(tab.href);
        }
      }
    }
    expect(new Set(hrefs).size).toBe(hrefs.length);
    expect(ADMIN_TABS.home).toEqual([]);
  });

  it("發薪相關分頁（2026-11-09 合併）：只剩 月結發薪 → 費用與給付", () => {
    expect(ADMIN_TABS.peoplePayroll.slice(1, 3).map((t) => `${t.key}:${t.label}:${t.href}`)).toEqual(["payroll:月結發薪:/admin/payroll", "expenses:費用與給付:/admin/expenses"]);
    expect(subTabsFor("peoplePayroll", "payroll")).toEqual([]);
    expect(subTabsFor("peoplePayroll", "expenses")).toEqual([]);
  });

  it("tabsForSection('peoplePayroll')：預設 4 個；{recruitment:true} 加進來且順序照表", () => {
    expect(tabsForSection("peoplePayroll", null).map((t) => t.key)).toEqual(["employees", "payroll", "expenses", "departments"]);
    expect(tabsForSection("peoplePayroll", {}).map((t) => t.key)).toEqual(["employees", "payroll", "expenses", "departments"]);
    expect(tabsForSection("peoplePayroll", { recruitment: true }).map((t) => t.key)).toEqual([
      "employees",
      "payroll",
      "expenses",
      "departments",
      "recruitment",
    ]);
    expect(tabsForSection("peoplePayroll", { employeeMail: true, kpi: true, recruitment: true }).map((t) => t.key)).toEqual([
      "employees",
      "payroll",
      "expenses",
      "departments",
      "recruitment",
      "kpi",
      "employeeMail",
    ]);
    // false／非 boolean 都算未啟用
    expect(tabsForSection("peoplePayroll", { kpi: false }).map((t) => t.key)).toEqual(["employees", "payroll", "expenses", "departments"]);
  });

  it("includeTab 強制保留目前所在的隱藏分頁；不認得的 key／null 沒作用", () => {
    expect(tabsForSection("peoplePayroll", {}, { includeTab: "kpi" }).map((t) => t.key)).toEqual([
      "employees",
      "payroll",
      "expenses",
      "departments",
      "kpi",
    ]);
    expect(tabsForSection("peoplePayroll", {}, { includeTab: null }).map((t) => t.key)).toEqual(["employees", "payroll", "expenses", "departments"]);
    expect(tabsForSection("peoplePayroll", {}, { includeTab: "nope" })).toHaveLength(4);
    expect(tabsForSection("system", null, { includeTab: "ai" }).map((t) => t.key)).toEqual([
      "reports",
      "unapprovedOvertime",
      "audit",
      "backups",
      "notifications",
      "ai",
    ]);
    expect(tabsForSection("announce", { knowledge: true }).map((t) => t.key)).toEqual(["announcements", "companyInfo", "knowledge"]);
  });

  it("subTabsFor：有 children 回子分頁（含 href）、沒有回 []、null 回 []", () => {
    expect(subTabsFor("finance", "disbursements")).toEqual([
      expect.objectContaining({ key: "list", label: "請款與放款", href: "/admin/disbursements" }),
      expect.objectContaining({ key: "approvals", label: "待簽核", href: "/admin/disbursements/approvals" }),
      expect.objectContaining({ key: "pivot", label: "年度總覽", href: "/admin/disbursements/pivot" }),
    ]);
    expect(subTabsFor("finance", "reports")).toEqual([]);
    expect(subTabsFor("finance", "directory").map((s) => s.key)).toEqual(["clients", "vendors", "companies"]);
    expect(subTabsFor("announce", "knowledge").map((s) => s.key)).toEqual(["docs", "ask"]);
    expect(subTabsFor("finance", "projects")).toEqual([]);
    expect(subTabsFor("finance", null)).toEqual([]);
    expect(subTabsFor("home", undefined)).toEqual([]);
  });

  it("narrow 只有 shifts／essTabs／optionLists／aiAccess／公務車設定／advanced 六頁", () => {
    const narrowRoutes = ADMIN_ROUTES.filter((r) => r.narrow).map((r) => r.prefix);
    expect(narrowRoutes).toEqual([
      "/admin/shifts",
      "/admin/module-settings/ess-tabs",
      "/admin/option-lists",
      "/admin/settings/ai-access",
      "/admin/vehicles/settings",
      "/admin/settings/advanced",
    ]);
    expect(resolveAdminPath("/admin/shifts").narrow).toBe(true);
    expect(resolveAdminPath("/admin/employees").narrow).toBe(false);
  });
});

describe("角色導覽：ACCOUNTANT_DEFAULT_NAV／roleNavOf／sectionsForRole／tabsForSection({ roleNav })", () => {
  const NAV = ACCOUNTANT_DEFAULT_NAV;

  it("會計預設範圍不含 bonus／月結發薪；人事與薪資只有「員工」「費用與給付」；分區只有 首頁、專案與財務、出勤與簽核、人事與薪資、設定（只有選項清單）", () => {
    expect(NAV.sections).toEqual(["home", "finance", "attendanceApprovals", "peoplePayroll", "settings"]);
    const finance = tabsForSection("finance", null, { roleNav: NAV }).map((t) => t.key);
    expect(finance).not.toContain("bonus");
    expect(finance).toEqual(["overview", "projects", "disbursements", "directory"]);
    const payroll = tabsForSection("peoplePayroll", null, { roleNav: NAV }).map((t) => t.key);
    expect(payroll).toEqual(["employees", "expenses"]);
    expect(payroll).not.toContain("payroll");
    // 出勤統計表：會計可看（金額在 API 端遮成「—」）。
    expect(tabsForSection("attendanceApprovals", null, { roleNav: NAV }).map((t) => t.key)).toEqual(["statements"]);
    expect(tabsForSection("peoplePayroll", { recruitment: true }, { roleNav: NAV }).map((t) => t.key)).toEqual(["employees", "expenses"]);
    // 設定區只開選項清單（客戶分類的管理權限比照客戶名冊的寫入）＋個人頁「AI 連接」（personal：管自己的金鑰，任何角色都有）；
    // 假別、班別、規則參數、進階功能等仍是 HR 專屬
    expect(tabsForSection("settings", null, { roleNav: NAV }).map((t) => t.key)).toEqual(["optionLists", "aiAccess"]);
    // 沒列在 tabs 的分區＝該區全部（module 開關照舊）
    expect(tabsForSection("system", null, { roleNav: NAV }).map((t) => t.key)).toEqual(["reports", "audit", "backups", "notifications"]);
    // includeTab 仍強制保留（直開未開放網址時分頁列標「未開放」）
    expect(tabsForSection("peoplePayroll", null, { roleNav: NAV, includeTab: "payroll" }).map((t) => t.key)).toEqual(["employees", "payroll", "expenses"]);
  });

  it("個人頁 AI 連接（personal）：會計範圍再怎麼限縮，直開網址都放行", () => {
    expect(isAdminPathAllowed({ pathname: "/admin/settings/ai-access", roleNav: { sections: ["home"], tabs: {} } })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/settings/advanced", roleNav: { sections: ["home"], tabs: {} } })).toBe(false);
  });

  it("sectionsForRole：null → 7 個分區原樣；會計 → 5 個且 href 改成該區第一個可見分頁", () => {
    expect(sectionsForRole(null)).toEqual([...ADMIN_SECTIONS]);
    expect(sectionsForRole(undefined).map((s) => s.key)).toEqual(SECTION_KEYS);
    const acc = sectionsForRole(NAV);
    expect(acc.map((s) => s.key)).toEqual(["home", "finance", "attendanceApprovals", "peoplePayroll", "settings"]);
    expect(acc.map((s) => s.href)).toEqual([
      "/admin",
      "/admin/finance",
      "/admin/attendance-statements",
      "/admin/employees",
      "/admin/option-lists",
    ]);
    // 分區被列了但一個分頁都不剩 → 不列
    expect(sectionsForRole({ sections: ["home", "system"], tabs: { system: ["nope"] } }).map((s) => s.key)).toEqual(["home"]);
  });

  it("hrOnly 目前只有「未核准加班」報表（2026-11；集團總覽 2026-10-27 移到首頁；獎金分潤同日併入、改在頁內區塊守門，見 lib/bonus-page-access.ts）", () => {
    const hrOnlyKeys = (Object.values(ADMIN_TABS).flat() as Array<{ key: string; hrOnly?: boolean }>).filter((t) => t.hrOnly).map((t) => t.key);
    // 2026-11-17：特殊假別（API requireHrAdmin）也是 hrOnly；2026-12-24 法規更新同。
    // 2026-12-27：款項往來（另有 groupOverview，只給平台管理員）；法規追蹤（重用法規更新的 API，同樣 requireHrAdmin）。
    expect(hrOnlyKeys).toEqual(["cashflow", "special", "lawTracking", "payroll", "lawWatch", "unapprovedOvertime"]);
    expect(ADMIN_TABS.finance.find((t) => t.key === "bonus")).toMatchObject({ href: "/admin/bonus-sheet" });
    expect(ADMIN_TABS.finance.find((t) => t.key === "bonus")).not.toHaveProperty("hrOnly");
    expect(ADMIN_TABS.finance.find((t) => t.key === "bonus")).not.toHaveProperty("groupFinancials");

    // 獎金分潤不再 hrOnly：HR 看得到；會計預設範圍沒開 bonus 不列；自訂成「整個財務分區」就列（同原「獎金季發放」，頁內兩塊對會計仍不畫）
    expect(tabsForSection("finance", null).map((t) => t.key)).toContain("bonus");
    expect(tabsForSection("finance", null, { roleNav: null }).map((t) => t.key)).toContain("bonus");
    expect(tabsForSection("finance", null, { roleNav: NAV }).map((t) => t.key)).not.toContain("bonus");
    const custom = roleNavOf("accountant", { roles: { accountant: { sections: ["finance"] } } });
    const customFinance = tabsForSection("finance", null, { roleNav: custom }).map((t) => t.key);
    expect(customFinance).toEqual(["overview", "projects", "disbursements", "bonus", "directory"]);
    // 舊設定殘留的 bonusSheet／groupOverview（已不存在的分頁）明列進白名單也不會冒出來
    const listed = roleNavOf("accountant", { roles: { accountant: { sections: ["finance"], tabs: { finance: ["projects", "bonusSheet", "groupOverview"] } } } });
    expect(tabsForSection("finance", null, { roleNav: listed }).map((t) => t.key)).toEqual(["projects"]);
    // includeTab（直開網址）仍會把沒開放的分頁塞回分頁列，讓 AdminShell 標「未開放」
    expect(tabsForSection("finance", null, { roleNav: NAV, includeTab: "bonus" }).map((t) => t.key)).toContain("bonus");
  });

  it("roleNavOf：非會計 → null；會計沒設定 → 預設；features.roles.accountant 有效時整鍵覆蓋（只收認得的 key、補 home）", () => {
    expect(roleNavOf("hr_admin", { roles: { accountant: { sections: ["finance"] } } })).toBeNull();
    expect(roleNavOf("platform_admin", null)).toBeNull();
    expect(roleNavOf("employee", {})).toBeNull();
    expect(roleNavOf(null, {})).toBeNull();
    expect(roleNavOf("accountant", null)).toBe(NAV);
    expect(roleNavOf("accountant", {})).toBe(NAV);
    expect(roleNavOf("accountant", { roles: { accountant: "finance" } })).toBe(NAV);
    expect(roleNavOf("accountant", { roles: { accountant: { sections: ["system", "finance", "bogus"], tabs: { finance: ["projects"], bogus: ["x"], system: "all" } } } })).toEqual({
      sections: ["home", "finance", "system"],
      tabs: { finance: ["projects"] },
    });
    // 只帶 tabs → sections 退回預設的分區清單（合併前沒列 tabs 的舊分區＝當時那一區的全部分頁）
    expect(roleNavOf("accountant", { roles: { accountant: { tabs: { people: ["employees", "departments"] } } } })).toEqual({
      sections: NAV.sections,
      tabs: {
        attendanceApprovals: ["punches", "statements", "worklog", "attendanceSettlement", "duty"],
        peoplePayroll: ["expenses", "employees", "departments"],
      },
    });
  });
});

describe("isAdminPathAllowed：直開網址的角色守門（2026-09-23 驗收修正）", () => {
  const NAV = ACCOUNTANT_DEFAULT_NAV;
  const allowed = (pathname: string, roleNav = NAV) => isAdminPathAllowed({ pathname, roleNav });

  it("會計：bonus-runs／payroll／payslips 與其他未開放分區 → false", () => {
    for (const path of [
      "/admin/bonus-runs",
      "/admin/bonus-runs/2026-q1",
      "/admin/payroll",
      "/admin/payslips",
      "/admin/payroll-tax",
      "/admin/festival-bonuses",
      "/admin/overtime-settlements",
      "/admin/approvals",
      "/admin/punch-records",
      "/admin/departments",
      "/admin/announcements",
      "/admin/leave-types",
      // 設定區只開選項清單，其餘（班別、行事曆、規則參數、員工端功能開放、進階功能）仍是 HR 專屬
      "/admin/shifts",
      "/admin/calendar",
      "/admin/module-settings",
      "/admin/module-settings/ess-tabs",
      "/admin/settings/advanced",
      "/admin/backups",
      "/admin/reports",
      "/admin/whatever",
    ]) {
      expect(allowed(path), path).toBe(false);
    }
  });

  it("會計：首頁、projects/[id]、disbursements/approvals、employees 與其他開放分頁（含子路徑）→ true", () => {
    for (const path of [
      "/admin",
      "/admin/",
      "/admin?x=1",
      "/admin/projects",
      "/admin/projects/abc-123",
      "/admin/projects/abc-123/application",
      "/admin/projects/receivables",
      "/admin/disbursements",
      "/admin/disbursements/approvals",
      "/admin/disbursements/pivot",
      "/admin/disbursements/9f",
      "/admin/clients",
      "/admin/vendors",
      "/admin/companies",
      // 客戶分類的管理權限比照客戶名冊的寫入：客戶名冊的「管理分類」連結會連到這裡
      "/admin/option-lists",
      "/admin/attendance-statements",
      "/admin/expenses",
      // 2026-11-09 預支併入「費用與給付」：舊網址轉到 ?section=advances
      "/admin/expenses?section=advances",
      "/admin/employees",
      "/admin/employees/zzz",
    ]) {
      expect(allowed(path), path).toBe(true);
    }
  });

  it("獎金分潤（2026-10-27 併入後不再 hrOnly）：會計預設範圍直開 → false；自訂成整個財務分區 → true；HR → true", () => {
    expect(allowed("/admin/bonus-sheet")).toBe(false);
    const wholeFinance = roleNavOf("accountant", { roles: { accountant: { sections: ["finance"] } } });
    expect(allowed("/admin/bonus-sheet", wholeFinance ?? NAV)).toBe(true);
    expect(allowed("/admin/bonus-runs/r1", wholeFinance ?? NAV)).toBe(true);
    expect(allowed("/admin/disbursements", wholeFinance ?? NAV)).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/bonus-sheet", roleNav: null })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/bonus-sheet", roleNav: roleNavOf("hr_admin", null) })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/bonus-sheet", roleNav: roleNavOf("platform_admin", {}) })).toBe(true);
  });

  it("hr_admin／platform_admin（roleNav null）→ 一律 true，含隱藏模組與未知路徑", () => {
    expect(isAdminPathAllowed({ pathname: "/admin/bonus-runs", roleNav: roleNavOf("hr_admin", null) })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/payroll", roleNav: roleNavOf("platform_admin", {}) })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/kpi", roleNav: null, modules: {} })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/whatever", roleNav: undefined })).toBe(true);
  });

  it("自訂範圍：分區沒列 tabs＝整區開放（module 開關照舊）；不在分頁清單的子分頁不因前綴放行", () => {
    const nav = roleNavOf("accountant", {
      roles: { accountant: { sections: ["finance", "system"], tabs: { finance: ["projects"] } } },
    });
    expect(isAdminPathAllowed({ pathname: "/admin/projects/abc", roleNav: nav })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/disbursements", roleNav: nav })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/reports", roleNav: nav })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/audit-logs", roleNav: nav })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/ai", roleNav: nav })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/ai", roleNav: nav, modules: { ai: true } })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/employees", roleNav: nav })).toBe(false);
    // 租戶自訂範圍沒列 settings 的會計：選項清單也不開（直開網址只看到「未開放」，API 仍是 requireFinance 層）
    expect(isAdminPathAllowed({ pathname: "/admin/option-lists", roleNav: nav })).toBe(false);
    const withSettings = roleNavOf("accountant", { roles: { accountant: { sections: ["settings"], tabs: { settings: ["optionLists"] } } } });
    expect(isAdminPathAllowed({ pathname: "/admin/option-lists", roleNav: withSettings })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/shifts", roleNav: withSettings })).toBe(false);
  });

  it("首頁老闆看板：會計看不到獎金／快照兩張（目標頁未開放），放款／未收款看得到", () => {
    expect(allowed("/admin/bonus-runs")).toBe(false);
    expect(allowed("/admin/backups")).toBe(false);
    expect(allowed("/admin/disbursements")).toBe(true);
    // 未收款卡片改連到合併頁的應收催收子檢視（query 不影響可見性判斷）
    expect(allowed("/admin/disbursements?view=receivables")).toBe(true);
    for (const href of ["/admin/bonus-runs", "/admin/backups", "/admin/approvals", "/admin/company-info"]) {
      expect(isAdminPathAllowed({ pathname: href, roleNav: null }), href).toBe(true);
    }
  });
});

describe("ADMIN_MODULES／isModuleEnabled／adminModulesOf", () => {
  it("9 個隱藏模組，每個對到一條帶 module 的路由（href／section 一致）", () => {
    expect(ADMIN_MODULES).toHaveLength(9);
    expect(ADMIN_MODULES.map((m) => m.key)).toEqual([
      "recruitment",
      "kpi",
      "ai",
      "knowledge",
      "dashboard",
      "employeeMail",
      "attendanceSettlement",
      "vehicles",
      "worklog",
    ]);
    for (const mod of ADMIN_MODULES) {
      const routes = ADMIN_ROUTES.filter((r) => r.module === mod.key && r.prefix === mod.href);
      expect(routes, mod.key).toHaveLength(1);
      expect(routes[0]?.section).toBe(mod.section);
      expect(mod.label.length).toBeGreaterThan(0);
      expect(mod.desc.length).toBeGreaterThan(0);
    }
    // 帶 module 的路由只會是這 9 個模組（knowledge 有 docs／ask 兩條；vehicles 有車輛／預約／紀錄／設定四條）
    const moduleRoutes = ADMIN_ROUTES.filter((r) => r.module);
    expect(moduleRoutes).toHaveLength(13);
    expect(new Set(moduleRoutes.map((r) => r.module))).toEqual(new Set(ADMIN_MODULES.map((m) => m.key)));
  });

  it("isModuleEnabled：無 key → true；有 key → 必須 === true", () => {
    expect(isModuleEnabled(null)).toBe(true);
    expect(isModuleEnabled({}, undefined)).toBe(true);
    expect(isModuleEnabled({ kpi: true }, "kpi")).toBe(true);
    expect(isModuleEnabled({ kpi: false }, "kpi")).toBe(false);
    expect(isModuleEnabled({}, "kpi")).toBe(false);
    expect(isModuleEnabled(null, "kpi")).toBe(false);
    expect(isModuleEnabled(undefined, "ai")).toBe(false);
  });

  it("adminModulesOf：只收 boolean 且認得的 key；null／undefined／格式不對 → {}", () => {
    expect(adminModulesOf({ adminModules: { kpi: true, ai: "yes" } })).toEqual({ kpi: true });
    expect(adminModulesOf({ adminModules: { kpi: false, dashboard: true, foo: true } })).toEqual({ kpi: false, dashboard: true });
    expect(adminModulesOf(null)).toEqual({});
    expect(adminModulesOf(undefined)).toEqual({});
    expect(adminModulesOf({})).toEqual({});
    expect(adminModulesOf({ adminModules: "kpi" })).toEqual({});
    expect(adminModulesOf({ adminModules: ["kpi"] })).toEqual({});
    expect(adminModulesOf({ adminModules: null })).toEqual({});
  });
});

describe("ADMIN_ROUTES", () => {
  it("首頁精準路由只有一條；pattern 路由只有專案申請單與獎金批次明細；非 pattern 的 prefix 不重複", () => {
    expect(ADMIN_ROUTES.filter((r) => r.exact)).toEqual([{ prefix: "/admin", exact: true, section: "home", tab: null, title: "" }]);
    const patterns = ADMIN_ROUTES.filter((r) => r.pattern);
    expect(patterns).toHaveLength(2);
    expect(patterns[0]).toMatchObject({ prefix: "/admin/projects", section: "finance", tab: "projects", title: "專案申請單" });
    expect(patterns[1]).toMatchObject({ prefix: "/admin/bonus-runs", section: "finance", tab: "bonus", title: "獎金批次", parent: "/admin/bonus-sheet" });
    const prefixes = ADMIN_ROUTES.filter((r) => !r.pattern).map((r) => r.prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it("首頁以外每條路由都有 title 與 desc（pattern 路由除外），detail 的 title 不為空", () => {
    for (const route of ADMIN_ROUTES) {
      if (route.exact) continue;
      expect(route.title.length, route.prefix).toBeGreaterThan(0);
      if (!route.pattern) expect(route.desc?.length ?? 0, route.prefix).toBeGreaterThan(0);
      if (route.detail) expect(route.detail.title.length).toBeGreaterThan(0);
    }
  });

  it("11 種 detail：projects／disbursements list／客戶／廠商／假別餘額員工內頁／employees／announcements／公務車車輛／公務車用車紀錄／專案申請單／獎金批次", () => {
    const details = ADMIN_ROUTES.filter((r) => r.detail).map((r) => `${r.prefix}${r.pattern ? "#pattern" : ""}`);
    expect(details).toEqual([
      "/admin/projects",
      "/admin/disbursements",
      "/admin/clients",
      "/admin/vendors",
      "/admin/leave-balances",
      "/admin/employees",
      "/admin/announcements",
      "/admin/vehicles",
      "/admin/vehicles/trips",
      "/admin/projects#pattern",
      "/admin/bonus-runs#pattern",
    ]);
  });
});

describe("ADMIN_REDIRECTS 與 next.config.ts", () => {
  it("十九條轉址：company-space → admin、payslips → payroll、payroll-tax／festival-bonuses／overtime-settlements／advances → expenses?section=…、late-reports → punch-records?view=late、attendance-sheets（含 :id → ?sheet=:id）→ attendance-statements、form-records → approvals?status=all、org-chart → departments、onboarding／birthday-gifts → employees、projects/overview／annual／alerts、stamp-duty → projects、bonus-runs → bonus-sheet、projects/receivables → disbursements?view=receivables", () => {
    expect(ADMIN_REDIRECTS).toEqual([
      { source: "/admin/form-records", destination: "/admin/approvals?status=all" },
      { source: "/admin/org-chart", destination: "/admin/departments" },
      { source: "/admin/onboarding", destination: "/admin/employees" },
      { source: "/admin/birthday-gifts", destination: "/admin/employees" },
      { source: "/admin/projects/overview", destination: "/admin/projects" },
      { source: "/admin/projects/annual", destination: "/admin/projects" },
      { source: "/admin/projects/alerts", destination: "/admin/projects" },
      { source: "/admin/stamp-duty", destination: "/admin/projects" },
      { source: "/admin/bonus-runs", destination: "/admin/bonus-sheet" },
      { source: "/admin/projects/receivables", destination: "/admin/disbursements?view=receivables" },
      { source: "/admin/attendance-sheets", destination: "/admin/attendance-statements" },
      { source: "/admin/attendance-sheets/:id", destination: "/admin/attendance-statements?sheet=:id" },
      { source: "/admin/late-reports", destination: "/admin/punch-records?view=late" },
      { source: "/admin/payslips", destination: "/admin/payroll" },
      { source: "/admin/payroll-tax", destination: "/admin/expenses?section=tax" },
      { source: "/admin/festival-bonuses", destination: "/admin/expenses?section=festival" },
      { source: "/admin/overtime-settlements", destination: "/admin/expenses?section=overtime" },
      { source: "/admin/advances", destination: "/admin/expenses?section=advances" },
      { source: "/admin/company-space", destination: "/admin" },
    ]);
    // 轉址目標都解析得到自己的路由
    for (const redirect of ADMIN_REDIRECTS) {
      const target = normalizeAdminPath(redirect.destination);
      expect(resolveAdminPath(target).route.prefix).toBe(target);
    }
  });

  it("next.config.ts 的 redirects() 與 ADMIN_REDIRECTS 一致（permanent:false）", async () => {
    expect(typeof nextConfig.redirects).toBe("function");
    const redirects = await nextConfig.redirects!();
    expect(redirects).toEqual(ADMIN_REDIRECTS.map((r) => ({ ...r, permanent: false })));
  });
});

describe("檔案系統覆蓋（app/admin/**/page.tsx）", () => {
  it("每個靜態頁面路徑都有自己的路由（route.prefix === path）；/admin 與兩個轉址頁除外", () => {
    const pages = staticAdminPages(ADMIN_APP_DIR, "/admin");
    expect(pages.length).toBeGreaterThanOrEqual(40);
    expect(pages).toContain("/admin");
    const skip = new Set<string>(["/admin", ...ADMIN_REDIRECTS.map((r) => r.source)]);
    const missing = pages.filter((path) => !skip.has(path) && resolveAdminPath(path).route.prefix !== path);
    expect(missing).toEqual([]);
  });

  it("路由表裡的每個 prefix 都有頁面（尚未建立的新頁除外）", () => {
    const pages = new Set(staticAdminPages(ADMIN_APP_DIR, "/admin"));
    // 2026-09-23：WP6／WP7／WP8 的四頁（disbursements/approvals、festival-bonuses、
    // overtime-settlements、duty-rosters）已建，從豁免名單移除，讓本案例真的檢查它們。
    const pending = new Set([
      "/admin/settings/advanced",
      "/admin/module-settings/ess-tabs",
    ]);
    // 帶 query 的分頁（工作日誌 /admin/punch-records?view=worklog）以去掉 query 的路徑比對頁面。
    const orphan = ADMIN_ROUTES.filter((r) => !r.pattern && !pages.has(normalizeAdminPath(r.prefix)) && !pending.has(r.prefix)).map((r) => r.prefix);
    expect(orphan).toEqual([]);
  });
});

describe("HR 限定頁（hrOnly）：會計可用範圍的設定與直開被擋的提示（2026-10-11）", () => {
  const HR_ONLY_TABS = (Object.entries(ADMIN_TABS) as Array<[AdminSectionKey, readonly (typeof ADMIN_TABS)[AdminSectionKey][number][]]>).flatMap(
    ([section, tabs]) => tabs.filter((tab) => tab.hrOnly).map((tab) => ({ section, tab })),
  );

  it("configurableTabsForRole：「會計可用範圍」可勾選的分頁排除 hrOnly（財務分區是款項往來），其餘照表、順序不變", () => {
    const finance = configurableTabsForRole("finance").map((t) => t.key);
    expect(finance).not.toContain("groupOverview");
    expect(finance).not.toContain("bonusSheet");
    expect(finance).toEqual(ADMIN_TABS.finance.filter((t) => t.key !== "cashflow").map((t) => t.key));
    expect(finance).toEqual(expect.arrayContaining(["projects", "disbursements", "bonus", "directory"]));
    // 沒有 hrOnly 分頁的分區：跟 ADMIN_TABS 完全一樣
    for (const section of SECTION_KEYS) {
      const expected = ADMIN_TABS[section].filter((t) => !t.hrOnly).map((t) => t.key);
      expect(configurableTabsForRole(section).map((t) => t.key), section).toEqual(expected);
    }
    // 任何 hrOnly 分頁都不會出現在可勾選清單
    for (const { section, tab } of HR_ONLY_TABS) {
      expect(configurableTabsForRole(section).map((t) => t.key)).not.toContain(tab.key);
    }
  });

  it("nextRoleTabs：勾／取消單一分頁——沒有 tabs 鍵（＝全部）先展開再加減，只算可勾選的分頁，照表順序", () => {
    const configurable = configurableTabsForRole("finance").map((t) => t.key);
    // 原本沒有 tabs 鍵＝該區全部：取消 directory → 其餘全留，且不含已移除的 bonusSheet
    expect(nextRoleTabs("finance", undefined, "directory", false)).toEqual(configurable.filter((k) => k !== "directory"));
    expect(nextRoleTabs("finance", undefined, "directory", false)).not.toContain("bonusSheet");
    // 已有清單：再勾回來 → 照表順序插回去（不是接在最後）
    expect(nextRoleTabs("finance", ["projects", "bonus"], "disbursements", true)).toEqual(["projects", "disbursements", "bonus"]);
    // 取消清單裡的一個
    expect(nextRoleTabs("finance", ["projects", "disbursements", "bonus"], "disbursements", false)).toEqual(["projects", "bonus"]);
    // 重複勾／重複取消是冪等的
    expect(nextRoleTabs("finance", ["projects"], "projects", true)).toEqual(["projects"]);
    expect(nextRoleTabs("finance", ["projects"], "disbursements", false)).toEqual(["projects"]);
    // 取消到沒有 → 空陣列（該區沒有任何可見分頁）
    expect(nextRoleTabs("finance", ["projects"], "projects", false)).toEqual([]);
  });

  it("nextRoleTabs：殘留的 hrOnly／不認得的 key 順手丟掉；勾 hrOnly 的 key 不會加進去", () => {
    // 舊版設定頁可能把 groupOverview／bonusSheet（都已移除的分頁）展開進清單
    expect(nextRoleTabs("finance", ["projects", "groupOverview", "bonusSheet", "nope"], "disbursements", true)).toEqual(["projects", "disbursements"]);
    expect(nextRoleTabs("finance", ["projects", "groupOverview"], "projects", false)).toEqual([]);
    expect(nextRoleTabs("finance", ["projects"], "bonusSheet", true)).toEqual(["projects"]);
    expect(nextRoleTabs("finance", undefined, "bonusSheet", true)).toEqual(configurableTabsForRole("finance").map((t) => t.key));
  });

  it("舊分頁 key receivables（2026-10-27 併入請款與放款）：存過舊 key 的會計範圍視同勾了 disbursements", () => {
    expect(LEGACY_TAB_ALIASES).toEqual({
      receivables: "disbursements",
      sheets: "statements",
      advances: "expenses",
    });
    // 設定頁再勾／取消時舊 key 換成新 key，不會被當成不認得的 key 丟掉
    expect(nextRoleTabs("finance", ["projects", "receivables"], "directory", true)).toEqual(["projects", "disbursements", "directory"]);
    expect(nextRoleTabs("finance", ["projects", "receivables"], "disbursements", false)).toEqual(["projects"]);
    // 讀取端：只勾過「請款與未收款」的會計仍看得到合併後的頁（含舊網址轉過去的位置）
    const legacyOnly = roleNavOf("accountant", { roles: { accountant: { sections: ["finance"], tabs: { finance: ["projects", "receivables"] } } } });
    expect(tabsForSection("finance", null, { roleNav: legacyOnly }).map((t) => t.key)).toEqual(["projects", "disbursements"]);
    expect(isAdminPathAllowed({ pathname: "/admin/disbursements?view=receivables", roleNav: legacyOnly })).toBe(true);
    // 新舊 key 都有：去重
    const both = roleNavOf("accountant", { roles: { accountant: { sections: ["finance"], tabs: { finance: ["receivables", "disbursements"] } } } });
    expect(both?.tabs.finance).toEqual(["disbursements"]);
  });

  it("舊分頁 key sheets（2026-11-09 出勤月表併入出勤統計表）：只勾過出勤月表的會計看得到出勤統計表", () => {
    const legacyOnly = roleNavOf("accountant", { roles: { accountant: { sections: ["attendance"], tabs: { attendance: ["sheets"] } } } });
    expect(legacyOnly?.tabs.attendanceApprovals).toEqual(["statements"]);
    expect(tabsForSection("attendanceApprovals", null, { roleNav: legacyOnly }).map((t) => t.key)).toEqual(["statements"]);
    expect(isAdminPathAllowed({ pathname: "/admin/attendance-statements?employee=e1&period=2026-10", roleNav: legacyOnly })).toBe(true);
    expect(nextRoleTabs("attendanceApprovals", ["sheets"], "punches", true)).toEqual(["punches", "statements"]);
    // 遲到說明（lateReports）併入打卡紀錄：不對應成 punches（避免只給遲到說明的自訂角色被放大成整個打卡紀錄），舊 key 直接丟棄
    const lateOnly = roleNavOf("accountant", { roles: { accountant: { sections: ["attendance"], tabs: { attendance: ["lateReports"] } } } });
    expect(lateOnly?.tabs.attendanceApprovals ?? []).not.toContain("punches");
    expect(tabsForSection("attendanceApprovals", null, { roleNav: lateOnly }).map((t) => t.key)).not.toContain("punches");
  });

  it("舊分頁 key（2026-11-09 薪資與費用合併）：advances → expenses；payslips／tax／cash 刻意不設別名、直接丟棄（HR 專屬功能不放大成會計可見頁）", () => {
    const legacy = roleNavOf("accountant", { roles: { accountant: { sections: ["payroll"], tabs: { payroll: ["expenses", "advances"] } } } });
    expect(legacy?.tabs.peoplePayroll).toEqual(["expenses"]);
    expect(tabsForSection("peoplePayroll", null, { roleNav: legacy }).map((t) => t.key)).toEqual(["expenses"]);
    expect(isAdminPathAllowed({ pathname: "/admin/expenses?section=advances", roleNav: legacy })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/payroll", roleNav: legacy })).toBe(false);
    const advOnly = roleNavOf("accountant", { roles: { accountant: { sections: ["payroll"], tabs: { payroll: ["advances"] } } } });
    expect(tabsForSection("peoplePayroll", null, { roleNav: advOnly }).map((t) => t.key)).toEqual(["expenses"]);
    for (const dead of ["payslips", "tax", "cash"]) {
      const only = roleNavOf("accountant", { roles: { accountant: { sections: ["payroll"], tabs: { payroll: [dead] } } } });
      expect(only?.tabs.peoplePayroll ?? [], dead).not.toContain("payroll");
      expect(only?.tabs.peoplePayroll ?? [], dead).not.toContain("expenses");
      expect(tabsForSection("peoplePayroll", null, { roleNav: only }).map((t) => t.key), dead).toEqual([]);
    }
    // 月結發薪 hrOnly：自訂範圍勾 payroll 也不列、直開擋下
    const customPayroll = roleNavOf("accountant", { roles: { accountant: { sections: ["payroll"], tabs: { payroll: ["payroll", "expenses"] } } } });
    expect(tabsForSection("peoplePayroll", null, { roleNav: customPayroll }).map((t) => t.key)).toEqual(["expenses"]);
    expect(isAdminPathAllowed({ pathname: "/admin/payroll", roleNav: customPayroll })).toBe(false);
    expect(nextRoleTabs("peoplePayroll", ["tax", "cash", "advances"], "payroll", true)).toEqual(["expenses"]);
    // 會計預設：只開「費用與給付」，直開月結發薪 → false
    expect(isAdminPathAllowed({ pathname: "/admin/payroll", roleNav: ACCOUNTANT_DEFAULT_NAV })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/expenses", roleNav: ACCOUNTANT_DEFAULT_NAV })).toBe(true);
  });

  it("目前的 hrOnly 分頁是款項往來＋月結發薪＋系統／未核准加班（2026-11；下面的路徑與提示測試會自動涵蓋）", () => {
    expect(HR_ONLY_TABS.map(({ section, tab }) => `${section}/${tab.key}`)).toEqual(["finance/cashflow", "attendanceApprovals/special", "attendanceApprovals/lawTracking", "peoplePayroll/payroll", "settings/lawWatch", "system/unapprovedOvertime"]);
  });

  it("isHrOnlyAdminPath：HR 限定頁（含 query／尾斜線／子路徑）→ true；其他頁、首頁、未知路徑 → false", () => {
    for (const { tab } of HR_ONLY_TABS) {
      expect(isHrOnlyAdminPath(tab.href), tab.href).toBe(true);
      expect(isHrOnlyAdminPath(`${tab.href}/`), tab.href).toBe(true);
      expect(isHrOnlyAdminPath(`${tab.href}?year=2026`), tab.href).toBe(true);
      expect(isHrOnlyAdminPath(`${tab.href}/detail`), tab.href).toBe(true);
    }
    for (const path of ["/admin", "/admin/projects", "/admin/projects/receivables", "/admin/expenses", "/admin/bonus-runs", "/admin/settings/advanced", "/admin/whatever"]) {
      expect(isHrOnlyAdminPath(path), path).toBe(false);
    }
  });

  it("offLimitsCopy：HR 限定頁說「此頁僅限 HR／管理者」，不說「未開放給會計」也不叫人去進階功能開放；獎金分潤已不是 HR 限定頁", () => {
    // 款項往來雖是 hrOnly，提示說的是「僅限平台管理員」（見 admin-nav-group-financials.test.ts）
    for (const { tab } of HR_ONLY_TABS.filter(({ tab }) => !tab.groupOverview)) {
      const copy = offLimitsCopy({ pathname: tab.href, roleLabel: "會計" });
      expect(copy.title).toBe("此頁僅限 HR／管理者");
      expect(copy.body).toContain("HR");
      expect(copy.body).toContain("無法");
      expect(offLimitsCopy({ pathname: tab.href, roleLabel: "此角色" })).toEqual(copy);
    }
    expect(isHrOnlyAdminPath("/admin/bonus-sheet")).toBe(false);
    expect(offLimitsCopy({ pathname: "/admin/bonus-sheet", roleLabel: "會計" }).title).toBe("此頁未開放給會計");
  });

  it("offLimitsCopy：其他被擋的頁維持原本的說法（未開放給{角色}，請 HR 到進階功能調整）", () => {
    for (const path of ["/admin/bonus-runs", "/admin/whatever"]) {
      const copy = offLimitsCopy({ pathname: path, roleLabel: "會計" });
      expect(copy.title, path).toBe("此頁未開放給會計");
      expect(copy.body, path).toBe("這個功能不在會計的後台範圍內；需要的話請 HR 到「設定 → 進階功能」調整可用範圍。");
    }
    expect(offLimitsCopy({ pathname: "/admin/bonus-runs", roleLabel: "此角色" }).title).toBe("此頁未開放給此角色");
  });

  it("會計預設範圍與自訂範圍的分頁清單都不含 hrOnly 的 key（設定頁不會再把它寫進去）", () => {
    const keys = HR_ONLY_TABS.map(({ tab }) => tab.key);
    for (const list of Object.values(ACCOUNTANT_DEFAULT_NAV.tabs)) {
      for (const key of keys) expect(list ?? []).not.toContain(key);
    }
  });
});

describe("未核准加班報表（2026-11 加班事前核准制）：系統分區、HR／平台管理員限定", () => {
  it("在系統分區、緊接報表中心；網址解析到自己的分頁（不被 /admin/reports 搶走）", () => {
    expect(tabsForSection("system", null).map((t) => t.key).slice(0, 2)).toEqual(["reports", "unapprovedOvertime"]);
    expect(resolveAdminPath("/admin/reports/unapproved-overtime")).toMatchObject({
      section: "system",
      tab: "unapprovedOvertime",
      title: "未核准加班報表",
      isDetail: false,
    });
    expect(resolveAdminPath("/admin/reports")).toMatchObject({ section: "system", tab: "reports" });
  });

  it("HR／平台管理員看得到、直開放行；會計（預設或自訂含系統分區）都不列、直開擋下", () => {
    expect(isAdminPathAllowed({ pathname: "/admin/reports/unapproved-overtime", roleNav: null })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/reports/unapproved-overtime", roleNav: ACCOUNTANT_DEFAULT_NAV })).toBe(false);
    const custom = roleNavOf("accountant", { roles: { accountant: { sections: ["system"] } } });
    expect(tabsForSection("system", null, { roleNav: custom }).map((t) => t.key)).not.toContain("unapprovedOvertime");
    expect(isAdminPathAllowed({ pathname: "/admin/reports/unapproved-overtime", roleNav: custom })).toBe(false);
    expect(isHrOnlyAdminPath("/admin/reports/unapproved-overtime")).toBe(true);
    expect(configurableTabsForRole("system").map((t) => t.key)).not.toContain("unapprovedOvertime");
  });
});

describe("公務車模組（2026-11-05）", () => {
  it("預設隱藏；勾選後出現在設定分區（進階功能之前）", () => {
    expect(tabsForSection("settings", null).map((t) => t.key)).not.toContain("vehicles");
    expect(tabsForSection("settings", { vehicles: false }).map((t) => t.key)).not.toContain("vehicles");
    const keys = tabsForSection("settings", { vehicles: true }).map((t) => t.key);
    expect(keys).toContain("vehicles");
    expect(keys.indexOf("vehicles")).toBe(keys.indexOf("advanced") - 1);
    expect(ADMIN_MODULES.find((m) => m.key === "vehicles")).toMatchObject({ href: "/admin/vehicles", section: "settings" });
    expect(adminModulesOf({ adminModules: { vehicles: true } })).toEqual({ vehicles: true });
  });

  it("路由：車輛列表／預約總覽／用車紀錄／設定；車輛與用車紀錄的子路徑是 detail", () => {
    expect(resolveAdminPath("/admin/vehicles")).toMatchObject({ section: "settings", tab: "vehicles", sub: "list", isDetail: false, module: "vehicles" });
    expect(resolveAdminPath("/admin/vehicles/bookings")).toMatchObject({ tab: "vehicles", sub: "bookings", isDetail: false });
    expect(resolveAdminPath("/admin/vehicles/trips")).toMatchObject({ tab: "vehicles", sub: "trips", isDetail: false });
    expect(resolveAdminPath("/admin/vehicles/settings")).toMatchObject({ tab: "vehicles", sub: "settings", narrow: true, isDetail: false });
    expect(resolveAdminPath("/admin/vehicles/trips/xxx")).toMatchObject({ sub: "trips", isDetail: true, title: "用車紀錄", parentPath: "/admin/vehicles/trips" });
    expect(resolveAdminPath("/admin/vehicles/abc")).toMatchObject({ sub: "list", isDetail: true, title: "車輛資料", parentPath: "/admin/vehicles" });
    expect(subTabsFor("settings", "vehicles").map((t) => t.key)).toEqual(["list", "bookings", "trips", "settings"]);
  });

  it("會計看不到（預設範圍的設定區只有選項清單），直開也不放行", () => {
    expect(tabsForSection("settings", { vehicles: true }, { roleNav: ACCOUNTANT_DEFAULT_NAV }).map((t) => t.key)).not.toContain("vehicles");
    expect(isAdminPathAllowed({ pathname: "/admin/vehicles", roleNav: ACCOUNTANT_DEFAULT_NAV, modules: { vehicles: true } })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/vehicles/trips/x", roleNav: ACCOUNTANT_DEFAULT_NAV, modules: { vehicles: true } })).toBe(false);
  });
});

describe("帶 query 的分頁：工作日誌（2026-12-07）", () => {
  it("出勤與簽核有「工作日誌」分頁，href＝/admin/punch-records?view=worklog、受 worklog 模組控制", () => {
    expect(ADMIN_TABS.attendanceApprovals.find((t) => t.key === "worklog")).toMatchObject({
      label: "工作日誌",
      href: "/admin/punch-records?view=worklog",
      module: "worklog",
    });
    expect(ADMIN_MODULES.find((m) => m.key === "worklog")).toMatchObject({ href: "/admin/punch-records?view=worklog", section: "attendanceApprovals" });
  });

  it("queryTabFor：?view=worklog 才亮工作日誌；其他 view 或沒 query → null（照路由表＝打卡紀錄）", () => {
    expect(queryTabFor("attendanceApprovals", "/admin/punch-records", "?view=worklog")?.key).toBe("worklog");
    expect(queryTabFor("attendanceApprovals", "/admin/punch-records/", "view=worklog&x=1")?.key).toBe("worklog");
    expect(queryTabFor("attendanceApprovals", "/admin/punch-records", new URLSearchParams("view=worklog"))?.key).toBe("worklog");
    expect(queryTabFor("attendanceApprovals", "/admin/punch-records", "?view=late")).toBeNull();
    expect(queryTabFor("attendanceApprovals", "/admin/punch-records", "")).toBeNull();
    expect(queryTabFor("attendanceApprovals", "/admin/punch-records", null)).toBeNull();
    expect(queryTabFor("attendanceApprovals", "/admin/attendance-statements", "?view=worklog")).toBeNull();
    expect(resolveAdminPath("/admin/punch-records?view=worklog")).toMatchObject({ section: "attendanceApprovals", tab: "punches" });
  });

  it("工作日誌模組預設開（沒設定＝列）；明確 false 才不列；其他模組照舊要明確 true", () => {
    expect(tabsForSection("attendanceApprovals", {}).map((t) => t.key)).toContain("worklog");
    expect(tabsForSection("attendanceApprovals", { worklog: true }).map((t) => t.key)).toContain("worklog");
    expect(tabsForSection("attendanceApprovals", { worklog: false }).map((t) => t.key)).not.toContain("worklog");
    expect(isModuleEnabled({}, "worklog")).toBe(true);
    expect(isModuleEnabled({ worklog: false }, "worklog")).toBe(false);
    expect(isModuleEnabled({}, "vehicles")).toBe(false);
  });
});
