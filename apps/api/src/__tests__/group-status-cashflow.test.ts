import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
const punch = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock("../services/punch-overview.js", async (original) => ({ ...(await original<object>()), buildPunchOverview: punch.run }))

import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { projectsAnnualRouter } from "../routes/projects-annual.js"
import { dashboardRouter } from "../routes/dashboard.js"
import { disbursementsRouter } from "../routes/disbursements.js"
import { exportsRouter } from "../routes/exports.js"
import { punchRouter } from "../routes/punch.js"
import { punchOverviewRouter } from "../routes/punch-overview.js"
import { reportsRouter } from "../routes/reports.js"
import { groupOverviewRouter } from "../routes/group-overview.js"
import { cashflowRows, cashflowTotals, type CashflowRow } from "../services/cashflow.js"
import { attendanceStatus, payrollPeriodOf, pickAttention } from "../services/group-status.js"
import { buildPayables } from "../services/disbursements.js"
import { batch } from "../services/project-application-store.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/** 首頁集團狀況與款項往來（services/group-status.ts、cashflow.ts）。全部是假資料，金額皆未稅。 */

const app = express()
app.use(groupOverviewRouter)
app.use(dashboardRouter)
app.use(projectsAnnualRouter)
app.use(disbursementsRouter)
app.use(exportsRouter)
app.use(punchRouter)
app.use(punchOverviewRouter)
app.use(reportsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
const get = (path: string, token = "platform-user") => request(app).get(path).set("Authorization", `Bearer ${token}`)

const CO_A = "cccccccc-0000-4000-8000-00000000000a"
const CO_B = "cccccccc-0000-4000-8000-00000000000b"
const PJ1 = "ffffffff-0000-4000-8000-000000000001"
const PJ2 = "ffffffff-0000-4000-8000-000000000002"
const PJ3 = "ffffffff-0000-4000-8000-000000000003"

const bill = (id: string, over: Row): Row => ({
  id, tenant_id: TENANT_ID, project_id: PJ1, deleted_at: null, installment_no: 1, kind: "installment", milestone: null, percentage: null,
  billed_on: null, billed_amount: null, override_amount: null, calculated_amount: null, invoice_no: null, invoiced_on: null, received_on: null, received_amount: null, ...over,
})
const disb = (id: string, over: Row): Row => ({
  id, tenant_id: TENANT_ID, disbursement_no: `P-${id}`, purpose: null, status: "paid", paid_on: "2026-03-15", paying_company_id: CO_A,
  vendor_id: "v1", payee_kind: "vendor", payee_name: "測試廠商", amount: 100000, withheld_amount: 0, ...over,
})
const project = (id: string, over: Row): Row => ({
  id, tenant_id: TENANT_ID, code: id.slice(-1), name: `測試專案${id.slice(-1)}`, company_id: null, client_id: "c1", status: "active", kind: "main",
  archived_at: null, reserved_at: null, deleted_at: null, replaced_by_project_id: null, created_at: "2026-01-01T00:00:00Z", opened_on: "2026-01-01", ...over,
})
const slip = (id: string, period: string, over: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, employee_id: `emp-${id}`, period, gross: "50000", status: "finalized", breakdown: { net: 45000 }, ...over,
})

