import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { payrollRouter } from "../routes/payroll.js"
import { payrollLiveRouter } from "../routes/payroll-live.js"
import { compareWithPayslip, livePayStateOf, payItemAmounts, type LivePayEmployee, type LivePayItemKey } from "../services/live-pay.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 即時薪資（GET /payroll-periods/:period/live-pay）：
 *   • 和執行薪資（POST /payroll/run）的結果一致——同一支引擎、同一份輸入
 *   • 只讀不寫
 *   • 多人各自正確、互不串資料；沒有薪資資料的人回 no_salary，不是 0
 *   • 和既有薪資單不一致會標出來
 *   • 只有人資拿得到
 * ⚠️ 識別碼、姓名都是假值。
 */
const app = express()
app.use(express.json())
app.use(payrollRouter)
app.use(payrollLiveRouter)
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

const PERIOD = "2026-12"
/** 「今天」＝台北 2026-12-15 中午。 */
const NOW = new Date("2026-12-15T04:00:00.000Z")
const id = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const HR = id(1)
const [LEAVE, OVERTIME, NO_SALARY, HOURLY, PLAIN, MANAGER, ACCOUNTANT, INSURED] = [id(11), id(12), id(13), id(14), id(15), id(16), id(17), id(18)] as [string, string, string, string, string, string, string, string]
const FOREIGN = id(90)
const HIGH = id(19)

const live = (period = PERIOD, token = "u-hr") => request(server).get(`/payroll-periods/${period}/live-pay`).set("Authorization", `Bearer ${token}`)
const run = (token = "u-hr") => request(server).post("/payroll/run").set("Authorization", `Bearer ${token}`).send({ period: PERIOD })

const emp = (empId: string, token: string, role: string, tenant = TENANT_ID): Row => ({
  id: empId, tenant_id: tenant, user_id: token, role, name: `測試${token}`, emp_no: token, dept_id: null, status: "active", hire_date: "2021-01-01", terminated_at: null, features: {},
})
const salary = (employeeId: string, over: Row = {}, tenant = TENANT_ID): Row => ({
  id: `s-${employeeId.slice(-3)}`, tenant_id: tenant, employee_id: employeeId, method: "monthly", base_salary: "40000", daily_wage: null, hourly_wage: null,
  labor_insured_salary: "0", health_insured_salary: "0", pension_voluntary_rate: null, ...over,
})
const day = (employeeId: string, d: string, over: Row = {}, tenant = TENANT_ID): Row => ({
  id: `d-${employeeId.slice(-3)}-${d}`, tenant_id: tenant, employee_id: employeeId, work_date: `${PERIOD}-${d}`,
  worked_minutes: 480, late_minutes: 0, early_leave_minutes: 0, overtime_minutes: 0, night_minutes: 0, day_type: "workday",
  anomaly: null, leave_minutes: 0, leave_breakdown: null, outing_minutes: 0, ...over,
})

function seed(): void {
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }, { id: OTHER_TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    emp(HR, "u-hr", "hr_admin"),
    emp(LEAVE, "u-leave", "employee"),
    emp(OVERTIME, "u-ot", "employee"),
    emp(NO_SALARY, "u-none", "employee"),
    emp(HOURLY, "u-hourly", "employee"),
    emp(PLAIN, "u-plain", "employee"),
    emp(MANAGER, "u-mgr", "manager"),
    emp(ACCOUNTANT, "u-acct", "accountant"),
    emp(INSURED, "u-ins", "employee"),
    emp(HIGH, "u-high", "employee"),
    emp(FOREIGN, "u-foreign", "employee", OTHER_TENANT_ID),
  ]
  fake.db.leave_types = [
    { id: "lt-personal", tenant_id: TENANT_ID, code: "personal", name: "事假", paid: false, deduct_rate: "1.00", special: false, requires_attachment: false, created_at: "2026-01-01T00:00:00Z" },
  ]
  fake.db.salary_structures = [
    salary(LEAVE),
    salary(OVERTIME, { base_salary: "48000" }),
    salary(HOURLY, { method: "hourly", base_salary: null, hourly_wage: "200", agreed_hours_per_week: "20" }),
    salary(PLAIN, { base_salary: "36000" }),
    // 有投保薪資、勞退自提 6%，並遲到 30 分鐘
    salary(INSURED, { base_salary: "42000", labor_insured_salary: "42000", health_insured_salary: "42000", pension_voluntary_rate: "0.06" }),
    // 高薪：會代扣所得稅
    salary(HIGH, { base_salary: "130000", pension_voluntary_rate: "0.06" }),
    salary(FOREIGN, { base_salary: "99000" }, OTHER_TENANT_ID),
  ]
  fake.db.attendance_days = [
    // 月中請一天事假；另有一天已核准、日期在今天之後的事假（半天）
    day(LEAVE, "01"),
    day(LEAVE, "08", { worked_minutes: 0, leave_minutes: 480, leave_breakdown: { personal: 480 } }),
    day(LEAVE, "20", { worked_minutes: 0, leave_minutes: 240, leave_breakdown: { personal: 240 } }),
    // 平日加班 2 小時
    day(OVERTIME, "02", { worked_minutes: 600, overtime_minutes: 120 }),
    day(OVERTIME, "03"),
    // 時薪制：8 小時＋5 小時
    day(HOURLY, "01"),
    day(HOURLY, "05", { worked_minutes: 300 }),
    day(PLAIN, "01"),
    day(INSURED, "04", { late_minutes: 30 }),
    day(HIGH, "03", { worked_minutes: 0, leave_minutes: 480, leave_breakdown: { personal: 480 } }),
    // 別家公司的人：有加班，不能算進來
    day(FOREIGN, "02", { worked_minutes: 720, overtime_minutes: 240 }, OTHER_TENANT_ID),
  ]
}

