import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { payrollRouter } from "../routes/payroll.js"
import { payrollPeriodsRouter } from "../routes/payroll-periods.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 執行薪資（整批）不再因一個人的問題整批 409：
 *   • 有未說明的異常、或超額另計衝突的人 → 略過並回報，其他人照算；略過的人不產生、不覆寫薪資單
 *   • 只指定那一個人 → 仍回原本的 409
 *   • 沒被略過的人，薪資單與改版前逐欄相同（快照在改版前的程式上產生）
 * ⚠️ 識別碼、姓名都是假值。
 */
const app = express()
app.use(express.json())
app.use(payrollRouter)
app.use(payrollPeriodsRouter)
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

const PERIOD = "2026-10"
const id = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const HR = id(1)
const [MONTHLY, HOURLY, ANOMALY, BEYOND] = [id(11), id(12), id(13), id(14)] as [string, string, string, string]
const FOREIGN = id(90)

const run = (body: Row = {}, token = "u-hr") =>
  request(server).post("/payroll/run").set("Authorization", `Bearer ${token}`).send({ period: PERIOD, ...body })

const emp = (empId: string, token: string, role: string, tenant = TENANT_ID): Row => ({
  id: empId, tenant_id: tenant, user_id: token, role, name: `測試${token}`, emp_no: token, dept_id: null, status: "active", hire_date: "2021-01-01", terminated_at: null, features: {},
})
const salary = (employeeId: string, over: Row = {}, tenant = TENANT_ID): Row => ({
  id: `s-${employeeId.slice(-3)}`, tenant_id: tenant, employee_id: employeeId, method: "monthly", base_salary: "40000", daily_wage: null, hourly_wage: null,
  labor_insured_salary: null, health_insured_salary: null, pension_voluntary_rate: null, ...over,
})
const day = (employeeId: string, d: string, over: Row = {}): Row => ({
  id: `d-${employeeId.slice(-3)}-${d}`, tenant_id: TENANT_ID, employee_id: employeeId, work_date: `${PERIOD}-${d}`,
  worked_minutes: 480, late_minutes: 0, early_leave_minutes: 0, overtime_minutes: 0, night_minutes: 0, day_type: "workday", ...over,
})

function seedClean(): void {
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }, { id: OTHER_TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [emp(HR, "u-hr", "hr_admin"), emp(MONTHLY, "u-m", "employee"), emp(HOURLY, "u-h", "employee")]
  fake.db.salary_structures = [
    salary(MONTHLY),
    salary(HOURLY, { method: "hourly", base_salary: null, hourly_wage: "210", agreed_hours_per_week: "24" }),
  ]
  fake.db.attendance_days = [
    day(MONTHLY, "01", { worked_minutes: 600, overtime_minutes: 120, late_minutes: 12 }),
    day(MONTHLY, "02", { night_minutes: 60 }),
    day(HOURLY, "01"),
    day(HOURLY, "05", { worked_minutes: 300 }),
  ]
}

/** 再加兩個有問題的人：一個有未說明的異常、一個月表未核准卻有超額另計；另一個租戶也有未說明的異常。 */
function seedBlocked(): void {
  seedClean()
  fake.db.employees!.push(emp(ANOMALY, "u-a", "employee"), emp(BEYOND, "u-b", "manager"), emp(FOREIGN, "u-f", "employee", OTHER_TENANT_ID))
  fake.db.salary_structures!.push(salary(ANOMALY), salary(BEYOND), salary(FOREIGN, {}, OTHER_TENANT_ID))
  const sheet = (employeeId: string, tenant = TENANT_ID): Row => ({ id: `sheet-${employeeId.slice(-3)}`, tenant_id: tenant, employee_id: employeeId, period: PERIOD, status: "submitted", snapshot: null, version: 1 })
  fake.db.attendance_sheets = [sheet(ANOMALY), sheet(BEYOND), sheet(FOREIGN, OTHER_TENANT_ID)]
  const bad = (employeeId: string, tenant = TENANT_ID): Row => ({
    id: `sd-${employeeId.slice(-3)}`, tenant_id: tenant, sheet_id: `sheet-${employeeId.slice(-3)}`, work_date: `${PERIOD}-06`,
    anomalies: [{ code: "missing_out", severity: "error", message: "缺下班卡" }], anomaly_ack: null,
  })
  fake.db.attendance_sheet_days = [bad(ANOMALY), bad(FOREIGN, OTHER_TENANT_ID)]
  fake.db.overtime_settlements = [{ id: "os-1", tenant_id: TENANT_ID, employee_id: BEYOND, period: PERIOD, source: "beyond_cap", status: "draft", minutes: 90 }]
}