function seed() {
  const emp = (id: string, user: string, role: string, status = "active"): Row => ({ id, tenant_id: TENANT_ID, user_id: user, role, status, dept_id: null, features: {} })
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: "e7" } } }]
  fake.db.employees = [
    emp("e1", "platform-user", "platform_admin"),
    emp("e2", "inactive-platform-user", "platform_admin", "inactive"),
    { ...emp("e3", "hr-user", "hr_admin"), features: { seeGroupFinancials: true } },
    emp("e4", "accountant-user", "accountant"),
    emp("e5", "staff-user", "employee"),
    emp("e6", "manager-user", "manager"),
    emp("e7", "boss-user", "hr_admin"),
    ...["terminated", "suspended", "on_leave", "Active", ""].map((status, i) => emp(`x${i}`, `status-${i}`, "platform_admin", status)),
  ]
  fake.db.departments = [{ id: "dep", tenant_id: TENANT_ID, name: "測試部", manager_emp_id: "e6" }]
  fake.db.companies = [
    { id: CO_A, tenant_id: TENANT_ID, name: "測試公司A", is_default: true, is_active: true },
    { id: CO_B, tenant_id: TENANT_ID, name: "測試公司B", is_default: false, is_active: true },
  ]
  fake.db.clients = [
    { id: "c1", tenant_id: TENANT_ID, name: "測試客戶", short_name: null, is_affiliate: false },
    { id: "c2", tenant_id: TENANT_ID, name: "測試姊妹客戶", short_name: null, is_affiliate: true },
  ]
  fake.db.vendors = [
    { id: "v1", tenant_id: TENANT_ID, name: "測試廠商", short_name: null, is_affiliate: false },
    { id: "v2", tenant_id: TENANT_ID, name: "測試姊妹廠商", short_name: null, is_affiliate: true },
  ]
  fake.db.projects = [
    project(PJ1, {}),
    project(PJ2, { company_id: CO_B }),
    project(PJ3, { client_id: "c2" }),
    project("closed", { status: "closed" }),
    project("archived", { archived_at: "2026-02-01T00:00:00Z" }),
    project("other", { tenant_id: OTHER_TENANT_ID }),
  ]
  fake.db.contracts = [
    { id: "k1", tenant_id: TENANT_ID, project_id: PJ1, doc_type: "contract", our_role: "contractor", amount: "1000000", is_primary: true, signed_on: "2026-01-01", created_at: "2026-01-01T00:00:00Z", deleted_at: null },
  ]
  fake.db.project_billings = [
    bill("B1", { milestone: "簽約", billed_on: "2026-03-01", billed_amount: "400000", received_on: "2026-03-31", received_amount: "400000.55" }),
    // 部分入帳：收 10 萬、還有 20 萬（請款 5/1 → 逾期）
    bill("B2", { installment_no: 2, billed_on: "2026-05-01", billed_amount: "300000", received_on: "2026-06-10", received_amount: "100000" }),
    // 還沒請款：沒有日期
    bill("B3", { installment_no: 3, override_amount: "300000" }),
    // 有入帳金額、沒填入帳日
    bill("B4", { project_id: PJ2, override_amount: "50000", received_amount: "50000" }),
    // 關係企業客戶
    bill("B5", { project_id: PJ3, billed_on: "2026-04-01", billed_amount: "70000", received_on: "2026-04-20", received_amount: "70000" }),
    // 去年請款還沒收
    bill("B6", { project_id: PJ2, installment_no: 2, billed_on: "2025-11-01", billed_amount: "80000" }),
    bill("B7", { tenant_id: OTHER_TENANT_ID, project_id: "other", received_on: "2026-03-10", received_amount: "5555555" }),
    bill("B8", { deleted_at: "2026-03-20T00:00:00Z", received_on: "2026-03-10", received_amount: "888888" }),
  ]
  fake.db.disbursements = [
    disb("D1", { purpose: "結構簽證", amount: 90000, withheld_amount: 10000 }),
    disb("D2", { vendor_id: "v2", amount: 20000, paid_on: "2026-06-20" }),
    disb("D3", { status: "approved", paid_on: null, amount: 60000 }),
    disb("D4", { status: "pending_approval", paid_on: null, amount: 30000 }),
    disb("D5", { status: "draft", paid_on: null, amount: 5000 }),
    disb("D6", { status: "void", amount: 77777 }),
    disb("D7", { paid_on: null, amount: 1234 }),
    disb("D8", { tenant_id: OTHER_TENANT_ID, amount: 9999999 }),
    disb("D9", { paid_on: "2025-12-31", amount: 4321 }),
  ]
  fake.db.disbursement_allocations = [
    { id: "a1", tenant_id: TENANT_ID, disbursement_id: "D1", project_id: PJ1 },
    { id: "a2", tenant_id: TENANT_ID, disbursement_id: "D1", project_id: PJ2 },
  ]
  fake.db.project_subcontracts = [{ id: "s1", tenant_id: TENANT_ID, project_id: PJ2, vendor_id: "v1", vendor_name: null, kind: "subcontract", amount: "0", deleted_at: null }]
  fake.db.project_subcontract_payments = [
    { id: "L1", tenant_id: TENANT_ID, subcontract_id: "s1", disbursement_id: null, paid_on: "2026-06-05", paid_amount: "18000", withheld_amount: "2000", paying_company_id: null },
  ]
  fake.db.payslips = [
    slip("1", "2026-05"), slip("2", "2026-05"), slip("3", "2026-05"),
    slip("4", "2026-06", { status: "draft" }), slip("5", "2026-06", { breakdown: {} }),
    slip("6", "2026-07", { tenant_id: OTHER_TENANT_ID }),
  ]
}

