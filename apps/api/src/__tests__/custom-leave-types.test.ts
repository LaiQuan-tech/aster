import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。識別碼、名稱都是假值。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { leaveTypesRouter } from "../routes/leave-types.js"
import { requestsRouter } from "../routes/requests.js"
import { forgetStatutorySync } from "../services/statutory-leave-sync.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 公司自訂假別（2026-12-27，sql/0204）：管理員新增（額度／適用對象／顏色／說明／
 * 給薪比例／必附憑證）、ESS 只看自己適用的、送單擋適用對象與額度、
 * 已用過不可硬刪改停用、0204 未套不崩且寫入回 409 migration_required。
 */

const app = express()
app.use(express.json())
app.use(leaveTypesRouter)
app.use(requestsRouter)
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

const HR = "bbbbbbbb-0000-4000-8000-000000000001"
const MGR = "bbbbbbbb-0000-4000-8000-000000000002"
const STAFF = "bbbbbbbb-0000-4000-8000-000000000004"
const STAFF2 = "bbbbbbbb-0000-4000-8000-000000000005"
const DEPT1 = "dddddddd-0000-4000-8000-000000000001"
const DEPT2 = "dddddddd-0000-4000-8000-000000000002"
const SICK = "cccccccc-0000-4000-8000-000000000001"
const BIRTHDAY = "cccccccc-0000-4000-8000-000000000002"

const employee = (id: string, userId: string, role: string, deptId: string | null = null): Row => ({
  id, tenant_id: TENANT_ID, user_id: userId, role, name: `測試員工 ${userId}`, emp_no: null, dept_id: deptId, status: "active", hire_date: "2020-01-01",
})
const type = (id: string, code: string, name: string, rate: string, extra: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, code, name, paid: rate !== "1.00", deduct_rate: rate, special: false,
  requires_attachment: false, statutory_kind: null, disabled_at: null, created_at: "2026-01-01T00:00:00Z",
  quota_period: null, quota_days: null, applies_to: "all", department_ids: [], employee_ids: [], color: null, note: null,
  ...extra,
})

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  forgetStatutorySync(TENANT_ID)
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    employee(HR, "u-hr", "hr_admin"),
    employee(MGR, "u-mgr", "manager"),
    employee(STAFF, "u-staff", "employee", DEPT1),
    employee(STAFF2, "u-staff2", "employee", DEPT2),
  ]
  fake.db.departments = [
    { id: DEPT1, tenant_id: TENANT_ID, name: "部門一", manager_emp_id: MGR, manager_emp_ids: [MGR], parent_id: null, created_at: "2026-01-01T00:00:00Z" },
    { id: DEPT2, tenant_id: TENANT_ID, name: "部門二", manager_emp_id: MGR, manager_emp_ids: [MGR], parent_id: null, created_at: "2026-01-01T00:00:00Z" },
  ]
  fake.db.approval_flows = [{ tenant_id: TENANT_ID, applies_to: "leave", mode: "list", approver_emp_ids: [MGR] }]
  fake.db.leave_types = [
    type(SICK, "sick", "病假", "0.50", { statutory_kind: "sick", requires_attachment: true }),
    type(BIRTHDAY, "birthday", "生日假", "0.00", {
      quota_period: "year", quota_days: "1", applies_to: "departments", department_ids: [DEPT1],
      color: "#ef7d22", note: "生日當月可請",
    }),
  ]
  fake.db.leave_balances = []
  fake.db.leave_requests = []
})

const auth = (t: string) => ({ Authorization: `Bearer ${t}` })
const as = (token: string) => ({
  get: (path: string) => request(server).get(path).set(auth(token)),
  post: (path: string, b: Row = {}) => request(server).post(path).set(auth(token)).send(b),
  patch: (path: string, b: Row) => request(server).patch(path).set(auth(token)).send(b),
  del: (path: string) => request(server).delete(path).set(auth(token)),
})
const leaveBody = (leaveTypeId: string, date: string): Row => ({
  kind: "leave",
  leaveTypeId,
  startAt: `${date}T01:00:00.000Z`,
  endAt: `${date}T09:00:00.000Z`,
  hours: 8,
  segments: [{ date, startTime: "09:00", endTime: "17:00", hours: 8 }],
})

