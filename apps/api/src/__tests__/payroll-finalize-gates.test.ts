import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { zonedTimeToUtc } from "../lib/tz.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { attendanceSheetsRouter } from "../routes/attendance-sheets.js"
import { payrollPeriodsRouter } from "../routes/payroll-periods.js"
import { payrollRouter } from "../routes/payroll.js"
import { approveSheet, generateSheets, recomputeSheet, reopenSheet } from "../services/attendance-sheets.js"
import { forgetRuleConfigRows } from "../services/payroll-inputs.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 定案前與執行薪資同一道檢查（2026-12-27）：整批執行略過的人若還有舊草稿，不能被定案。
 * 月上限 40 小時、超額另行給付。22 個平日各加班 2 小時：全額加班 8,804.40，核准後薪資單只算 8,004、另計 800.40。
 * ⚠️ 識別碼、姓名都是假值。
 */
const TPE = "Asia/Taipei"
const PERIOD = "2026-06"
const HR = "a0000000-0000-4000-8000-0000000000f1"
const EMP = "a0000000-0000-4000-8000-0000000000f2"
const MGR = "a0000000-0000-4000-8000-0000000000f3"

const app = express()
app.use(express.json())
app.use(payrollRouter)
app.use(payrollPeriodsRouter)
app.use(attendanceSheetsRouter)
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

const post = (url: string, body: Row = {}, token = "u-hr") => request(server).post(url).set("Authorization", `Bearer ${token}`).send(body)
const get = (url: string, token = "u-hr") => request(server).get(url).set("Authorization", `Bearer ${token}`)
const at = (date: string, hour: number) => zonedTimeToUtc(date, hour, 0, TPE).toISOString()
const weekdays = Array.from({ length: 30 }, (_, i) => `${PERIOD}-${String(i + 1).padStart(2, "0")}`).filter((d) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()))

const setRules = (payroll: Row, overtime: Row = {}) => {
  fake.db.rule_configs = [
    { tenant_id: TENANT_ID, version: 1, effective_from: "1900-01-01", active: true, config: { ...DEFAULT_RULE_CONFIG, overtime: { ...DEFAULT_RULE_CONFIG.overtime, ...overtime }, payroll: { ...DEFAULT_RULE_CONFIG.payroll, ...payroll } } },
  ]
  forgetRuleConfigRows(TENANT_ID)
}
const setAck = (requireAnomalyAck: boolean) => setRules({ requireAnomalyAck })
/** 前 n 個平日各加班 2 小時。上限 40 小時：20 天剛好到上限，22 天超過 4 小時。 */
const punchDays = (n: number) => {
  fake.db.punch_records = weekdays.slice(0, n).flatMap((d) => [
    { tenant_id: TENANT_ID, employee_id: EMP, type: "in", punch_at: at(d, 9), source: "web" },
    { tenant_id: TENANT_ID, employee_id: EMP, type: "out", punch_at: at(d, 20), source: "web" },
  ])
}
const person = (id: string, user: string, role: string, name: string): Row => ({ id, tenant_id: TENANT_ID, user_id: user, role, name, status: "active", hire_date: "2021-01-01", features: {}, dept_id: null })

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: TPE, features: {} }]
  fake.db.employees = [person(HR, "u-hr", "hr_admin", "人資甲"), person(EMP, "u-emp", "employee", "員工甲")]
  fake.db.salary_structures = [
    { id: "s-1", tenant_id: TENANT_ID, employee_id: EMP, method: "monthly", base_salary: "36000", daily_wage: null, hourly_wage: null, labor_insured_salary: null, health_insured_salary: null, pension_voluntary_rate: null },
  ]
  punchDays(20)
  fake.db.overtime_settlements = []
  setAck(false)
})

