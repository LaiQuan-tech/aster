import { describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { collectSalaryGaps, employedInPeriodOf, evaluatePeriodChecklist, evaluatePeriodEmployees, salaryMissingWarning, type SalaryLite } from "../services/payroll-period.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

// ⚠️ 假資料（repo 公開）。
const person = (id: string, over: Row = {}) => ({ id, name: `員工${id}`, status: "active", hire_date: "2021-01-01", terminated_at: null, ...over })
const pay = (employee_id: string, over: Partial<SalaryLite> = {}): SalaryLite => ({ employee_id, method: "monthly", base_salary: "40000", daily_wage: null, hourly_wage: null, ...over })

describe("collectSalaryGaps", () => {
  it("沒有設定、本薪與時薪全為 0 或空的都列出；填好的不列", () => {
    const people = ["1", "2", "3", "4", "5"].map((id) => person(id))
    const gaps = collectSalaryGaps(people, [pay("1"), pay("2", { base_salary: "0", hourly_wage: "0" }), pay("3", { method: "hourly", base_salary: null, hourly_wage: "200" }), pay("4", { method: null, base_salary: null })])
    expect(gaps).toEqual([
      { employeeId: "2", kind: "incomplete", label: "月薪制缺本薪" },
      { employeeId: "4", kind: "incomplete", label: "月薪制缺本薪" },
      { employeeId: "5", kind: "none", label: "還沒有薪資設定" },
    ])
  })

  it("跨年：12 月離職的人算 12 月、不算 1 月；1 月到職的人反過來", () => {
    const people = [person("left", { status: "terminated", terminated_at: "2026-12-15" }), person("new", { hire_date: "2027-01-04" })]
    expect(collectSalaryGaps(employedInPeriodOf(people, "2026-12"), []).map((g) => g.employeeId)).toEqual(["left"])
    expect(collectSalaryGaps(employedInPeriodOf(people, "2027-01"), []).map((g) => g.employeeId)).toEqual(["new"])
  })

  it("沒有人缺 → 沒有提醒", () => {
    expect(salaryMissingWarning([], new Map())).toBeNull()
  })
})

describe("檢查清單與逐人列表", () => {
  it("只多一則提醒：四項阻擋、ready、blockers 都不受影響", async () => {
    fake.reset()
    fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
    fake.db.employees = [{ ...person("e1"), tenant_id: TENANT_ID, emp_no: "T1" }]
    fake.db.attendance_sheets = [{ id: "s1", tenant_id: TENANT_ID, employee_id: "e1", period: "2026-12", status: "approved" }]
    const list = await evaluatePeriodChecklist(TENANT_ID, "2026-12")
    expect(list.ready).toBe(true)
    expect(list.items.map((i) => i.passed)).toEqual([true, true, true, true])
    expect(list.warnings).toEqual([expect.objectContaining({ code: "salary_missing", count: 1, employees: [{ employeeId: "e1", employeeName: "員工e1" }] })])
    const { employees } = await evaluatePeriodEmployees(TENANT_ID, "2026-12")
    expect(employees[0]).toMatchObject({ salaryGap: { kind: "none", label: "還沒有薪資設定" }, blockers: [], ready: true, reminders: ["salary_gap"] })
  })
})
