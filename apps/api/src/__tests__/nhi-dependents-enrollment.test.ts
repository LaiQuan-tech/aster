import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { tabsForRoute } from "../middleware/ess-tab-guard.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { payrollRouter } from "../routes/payroll.js"
import { payrollTaxRouter } from "../routes/payroll-tax.js"
import { loadPayrollInputs } from "../services/payroll-inputs.js"
import {
  countNhiDependentsForPeriod,
  nhiDependentBillableInPeriod,
} from "../services/nhi-dependents-count.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 健保眷屬加保／退保日連動（2026-12-27，sql/0210）：
 *   • 員工自助（/my/nhi-dependents）新增眷屬 → 薪資結算依月份逐月計入健保自付額
 *   • 加保當月起計、退保當月免計（月底最後一日退保照計）、下個月才加保不提前扣
 *   • 員工只能動自己的；異動寫稽核；HR 直接輸入人數蓋掉明細時回應明示
 * ⚠️ 全部是假資料。
 */

const app = express()
app.use(express.json())
app.use(payrollTaxRouter)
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

const HR = "b2000000-0000-4000-8000-000000000001"
const EMP = "b2000000-0000-4000-8000-000000000004"
const EMP2 = "b2000000-0000-4000-8000-000000000005"
const T = { hr: "u-hr2", emp: "u-emp2", emp2: "u-emp3" } as const
const OCT = "2030-10"
// 健保 40,100 級每人 622：本人 622、+1 口 1,244、+2 口 1,866
const INSURED = 40100

const as = (token: string) => ({
  get: (path: string) => request(server).get(path).set("Authorization", `Bearer ${token}`),
  post: (path: string) => request(server).post(path).set("Authorization", `Bearer ${token}`),
  patch: (path: string) => request(server).patch(path).set("Authorization", `Bearer ${token}`),
  delete: (path: string) => request(server).delete(path).set("Authorization", `Bearer ${token}`),
})

const employee = (id: string, userId: string, role: string, name: string): Row => ({
  id,
  tenant_id: TENANT_ID,
  user_id: userId,
  role,
  name,
  emp_no: null,
  dept_id: null,
  status: "active",
  nhi_dependents_override: null,
})

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  resetColumnProbeCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    employee(HR, T.hr, "hr_admin", "人資甲"),
    employee(EMP, T.emp, "employee", "員工甲"),
    employee(EMP2, T.emp2, "employee", "員工乙"),
  ]
  fake.db.salary_structures = [
    {
      id: "s-emp",
      tenant_id: TENANT_ID,
      employee_id: EMP,
      method: "monthly",
      base_salary: "40000",
      daily_wage: null,
      hourly_wage: null,
      labor_insured_salary: String(INSURED),
      health_insured_salary: String(INSURED),
      pension_voluntary_rate: null,
    },
  ]
  fake.db.nhi_dependents = []
  fake.db.rule_configs = [
    {
      tenant_id: TENANT_ID,
      version: 1,
      active: true,
      effective_from: "2030-01-01",
      config: {
        attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
        overtime: { rules: [{ when: "weekday_ot", multiplier: 1.34 }] },
        night: { window: { from: "22:00", to: "06:00" }, multiplier: 0.2 },
        payroll: { method: "monthly", dailyRegularHours: 8, requireAnomalyAck: false },
        insurance: { labor: { rate: 0.115, employeeShare: 0.2 }, health: { rate: 0.0517, employeeShare: 0.3 } },
      },
    },
  ]
})

const healthOf = async (period: string) => {
  fake.db.payslips = []
  const res = await as(T.hr).post("/payroll/run").send({ period })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  const slip = (fake.db.payslips ?? []).find((p) => p.employee_id === EMP && p.period === period)
  return (slip?.breakdown as Row).healthInsurance as number
}

describe("nhiDependentBillableInPeriod（純函式，健保法 §30 口徑）", () => {
  it("加保當月起計、下個月加保不提前計", () => {
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_from: "2030-10-15" }, OCT)).toBe(true)
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_from: "2030-11-01" }, OCT)).toBe(false)
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_from: "2030-09-01" }, OCT)).toBe(true)
  })
  it("退保當月免計；月底最後一日退保照計；上月退保本月不計", () => {
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_to: "2030-10-15" }, OCT)).toBe(false)
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_to: "2030-10-31" }, OCT)).toBe(true)
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_to: "2030-09-30" }, OCT)).toBe(false)
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_to: "2030-11-15" }, OCT)).toBe(true)
  })
  it("2 月月底：2/28 退保照計 2 月、3 月不計", () => {
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_to: "2031-02-28" }, "2031-02")).toBe(true)
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_to: "2031-02-28" }, "2031-03")).toBe(false)
  })
  it("未投保不計；日期皆空（舊資料）照計", () => {
    expect(nhiDependentBillableInPeriod({ insured: false }, OCT)).toBe(false)
    expect(nhiDependentBillableInPeriod({ insured: true, enrolled_from: null, enrolled_to: null }, OCT)).toBe(true)
    expect(countNhiDependentsForPeriod([{ insured: true }, { insured: false }, { insured: true, enrolled_from: "2030-12-01" }], OCT)).toBe(1)
  })
})

