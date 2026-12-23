import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { fixedAllowancesRouter } from "../routes/fixed-allowances.js"
import { payrollRouter } from "../routes/payroll.js"
import { salaryRouter } from "../routes/salary.js"
import { buildPayrollInputs, computeFromInputs, loadRuleConfigFor } from "../services/payroll-inputs.js"
import { insuredSalariesOf } from "../services/insured-salary.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/** 勞健保法定數值依薪資月份自動套用（2026-12-24）。識別碼、名稱、金額都是假值。 */

const app = express()
app.use(express.json())
app.use(fixedAllowancesRouter)
app.use(payrollRouter)
app.use(salaryRouter)
app.use(periodClosedErrorHandler)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
let server: Server
beforeAll(async () => {
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s))
  })
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const HR = "e1000000-0000-4000-8000-000000000001"
const A = "e1000000-0000-4000-8000-000000000002"
const B = "e1000000-0000-4000-8000-000000000003"
const NOV = "2026-11"

const employee = (id: string, userId: string | null, role: string, features: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, user_id: userId, role, name: `測試${id.slice(-1)}`, emp_no: null, dept_id: null, status: "active", features,
})
const salary = (id: string, over: Row = {}): Row => ({
  id: `s-${id.slice(-1)}`, tenant_id: TENANT_ID, employee_id: id, method: "monthly", base_salary: "42000", daily_wage: null, hourly_wage: null,
  labor_insured_salary: null, health_insured_salary: null, pension_voluntary_rate: null, agreed_hours_per_week: null, ...over,
})
const ruleRow = (config: unknown): Row => ({ tenant_id: TENANT_ID, version: 1, effective_from: "1900-01-01", active: true, config })
const oldInsurance = { labor: { rate: 0.5, employeeShare: 1 }, health: { rate: 0.5, employeeShare: 1 } }

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  resetColumnProbeCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [employee(HR, "u-hr", "hr_admin"), employee(A, null, "employee")]
  fake.db.salary_structures = [salary(A)]
  fake.db.employee_fixed_allowances = []
})

const auth = (r: request.Test) => r.set("Authorization", "Bearer u-hr")
const run = (period = NOV) => auth(request(server).post("/payroll/run")).send({ period })
const slip = (id = A, period = NOV) => (fake.db.payslips ?? []).find((p) => p.employee_id === id && p.period === period)?.breakdown as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

describe("loadRuleConfigFor 帶入法定數值", () => {
  it.each([
    ["沒設規則（退回預設）", null],
    ["規則壞掉（退回預設）", { nonsense: true }],
    ["租戶存了別的費率", { ...DEFAULT_RULE_CONFIG, insurance: oldInsurance }],
  ])("%s → 2026-01 起都是法定費率，且不動共用預設", async (_name, config) => {
    const before = structuredClone(DEFAULT_RULE_CONFIG)
    if (config) fake.db.rule_configs = [ruleRow(config)]
    const { rules } = await loadRuleConfigFor(TENANT_ID, NOV)
    expect(rules.insurance).toMatchObject({ labor: { rate: 0.125 }, health: { rate: 0.0517 }, statutory: { effectiveFrom: "2026-01-01" } })
    expect((await loadRuleConfigFor(TENANT_ID, "2027-01")).rules.insurance?.statutory?.effectiveFrom).toBe("2027-01-01")
    expect(DEFAULT_RULE_CONFIG).toEqual(before)
  })

  it("2025-12 以前維持租戶規則", async () => {
    fake.db.rule_configs = [ruleRow({ ...DEFAULT_RULE_CONFIG, insurance: oldInsurance })]
    expect((await loadRuleConfigFor(TENANT_ID, "2025-12")).rules.insurance).toEqual(oldInsurance)
  })
})

