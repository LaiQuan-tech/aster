import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { employeesRouter } from "../routes/employees.js"
import { fixedAllowancesRouter } from "../routes/fixed-allowances.js"
import { payrollRouter } from "../routes/payroll.js"
import { ruleConfigRouter } from "../routes/rule-config.js"
import { salaryRouter } from "../routes/salary.js"
import { buildPayrollInputs, computeFromInputs, forgetRuleConfigRows, loadRuleConfigFor } from "../services/payroll-inputs.js"
import { insuredSalariesOf } from "../services/insured-salary.js"
import { approvedAmountDiffOf, payslipInputsRef } from "../services/payslip-finalize-checks.js"
import { renderPayslipHtml } from "../services/payslip-html.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/** 勞健保法定數值依薪資月份自動套用（2026-12-24）。識別碼、名稱、金額都是假值。 */

const app = express()
app.use(express.json())
app.use(employeesRouter)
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
  id, tenant_id: TENANT_ID, user_id: userId, role, name: `測試${id.slice(-1)}`, emp_no: null, dept_id: null, status: "active", hire_date: "2020-01-01", terminated_at: null, features,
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
    // 只有「我確認」沒有金額 → 不收；要帶回看過的那一筆。
    expect((await finalize({ confirmApprovedDiff: true })).status).toBe(400)
    const seen = blocked.body.differences[0]
    const ok = await finalize({ confirmApprovedDiff: seen })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(fake.db.audit_logs!.find((x) => x.table_name === "payslips")!.new_row).toMatchObject({ confirmed_approved_diff: { seen, finalNet: 40299 } })
    expect(fake.db.attendance_sheets![0]!.status).toBe("locked")
  })

  it("確認後金額又變（改本薪重跑）→ 舊的確認無效，再回 409 附新差異", async () => {
    approve({ gross: 42000, laborInsurance: 0, healthInsurance: 0, totalDeductions: 0, net: 42000, netPlusExpenses: 42000 })
    await run()
    const seen = (await finalize()).body.differences[0]
    fake.db.salary_structures = [salary(A, { base_salary: "60000" })]
    await run()
    const again = await finalize({ confirmApprovedDiff: seen })
    expect(again.status).toBe(409)
    expect(again.body).toMatchObject({ error: "approved_amount_changed", message: expect.stringContaining("確認之後金額又有變動") })
    expect(again.body.differences[0].currentNet).not.toBe(seen.currentNet)
    expect(row().status).toBe("draft")
    expect((await finalize({ confirmApprovedDiff: again.body.differences[0] })).status).toBe(200)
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
    ["沒有輸入摘要", (b: Row) => { delete b.inputsRef }],
    ["規則改了", () => { fake.db.rule_configs = [ruleRow({ ...DEFAULT_RULE_CONFIG, night: { ...DEFAULT_RULE_CONFIG.night, multiplier: 9 } })]; forgetRuleConfigRows(TENANT_ID) }],
    ["之後才補離職日", () => { fake.db.employees![1]!.terminated_at = "2026-11-10" }],
    ["投保薪資", () => { fake.db.salary_structures![0]!.labor_insured_salary = "0" }],
    ["本薪", () => { fake.db.salary_structures![0]!.base_salary = "50000" }],
    ["定額補貼", () => { fake.db.expense_claims = [{ id: "c1", tenant_id: TENANT_ID, employee_id: A, period: NOV, status: "settled", nature: "allowance", amount: 500, advance_id: null }] }],
    ["公司負擔勞健保", () => { fake.db.employees![1]!.features = { employerPaysInsurance: true } }],
    ["代墊款", () => { fake.db.expense_claims = [{ id: "c2", tenant_id: TENANT_ID, employee_id: A, period: NOV, status: "settled", nature: "reimbursement", amount: 500, advance_id: null }] }],
    ["不適用就保", () => { fake.db.employees![1]!.features = { employmentInsuranceExempt: true } }],
  ])("舊草稿：%s → 409，帶確認旗標也不放行；重跑後可定案", async (_name, age) => {
    await run()
    age(row().breakdown as Row)
    const res = await finalize({ confirmApprovedDiff: { employeeId: A, approvedNet: 1, currentNet: 2, items: [] } })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe("payslip_outdated")
    expect(res.body.message).toContain("重新執行 2026-11")
    expect(row().status).toBe("draft")
    await run()
    expect((await finalize()).status).toBe(200)
  })

  it("已定案的舊薪資單 → 照舊回 already_finalized；補填早年的到職日（不影響日數）不算過期", async () => {
    fake.db.payslips = [{ id: "p1", tenant_id: TENANT_ID, employee_id: A, period: NOV, status: "finalized", breakdown: { net: 1 } }]
    expect((await finalize()).body.error).toBe("already_finalized")
    fake.db.payslips = []
    fake.db.employees![1]!.hire_date = null
    await run()
    fake.db.employees![1]!.hire_date = "2019-03-05"
    expect((await finalize()).status).toBe(200)
  })
})

