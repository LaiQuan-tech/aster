import { describe, expect, it } from "vitest";
import { ADMIN_ROUTES, capabilityCheckOf, isAdminPathAllowed, navItemsFor, roleNavOf, sectionsForRole, tabsForSection } from "../admin-nav";

/** 選單讀權限總覽同一份矩陣（2026-12-28）：沒有覆寫時不變；調成看不到 → 不列、直開擋下。 */
const HR = { id: "hr", role: "hr_admin" };
const ACC = { id: "acc", role: "accountant" };
const GA = { id: "ga", role: "general_affairs" };
const BOSS = { id: "boss", role: "employee" };
const allModules = { recruitment: true, kpi: true, ai: true, knowledge: true, dashboard: true, employeeMail: true, attendanceSettlement: true, vehicles: true, worklog: true };

describe("權限矩陣 × 後台選單", () => {
  it("沒有覆寫：HR、會計、總務看到的分區、分頁與可直開的頁跟以前一樣", () => {
    for (const me of [HR, ACC, GA]) {
      const roleNav = roleNavOf(me.role, {});
      const can = capabilityCheckOf(me, {});
      for (const modules of [{}, allModules]) {
        const plain = sectionsForRole(roleNav, modules);
        expect(sectionsForRole(roleNav, modules, can)).toEqual(plain);
        for (const s of plain) {
          expect(tabsForSection(s.key, modules, { roleNav, can }), `${me.role} ${s.key}`).toEqual(tabsForSection(s.key, modules, { roleNav }));
        }
        for (const r of ADMIN_ROUTES) {
          const base = { pathname: r.prefix, roleNav, modules };
          expect(isAdminPathAllowed({ ...base, can }), `${me.role} ${r.prefix}`).toBe(isAdminPathAllowed(base));
        }
      }
    }
  });

  it("HR 的放款與稽核調成看不到：選單拿掉、直開（含明細與帶 query 的檢視）擋下，其他頁照舊", () => {
    const features = { permissionMatrix: { "finance.disbursements": { hr_admin: "none" }, "admin.audit": { hr_admin: "none" } } };
    const can = capabilityCheckOf(HR, features);
    const allowed = (pathname: string) => isAdminPathAllowed({ pathname, roleNav: null, modules: {}, can });
    for (const path of ["/admin/finance", "/admin/disbursements", "/admin/disbursements?view=records", "/admin/disbursements/some-id", "/admin/audit-logs", "/admin/backups"]) {
      expect(allowed(path), path).toBe(false);
    }
    for (const path of ["/admin", "/admin/disbursements/approvals", "/admin/expenses", "/admin/employees", "/admin/settings/ai-access"]) {
      expect(allowed(path), path).toBe(true);
    }
    const keys = tabsForSection("finance", {}, { can }).flatMap((t) => t.children?.map((c) => c.key) ?? [t.key]);
    expect(keys).not.toContain("overview");
    expect(keys).not.toContain("records");
    expect(keys).toContain("expenses");
    expect(navItemsFor(null, {}, false, can).find((s) => s.key === "finance")?.href).not.toBe("/admin/finance");
  });

  it("老闆（一般角色）不受矩陣限制", () => {
    const features = { approval: { fallbackApproverEmpId: "BOSS" }, permissionMatrix: { "hr.payroll": { hr_admin: "none" } } };
    expect(capabilityCheckOf(BOSS, features)("hr.payroll", "edit")).toBe(true);
    expect(capabilityCheckOf(HR, features)("hr.payroll", "view")).toBe(false);
  });
});