const sheet = () => fake.db.attendance_sheets!.find((s) => s.employee_id === EMP)!
const slip = () => fake.db.payslips!.find((p) => p.employee_id === EMP)!
const overtimePay = () => (slip().breakdown as { overtimePay: number }).overtimePay
const finalize = () => post(`/payslips/${slip().id as string}/finalize`)
const generate = async () => {
  await generateSheets({ tenantId: TENANT_ID, period: PERIOD, employeeId: EMP })
  sheet().version = 1
}
const draft = async () => {
  await generate()
  const res = await post("/payroll/run", { period: PERIOD })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  expect(slip().status).toBe("draft")
}
const approve = async () => {
  sheet().status = "manager_reviewed"
  await approveSheet(TENANT_ID, sheet().id as string, HR)
}
/** 之後才出現、還沒說明的缺卡。 */
const addAnomaly = () => {
  const day = fake.db.attendance_sheet_days!.find((d) => d.work_date === `${PERIOD}-10`)!
  day.anomalies = [{ code: "missing_out", severity: "error", message: "缺下班卡" }]
  day.anomaly_ack = null
}
const clearAnomalies = () => fake.db.attendance_sheet_days!.forEach((d) => (d.anomalies = []))
/** 定案寫入的當下插入另一件事。 */
const duringFinalize = (fn: () => void) => {
  let fired = false
  fake.checks.payslips = (row) => {
    if (!fired && row.status === "finalized") {
      fired = true
      fn()
    }
    return null
  }
}
const expectStillDraft = (before: Row) => {
  const { updated_at: _a, ...now } = slip()
  const { updated_at: _b, ...then } = before
  expect(now).toEqual(then)
}

describe("情境 A：全額加班的舊草稿＋已付的超額另計＋月表重開", () => {
  const scenarioA = async () => {
    punchDays(22)
    await draft()
    expect(overtimePay()).toBe(8804.4)
    await approve()
    const s = fake.db.overtime_settlements![0]!
    expect(s).toMatchObject({ source: "beyond_cap", amount: 800.4 })
    s.status = "paid"
    await reopenSheet(TENANT_ID, sheet().id as string, HR, "測試重開")
    // 整批執行略過這個人，舊草稿留著。
    const run = await post("/payroll/run", { period: PERIOD })
    expect(run.body.skippedDetails).toEqual([{ employeeId: EMP, reason: "beyond_cap_sheet_not_approved" }])
  }

  it("定案 409 beyond_cap_sheet_not_approved，草稿不變、沒有寫入", async () => {
    await scenarioA()
    const before = structuredClone(slip())
    const writes = fake.writes.length
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body).toMatchObject({ error: "beyond_cap_sheet_not_approved", period: PERIOD, count: 1, settlements: [{ employeeId: EMP, status: "paid", minutes: 240 }] })
    expect(res.body.message).toContain("重複給付")
    expect(slip()).toEqual(before)
    expect(fake.writes.length).toBe(writes)
  })

  it("重新核准、重跑之後可以定案：薪資單只算上限內的加班", async () => {
    await scenarioA()
    await approve()
    await post("/payroll/run", { period: PERIOD })
    expect(overtimePay()).toBe(8004)
    expect((await finalize()).status).toBe(200)
    expect(overtimePay()).toBe(8004)
  })

  it("定案前的確認內容（AI 連接用）也列出原因", async () => {
    await scenarioA()
    const res = await get(`/payslips/${slip().id as string}/finalize-check`)
    expect(res.body.blocked).toMatchObject({ error: "beyond_cap_sheet_not_approved" })
  })
})

describe("情境 B：有草稿之後才出現未說明的缺卡", () => {
  const scenarioB = async () => {
    await generate()
    clearAnomalies()
    setAck(true)
    const run = await post("/payroll/run", { period: PERIOD })
    expect(run.body.generated, JSON.stringify(run.body)).toBe(1)
    addAnomaly()
  }

  it("定案 409 anomalies_unacknowledged，草稿不變；填了說明就能定案、金額不變", async () => {
    await scenarioB()
    const before = structuredClone(slip())
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body).toMatchObject({ error: "anomalies_unacknowledged", period: PERIOD, count: 1, anomalies: [{ employeeId: EMP, date: `${PERIOD}-10`, message: "缺下班卡" }] })
    expect(res.body.message).toContain("06-10 缺下班卡")
    expect(slip()).toEqual(before)

    fake.db.attendance_sheet_days!.find((d) => d.work_date === `${PERIOD}-10`)!.anomaly_ack = "忘記打卡，主管已確認"
    expect((await finalize()).status).toBe(200)
    expect(slip()).toMatchObject({ status: "finalized", gross: before.gross, breakdown: before.breakdown })
  })

  it("公司規則不要求說明 → 照樣可以定案", async () => {
    await scenarioB()
    setAck(false)
    await post("/payroll/run", { period: PERIOD }) // 規則改了要重跑
    expect((await finalize()).status).toBe(200)
  })
})

