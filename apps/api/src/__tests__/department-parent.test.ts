import { describe, expect, it } from "vitest"
import { departmentParentError } from "../services/department-parent.js"

const depts = [
  { id: "a", parent_id: null },
  { id: "b", parent_id: "a" },
  { id: "c", parent_id: "b" },
  { id: "d", parent_id: null },
]

describe("departmentParentError — 拖曳改上層防循環", () => {
  it("合法上層、根層、新部門都放行", () => {
    expect(departmentParentError(depts, "c", "d")).toBeNull()
    expect(departmentParentError(depts, "c", null)).toBeNull()
    expect(departmentParentError(depts, null, "a")).toBeNull()
  })
  it("拖到自己或子孫底下擋下", () => {
    expect(departmentParentError(depts, "a", "a")?.error).toBe("department_cycle")
    expect(departmentParentError(depts, "a", "c")?.error).toBe("department_cycle")
  })
  it("上層不是本租戶部門擋下", () => {
    expect(departmentParentError(depts, "a", "zzz")?.error).toBe("parent_not_in_tenant")
  })
})
