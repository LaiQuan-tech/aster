import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { payrollRouter } from "../routes/payroll.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 法定假別給薪端到端（2026-12-11 驗收修正）：POST /payroll/run → payroll-inputs → 引擎。
 *   • 時薪制給薪假：照給、但不重複付——特休日出勤（ptoWork）不付假薪；請假與出勤重疊只付「應到 − 正常工時」那段。
 *   • 假別代碼查不到：時薪制當不給薪，回應 warnings 帶 unknown_leave_type。
 *   • 約定週工時 20 小時：每日可付請假上限 4 小時（部分工時按比例）。
 *   • 產假年資未滿 6 個月減半：以產假起日判斷（不是期末日）。
 * ⚠️ 識別碼、名稱都是明顯的假值（repo 是公開的）。
 */

const app = express()
app.use(express.json())
app.use(payrollRouter)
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

const HR = "a0000000-0000-4000-8000-000000000001"
const PT = "a0000000-0000-4000-8000-000000000004"
const MOM = "a0000000-0000-4000-8000-000000000005"
const T = { hr: "u-hr", pt: "u-pt", mom: "u-mom" } as const
const DEC = "2026-12"

const employee = (id: string, userId: string, role: string, name: string, hireDate: string | null = null): Row => ({
  id,
  tenant_id: TENANT_ID,
  user_id: userId,
  role,
  name,
  emp_no: null,
  dept_id: null,
  status: "active",
  hire_date: hireDate,
})

const salaryRow = (employeeId: string, over: Row): Row => ({
  id: `s-${employeeId.slice(-3)}`,
  tenant_id: TENANT_ID,
  employee_id: employeeId,
  method: "monthly",
  base_salary: null,
  daily_wage: null,
  hourly_wage: null,
  labor_insured_salary: "0",
  health_insured_salary: "0",
  pension_voluntary_rate: null,
  ...over,
})

const lt = (code: string, name: string, rate: string): Row => ({
  id: `lt-${code}`,
  tenant_id: TENANT_ID,
  code,
  name,
  paid: rate !== "1.00",
  deduct_rate: rate,
  special: false,
  requires_attachment: false,
  created_at: "2026-01-01T00:00:00Z",
})

const day = (employeeId: string, date: string, worked: number, breakdown: Record<string, number> | null, anomaly: Row | null = null): Row => ({
  id: `ad-${employeeId.slice(-3)}-${date}`,
  tenant_id: TENANT_ID,
  employee_id: employeeId,
  work_date: date,
  worked_minutes: worked,
  late_minutes: 0,
  overtime_minutes: 0,
  night_minutes: 0,
  day_type: "workday",
  anomaly,
  leave_minutes: breakdown ? Object.values(breakdown).reduce((a, b) => a + b, 0) : 0,
  leave_breakdown: breakdown,
  outing_minutes: 0,
  early_leave_minutes: 0,
})

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    employee(HR, T.hr, "hr_admin", "人資甲"),
    employee(PT, T.pt, "employee", "工讀生甲", "2025-01-01"),
    employee(MOM, T.mom, "employee", "員工乙", "2026-06-10"),
  ]
  fake.db.salary_structures = [
    salaryRow(PT, { method: "hourly", hourly_wage: "200" }),
    salaryRow(MOM, { method: "monthly", base_salary: "48000" }),
  ]
  fake.db.leave_types = [lt("annual", "特休", "0.00"), lt("marriage", "婚假", "0.00"), lt("maternity", "產假", "0.00")]
  fake.db.rule_configs = [
    {
      tenant_id: TENANT_ID,
      version: 1,
      active: true,
      effective_from: "2020-01-01",
      config: {
        attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
        overtime: { rules: [{ when: "weekday_ot", multiplier: 1.34 }] },
        night: { window: { from: "22:00", to: "06:00" }, multiplier: 0.2 },
        payroll: { method: "monthly", dailyRegularHours: 8, requireAnomalyAck: false },
      },
    },
  ]
})

const runPayroll = (employeeId: string) =>
  request(server).post("/payroll/run").set("Authorization", `Bearer ${T.hr}`).send({ period: DEC, employeeId })