const byId = (body: { employees: LivePayEmployee[] }, employeeId: string) => body.employees.find((e) => e.employeeId === employeeId)
const amount = (e: LivePayEmployee | undefined, key: LivePayItemKey) => e?.items?.find((i) => i.key === key)?.live

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW })
  seed()
})
afterEach(() => {
  vi.useRealTimers()
})

describe("和執行薪資的結果一致（同一支引擎、同一份輸入）", () => {
  it("先看即時薪資、再執行薪資：每個人的每一項金額都和薪資單相同", async () => {
    const before = await live()
    expect(before.status, JSON.stringify(before.body)).toBe(200)

    const ran = await run()
    expect(ran.status, JSON.stringify(ran.body)).toBe(201)
    expect(ran.body.generated).toBe(6)

    for (const slip of fake.db.payslips ?? []) {
      const e = byId(before.body, slip.employee_id)
      expect(e?.status).toBe("ok")
      // 引擎輸出的每個欄位（薪資單另外多存 inputsRef 等比對用的欄位，不屬於引擎輸出）
      expect(slip.breakdown).toMatchObject(JSON.parse(JSON.stringify(e!.breakdown)))
      expect(payItemAmounts(slip.breakdown)).toEqual(payItemAmounts(e!.breakdown))
    }

    // 高薪、請假、勞退自提的人有代扣所得稅，兩邊實發相同
    const highSlip = fake.db.payslips!.find((s) => s.employee_id === HIGH)!
    const highLive = byId(before.body, HIGH)
    expect(highSlip.breakdown.incomeTax).toBeGreaterThan(0)
    expect(amount(highLive, "incomeTax")).toBe(highSlip.breakdown.incomeTax)
    expect(highLive!.breakdown!.net).toBe(highSlip.breakdown.net)

    // 有薪資單之後再看：全部一致、沒有差異
    const after = await live()
    for (const employeeId of [LEAVE, OVERTIME, HOURLY, PLAIN, INSURED, HIGH]) {
      const e = byId(after.body, employeeId)
      expect(e?.payslip?.status).toBe("draft")
      expect(e?.payslip?.matches, employeeId).toBe(true)
      expect(e?.payslip?.differences).toEqual([])
    }
  })
})

describe("只算不存", () => {
  it("沒有任何寫入；所有資料表前後相同（含既有薪資單）", async () => {
    fake.db.payslips = [{ id: "p-old", tenant_id: TENANT_ID, employee_id: PLAIN, period: PERIOD, status: "draft", base: 1, overtime_pay: 0, gross: 1, breakdown: { net: 1, base: 1, gross: 1 }, updated_at: "2026-12-10T00:00:00.000Z" }]
    fake.db.payroll_runs = []
    fake.db.period_closes = []
    fake.db.notifications = []
    const before = structuredClone(fake.db)
    fake.writes.length = 0

    for (const period of [PERIOD, "2026-11", "2027-01"]) {
      const res = await live(period)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
    }

    expect(fake.writes).toEqual([])
    // 記憶體版 supabase 讀到沒建過的表會補一個空陣列；拿掉空表再比，每一列都要和之前相同。
    const nonEmpty = (db: Record<string, Row[] | undefined>) => Object.fromEntries(Object.entries(db).filter(([, rows]) => (rows?.length ?? 0) > 0))
    expect(nonEmpty(fake.db)).toEqual(nonEmpty(before))
    expect(fake.db.payslips).toEqual(before.payslips)
    expect(fake.db.payroll_runs).toEqual([])
    expect(fake.db.notifications).toEqual([])
  })
})

