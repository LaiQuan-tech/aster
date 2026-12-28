import { describe, expect, it } from "vitest";
import {
  ADMIN_REDIRECTS,
  canSeeGroupFinancialsOf,
  activeNavKey,
  canSeeGroupOverviewOf,
  navItemsFor,
  sectionsForRole,
  isAdminPathAllowed,
  isGroupFinancialsAdminPath,
  isGroupOverviewAdminPath,
  offLimitsCopy,
  roleNavOf,
  tabsForSection,
  type AdminSectionKey,
} from "../admin-nav";

// 集團財務（/me.canSeeGroupFinancials，2026-10-26）只給老闆／platform_admin／授權 HR。
// 集團總覽不是分頁、只給在職 platform_admin（2026-12-27 起在 /admin/group-overview，側欄第二項）；
// 獎金分潤併入獎金季發放，專案獎金總表改在頁內區塊守門——目前沒有分頁帶 groupFinancials（機制保留）。
describe("集團財務導覽", () => {
  const financeKeys = (canSeeGroupFinancials?: boolean) =>
    tabsForSection("finance", null, { canSeeGroupFinancials }).map((t) => t.key);

  it("集團總覽不是分頁：不論 canSeeGroupFinancials 都不列；守門看的是 canSeeGroupOverview，不是集團財務", () => {
    for (const v of [false, true, undefined]) expect(financeKeys(v)).not.toContain("groupOverview");
    expect(ADMIN_REDIRECTS.some((r) => r.source === "/admin/group-overview")).toBe(false);
    expect(isGroupFinancialsAdminPath("/admin/group-overview")).toBe(false);
  });

  it("目前沒有集團財務分頁：canSeeGroupFinancials 不論 true／false／省略，財務分頁清單都一樣；其他頁不受影響", () => {
    expect(financeKeys(false)).toEqual(financeKeys(true));
    expect(financeKeys(undefined)).toEqual(financeKeys(true));
    expect(isGroupFinancialsAdminPath("/admin/projects")).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/payroll", roleNav: null, canSeeGroupFinancials: false })).toBe(true);
  });

  it("獎金分潤（2026-10-27 併入獎金季發放）：分頁條件＝兩者聯集——HR 不論能否看集團財務都列；總表改在頁內守門", () => {
    // 2026-12-27 角色分區：獎金分潤在專案區
    expect(tabsForSection("projects", null, { canSeeGroupFinancials: false }).map((t) => t.key)).toContain("bonus");
    expect(tabsForSection("projects", null, { canSeeGroupFinancials: true }).map((t) => t.key)).toContain("bonus");
    expect(financeKeys(true)).not.toContain("bonusSheet");
    expect(isGroupFinancialsAdminPath("/admin/bonus-sheet")).toBe(false);
    expect(isGroupFinancialsAdminPath("/admin/bonus-runs/r1")).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/bonus-sheet", roleNav: null, canSeeGroupFinancials: false })).toBe(true);
    expect(isAdminPathAllowed({ pathname: "/admin/bonus-runs/r1", roleNav: null, canSeeGroupFinancials: false })).toBe(true);
    // 會計：預設範圍不含；租戶開了 bonus 才列（同原「獎金季發放」，頁內兩塊對會計仍不畫，見 bonus-page-access）
    const accountantNav = { sections: ["home", "projects"] as AdminSectionKey[], tabs: {} };
    expect(tabsForSection("projects", null, { roleNav: accountantNav, canSeeGroupFinancials: true }).map((t) => t.key)).toContain("bonus");
    expect(tabsForSection("projects", null, { roleNav: { sections: ["home", "projects"], tabs: { projects: ["projects"] } }, canSeeGroupFinancials: true }).map((t) => t.key)).not.toContain("bonus");
  });

  it("被擋時的說明：獎金分潤已不是集團財務頁，看不到集團財務也照一般文案；其他頁維持原說法", () => {
    expect(offLimitsCopy({ pathname: "/admin/bonus-sheet", roleLabel: "此角色", canSeeGroupFinancials: false }).title).toBe("此頁未開放給此角色");
    expect(offLimitsCopy({ pathname: "/admin/bonus-runs", roleLabel: "會計", canSeeGroupFinancials: false }).title).toBe("此頁未開放給會計");
  });

  it("canSeeGroupFinancialsOf：新 API 照布林；舊 API 缺欄位退回 HR 角色", () => {
    expect(canSeeGroupFinancialsOf({ role: "hr_admin", canSeeGroupFinancials: false })).toBe(false);
    expect(canSeeGroupFinancialsOf({ role: "employee", canSeeGroupFinancials: true })).toBe(true);
    expect(canSeeGroupFinancialsOf({ role: "hr_admin" })).toBe(true);
    expect(canSeeGroupFinancialsOf({ role: "accountant" })).toBe(false);
    expect(canSeeGroupFinancialsOf(null)).toBe(false);
  });
});

