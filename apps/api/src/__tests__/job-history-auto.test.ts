import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB；建帳號用記憶體假帳號。識別碼、名稱都是假值。
const adminAuth = vi.hoisted(() => ({
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  generateLink: vi.fn(),
  updateUserById: vi.fn(),
}))
vi.mock("../lib/supabase.js", async () => {
  const mod = (await import("./helpers/fake-supabase.js")).fakeSupabaseModule()
  return { ...mod, supabaseAdmin: { ...mod.supabaseAdmin, auth: { admin: adminAuth } } }
})

import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { employeesRouter } from "../routes/employees.js"
import { salaryRouter } from "../routes/salary.js"
import { bulkInviteFromCsv } from "../services/auth-invite.js"
import { recordDeptChange } from "../services/job-history-auto.js"
import { fake, OTHER_TENANT_ID, TENANT_ID } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(employeesRouter)
app.use(salaryRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const HR = "bbbbbbbb-0000-4000-8000-000000000001"
const EMP = "bbbbbbbb-0000-4000-8000-000000000002"
const DEPT_A = "dddddddd-0000-4000-8000-00000000000a"
const DEPT_B = "dddddddd-0000-4000-8000-00000000000b"

const emp = (id: string, userId: string | null, role: string, over: Record<string, unknown> = {}) => ({
  id, tenant_id: TENANT_ID, user_id: userId, name: `測試員工${id.slice(-1)}`, role, dept_id: null, emp_no: null,
  status: "active", employment_type: "regular", hire_date: "2026-01-05", must_change_password: false, features: {},
  default_shift_id: null, company_id: null, created_at: "2026-01-01T00:00:00.000Z", ...over,
})
const history = () => fake.db.employee_job_history ?? []
const patch = (body: Record<string, unknown>, token = "hr-user") =>
  request(app).patch(`/employees/${EMP}`).set("Authorization", `Bearer ${token}`).send(body)
const create = (body: Record<string, unknown>) =>
  request(app).post("/employees").set("Authorization", "Bearer hr-user").send(body)

let seq = 0
beforeEach(() => {
  seq = 0
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [emp(HR, "hr-user", "hr_admin"), emp(EMP, "emp-user", "employee", { dept_id: DEPT_A, emp_no: "A001" })]
  fake.db.departments = [
    { id: DEPT_A, tenant_id: TENANT_ID, name: "測試甲部" },
    { id: DEPT_B, tenant_id: TENANT_ID, name: "測試乙部" },
  ]
  fake.db.companies = []
  fake.db.shifts = []
  fake.db.employee_job_history = []
  fake.rpcHandlers.auth_user_by_email = async () => ({ data: null, error: null })
  adminAuth.createUser.mockReset().mockImplementation(async () => ({ data: { user: { id: `new-user-${++seq}` } }, error: null }))
  adminAuth.deleteUser.mockReset().mockResolvedValue({ data: null, error: null })
  adminAuth.generateLink.mockReset().mockImplementation(async (arg: { email: string }) => ({
    data: { user: { id: `new-user-${++seq}`, email: arg.email, app_metadata: {} }, properties: { hashed_token: "tok" } }, error: null,
  }))
  adminAuth.updateUserById.mockReset().mockImplementation(async (id: string) => ({ data: { user: { id, app_metadata: {} } }, error: null }))
})

describe("PATCH /employees/:id 改單位 → 自動記「調部門」", () => {
  it("單位有變 → 一筆調部門，帶指定生效日與單位名稱", async () => {
    const res = await patch({ deptId: DEPT_B, deptEffectiveDate: "2026-03-01" })
    expect(res.status).toBe(200)
    expect(res.body.jobHistory).toBe("recorded")
    expect(history()).toHaveLength(1)
    expect(history()[0]).toMatchObject({
      tenant_id: TENANT_ID, employee_id: EMP, action: "調部門", effective_date: "2026-03-01", dept_id: DEPT_B, dept_name: "測試乙部",
    })
    const update = fake.writes.find((w) => w.table === "employees" && w.action === "update")
    expect(update?.payload).toEqual({ dept_id: DEPT_B }) // 生效日不寫進員工列
  })

  it("沒帶生效日 → 公司時區的今天", async () => {
    vi.useFakeTimers({ now: new Date("2026-06-30T17:00:00Z"), toFake: ["Date"] })
    try {
      await patch({ deptId: DEPT_B })
    } finally {
      vi.useRealTimers()
    }
    expect(history()[0]?.effective_date).toBe("2026-07-01")
  })

  it("單位沒變、或只改其他欄位 → 不寫；同樣的存檔再送一次也不重複", async () => {
    expect((await patch({ deptId: DEPT_A })).body).toEqual({ id: EMP })
    expect((await patch({ name: "測試改名" })).body).toEqual({ id: EMP })
    expect(history()).toHaveLength(0)
    await patch({ deptId: DEPT_B })
    await patch({ deptId: DEPT_B })
    expect(history()).toHaveLength(1)
  })

  it("改成未指派單位 → 也記一筆（單位空白）", async () => {
    await patch({ deptId: null })
    expect(history()[0]).toMatchObject({ action: "調部門", dept_id: null, dept_name: null })
  })

  it("寫入失敗 → 員工資料照樣存好、回 200，標示 failed 讓畫面提示", async () => {
    fake.injectError({ table: "employee_job_history", action: "insert", error: { message: "boom" } })
    const res = await patch({ deptId: DEPT_B })
    expect(res.status).toBe(200)
    expect(res.body.jobHistory).toBe("failed")
    expect(fake.db.employees!.find((e) => e.id === EMP)?.dept_id).toBe(DEPT_B)
    expect(history()).toHaveLength(0)
  })

  it("先在經歷手動加了調部門、再改單位 → 生效日相近不多寫一筆；很久以前調過同一單位則照記", async () => {
    const manual = { id: "h1", tenant_id: TENANT_ID, employee_id: EMP, action: "調部門", dept_id: DEPT_B, dept_name: "測試乙部", effective_date: "2026-02-01" }
    fake.db.employee_job_history = [{ ...manual, created_at: new Date().toISOString() }]
    expect((await patch({ deptId: DEPT_B, deptEffectiveDate: "2026-03-04" })).body.jobHistory).toBe("exists") // 差 31 天
    expect(history()).toHaveLength(1)

    fake.db.employee_job_history = [{ ...manual, created_at: "2020-02-01T00:00:00Z", effective_date: "2020-02-01" }]
    expect(await recordDeptChange(TENANT_ID, EMP, { deptId: DEPT_B, effectiveDate: "2026-02-01" })).toBe("recorded")
  })

  it("剛手動補記舊的調部門（生效日差超過 31 天）→ 這次異動仍要記；同一天的一律不重複", async () => {
    const manual = { id: "h1", tenant_id: TENANT_ID, employee_id: EMP, action: "調部門", dept_id: DEPT_B, dept_name: "測試乙部", effective_date: "2026-02-01" }
    fake.db.employee_job_history = [{ ...manual, created_at: new Date().toISOString() }]
    expect((await patch({ deptId: DEPT_B, deptEffectiveDate: "2026-03-05" })).body.jobHistory).toBe("recorded")
    expect(history()).toHaveLength(2)

    fake.db.employee_job_history = [{ ...manual, created_at: "2020-02-01T00:00:00Z" }]
    expect(await recordDeptChange(TENANT_ID, EMP, { deptId: DEPT_B, effectiveDate: "2026-02-01" })).toBe("exists")
  })

  it("只送生效日 → 400；日期不存在 → 400；一般員工 → 403，都不寫", async () => {
    expect((await patch({ deptEffectiveDate: "2026-03-01" })).status).toBe(400)
    expect((await patch({ deptId: DEPT_B, deptEffectiveDate: "2026-02-30" })).status).toBe(400)
    expect((await patch({ deptId: DEPT_B }, "emp-user")).status).toBe(403)
    expect(history()).toHaveLength(0)
  })
})

describe("建立員工 → 自動一筆「新進」", () => {
  const body = { name: "測試新人", email: "new@example.test", password: "Test-only-9x7q", empNo: "A002", hireDate: "2026-04-01", deptId: DEPT_A }

  it("POST /employees → 一筆新進，生效日＝到職日", async () => {
    const res = await create(body)
    expect(res.status).toBe(201)
    expect(res.body.jobHistory).toBe("recorded")
    expect(history()).toHaveLength(1)
    expect(history()[0]).toMatchObject({ employee_id: res.body.employeeId, action: "新進", effective_date: "2026-04-01", dept_name: "測試甲部" })
  })

  it("沒填到職日 → 不寫（不猜日期）；寫入失敗 → 員工照樣建立", async () => {
    const { hireDate: _h, ...noDate } = body
    expect((await create(noDate)).body.jobHistory).toBe("skipped")
    fake.injectError({ table: "employee_job_history", action: "insert", error: { message: "boom" } })
    const res = await create({ ...body, email: "new2@example.test", empNo: "A003" })
    expect(res.status).toBe(201)
    expect(res.body.jobHistory).toBe("failed")
    expect(history()).toHaveLength(0)
  })

  it("工號已有人用 → 409 emp_no_taken，不建帳號；別家公司的同工號不影響", async () => {
    const dup = await create({ ...body, empNo: "A001" })
    expect(dup.status).toBe(409)
    expect(dup.body.error).toBe("emp_no_taken")
    expect(adminAuth.createUser).not.toHaveBeenCalled()
    fake.db.employees!.push({ ...emp("bbbbbbbb-0000-4000-8000-000000000009", null, "employee", { emp_no: "A002" }), tenant_id: OTHER_TENANT_ID })
    expect((await create(body)).status).toBe(201)
  })

  it("工號比對不分大小寫、去前後空白（含資料庫既有值帶空白）", async () => {
    expect((await create({ ...body, empNo: " a001 " })).body.error).toBe("emp_no_taken")
    fake.db.employees!.push(emp("bbbbbbbb-0000-4000-8000-000000000006", null, "employee", { emp_no: " B_07 " }))
    expect((await create({ ...body, empNo: "b_07" })).body.error).toBe("emp_no_taken")
    expect((await create({ ...body, empNo: "bx07" })).status).toBe(201)
  })

  it("PATCH 改工號：撞號 → 409 不存；沒真的改（含只改大小寫）或清空 → 既有重複資料照樣能存", async () => {
    const other = "bbbbbbbb-0000-4000-8000-000000000007"
    fake.db.employees!.push(emp(other, null, "employee", { emp_no: "B007" }))
    const dup = await patch({ empNo: "b007", name: "測試改名" })
    expect(dup.status).toBe(409)
    expect(dup.body.error).toBe("emp_no_taken")
    expect(fake.writes.filter((w) => w.table === "employees")).toHaveLength(0)

    const me = () => fake.db.employees!.find((e) => e.id === EMP)!
    me().emp_no = "B007" // 既有重複
    expect((await patch({ empNo: "B007", name: "測試改名" })).status).toBe(200)
    expect((await patch({ empNo: "b007" })).status).toBe(200)
    expect((await patch({ empNo: null })).status).toBe(200)
    expect((await patch({ empNo: "B008" })).status).toBe(200)
    expect(me().emp_no).toBe("B008")
  })

  it("批次邀請：新建的列記一筆新進；綁定既有列不補", async () => {
    fake.db.employees!.push(emp("bbbbbbbb-0000-4000-8000-000000000005", null, "employee", { name: "測試待綁", emp_no: "A005" }))
    const csv = ["name,email,empNo,hireDate", "測試批次,bulk@example.test,A010,2026-05-01", "測試待綁,bind@example.test,A005,2026-05-01"].join("\n")
    const summary = await bulkInviteFromCsv({ tenantId: TENANT_ID, csv, dryRun: true, actorEmpId: HR, context: "test" })
    expect(summary).toMatchObject({ created: 1, bound: 1 })
    expect(history()).toHaveLength(1)
    expect(history()[0]).toMatchObject({ action: "新進", effective_date: "2026-05-01" })
  })
})

describe("PUT /salary 不帶約定每週工天數（畫面已拿掉）", () => {
  it("資料庫既有的工天數保留不動", async () => {
    fake.db.salary_structures = [
      {
        id: "s1", tenant_id: TENANT_ID, employee_id: EMP, method: "hourly", base_salary: null, daily_wage: null, hourly_wage: "200",
        labor_insured_salary: null, health_insured_salary: null, pension_voluntary_rate: null, pension_wage: null,
        pension_new_system: true, agreed_hours_per_week: "20", agreed_days_per_week: "4",
      },
    ]
    const res = await request(app).put(`/salary/${EMP}`).set("Authorization", "Bearer hr-user").send({ agreedHoursPerWeek: 24, pensionVoluntaryRate: null })
    expect(res.status).toBe(200)
    expect(fake.db.salary_structures[0]).toMatchObject({ agreed_days_per_week: "4", agreed_hours_per_week: 24, hourly_wage: "200" })
  })
})