const day = (dayType: string) => ({ days: [{ date: "2026-06-22", dayType }] })
const stats = (over: object = {}) => ({ "2026-06-22": { expected: 5, arrived: 3, holidayWork: 0, late: 1, absent: 1, onLeave: 1, working: 3, missingOut: 0, notYet: 1, ...over } })

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-22T04:00:00Z") })
  seed()
  punch.run.mockReset().mockResolvedValue({ employees: [day("workday")], stats: stats() })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("權限與 /group-overview 相同", () => {
  it.each(["/dashboard/group-status", "/dashboard/group-money", "/dashboard/cashflow", "/group-overview"])("%s 只給在職平台管理員（主管、不是平台管理員的老闆、任何非在職狀態都擋）", async (path) => {
    expect((await get(path)).status).toBe(200)
    for (const token of ["inactive-platform-user", "status-0", "status-1", "status-2", "status-3", "status-4", "hr-user", "accountant-user", "staff-user", "manager-user", "boss-user", "nobody"]) {
      const res = await get(path, token)
      expect([token, res.status, res.body.error]).toEqual([token, 403, "group_overview_forbidden"])
    }
    expect((await request(app).get(path)).status).toBe(401)
  })
  it("年度月份格式不對 → 400", async () => {
    expect((await get("/dashboard/cashflow?year=26")).status).toBe(400)
    expect((await get("/dashboard/group-money?month=13")).status).toBe(400)
  })
})

describe("GET /dashboard/cashflow", () => {
  it.each(["year=2026", "year=2026&month=3", "year=2026&month=4", "year=2026&month=6", "year=2025"])("合計與 /group-overview 的集團合計完全相等（%s）", async (q) => {
    const [flow, overview, status] = await Promise.all([get(`/dashboard/cashflow?${q}`), get(`/group-overview?${q}`), get(`/dashboard/group-money?${q}`)])
    const { revenue, expense } = overview.body.group
    expect([flow.body.totals.income, flow.body.totals.expense]).toEqual([revenue, expense])
    expect([status.body.money.received, status.body.money.paidOut]).toEqual([revenue, expense])
    const counted = (dir: string) => flow.body.rows.filter((r: CashflowRow) => r.counted && r.direction === dir).reduce((s: number, r: CashflowRow) => s + Math.round((r.amount ?? 0) * 100), 0) / 100
    expect([counted("in"), counted("out")]).toEqual([revenue, expense])
  })

  it("各種狀態都在，沒有日期的排最後、不漏也不計入合計；作廢、軟刪、別租戶不列", async () => {
    const { body } = await get("/dashboard/cashflow?year=2026")
    const rows = body.rows as CashflowRow[]
    const by = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(Object.keys(by).sort()).toEqual(["due:B2", "due:B3", "in:B1", "in:B2", "in:B4", "in:B5", "legacy:L1", "out:D1", "out:D2", "out:D3", "out:D4", "out:D5", "out:D7"])
    expect(by["in:B1"]).toMatchObject({ date: "2026-03-31", status: "received", item: "第 1 期 簽約", party: "測試客戶", companyName: "測試公司A", amount: 400000.55, counted: true })
    expect(by["due:B2"]).toMatchObject({ date: "2026-05-01", status: "overdue", amount: 200000, overdueDays: 52, counted: false })
    expect(by["due:B3"]).toMatchObject({ date: null, status: "unbilled", amount: 300000 })
    expect(by["in:B4"]).toMatchObject({ date: null, status: "received", amount: 50000, companyName: "測試公司B", counted: false })
    expect(by["in:B5"]).toMatchObject({ affiliate: true, counted: false })
    expect(by["out:D1"]).toMatchObject({ item: "結構簽證", amount: 100000, withheld: 10000, status: "paid", ref: { type: "disbursement", id: "D1" } })
    expect(by["out:D1"].projects.map((p) => p.id)).toEqual([PJ1, PJ2])
    expect(by["out:D7"]).toMatchObject({ date: null, status: "paid", counted: false })
    expect(by["legacy:L1"]).toMatchObject({ amount: 20000, withheld: 2000, companyName: "測試公司B", counted: true })
    expect(["out:D3", "out:D4", "out:D5"].map((id) => [by[id].status, by[id].date])).toEqual([["approved", null], ["pending_approval", null], ["draft", null]])
    const firstNull = rows.findIndex((r) => r.date === null)
    expect(rows.slice(firstNull).every((r) => r.date === null)).toBe(true)
    expect(body.totals).toMatchObject({ affiliateIncome: 70000, affiliateExpense: 20000 })
    // 去年請款還沒收的 B6 不在今年清單裡，但要告訴前端有這一筆。
    expect(body.outsideOpen).toEqual({ count: 1, amount: 80000 })
  })

  it("超過 1000 列照樣讀完", async () => {
    fake.db.disbursements = Array.from({ length: 1_205 }, (_, i) => disb(`P${String(i).padStart(4, "0")}`, { amount: 10 }))
    const { body } = await get("/dashboard/cashflow?year=2026")
    expect(body.rows.filter((r: CashflowRow) => r.id.startsWith("out:"))).toHaveLength(1_205)
    expect(body.totals.expense).toBe(1_205 * 10 + 20000)
  })
})

