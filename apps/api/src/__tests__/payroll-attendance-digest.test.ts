import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { payrollRouter } from "../routes/payroll.js"
import { getSheetView } from "../services/attendance-sheets.js"
import { loadEngineDays, payableDays } from "../services/payroll-days.js"
import { buildPayrollInputs, forgetRuleConfigRows } from "../services/payroll-inputs.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 2026-12-24 終驗：2025-12 以前重算維持舊的請假算法；草稿之後出勤或假單有變不可定案（沒變不可誤擋）；
 * 日薪制請假重複扣要確認；月薪制月中到離職發整月本薪要提醒。識別碼、名稱、金額都是假值。
 */

const app = express()
app.use(express.json())
app.use(payrollRouter)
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

const HR = "e2000000-0000-4000-8000-000000000001"
const A = "e2000000-0000-4000-8000-000000000002"
const NOV = "2026-11"

type Method = "monthly" | "by_attendance_days" | "hourly"
const PAY: Record<Method, Row> = {
  monthly: { method: "monthly", base_salary: "48000" },
  by_attendance_days: { method: "by_attendance_days", daily_wage: "1600", hourly_wage: "200" },
  hourly: { method: "hourly", hourly_wage: "200" },
}
const employee = (id: string, role: string, over: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, user_id: role === "hr_admin" ? "u-hr" : null, role, name: `測試${id.slice(-1)}`, emp_no: null, dept_id: null, status: "active", hire_date: "2020-01-01", terminated_at: null, features: {}, ...over,
})
const salary = (over: Row): Row => ({
  id: "s-a", tenant_id: TENANT_ID, employee_id: A, base_salary: null, daily_wage: null, hourly_wage: null,
  labor_insured_salary: "0", health_insured_salary: "0", pension_voluntary_rate: null, agreed_hours_per_week: null, ...over,
})
const leaveType = (code: string, name: string, rate: string): Row => ({ id: `lt-${code}`, tenant_id: TENANT_ID, code, name, paid: rate !== "1.00", deduct_rate: rate, special: false, requires_attachment: false })
const day = (date: string, worked: number, leaves: Record<string, number> | null = null, over: Row = {}): Row => ({
  id: `ad-${date}`, tenant_id: TENANT_ID, employee_id: A, work_date: date, worked_minutes: worked, late_minutes: 0, overtime_minutes: 0, night_minutes: 0, day_type: "workday", anomaly: null,
  leave_minutes: leaves ? Object.values(leaves).reduce((a, b) => a + b, 0) : 0, leave_breakdown: leaves, outing_minutes: 0, early_leave_minutes: 0, ...over,
})
const allowance = (amount: string): Row => ({ id: "f1", tenant_id: TENANT_ID, employee_id: A, name: "職務津貼", amount, effective_from: "2020-01-01", effective_to: null, insurable: true, tax_type: "taxable", overtime_base: true, deleted_at: null })
const setRules = (over: { payroll?: object; bonus?: number; overtime?: object } = {}) => {
  const base = DEFAULT_RULE_CONFIG
  const config = {
    ...base,
    attendance_bonus: { base: over.bonus ?? 0, tiers: [{ lateMinutesUpTo: 0, deduct: 0 }, { lateMinutesUpTo: null, deduct: over.bonus ?? 0 }] },
    overtime: { ...base.overtime, ...over.overtime },
    payroll: { ...base.payroll, requireAnomalyAck: false, ...over.payroll },
  }
  fake.db.rule_configs = [{ tenant_id: TENANT_ID, version: 1, effective_from: "1900-01-01", active: true, config }]
  forgetRuleConfigRows(TENANT_ID)
}

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  resetColumnProbeCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [employee(HR, "hr_admin"), employee(A, "employee")]
  fake.db.salary_structures = [salary(PAY.monthly)]
  fake.db.employee_fixed_allowances = []
  fake.db.leave_types = [leaveType("sick", "病假", "0.50"), leaveType("personal", "事假", "1.00"), leaveType("maternity", "產假", "0.00"), leaveType("annual", "特休", "0.00")]
  setRules()
})