describe("到離職日：停用、復職與薪資執行的提醒", () => {
  const emp = () => fake.db.employees![1]!
  const set = (over: Row) => Object.assign(emp(), over)
  // 月中到離職的「本薪照發整月」提醒另在 payroll-attendance-digest.test.ts 驗，這裡只看到離職日本身的提醒。
  const codes = async () => ((await run()).body.warnings as Row[]).map((w) => w.code).filter((c) => c !== "partial_month_full_base")
  const deactivate = (body: object = {}) => auth(request(server).post(`/employees/${A}/deactivate`)).send(body)
  const patch = (body: object) => auth(request(server).patch(`/employees/${A}`)).send(body)
  afterEach(() => void vi.useRealTimers())

  it("停用：已填離職日保留；沒有才帶台北的今天；可指定；早於到職日 → 400", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-23T17:00:00Z") }) // UTC 12/23、台北 12/24
    set({ terminated_at: "2026-11-10" })
    expect((await deactivate()).body).toMatchObject({ status: "inactive", terminatedAt: "2026-11-10" })
    expect(emp()).toMatchObject({ status: "inactive", terminated_at: "2026-11-10" })

    set({ status: "active", terminated_at: null })
    expect((await deactivate()).body.terminatedAt).toBe("2026-12-24")

    set({ status: "active", terminated_at: "2026-11-10" })
    expect((await deactivate({ terminatedAt: "2026-11-15" })).body.terminatedAt).toBe("2026-11-15")
    expect(fake.db.audit_logs!.at(-1)!.new_row).toEqual({ status: "inactive", terminated_at: "2026-11-15" })

    set({ status: "active", hire_date: "2026-12-01", terminated_at: "2026-11-10" }) // 上一段任職留下的
    expect((await deactivate()).body.terminatedAt).toBe("2026-12-24")

    set({ status: "active" })
    expect((await deactivate({ terminatedAt: "2026-11-01" })).body.error).toBe("terminated_before_hire")
    expect((await deactivate({ terminatedAt: "2026-02-31" })).status).toBe(400)
    expect(emp().status).toBe("active")
  })

  it("復職：清掉舊離職日並記稽核；同時給新離職日就用新的；沒改狀態不動", async () => {
    set({ status: "inactive", terminated_at: "2026-10-20" })
    expect((await patch({ status: "active" })).status).toBe(200)
    expect(emp()).toMatchObject({ status: "active", terminated_at: null })
    expect(fake.db.audit_logs!.find((x) => String(x.context).includes("改回在職"))).toMatchObject({ old_row: { status: "inactive", terminated_at: "2026-10-20" }, new_row: { terminated_at: null } })
    await run()
    expect(slip()).toMatchObject({ laborInsurance: 1050, healthInsurance: 651 })

    set({ status: "inactive", terminated_at: "2026-10-20" })
    await patch({ status: "active", terminatedAt: "2027-01-31" })
    expect(emp().terminated_at).toBe("2027-01-31")
    await patch({ status: "active", name: "改名" })
    expect(emp().terminated_at).toBe("2027-01-31")
  })

  it("在職但離職日早於或落在本月 → 警告；之後的月份、已停用 → 不警告", async () => {
    set({ terminated_at: "2026-11-10" })
    expect(await codes()).toEqual(["active_with_end_date"])
    set({ terminated_at: "2026-10-10" })
    const res = await run()
    expect(res.body.warnings).toEqual([expect.objectContaining({ code: "insurance_not_covered", message: expect.stringContaining("狀態是在職，但離職日 2026-10-10") })])
    // 不在本公司投保的人不會有上一則，仍要提醒
    fake.db.salary_structures = [salary(A, { labor_insured_salary: "0", health_insured_salary: "0" })]
    expect(await codes()).toEqual(["active_with_end_date"])
    fake.db.salary_structures = [salary(A)]
    set({ terminated_at: "2026-12-05" })
    expect(await codes()).toEqual([])
    set({ terminated_at: "2026-11-10", status: "inactive" })
    expect(await codes()).toEqual([])
  })

  it("同月離職又再任 → 警告，復職清掉離職日後仍看得出來；不同月、到職日已改成再任日 → 不警告", async () => {
    set({ hire_date: "2026-11-20", terminated_at: "2026-11-05" })
    expect(await codes()).toContain("rehired_in_period")

    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-20T02:00:00Z") })
    set({ status: "inactive", hire_date: "2020-01-01", terminated_at: "2026-11-05" })
    await patch({ status: "active", hireDate: "2026-11-20" })
    expect(emp().terminated_at).toBeNull()
    expect(await codes()).toEqual(["rehired_in_period"])

    fake.db.audit_logs = []
    set({ status: "inactive", hire_date: "2020-01-01", terminated_at: "2026-08-31" })
    await patch({ status: "active", hireDate: "2026-11-20" })
    expect(await codes()).toEqual([])
  })

  it("沒有到職日 → 警告並先以整月計；2025 年的月份不提醒", async () => {
    set({ hire_date: null })
    expect(await codes()).toEqual(["hire_date_missing"])
    expect(slip()).toMatchObject({ laborInsurance: 1050 })
    expect(((await run("2025-11")).body.warnings as Row[])).toEqual([])
  })

  it("勞退按在職日數：月中離職的雇主提繳與自提都是 10/30；薪資單列印標出日數", async () => {
    fake.db.salary_structures = [salary(A, { pension_voluntary_rate: "0.06" })]
    set({ status: "inactive", terminated_at: "2026-11-10" })
    await run()
    expect(slip()).toMatchObject({ pensionWage: 42000, pensionDays: 10, employerPension: 840, pensionVoluntary: 840 })
    expect(renderPayslipHtml({ payslip: { period: NOV }, employeeName: "測試員工", breakdown: slip() as never })).toContain("× 10/30 日")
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

describe("PUT /rule-config：底稿版號 baseVersion", () => {
  const { insurance: _omit, ...config } = DEFAULT_RULE_CONFIG
  const put = (over: object) => auth(request(server).put("/rule-config")).send({ ...config, effectiveFrom: "2027-01-01", ...over })
  const rows = () => fake.db.rule_configs!
  beforeEach(() => {
    fake.db.rule_configs = [{ id: "r1", ...ruleRow(config) }]
  })

  it("兩人從同一版開始改：先存的成功，後存的 409、不寫入，也不停用別人的版本", async () => {
    const first = await put({ baseVersion: 1 })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(first.body.version).toBe(2)
    expect(rows().at(-1)!.config).not.toHaveProperty("baseVersion")
    const second = await put({ baseVersion: 1 })
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ error: "rule_config_changed", currentVersion: 2 })
    expect(rows()).toHaveLength(2)
    expect(rows().find((r) => r.version === 2)!.active).toBe(true)
  })

  it("沒帶、或帶 null → 照舊接著存；還沒存過規則 → 底稿版號 0", async () => {
    expect((await put({})).body.version).toBe(2)
    expect((await put({ baseVersion: null })).body.version).toBe(3)
    fake.db.rule_configs = []
    expect((await put({ baseVersion: 0 })).body.version).toBe(1)
  })

  it.each([["1"], [-1], [1.5]])("格式不對（%s）→ 400，不寫入", async (baseVersion) => {
    const res = await put({ baseVersion })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("invalid_base_version")
    expect(rows()).toHaveLength(1)
  })

  it("權限不變：一般員工帶了也是 403", async () => {
    fake.db.employees!.find((e) => e.id === HR)!.role = "employee"
    expect((await put({ baseVersion: 1 })).status).toBe(403)
    expect(rows()).toHaveLength(1)
  })
})

describe("草稿輸入摘要", () => {
  it("小數加總的浮點尾數不同 → 摘要相同；差一分錢 → 不同", () => {
    const ref = (expenses: number, advance: number) =>
      payslipInputsRef({ period: "2026-11", days: [], rules: DEFAULT_RULE_CONFIG, salary: { baseSalary: 42000, advance }, fixedAllowances: [], allowances: 0, expenses })
    const a = ref(0.1 + 0.2 + 0.3, 0.3 + 0.2 + 0.1)
    expect(0.1 + 0.2 + 0.3).not.toBe(0.3 + 0.2 + 0.1)
    expect(ref(0.3 + 0.2 + 0.1, 0.1 + 0.2 + 0.3)).toEqual(a)
    expect(ref(0.61, 0.6).allowances).not.toBe(a.allowances)
    expect(ref(0.6, 0.61).salary).not.toBe(a.salary)
  })
})
