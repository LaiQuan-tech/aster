import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。⚠️ 識別碼都是假值。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { setPageSizeForTests } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { attendanceRouter } from "../routes/attendance.js"
import { payrollRouter } from "../routes/payroll.js"
import { punchRouter } from "../routes/punch.js"
import { loadPayrollInputs } from "../services/payroll-inputs.js"
import { writeDraftPayslips } from "../services/payslip-draft-write.js"
import { settleAttendance } from "../services/settlement.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(payrollRouter)
app.use(punchRouter)
app.use(attendanceRouter)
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
const id = (n: number) => `c0000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const HR = id(1)
const [A, B, C] = [id(11), id(12), id(13)]
const PERIOD = "2026-12"
const api = (method: "get" | "post", path: string, user = "u-hr") => request(server)[method](path).set("Authorization", `Bearer ${user}`)
const emp = (empId: string, userId: string, role = "employee"): Row => ({ id: empId, tenant_id: TENANT_ID, user_id: userId, role, name: `測試${userId}`, emp_no: userId, dept_id: null, status: "active", hire_date: "2021-01-01", terminated_at: null, features: {} })
const savedCooldown = process.env.PUNCH_COOLDOWN_SECONDS

beforeEach(() => {
  fake.reset()
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-15T04:00:00.000Z") })
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [emp(HR, "u-hr", "hr_admin"), emp(A, "u-a"), emp(B, "u-b"), emp(C, "u-c")]
  fake.db.salary_structures = [A, B, C].map((e, i) => ({ id: id(20 + i), tenant_id: TENANT_ID, employee_id: e, method: "monthly", base_salary: "40000", labor_insured_salary: "0", health_insured_salary: "0" }))
  fake.uniques.payslips = [["tenant_id", "employee_id", "period"]]
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  setPageSizeForTests()
  process.env.PUNCH_COOLDOWN_SECONDS = savedCooldown
})

describe("薪資執行不蓋掉剛定案的薪資單", () => {
  const slip = (e: string) => fake.db.payslips!.find((s) => s.employee_id === e)!
  it("算到一半有人被定案 → 那張原樣保留、列在回應；其他人照常更新", async () => {
    expect((await api("post", "/payroll/run").send({ period: PERIOD })).body.generated).toBe(3)
    for (const s of fake.db.salary_structures!) s.base_salary = "50000"
    // 模擬：run 讀完「哪些已定案」之後、寫入之前，另一位人資把 B 定案。
    const original = fake.from.bind(fake)
    let finalized = false
    vi.spyOn(supabaseAdmin, "from").mockImplementation(((t: string) => {
      const builder = original(t)
      if (t !== "payslips") return builder
      const upsert = builder.upsert
      builder.upsert = (...args: Parameters<typeof upsert>) => {
        if (!finalized) {
          finalized = true
          slip(B).status = "finalized"
        }
        return upsert(...args)
      }
      return builder
    }) as never)
    const res = await api("post", "/payroll/run").send({ period: PERIOD })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(finalized).toBe(true)
    expect(res.body).toMatchObject({ generated: 2, finalizedDuringRun: [B], skipped: [B] })
    expect(res.body.skippedDetails).toContainEqual({ employeeId: B, reason: "finalized" })
    expect(slip(B)).toMatchObject({ status: "finalized", gross: 40000 })
    for (const e of [A, C]) expect(slip(e)).toMatchObject({ status: "draft", gross: 50000 })
  })
  it("寫入步驟本身：沒單的新增、草稿更新、已定案擋下（含同時被別人新增並定案）", async () => {
    fake.db.payslips = [
      { id: id(31), tenant_id: TENANT_ID, employee_id: A, period: PERIOD, gross: 1, status: "draft" },
      { id: id(32), tenant_id: TENANT_ID, employee_id: B, period: PERIOD, gross: 1, status: "finalized" },
      { id: id(33), tenant_id: TENANT_ID, employee_id: A, period: "2026-11", gross: 1, status: "draft" },
    ]
    const rows = [A, B, C].map((e) => ({ tenant_id: TENANT_ID, employee_id: e, period: PERIOD, gross: 9, status: "draft" }))
    expect(await writeDraftPayslips(TENANT_ID, PERIOD, rows)).toEqual({ blockedEmployeeIds: [B] })
    expect(fake.db.payslips.map((s) => [s.employee_id, s.period, s.gross, s.status])).toEqual([[A, PERIOD, 9, "draft"], [B, PERIOD, 1, "finalized"], [A, "2026-11", 1, "draft"], [C, PERIOD, 9, "draft"]])
  })
})

describe("打卡連點", () => {
  const punch = (type?: string) => api("post", "/punch", "u-a").send({ ...(type ? { type } : {}), lateReason: "測試" })
  beforeEach(() => {
    process.env.PUNCH_COOLDOWN_SECONDS = "1"
    fake.db.punch_records = []
  })
  it("1 秒內同方向 → 200 回同一筆、不寫第二筆；方向不同、超過 1 秒照常寫", async () => {
    const first = await punch("in")
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    vi.setSystemTime(new Date("2026-12-15T04:00:00.400Z"))
    for (const again of [await punch("in"), await punch()]) {
      expect(again.status).toBe(200)
      expect(again.body).toMatchObject({ id: first.body.id, type: "in", punchAt: first.body.punchAt, deduplicated: true })
    }
    expect(fake.db.punch_records).toHaveLength(1)
    expect((await punch("out")).status).toBe(201)
    vi.setSystemTime(new Date("2026-12-15T04:00:02.000Z"))
    expect((await punch("out")).status).toBe(201)
    expect(fake.db.punch_records).toHaveLength(3)
  })
  it("兩個請求真的同時到（資料庫 0232 擋下第二筆）→ 回第一筆的成功結果，不是錯誤", async () => {
    process.env.PUNCH_COOLDOWN_SECONDS = "0" // 讓先讀的檢查讀不到，只剩資料庫那道
    const first = await punch("in")
    vi.setSystemTime(new Date("2026-12-15T04:00:00.300Z"))
    fake.injectError({ table: "punch_records", action: "insert", error: { message: "punch_double_tap", code: "23505" } })
    const second = await punch("in")
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    expect(second.body).toMatchObject({ id: first.body.id, deduplicated: true })
    expect(fake.db.punch_records).toHaveLength(1)
  })
})

describe("超過 1000 筆不截斷", () => {
  beforeEach(() => {
    fake.limits.maxRows = 3
    setPageSizeForTests(3)
  })
  it("GET /punch 與 GET /attendance-days 回全部、順序穩定", async () => {
    fake.db.punch_records = Array.from({ length: 8 }, (_, i) => ({ id: id(100 + i), tenant_id: TENANT_ID, employee_id: A, type: "in", punch_at: `2026-12-0${1 + Math.floor(i / 4)}T01:00:00.000Z`, source: "web" }))
    fake.db.attendance_days = Array.from({ length: 8 }, (_, i) => ({ id: id(200 + i), tenant_id: TENANT_ID, employee_id: i % 2 ? A : B, work_date: `2026-12-0${1 + Math.floor(i / 2)}`, worked_minutes: 480 }))
    const punches = await api("get", "/punch?from=2026-12-01&to=2026-12-31")
    expect(punches.status, JSON.stringify(punches.body)).toBe(200)
    const rows = (punches.body.punches ?? punches.body.records ?? punches.body) as Row[]
    expect(rows.map((r) => r.id)).toEqual(fake.db.punch_records.map((r) => r.id))
    const days = await api("get", "/attendance-days?from=2026-12-01&to=2026-12-31")
    expect(days.body.attendanceDays.map((r: Row) => r.id)).toEqual(fake.db.attendance_days.map((r) => r.id))
  })
  it("薪資輸入：薪資列、報銷、預支、扶養親屬都讀完整", async () => {
    fake.db.salary_structures!.push(...Array.from({ length: 5 }, (_, i) => ({ id: id(40 + i), tenant_id: TENANT_ID, employee_id: id(60 + i), method: "monthly", base_salary: "40000" })))
    fake.db.expense_claims = Array.from({ length: 8 }, (_, i) => ({ id: id(300 + i), tenant_id: TENANT_ID, employee_id: A, period: PERIOD, status: "settled", nature: "expense", amount: "100", advance_id: null }))
    fake.db.advances = Array.from({ length: 8 }, (_, i) => ({ id: id(320 + i), tenant_id: TENANT_ID, employee_id: A, status: "settled", balance_handling: "payroll", recovery_period: PERIOD, balance: "50" }))
    fake.db.income_tax_dependents = Array.from({ length: 5 }, (_, i) => ({ id: id(340 + i), tenant_id: TENANT_ID, employee_id: A }))
    const inputs = await loadPayrollInputs(TENANT_ID, PERIOD)
    expect(inputs.salaryByEmployee.size).toBe(8)
    // 報銷 8 × 100 ＋ 預支結清要補給員工的 8 × 50
    expect(inputs.expensesByEmployee.get(A)).toBe(1200)
    expect(inputs.incomeTaxByEmployee?.get(A)?.dependents).toBe(5)
  })
})

describe("扶養人數查詢失敗", () => {
  it("連線類錯誤 → 丟出；表或欄位不存在 → 當 0 人", async () => {
    fake.injectError({ table: "income_tax_dependents", action: "select", error: { message: "timeout", code: "57014" } })
    await expect(loadPayrollInputs(TENANT_ID, PERIOD)).rejects.toThrow("income_tax_dependents")
    for (const code of ["PGRST205", "42P01", "42703"]) {
      fake.injectError({ table: "income_tax_dependents", action: "select", error: { message: "column income_tax_dependents.x does not exist", code } })
      expect((await loadPayrollInputs(TENANT_ID, PERIOD)).incomeTaxByEmployee?.get(A)?.dependents ?? 0).toBe(0)
    }
  })
})

describe("沒有逐日時段的跨日假單：每日結算與整段結算一致", () => {
  it("中間有國定假日：逐日結算合計仍等於假單時數", async () => {
    fake.db.leave_types = [{ id: "lt", tenant_id: TENANT_ID, code: "personal", name: "事假", paid: false, deduct_rate: "1" }]
    fake.db.tenant_calendar_days = [{ id: id(80), tenant_id: TENANT_ID, date: "2026-12-09", day_type: "fixed_holiday", name: "測試假日" }]
    fake.db.leave_requests = [{ id: id(81), tenant_id: TENANT_ID, employee_id: A, kind: "leave", status: "approved", leave_type_id: "lt", start_at: "2026-12-08T06:00:00.000Z", end_at: "2026-12-11T04:00:00.000Z", hours: "15", segments: null, deleted_at: null }]
    const minutes = () => Object.fromEntries((fake.db.attendance_days ?? []).filter((d) => d.employee_id === A && d.leave_minutes > 0).map((d) => [d.work_date, d.leave_minutes]))
    await settleAttendance({ tenantId: TENANT_ID, from: "2026-12-07", to: "2026-12-14" })
    const whole = minutes()
    expect(whole["2026-12-09"]).toBeUndefined()
    expect(Object.values(whole).reduce((a: number, b) => a + (b as number), 0)).toBe(900)
    fake.db.attendance_days = []
    for (const d of ["08", "09", "10", "11"]) await settleAttendance({ tenantId: TENANT_ID, from: `2026-12-${d}`, to: `2026-12-${d}` })
    expect(minutes()).toEqual(whole)
  })
})
