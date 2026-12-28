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
  queryNavFor,
  searchAdminNav,
  resolveAdminPath,
  roleNavOf,
  sectionForPath,
  sectionsForRole,
  subTabsFor,
  tabsForSection,
  type AdminSectionKey,
  type RoleNavConfig,
} from "../admin-nav";

const SECTION_KEYS: AdminSectionKey[] = ["home", "review", "hr", "finance", "projects", "generalAffairs", "admin"];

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
    expect(resolveAdminPath("/admin/projects")).toMatchObject({ tab: "projects", sub: "projectList", title: "專案與成員分潤" });
    expect(resolveAdminPath("/admin/projects/board")).toMatchObject({ tab: "projects", sub: "board", title: "專案看板" });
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

  it("/admin/disbursements/pivot → 放款（payout）sub pivot；/admin/disbursements → 請款（billing）sub ledger；/approvals → 放款 sub approvals（不是匯款單 detail）", () => {
    expect(resolveAdminPath("/admin/disbursements/pivot")).toMatchObject({
      section: "finance",
      tab: "payout",
      sub: "pivot",
      title: "放款年度總覽",
      isDetail: false,
    });
    expect(resolveAdminPath("/admin/disbursements")).toMatchObject({ tab: "billing", sub: "ledger", title: "客戶請款", isDetail: false, parentPath: null });
    expect(resolveAdminPath("/admin/disbursements/approvals")).toMatchObject({
      tab: "payout",
      sub: "approvals",
      title: "放款單簽核",
      isDetail: false,
    });
  });

  it("2026-12-28 會計選單合併：/admin/disbursements 的四個檢視分屬請款與放款，由 queryNavFor 依 ?view= 判定", () => {
    expect(queryNavFor("finance", "/admin/disbursements", "")).toBeNull();
    expect(queryNavFor("finance", "/admin/disbursements", "view=receivables")).toMatchObject({ tab: { key: "billing" }, sub: { key: "collection" } });
    expect(queryNavFor("finance", "/admin/disbursements", "view=payables&pay=p1")).toMatchObject({ tab: { key: "payout" }, sub: { key: "payables" } });
    expect(queryNavFor("finance", "/admin/disbursements", "view=records")).toMatchObject({ tab: { key: "payout" }, sub: { key: "records" } });
    // 款項往來：?dir=in 在請款、?dir=out 在放款；不帶 dir 落在路由表第一條（請款）
    expect(queryNavFor("finance", "/admin/cashflow", "year=2026&dir=in")).toMatchObject({ tab: { key: "billing" }, sub: { key: "cashflowIn" } });
    expect(queryNavFor("finance", "/admin/cashflow", "dir=out&status=paid")).toMatchObject({ tab: { key: "payout" }, sub: { key: "cashflowOut" } });
    expect(resolveAdminPath("/admin/cashflow")).toMatchObject({ section: "finance", tab: "billing", sub: "cashflowIn", title: "款項往來" });
  });

  it("值日／總機；2026-11-09 現金給付（三節獎金／加班超額另計）併入「費用與給付」", () => {
    expect(resolveAdminPath("/admin/duty-rosters")).toMatchObject({ section: "generalAffairs", tab: "duty", title: "值日生／總機輪播排班" });
    // 2026-12-28 併入假別時數管理頁籤（颱風停班），舊網址走轉址。
    expect(resolveAdminPath("/admin/leave-balances")).toMatchObject({ section: "hr", tab: "leave", sub: "balances" });
    // 2026-12-28 費用與給付併入「放款」成子分頁（網址不變）
    expect(resolveAdminPath("/admin/expenses")).toMatchObject({ section: "finance", tab: "payout", sub: "expenses", title: "費用與給付" });
    for (const path of ["/admin/expenses", "/admin/duty-rosters"]) {
      expect(resolveAdminPath(path).module, path).toBeUndefined();
      expect(resolveAdminPath(path).narrow, path).toBe(false);
    }
  });

  it("名冊三頁都是 directory 分頁的子分頁（2026-12-28 搬到總務區，網址不變）", () => {
    expect(resolveAdminPath("/admin/clients")).toMatchObject({ section: "generalAffairs", tab: "directory", sub: "clients", title: "客戶名冊" });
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
      section: "hr",
      tab: "knowledge",
      sub: "ask",
      module: "knowledge",
      title: "AI 文件問答",
    });
    expect(resolveAdminPath("/admin/knowledge")).toMatchObject({ tab: "knowledge", sub: "docs", module: "knowledge" });
  });

  it("兩個尚未建立的新頁也有路由：/admin/module-settings/ess-tabs 與 /admin/settings/advanced（narrow）", () => {
    expect(resolveAdminPath("/admin/module-settings/ess-tabs")).toMatchObject({
      section: "admin",
      tab: "siteSettings",
      sub: "essTabs",
      narrow: true,
    });
    expect(resolveAdminPath("/admin/module-settings")).toMatchObject({ tab: "attendanceRules", sub: "rules", title: "規則參數", narrow: false });
    expect(resolveAdminPath("/admin/settings/advanced")).toMatchObject({ section: "admin", tab: "siteSettings", sub: "advanced", narrow: true });
  });

  it("選項清單與站台頁移除（2026-12-27）：管理區分頁與入口，舊網址只剩轉址", () => {
    expect(ADMIN_TABS.admin.map((t) => t.key)).toEqual(["attendanceRules", "siteSettings", "aiAccess", "reportCenter", "systemOps", "permissions", "ai"]);
    expect(ADMIN_SECTIONS.find((s) => s.key === "admin")?.href).toBe("/admin/leave-types");
    // 站台設定群組只剩員工端功能開放＋進階功能，父項 href＝第一個子分頁
    const siteSettings = ADMIN_TABS.admin.find((t) => t.key === "siteSettings");
    expect(siteSettings?.children?.map((c) => c.key)).toEqual(["essTabs", "advanced"]);
    expect(siteSettings?.href).toBe("/admin/module-settings/ess-tabs");
    // 會計管理區只剩個人頁「AI 連接」（選項清單改各表單就地維護）
    expect(tabsForSection("admin", null, { roleNav: ACCOUNTANT_DEFAULT_NAV }).map((t) => t.key)).toEqual(["aiAccess"]);
    expect(ADMIN_ROUTES.some((r) => r.prefix === "/admin/option-lists" || r.prefix === "/admin/company-space")).toBe(false);
  });

  it("人資區父項順序（2026-12-27 角色分區＋選單合併）：左欄只列父項，子分頁在頁面頂部", () => {
    const shape = (modules: Parameters<typeof tabsForSection>[1]) => tabsForSection("hr", modules).map((t) => [t.key, t.label, t.href]);
    expect(shape(null)).toEqual([
      ["employeeRecords", "員工", "/admin/employees"],
      ["orgChart", "公司組織表", "/admin/departments?view=org"],
      ["punchRecords", "打卡紀錄", "/admin/punch-records"],
      ["attendanceStatements", "發薪水", "/admin/attendance-statements"],
      ["leave", "假別管理", "/admin/leave-balances"],
      ["law", "法規", "/admin/law-tracking"],
    ]);
    // 值日／總機與公告與資訊 2026-12-27 搬入總務區（公務車之後）
    expect(tabsForSection("generalAffairs", { vehicles: true }).map((t) => [t.key, t.label, t.href])).toEqual([
      ["vehicles", "公務車", "/admin/vehicles"],
      ["duty", "值日／總機", "/admin/duty-rosters"],
      ["announceInfo", "公告與資訊", "/admin/announcements"],
      ["directory", "名冊", "/admin/clients"], // 2026-12-28 由會計區搬入
    ]);
    // 模組開啟後父項不變多，子分頁多一頁（結算作業在出勤統計表底下、專屬 Email 在員工底下）
    const withModules = tabsForSection("hr", { attendanceSettlement: true, employeeMail: true, recruitment: true, kpi: true, knowledge: true });
    expect(withModules.map((t) => t.key)).toEqual([
      "employeeRecords", "orgChart", "punchRecords", "attendanceStatements", "leave", "law", "recruitment", "kpi", "knowledge",
    ]);
    expect(withModules.find((t) => t.key === "attendanceStatements")?.children?.map((c) => c.key)).toEqual(["statements", "attendanceSettlement"]);
    expect(withModules.find((t) => t.key === "employeeRecords")?.children?.map((c) => c.key)).toEqual(["employees", "departments", "employeeMail"]);
    expect(resolveAdminPath("/admin/law-tracking?view=payroll")).toMatchObject({ section: "hr", tab: "law", sub: "lawTracking", title: "法規狀態", isDetail: false });
    expect(ADMIN_SECTIONS.map((s) => s.label)).toEqual(["首頁", "審核中心", "人資", "會計", "專案", "總務", "管理"]);
  });

  it("法規追蹤只給 HR／平台管理員（比照法規更新）：會計的分頁列不列、直開網址被擋（含自訂成開放整個人資區）", () => {
    const wholeSection: RoleNavConfig = { sections: ["hr"], tabs: {} };
    for (const roleNav of [ACCOUNTANT_DEFAULT_NAV, wholeSection]) {
      expect(tabsForSection("hr", null, { roleNav }).map((t) => t.key)).not.toContain("lawTracking");
      expect(isAdminPathAllowed({ pathname: "/admin/law-tracking", roleNav, modules: {} })).toBe(false);
      expect(isAdminPathAllowed({ pathname: "/admin/law-tracking?view=updates", roleNav, modules: {} })).toBe(false);
    }
    // 開放整個新分區＝該區 HR 限定以外的全部分頁
    expect(tabsForSection("hr", null, { roleNav: wholeSection }).map((t) => t.key)).toEqual(["employeeRecords", "orgChart", "punchRecords", "attendanceStatements", "leave"]);
    expect(isAdminPathAllowed({ pathname: "/admin/law-tracking", roleNav: null, modules: {} })).toBe(true);
    expect(isHrOnlyAdminPath("/admin/law-tracking")).toBe(true);
  });

  it("相似前綴不互相污染：payroll／leave-*／attendance-*", () => {
    expect(ADMIN_ROUTES.some((r) => r.prefix === "/admin/payroll")).toBe(false); // 月結發薪併入發薪水，舊網址轉址
    expect(resolveAdminPath("/admin/leave-balances")).toMatchObject({ section: "hr", tab: "leave", sub: "balances" }); // 月底核銷併入頁籤
    expect(resolveAdminPath("/admin/leave-types")).toMatchObject({ section: "admin", tab: "attendanceRules", sub: "leaveTypes" });
    expect(resolveAdminPath("/admin/leave-balances")).toMatchObject({ section: "hr", tab: "leave", sub: "balances" });
    // 員工假別內頁：歸在假別餘額底下、返回回總覽（2026-10-27）。
    expect(resolveAdminPath("/admin/leave-balances/abc")).toMatchObject({
      section: "hr",
      tab: "leave",
      sub: "balances",
      isDetail: true,
      title: "員工假別明細",
      parentPath: "/admin/leave-balances",
    });
    expect(resolveAdminPath("/admin/attendance-settlement")).toMatchObject({
      section: "hr",
      tab: "attendanceStatements",
      sub: "attendanceSettlement",
      module: "attendanceSettlement",
    });
    expect(resolveAdminPath("/admin/attendance-statements")).toMatchObject({ section: "hr", tab: "attendanceStatements", sub: "statements", title: "發薪水" });
    // 2026-11-09 遲到說明併入打卡紀錄（?view=late）：轉址目標解析成打卡紀錄分頁。
    expect(resolveAdminPath("/admin/punch-records?view=late")).toMatchObject({ section: "hr", tab: "punchRecords", sub: "punches" });
    expect(ADMIN_ROUTES.some((r) => r.prefix === "/admin/late-reports")).toBe(false);
  });

  it("query／尾斜線不影響：/admin/approvals?status=all 是審核中心的簽核紀錄子分頁", () => {
    expect(resolveAdminPath("/admin/approvals?status=all")).toMatchObject({ section: "review", tab: "review", sub: "approvals", title: "簽核紀錄" });
    expect(resolveAdminPath("/admin/review")).toMatchObject({ section: "review", tab: "review", sub: "reviewAll", title: "審核中心" });
    expect(resolveAdminPath("/admin/approvals/")).toEqual(resolveAdminPath("/admin/approvals"));
  });

  it("隱藏模組的路由帶 module，一般分頁沒有", () => {
    expect(resolveAdminPath("/admin/kpi").module).toBe("kpi");
    expect(resolveAdminPath("/admin/recruitment").module).toBe("recruitment");
    expect(resolveAdminPath("/admin/employee-mail").module).toBe("employeeMail");
    expect(resolveAdminPath("/admin/dashboard").module).toBe("dashboard");
    expect(resolveAdminPath("/admin/ai").module).toBe("ai");
    expect(resolveAdminPath("/admin/employees").module).toBeUndefined();
    expect(sectionForPath("/admin/kpi").key).toBe("hr");
  });
});