const auth = (r: request.Test) => r.set("Authorization", "Bearer u-hr")
const run = async (period = NOV, employeeId?: string) => {
  const res = await auth(request(server).post("/payroll/run")).send({ period, ...(employeeId ? { employeeId } : {}) })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return res
}
const row = () => fake.db.payslips!.find((p) => p.employee_id === A)!
const bd = () => row().breakdown as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const finalize = (body: object = {}) => auth(request(server).post(`/payslips/${row().id as string}/finalize`)).send(body)
const check = async () => (await auth(request(server).get(`/payslips/${row().id as string}/finalize-check`))).body

/** 用目前出勤做一張已核准月表（快照經過 jsonb 存取，undefined 欄位會消失）。 */
const approveSheet = async () => {
  const inputs = await buildPayrollInputs(TENANT_ID, A, NOV)
  fake.db.attendance_sheets = []
  const { daysByEmployee } = await loadEngineDays(TENANT_ID, NOV, [A], { rules: inputs.rules, leaveRatesOf: () => inputs.leavePay ?? inputs.deductRateByCode })
  fake.db.attendance_sheets = [{ id: "sh1", tenant_id: TENANT_ID, employee_id: A, period: NOV, status: "approved", snapshot: JSON.parse(JSON.stringify({ money: null, payrollDays: daysByEmployee.get(A) ?? [] })) }]
}

describe("2025-12 以前重算：請假照舊算法", () => {
  const sheetMoney = async (period: string) => {
    fake.db.attendance_sheets = [{ id: "sh1", tenant_id: TENANT_ID, employee_id: A, period, status: "draft", manager_emp_id: null, month_anomalies: [], snapshot: null, version: 1 }]
    fake.db.attendance_sheet_days = fake.db.attendance_days!.map((d) => ({ id: `sd-${d.work_date as string}`, sheet_id: "sh1", tenant_id: TENANT_ID, work_date: d.work_date, day_type: "workday", worked_minutes: d.worked_minutes, overtime_minutes_computed: 0, overtime_minutes_override: null, anomalies: [] }))
    return (await getSheetView(TENANT_ID, "sh1", { includeMoney: true })).money
  }
  const sickAndPersonal = (month: string) => [day(`${month}-03`, 0, { sick: 480 }), day(`${month}-04`, 240, { personal: 240 })]
  const maternity = (month: string) => {
    fake.db.employees![1]!.hire_date = `${month.slice(0, 4)}-08-01`
    fake.db.leave_requests = [{ id: "lr1", tenant_id: TENANT_ID, employee_id: A, kind: "leave", leave_type_id: "lt-maternity", status: "approved", deleted_at: null, hours: 8, start_at: `${month}-03T09:00:00+08:00`, end_at: `${month}-03T18:00:00+08:00`, segments: null }]
    fake.db.attendance_days = [day(`${month}-03`, 0, { maternity: 480 })]
  }

  it.each([
    ["2025-11", 1600],
    ["2025-12", 1600],
    ["2026-01", 1840], // 48,000＋6,000＋1,200 的月工資總額
  ])("%s 津貼 6,000＋全勤 1,200、病假 8 小時、事假 4 小時 → 扣 %i，月表同", async (period, expected) => {
    setRules({ bonus: 1200 })
    fake.db.employee_fixed_allowances = [allowance("6000")]
    fake.db.attendance_days = sickAndPersonal(period)
    await run(period)
    expect(bd().leaveDeduction).toBe(expected)
    expect((await sheetMoney(period))?.leaveDeduction).toBe(expected)
  })

  it.each([["2025-11", 2400], ["2026-11", 1600]])("%s 公司把病假設全扣 → 扣 %i", async (period, expected) => {
    fake.db.leave_types![0]!.deduct_rate = "1.00"
    fake.db.attendance_days = sickAndPersonal(period)
    await run(period)
    expect(bd().leaveDeduction).toBe(expected)
  })

  it.each([["2025-11", 760], ["2026-11", 800]])("%s 產假未滿半年減半，本薪 45,600＋津貼 2,400 → 扣 %i，月表同", async (period, expected) => {
    fake.db.salary_structures = [salary({ method: "monthly", base_salary: "45600" })]
    fake.db.employee_fixed_allowances = [allowance("2400")]
    maternity(period)
    await run(period)
    expect(bd().leaveDeduction).toBe(expected)
    expect((await sheetMoney(period))?.leaveDeduction).toBe(expected)
  })

  it("2025-11 時薪制：產假未滿半年給半薪、公司設全扣的病假不給薪，月表同", async () => {
    fake.db.salary_structures = [salary(PAY.hourly)]
    fake.db.leave_types![0]!.deduct_rate = "1.00"
    maternity("2025-11")
    fake.db.attendance_days!.push(day("2025-11-04", 0, { sick: 480 }))
    await run("2025-11")
    expect(bd().gross).toBe(800)
    expect((await sheetMoney("2025-11"))?.gross).toBe(800)
  })

  it("2025-11 有產假、沒有到職日 → 照給並提醒", async () => {
    maternity("2025-11")
    fake.db.employees![1]!.hire_date = null
    const res = await run("2025-11")
    expect(bd().leaveDeduction).toBe(0)
    expect(res.body.warnings).toContainEqual(expect.objectContaining({ code: "maternity_hire_date_missing" }))
  })
})