describe("集團總覽明細、款項往來：只給在職平台管理員（2026-12-27）", () => {
  const PAGES = ["/admin/group-overview", "/admin/cashflow"];
  const open = (role: string, flag: boolean | undefined, pathname: string) =>
    isAdminPathAllowed({ pathname, roleNav: roleNavOf(role, null), canSeeGroupFinancials: true, canSeeGroupOverview: canSeeGroupOverviewOf({ role, canSeeGroupOverview: flag }) });

  it("平台管理員開得了；HR（含旗標錯置）、會計、離職的平台管理員被擋，提示不說可以去開放", () => {
    for (const path of PAGES) {
      expect(isGroupOverviewAdminPath(path)).toBe(true);
      expect(open("platform_admin", true, path)).toBe(true);
      expect(open("platform_admin", undefined, path)).toBe(true);
      expect(open("platform_admin", false, path)).toBe(false);
      expect(open("hr_admin", false, path)).toBe(false);
      expect(open("hr_admin", true, path)).toBe(false);
      expect(open("accountant", undefined, path)).toBe(false);
      expect(offLimitsCopy({ pathname: path, roleLabel: "會計" })).toEqual({ title: "此頁僅限平台管理員", body: "集團收支只開放給平台管理員，無法開放給其他角色。" });
    }
    expect(canSeeGroupOverviewOf(null)).toBe(false);
  });

  it("款項往來分頁：不是平台管理員就不列；會計自訂範圍勾了也不列；其他頁不受影響", () => {
    // 2026-12-28 會計選單合併：款項往來是請款（收入）／放款（匯出）底下的子分頁，守門不變
    const subKeys = (opts: Parameters<typeof tabsForSection>[2]) =>
      tabsForSection("finance", null, opts).flatMap((t) => t.children?.map((c) => c.key) ?? [t.key]);
    expect(subKeys({ canSeeGroupOverview: true })).toEqual(expect.arrayContaining(["cashflowIn", "cashflowOut"]));
    expect(tabsForSection("finance", null, { canSeeGroupOverview: false }).map((t) => t.key)).toEqual(["overview", "billing", "payout"]);
    expect(subKeys({ canSeeGroupOverview: false })).toEqual(["overview", "ledger", "collection", "payables", "records", "approvals", "pivot", "expenses", "overtimeC"]);
    // 直開網址（includeTab／includeSub）時，子分頁列也不列出來
    expect(subKeys({ canSeeGroupOverview: false, includeTab: "billing", includeSub: "cashflowIn" })).not.toContain("cashflowIn");
    expect(subKeys({ canSeeGroupOverview: false, includeTab: "payout", includeSub: "cashflowOut" })).not.toContain("cashflowOut");
    for (const key of ["cashflow", "cashflowIn", "cashflowOut"]) {
      const nav = { sections: ["home", "finance"] as AdminSectionKey[], tabs: { finance: ["overview", key] } };
      expect(tabsForSection("finance", null, { roleNav: nav }).map((t) => t.key), key).toEqual(["overview"]);
    }
    // 帶 ?dir= 的款項往來網址同樣只給平台管理員
    for (const path of ["/admin/cashflow?dir=in", "/admin/cashflow?year=2026&dir=out"]) {
      expect(open("platform_admin", true, path), path).toBe(true);
      expect(open("hr_admin", true, path), path).toBe(false);
      expect(open("accountant", undefined, path), path).toBe(false);
    }
    expect(open("hr_admin", false, "/admin")).toBe(true);
    expect(open("hr_admin", false, "/admin/disbursements")).toBe(true);
  });
});

describe("側欄「集團總覽」：首頁之後第二項，只有平台管理員", () => {
  const labels = (role: string, flag?: boolean) => navItemsFor(roleNavOf(role, null), null, canSeeGroupOverviewOf({ role, canSeeGroupOverview: flag })).map((i) => i.label);

  it("各角色看到的項目；其他角色與原本的分區完全相同", () => {
    expect(labels("platform_admin", true)).toEqual(["首頁", "集團總覽", "審核中心", "人資", "會計", "專案", "總務", "管理"]);
    expect(labels("hr_admin", true)).toEqual(["首頁", "審核中心", "人資", "會計", "專案", "總務", "管理"]);
    expect(labels("accountant", true)).toEqual(["首頁", "審核中心", "會計", "專案", "人資", "總務", "管理"]); // 總務＝名冊（2026-12-28 由會計區搬入）
    expect(labels("platform_admin", false)).not.toContain("集團總覽");
    for (const role of ["hr_admin", "accountant"]) expect(navItemsFor(roleNavOf(role, null), null, false)).toEqual(sectionsForRole(roleNavOf(role, null)));
  });

  it("亮起的項目：集團總覽亮自己、不亮首頁；其他頁照分區", () => {
    expect(activeNavKey("/admin/group-overview")).toBe("groupOverview");
    expect(activeNavKey("/admin/group-overview?year=2026")).toBe("groupOverview");
    expect(activeNavKey("/admin")).toBe("home");
    expect(activeNavKey("/admin/cashflow")).toBe("finance");
  });
});