describe("情境 C：月表還沒核准、加班超過上限的草稿（之後核准月表會再產生一次另計）", () => {
  const runCheck = async () => (await get(`/payroll-periods/${PERIOD}/run-check`)).body
  const settlements = () => fake.db.overtime_settlements!.map((r) => [r.status, r.minutes, r.amount])

  it("定案 409，草稿不變；核准、重跑後可以定案，薪資單＋另計＝全額一次", async () => {
    punchDays(22)
    await draft()
    const before = structuredClone(slip())
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body).toMatchObject({ error: "beyond_cap_sheet_not_approved", period: PERIOD, count: 1, beyondCapMinutes: 240 })
    expect(res.body.message).toContain("請先核准月表、重跑薪資再定案")
    expect(slip()).toEqual(before)
    expect((await get(`/payslips/${slip().id as string}/finalize-check`)).body.blocked).toMatchObject({ error: "beyond_cap_sheet_not_approved" })
    expect(await runCheck()).toEqual({ period: PERIOD, blocked: [], finalizeBlocked: [{ employeeId: EMP, beyondCapMinutes: 240 }], outdatedDrafts: [] })

    await approve()
    await post("/payroll/run", { period: PERIOD })
    expect((await runCheck()).finalizeBlocked).toEqual([])
    expect((await finalize()).status).toBe(200)
    expect(overtimePay()).toBe(8004)
    expect(settlements()).toEqual([["draft", 240, 800.4]])
  })

  it("沒有月表的人也一樣擋", async () => {
    punchDays(22)
    await draft()
    fake.db.attendance_sheets = []
    fake.db.attendance_sheet_days = []
    expect((await finalize()).body.error).toBe("beyond_cap_sheet_not_approved")
  })

  it("剛好到上限不擋；之後核准也不會有另計", async () => {
    await draft()
    expect((await runCheck()).finalizeBlocked).toEqual([])
    expect((await finalize()).status).toBe(200)
    await approve()
    expect(settlements()).toEqual([])
  })

  it.each(["warn", "pay_in_month"])("規則是 %s（不另行給付）不擋", async (beyondCap) => {
    punchDays(22)
    setRules({ requireAnomalyAck: false }, { beyondCap })
    await draft()
    expect((await runCheck()).finalizeBlocked).toEqual([])
    expect((await finalize()).status).toBe(200)
    await approve()
    expect(settlements()).toEqual([])
  })

  it("上限外的加班整段轉補休、沒有加班費 → 不會重複給付，不擋", async () => {
    punchDays(22)
    await draft()
    for (const d of fake.db.attendance_days!) if ((d.work_date as string) >= weekdays[20]!) d.anomaly = { flags: { compTimeMinutes: 120 } }
    await post("/payroll/run", { period: PERIOD })
    expect(overtimePay()).toBe(8004)
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
  })

  it("例假、國定假日前 8 小時不算進上限，不誤擋", async () => {
    await draft()
    fake.db.attendance_days!.push({ id: "hol", tenant_id: TENANT_ID, employee_id: EMP, work_date: `${PERIOD}-28`, worked_minutes: 480, late_minutes: 0, early_leave_minutes: 0, overtime_minutes: 480, night_minutes: 0, day_type: "fixed_holiday" })
    await post("/payroll/run", { period: PERIOD })
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
  })

  it("定案寫入的當下加班才超過上限 → 409、退回草稿", async () => {
    await draft()
    const before = structuredClone(slip())
    duringFinalize(() => (fake.db.attendance_days!.find((d) => d.work_date === `${PERIOD}-10`)!.overtime_minutes += 60))
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body).toMatchObject({ error: "beyond_cap_sheet_not_approved", beyondCapMinutes: 60 })
    expect(res.body.message).toContain("已退回草稿")
    expectStillDraft(before)
  })

  it("定案寫入的當下公司把上限調低 → 409、退回草稿", async () => {
    await draft()
    const before = structuredClone(slip())
    duringFinalize(() => setRules({ requireAnomalyAck: false }, { monthlyCapHours: 36 }))
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body.beyondCapMinutes).toBe(240)
    expectStillDraft(before)
  })

  it("定案寫入的當下另一邊核准完成 → 退回草稿，不會兩邊都付", async () => {
    // 規則先是不另行給付（所以通過第一次檢查），寫入當下改成另行給付且月表核准，薪資單含全額加班。
    punchDays(22)
    setRules({ requireAnomalyAck: false }, { beyondCap: "warn" })
    await draft()
    const before = structuredClone(slip())
    duringFinalize(() => {
      setRules({ requireAnomalyAck: false }, { beyondCap: "settle_separately" })
      const days = fake.db.attendance_days!.map((d) => ({ date: d.work_date, workedMinutes: d.worked_minutes, lateMinutes: 0, earlyLeaveMinutes: 0, overtimeMinutes: d.work_date >= `${PERIOD}-29` ? 0 : d.overtime_minutes, overtimeBeyondCapMinutes: d.work_date >= `${PERIOD}-29` ? d.overtime_minutes : 0, nightMinutes: 0, dayType: "workday" }))
      Object.assign(sheet(), { status: "approved", snapshot: { money: null, payrollDays: days } })
    })
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body.error).toBe("payslip_outdated")
    expectStillDraft(before)
  })

  it("定案與核准同時送出（先後錯開不同步數）：不會定案全額又有另計", async () => {
    for (let gap = -40; gap <= 40; gap += 8) {
      fake.db.attendance_sheets = []
      fake.db.attendance_sheet_days = []
      fake.db.payslips = []
      fake.db.overtime_settlements = []
      punchDays(22)
      await draft()
      const wait = async (n: number) => {
        for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r))
      }
      const [fin] = await Promise.all([wait(Math.max(0, gap)).then(() => finalize()), wait(Math.max(0, -gap)).then(approve)])
      expect(fin.status, `gap ${gap}`).toBe(409)
      expect(slip().status).toBe("draft")
      expect(settlements()).toEqual([["draft", 240, 800.4]])
    }
  })

  it("定案後才改出勤而超過上限：另計只含上限以外的分鐘，和薪資單付過的分鐘不重複", async () => {
    punchDays(19) // 38 小時
    await draft()
    expect((await finalize()).status).toBe(200)
    expect(overtimePay()).toBe(7603.8) // 38 × 150 × 1.334
    punchDays(22) // 補登後 44 小時
    await recomputeSheet(TENANT_ID, sheet().id as string, { settle: true })
    await approve()
    // 薪資單 38 小時、另計 4 小時；中間 2 小時（38→40）兩邊都沒付，要用前期更正補。
    expect(settlements()).toEqual([["draft", 240, 800.4]])
    expect(overtimePay()).toBe(7603.8)
  })
})