describe("草稿之後出勤或請假有異動", () => {
  const ATT = "出勤或請假有異動"
  const seed = () => {
    fake.db.attendance_days = [
      day("2026-11-02", 600, null, { overtime_minutes: 120, night_minutes: 30 }),
      day("2026-11-03", 465, null, { late_minutes: 15 }),
      day("2026-11-04", 240, { sick: 120, personal: 60, annual: 60 }),
      day("2026-11-05", 480),
    ]
  }

  it.each((["monthly", "by_attendance_days", "hourly"] as Method[]).flatMap((m) => [false, true].flatMap((s) => [false, true].map((one) => [m, s ? "有" : "沒有", one ? "單人" : "全員", s, one] as const))))(
    "什麼都沒改：%s、%s核准月表、%s執行 → 可以定案",
    async (method, _s, _o, sheet, single) => {
      fake.db.salary_structures = [salary(PAY[method])]
      seed()
      if (sheet) await approveSheet()
      await run(NOV, single ? A : undefined)
      // 資料列順序、假別鍵順序、更新時間不同，都不是異動。
      fake.db.attendance_days = fake.db.attendance_days!.reverse().map((d) => ({ ...d, updated_at: "x", leave_breakdown: d.leave_breakdown ? Object.fromEntries(Object.entries(d.leave_breakdown as Row).reverse()) : null }))
      const res = await finalize()
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      if (sheet) expect(fake.db.attendance_sheets![0]!.status).toBe("locked")
    },
  )

  it.each<[string, () => void]>([
    ["新增事假", () => { fake.db.attendance_days!.push(day("2026-11-06", 0, { personal: 480 })) }],
    ["加班多 2 小時", () => { fake.db.attendance_days![3]!.overtime_minutes = 120 }],
    ["事假改不扣薪", () => { fake.db.leave_types![1]!.deduct_rate = "0.00"; fake.db.leave_types![1]!.code = "personal_paid"; fake.db.attendance_days![2]!.leave_breakdown = { sick: 120, personal_paid: 60, annual: 60 } }],
    ["遲到改成不影響全勤", () => { fake.db.late_reports = [{ id: "l1", tenant_id: TENANT_ID, employee_id: A, work_date: "2026-11-03", late_minutes: 15, attendance_decision: "exempt" }] }],
    ["補了夜間工時", () => { fake.db.attendance_days![3]!.night_minutes = 60 }],
    ["改成國定假日", () => { fake.db.attendance_days![0]!.day_type = "fixed_holiday" }],
  ])("沒有核准月表：%s → 409；重新執行後可定案", async (_name, change) => {
    seed()
    await run()
    change()
    const res = await finalize()
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: "payslip_outdated", message: expect.stringContaining(ATT) })
    expect((await check()).outdated).toBe(ATT)
    expect(row().status).toBe("draft")
    await run()
    expect((await finalize()).status).toBe(200)
  })

  it("到職日改了、產假變成減半 → 409", async () => {
    fake.db.leave_requests = [{ id: "lr1", tenant_id: TENANT_ID, employee_id: A, kind: "leave", leave_type_id: "lt-maternity", status: "approved", deleted_at: null, hours: 8, start_at: "2026-11-03T09:00:00+08:00", end_at: "2026-11-03T18:00:00+08:00", segments: null }]
    fake.db.attendance_days = [day("2026-11-03", 0, { maternity: 480 })]
    await run()
    fake.db.employees![1]!.hire_date = "2026-08-01"
    expect((await finalize()).body.message).toContain(ATT)
  })

  it("規則「未核准加班不計入」：草稿後加班單才核准 → 409", async () => {
    setRules({ overtime: { excludeUnapproved: true } })
    seed()
    await run()
    expect(bd().overtimePay).toBe(0)
    fake.db.leave_requests = [{ id: "ot1", tenant_id: TENANT_ID, employee_id: A, kind: "ot", leave_type_id: null, status: "approved", deleted_at: null, hours: 2, start_at: "2026-11-02T18:00:00+08:00", end_at: "2026-11-02T20:00:00+08:00", segments: null }]
    expect((await finalize()).body.message).toContain(ATT)
  })

  it("核准月表→執行薪資→重開→補事假→直接定案 → 409；重開但內容沒變、也沒有要求先核准 → 可以定案", async () => {
    seed()
    await approveSheet()
    await run()
    fake.db.attendance_sheets![0]!.status = "draft"
    expect((await check()).outdated).toBeNull()
    fake.db.attendance_days!.push(day("2026-11-06", 0, { personal: 480 }))
    expect((await finalize()).body).toMatchObject({ error: "payslip_outdated", message: expect.stringContaining(ATT) })
  })

  it("規則要求先核准月表：重開後即使內容沒變也不可定案；重新核准就可以", async () => {
    setRules({ payroll: { requireApprovedSheet: true } })
    seed()
    await approveSheet()
    await run()
    fake.db.attendance_sheets![0]!.status = "draft"
    const res = await finalize()
    expect(res.status).toBe(409)
    expect(res.body.message).toContain("出勤月表還沒核准")
    fake.db.attendance_sheets![0]!.status = "approved"
    expect((await finalize()).status).toBe(200)
  })

  it("檢查上線前算的草稿（沒有出勤摘要）→ 視為過期", async () => {
    seed()
    await run()
    delete bd().inputsRef.attendance
    expect((await finalize()).body.message).toContain("薪資算法已更新")
  })

  it("payableDays：不影響金額的欄位不列入", () => {
    const base = { date: "2026-11-05", workedMinutes: 480, lateMinutes: 0, overtimeMinutes: 0, nightMinutes: 0, dayType: "workday" as const }
    const noise = { ...base, workedMinutes: 471, overtimeMinutesComputed: 30, offDayBreakMinutes: 30, earlyLeaveMinutes: 0, dinnerTaken: false }
    expect(payableDays([base], "monthly")).toEqual([])
    expect(payableDays([noise], "monthly")).toEqual([])
    expect(payableDays([noise], "by_attendance_days")).toEqual(payableDays([base], "by_attendance_days"))
    expect(payableDays([noise], "hourly")).not.toEqual(payableDays([base], "hourly"))
    expect(payableDays([{ ...base, workedMinutes: 0 }], "by_attendance_days")).not.toEqual(payableDays([base], "by_attendance_days"))
  })
})

