import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/** 三節獎金發放與名單（2026-12-28）：全成全敗、離職與空金額擋下、老闆才能發、重複準備。純測試，不連 DB；資料全是假的。 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { festivalBonusesRouter } from "../routes/festival-bonuses.js"
import { isInactiveOn } from "../services/festival-bonus-pay.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json(), festivalBonusesRouter)
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err.message })
})
const id = (n: number) => `b2000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const [HR, BOSS, A, B, LEFT] = [id(1), id(2), id(3), id(4), id(5)]
const FEST = { festival: "mid_autumn", year: 2026 }
const as = (user: string, r: request.Test) => r.set("Authorization", `Bearer ${user}`)
const pay = (user: string, body: object = {}) => as(user, request(app).post("/festival-bonuses/pay")).send({ ...FEST, paidOn: "2026-09-25", ...body })
const prepare = (body: object = {}) => as("u-hr", request(app).post("/festival-bonuses/prepare")).send({ ...FEST, referenceDate: "2026-09-25", ...body })
const emp = (eid: string, user: string | null, role: string, name: string, over: Row = {}): Row => ({
  id: eid, tenant_id: TENANT_ID, user_id: user, role, status: "active", name, emp_no: null, hire_date: "2020-01-01", terminated_at: null, ...over,
})
const draft = (n: number, eid: string, amount: string | null, over: Row = {}): Row => ({
  id: id(n), tenant_id: TENANT_ID, employee_id: eid, ...FEST, reference_date: "2026-09-25", suggested_amount: "10000", prorate_months: 12,
  final_amount: amount, final_amount_edited: false, status: "draft", paid_on: null, note: null, ...over,
})
const statusOf = (n: number) => fake.db.festival_bonuses.find((r) => r.id === id(n))?.status
const noFunction = () => {
  fake.rpcHandlers.pay_festival_bonuses = () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function" } }) as never
}

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: BOSS } } }]
  fake.db.employees = [
    emp(HR, "u-hr", "hr_admin", "測試人資"),
    emp(BOSS, "u-boss", "employee", "測試老闆"),
    emp(A, "u-a", "employee", "假員工甲"),
    emp(B, null, "employee", "假員工乙"),
    emp(LEFT, null, "employee", "假離職員工", { status: "terminated", terminated_at: "2026-08-31" }),
  ]
  fake.db.salary_structures = []
  fake.db.salary_raises = []
  fake.db.festival_bonuses = [draft(11, A, "10000"), draft(12, B, "8000")]
  fake.uniques.festival_bonuses = [["tenant_id", "employee_id", "festival", "year"]]
  noFunction()
})

describe("誰能發放", () => {
  it("有設定老闆：HR 403 且一筆沒發；老闆（不是 HR 角色）看得到也能發；一般員工看不到", async () => {
    const res = await pay("u-hr")
    expect([res.status, res.body.error]).toEqual([403, "boss_only"])
    expect(statusOf(11)).toBe("draft")
    const list = (user: string) => as(user, request(app).get("/festival-bonuses?festival=mid_autumn&year=2026"))
    expect((await list("u-hr")).body.canPay).toBe(false)
    expect((await list("u-boss")).body.canPay).toBe(true)
    expect((await list("u-a")).status).toBe(403)
    expect((await pay("u-boss")).body.paid).toBe(2)
  })

  it("沒有設定老闆：維持 HR 可發", async () => {
    fake.db.tenants[0]!.features = {}
    expect((await pay("u-hr")).body.paid).toBe(2)
  })
})

describe("發放", () => {
  it("DB 函式：整批交給它，人數以實際回傳的列為準", async () => {
    let args: Record<string, unknown> = {}
    fake.rpcHandlers.pay_festival_bonuses = ((a: Record<string, unknown>) => {
      args = a
      return { data: [id(11)], error: null }
    }) as never
    const res = await pay("u-boss")
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.paid).toBe(1)
    expect(args).toMatchObject({ p_tenant_id: TENANT_ID, p_paid_on: "2026-09-25", p_actor_emp_id: BOSS, p_rows: [{ id: id(11), final_amount: 10000 }, { id: id(12), final_amount: 8000 }] })
  })

  it("金額空白或 0：擋下並列姓名、一筆都不發；確認跳過後只發其他人，不會用 0 凍結", async () => {
    fake.db.festival_bonuses = [draft(11, A, "10000"), draft(12, B, null)]
    const res = await pay("u-boss")
    expect([res.status, res.body.error]).toEqual([409, "empty_amounts"])
    expect(res.body.message).toContain("假員工乙")
    expect(statusOf(11)).toBe("draft")
    const ok = await pay("u-boss", { skipEmpty: true })
    expect(ok.body).toMatchObject({ paid: 1, skippedEmpty: [{ name: "假員工乙" }] })
    expect(fake.db.festival_bonuses.find((r) => r.id === id(12))).toMatchObject({ status: "draft", final_amount: null })
  })

  it("已離職：不發並列出；明確勾選才發", async () => {
    fake.db.festival_bonuses.push(draft(13, LEFT, "5000"))
    const res = await pay("u-boss")
    expect(res.body).toMatchObject({ paid: 2, skippedInactive: [{ employeeId: LEFT, name: "假離職員工" }] })
    expect(statusOf(13)).toBe("draft")
    expect((await pay("u-boss")).body.error).toBe("nothing_to_pay")
    expect((await pay("u-boss", { includeInactive: [LEFT] })).body.paid).toBe(1)
    expect(statusOf(13)).toBe("paid")
  })

  it("同一人兩筆：擋下，不會重複付", async () => {
    fake.db.festival_bonuses.push(draft(14, A, "10000", { status: "paid" }))
    const res = await pay("u-boss")
    expect([res.status, res.body.error]).toEqual([409, "duplicate_rows"])
    expect(statusOf(11)).toBe("draft")
  })

  it("函式未套用、逐列更新中途失敗：回報哪些已發、哪些沒發，並留稽核", async () => {
    fake.db.audit_log = []
    fake.injectError({ table: "festival_bonuses", action: "update", error: { message: "假的中斷" }, skip: 1 })
    const res = await pay("u-boss")
    expect([res.status, res.body.error]).toEqual([409, "partial_paid"])
    expect(res.body.paidEmployees).toEqual([{ employeeId: A, name: "假員工甲" }])
    expect(res.body.unpaidEmployees).toEqual([{ employeeId: B, name: "假員工乙" }])
    expect([statusOf(11), statusOf(12)]).toEqual(["paid", "draft"])
  })

  it("離職日當天仍算在職；離職日早於到職日是上一段任職", () => {
    const p = { id: A, name: null, status: "active", hire_date: "2020-01-01", terminated_at: "2026-09-25" }
    expect(isInactiveOn(p, "2026-09-25")).toBe(false)
    expect(isInactiveOn(p, "2026-09-26")).toBe(true)
    expect(isInactiveOn({ ...p, hire_date: "2026-09-26" }, "2026-10-01")).toBe(false)
  })
})

describe("準備名單", () => {
  beforeEach(() => {
    fake.db.festival_bonuses = []
    fake.db.employees = fake.db.employees.filter((e) => e.id === HR || e.id === A)
  })
  const rowOf = (eid: string) => fake.db.festival_bonuses.filter((r) => r.employee_id === eid && r.year === 2026)

  it("重複按、同時按都不會重複建列", async () => {
    const [x, y] = await Promise.all([prepare({ baseAmount: 6000 }), prepare({ baseAmount: 6000 })])
    expect([x.status, y.status]).toEqual([200, 200])
    await prepare({ baseAmount: 6000 })
    expect(rowOf(A)).toHaveLength(1)
    expect(rowOf(HR)).toHaveLength(1)
  })

  it("手動改成剛好等於建議值也算改過，重新產生不覆蓋；清空後會重新帶", async () => {
    fake.db.festival_bonuses = [draft(11, A, "10000")]
    const patch = (finalAmount: number | null) => as("u-hr", request(app).patch(`/festival-bonuses/${id(11)}`)).send({ finalAmount })
    await patch(10000)
    await prepare({ baseAmount: 6000 })
    expect(rowOf(A)[0]!.final_amount_edited).toBe(true)
    expect(Number(rowOf(A)[0]!.final_amount)).toBe(10000)
    await patch(null)
    await prepare({ baseAmount: 6000 })
    expect(Number(rowOf(A)[0]!.final_amount)).toBe(6000)
  })

  it("去年發放額只取已發放的列", async () => {
    fake.db.festival_bonuses = [draft(21, A, "7777", { year: 2025 }), draft(22, HR, "3000", { year: 2025, status: "paid" })]
    const res = await prepare({ basis: "last_year", baseAmount: 1000 })
    const of = (eid: string) => res.body.bonuses.find((b: { employee_id: string }) => b.employee_id === eid)
    expect(of(A)).toMatchObject({ suggested_amount: 1000, last_year_amount: null })
    expect(of(HR)).toMatchObject({ suggested_amount: 3000, last_year_amount: 3000 })
  })
})