describe("resolveAdminPath：detail 頁（isDetail／parentPath／title）", () => {
  it("/admin/projects/[id] → 專案明細，父分頁 projects", () => {
    const resolved = resolveAdminPath("/admin/projects/abc-123");
    expect(resolved).toMatchObject({
      section: "projects",
      tab: "projects",
      sub: "projectList",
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
      section: "projects",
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

  it("/admin/disbursements/[id] → 匯款單，歸在放款／放款紀錄，返回鍵回放款紀錄檢視", () => {
    expect(resolveAdminPath("/admin/disbursements/9f")).toMatchObject({
      tab: "payout",
      sub: "records",
      title: "匯款單",
      isDetail: true,
      parentPath: "/admin/disbursements?view=records",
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
    expect(resolveAdminPath("/admin/bonus-sheet")).toMatchObject({ section: "projects", tab: "bonus", title: "獎金分潤", isDetail: false });
  });

  it("2026-11-09 出勤月表併入出勤統計表：/admin/attendance-sheets 不再是分頁（走轉址）", () => {
    expect(resolveAdminPath("/admin/attendance-sheets").tab).not.toBe("sheets");
    expect(ADMIN_ROUTES.some((r) => r.prefix.startsWith("/admin/attendance-sheets"))).toBe(false);
  });

  it("/admin/employees/[id] → 員工資料（2026-10-26 員工內頁）", () => {
    expect(resolveAdminPath("/admin/employees/e1")).toMatchObject({
      section: "hr",
      tab: "employeeRecords",
      sub: "employees",
      title: "員工資料",
      isDetail: true,
      parentPath: "/admin/employees",
    });
  });

  it("/admin/clients/[id]、/admin/vendors/[id] → 名冊底下的內頁，返回鍵回原列表（2026-10-27）", () => {
    expect(resolveAdminPath("/admin/clients/c1")).toMatchObject({
      section: "generalAffairs",
      tab: "directory",
      sub: "clients",
      title: "客戶資料",
      isDetail: true,
      parentPath: "/admin/clients",
    });
    expect(resolveAdminPath("/admin/clients/new")).toMatchObject({ sub: "clients", isDetail: true, parentPath: "/admin/clients" });
    expect(resolveAdminPath("/admin/vendors/v1")).toMatchObject({
      section: "generalAffairs",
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
      section: "generalAffairs",
      tab: "announceInfo",
      sub: "announcements",
      title: "公告版本與簽收",
      isDetail: true,
      parentPath: "/admin/announcements",
    });
  });

  it("沒有 detail 的分頁其子路徑不是 detail（title 沿用分頁、parentPath null）", () => {
    expect(resolveAdminPath("/admin/departments/zzz")).toMatchObject({
      tab: "employeeRecords",
      sub: "departments",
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
  it("7 個角色分區（總務在專案與管理之間）、順序固定、href 不重複且都解析回自己的分區", () => {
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

  it("分區 href 是該區第一個分頁（home 是 /admin；總務區第一個是公務車，模組未開時入口改走值日／總機）", () => {
    expect(ADMIN_SECTIONS[0]).toMatchObject({ key: "home", href: "/admin" });
    for (const section of ADMIN_SECTIONS.slice(1)) {
      expect(tabsForSection(section.key, { vehicles: true })[0]?.href).toBe(section.href);
    }
    // 公務車模組未開啟：總務區剩值日／總機、公告與名冊，入口不指向被擋下的公務車頁
    expect(tabsForSection("generalAffairs", null).map((t) => t.key)).toEqual(["duty", "announceInfo", "directory"]);
    expect(sectionsForRole(null, {}).find((section) => section.key === "generalAffairs")?.href).toBe("/admin/duty-rosters");
    expect(sectionsForRole(null, { vehicles: true }).find((section) => section.key === "generalAffairs")?.href).toBe("/admin/vehicles");
  });
});

describe("ADMIN_TABS／tabsForSection／subTabsFor", () => {
  it("會計區只剩 3 個父項：財務總覽／請款／放款（2026-12-28 會計選單合併；名冊搬到總務區）、專案區 2 個", () => {
    expect(ADMIN_TABS.finance.map((t) => [t.key, t.label, t.href])).toEqual([
      ["overview", "財務總覽", "/admin/finance"],
      ["billing", "請款", "/admin/disbursements"],
      ["payout", "放款", "/admin/disbursements?view=payables"],
    ]);
    // 原老闆總覽改名：頁面標題一起改；使用者可見處不再有「老闆總覽」
    expect(resolveAdminPath("/admin/finance")).toMatchObject({ tab: "overview", title: "財務總覽" });
    expect(JSON.stringify([ADMIN_SECTIONS, ADMIN_TABS])).not.toContain("老闆總覽");
    // 合併進來的功能都有子分頁入口，網址不變
    expect(subTabsFor("finance", "billing").map((s) => [s.key, s.href])).toEqual([
      ["ledger", "/admin/disbursements"],
      ["collection", "/admin/disbursements?view=receivables"],
      ["cashflowIn", "/admin/cashflow?dir=in"],
    ]);
    expect(subTabsFor("finance", "payout").map((s) => [s.key, s.href])).toEqual([
      ["payables", "/admin/disbursements?view=payables"],
      ["records", "/admin/disbursements?view=records"],
      ["approvals", "/admin/disbursements/approvals"],
      ["pivot", "/admin/disbursements/pivot"],
      ["expenses", "/admin/expenses"],
      ["overtimeC", "/admin/expenses?section=overtime"],
      ["cashflowOut", "/admin/cashflow?dir=out"],
    ]);
    // 搜尋：財務總覽、請款／放款底下的子分頁都搜得到；搜「老闆總覽」沒有結果
    const searchable = ADMIN_SECTIONS.map((s) => ({ label: s.label, tabs: tabsForSection(s.key, null) }));
    expect(searchAdminNav("財務總覽", searchable).map((r) => r.href)).toEqual(["/admin/finance"]);
    expect(searchAdminNav("老闆總覽", searchable)).toEqual([]);
    expect(searchAdminNav("費用與給付", searchable)).toEqual([{ sectionLabel: "會計", parentLabel: "放款", label: "費用與給付", href: "/admin/expenses" }]);
    // C單（超過40小時）有自己的頁籤，左邊搜尋打「C單」直達
    expect(searchAdminNav("C單", searchable)).toEqual([{ sectionLabel: "會計", parentLabel: "放款", label: "C單（超過40小時）", href: "/admin/expenses?section=overtime" }]);
    expect(searchAdminNav("名冊", searchable).map((r) => `${r.sectionLabel}/${r.href}`)).toEqual([
      "總務//admin/clients",
      "總務//admin/vendors",
      "總務//admin/companies",
    ]);
    expect(ADMIN_TABS.projects.map((t) => t.key)).toEqual(["projects", "bonus"]);
    expect(ADMIN_TABS.review.map((t) => t.key)).toEqual(["review"]);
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

  it("發薪相關分頁（2026-12-28 合併）：出勤統計表＋月結發薪＝人資區「發薪水」一項，費用與給付在會計區", () => {
    expect(ADMIN_TABS.hr.find((t) => t.key === "attendanceStatements")).toMatchObject({ label: "發薪水", href: "/admin/attendance-statements" });
    expect(ADMIN_TABS.hr.find((t) => t.key === "payroll")).toBeUndefined();
    // 2026-12-28 費用與給付是「放款」的子分頁
    expect(ADMIN_TABS.finance.find((t) => t.key === "payout")?.children?.find((c) => c.key === "expenses")).toMatchObject({ label: "費用與給付", href: "/admin/expenses" });
    expect(subTabsFor("finance", "expenses")).toEqual([]);
  });

  it("tabsForSection('hr')：預設 6 個父項；模組開啟加父項或子分頁，順序照表", () => {
    const defaults = ["employeeRecords", "orgChart", "punchRecords", "attendanceStatements", "leave", "law"];
    expect(tabsForSection("hr", null).map((t) => t.key)).toEqual(defaults);
    expect(tabsForSection("hr", {}).map((t) => t.key)).toEqual(defaults);
    expect(tabsForSection("hr", { recruitment: true }).map((t) => t.key)).toEqual([...defaults, "recruitment"]);
    // employeeMail 是子分頁模組：父項不變、員工底下多一頁
    const withMail = tabsForSection("hr", { employeeMail: true, kpi: true, recruitment: true });
    expect(withMail.map((t) => t.key)).toEqual([...defaults, "recruitment", "kpi"]);
    expect(withMail.find((t) => t.key === "employeeRecords")?.children?.map((c) => c.key)).toEqual(["employees", "departments", "employeeMail"]);
    expect(tabsForSection("hr", null).find((t) => t.key === "employeeRecords")?.children?.map((c) => c.key)).toEqual(["employees", "departments"]);
    // false／非 boolean 都算未啟用；工作日誌預設開、明確 false 才從打卡紀錄子分頁消失
    expect(tabsForSection("hr", { kpi: false }).map((t) => t.key)).toEqual(defaults);
    expect(tabsForSection("hr", null).find((t) => t.key === "punchRecords")?.children?.map((c) => c.key)).toEqual(["punches", "late", "worklog"]);
    expect(tabsForSection("hr", { worklog: false }).find((t) => t.key === "punchRecords")?.children?.map((c) => c.key)).toEqual(["punches", "late"]);
  });

  it("includeTab/includeSub 強制保留目前所在的隱藏分頁／子分頁；不認得的 key／null 沒作用", () => {
    const defaults = ["employeeRecords", "orgChart", "punchRecords", "attendanceStatements", "leave", "law"];
    expect(tabsForSection("hr", {}, { includeTab: "kpi" }).map((t) => t.key)).toEqual([...defaults, "kpi"]);
    expect(tabsForSection("hr", {}, { includeTab: null }).map((t) => t.key)).toEqual(defaults);
    expect(tabsForSection("hr", {}, { includeTab: "nope" })).toHaveLength(defaults.length);
    // 直開未啟用的工作日誌子分頁：父項照常列，子分頁被塞回來標「未啟用」
    const worklog = tabsForSection("hr", { worklog: false }, { includeTab: "punchRecords", includeSub: "worklog" })
      .find((t) => t.key === "punchRecords");
    expect(worklog?.children?.map((c) => c.key)).toEqual(["punches", "late", "worklog"]);
    expect(tabsForSection("admin", null, { includeTab: "ai" }).map((t) => t.key)).toEqual([
      "attendanceRules",
      "siteSettings",
      "aiAccess",
      "reportCenter",
      "systemOps",
      "permissions",
      "ai",
    ]);
    expect(tabsForSection("hr", { knowledge: true }).map((t) => t.key)).toContain("knowledge");
  });

  it("subTabsFor：有 children 回子分頁（含 href）、沒有回 []、null 回 []", () => {
    expect(subTabsFor("finance", "billing")).toEqual([
      expect.objectContaining({ key: "ledger", label: "客戶請款", href: "/admin/disbursements" }),
      expect.objectContaining({ key: "collection", label: "應收催收", href: "/admin/disbursements?view=receivables" }),
      expect.objectContaining({ key: "cashflowIn", label: "款項往來（收入）", href: "/admin/cashflow?dir=in" }),
    ]);
    expect(subTabsFor("finance", "payout").map((s) => s.label)).toEqual(["應付建單", "放款紀錄", "待簽核", "年度總覽", "費用與給付", "C單（超過40小時）", "款項往來（匯出）"]);
    // 舊父項 key 不再是分頁（會計範圍的舊 key 由 @hr/rules 換算）
    expect(subTabsFor("finance", "disbursements")).toEqual([]);
    expect(subTabsFor("finance", "reports")).toEqual([]);
    expect(subTabsFor("finance", "directory")).toEqual([]);
    expect(subTabsFor("generalAffairs", "directory").map((s) => s.key)).toEqual(["clients", "vendors", "companies"]);
    expect(subTabsFor("hr", "knowledge").map((s) => s.key)).toEqual(["docs", "ask"]);
    expect(subTabsFor("projects", "projects").map((t) => t.key)).toEqual(["projectList", "board"]);
    expect(subTabsFor("finance", null)).toEqual([]);
    expect(subTabsFor("home", undefined)).toEqual([]);
  });

  it("narrow 只有 shifts／essTabs／aiAccess／公務車設定／advanced 五頁", () => {
    const narrowRoutes = ADMIN_ROUTES.filter((r) => r.narrow).map((r) => r.prefix);
    expect(narrowRoutes).toEqual([
      "/admin/vehicles/settings",
      "/admin/shifts",
      "/admin/module-settings/ess-tabs",
      "/admin/settings/advanced",
      "/admin/settings/ai-access",
    ]);
    expect(resolveAdminPath("/admin/shifts").narrow).toBe(true);
    expect(resolveAdminPath("/admin/employees").narrow).toBe(false);
  });
});

describe("角色導覽：ACCOUNTANT_DEFAULT_NAV／roleNavOf／sectionsForRole／tabsForSection({ roleNav })", () => {
  const NAV = ACCOUNTANT_DEFAULT_NAV;

  it("會計預設範圍：審核中心＋會計區＋專案區的專案＋人資區員工/出勤統計表子分頁＋管理區只有 AI 連接，不含 bonus／月結發薪／款項往來", () => {
    expect(NAV.sections).toEqual(["home", "review", "finance", "projects", "hr", "generalAffairs", "admin"]);
    expect(tabsForSection("review", null, { roleNav: NAV }).map((t) => t.key)).toEqual(["review"]);
    // 2026-12-28：會計區三項；款項往來兩個子分頁（平台管理員限定）不列，其餘子分頁與合併前看得到的頁相同
    const finance = tabsForSection("finance", null, { roleNav: NAV });
    expect(finance.map((t) => t.key)).toEqual(["overview", "billing", "payout"]);
    expect(finance[1]?.children?.map((c) => c.key)).toEqual(["ledger", "collection"]);
    expect(finance[2]?.children?.map((c) => c.key)).toEqual(["payables", "records", "approvals", "pivot", "expenses"]);
    // 名冊搬到總務區：會計照舊看得到名冊三頁，總務區其他頁不開
    const ga = tabsForSection("generalAffairs", { vehicles: true }, { roleNav: NAV });
    expect(ga.map((t) => t.key)).toEqual(["directory"]);
    expect(ga[0]?.children?.map((c) => c.key)).toEqual(["clients", "vendors", "companies"]);
    expect(tabsForSection("projects", null, { roleNav: NAV }).map((t) => t.key)).toEqual(["projects"]);
    // 人資區只開員工與出勤統計表兩個子分頁：父項可見、href 直達那一頁，子分頁只剩那一個（不放大成群組）
    const hr = tabsForSection("hr", { recruitment: true, employeeMail: true }, { roleNav: NAV });
    expect(hr.map((t) => t.key)).toEqual(["employeeRecords", "attendanceStatements"]);
    expect(hr[0]?.children?.map((c) => c.key)).toEqual(["employees"]);
    expect(hr[1]?.children?.map((c) => c.key)).toEqual(["statements"]);
    expect(hr.map((t) => t.key)).not.toContain("payroll");
    // 管理區只剩個人頁「AI 連接」（personal：管自己的金鑰，任何角色都有；選項清單頁已移除）
    expect(tabsForSection("admin", null, { roleNav: NAV }).map((t) => t.key)).toEqual(["aiAccess"]);
    // includeTab 仍強制保留（直開未開放網址時分頁列標「未開放」）
    expect(tabsForSection("hr", null, { roleNav: NAV, includeTab: "law" }).map((t) => t.key)).toEqual([
      "employeeRecords",
      "attendanceStatements",
      "law",
    ]);
  });

  it("個人頁 AI 連接（personal）：會計範圍再怎麼限縮，直開網址都放行", () => {
    expect(isAdminPathAllowed({ pathname: "/admin/settings/ai-access", roleNav: { sections: ["home"], tabs: {} } })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/settings/advanced", roleNav: { sections: ["home"], tabs: {} } })).toBe(false);
  });

  it("sectionsForRole：null → 全部分區（人資在會計前面，總務在專案與管理之間）；會計 → 會計區排前面、href 改成該區第一個可見分頁", () => {
    expect(sectionsForRole(null, { vehicles: true })).toEqual([...ADMIN_SECTIONS]);
    expect(sectionsForRole(null).map((s) => s.key)).toEqual(SECTION_KEYS);
    expect(sectionsForRole(undefined, {}).map((s) => s.key)).toEqual(SECTION_KEYS);
    const acc = sectionsForRole(NAV);
    expect(acc.map((s) => s.key)).toEqual(["home", "review", "finance", "projects", "hr", "generalAffairs", "admin"]);
    expect(acc.map((s) => s.href)).toEqual([
      "/admin",
      "/admin/review",
      "/admin/finance",
      "/admin/projects",
      "/admin/employees",
      "/admin/clients", // 總務區對會計只有名冊（2026-12-28 搬入）
      "/admin/settings/ai-access",
    ]);
    // 分區被列了但一個分頁都不剩 → 不列
    expect(sectionsForRole({ sections: ["home", "hr"], tabs: { hr: ["nope"] } }).map((s) => s.key)).toEqual(["home"]);
  });

  it("hrOnly 葉分頁與子分頁（款項往來、月結發薪、特殊假別、法規、未核准加班）：會計怎麼勾都不列", () => {
    const hrOnlyKeys = Object.values(ADMIN_TABS)
      .flat()
      .flatMap((tab) => [
        ...(tab.hrOnly ? [tab.key] : []),
        ...(tab.children ?? []).filter((child) => child.hrOnly).map((child) => child.key),
      ]);
    expect(hrOnlyKeys).toEqual(["lawTracking", "cashflowIn", "overtimeC", "cashflowOut", "unapprovedOvertime", "permissions"]);
    expect(ADMIN_TABS.projects.find((t) => t.key === "bonus")).toMatchObject({ href: "/admin/bonus-sheet" });
    expect(ADMIN_TABS.projects.find((t) => t.key === "bonus")).not.toHaveProperty("hrOnly");

    // 獎金分潤不再 hrOnly：HR 看得到；會計預設範圍沒開 bonus 不列；舊設定整個會計區開放（finance 沒列 tabs）
    // 當時含專案與獎金分潤，歸位到專案區後照樣列（頁內兩塊對會計仍不畫）
    expect(tabsForSection("projects", null).map((t) => t.key)).toContain("bonus");
    expect(tabsForSection("projects", null, { roleNav: NAV }).map((t) => t.key)).not.toContain("bonus");
    const custom = roleNavOf("accountant", { roles: { accountant: { sections: ["finance"] } } });
    expect(tabsForSection("finance", null, { roleNav: custom }).map((t) => t.key)).toEqual(["overview", "billing", "payout"]);
    // 整個會計區開放時名冊當時在會計區裡：搬到總務區後照樣看得到，總務區其他頁不補
    expect(custom?.tabs.generalAffairs).toEqual(["directory"]);
    expect(tabsForSection("generalAffairs", { vehicles: true }, { roleNav: custom }).map((t) => t.key)).toEqual(["directory"]);
    expect(tabsForSection("projects", null, { roleNav: custom }).map((t) => t.key)).toEqual(["projects", "bonus"]);
    // 舊設定殘留的 bonusSheet／groupOverview（已不存在的分頁）明列進白名單也不會冒出來；projects 歸位專案區
    const listed = roleNavOf("accountant", { roles: { accountant: { sections: ["finance"], tabs: { finance: ["projects", "bonusSheet", "groupOverview"] } } } });
    expect(tabsForSection("finance", null, { roleNav: listed }).map((t) => t.key)).toEqual([]);
    expect(tabsForSection("projects", null, { roleNav: listed }).map((t) => t.key)).toEqual(["projects"]);
    // includeTab（直開網址）仍會把沒開放的分頁塞回分頁列，讓 AdminShell 標「未開放」
    expect(tabsForSection("projects", null, { roleNav: NAV, includeTab: "bonus" }).map((t) => t.key)).toContain("bonus");
  });

  it("roleNavOf：非會計 → null；會計沒設定 → 預設；features.roles.accountant 有效時整鍵覆蓋（只收認得的 key、補 home）", () => {
    expect(roleNavOf("hr_admin", { roles: { accountant: { sections: ["finance"] } } })).toBeNull();
    expect(roleNavOf("platform_admin", null)).toBeNull();
    expect(roleNavOf("employee", {})).toBeNull();
    expect(roleNavOf(null, {})).toBeNull();
    expect(roleNavOf("accountant", null)).toBe(NAV);
    expect(roleNavOf("accountant", {})).toBe(NAV);
    expect(roleNavOf("accountant", { roles: { accountant: "finance" } })).toBe(NAV);
    // 舊分區 system → 管理區（沒列 tabs＝當時整區）；finance 明列的 projects 歸位專案區
    expect(roleNavOf("accountant", { roles: { accountant: { sections: ["system", "finance", "bogus"], tabs: { finance: ["projects"], bogus: ["x"], system: "all" } } } })).toEqual({
      sections: ["home", "finance", "projects", "admin"],
      tabs: {
        finance: [],
        projects: ["projects"],
        admin: ["reports", "dashboard", "audit", "backups", "notifications", "ai"],
      },
    });
    // 只帶 tabs → sections 退回最舊的預設分區清單（沒列 tabs 的舊分區＝當時那一區的全部分頁），
    // 再照角色分區對照展開：出勤＋人員進人資區、費用進會計區、設定進管理區，不含審核中心與假單簽核
    const onlyTabs = roleNavOf("accountant", { roles: { accountant: { tabs: { people: ["employees", "departments"] } } } });
    expect(onlyTabs?.sections).toEqual(expect.arrayContaining(["home", "finance", "hr", "admin"]));
    expect(onlyTabs?.sections).not.toContain("review");
    expect(onlyTabs?.tabs.hr).toEqual(["punches", "statements", "worklog", "attendanceSettlement", "employees", "departments"]);
    expect(onlyTabs?.tabs.generalAffairs).toEqual(["directory", "duty", "vehicles"]); // 名冊（會計區全開）、值日／總機與公務車搬入總務區，舊會計／出勤／設定全開照樣開
    expect(onlyTabs?.tabs.finance).toBeUndefined(); // finance 在舊預設清單裡整區開放，expenses 本來就在區內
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
      "/admin/punch-records",
      "/admin/departments",
      "/admin/announcements",
      "/admin/leave-types",
      // 管理區只有 AI 連接，其餘（班別、行事曆、規則參數、員工端功能開放、進階功能）仍是 HR 專屬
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
      "/admin/attendance-statements",
      "/admin/expenses",
      // 2026-11-09 預支併入「費用與給付」：舊網址轉到 ?section=advances
      "/admin/expenses?section=advances",
      "/admin/employees",
      "/admin/employees/zzz",
      // 審核中心（2026-12-27）：全部審核＋簽核紀錄都開給會計
      "/admin/review",
      "/admin/approvals",
      "/admin/approvals?status=all",
    ]) {
      expect(allowed(path), path).toBe(true);
    }
  });

  it("獎金分潤（2026-10-27 併入後不再 hrOnly）：會計預設範圍直開 → false；舊設定整個會計區開放 → true；HR → true", () => {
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
    // 選項清單頁已移除（舊網址轉到客戶名冊）：直開不放行；舊設定勾過它，換算後管理區只剩 AI 連接
    expect(isAdminPathAllowed({ pathname: "/admin/option-lists", roleNav: nav })).toBe(false);
    const withSettings = roleNavOf("accountant", { roles: { accountant: { sections: ["settings"], tabs: { settings: ["optionLists"] } } } });
    expect(isAdminPathAllowed({ pathname: "/admin/shifts", roleNav: withSettings })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/settings/ai-access", roleNav: withSettings })).toBe(true);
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
      const routes = ADMIN_ROUTES.filter((r) => r.module === mod.key && r.prefix === normalizeAdminPath(mod.href));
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
  it("首頁精準路由只有一條；pattern 路由只有專案申請單與獎金批次明細；非 pattern 的 prefix 只有打卡三檢視重複", () => {
    expect(ADMIN_ROUTES.filter((r) => r.exact)).toEqual([{ prefix: "/admin", exact: true, section: "home", tab: null, title: "" }]);
    const patterns = ADMIN_ROUTES.filter((r) => r.pattern);
    expect(patterns).toHaveLength(2);
    expect(patterns[0]).toMatchObject({ prefix: "/admin/projects", section: "projects", tab: "projects", title: "專案申請單" });
    expect(patterns[1]).toMatchObject({ prefix: "/admin/bonus-runs", section: "projects", tab: "bonus", title: "獎金批次", parent: "/admin/bonus-sheet" });
    // 非 pattern 的 prefix 只有打卡紀錄三檢視（打卡／遲到／工作日誌同路徑、靠 query 分）重複，其餘不重複
    const prefixes = ADMIN_ROUTES.filter((r) => !r.pattern).map((r) => r.prefix);
    const dupes = prefixes.filter((prefix, i) => prefixes.indexOf(prefix) !== i);
    // 2026-12-28 會計選單合併：請款與放款頁的四個檢視（?view=）與款項往來的收入／匯出（?dir=）也是同路徑、靠 query 分
    expect(dupes).toEqual([
      "/admin/departments",
      "/admin/punch-records",
      "/admin/punch-records",
      "/admin/disbursements",
      "/admin/disbursements",
      "/admin/disbursements",
      "/admin/expenses", // C單子分頁與費用與給付同路徑、靠 ?section=overtime 分
      "/admin/cashflow",
    ]);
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
      "/admin/employees",
      "/admin/leave-balances",
      "/admin/disbursements",
      "/admin/projects",
      "/admin/vehicles",
      "/admin/vehicles/trips",
      "/admin/announcements",
      "/admin/clients",
      "/admin/vendors",
      "/admin/projects#pattern",
      "/admin/bonus-runs#pattern",
    ]);
  });
});

describe("ADMIN_REDIRECTS 與 next.config.ts", () => {
  it("二十二條轉址（含假別月底核銷／颱風停班併入頁籤）：company-space → admin、payslips → payroll、payroll-tax／festival-bonuses／overtime-settlements／advances → expenses?section=…、late-reports → punch-records?view=late、attendance-sheets（含 :id → ?sheet=:id）→ attendance-statements、form-records → approvals?status=all、org-chart → departments、onboarding／birthday-gifts → employees、projects/overview／annual／alerts、stamp-duty → projects、bonus-runs → bonus-sheet、projects/receivables → disbursements?view=receivables", () => {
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
      { source: "/admin/payslips", destination: "/admin/attendance-statements" },
      { source: "/admin/payroll", destination: "/admin/attendance-statements" },
      { source: "/admin/payroll-tax", destination: "/admin/expenses?section=tax" },
      { source: "/admin/festival-bonuses", destination: "/admin/expenses?section=festival" },
      { source: "/admin/overtime-settlements", destination: "/admin/expenses?section=overtime" },
      { source: "/admin/advances", destination: "/admin/expenses?section=advances" },
      { source: "/admin/company-space", destination: "/admin" },
      { source: "/admin/option-lists", destination: "/admin/clients" },
      { source: "/admin/settings/law-watch", destination: "/admin/law-tracking?view=updates" },
      { source: "/admin/leave-settlement", destination: "/admin/leave-balances?tab=settlement" },
      { source: "/admin/special-leave-days", destination: "/admin/leave-balances?tab=typhoon" },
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
    ([section, tabs]) =>
      tabs.flatMap((tab) => [
        ...(tab.hrOnly ? [{ section, tab: { key: tab.key, href: tab.href, groupOverview: tab.groupOverview } }] : []),
        ...(tab.children ?? [])
          .filter((child) => child.hrOnly)
          .map((child) => ({ section, tab: { key: child.key, href: child.href, groupOverview: child.groupOverview } })),
      ]),
  );

  it("configurableTabsForRole：「會計可用範圍」逐頁勾選（葉分頁＋子分頁），排除 hrOnly", () => {
    const finance = configurableTabsForRole("finance").map((t) => t.key);
    expect(finance).not.toContain("cashflow");
    // 2026-12-28 會計選單合併：請款／放款的子分頁逐頁勾選；款項往來（收入／匯出）是 hrOnly 不列；名冊搬到總務區
    expect(finance).toEqual(["overview", "ledger", "collection", "payables", "records", "approvals", "pivot", "expenses"]);
    expect(configurableTabsForRole("generalAffairs").map((t) => t.key)).toEqual(
      expect.arrayContaining(["clients", "vendors", "companies"]),
    );
    expect(configurableTabsForRole("finance").find((t) => t.key === "expenses")).toMatchObject({ parentKey: "payout", parentLabel: "放款" });
    expect(configurableTabsForRole("projects").map((t) => t.key)).toEqual(["projectList", "board", "bonus"]);
    expect(configurableTabsForRole("review").map((t) => t.key)).toEqual(["reviewAll", "approvals"]);
    // 子分頁帶父項標籤（設定頁顯示「員工／部門與組織圖」）
    expect(configurableTabsForRole("hr").find((t) => t.key === "departments")).toMatchObject({
      parentKey: "employeeRecords",
      parentLabel: "員工",
    });
    // 任何 hrOnly 頁都不會出現在可勾選清單
    for (const { section, tab } of HR_ONLY_TABS) {
      expect(configurableTabsForRole(section).map((t) => t.key)).not.toContain(tab.key);
    }
  });

  it("nextRoleTabs：勾／取消一頁——沒有 tabs 鍵（＝全部）先展開再加減，只算可勾選的頁，照表順序存葉 key", () => {
    const configurable = configurableTabsForRole("generalAffairs").map((t) => t.key);
    // 原本沒有 tabs 鍵＝該區全部：取消名冊父項 → 名冊三頁全拿掉，其餘全留（名冊 2026-12-28 搬到總務區）
    expect(nextRoleTabs("generalAffairs", undefined, "directory", false)).toEqual(
      configurable.filter((k) => !["clients", "vendors", "companies"].includes(k)),
    );
    // 存的是父項 key：取消其中一頁只拿掉那頁，群組其他頁保留（展開成葉 key）
    expect(nextRoleTabs("generalAffairs", ["directory"], "vendors", false)).toEqual(["clients", "companies"]);
    // 已有清單：再勾回來 → 照表順序插回去（不是接在最後）
    expect(nextRoleTabs("finance", ["overview", "expenses"], "ledger", true)).toEqual(["overview", "ledger", "expenses"]);
    // 勾父項＝它的可勾選子分頁全勾（款項往來是 hrOnly，不會加進去）
    expect(nextRoleTabs("finance", ["overview"], "billing", true)).toEqual(["overview", "ledger", "collection"]);
    expect(nextRoleTabs("finance", ["overview"], "payout", true)).toEqual(["overview", "payables", "records", "approvals", "pivot", "expenses"]);
    // 存的是父項 key（預設範圍）：取消放款底下一頁，只拿掉那頁
    expect(nextRoleTabs("finance", ["overview", "billing", "payout"], "expenses", false)).toEqual([
      "overview", "ledger", "collection", "payables", "records", "approvals", "pivot",
    ]);
    // 舊 key（原「請款與放款」父項 disbursements、主頁 list）換成它拆出去的子分頁，不含費用與給付
    expect(nextRoleTabs("finance", ["overview"], "disbursements", true)).toEqual(["overview", "ledger", "collection", "payables", "records", "approvals", "pivot"]);
    expect(nextRoleTabs("finance", ["overview", "list"], "pivot", true)).toEqual(["overview", "ledger", "collection", "payables", "records", "pivot"]);
    // 重複勾／重複取消是冪等的；取消到沒有 → 空陣列
    expect(nextRoleTabs("finance", ["overview"], "overview", true)).toEqual(["overview"]);
    expect(nextRoleTabs("finance", ["overview"], "expenses", false)).toEqual(["overview"]);
    expect(nextRoleTabs("finance", ["overview"], "overview", false)).toEqual([]);
  });

  it("nextRoleTabs：殘留的 hrOnly／不認得的 key 順手丟掉；勾 hrOnly 的 key 不會加進去", () => {
    expect(nextRoleTabs("finance", ["overview", "cashflow", "bonusSheet", "nope"], "expenses", true)).toEqual(["overview", "expenses"]);
    expect(nextRoleTabs("finance", ["overview", "cashflow"], "overview", false)).toEqual([]);
    expect(nextRoleTabs("finance", ["overview"], "cashflow", true)).toEqual(["overview"]);
    expect(nextRoleTabs("finance", undefined, "cashflow", true)).toEqual(configurableTabsForRole("finance").map((t) => t.key));
  });

  it("舊分頁 key receivables（2026-10-27 併入請款與放款）：存過舊 key 的會計範圍視同勾了 disbursements", () => {
    expect(LEGACY_TAB_ALIASES).toEqual({
      receivables: "disbursements",
      sheets: "statements",
      advances: "expenses",
      optionLists: "aiAccess",
    });
    // 設定頁再勾／取消時舊 key 換成新 key，不會被當成不認得的 key 丟掉
    // （2026-12-28 會計選單合併後 disbursements 再換成請款／放款底下的六個子分頁，不含費用與給付。）
    const SIX = ["ledger", "collection", "payables", "records", "approvals", "pivot"];
    expect(nextRoleTabs("finance", ["overview", "receivables"], "expenses", true)).toEqual(["overview", ...SIX, "expenses"]);
    expect(nextRoleTabs("finance", ["overview", "receivables"], "disbursements", false)).toEqual(["overview"]);
    // 讀取端：只勾過「請款與未收款」的會計仍看得到合併後的頁（含舊網址轉過去的位置）
    const legacyOnly = roleNavOf("accountant", { roles: { accountant: { sections: ["finance"], tabs: { finance: ["projects", "receivables"] } } } });
    expect(legacyOnly?.tabs.finance).toEqual(SIX);
    const legacyTabs = tabsForSection("finance", null, { roleNav: legacyOnly });
    expect(legacyTabs.map((t) => t.key)).toEqual(["billing", "payout"]);
    // 不擴權：費用與給付、財務總覽、款項往來原本沒開，合併後也沒有
    expect(legacyTabs.flatMap((t) => t.children?.map((c) => c.key) ?? [])).toEqual(SIX);
    expect(tabsForSection("projects", null, { roleNav: legacyOnly }).map((t) => t.key)).toEqual(["projects"]);
    expect(isAdminPathAllowed({ pathname: "/admin/disbursements?view=receivables", roleNav: legacyOnly })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/disbursements?view=payables", roleNav: legacyOnly })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/expenses", roleNav: legacyOnly })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/finance", roleNav: legacyOnly })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/clients", roleNav: legacyOnly })).toBe(false);
    // 新舊 key 都有：去重
    const both = roleNavOf("accountant", { roles: { accountant: { sections: ["finance"], tabs: { finance: ["receivables", "disbursements"] } } } });
    expect(both?.tabs.finance).toEqual(SIX);
  });

  it("2026-12-28 會計選單合併：舊會計範圍 key 相容、不擴權（list／approvals／expenses／directory 各自只開原本那幾頁）", () => {
    const granted = (finance: string[]) => roleNavOf("accountant", { roles: { accountant: { sections: ["finance"], tabs: { finance } } } });
    const open = (roleNav: RoleNavConfig | null, pathname: string) => isAdminPathAllowed({ pathname, roleNav });
    // 只勾過主頁 list：四個檢視都在，待簽核／年度總覽／費用與給付不跟著開
    const listOnly = granted(["list"]);
    expect(listOnly?.tabs.finance).toEqual(["ledger", "collection", "payables", "records"]);
    for (const path of ["/admin/disbursements", "/admin/disbursements?view=receivables", "/admin/disbursements?view=payables", "/admin/disbursements?view=records", "/admin/disbursements/9f"]) {
      expect(open(listOnly, path), path).toBe(true);
    }
    for (const path of ["/admin/disbursements/approvals", "/admin/disbursements/pivot", "/admin/expenses", "/admin/finance", "/admin/cashflow", "/admin/cashflow?dir=out"]) {
      expect(open(listOnly, path), path).toBe(false);
    }
    // 只勾過待簽核：只開那一頁，放款父項直達它
    const approvalsOnly = granted(["approvals"]);
    expect(tabsForSection("finance", null, { roleNav: approvalsOnly }).map((t) => [t.key, t.href])).toEqual([["payout", "/admin/disbursements/approvals"]]);
    expect(open(approvalsOnly, "/admin/disbursements/approvals")).toBe(true);
    expect(open(approvalsOnly, "/admin/disbursements")).toBe(false);
    expect(open(approvalsOnly, "/admin/disbursements?view=records")).toBe(false);
    // 只勾過費用與給付：請款與放款頁不跟著開
    const expensesOnly = granted(["expenses"]);
    expect(tabsForSection("finance", null, { roleNav: expensesOnly }).map((t) => [t.key, t.href])).toEqual([["payout", "/admin/expenses"]]);
    expect(open(expensesOnly, "/admin/expenses?section=advances")).toBe(true);
    expect(open(expensesOnly, "/admin/disbursements?view=payables")).toBe(false);
    // 名冊：finance 裡勾過的名冊（父項或單頁）歸位到總務區，只開原本那幾頁，總務區其他頁不開
    const directory = granted(["overview", "directory"]);
    expect(directory?.tabs).toMatchObject({ finance: ["overview"], generalAffairs: ["directory"] });
    expect(directory?.sections).toContain("generalAffairs");
    for (const path of ["/admin/clients", "/admin/clients/c1", "/admin/vendors", "/admin/companies"]) expect(open(directory, path), path).toBe(true);
    expect(open(directory, "/admin/duty-rosters")).toBe(false);
    expect(open(directory, "/admin/announcements")).toBe(false);
    const vendorsOnly = granted(["vendors"]);
    expect(vendorsOnly?.tabs.generalAffairs).toEqual(["vendors"]);
    expect(open(vendorsOnly, "/admin/vendors/v1")).toBe(true);
    expect(open(vendorsOnly, "/admin/clients")).toBe(false);
    // 沒勾名冊的不會多出名冊
    expect(open(granted(["overview", "disbursements"]), "/admin/clients")).toBe(false);
    // 款項往來：會計怎麼勾（新舊 key）都開不了
    for (const key of ["cashflow", "cashflowIn", "cashflowOut", "billing", "payout"]) {
      const nav = granted([key]);
      expect(open(nav, "/admin/cashflow"), key).toBe(false);
      expect(open(nav, "/admin/cashflow?dir=in"), key).toBe(false);
      expect(open(nav, "/admin/cashflow?dir=out"), key).toBe(false);
    }
    // 換算結果再讀一次不變（設定頁存回去的就是它）
    for (const nav of [listOnly, approvalsOnly, expensesOnly, directory, vendorsOnly]) {
      expect(roleNavOf("accountant", { roles: { accountant: JSON.parse(JSON.stringify(nav)) } })).toEqual(nav);
    }
  });

  it("舊分頁 key sheets（2026-11-09 出勤月表併入出勤統計表）：只勾過出勤月表的會計看得到出勤統計表", () => {
    const legacyOnly = roleNavOf("accountant", { roles: { accountant: { sections: ["attendance"], tabs: { attendance: ["sheets"] } } } });
    expect(legacyOnly?.tabs.hr).toEqual(["statements"]);
    expect(tabsForSection("hr", null, { roleNav: legacyOnly }).map((t) => t.key)).toEqual(["attendanceStatements"]);
    expect(isAdminPathAllowed({ pathname: "/admin/attendance-statements?employee=e1&period=2026-10", roleNav: legacyOnly })).toBe(true);
    expect(nextRoleTabs("hr", ["sheets"], "punches", true)).toEqual(["punches", "statements"]);
    // 遲到說明（lateReports）併入打卡紀錄：不對應成 punches（避免只給遲到說明的自訂角色被放大成整個打卡紀錄），舊 key 直接丟棄
    const lateOnly = roleNavOf("accountant", { roles: { accountant: { sections: ["attendance"], tabs: { attendance: ["lateReports"] } } } });
    expect(lateOnly?.tabs.hr ?? []).not.toContain("punches");
    expect(tabsForSection("hr", null, { roleNav: lateOnly }).map((t) => t.key)).not.toContain("punchRecords");
  });

  it("舊分頁 key（2026-11-09 薪資與費用合併）：advances → expenses；payslips／tax／cash 刻意不設別名、直接丟棄（HR 專屬功能不放大成會計可見頁）", () => {
    const legacy = roleNavOf("accountant", { roles: { accountant: { sections: ["payroll"], tabs: { payroll: ["expenses", "advances"] } } } });
    expect(legacy?.tabs.finance).toEqual(["expenses"]);
    // 2026-12-28 費用與給付是「放款」的子分頁：只開那一頁，放款其他子分頁不跟著開
    const leaves = (roleNav: RoleNavConfig | null) =>
      tabsForSection("finance", null, { roleNav }).flatMap((t) => t.children?.map((c) => `${t.key}/${c.key}`) ?? [t.key]);
    expect(leaves(legacy)).toEqual(["payout/expenses"]);
    expect(isAdminPathAllowed({ pathname: "/admin/expenses?section=advances", roleNav: legacy })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/payroll", roleNav: legacy })).toBe(false);
    const advOnly = roleNavOf("accountant", { roles: { accountant: { sections: ["payroll"], tabs: { payroll: ["advances"] } } } });
    expect(leaves(advOnly)).toEqual(["payout/expenses"]);
    for (const dead of ["payslips", "tax", "cash"]) {
      const only = roleNavOf("accountant", { roles: { accountant: { sections: ["payroll"], tabs: { payroll: [dead] } } } });
      expect(only?.tabs.finance ?? [], dead).not.toContain("payroll");
      expect(only?.tabs.finance ?? [], dead).not.toContain("expenses");
      expect(tabsForSection("finance", null, { roleNav: only }).map((t) => t.key), dead).toEqual([]);
    }
    // 月結發薪 hrOnly：自訂範圍勾 payroll 也不列、直開擋下
    const customPayroll = roleNavOf("accountant", { roles: { accountant: { sections: ["payroll"], tabs: { payroll: ["payroll", "expenses"] } } } });
    expect(leaves(customPayroll)).toEqual(["payout/expenses"]);
    expect(isAdminPathAllowed({ pathname: "/admin/payroll", roleNav: customPayroll })).toBe(false);
    expect(nextRoleTabs("finance", ["tax", "cash", "advances"], "cashflow", true)).toEqual(["expenses"]);
    // 會計預設：只開「費用與給付」，直開月結發薪 → false
    expect(isAdminPathAllowed({ pathname: "/admin/payroll", roleNav: ACCOUNTANT_DEFAULT_NAV })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/expenses", roleNav: ACCOUNTANT_DEFAULT_NAV })).toBe(true);
  });

  it("目前的 hrOnly 頁是法規、月結發薪、款項往來、未核准加班（下面的路徑與提示測試會自動涵蓋）", () => {
    expect(HR_ONLY_TABS.map(({ section, tab }) => `${section}/${tab.key}`)).toEqual([
      "hr/lawTracking",
      "finance/cashflowIn",
      "finance/overtimeC",
      "finance/cashflowOut",
      "admin/unapprovedOvertime",
      "admin/permissions",
    ]);
  });

  it("isHrOnlyAdminPath：HR 限定頁（含 query／尾斜線／子路徑）→ true；其他頁、首頁、未知路徑 → false", () => {
    for (const { tab } of HR_ONLY_TABS) {
      expect(isHrOnlyAdminPath(tab.href), tab.href).toBe(true);
      // C單是同路徑靠 query 分頁（/admin/expenses?section=overtime），尾斜線／子路徑不是它的網址形狀；
      // 只驗多帶一個參數仍認得。費用與給付本頁（不帶 section）不是 HR 限定，見下面 false 清單。
      const sep = tab.href.includes("?") ? "&" : "?";
      expect(isHrOnlyAdminPath(`${tab.href}${sep}year=2026`), tab.href).toBe(true);
      if (!tab.href.includes("?")) {
        expect(isHrOnlyAdminPath(`${tab.href}/`), tab.href).toBe(true);
        expect(isHrOnlyAdminPath(`${tab.href}/detail`), tab.href).toBe(true);
      }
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

describe("未核准加班報表（2026-11 加班事前核准制）：管理區報表底下、HR／平台管理員限定", () => {
  it("在管理區「報表」底下、緊接報表中心；網址解析到自己的子分頁（不被 /admin/reports 搶走）", () => {
    expect(subTabsFor("admin", "reportCenter").map((t) => t.key)).toEqual(["reports", "unapprovedOvertime", "dashboard"]);
    expect(resolveAdminPath("/admin/reports/unapproved-overtime")).toMatchObject({
      section: "admin",
      tab: "reportCenter",
      sub: "unapprovedOvertime",
      title: "未核准加班報表",
      isDetail: false,
    });
    expect(resolveAdminPath("/admin/reports")).toMatchObject({ section: "admin", tab: "reportCenter", sub: "reports" });
  });

  it("HR／平台管理員看得到、直開放行；會計（預設或自訂含管理區）都不列、直開擋下", () => {
    expect(isAdminPathAllowed({ pathname: "/admin/reports/unapproved-overtime", roleNav: null })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/reports/unapproved-overtime", roleNav: ACCOUNTANT_DEFAULT_NAV })).toBe(false);
    const custom = roleNavOf("accountant", { roles: { accountant: { sections: ["system"] } } });
    expect(subTabsFor("admin", "reportCenter", null, { roleNav: custom }).map((t) => t.key)).not.toContain("unapprovedOvertime");
    expect(isAdminPathAllowed({ pathname: "/admin/reports/unapproved-overtime", roleNav: custom })).toBe(false);
    expect(isHrOnlyAdminPath("/admin/reports/unapproved-overtime")).toBe(true);
    expect(configurableTabsForRole("admin").map((t) => t.key)).not.toContain("unapprovedOvertime");
  });
});

describe("總務區與公務車模組（2026-12-27 總務區新增，公務車由管理區搬入）", () => {
  it("總務區三個父項：公務車（模組預設隱藏，勾選後排第一）／值日／總機／公告與資訊；管理區與人資區不再列", () => {
    // 2026-12-28 名冊由會計區搬入，排最後
    expect(tabsForSection("generalAffairs", null).map((t) => t.key)).toEqual(["duty", "announceInfo", "directory"]);
    expect(tabsForSection("generalAffairs", { vehicles: false }).map((t) => t.key)).toEqual(["duty", "announceInfo", "directory"]);
    expect(tabsForSection("generalAffairs", { vehicles: true }).map((t) => t.key)).toEqual(["vehicles", "duty", "announceInfo", "directory"]);
    expect(tabsForSection("admin", { vehicles: true }).map((t) => t.key)).not.toContain("vehicles");
    expect(tabsForSection("hr", { vehicles: true }).map((t) => t.key)).not.toContain("duty");
    expect(tabsForSection("hr", { vehicles: true }).map((t) => t.key)).not.toContain("announceInfo");
    expect(ADMIN_MODULES.find((m) => m.key === "vehicles")).toMatchObject({ href: "/admin/vehicles", section: "generalAffairs" });
    expect(adminModulesOf({ adminModules: { vehicles: true } })).toEqual({ vehicles: true });
  });

  it("路由：車輛列表／預約總覽／用車紀錄／設定；車輛與用車紀錄的子路徑是 detail", () => {
    expect(resolveAdminPath("/admin/vehicles")).toMatchObject({ section: "generalAffairs", tab: "vehicles", sub: "list", isDetail: false, module: "vehicles" });
    expect(resolveAdminPath("/admin/vehicles/bookings")).toMatchObject({ tab: "vehicles", sub: "bookings", isDetail: false });
    expect(resolveAdminPath("/admin/vehicles/trips")).toMatchObject({ tab: "vehicles", sub: "trips", isDetail: false });
    expect(resolveAdminPath("/admin/vehicles/settings")).toMatchObject({ tab: "vehicles", sub: "settings", narrow: true, isDetail: false });
    expect(resolveAdminPath("/admin/vehicles/trips/xxx")).toMatchObject({ sub: "trips", isDetail: true, title: "用車紀錄", parentPath: "/admin/vehicles/trips" });
    expect(resolveAdminPath("/admin/vehicles/abc")).toMatchObject({ sub: "list", isDetail: true, title: "車輛資料", parentPath: "/admin/vehicles" });
    expect(subTabsFor("generalAffairs", "vehicles").map((t) => t.key)).toEqual(["list", "bookings", "trips", "settings"]);
    expect(subTabsFor("generalAffairs", "vehicles").map((t) => t.label)).toEqual(["車輛", "預約總覽", "用車紀錄", "設定"]);
  });

  it("會計預設的總務區只有名冊（2026-12-28 由會計區搬入）：公務車／值日／公告都不開，直開也不放行", () => {
    expect(ACCOUNTANT_DEFAULT_NAV.tabs.generalAffairs).toEqual(["directory"]);
    expect(sectionsForRole(ACCOUNTANT_DEFAULT_NAV, { vehicles: true }).find((section) => section.key === "generalAffairs")?.href).toBe("/admin/clients");
    for (const pathname of ["/admin/clients", "/admin/vendors/v1", "/admin/companies"]) {
      expect(isAdminPathAllowed({ pathname, roleNav: ACCOUNTANT_DEFAULT_NAV, modules: { vehicles: true } }), pathname).toBe(true);
    }
    // 總務行政（general_affairs）的範圍不變：名冊沒有跟著開
    const ga = roleNavOf("general_affairs", null);
    expect(tabsForSection("generalAffairs", { vehicles: true }, { roleNav: ga }).map((t) => t.key)).toEqual(["vehicles", "duty", "announceInfo"]);
    expect(isAdminPathAllowed({ pathname: "/admin/clients", roleNav: ga, modules: { vehicles: true } })).toBe(false);
    for (const pathname of ["/admin/vehicles", "/admin/vehicles/trips/x", "/admin/duty-rosters", "/admin/announcements"]) {
      expect(isAdminPathAllowed({ pathname, roleNav: ACCOUNTANT_DEFAULT_NAV, modules: { vehicles: true } }), pathname).toBe(false);
    }
  });

  it("會計搬家前勾過的頁歸位總務區、不擴權：管理區勾公務車、人資區勾值日／公告、整個管理區或人資區開放", () => {
    const granted = (accountant: unknown) => roleNavOf("accountant", { roles: { accountant } });
    // 管理區勾公務車父項 → 總務區只開公務車（值日／公告不跟著開）
    const vehiclesOnly = granted({ sections: ["admin"], tabs: { admin: ["vehicles"] } });
    expect(vehiclesOnly?.tabs.generalAffairs).toEqual(["vehicles"]);
    expect(tabsForSection("generalAffairs", { vehicles: true }, { roleNav: vehiclesOnly }).map((t) => t.key)).toEqual(["vehicles"]);
    expect(isAdminPathAllowed({ pathname: "/admin/vehicles/bookings", roleNav: vehiclesOnly, modules: { vehicles: true } })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/duty-rosters", roleNav: vehiclesOnly, modules: { vehicles: true } })).toBe(false);
    // 管理區只勾預約總覽子分頁 → 只開那一頁
    const bookingsOnly = granted({ sections: ["admin"], tabs: { admin: ["bookings"] } });
    expect(isAdminPathAllowed({ pathname: "/admin/vehicles/bookings", roleNav: bookingsOnly, modules: { vehicles: true } })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/vehicles", roleNav: bookingsOnly, modules: { vehicles: true } })).toBe(false);
    // 人資區勾值日與公告子分頁 → 歸位總務區，公務車不跟著開
    const dutyAnnounce = granted({ sections: ["hr"], tabs: { hr: ["duty", "announcements"] } });
    expect(dutyAnnounce?.tabs.generalAffairs).toEqual(["duty", "announcements"]);
    expect(isAdminPathAllowed({ pathname: "/admin/duty-rosters", roleNav: dutyAnnounce, modules: { vehicles: true } })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/announcements", roleNav: dutyAnnounce, modules: { vehicles: true } })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/company-info", roleNav: dutyAnnounce, modules: { vehicles: true } })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/vehicles", roleNav: dutyAnnounce, modules: { vehicles: true } })).toBe(false);
    // 整個管理區開放 → 公務車照舊開，值日／公告不補；整個人資區開放 → 值日／公告照舊開，公務車不補
    const wholeAdmin = granted({ sections: ["admin"] });
    expect(wholeAdmin?.tabs.generalAffairs).toEqual(["vehicles"]);
    const wholeHr = granted({ sections: ["hr"] });
    expect(wholeHr?.tabs.generalAffairs).toEqual(["duty", "announceInfo"]);
    // 舊分區設定（settings 勾公務車、announce 勾公告）一樣歸位
    expect(granted({ sections: ["settings"], tabs: { settings: ["vehicles"] } })?.tabs.generalAffairs).toEqual(["vehicles"]);
    expect(granted({ sections: ["announce"], tabs: { announce: ["announcements"] } })?.tabs.generalAffairs).toEqual(["announcements"]);
  });
});

describe("帶 query 的子分頁：遲到說明／工作日誌（打卡紀錄三檢視）", () => {
  it("工作日誌是打卡紀錄的子分頁，href＝/admin/punch-records?view=worklog、受 worklog 模組控制", () => {
    expect(subTabsFor("hr", "punchRecords").find((t) => t.key === "worklog")).toMatchObject({
      label: "工作日誌",
      href: "/admin/punch-records?view=worklog",
      module: "worklog",
    });
    expect(ADMIN_MODULES.find((m) => m.key === "worklog")).toMatchObject({ href: "/admin/punch-records?view=worklog", section: "hr" });
  });

  it("queryNavFor：?view=late／worklog 才亮對應子分頁；其他 view 或沒 query → null（照路由表＝打卡紀錄）", () => {
    expect(queryNavFor("hr", "/admin/punch-records", "?view=worklog")?.sub?.key).toBe("worklog");
    expect(queryNavFor("hr", "/admin/punch-records/", "view=late&x=1")?.sub?.key).toBe("late");
    expect(queryNavFor("hr", "/admin/punch-records", new URLSearchParams("view=worklog"))?.tab.key).toBe("punchRecords");
    expect(queryNavFor("hr", "/admin/punch-records", "")).toBeNull();
    expect(queryNavFor("hr", "/admin/punch-records", null)).toBeNull();
    expect(queryNavFor("hr", "/admin/attendance-statements", "?view=worklog")).toBeNull();
    expect(resolveAdminPath("/admin/punch-records?view=worklog")).toMatchObject({ section: "hr", tab: "punchRecords", sub: "punches" });
  });

  it("工作日誌模組預設開（沒設定＝列）；明確 false 才不列；其他模組照舊要明確 true", () => {
    const subs = (modules: Parameters<typeof tabsForSection>[1]) =>
      tabsForSection("hr", modules).find((t) => t.key === "punchRecords")?.children?.map((c) => c.key);
    expect(subs({})).toContain("worklog");
    expect(subs({ worklog: true })).toContain("worklog");
    expect(subs({ worklog: false })).not.toContain("worklog");
    expect(isModuleEnabled({}, "worklog")).toBe(true);
    expect(isModuleEnabled({ worklog: false }, "worklog")).toBe(false);
    expect(isModuleEnabled({}, "vehicles")).toBe(false);
  });
});
