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
import { ruleConfigRouter } from "../routes/rule-config.js"
import { salaryRouter } from "../routes/salary.js"
import { buildPayrollInputs, computeFromInputs, forgetRuleConfigRows, loadRuleConfigFor } from "../services/payroll-inputs.js"
import { insuredSalariesOf } from "../services/insured-salary.js"
import { approvedAmountDiffOf } from "../services/payslip-finalize-checks.js"
import { renderPayslipHtml } from "../services/payslip-html.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/** 勞健保法定數值依薪資月份自動套用（2026-12-24）。識別碼、名稱、金額都是假值。 */

const app = express()
app.use(express.json())
app.use(fixedAllowancesRouter)
app.use(payrollRouter)
app.use(salaryRouter)
app.use(ruleConfigRouter)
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
  forgetRuleConfigRows(TENANT_ID)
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

describe("月中到職／離職按計費日數", () => {
  const dates = (hire: string | null, left: string | null, status = "active") => Object.assign(fake.db.employees![1]!, { hire_date: hire, terminated_at: left, status })

  it.each([
    ["月中到職：勞保 15 日、健保全月", "2026-11-16", null, 525, 651],
    ["月中離職：勞保 10 日、健保免繳", "2024-01-01", "2026-11-10", 350, 0],
    ["月底最後一日離職：整月", "2024-01-01", "2026-11-30", 1050, 651],
    ["離職日在之後的月份：整月", "2024-01-01", "2026-12-05", 1050, 651],
  ])("%s；月表試算同一結果", async (_name, hire, left, labor, health) => {
    dates(hire, left)
    const res = await run()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(slip()).toMatchObject({ laborInsurance: labor, healthInsurance: health })
    expect(computeFromInputs([], await buildPayrollInputs(TENANT_ID, A, NOV))).toMatchObject({ laborInsurance: labor, healthInsurance: health })
  })

  it.each([
    ["離職日早於本月", "2024-01-01", "2026-10-20", "active"],
    ["到職日晚於本月", "2026-12-01", null, "active"],
  ])("%s → 不扣，並提醒", async (_name, hire, left, status) => {
    dates(hire, left, status)
    const res = await run()
    expect(slip()).toMatchObject({ laborInsurance: 0, healthInsurance: 0 })
    expect(res.body.warnings).toEqual([expect.objectContaining({ employeeId: A, code: "insurance_not_covered" })])
    expect(res.body.autoInsuredSalary).toEqual([])
  })

  it("薪資單列印標出計費日數與健保免繳", async () => {
    dates("2024-01-01", "2026-11-10")
    await run()
    const html = renderPayslipHtml({ payslip: { period: NOV }, employeeName: "測試員工", breakdown: slip() as never })
    expect(html).toContain("計費 10 日")
    expect(html).toContain("本月免繳")
  })
})

describe("投保薪資的檢查與提示", () => {
  it("負數：PUT 400；資料庫已有負數 → 不扣、列 missingInsuredSalary", async () => {
    const put = await auth(request(server).put(`/salary/${A}`)).send({ laborInsuredSalary: -1 })
    expect(put.status).toBe(400)
    fake.db.salary_structures = [salary(A, { labor_insured_salary: "-1", health_insured_salary: "42000" })]
    const res = await run()
    expect(res.body.missingInsuredSalary).toEqual([A])
    expect(slip()).toMatchObject({ laborInsurance: 0, healthInsurance: 651 })
  })

  it("自動對級距的人與金額列在 autoInsuredSalary；有申報值的不列", async () => {
    fake.db.employees!.push(employee(B, null, "employee"))
    fake.db.salary_structures!.push(salary(B, { labor_insured_salary: "42000", health_insured_salary: "42000" }))
    const res = await run()
    expect(res.body.autoInsuredSalary).toEqual([{ employeeId: A, laborInsuredSalary: 42000, healthInsuredSalary: 42000, laborInsurance: 1050, healthInsurance: 651 }])
  })
})