describe("員工自助新增眷屬 → 薪資結算連動", () => {
  it("新增 1 口（加保日 2030-10-15）→ 10 月健保 622→1,244；9 月重跑仍 622（不追溯提前）", async () => {
    expect(await healthOf(OCT)).toBe(622)
    const res = await as(T.emp)
      .post("/my/nhi-dependents")
      .send({ name: "假眷屬", relationship: "子", enrolledFrom: "2030-10-15" })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body).toMatchObject({ detailCount: expect.any(Number), overrideActive: false })
    expect(fake.db.nhi_dependents).toHaveLength(1)
    expect(fake.db.nhi_dependents[0]).toMatchObject({ employee_id: EMP, enrolled_from: "2030-10-15" })
    // 異動留稽核（操作者＝員工本人）
    const audits = (fake.db.audit_logs ?? []).filter((a) => a.table_name === "nhi_dependents")
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ action: "INSERT", actor_emp_id: EMP })
    expect(await healthOf(OCT)).toBe(1244)
    expect(await healthOf("2030-09")).toBe(622)
  })

  it("下個月才加保 → 本月不扣、加保月起扣", async () => {
    await as(T.emp).post("/my/nhi-dependents").send({ name: "假眷屬", relationship: "配偶", enrolledFrom: "2030-11-01" })
    expect(await healthOf(OCT)).toBe(622)
    expect(await healthOf("2030-11")).toBe(1244)
  })

  it("退保：月中退保當月免計；改成月底退保當月照計、次月不計", async () => {
    const created = await as(T.emp)
      .post("/my/nhi-dependents")
      .send({ name: "假眷屬", relationship: "母", enrolledFrom: "2030-01-01" })
    const id = created.body.id as string
    expect(await healthOf(OCT)).toBe(1244)
    const retired = await as(T.emp).patch(`/my/nhi-dependents/${id}`).send({ enrolledTo: "2030-10-15" })
    expect(retired.status, JSON.stringify(retired.body)).toBe(200)
    expect(await healthOf(OCT)).toBe(622)
    await as(T.emp).patch(`/my/nhi-dependents/${id}`).send({ enrolledTo: "2030-10-31" })
    expect(await healthOf(OCT)).toBe(1244)
    expect(await healthOf("2030-11")).toBe(622)
    const audits = (fake.db.audit_logs ?? []).filter((a) => a.table_name === "nhi_dependents" && a.action === "UPDATE")
    expect(audits).toHaveLength(2)
  })

  it("員工只能動自己的：別人改／刪回 404，資料不動；清單只看得到自己的", async () => {
    const created = await as(T.emp).post("/my/nhi-dependents").send({ name: "假眷屬", relationship: "子" })
    const id = created.body.id as string
    expect((await as(T.emp2).patch(`/my/nhi-dependents/${id}`).send({ enrolledTo: "2030-10-15" })).status).toBe(404)
    expect((await as(T.emp2).delete(`/my/nhi-dependents/${id}`)).status).toBe(404)
    const mine = await as(T.emp2).get("/my/nhi-dependents")
    expect(mine.body.dependents).toHaveLength(0)
    expect(fake.db.nhi_dependents[0]?.enrolled_to ?? null).toBeNull()
  })

  it("退保日早於加保日 → 400 不寫入", async () => {
    const res = await as(T.emp)
      .post("/my/nhi-dependents")
      .send({ name: "假眷屬", enrolledFrom: "2030-10-15", enrolledTo: "2030-10-01" })
    expect(res.status).toBe(400)
    expect(fake.db.nhi_dependents).toHaveLength(0)
  })

  it("HR 直接輸入人數蓋掉明細時，回應明示 overrideActive（明細暫不連動）", async () => {
    fake.db.employees.find((e) => e.id === EMP)!.nhi_dependents_override = 0
    const res = await as(T.emp).post("/my/nhi-dependents").send({ name: "假眷屬", relationship: "子" })
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ override: 0, overrideActive: true, effective: 0 })
    const inputs = await loadPayrollInputs(TENANT_ID, OCT, [EMP])
    expect(inputs.dependentsByEmployee.get(EMP) ?? 0).toBe(0)
  })

  it("ESS 分頁守門：/my/nhi-dependents 屬「我的資料」", () => {
    expect(tabsForRoute("GET", "/my/nhi-dependents")).toEqual(["mydata"])
    expect(tabsForRoute("POST", "/my/nhi-dependents")).toEqual(["mydata"])
  })
})

describe("HR 端眷屬日期", () => {
  it("HR 新增帶加保日、清單帶日期欄位；結算同樣逐月計費", async () => {
    const res = await as(T.hr)
      .post("/nhi-dependents")
      .send({ employeeId: EMP, name: "假眷屬", relationship: "女", enrolledFrom: "2030-11-05" })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const list = await as(T.hr).get(`/nhi-dependents?employeeId=${EMP}`)
    expect(list.body["nhi-dependents"][0]).toMatchObject({ enrolled_from: "2030-11-05", enrolled_to: null })
    expect(await healthOf(OCT)).toBe(622)
    expect(await healthOf("2030-11")).toBe(1244)
  })
})
