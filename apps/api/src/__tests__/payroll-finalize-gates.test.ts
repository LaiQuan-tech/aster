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
import { payrollRouter } from "../routes/payroll.js"
import { approveSheet, generateSheets, reopenSheet } from "../services/attendance-sheets.js"
import { forgetRuleConfigRows } from "../services/payroll-inputs.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 定案前與執行薪資同一道檢查（2026-12-27）：整批執行略過的人若還有舊草稿，不能被定案。
 * 2026-06 的 22 個平日每天加班 2 小時、月上限 40 小時、超額另行給付：全額加班 8,804.40，核准後薪資單只算 8,004。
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

const setAck = (requireAnomalyAck: boolean) => {
  fake.db.rule_configs = [
    { tenant_id: TENANT_ID, version: 1, effective_from: "1900-01-01", active: true, config: { ...DEFAULT_RULE_CONFIG, payroll: { ...DEFAULT_RULE_CONFIG.payroll, requireAnomalyAck } } },
  ]
  forgetRuleConfigRows(TENANT_ID)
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
  fake.db.punch_records = weekdays.flatMap((d) => [
    { tenant_id: TENANT_ID, employee_id: EMP, type: "in", punch_at: at(d, 9), source: "web" },
    { tenant_id: TENANT_ID, employee_id: EMP, type: "out", punch_at: at(d, 20), source: "web" },
  ])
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

  it.each(["overtime_settlements", "attendance_sheet_days"])("%s 讀取失敗 → 500，仍是草稿", async (table) => {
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