describe("定案前比對", () => {
  const row = (id = A) => fake.db.payslips!.find((p) => p.employee_id === id)!
  const finalize = (body: object = {}) => auth(request(server).post(`/payslips/${row().id as string}/finalize`)).send(body)
  const approve = (money: Row) => {
    fake.db.attendance_sheets = [{ id: "sh1", tenant_id: TENANT_ID, employee_id: A, period: NOV, status: "approved", snapshot: { money } }]
  }

  it("金額和核准時不同：執行列出誰、核准時、現在；定案 409，確認後放行並記稽核，月表不退回", async () => {
    approve({ gross: 42000, laborInsurance: 0, healthInsurance: 0, totalDeductions: 0, net: 42000, netPlusExpenses: 42000 })
    const res = await run()
    const diff = { employeeId: A, approvedNet: 42000, currentNet: 40299 }
    expect(res.body.approvedDiffs).toEqual([expect.objectContaining(diff)])
    expect(res.body.warnings).toContainEqual(expect.objectContaining({ employeeId: A, code: "approved_amount_changed", message: expect.stringContaining("核准時 42,000、現在 40,299") }))
    const blocked = await finalize()
    expect(blocked.status).toBe(409)
    expect(blocked.body).toMatchObject({ error: "approved_amount_changed", differences: [diff] })
    expect(row().status).toBe("draft")
    expect((await finalize({ confirmApprovedDiff: "yes" })).status).toBe(400)
    const ok = await finalize({ confirmApprovedDiff: true })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(JSON.stringify(fake.db.audit_logs)).toContain("confirmed_approved_diff")
    expect(fake.db.attendance_sheets![0]!.status).toBe("locked")
  })

  it("金額相同 → 直接定案", async () => {
    approve({ gross: 42000, laborInsurance: 1050, healthInsurance: 651, totalDeductions: 1701, net: 40299, netPlusExpenses: 40299 })
    expect((await run()).body.approvedDiffs).toEqual([])
    expect((await finalize()).status).toBe(200)
  })

  it("總額相同但勞保、健保不同也算差異；核准時沒有金額 → 不比", () => {
    const now = { gross: 100, laborInsurance: 10, healthInsurance: 5, totalDeductions: 15, net: 85 }
    expect(approvedAmountDiffOf(A, { ...now, laborInsurance: 5, healthInsurance: 10, netPlusExpenses: 85 }, now)?.items.map((i) => i.label)).toEqual(["勞保", "健保"])
    expect(approvedAmountDiffOf(A, null, now)).toBeNull()
  })

  it.each([
    ["法定勞健保之前算的（沒有 insuredSalary）", (b: Row) => { delete b.insuredSalary; delete b.ruleConfigVersion }],
    ["沒有計費日數", (b: Row) => { delete (b.insuredSalary as Row).laborDays; delete b.ruleConfigVersion }],
    ["規則版本不同", (b: Row) => { b.ruleConfigVersion = 99 }],
    ["之後才補離職日", () => { fake.db.employees![1]!.terminated_at = "2026-11-10" }],
  ])("舊草稿：%s → 409，帶確認旗標也不放行；重跑後可定案", async (_name, age) => {
    await run()
    age(row().breakdown as Row)
    const res = await finalize({ confirmApprovedDiff: true })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe("payslip_outdated")
    expect(res.body.message).toContain("重新執行 2026-11")
    expect(row().status).toBe("draft")
    await run()
    expect((await finalize()).status).toBe(200)
  })

  it("已定案的舊薪資單 → 照舊回 already_finalized；2025 年的草稿不受影響", async () => {
    fake.db.payslips = [{ id: "p1", tenant_id: TENANT_ID, employee_id: A, period: NOV, status: "finalized", breakdown: { net: 1 } }]
    expect((await finalize()).body.error).toBe("already_finalized")
    fake.db.payslips = [{ id: "p2", tenant_id: TENANT_ID, employee_id: A, period: "2025-11", status: "draft", breakdown: { net: 1 } }]
    expect((await finalize()).status).toBe(200)
  })
})

describe("PUT /rule-config：2025 年以前的月份保留既有費率", () => {
  const { insurance: _omit, ...noInsurance } = DEFAULT_RULE_CONFIG
  const put = (effectiveFrom: string, over: object = {}) => auth(request(server).put("/rule-config")).send({ ...noInsurance, ...over, effectiveFrom })
  const newest = () => fake.db.rule_configs!.at(-1)!.config as { insurance?: unknown }
  beforeEach(() => {
    fake.db.rule_configs = [{ id: "r1", ...ruleRow({ ...DEFAULT_RULE_CONFIG, insurance: oldInsurance }) }]
  })

  it("生效日早於 2026-01 且沒送 insurance → 沿用原本的，舊月份照樣扣", async () => {
    const res = await put("2025-06-01")
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300)
    expect(newest().insurance).toEqual(oldInsurance)
    expect((await loadRuleConfigFor(TENANT_ID, "2025-07")).rules.insurance).toEqual(oldInsurance)
  })

  it("有送公司自己的費率 → 用送來的；2026-01 起生效 → 不存費率", async () => {
    const mine = { labor: { rate: 0.12, employeeShare: 0.2 }, health: { rate: 0.05, employeeShare: 0.3 } }
    await put("2025-06-01", { insurance: mine })
    expect(newest().insurance).toEqual(mine)
    await put("2026-01-01")
    expect(newest().insurance).toBeUndefined()
  })
})