const slips = () => (fake.db.payslips ?? []).map(({ id: _id, created_at: _c, updated_at: _u, ...rest }) => rest as Row)
const slipOf = (employeeId: string) => slips().find((p) => p.employee_id === employeeId)
const writtenFor = (employeeId: string) =>
  fake.writes.filter((w) => w.table === "payslips" && (Array.isArray(w.payload) ? w.payload : [w.payload]).some((r: Row) => r.employee_id === employeeId))

beforeEach(seedBlocked)

describe("沒被略過的人：薪資單與改版前逐欄相同", () => {
  it("沒有人被略過", async () => {
    seedClean()
    const res = await run()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body.generated).toBe(2)
    expect(slips()).toMatchSnapshot("payslips")
  })
})

describe("整批執行：有問題的人略過、其他人照算", () => {
  it("201；略過兩人並各有原因；其他人的薪資單與「沒有這兩個人」時逐欄相同", async () => {
    seedClean()
    await run()
    const clean = slips()

    seedBlocked()
    const res = await run()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body.generated).toBe(2)
    expect(res.body.skippedDetails).toEqual([
      { employeeId: ANOMALY, reason: "anomalies_unacknowledged" },
      { employeeId: BEYOND, reason: "beyond_cap_sheet_not_approved" },
    ])
    expect(res.body.skipped).toEqual([ANOMALY, BEYOND])
    expect(res.body.anomalies).toEqual([{ employeeId: ANOMALY, sheetId: "sheet-013", date: "2026-10-06", code: "missing_out", message: "缺下班卡" }])
    expect(res.body.settlements).toEqual([{ employeeId: BEYOND, status: "draft", minutes: 90 }])
    expect(slips()).toEqual(clean)
  })

  it("略過的人：沒有任何薪資單寫入；既有草稿原封不動", async () => {
    const old = (employeeId: string): Row => ({ id: `old-${employeeId.slice(-3)}`, tenant_id: TENANT_ID, employee_id: employeeId, period: PERIOD, status: "draft", gross: 12345, breakdown: { net: 12345 }, updated_at: "2026-10-31T00:00:00.000Z" })
    fake.db.payslips = [old(ANOMALY), old(BEYOND)]
    const before = structuredClone(fake.db.payslips)
    const res = await run()
    expect(res.status).toBe(201)
    expect(writtenFor(ANOMALY)).toEqual([])
    expect(writtenFor(BEYOND)).toEqual([])
    expect(fake.db.payslips!.filter((p) => p.employee_id === ANOMALY || p.employee_id === BEYOND)).toEqual(before)
    expect(slipOf(MONTHLY)).toBeTruthy()
  })

  it("所有人都被略過：201、generated 0、沒有寫入", async () => {
    fake.db.salary_structures = fake.db.salary_structures!.filter((s) => s.employee_id === ANOMALY || s.employee_id === BEYOND)
    const res = await run()
    expect(res.status).toBe(201)
    expect(res.body.generated).toBe(0)
    expect(fake.writes.filter((w) => w.table === "payslips")).toEqual([])
  })

  it("異常填了說明就照算；規則關掉 requireAnomalyAck 也照算", async () => {
    fake.db.attendance_sheet_days![0]!.anomaly_ack = "忘記打卡，主管已確認"
    const res = await run()
    expect(res.body.skipped).toEqual([BEYOND])
    expect(slipOf(ANOMALY)).toBeTruthy()
  })

  it("只看自己的租戶：另一個租戶的異常與員工不出現在結果裡", async () => {
    const res = await run()
    expect(JSON.stringify(res.body)).not.toContain(FOREIGN)
    expect(writtenFor(FOREIGN)).toEqual([])
  })

  it("已定案的人即使有未說明的異常，原因仍是已定案", async () => {
    fake.db.payslips = [{ id: "fin", tenant_id: TENANT_ID, employee_id: ANOMALY, period: PERIOD, status: "finalized", breakdown: {} }]
    const res = await run()
    expect(res.body.skippedDetails).toContainEqual({ employeeId: ANOMALY, reason: "finalized" })
    expect(res.body.anomalies).toEqual([])
  })
})