describe("POST /payroll/run", () => {
  it("投保薪資留空 → 自動對級距扣 1,050／651，不列缺資料、沒有警告；月表試算同一結果", async () => {
    const res = await run()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(slip()).toMatchObject({ laborInsurance: 1050, healthInsurance: 651 })
    expect(res.body).toMatchObject({ missingInsuredSalary: [], statutoryWarnings: [], insuredSalaryReview: [] })
    const inputs = await buildPayrollInputs(TENANT_ID, A, NOV)
    expect(computeFromInputs([], inputs)).toMatchObject({ laborInsurance: 1050, healthInsurance: 651 })
    expect(insuredSalariesOf(inputs.rules, inputs.salary, inputs.fixedAllowances)?.insured).toMatchObject({ labor: 42000, health: 42000 })
  })

  it("時薪制缺每週時數、又沒填投保薪資 → 列 missingInsuredSalary；0（不投保）不列", async () => {
    fake.db.employees!.push(employee(B, null, "employee"))
    const hourly = { method: "hourly", base_salary: null, hourly_wage: "200" }
    fake.db.salary_structures = [salary(A, hourly), salary(B, { ...hourly, labor_insured_salary: "0", health_insured_salary: "0" })]
    const res = await run()
    expect(res.body.missingInsuredSalary).toEqual([A])
    expect(slip(B)).toMatchObject({ laborInsurance: 0, healthInsurance: 0 })
  })

  it("不適用就業保險的人只扣普通事故", async () => {
    fake.db.employees = [employee(HR, "u-hr", "hr_admin"), employee(A, null, "employee", { employmentInsuranceExempt: true })]
    await run()
    expect(slip().laborInsurance).toBe(966)
  })

  it("跨年：2027-01 用新費率並警告待公告；尚未內建的年度沿用最新版並警告", async () => {
    const res = await run("2027-01")
    expect(slip(A, "2027-01")).toMatchObject({ laborInsurance: 1008 + 84, healthInsurance: 651 })
    expect(res.body.statutoryWarnings.join()).toContain("健保費率")
    expect((await run("2028-01")).body.statutoryWarnings.join()).toContain("尚未內建 2028 年")
  })

  it("已定案的薪資單不重算", async () => {
    fake.db.payslips = [{ id: "p1", tenant_id: TENANT_ID, employee_id: A, period: NOV, status: "finalized", breakdown: { laborInsurance: 0, net: 42000 } }]
    const res = await run()
    expect(res.body.skipped).toEqual([A])
    expect(slip()).toEqual({ laborInsurance: 0, net: 42000 })
  })
})

describe("PUT /salary、固定津貼頁", () => {
  it("清空投保薪資 → 存 null（不寫死級距）、回目前會用的投保薪資；沒帶就不動申報值", async () => {
    fake.db.salary_structures = [salary(A, { labor_insured_salary: "38200", health_insured_salary: "38200" })]
    const put = (body: object) => auth(request(server).put(`/salary/${A}`)).send(body)
    const keep = await put({ method: "monthly", baseSalary: 45000 })
    expect(keep.status, JSON.stringify(keep.body)).toBe(200)
    expect(keep.body.insuredSuggested).toBeUndefined()
    expect(Number(fake.db.salary_structures[0]!.labor_insured_salary)).toBe(38200)
    const auto = await put({ laborInsuredSalary: null })
    expect(fake.db.salary_structures[0]!.labor_insured_salary).toBeNull()
    expect(auto.body.insuredSuggested).toMatchObject({ base: 45000, labor: 45800 })
    await put({ laborInsuredSalary: 0 })
    expect(Number(fake.db.salary_structures[0]!.labor_insured_salary)).toBe(0)
    expect(fake.db.salary_structures[0]!.labor_insured_salary).not.toBeNull()
  })

  it("固定津貼 summary 帶「留空時會用的投保薪資」，不受目前申報值影響", async () => {
    fake.db.salary_structures = [salary(A, { labor_insured_salary: "38200" })]
    const res = await auth(request(server).get(`/salary/${A}/fixed-allowances`))
    expect(res.body.summary.pension).toMatchObject({ autoLaborInsured: 42000, autoHealthInsured: 42000 })
  })
})
