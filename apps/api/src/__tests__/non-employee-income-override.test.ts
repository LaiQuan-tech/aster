import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { payrollTaxRouter } from "../routes/payroll-tax.js"
import { NEI_STATUTORY_WARNING, neiHasOverride, resolveNeiAmounts, type NeiRow } from "../services/non-employee-income.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 非員工所得：扣繳稅額、補充保費系統算、人資可改（sql/0213）。
 * 50,000 元、扣繳率 10% → 系統算扣繳 5,000、補充保費 1,055（2.11%）。⚠️ 受款人、證號、金額都是假值。
 */
const app = express()
app.use(express.json())
app.use(payrollTaxRouter)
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

const id = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const HR = id(1)
const api = (method: "get" | "post" | "patch", path: string, user = "u-hr") => request(server)[method](path).set("Authorization", `Bearer ${user}`)
const rows = () => fake.db.non_employee_income ?? []
const rowOf = (rid: string) => rows().find((r) => r.id === rid)!
const create = async (body: Row = {}) => {
  const res = await api("post", "/non-employee-income").send({ payeeName: "講師甲", amount: 50000, withholdRate: 0.1, payDate: "2026-11-20", ...body })
  // fake 不補 DB 預設值
  const created = rows().find((r) => r.id === res.body.id)
  if (created && !created.created_at) created.created_at = "2026-11-20T00:00:00Z"
  return res
}
const list = async () => (await api("get", "/non-employee-income")).body
const patch = (rid: string, body: Row, user?: string) => api("patch", `/non-employee-income/${rid}`, user).send(body)

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    { id: HR, tenant_id: TENANT_ID, user_id: "u-hr", role: "hr_admin", name: "人資甲", status: "active", dept_id: null },
    { id: id(2), tenant_id: TENANT_ID, user_id: "u-staff", role: "employee", name: "員工乙", status: "active", dept_id: null },
  ]
  fake.db.non_employee_income = []
})

describe("新增：預設帶系統算的數字，可改", () => {
  it("不填＝系統算；填一樣的不算手改；填不同的要寫原因，並留下系統數字與提醒", async () => {
    const auto = await create()
    expect(auto.status, JSON.stringify(auto.body)).toBe(201)
    expect(auto.body).toMatchObject({ taxWithheld: 5000, supplementaryPremium: 1055, warnings: [] })
    expect(rowOf(auto.body.id)).toMatchObject({ tax_withheld: 5000, supplementary_premium: 1055, calculated_tax_withheld: 5000, calculated_supplementary_premium: 1055, withhold_rate: 0.1, override_reason: null })
    const same = await create({ payeeName: "講師乙", taxWithheld: 5000, supplementaryPremium: 1055 })
    expect(rowOf(same.body.id).override_reason).toBeNull()
    const noReason = await create({ payeeName: "講師丙", taxWithheld: 0 })
    expect([noReason.status, noReason.body.error]).toEqual([400, "override_reason_required"])
    expect(rows()).toHaveLength(2)
    const manual = await create({ payeeName: "講師丙", taxWithheld: 0, supplementaryPremium: 0, overrideReason: "已自行向健保署申報，本次免扣" })
    expect(manual.status, JSON.stringify(manual.body)).toBe(201)
    expect(manual.body.warnings).toEqual([NEI_STATUTORY_WARNING])
    expect(rowOf(manual.body.id)).toMatchObject({ tax_withheld: 0, supplementary_premium: 0, calculated_tax_withheld: 5000, calculated_supplementary_premium: 1055, override_reason: "已自行向健保署申報，本次免扣", overridden_by_emp_id: HR })
    // 員工不能新增
    expect((await create({}).then(() => api("post", "/non-employee-income", "u-staff").send({ payeeName: "x", amount: 1 }))).status).toBe(403)
  })
})