describe("GET /dashboard/group-status", () => {
  it("一次給齊各塊", async () => {
    const { body } = await get("/dashboard/group-status?year=2026")
    expect(body).toMatchObject({ today: "2026-06-22", multiCompany: true })
    expect(body).not.toHaveProperty("money")
    const money = (await get("/dashboard/group-money?year=2026&pending=1")).body
    expect(money.period).toEqual({ year: 2026, month: null })
    expect(money.pendingOut).toEqual({ approved: { count: 1, amount: 60000 }, pendingApproval: { count: 1, amount: 30000 } })
    // 進行中只算未封存、未結案、本租戶；逾期最久的在前，其餘依未收比例。
    expect(body.projects.active).toBe(3)
    expect(body.projects.attention.map((p: { id: string; overdueDays: number | null }) => [p.id, p.overdueDays])).toEqual([[PJ2, 233], [PJ1, 52]])
    expect(body.projects.attention[1]).toMatchObject({ contractAmount: 1000000, receivedPct: 50, companyName: "測試公司A" })
    expect(body.attendance).toMatchObject({ dayOff: null, arrived: 3, absent: 1, late: 1, onLeave: 1, notYet: 1 })
    expect(body.payroll).toEqual({
      latest: { period: "2026-06", people: 2, drafts: 1, gross: 100000, net: 95000 },
      previous: { period: "2026-05", people: 3, drafts: 0, gross: 150000, net: 135000 },
    })
    expect(body.recent.map((r: CashflowRow) => r.id)).toEqual(["out:D2", "in:B2", "legacy:L1", "in:B5", "in:B1", "out:D1", "out:D9"])
    expect(JSON.stringify(body)).not.toContain("emp-")
  })

  it("最近款項最多 10 筆、不含未來日期，與年度篩選無關", async () => {
    fake.db.disbursements = Array.from({ length: 15 }, (_, i) => disb(`R${i}`, { paid_on: `2026-06-${String(i + 1).padStart(2, "0")}` }))
    fake.db.disbursements.push(disb("future", { paid_on: "2026-07-01" }))
    const { body } = await get("/dashboard/group-status?year=2024")
    expect(body.recent).toHaveLength(10)
    expect(body.recent[0].id).toBe("out:R14")
    // 舊路徑的複委託款（6/5）比第 10 筆舊 → 擠不進來也不會漏算；6/10 的收款在內。
    expect(body.recent.map((r: CashflowRow) => r.id)).toContain("in:B2")
  })

  it("某一塊失敗只有那塊是 null，不是 0", async () => {
    punch.run.mockRejectedValue(new Error("boom"))
    const { status, body } = await get("/dashboard/group-status")
    expect(status).toBe(200)
    expect(body.attendance).toBeNull()
    expect(body.projects.active).toBe(3)
    expect(body.payroll.latest.people).toBe(2)
  })

  it("沒有薪資單、沒有專案、沒有款項", async () => {
    for (const t of ["payslips", "projects", "project_billings", "disbursements", "project_subcontract_payments"]) fake.db[t] = []
    const { body } = await get("/dashboard/group-status")
    expect(body.payroll).toEqual({ latest: null, previous: null })
    expect(body.projects).toEqual({ active: 0, attention: [] })
    expect(body.recent).toEqual([])
    expect((await get("/dashboard/group-money")).body.money).toEqual({ received: 0, paidOut: 0, affiliatePaidOut: 0, qualityIssues: 0 })
  })
})

