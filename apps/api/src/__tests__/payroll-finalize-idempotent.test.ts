import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { payrollRouter } from "../routes/payroll.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * POST /payslips/:id/finalize 冪等（2026-12-17）：同一張草稿同時送兩次定稿，兩邊都先讀到「草稿」、
 * 都通過檢查；更新帶 `status = draft` 條件，只有一邊真的改到列，另一邊 0 列 → 409 already_finalized，
 * 稽核紀錄只寫一筆。
 * ⚠️ 識別碼、名稱、金額都是明顯的假值。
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

const HR = "c0000000-0000-4000-8000-000000000001"
const EMP = "c0000000-0000-4000-8000-000000000004"
const T = { hr: "u-hr", emp: "u-emp" } as const
const OCT = "2030-10"

const post = (path: string) => request(server).post(path).set("Authorization", `Bearer ${T.hr}`)

const employee = (id: string, userId: string | null, role: string, name: string): Row => ({
  id,
  tenant_id: TENANT_ID,
  user_id: userId,
  role,
  name,
  emp_no: null,
  dept_id: null,
  status: "active",
})

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [employee(HR, T.hr, "hr_admin", "人資甲"), employee(EMP, T.emp, "employee", "員工甲")]
  fake.db.salary_structures = [
    {
      id: "s-004",
      tenant_id: TENANT_ID,
      employee_id: EMP,
      method: "monthly",
      base_salary: "40000",
      daily_wage: null,
      hourly_wage: null,
      labor_insured_salary: "40100",
      health_insured_salary: "40100",
      pension_voluntary_rate: null,
    },
  ]
  fake.db.employee_fixed_allowances = []
})
afterEach(() => {
  vi.restoreAllMocks()
})

const slip = (): Row => {
  const row = (fake.db.payslips ?? []).find((p) => p.employee_id === EMP && p.period === OCT)
  if (!row) throw new Error("no payslip")
  return row
}
const finalizeAudits = () =>
  (fake.db.audit_logs ?? []).filter((r) => r.table_name === "payslips" && String(r.context ?? "").includes("finalize"))

/**
 * 讓兩個請求都先讀完「草稿」再往下走：前兩次 `payslips` 的 maybeSingle（定稿端點第一個讀取）等到兩邊都到了才放行。
 */
function holdFirstTwoPayslipReads() {
  const original = fake.from.bind(fake)
  let arrived = 0
  let release!: () => void
  const barrier = new Promise<void>((resolve) => (release = resolve))
  vi.spyOn(fake, "from").mockImplementation((table: string) => {
    const builder = original(table)
    if (table !== "payslips") return builder
    const maybeSingle = builder.maybeSingle
    builder.maybeSingle = async () => {
      if (arrived >= 2) return maybeSingle()
      const result = await maybeSingle()
      arrived++
      if (arrived === 2) release()
      await barrier
      return result
    }
    return builder
  })
}

describe("POST /payslips/:id/finalize 冪等", () => {
  it("同一張薪資單同時送 2 次定稿：一個 200、一個 409 already_finalized，稽核只寫 1 筆", async () => {
    const run = await post("/payroll/run").send({ period: OCT })
    expect(run.status, JSON.stringify(run.body)).toBe(201)
    expect(slip().status).toBe("draft")
    const id = slip().id as string

    holdFirstTwoPayslipReads()
    const [a, b] = await Promise.all([post(`/payslips/${id}/finalize`), post(`/payslips/${id}/finalize`)])

    expect([a.status, b.status].sort()).toEqual([200, 409])
    const conflict = a.status === 409 ? a : b
    expect(conflict.body.error).toBe("already_finalized")
    expect(slip().status).toBe("finalized")
    expect(finalizeAudits()).toHaveLength(1)
    // 真正改到列的 update 只有一次
    const finalizing = fake.writes.filter(
      (w) => w.table === "payslips" && w.action === "update" && (w.payload as Row).status === "finalized",
    )
    expect(finalizing.map((w) => w.matched)).toEqual([1, 0])
  })

  it("一般情況：草稿定稿 200、再定稿 409，稽核 1 筆", async () => {
    await post("/payroll/run").send({ period: OCT })
    const id = slip().id as string
    expect((await post(`/payslips/${id}/finalize`)).status).toBe(200)
    const again = await post(`/payslips/${id}/finalize`)
    expect(again.status).toBe(409)
    expect(again.body.error).toBe("already_finalized")
    expect(finalizeAudits()).toHaveLength(1)
  })
})
