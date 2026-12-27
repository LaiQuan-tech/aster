import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/** I-11 三節獎金（2026-12-27）：半個月本薪帶建議值、去年同節並列。純測試，不連 DB；金額為假值。 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { buildFestivalBonusWorkbook } from "../lib/xlsx/festival-bonuses.js"
import { festivalBonusesRouter } from "../routes/festival-bonuses.js"
import { computeFestivalSuggestion, halfMonthBaseOf } from "../services/festival-bonus.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json(), festivalBonusesRouter)
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err.message })
})
const hr = (req: request.Test) => req.set("Authorization", "Bearer u-hr")
const id = (n: number) => `b1000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const [HR, OLD, NEW, HOURLY] = [id(1), id(2), id(3), id(4)]
type Bonus = { id: string; employee_id: string; suggested_amount: number; final_amount: number; last_year_amount: number | null }
const prepare = async (body: object = {}) => {
  const res = await hr(request(app).post("/festival-bonuses/prepare").send({ festival: "mid_autumn", year: 2026, referenceDate: "2026-09-25", ...body }))
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return (emp: string) => (res.body.bonuses as Bonus[]).find((b) => b.employee_id === emp)!
}

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  fake.db.employees = [
    { id: HR, tenant_id: TENANT_ID, user_id: "u-hr", role: "hr_admin", status: "active", name: "測試人資", emp_no: "1", hire_date: "2020-01-01" },
    { id: OLD, tenant_id: TENANT_ID, user_id: null, role: "employee", status: "active", name: "測試資深", emp_no: "2", hire_date: "2020-01-01" },
    { id: NEW, tenant_id: TENANT_ID, user_id: null, role: "employee", status: "active", name: "測試新人", emp_no: "3", hire_date: "2026-03-15" },
    { id: HOURLY, tenant_id: TENANT_ID, user_id: null, role: "employee", status: "active", name: "測試時薪", emp_no: "4", hire_date: "2020-01-01" },
  ]
  fake.db.salary_structures = [
    { employee_id: OLD, tenant_id: TENANT_ID, method: "monthly", base_salary: "40001" },
    { employee_id: NEW, tenant_id: TENANT_ID, method: "monthly", base_salary: "36000" },
    { employee_id: HOURLY, tenant_id: TENANT_ID, method: "hourly", base_salary: null },
  ]
  fake.db.salary_raises = []
  fake.db.festival_bonuses = [
    { id: id(90), tenant_id: TENANT_ID, employee_id: OLD, festival: "mid_autumn", year: 2025, final_amount: "15000", status: "paid" },
    { id: id(91), tenant_id: TENANT_ID, employee_id: HOURLY, festival: "mid_autumn", year: 2025, final_amount: "3000", status: "paid" },
    { id: id(92), tenant_id: TENANT_ID, employee_id: OLD, festival: "dragon_boat", year: 2025, final_amount: "999", status: "paid" },
  ]
})

describe("建議值基準", () => {
  it("半個月本薪：只有月薪制有值，四捨五入到元", () => {
    expect(halfMonthBaseOf({ method: "monthly", base_salary: "40001" })).toBe(20001)
    expect(halfMonthBaseOf({ method: "hourly", base_salary: "40000" })).toBeNull()
    expect(halfMonthBaseOf({ method: "monthly", base_salary: null })).toBeNull()
    expect(halfMonthBaseOf(undefined)).toBeNull()
  })

  it("優先順序：half_month＝本薪→去年→備用；不指定 basis＝維持舊規則（去年→備用）", () => {
    const base = { halfMonthBase: 20000, lastYearFinal: 15000, baseAmount: 5000, referenceDate: "2026-09-25" }
    expect(computeFestivalSuggestion({ ...base, basis: "half_month" }).suggested).toBe(20000)
    expect(computeFestivalSuggestion({ ...base, basis: "half_month", halfMonthBase: null }).suggested).toBe(15000)
    expect(computeFestivalSuggestion(base).suggested).toBe(15000)
    expect(computeFestivalSuggestion({ ...base, lastYearFinal: null }).suggested).toBe(5000)
  })
})

describe("POST /festival-bonuses/prepare", () => {
  it("預設帶半個月本薪並列去年同節；新人按月折算、去年空白；時薪制退回去年金額", async () => {
    const of = await prepare()
    expect(of(OLD)).toMatchObject({ suggested_amount: 20001, final_amount: 20001, last_year_amount: 15000 })
    expect(of(NEW)).toMatchObject({ suggested_amount: 9000, last_year_amount: null })
    expect(of(HOURLY)).toMatchObject({ suggested_amount: 3000, last_year_amount: 3000 })
  })

  it("調薪中：用該月適用的新本薪", async () => {
    fake.db.salary_raises = [{ id: id(80), tenant_id: TENANT_ID, employee_id: OLD, status: "pending", effective_on: "2026-09-01", start_period: "2026-09", completed_period: null, prev_base_salary: "40001", new_base_salary: "50000", created_at: "2026-09-01T00:00:00Z" }]
    expect((await prepare())(OLD).suggested_amount).toBe(25000)
  })

  it("改基準重新產生：沒動過的跟著更新，手調過的保留", async () => {
    const first = await prepare()
    await hr(request(app).patch(`/festival-bonuses/${first(NEW).id}`).send({ finalAmount: 12345 }))
    const of = await prepare({ basis: "last_year" })
    expect(of(OLD)).toMatchObject({ suggested_amount: 15000, final_amount: 15000 })
    expect(of(NEW).final_amount).toBe(12345)
  })
})

it("xlsx：去年同節與建議、實發並列，合計各自加總", async () => {
  const row = { empNo: "2", employeeName: "測試資深", hireDate: "2020-01-01", prorateMonths: 12, status: "draft", paidOn: null, note: null }
  const wb = await buildFestivalBonusWorkbook({ festival: "mid_autumn", year: 2026, referenceDate: "2026-09-25" }, [
    { ...row, lastYearAmount: 15000, suggestedAmount: 20000, finalAmount: 21000 },
    { ...row, lastYearAmount: null, suggestedAmount: 9000, finalAmount: 9000 },
  ])
  const ws = wb.worksheets[0]!
  const cells = (r: number) => [5, 6, 7].map((c) => ws.getRow(r).getCell(c).value)
  expect(cells(3)).toEqual(["去年同節", "建議金額", "實發金額"])
  expect(cells(4)).toEqual([15000, 20000, 21000])
  expect(cells(5)).toEqual([null, 9000, 9000])
  expect(cells(6)).toEqual([15000, 29000, 30000])
})