describe("GET /dashboard/group-money", () => {
  it("待匯出要帶 pending=1 才查；讀不到是 null，不影響已收、已匯出", async () => {
    expect((await get("/dashboard/group-money?year=2026")).body).not.toHaveProperty("pendingOut")
    fake.injectError({ table: "disbursements", action: "select", error: { message: "boom" }, skip: 1 })
    const { status, body } = await get("/dashboard/group-money?year=2026&pending=1")
    expect(status).toBe(200)
    expect(body.pendingOut).toBeNull()
    expect(body.money.received).toBeGreaterThan(0)
  })
  it("只付過關係企業：已匯出是 0，但另外告訴前端付了多少", async () => {
    fake.db.disbursements = [disb("D2", { vendor_id: "v2", amount: 20000 })]
    fake.db.project_subcontract_payments = []
    expect((await get("/dashboard/group-money?year=2026")).body.money).toMatchObject({ paidOut: 0, affiliatePaidOut: 20000 })
  })
  it("同一次請求不重複讀公司名冊與專案的合約、期款", async () => {
    const count = async (path: string) => {
      const from = vi.spyOn(fake, "from")
      await get(path)
      const n = (t: string) => from.mock.calls.filter(([x]) => x === t).length
      const out = { companies: n("companies"), contracts: n("contracts"), total: from.mock.calls.length }
      from.mockRestore()
      return out
    }
    expect(await count("/dashboard/group-status")).toMatchObject({ companies: 1, contracts: 1 })
    // 換年月只重打這支：不碰合約、出缺勤、薪資
    const money = await count("/dashboard/group-money?year=2026&month=3")
    expect(money).toMatchObject({ companies: 1, contracts: 0 })
    expect(money.total).toBeLessThan(20)
  })
})

describe("超過 PostgREST 1000 列上限也要完整", () => {
  const pid = (i: number) => `big-${String(i).padStart(4, "0")}`
  const big = (projects: number, per: number) => {
    fake.limits.maxRows = 1000
    fake.db.projects = Array.from({ length: projects }, (_, i) => project(pid(i), { code: pid(i), name: pid(i) }))
    fake.db.contracts = fake.db.projects.map((p) => ({ id: `k-${p.id}`, tenant_id: TENANT_ID, project_id: p.id, doc_type: "contract", our_role: "contractor", amount: "1000", is_primary: true, signed_on: "2026-01-01", created_at: "2026-01-01T00:00:00Z", deleted_at: null }))
    fake.db.project_billings = fake.db.projects.flatMap((p, i) =>
      Array.from({ length: per }, (_, n) =>
        // 最後一案請款最早：逾期最久，且它的期別在 1000 列之後
        bill(`${String(p.id)}-${n}`, { project_id: p.id, installment_no: n + 1, billed_on: i === projects - 1 ? "2026-01-02" : "2026-05-01", billed_amount: "100" }),
      ),
    )
    fake.db.disbursements = []
    fake.db.project_subcontract_payments = []
  }

  it("150 案 × 8 期未收：款項往來、應收頁、首頁未收款、專案卡一致", async () => {
    big(150, 8)
    const [flow, recv, boss, status] = await Promise.all([
      get("/dashboard/cashflow?year=2026"), get("/projects/receivables?status=open"), get("/dashboard/boss-summary"), get("/dashboard/group-status"),
    ])
    expect(flow.body.rows).toHaveLength(1200)
    expect(recv.body.items ?? recv.body.receivables ?? recv.body.rows).toHaveLength(1200)
    expect(boss.body.receivables).toEqual({ unreceivedTotal: 120_000, overdueCount: 1200 })
    expect(status.body.projects.active).toBe(150)
    expect(status.body.projects.attention[0]).toMatchObject({ id: pid(149), overdueDays: 171, contractAmount: 1000 })
  })

  it("1100 案各 1 期：專案本身超過 1000 筆也不漏", async () => {
    big(1100, 1)
    const [recv, boss] = await Promise.all([get("/projects/receivables?status=open"), get("/dashboard/boss-summary")])
    expect(recv.body.items ?? recv.body.receivables ?? recv.body.rows).toHaveLength(1100)
    expect(boss.body.receivables.unreceivedTotal).toBe(110_000)
  })

  it("batch()：同一批 id 底下 2500 列也讀完，依 id 排序、不重複；應付清單跟著完整", async () => {
    fake.limits.maxRows = 1000
    fake.db.project_subcontracts = Array.from({ length: 125 }, (_, i) => ({ id: `s-${i}`, tenant_id: TENANT_ID, project_id: PJ1, vendor_id: "v1", vendor_name: null, kind: "subcontract", amount: "2000", deleted_at: null }))
    const ids = Array.from({ length: 2500 }, (_, n) => `pay-${String(n).padStart(5, "0")}`)
    // 存放順序打亂（倒序），確認分頁靠 id 排序而不是存放順序
    fake.db.project_subcontract_payments = ids
      .map((id, n): Row => ({ id, tenant_id: TENANT_ID, subcontract_id: `s-${n % 125}`, installment_no: Math.floor(n / 125) + 1, percentage: null, amount: "100", override_amount: "100", paid_on: null, billed_on: null }))
      .reverse()
    const rows = await batch<{ id: string }>("project_subcontract_payments", "id, subcontract_id", TENANT_ID, fake.db.project_subcontracts.map((x) => String(x.id)), "subcontract_id", false)
    expect(rows.map((x) => x.id)).toEqual(ids)
    const payables = await buildPayables(TENANT_ID, {})
    expect(payables.summary).toMatchObject({ count: 2500, grossTotal: 250_000 })
  })

  it("1000 列以內照原本的順序讀：簽訂日與建立時間都相同的兩張報價單，仍取先讀到的那張", async () => {
    const quote = (id: string, amount: string): Row => ({ id, tenant_id: TENANT_ID, project_id: PJ1, doc_type: "quotation", our_role: "contractor", amount, is_primary: false, signed_on: null, created_at: "2026-01-01T00:00:00Z", deleted_at: null })
    fake.db.contracts = [quote("z", "500000"), quote("a", "900000")]
    const { body } = await get("/dashboard/group-status")
    expect(body.projects.attention.find((p: { id: string }) => p.id === PJ1).contractAmount).toBe(500000)
  })
})