describe("修改（PATCH）", () => {
  it("多筆同時存在：只改指定那一筆；必填原因；清單同時有系統數字與改後數字；可還原", async () => {
    const a = (await create()).body.id as string
    const b = (await create({ payeeName: "講師乙", amount: 30000 })).body.id as string
    expect((await patch(a, { taxWithheld: 4000 }, "u-staff")).status).toBe(403)
    const noReason = await patch(a, { taxWithheld: 4000 })
    expect([noReason.status, noReason.body.error]).toEqual([400, "override_reason_required"])
    expect(rowOf(a).tax_withheld).toBe(5000)
    const res = await patch(a, { taxWithheld: 4000, supplementaryPremium: 1000, overrideReason: "依稅局核定的扣繳額" })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.warnings).toEqual([NEI_STATUTORY_WARNING])
    expect(res.body["non-employee-income"]).toMatchObject({ tax_withheld: 4000, supplementary_premium: 1000, calculated_tax_withheld: 5000, calculated_supplementary_premium: 1055, override_reason: "依稅局核定的扣繳額" })
    expect(rowOf(a)).toMatchObject({ tax_withheld: 4000, supplementary_premium: 1000, calculated_tax_withheld: 5000, calculated_supplementary_premium: 1055, overridden_by_emp_id: HR })
    expect(rowOf(b)).toMatchObject({ tax_withheld: 3000, supplementary_premium: 633, override_reason: null })
    const body = await list()
    expect(body.editable).toBe(true)
    expect(body["non-employee-income"].find((r: Row) => r.id === a)).toMatchObject({ tax_withheld: 4000, calculated_tax_withheld: 5000, supplementary_premium: 1000, calculated_supplementary_premium: 1055, withhold_rate: 0.1 })
    // 還原：兩個數字都傳 null
    const back = await patch(a, { taxWithheld: null, supplementaryPremium: null })
    expect(back.body.warnings).toEqual([])
    expect(rowOf(a)).toMatchObject({ tax_withheld: 5000, supplementary_premium: 1055, override_reason: null })
    // 只還原其中一個：另一個仍是手改，原因沿用
    await patch(a, { taxWithheld: 4000, supplementaryPremium: 1000, overrideReason: "依稅局核定的扣繳額" })
    await patch(a, { taxWithheld: null })
    expect(rowOf(a)).toMatchObject({ tax_withheld: 5000, supplementary_premium: 1000, override_reason: "依稅局核定的扣繳額" })
  })

  it("之後改給付金額或扣繳率（系統重算）：系統數字更新，手改的數字不被蓋掉；沒手改的那一欄跟著系統走", async () => {
    const a = (await create()).body.id as string
    await patch(a, { taxWithheld: 4000, overrideReason: "依稅局核定的扣繳額" })
    const res = await patch(a, { amount: 80000 })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(rowOf(a)).toMatchObject({ amount: 80000, tax_withheld: 4000, calculated_tax_withheld: 8000, supplementary_premium: 1688, calculated_supplementary_premium: 1688, override_reason: "依稅局核定的扣繳額" })
    await patch(a, { withholdRate: 0.2 })
    expect(rowOf(a)).toMatchObject({ tax_withheld: 4000, calculated_tax_withheld: 16000, withhold_rate: 0.2 })
    // 沒手改過的列：改金額就整個跟著重算
    const b = (await create({ payeeName: "講師乙" })).body.id as string
    await patch(b, { amount: 10000, note: "改約" })
    expect(rowOf(b)).toMatchObject({ amount: 10000, tax_withheld: 1000, supplementary_premium: 0, override_reason: null, note: "改約" })
  })

  it("給付日那個月已完成發薪（鎖定）→ 不能改；改到鎖定的月份也不行；別家公司的 id → 404", async () => {
    const a = (await create()).body.id as string
    fake.db.period_closes = [{ id: id(30), tenant_id: TENANT_ID, period: "2026-11", status: "closed" }]
    const locked = await patch(a, { taxWithheld: 4000, overrideReason: "想改" })
    expect([locked.status, locked.body.error]).toEqual([409, "period_closed"])
    expect(rowOf(a)).toMatchObject({ tax_withheld: 5000, override_reason: null })
    fake.db.period_closes = [{ id: id(30), tenant_id: TENANT_ID, period: "2026-10", status: "closed" }]
    expect((await patch(a, { payDate: "2026-10-31" })).body.error).toBe("period_closed")
    expect(rowOf(a).pay_date).toBe("2026-11-20")
    expect((await patch(a, { note: "補註" })).status).toBe(200)
    fake.db.non_employee_income!.push({ id: id(40), tenant_id: OTHER_TENANT_ID, payee_name: "別家", amount: 1000, tax_withheld: 100, supplementary_premium: 0, pay_date: null, note: null, created_at: "2026-11-01T00:00:00Z" })
    expect((await patch(id(40), { note: "x" })).status).toBe(404)
  })

  it("舊資料（新欄位都是空的）：系統數字＝現有數字、扣繳率反推；改了之後才分開存", async () => {
    fake.db.non_employee_income!.push({ id: id(50), tenant_id: TENANT_ID, payee_name: "舊講師", id_number: null, income_type: null, amount: 50000, tax_withheld: 5000, supplementary_premium: 1055, pay_date: "2026-09-10", note: null, created_at: "2026-09-10T00:00:00Z" })
    expect((await list())["non-employee-income"][0]).toMatchObject({ tax_withheld: 5000, calculated_tax_withheld: 5000, calculated_supplementary_premium: 1055, withhold_rate: 0.1, override_reason: null })
    await patch(id(50), { supplementaryPremium: 0, overrideReason: "受款人有職業工會投保證明" })
    expect(rowOf(id(50))).toMatchObject({ tax_withheld: 5000, calculated_tax_withheld: 5000, supplementary_premium: 0, calculated_supplementary_premium: 1055 })
  })
})