describe("只指定一個人：維持原本的 409", () => {
  it("未說明的異常 → 409 anomalies_unacknowledged", async () => {
    const res = await run({ employeeId: ANOMALY })
    expect(res.status).toBe(409)
    expect(res.body).toEqual({
      error: "anomalies_unacknowledged", period: PERIOD, count: 1,
      anomalies: [{ employeeId: ANOMALY, sheetId: "sheet-013", date: "2026-10-06", code: "missing_out", message: "缺下班卡" }],
    })
    expect(fake.writes.filter((w) => w.table === "payslips")).toEqual([])
  })

  it("超額另計衝突 → 409 beyond_cap_sheet_not_approved", async () => {
    const res = await run({ employeeId: BEYOND })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: "beyond_cap_sheet_not_approved", period: PERIOD, count: 1, settlements: [{ employeeId: BEYOND, status: "draft", minutes: 90 }] })
    expect(fake.writes.filter((w) => w.table === "payslips")).toEqual([])
  })

  it("沒問題的人單獨執行 201；別的租戶的人什麼都不產生", async () => {
    expect((await run({ employeeId: MONTHLY })).status).toBe(201)
    const foreign = await run({ employeeId: FOREIGN })
    expect(foreign.body).toMatchObject({ generated: 0 })
    expect(writtenFor(FOREIGN)).toEqual([])
  })
})

describe("權限", () => {
  it.each(["u-m", "u-b"])("員工、主管（%s）執行薪資 403，不寫入", async (token) => {
    expect((await run({}, token)).status).toBe(403)
    expect(fake.writes.filter((w) => w.table === "payslips")).toEqual([])
  })
})

describe("GET /payroll-periods/:period/run-check", () => {
  const check = (token = "u-hr") => request(server).get(`/payroll-periods/${PERIOD}/run-check`).set("Authorization", `Bearer ${token}`)

  it("列出會被略過的人（含有沒有舊草稿）；唯讀、不含別的租戶", async () => {
    fake.db.payslips = [{ id: "old", tenant_id: TENANT_ID, employee_id: ANOMALY, period: PERIOD, status: "draft", breakdown: {} }]
    const res = await check()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.blocked).toEqual([
      { employeeId: ANOMALY, reason: "anomalies_unacknowledged", count: 1, messages: ["10-06 缺下班卡"], hasDraft: true },
      { employeeId: BEYOND, reason: "beyond_cap_sheet_not_approved", count: 1, messages: [], hasDraft: false },
    ])
    expect(res.body.outdatedDrafts).toEqual([{ employeeId: ANOMALY, reason: "薪資算法已更新" }])
    expect(fake.writes).toEqual([])
  })

  it("剛算完的草稿不列；改了出勤、薪資或加減項之後列出原因", async () => {
    await run()
    expect((await check()).body.outdatedDrafts).toEqual([])
    fake.db.attendance_days!.find((d) => d.employee_id === MONTHLY)!.overtime_minutes = 180
    fake.db.salary_structures!.find((s) => s.employee_id === HOURLY)!.hourly_wage = "230"
    const res = await check()
    expect(res.body.outdatedDrafts).toEqual([
      { employeeId: MONTHLY, reason: "出勤或請假有異動" },
      { employeeId: HOURLY, reason: expect.stringContaining("薪資設定有異動") },
    ])
    fake.db.payroll_adjustments = [{ id: "adj", tenant_id: TENANT_ID, employee_id: MONTHLY, period: PERIOD, label: "補發", amount: 500, taxable: true, related_period: null, deleted_at: null }]
    expect((await check()).body.outdatedDrafts[0]).toEqual({ employeeId: MONTHLY, reason: "加減項（前期更正）有異動" })
  })

  it("已結算的月份沒有待辦", async () => {
    fake.db.period_closes = [{ id: "pc", tenant_id: TENANT_ID, period: PERIOD, status: "closed", closed_at: "2026-11-05T00:00:00Z" }]
    expect((await check()).body).toEqual({ period: PERIOD, blocked: [], finalizeBlocked: [], outdatedDrafts: [] })
  })

  it("員工、主管 403", async () => {
    expect((await check("u-m")).status).toBe(403)
    expect((await check("u-b")).status).toBe(403)
  })
})