describe("後台公司切換 ?companyId=", () => {
  /** 停用但仍有資料的公司；未指派公司的員工（emp-3）只在全集團看得到。 */
  const CO_X = "cccccccc-0000-4000-8000-00000000000c"
  const CO_OTHER = "cccccccc-0000-4000-8000-0000000000ff"
  const COMPANIES = [CO_A, CO_B, CO_X]
  beforeEach(() => {
    fake.db.companies.push(
      { id: CO_X, tenant_id: TENANT_ID, name: "測試停用公司", is_default: false, is_active: false },
      { id: CO_OTHER, tenant_id: OTHER_TENANT_ID, name: "別租戶公司", is_default: true, is_active: true },
    )
    fake.db.projects.push(project("ffffffff-0000-4000-8000-000000000004", { company_id: CO_X }))
    fake.db.project_billings.push(bill("B9", { project_id: "ffffffff-0000-4000-8000-000000000004", billed_on: "2026-02-01", billed_amount: "9000", received_on: "2026-02-10", received_amount: "4000" }))
    fake.db.disbursements.push(disb("D10", { paying_company_id: CO_B, status: "approved", paid_on: null, amount: 700 }), disb("D11", { paying_company_id: CO_X, amount: 600 }))
    fake.db.project_subcontract_payments.push(
      // 沒填付款公司 → 看專案（PJ2＝B）；填了 A 就算 A
      { id: "U1", tenant_id: TENANT_ID, subcontract_id: "s1", installment_no: 2, disbursement_id: null, paid_on: null, override_amount: "300", amount: "300", paying_company_id: null },
      { id: "U2", tenant_id: TENANT_ID, subcontract_id: "s1", installment_no: 3, disbursement_id: null, paid_on: null, override_amount: "500", amount: "500", paying_company_id: CO_A },
    )
    for (const a of fake.db.disbursement_allocations) Object.assign(a, { amount: 100, withheld_amount: 0, created_at: "2026-03-01T00:00:00Z" })
    const staff: Array<[string, string | null]> = [["1", CO_A], ["2", CO_B], ["3", null], ["4", CO_B], ["5", CO_X]]
    fake.db.employees.push(...staff.map(([n, company_id]): Row => ({ id: `emp-${n}`, tenant_id: TENANT_ID, user_id: null, name: `假員工${n}`, role: "employee", status: "active", dept_id: null, features: {}, company_id })))
  })

  const each = async (path: string) => {
    const sep = path.includes("?") ? "&" : "?"
    const all = await get(path)
    const parts = await Promise.all(COMPANIES.map((c) => get(`${path}${sep}companyId=${c}`)))
    expect([all, ...parts].map((r) => r.status === 200 || r.body.error)).toEqual([true, true, true, true])
    return { all: all.body, parts: parts.map((r) => r.body) }
  }
  const total = (nums: number[]) => Math.round(nums.reduce((s, n) => s + Math.round(n * 100), 0)) / 100

  it.each(["year=2026", "year=2026&month=6", "year=2025"])("首頁金額：各公司相加＝全集團（%s）", async (q) => {
    const { all, parts } = await each(`/dashboard/group-money?${q}&pending=1`)
    for (const key of ["received", "paidOut", "affiliatePaidOut"]) expect([key, total(parts.map((p) => p.money[key]))]).toEqual([key, all.money[key]])
    for (const key of ["approved", "pendingApproval"]) {
      expect(total(parts.map((p) => p.pendingOut[key].amount))).toBe(all.pendingOut[key].amount)
      expect(total(parts.map((p) => p.pendingOut[key].count))).toBe(all.pendingOut[key].count)
    }
  })

  it("首頁其他塊：專案相加＝全集團、沒填公司算預設公司；薪資期別同全集團，未指派的人不算進任何公司", async () => {
    const { all, parts } = await each("/dashboard/group-status")
    expect(parts.map((p) => p.projects.active)).toEqual([2, 1, 1])
    expect(all.projects.active).toBe(4)
    expect(parts.map((p) => p.payroll.latest?.period ?? null).filter(Boolean).every((p) => p === "2026-06")).toBe(true)
    expect(parts.map((p) => p.payroll.latest?.people ?? 0)).toEqual([0, 1, 1])
    expect([all.payroll.previous.people, ...parts.map((p) => p.payroll.previous?.people ?? 0)]).toEqual([3, 1, 1, 0])
    for (const r of parts[1].recent as CashflowRow[]) expect(r.companyId).toBe(CO_B)
    expect(new Set(parts.flatMap((p) => p.recent.map((r: CashflowRow) => r.id)))).toEqual(new Set(all.recent.map((r: CashflowRow) => r.id)))
    expect(punch.run.mock.calls.map((c) => c[0].companyId ?? null)).toEqual(expect.arrayContaining([null, ...COMPANIES]))
  })

  it("首頁待辦與未收款：各公司相加＝全集團", async () => {
    const { all, parts } = await each("/dashboard/boss-summary")
    expect(total(parts.map((p) => p.receivables.unreceivedTotal))).toBe(all.receivables.unreceivedTotal)
    expect(total(parts.map((p) => p.receivables.overdueCount))).toBe(all.receivables.overdueCount)
  })

  it("款項往來：每一列恰好屬於一家公司", async () => {
    const { all, parts } = await each("/dashboard/cashflow?year=2026")
    const ids = (b: { rows: CashflowRow[] }) => b.rows.map((r) => r.id)
    expect(parts.flatMap(ids).sort()).toEqual(ids(all).sort())
    expect(total(parts.map((p) => p.totals.income))).toBe(all.totals.income)
    expect(total(parts.map((p) => p.totals.expense))).toBe(all.totals.expense)
    expect(total(parts.map((p) => p.outsideOpen.amount))).toBe(all.outsideOpen.amount)
  })

  it("應收、年度總表、放款統計與只登記在專案頁的付款：各公司相加＝全集團", async () => {
    const recv = await each("/projects/receivables?status=open")
    expect(recv.parts.flatMap((p) => p.receivables.map((r: { billingId: string }) => r.billingId)).sort()).toEqual(recv.all.receivables.map((r: { billingId: string }) => r.billingId).sort())
    expect(total(recv.parts.map((p) => p.summary.unreceivedTotal))).toBe(recv.all.summary.unreceivedTotal)
    const annual = await each("/projects/annual?year=2026&view=totals")
    for (const key of Object.keys(annual.all.totals)) {
      if (typeof annual.all.totals[key] === "number") expect([key, total(annual.parts.map((p) => p.totals[key]))]).toEqual([key, annual.all.totals[key]])
    }
    const summary = await each("/disbursements/summary")
    expect(summary.all.unpaidPayableTotal).toBe(800)
    expect(summary.parts.map((p) => p.unpaidPayableTotal)).toEqual([500, 300, 0])
    for (const key of ["monthTotal", "yearTotal", "yearWithheldTotal"]) expect([key, total(summary.parts.map((p) => p[key]))]).toEqual([key, summary.all[key]])
    const manual = await each("/disbursements?manualPaid=1")
    expect(manual.all.items).toHaveLength(1)
    expect(manual.parts.map((p) => p.items.length)).toEqual([0, 1, 0])
  })

  it("工資清冊與打卡紀錄只列該公司的人；未指派的只在全集團", async () => {
    const payroll = await each("/reports/payroll?period=2026-05")
    expect(payroll.parts.map((p) => p.rows.map((r: { employeeId: string }) => r.employeeId))).toEqual([["emp-1"], ["emp-2"], []])
    expect(payroll.all.rows).toHaveLength(3)
    fake.db.punch_records = ["1", "2", "3"].map((n) => ({ id: `p${n}`, tenant_id: TENANT_ID, employee_id: `emp-${n}`, punch_at: "2026-06-22T01:00:00Z", type: "in", source: "web" }))
    const punches = await each("/punch")
    expect(punches.parts.map((p) => p.records.map((r: { id: string }) => r.id))).toEqual([["p1"], ["p2"], []])
    expect(punches.all.records).toHaveLength(3)
    // 一般員工帶了參數也只看得到自己。
    expect((await get(`/punch?companyId=${CO_A}`, "staff-user")).body.records).toEqual([])
  })

  const PATHS = [
    "/dashboard/group-status", "/dashboard/group-money", "/dashboard/cashflow", "/dashboard/boss-summary", "/projects/receivables", "/projects/annual",
    "/disbursements/summary", "/reports/payroll?period=2026-05", "/punch", "/attendance/punch-overview", "/attendance-sheets/export.xlsx?period=2026-05",
  ]
  it.each(PATHS)("%s：別租戶的公司、不存在或格式不對 → 400；空字串＝沒帶", async (path) => {
    const sep = path.includes("?") ? "&" : "?"
    for (const id of [CO_OTHER, "cccccccc-0000-4000-8000-0000000000ee", "not-an-id"]) {
      const res = await get(`${path}${sep}companyId=${id}`)
      // 放款頁原本就先驗 id 格式（invalid_query），其餘都是 invalid_company。
      expect([id, res.status, res.body.error]).toEqual([id, 400, id === "not-an-id" && path.startsWith("/disbursements") ? "invalid_query" : "invalid_company"])
    }
    if (!path.includes("xlsx")) expect((await get(`${path}${sep}companyId=`)).body).toEqual((await get(path)).body)
  })
  it.each(PATHS)("%s：帶了公司也不會放寬權限", async (path) => {
    const sep = path.includes("?") ? "&" : "?"
    for (const token of ["staff-user", "manager-user", "nobody"]) {
      const [plain, scoped] = await Promise.all([get(path, token), get(`${path}${sep}companyId=${CO_A}`, token)])
      expect([token, scoped.status]).toEqual([token, plain.status])
    }
  })
})