describe("金額格式", () => {
  it("扣繳稅額、補充保費只能整數元；給付金額最多兩位小數、有上限、不可為負 → 400，不寫入", async () => {
    const a = (await create()).body.id as string
    for (const body of [{ taxWithheld: 4000.5 }, { supplementaryPremium: 1000.01 }, { taxWithheld: -1 }, { taxWithheld: 100_000_000 }, { amount: 50000.123 }, { amount: -1 }, { amount: 100_000_000 }]) {
      expect((await patch(a, { ...body, overrideReason: "x" })).status, JSON.stringify(body)).toBe(400)
      expect((await create({ payeeName: "講師丁", ...body, overrideReason: "x" })).status, JSON.stringify(body)).toBe(400)
    }
    expect(rows()).toHaveLength(1)
    expect(rowOf(a)).toMatchObject({ amount: 50000, tax_withheld: 5000, supplementary_premium: 1055 })
    expect((await patch(a, { amount: 50000.5 })).status).toBe(200)
  })
})

describe("申報匯出用最終數字", () => {
  it("扣繳明細帶手改後的扣繳稅額；補充保費改成 0 的不列入補充保費明細", async () => {
    const a = (await create()).body.id as string
    await create({ payeeName: "講師乙" })
    await patch(a, { taxWithheld: 4000, supplementaryPremium: 0, overrideReason: "依稅局核定" })
    const withholding = (await api("get", "/tax-filing/export?type=withholding")).text
    expect(withholding).toContain('"講師甲","","","50000","4000","2026-11-20"')
    expect(withholding).toContain('"講師乙","","","50000","5000","2026-11-20"')
    const premium = (await api("get", "/tax-filing/export?type=supplementary")).text
    expect(premium).not.toContain("講師甲")
    expect(premium).toContain('"講師乙","","50000","1055","2026-11-20"')
  })
})

describe("資料庫欄位還沒套用（0213 未跑）", () => {
  it("新增、查詢照舊；手改與修改回尚未啟用", async () => {
    fake.injectError({ table: "non_employee_income", action: "select", error: { message: "column non_employee_income.calculated_tax_withheld does not exist", code: "42703" } })
    expect(await neiHasOverride()).toBe(false)
    const res = await create()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body).toMatchObject({ taxWithheld: 5000, supplementaryPremium: 1055 })
    const inserted = fake.writes.find((w) => w.table === "non_employee_income" && w.action === "insert")!.payload as Row
    expect(Object.keys(inserted).sort()).toEqual(["amount", "id_number", "income_type", "note", "pay_date", "payee_name", "supplementary_premium", "tax_withheld", "tenant_id"])
    expect((await create({ taxWithheld: 0, overrideReason: "免扣" })).body.error).toBe("migration_required")
    expect((await patch(res.body.id, { note: "x" })).body.error).toBe("migration_required")
    const body = await list()
    expect(body.editable).toBe(false)
    expect(body["non-employee-income"][0]).toMatchObject({ tax_withheld: 5000, calculated_tax_withheld: 5000 })
  })
})

describe("resolveNeiAmounts（純函式）", () => {
  const row = (over: Partial<NeiRow> = {}): NeiRow => ({ id: "x", payee_name: "講師甲", id_number: null, income_type: null, amount: 50000, tax_withheld: 5000, supplementary_premium: 1055, pay_date: null, note: null, created_at: "", calculated_tax_withheld: 5000, calculated_supplementary_premium: 1055, withhold_rate: 0.1, ...over })
  it("未達 20,000 不計補充保費；手改沒原因 → 擋；還原後不需要原因", () => {
    expect(resolveNeiAmounts(null, { amount: 19999, withholdRate: 0.1 })).toMatchObject({ ok: true, tax: 2000, premium: 0, overridden: false })
    expect(resolveNeiAmounts(row(), { taxWithheld: 1 })).toMatchObject({ ok: false, error: "override_reason_required" })
    expect(resolveNeiAmounts(row({ tax_withheld: 1, override_reason: "舊原因" }), { taxWithheld: null })).toMatchObject({ ok: true, tax: 5000, overridden: false, reason: null })
    expect(resolveNeiAmounts(row({ tax_withheld: 1, override_reason: "舊原因" }), { amount: 60000 })).toMatchObject({ ok: true, tax: 1, calcTax: 6000, premium: 1266, reason: "舊原因" })
  })
})