const bd = (employeeId: string) => {
  const row = (fake.db.payslips ?? []).find((p) => p.employee_id === employeeId && p.period === DEC)
  if (!row) throw new Error(`no payslip for ${employeeId}`)
  return row.breakdown as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe("POST /payroll/run — 時薪制給薪假不重複給付", () => {
  it("婚假整天照給；特休日出勤補到 §39 下限；重疊只付缺的那段；假別不明當不給薪並提示", async () => {
    fake.db.attendance_days = [
      day(PT, "2026-12-01", 480, null),
      day(PT, "2026-12-02", 0, { marriage: 480 }),
      day(PT, "2026-12-03", 480, { annual: 480 }, { flags: { ptoWork: true } }),
      day(PT, "2026-12-04", 240, { marriage: 480 }),
      day(PT, "2026-12-07", 0, { unspecified: 480 }),
    ]
    const res = await runPayroll(PT)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const b = bd(PT)
    // 婚假 12/02 整天 1600 ＋ 12/04 只補 4 小時 800；假別不明 0。
    // 特休日出勤 12/03（2026-12-15 修正少付）：這個租戶沒設國定假日規則，8h 出勤只以本俸 1 倍付 1600，
    // 勞基法 §39 下限 = 特休日工資 1600 ＋ 出勤工資 1600 → 補 1600（合計 2 日薪，不是 3 日薪）。
    expect(b.hourlyLeavePay).toBe(4000)
    expect(b.lines.find((l: { label: string }) => l.label === "給薪假工資(婚假)")?.amount).toBe(2400)
    expect(b.lines.find((l: { label: string }) => l.label === "給薪假工資(特休)")?.amount).toBe(1600)
    expect(b.unknownLeaveCodes).toEqual(["unspecified"])
    expect(res.body.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ employeeId: PT, code: "unknown_leave_type" })]),
    )
  })

  it("約定週工時 20 小時：整天婚假只付 4 小時（週工時 ÷ 40 × 8）", async () => {
    fake.db.salary_structures = [salaryRow(PT, { method: "hourly", hourly_wage: "200", agreed_hours_per_week: "20" })]
    fake.db.attendance_days = [day(PT, "2026-12-02", 0, { marriage: 480 })]
    const res = await runPayroll(PT)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(bd(PT).hourlyLeavePay).toBe(800)
  })
})

describe("POST /payroll/run — 產假年資未滿 6 個月減半（以產假起日判斷）", () => {
  const maternityDay = (date: string) => day(MOM, date, 0, { maternity: 480 })

  it("到職 2026-06-10、產假 2026-12-01 起：起日未滿 6 個月 → 減半扣款（期末已滿 6 個月也不影響）", async () => {
    fake.db.leave_requests = [
      {
        id: "lr-1",
        tenant_id: TENANT_ID,
        employee_id: MOM,
        kind: "leave",
        leave_type_id: "lt-maternity",
        status: "approved",
        deleted_at: null,
        start_at: "2026-12-01T00:00:00+08:00",
        end_at: "2027-01-25T23:59:59+08:00",
      },
    ]
    fake.db.attendance_days = [maternityDay("2026-12-01")]
    const res = await runPayroll(MOM)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    // 48000 ÷ 240 = 200／時 × 8 小時 × 0.5
    expect(bd(MOM).leaveDeduction).toBe(800)
  })

  it("讀不到假單起日 → 以請假當天判斷（12/01 未滿 6 個月 → 減半；12/11 已滿 → 照給）", async () => {
    fake.db.leave_requests = []
    fake.db.attendance_days = [maternityDay("2026-12-01"), maternityDay("2026-12-11")]
    const res = await runPayroll(MOM)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(bd(MOM).leaveDeduction).toBe(800)
  })

  it("到職滿 6 個月 → 照給", async () => {
    fake.db.employees = fake.db.employees!.map((e) => (e.id === MOM ? { ...e, hire_date: "2025-01-01" } : e))
    fake.db.leave_requests = [
      { id: "lr-2", tenant_id: TENANT_ID, employee_id: MOM, kind: "leave", leave_type_id: "lt-maternity", status: "approved", deleted_at: null, start_at: "2026-12-01T00:00:00+08:00", end_at: "2027-01-25T23:59:59+08:00" },
    ]
    fake.db.attendance_days = [maternityDay("2026-12-01")]
    const res = await runPayroll(MOM)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(bd(MOM).leaveDeduction).toBe(0)
  })

  it("沒有到職日 → 照給，warnings 帶 maternity_hire_date_missing（2026-12-11 第二次驗收）", async () => {
    fake.db.employees = fake.db.employees!.map((e) => (e.id === MOM ? { ...e, hire_date: null } : e))
    fake.db.leave_requests = [
      { id: "lr-3", tenant_id: TENANT_ID, employee_id: MOM, kind: "leave", leave_type_id: "lt-maternity", status: "approved", deleted_at: null, start_at: "2026-12-01T00:00:00+08:00", end_at: "2027-01-25T23:59:59+08:00" },
    ]
    fake.db.attendance_days = [maternityDay("2026-12-01")]
    const res = await runPayroll(MOM)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(bd(MOM).leaveDeduction).toBe(0)
    expect(res.body.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ employeeId: MOM, code: "maternity_hire_date_missing" })]),
    )
  })
})

describe("POST /payroll/run — 日薪制員工有請假", () => {
  it("列警告請人工核對、金額照舊；沒請假的日薪制不列", async () => {
    fake.db.salary_structures = [salaryRow(MOM, { method: "by_attendance_days", daily_wage: "1600", hourly_wage: "200" })]
    fake.db.attendance_days = [day(MOM, "2026-12-01", 480, null), day(MOM, "2026-12-02", 0, { marriage: 480 })]
    const res = await runPayroll(MOM)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ employeeId: MOM, code: "daily_wage_leave", message: expect.stringContaining("8 小時") })]))
    expect(bd(MOM).base).toBe(1600)
    fake.db.attendance_days = [day(MOM, "2026-12-01", 480, null)]
    fake.db.payslips = []
    expect((await runPayroll(MOM)).body.warnings ?? []).toEqual([])
  })
})