describe("日薪制請假重複扣", () => {
  beforeEach(() => {
    fake.db.salary_structures = [salary(PAY.by_attendance_days)]
  })

  it("整天事假：金額照舊，警告列出多扣金額；定案要先確認，補發後的確認內容也要是最新的", async () => {
    // 11/04 請半天、有出勤：本俸照算一整天，那 4 小時不算重複扣。
    fake.db.attendance_days = [day("2026-11-02", 480), day("2026-11-03", 0, { personal: 480 }), day("2026-11-04", 240, { personal: 240 })]
    const res = await run()
    expect(bd()).toMatchObject({ base: 3200, leaveDeduction: 2400, dailyWageDoubleDeducted: 1600 })
    expect(res.body.warnings).toContainEqual(expect.objectContaining({ employeeId: A, code: "daily_wage_leave", message: expect.stringMatching(/12 小時.*已從本俸少算、系統又扣了一次，多扣 1,600 元/) }))
    const blocked = await finalize()
    expect(blocked.status).toBe(409)
    const before = { employeeId: A, doubleDeducted: 1600, added: 0 }
    expect(blocked.body).toMatchObject({ error: "daily_wage_leave_unconfirmed", dailyWageLeave: before })
    expect((await check()).dailyWageLeave).toEqual(before)
    expect(row().status).toBe("draft")

    fake.db.payroll_adjustments = [{ id: "adj1", tenant_id: TENANT_ID, employee_id: A, period: NOV, label: "補回重複扣款", amount: "1600", taxable: true, related_period: null, deleted_at: null }]
    await run()
    expect((await finalize({ confirmDailyWageLeave: before })).status).toBe(409)
    const ok = await finalize({ confirmDailyWageLeave: { ...before, added: 1600 } })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(fake.db.audit_logs!.find((x) => x.table_name === "payslips")!.new_row).toMatchObject({ confirmed_daily_wage_leave: { doubleDeducted: 1600, added: 1600 } })
  })

  it("只有半天假或不扣薪的假 → 沒有重複扣，不用確認", async () => {
    fake.db.attendance_days = [day("2026-11-02", 240, { personal: 240 }), day("2026-11-03", 0, { annual: 480 })]
    const res = await run()
    expect(bd().dailyWageDoubleDeducted).toBeUndefined()
    expect(res.body.warnings).toContainEqual(expect.objectContaining({ code: "daily_wage_leave", message: expect.stringContaining("人工核對") }))
    expect((await finalize()).status).toBe(200)
  })
})

