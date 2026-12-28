import { describe, expect, it } from "vitest"
import { CAPABILITIES, DEFAULT_PERMISSION_MATRIX, PERMISSION_ROLES, canPermission, permissionLevel, permissionMatrix, permissionOptions, withPermissionOverride } from "../permissions.js"

describe("權限矩陣（單一來源）", () => {
  it("預設：總務只管總務區，會計不看薪資，管理員全看（放款明細可編輯）、只不看分潤趴數", () => {
    expect(permissionLevel(null, "general_affairs", "general.vehicles")).toBe("edit")
    expect(permissionLevel(null, "general_affairs", "hr.payroll")).toBe("none")
    expect(permissionLevel(null, "general_affairs", "finance.disbursements")).toBe("none")
    expect(permissionLevel(null, "accountant", "finance.disbursements")).toBe("edit")
    expect(permissionLevel(null, "accountant", "hr.payroll")).toBe("none")
    expect(permissionLevel(null, "accountant", "projects.profitShare")).toBe("none")
    expect(permissionLevel(null, "hr_admin", "hr.payroll")).toBe("edit")
    expect(permissionLevel(null, "hr_admin", "projects.profitShare")).toBe("none")
    expect(permissionLevel(null, "hr_admin", "finance.disbursements")).toBe("approve")
  })
  it("老闆／平台管理員鎖定全開，改權限的權力不外放", () => {
    const f = { permissionMatrix: { "admin.permissions": { accountant: "approve" }, "hr.payroll": { platform_admin: "none" } } }
    expect(permissionLevel(f, "platform_admin", "hr.payroll")).toBe("approve")
    expect(permissionLevel(f, "accountant", "admin.permissions")).toBe("none")
  })
  it("覆寫即時生效；改回預設就移除覆寫", () => {
    const f1 = withPermissionOverride(null, "finance.disbursements", "hr_admin", "view")
    expect(canPermission(f1, "hr_admin", "finance.disbursements", "view")).toBe(true)
    const f2 = withPermissionOverride(f1, "finance.disbursements", "hr_admin", "approve")
    expect(f2).not.toHaveProperty("permissionMatrix")
  })
  it("每個可調整的格子，預設值都在選項裡；鎖定的格子一定有原因", () => {
    for (const { capability, cells } of permissionMatrix(null)) {
      for (const role of PERMISSION_ROLES) {
        if (role === "platform_admin") continue
        const options = permissionOptions(capability.key, role)
        if (options.length > 0) expect(options).toContain(DEFAULT_PERMISSION_MATRIX[capability.key][role])
        else expect(cells[role]).toMatchObject({ locked: true, overridden: false, lockReason: expect.any(String) })
      }
    }
    expect(Object.keys(DEFAULT_PERMISSION_MATRIX).sort()).toEqual(CAPABILITIES.map((c) => c.key).sort())
  })
  it("以前存下、現在不支援的等級：鎖定格子忽略；其餘收斂到最接近的選項，不會變寬", () => {
    const f = { permissionMatrix: { "hr.payroll": { accountant: "edit", hr_admin: "approve" }, "projects.view": { manager: "none" } } }
    expect(permissionLevel(f, "accountant", "hr.payroll")).toBe("none")
    expect(permissionLevel(f, "hr_admin", "hr.payroll")).toBe("edit")
    expect(permissionLevel(f, "manager", "projects.view")).toBe("view")
  })
  it("矩陣含全部角色與功能，platform 列鎖定", () => {
    const m = permissionMatrix(null)
    expect(m.length).toBeGreaterThan(10)
    expect(m.every((r) => r.cells.platform_admin.locked)).toBe(true)
  })
})