describe("純函式", () => {
  it("已收比例無條件捨去：99.6% 是 99，收足才是 100", () => {
    const row = (id: string, receivedTotal: number, amountUntaxed: number | null) => ({ projectId: id, code: id, name: id, amountUntaxed, receivedTotal, unreceivedPct: 1 })
    const pct = (received: number, amount: number | null) => pickAttention([row("p", received, amount)], new Map(), () => "A")[0].receivedPct
    expect([pct(996, 1000), pct(999_999, 1_000_000), pct(1000, 1000), pct(29, 100), pct(0, 100), pct(0, null)]).toEqual([99, 99, 100, 29, 0, null])
  })
  it("休假日：全員都不是工作日才算，且不會把人算成未打卡", () => {
    const off = { expected: 0, arrived: 0, late: 0, absent: 0, onLeave: 0, notYet: 0, holidayWork: 2 }
    const run = (types: string[], s = off) => attendanceStatus({ employees: types.map(day), stats: stats(s) } as never, "2026-06-22")
    expect(run(["rest_day", "rest_day"])).toMatchObject({ dayOff: "休息日", absent: 0, holidayWork: 2 })
    expect(run(["fixed_holiday"]).dayOff).toBe("國定假日")
    expect(run(["rest_day", "workday"]).dayOff).toBeNull()
    expect(run([]).dayOff).toBeNull()
  })
  it("需要注意的專案：最多 5 案，已收足的不列", () => {
    const row = (i: number, pct: number | null) => ({ projectId: `p${i}`, code: `${i}`, name: `專案${i}`, amountUntaxed: 100, receivedTotal: pct === null ? 0 : 100 - pct, unreceivedPct: pct })
    const picked = pickAttention([row(1, 0), row(2, 40), row(3, 90), row(4, 10), row(5, null), row(6, 60), row(7, 20), row(8, 30)], new Map([["p4", 9]]), () => "A")
    expect(picked.map((p) => p.id)).toEqual(["p4", "p3", "p6", "p2", "p8"])
  })
  it("薪資合計：舊薪資單沒有實發欄位時等於應發", () => {
    expect(payrollPeriodOf("2026-01", [{ id: "1", period: "2026-01", gross: "100.1", status: null, breakdown: null }])).toEqual({ period: "2026-01", people: 1, drafts: 1, gross: 100.1, net: 100.1 })
  })
  it("金額還沒定的期別是 null，不是 0", () => {
    const rows = cashflowRows({
      companies: [], received: [], disbursements: [], legacy: [], allocations: [], projects: [], clients: [], vendors: [], today: "2026-06-22",
      receivables: [{ projectId: "p", billingId: "b", installmentNo: 1, milestone: null, billedOn: null, invoicedOn: null, receivedOn: null, unreceived: null } as never],
    })
    expect(rows[0]).toMatchObject({ amount: null, date: null, status: "unbilled" })
    expect(cashflowTotals(rows)).toMatchObject({ income: 0, expense: 0 })
  })
})