describe("沒有問題的人", () => {
  it("可以定案，金額不變", async () => {
    await draft()
    const before = structuredClone(slip())
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(slip()).toMatchObject({ status: "finalized", gross: before.gross, breakdown: before.breakdown })
  })
})

describe("檢查查詢失敗不放行", () => {
  const boom = { code: "XX000", message: "boom" }

  it.each(["overtime_settlements", "attendance_sheet_days", "attendance_sheets", "attendance_days"])("%s 讀取失敗 → 500，仍是草稿", async (table) => {
    await draft()
    if (table === "attendance_sheet_days") {
      clearAnomalies()
      setAck(true)
      await post("/payroll/run", { period: PERIOD })
    }
    const before = structuredClone(slip())
    fake.injectError({ table, action: "select", error: boom })
    const res = await finalize()
    expect(res.status).toBe(500)
    expect(res.body.error).toContain("boom")
    expect(slip()).toEqual(before)
  })

  it("定案寫入後複查讀取失敗 → 500，退回草稿", async () => {
    await draft()
    const before = structuredClone(slip())
    duringFinalize(() => fake.injectError({ table: "overtime_settlements", action: "select", error: boom }))
    const res = await finalize()
    expect(res.status).toBe(500)
    expect(res.body.error).toContain("已退回草稿")
    expectStillDraft(before)
  })
})