describe("多人：各自正確、互不串資料", () => {
  it("請假的人只有請假扣款、加班的人只有加班費、其他人兩者都沒有", async () => {
    const res = await live()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.state).toBe("current")
    expect(res.body.asOf).toBe("2026-12-15")

    // 月薪 40,000：時薪 40000÷240＝166.6667；事假 8＋4 小時 ×166.6667＝2,000
    const leave = byId(res.body, LEAVE)
    expect(leave).toMatchObject({ status: "ok", method: "monthly", gross: 40000, totalDeductions: 2000, net: 38000 })
    expect(amount(leave, "base")).toBe(40000) // 月薪制本薪是整月，不按天折算
    expect(amount(leave, "leaveDeduction")).toBe(2000)
    expect(amount(leave, "overtimePay")).toBe(0)
    // 最後一筆不晚於今天的出勤是 12/08；12/20 那天事假算在「今天之後」
    expect(leave?.dataThrough).toBe("2026-12-08")
    expect(leave?.futureDays).toBe(1)

    // 月薪 48,000：時薪 200；平日加班 2 小時 ×200×1.334＝533.6 → 進位到元 534
    const ot = byId(res.body, OVERTIME)
    expect(ot).toMatchObject({ status: "ok", method: "monthly" })
    expect(amount(ot, "base")).toBe(48000)
    expect(amount(ot, "overtimePay")).toBe(534)
    expect(amount(ot, "leaveDeduction")).toBe(0)
    expect(ot?.net).toBe(48000 + (amount(ot, "overtimePay") ?? 0))
    expect(ot?.dataThrough).toBe("2026-12-03")
    expect(ot?.futureDays).toBe(0)

    // 時薪 200：13 小時＝2,600（只算有打卡的工時）
    const hourly = byId(res.body, HOURLY)
    expect(hourly).toMatchObject({ status: "ok", method: "hourly" })
    expect(amount(hourly, "base")).toBe(2600)

    // 沒請假沒加班：36,000 原封不動
    const plain = byId(res.body, PLAIN)
    expect(plain).toMatchObject({ status: "ok", gross: 36000, totalDeductions: 0, net: 36000 })

    // 投保薪資 42,000：勞保 42000×12.5%×20%＝1,050；健保 42000×5.17%×30%＝651；勞退自提 6%＝2,520
    const insured = byId(res.body, INSURED)
    expect(amount(insured, "laborInsurance")).toBe(1050)
    expect(amount(insured, "healthInsurance")).toBe(651)
    expect(amount(insured, "pensionVoluntary")).toBe(2520)
    expect(insured).toMatchObject({ gross: 42000, totalDeductions: 4221, net: 37779 })

    // 別家公司的人不在裡面
    expect(byId(res.body, FOREIGN)).toBeUndefined()
    expect(JSON.stringify(res.body)).not.toContain("99000")
  })

  it("沒有薪資資料的人：no_salary，沒有金額（不是 0、不報錯）", async () => {
    const res = await live()
    const none = byId(res.body, NO_SALARY)
    expect(none).toEqual({ employeeId: NO_SALARY, status: "no_salary" })
    expect(byId(res.body, HR)).toEqual({ employeeId: HR, status: "no_salary" })
  })

  it("時薪制沒填時薪：wage_missing，其他人照算", async () => {
    fake.db.salary_structures!.find((s) => s.employee_id === HOURLY)!.hourly_wage = null
    const res = await live()
    expect(res.status).toBe(200)
    expect(byId(res.body, HOURLY)).toEqual({ employeeId: HOURLY, status: "wage_missing" })
    expect(byId(res.body, PLAIN)?.net).toBe(36000)
  })
})