describe("月薪制月中到職／離職", () => {
  const partial = (res: request.Response) => (res.body.warnings as Array<{ employeeId: string; code: string; message: string }>).find((w) => w.code === "partial_month_full_base")

  it.each([
    ["月中到職", { hire_date: "2026-11-16" }, "2026-11-16 到職，本月在職 15 日", "24,000"],
    ["月中離職", { status: "inactive", terminated_at: "2026-11-10" }, "2026-11-10 離職，本月在職 10 日", "16,000"],
    ["同月到離職", { status: "inactive", hire_date: "2026-11-06", terminated_at: "2026-11-10" }, "2026-11-06 到職、2026-11-10 離職，本月在職 5 日", "8,000"],
  ])("%s → 本薪照發整月，警告列在職日數與參考金額", async (_name, over, text, ref) => {
    Object.assign(fake.db.employees![1]!, over)
    const w = partial(await run())
    expect(bd().base).toBe(48000)
    expect(w).toMatchObject({ employeeId: A })
    expect(w!.message).toContain(text)
    expect(w!.message).toContain("整月 48,000 元")
    expect(w!.message).toContain(`約 ${ref} 元`)
  })

  it.each<[string, Row, Method]>([
    ["整月在職", {}, "monthly"],
    ["月底離職", { status: "inactive", terminated_at: "2026-11-30" }, "monthly"],
    ["1 日到職", { hire_date: "2026-11-01" }, "monthly"],
    ["時薪制", { hire_date: "2026-11-16" }, "hourly"],
    ["日薪制", { hire_date: "2026-11-16" }, "by_attendance_days"],
  ])("%s → 不警告", async (_name, over, method) => {
    Object.assign(fake.db.employees![1]!, over)
    fake.db.salary_structures = [salary(PAY[method])]
    expect(partial(await run())).toBeUndefined()
  })
})