describe("定案寫入的當下才出現問題：退回草稿", () => {
  it("超額另計 → 409 beyond_cap_sheet_not_approved", async () => {
    await draft()
    const before = structuredClone(slip())
    duringFinalize(() => fake.db.overtime_settlements!.push({ id: "os", tenant_id: TENANT_ID, employee_id: EMP, period: PERIOD, source: "beyond_cap", status: "paid", minutes: 240 }))
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body.error).toBe("beyond_cap_sheet_not_approved")
    expect(res.body.message).toContain("已退回草稿")
    expectStillDraft(before)
    expect((fake.db.audit_logs ?? []).filter((a) => a.table_name === "payslips")).toEqual([])
  })

  it("未說明的缺卡 → 409 anomalies_unacknowledged", async () => {
    await generate()
    clearAnomalies()
    setAck(true)
    await post("/payroll/run", { period: PERIOD })
    const before = structuredClone(slip())
    duringFinalize(addAnomaly)
    const res = await finalize()
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body.error).toBe("anomalies_unacknowledged")
    expectStillDraft(before)
  })

  it("退回草稿也失敗 → 500 請人工確認，不回 409", async () => {
    await draft()
    duringFinalize(() => {
      fake.db.overtime_settlements!.push({ id: "os", tenant_id: TENANT_ID, employee_id: EMP, period: PERIOD, source: "beyond_cap", status: "paid", minutes: 240 })
      fake.injectError({ table: "payslips", action: "update", error: { code: "XX000", message: "boom" } })
    })
    const res = await finalize()
    expect(res.status).toBe(500)
    expect(res.body.error).toContain("無法自動退回草稿")
  })
})

describe("GET /my/attendance-sheet 不回金額", () => {
  it("呼叫者是 HR 也一樣；後台看同一張仍有金額", async () => {
    fake.db.salary_structures!.push({ ...fake.db.salary_structures![0]!, id: "s-hr", employee_id: HR })
    fake.db.punch_records!.forEach((p) => (p.employee_id = HR))
    await generateSheets({ tenantId: TENANT_ID, period: PERIOD, employeeId: HR })
    const mine = await get(`/my/attendance-sheet?period=${PERIOD}`)
    expect(mine.status, JSON.stringify(mine.body)).toBe(200)
    expect(mine.body.sheet.money).toBeNull()
    expect(mine.body.sheet).not.toHaveProperty("previewError")
    const admin = await get(`/attendance-sheets/${mine.body.sheet.id as string}`)
    expect(admin.body.sheet.money).not.toBeNull()
  })
})

describe("送出月表的通知文字", () => {
  const submit = async (token: string) => {
    await generate()
    fake.db.notifications = []
    const res = await post(`/attendance-sheets/${sheet().id as string}/submit`, {}, token)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    return fake.db.notifications!
  }
  const withManager = () => {
    fake.db.employees!.push(person(MGR, "u-mgr", "manager", "主管甲"))
    fake.db.departments = [{ id: "dept-1", tenant_id: TENANT_ID, name: "測試部", manager_emp_id: MGR, parent_id: null }]
    fake.db.employees!.find((e) => e.id === EMP)!.dept_id = "dept-1"
  }

  it("人資代送、有主管：只通知主管，寫明由誰代送", async () => {
    withManager()
    const sent = await submit("u-hr")
    expect(sent.map((n) => n.employee_id)).toEqual([MGR])
    expect(sent[0]!.body).toBe("員工甲 的 2026-06 出勤月表已由 人資甲 代送，請審核。")
  })

  it("人資代送、沒有主管：只通知人資，寫明由誰代送", async () => {
    const sent = await submit("u-hr")
    expect(sent.map((n) => n.employee_id)).toEqual([HR])
    expect(sent[0]!.body).toBe("員工甲 的 2026-06 出勤月表（無直屬主管）已由 人資甲 代送，請 HR 核准。")
  })

  it("本人送出：文字不變", async () => {
    expect((await submit("u-emp"))[0]!.body).toBe("員工甲 的 2026-06 出勤月表（無直屬主管）已送出，請 HR 核准。")
    withManager()
    sheet().status = "draft"
    fake.db.notifications = []
    await post(`/attendance-sheets/${sheet().id as string}/submit`, {}, "u-emp")
    expect(fake.db.notifications![0]!.body).toBe("員工甲 已送出 2026-06 出勤月表，請審核。")
  })
})