describe("和既有薪資單對照", () => {
  it("執行薪資之後又多了加班：標出不一致，列出哪幾項、兩邊各多少", async () => {
    await run()
    fake.db.attendance_days!.push(day(PLAIN, "10", { worked_minutes: 600, overtime_minutes: 120 }))
    const res = await live()
    const plain = byId(res.body, PLAIN)
    expect(plain?.payslip).toMatchObject({ status: "draft", net: 36000, matches: false })
    const keys = plain!.payslip!.differences.map((d) => d.key)
    expect(keys).toEqual(["overtimePay", "gross", "net"])
    const net = plain!.payslip!.differences.find((d) => d.key === "net")!
    expect(net.payslip).toBe(36000)
    expect(net.live).toBe(plain!.net)
    expect(net.live).toBeGreaterThan(36000)
    expect(net.label).toBe("實發")
    // 其他人沒動 → 仍一致
    expect(byId(res.body, LEAVE)?.payslip?.matches).toBe(true)
    expect(byId(res.body, OVERTIME)?.payslip?.matches).toBe(true)
  })

  it("已定案的薪資單也對照", async () => {
    await run()
    const slip = fake.db.payslips!.find((p) => p.employee_id === LEAVE)!
    slip.status = "finalized"
    slip.breakdown = { ...slip.breakdown, leaveDeduction: 1000, totalDeductions: 1000, net: 39000 }
    const res = await live()
    const leave = byId(res.body, LEAVE)
    expect(leave?.payslip).toMatchObject({ status: "finalized", net: 39000, matches: false })
    expect(leave!.payslip!.differences.map((d) => [d.key, d.live, d.payslip])).toEqual([
      ["leaveDeduction", 2000, 1000],
      ["totalDeductions", 2000, 1000],
      ["net", 38000, 39000],
    ])
  })

  it("沒有薪資單：payslip＝null，各項的 payslip 金額也是 null", async () => {
    const res = await live()
    const plain = byId(res.body, PLAIN)
    expect(plain?.payslip).toBeNull()
    expect(plain?.items?.every((i) => i.payslip === null && !i.differs)).toBe(true)
  })

  it("很舊、沒有明細的薪資單：只比本薪、加班費、應發（純函式）", () => {
    const liveBreakdown = { base: 100, overtimePay: 10, gross: 110, net: 90, totalDeductions: 20 } as never
    const out = compareWithPayslip(liveBreakdown, { id: "p", employee_id: "e", status: "finalized", base: "100", overtime_pay: "0", gross: "100", breakdown: null })
    expect(out.payslip).toMatchObject({ net: null, matches: false })
    expect(out.payslip!.differences.map((d) => d.key)).toEqual(["overtimePay", "gross"])
    expect(out.items.find((i) => i.key === "net")).toMatchObject({ live: 90, payslip: null, differs: false })
  })
})

describe("過去與未來月份", () => {
  it("過去月份：整月（asOf＝月底）", async () => {
    const res = await live("2026-11")
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ period: "2026-11", state: "past", asOf: "2026-11-30" })
    // 11 月沒有出勤資料：月薪制仍是整月本薪
    expect(byId(res.body, PLAIN)).toMatchObject({ status: "ok", net: 36000, dataThrough: null })
  })

  it("未來月份：不算、不查資料", async () => {
    fake.reads.length = 0
    const res = await live("2027-01")
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ period: "2027-01", state: "future", asOf: null, employees: [] })
    expect(fake.reads.filter((t) => ["salary_structures", "attendance_days", "payslips"].includes(t))).toEqual([])
  })

  it("livePayStateOf", () => {
    expect(livePayStateOf("2026-12", "2026-12-15")).toBe("current")
    expect(livePayStateOf("2026-11", "2026-12-15")).toBe("past")
    expect(livePayStateOf("2027-01", "2026-12-15")).toBe("future")
  })
})

describe("權限與參數", () => {
  it("只有人資拿得到：員工、主管、會計 403；沒登入 401", async () => {
    for (const token of ["u-plain", "u-mgr", "u-acct"]) {
      const res = await live(PERIOD, token)
      expect(res.status, token).toBe(403)
      expect(JSON.stringify(res.body)).not.toContain("36000")
    }
    const anon = await request(server).get(`/payroll-periods/${PERIOD}/live-pay`)
    expect(anon.status).toBe(401)
  })

  it("停用的人資帳號拿不到", async () => {
    fake.db.employees!.find((e) => e.id === HR)!.status = "inactive"
    expect((await live()).status).toBe(403)
  })

  it("月份格式不對 → 400", async () => {
    expect((await live("2026-13")).status).toBe(400)
    expect((await live("abc")).status).toBe(400)
  })
})

describe("批次載入", () => {
  it("不逐人查：出勤、薪資設定、薪資單各只查一次", async () => {
    fake.reads.length = 0
    await live()
    for (const table of ["salary_structures", "attendance_days", "payslips"]) {
      expect(fake.reads.filter((t) => t === table).length, table).toBe(1)
    }
  })
})