describe("公司自訂假別：建立與清單", () => {
  it("HR 新增自訂假別（半薪、每月額度、指定員工、顏色、說明、必附憑證）→ 清單帶回且標 isCustom", async () => {
    const created = await as("u-hr").post("/leave-types", {
      name: "志工假", paid: true, deductRate: 0.5, requiresAttachment: true,
      quotaPeriod: "month", quotaDays: 1, appliesTo: "employees", employeeIds: [STAFF],
      color: "#1668c2", note: "需附志工證明",
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const list = await as("u-hr").get("/leave-types?includeDisabled=true")
    expect(list.status).toBe(200)
    expect(list.body.customLeaveAvailable).toBe(true)
    const volunteer = list.body.leaveTypes.find((t: Row) => t.name === "志工假")
    expect(volunteer).toMatchObject({
      isCustom: true, quotaPeriod: "month", quotaDays: 1, appliesTo: "employees",
      employeeIds: [STAFF], color: "#1668c2", note: "需附志工證明", requiresAttachment: true,
    })
    const sick = list.body.leaveTypes.find((t: Row) => t.code === "sick")
    expect(sick.isCustom).toBe(false)
    const birthday = list.body.leaveTypes.find((t: Row) => t.code === "birthday")
    expect(birthday).toMatchObject({ isCustom: true, quotaPeriod: "year", quotaDays: 1, appliesTo: "departments", departmentIds: [DEPT1] })
  })

  it("額度只填一半、適用名單空、法定假別設額度 → 400", async () => {
    const half = await as("u-hr").post("/leave-types", { name: "寵物假", quotaPeriod: "year" })
    expect(half.status).toBe(400)
    expect(half.body.error).toBe("custom_leave_quota_incomplete")
    const empty = await as("u-hr").post("/leave-types", { name: "寵物假", appliesTo: "departments", departmentIds: [] })
    expect(empty.status).toBe(400)
    expect(empty.body.error).toBe("custom_leave_applies_empty")
    const statutory = await as("u-hr").patch(`/leave-types/${SICK}`, { quotaPeriod: "year", quotaDays: 5 })
    expect(statutory.status).toBe(400)
    expect(statutory.body.error).toBe("custom_leave_statutory_locked")
    // 法定假別改顏色／說明可以
    const colored = await as("u-hr").patch(`/leave-types/${SICK}`, { color: "#dc2626", note: "附診斷證明" })
    expect(colored.status, JSON.stringify(colored.body)).toBe(200)
  })

  it("編輯自訂假別額度與適用對象", async () => {
    const res = await as("u-hr").patch(`/leave-types/${BIRTHDAY}`, { quotaDays: 2, appliesTo: "all", departmentIds: [] })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const row = fake.db.leave_types!.find((t) => t.id === BIRTHDAY)!
    expect(row.quota_days).toBe(2)
    expect(row.applies_to).toBe("all")
  })
})

describe("ESS 適用過濾與送單檢查", () => {
  it("applicable=true：部門對的人看得到生日假，別部門看不到；法定假別都看得到", async () => {
    const mine = await as("u-staff").get("/leave-types?applicable=true")
    expect(mine.body.leaveTypes.map((t: Row) => t.code)).toContain("birthday")
    expect(mine.body.leaveTypes.map((t: Row) => t.code)).toContain("sick")
    const other = await as("u-staff2").get("/leave-types?applicable=true")
    expect(other.body.leaveTypes.map((t: Row) => t.code)).not.toContain("birthday")
    expect(other.body.leaveTypes.map((t: Row) => t.code)).toContain("sick")
  })

  it("不適用的人送單 → 400 leave_type_not_applicable；適用的人可送，超過年額度（含簽核中）→ 400", async () => {
    const notApplicable = await as("u-staff2").post("/requests", leaveBody(BIRTHDAY, "2027-05-03"))
    expect(notApplicable.status, JSON.stringify(notApplicable.body)).toBe(400)
    expect(notApplicable.body.error).toBe("leave_type_not_applicable")

    const first = await as("u-staff").post("/requests", leaveBody(BIRTHDAY, "2027-05-03"))
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    const over = await as("u-staff").post("/requests", leaveBody(BIRTHDAY, "2027-06-01"))
    expect(over.status, JSON.stringify(over.body)).toBe(400)
    expect(over.body.error).toBe("custom_leave_quota_exceeded")
    expect(over.body.message).toContain("生日假")
    // 下一年額度重新算
    const nextYear = await as("u-staff").post("/requests", leaveBody(BIRTHDAY, "2028-05-02"))
    expect(nextYear.status, JSON.stringify(nextYear.body)).toBe(201)
  })
})

describe("刪除保護", () => {
  it("已用過的自訂假別刪除 → 改停用（歷史保留）；恢復後又能選", async () => {
    const filed = await as("u-staff").post("/requests", leaveBody(BIRTHDAY, "2027-05-03"))
    expect(filed.status).toBe(201)
    const del = await as("u-hr").del(`/leave-types/${BIRTHDAY}`)
    expect(del.status, JSON.stringify(del.body)).toBe(200)
    expect(del.body).toMatchObject({ disabled: true, inUse: true })
    expect(fake.db.leave_types!.some((t) => t.id === BIRTHDAY)).toBe(true)
    const list = await as("u-staff").get("/leave-types?applicable=true")
    expect(list.body.leaveTypes.map((t: Row) => t.code)).not.toContain("birthday")
    const restore = await as("u-hr").patch(`/leave-types/${BIRTHDAY}`, { disabled: false })
    expect(restore.status).toBe(200)
  })

  it("沒被用過的自訂假別可直接刪除", async () => {
    const created = await as("u-hr").post("/leave-types", { name: "寵物假", deductRate: 1, paid: false })
    expect(created.status).toBe(201)
    const del = await as("u-hr").del(`/leave-types/${created.body.id}`)
    expect(del.status, JSON.stringify(del.body)).toBe(200)
    expect(del.body.disabled).toBeUndefined()
    expect(fake.db.leave_types!.some((t) => t.id === created.body.id)).toBe(false)
  })
})

describe("sql/0204 未套用", () => {
  it("帶額度建立 → 409 migration_required 整筆不寫；不帶新欄位照常建立", async () => {
    fake.injectError({ table: "leave_types", action: "select", error: { code: "42703", message: "column quota_period does not exist" } })
    const blocked = await as("u-hr").post("/leave-types", { name: "志工假", quotaPeriod: "year", quotaDays: 3 })
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(409)
    expect(blocked.body).toMatchObject({ error: "migration_required", migration: "0204" })
    expect(fake.db.leave_types!.some((t) => t.name === "志工假")).toBe(false)

    resetColumnProbeCache()
    fake.injectError({ table: "leave_types", action: "select", error: { code: "42703", message: "column quota_period does not exist" } })
    const plain = await as("u-hr").post("/leave-types", { name: "志工假", deductRate: 0 })
    expect(plain.status, JSON.stringify(plain.body)).toBe(201)
  })

  it("清單照常回（customLeaveAvailable=false、新欄位預設值），不崩", async () => {
    const warm = await as("u-hr").get("/leave-types")
    expect(warm.status).toBe(200)
    resetColumnProbeCache()
    // GET 的三個欄位探測依序是 statutory_kind、disabled_at、0204 欄位；讓第三個撞缺欄位。
    fake.injectError({
      table: "leave_types", action: "select", skip: 2,
      error: { code: "42703", message: "column quota_period does not exist" },
    })
    const list = await as("u-hr").get("/leave-types")
    expect(list.status, JSON.stringify(list.body)).toBe(200)
    expect(list.body.customLeaveAvailable).toBe(false)
    const birthday = list.body.leaveTypes.find((t: Row) => t.code === "birthday")
    expect(birthday).toMatchObject({ isCustom: true, quotaPeriod: null, quotaDays: null, appliesTo: "all", color: null })
  })
})
