import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { rejectImplausibleDates } from "../middleware/date-guard.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { leaveExpiryRouter } from "../routes/leave-expiry.js"
import { countLeaveExpiry, dueDateOf, payoutAmount, remainingOf } from "../services/annual-leave-expiry.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/** 特休到期與未休折現。⚠️ 識別碼、名稱、金額都是假值（repo 公開）。今天固定為 2026-12-27。 */
const app = express()
app.use(express.json())
app.use(rejectImplausibleDates)
app.use(leaveExpiryRouter)
app.use(periodClosedErrorHandler)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
let server: Server
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T04:00:00Z") })
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s))
  })
})
afterAll(async () => {
  vi.useRealTimers()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const id = (n: number) => `b0000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const HR = id(1)
const STAFF = id(2)
const EMP = id(3)
const TYPE = id(50)
const OLD = id(60) // 2025-11-01～2026-10-31，剩 56h
const NEXT = id(61) // 2026-11-01～2027-10-31
const api = (method: "get" | "post" | "delete", path: string, user = "u-hr") => request(server)[method](path).set("Authorization", `Bearer ${user}`)
const list = async () => (await api("get", "/leave-expiry")).body
const settle = (body: Row, balance = OLD) => api("post", `/leave-expiry/${balance}`).send({ expectedHours: 56, expectedAmount: 10500, ...body })
const adjustments = () => (fake.db.payroll_adjustments ?? []).filter((r) => r.deleted_at == null)
const bucket = (b: string) => fake.db.leave_balances!.find((r) => r.id === b)!
const live = () => (fake.db.annual_leave_settlements ?? []).filter((r) => r.cancelled_at == null)

const balance = (over: Row): Row => ({ tenant_id: TENANT_ID, employee_id: EMP, leave_type_id: TYPE, year: 2025, entitled: 80, used: 0, deferred: 0, ...over })
const person = (over: Row): Row => ({ tenant_id: TENANT_ID, role: "employee", emp_no: "X1", dept_id: null, status: "active", hire_date: "2024-11-01", terminated_at: null, ...over })

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    person({ id: HR, user_id: "u-hr", role: "hr_admin", name: "人資甲", hire_date: null }),
    person({ id: STAFF, user_id: "u-staff", name: "員工乙", hire_date: null }),
    person({ id: EMP, user_id: "u-emp", name: "員工甲" }),
  ]
  fake.db.leave_types = [{ id: TYPE, tenant_id: TENANT_ID, code: "annual", name: "特休" }]
  fake.db.leave_balances = [
    balance({ id: OLD, period_start: "2025-11-01", period_end: "2026-10-31", used: 24 }),
    balance({ id: NEXT, year: 2026, period_start: "2026-11-01", period_end: "2027-10-31" }),
    balance({ id: id(99), tenant_id: OTHER_TENANT_ID, employee_id: id(98), period_start: "2025-11-01", period_end: "2026-10-31" }),
  ]
  fake.db.salary_structures = [{ id: id(70), tenant_id: TENANT_ID, employee_id: EMP, method: "monthly", base_salary: 45000 }]
})

describe("純函式", () => {
  it("到期日：年度終結；離職日落在年度內就用離職日；離職前就結束的年度照原到期日；早於到職日的離職日不看", () => {
    const b = { period_start: "2026-01-01", period_end: "2026-12-31" }
    expect(dueDateOf(b, { hire_date: null, terminated_at: null })).toEqual({ dueDate: "2026-12-31", reason: "year_end" })
    expect(dueDateOf(b, { hire_date: "2020-01-01", terminated_at: "2026-06-30" })).toEqual({ dueDate: "2026-06-30", reason: "termination" })
    expect(dueDateOf(b, { hire_date: "2020-01-01", terminated_at: "2026-12-31" })).toEqual({ dueDate: "2026-12-31", reason: "termination" })
    expect(dueDateOf(b, { hire_date: "2020-01-01", terminated_at: "2027-03-01" })?.dueDate).toBe("2026-12-31")
    expect(dueDateOf(b, { hire_date: "2020-01-01", terminated_at: "2025-06-30" })).toBeNull()
    expect(dueDateOf(b, { hire_date: "2026-01-01", terminated_at: "2024-06-30" })?.dueDate).toBe("2026-12-31")
  })
  it("延期時數先扣；延期的部分用原年度工資；金額無條件進位", () => {
    expect(remainingOf({ entitled: 80, used: 10, deferred: 24 })).toEqual({ remaining: 94, deferred: 14 })
    expect(remainingOf({ entitled: 80, used: 40, deferred: 24 })).toEqual({ remaining: 64, deferred: 0 })
    expect(payoutAmount({ remaining: 16, deferred: 8, dailyWage: 1500, originDailyWage: 1200, hoursPerDay: 8 })).toBe(2700)
    expect(payoutAmount({ remaining: 8, deferred: 0, dailyWage: 40000 / 30, originDailyWage: null, hoursPerDay: 8 })).toBe(1334)
    expect(payoutAmount({ remaining: 24, deferred: 0, dailyWage: 1500, originDailyWage: null, hoursPerDay: 8 })).toBe(4500)
  })
})

describe("GET /leave-expiry", () => {
  it("員工 403；列已到期的、試算金額；別的租戶、還沒到期的不列", async () => {
    expect((await api("get", "/leave-expiry", "u-staff")).status).toBe(403)
    const body = await list()
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({ balanceId: OLD, dueDate: "2026-10-31", expired: true, daysLeft: -57, remainingHours: 56, dailyWage: 1500, amount: 10500, suggestedPeriod: "2026-12", canDefer: true, pendingRequests: 0 })
    expect(await countLeaveExpiry(TENANT_ID, null)).toEqual({ expired: 1, upcoming: 0 })
    expect(await countLeaveExpiry(TENANT_ID, new Set([STAFF]))).toEqual({ expired: 0, upcoming: 0 })
  })
  it("30 天內到期列為即將到期，但還不能處理", async () => {
    bucket(OLD).period_end = "2027-01-26"
    expect((await list()).items[0]).toMatchObject({ expired: false, daysLeft: 30 })
    expect((await settle({ action: "payout", payrollPeriod: "2027-01" })).body.error).toBe("not_expired")
    bucket(OLD).period_end = "2027-01-27"
    expect((await list()).items).toHaveLength(0)
  })
  it("到期後才調薪 → 用調薪前本薪；沒本薪 → 不試算也不能折現", async () => {
    fake.db.salary_adjustments = [{ id: id(71), tenant_id: TENANT_ID, employee_id: EMP, effective_date: "2026-12-01", prev_salary: 42000, new_salary: 45000, created_at: "2026-12-01T00:00:00Z" }]
    expect((await list()).items[0]).toMatchObject({ dailyWage: 1400, amount: 9800 })
    fake.db.salary_adjustments = []
    fake.db.salary_structures![0]!.base_salary = null
    expect((await list()).items[0]).toMatchObject({ amount: null, wageNote: "還沒填本薪" })
    expect((await settle({ action: "payout", payrollPeriod: "2026-12", expectedAmount: null })).body.error).toBe("wage_missing")
    expect(adjustments()).toHaveLength(0)
  })
  it("已定稿或已發薪鎖定的月份不當建議月份", async () => {
    fake.db.payslips = [{ id: id(72), tenant_id: TENANT_ID, employee_id: EMP, period: "2026-12", status: "finalized" }]
    fake.db.period_closes = [{ id: id(73), tenant_id: TENANT_ID, period: "2027-01", status: "closed" }]
    expect((await list()).items[0].suggestedPeriod).toBe("2027-02")
  })
})

describe("處理", () => {
  it("折現：建一筆課稅加減項並對應；重複按擋下；取消後兩邊都還原", async () => {
    const res = await settle({ action: "payout", payrollPeriod: "2026-12" })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(adjustments()).toHaveLength(1)
    expect(adjustments()[0]).toMatchObject({ employee_id: EMP, period: "2026-12", amount: 10500, taxable: true, label: "特休未休折現 7 日（2025-11-01～2026-10-31）" })
    expect(live()[0]!.adjustment_id).toBe(adjustments()[0]!.id)
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).body.error).toBe("already_settled")
    const after = await list()
    expect(after.items).toHaveLength(0)
    expect(after.settled[0]).toMatchObject({ action: "payout", amount: 10500, changed: false })
    expect((await api("delete", `/leave-expiry/settlements/${res.body.id}`, "u-staff")).status).toBe(403)
    expect((await api("delete", `/leave-expiry/settlements/${res.body.id}`)).status).toBe(204)
    expect(adjustments()).toHaveLength(0)
    expect((await list()).items).toHaveLength(1)
  })
  it("畫面數字過時、有簽核中的特休、月份早於到期月、已定稿、已鎖定 → 都不寫入", async () => {
    expect((await settle({ action: "payout", payrollPeriod: "2026-12", expectedAmount: 1 })).body.error).toBe("changed")
    expect((await settle({ action: "payout", payrollPeriod: "2026-09" })).body.error).toBe("invalid_period")
    fake.db.payslips = [{ id: id(72), tenant_id: TENANT_ID, employee_id: EMP, period: "2026-12", status: "finalized" }]
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).status).toBe(409)
    fake.db.period_closes = [{ id: id(73), tenant_id: TENANT_ID, period: "2027-01", status: "closed" }]
    expect((await settle({ action: "payout", payrollPeriod: "2027-01" })).body.error).toBe("period_closed")
    fake.db.leave_requests = [{ id: id(74), tenant_id: TENANT_ID, employee_id: EMP, leave_type_id: TYPE, status: "pending", deleted_at: null, start_at: "2026-10-30T01:00:00Z" }]
    expect((await settle({ action: "payout", payrollPeriod: "2027-02" })).body.error).toBe("pending_requests")
    expect(adjustments()).toHaveLength(0)
    expect(live()).toHaveLength(0)
  })
  it("折現的加減項被人在薪資頁刪掉 → 回到待處理，可以重做", async () => {
    await settle({ action: "payout", payrollPeriod: "2026-12" })
    adjustments()[0]!.deleted_at = "2026-12-27T04:00:00Z"
    expect((await list()).items).toHaveLength(1)
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).status).toBe(201)
    expect(live()).toHaveLength(1)
  })
  it("延期：加到下一年度；取消收回；已休掉就不能收回；延過的不能再延、用原年度工資折現", async () => {
    const res = await settle({ action: "defer" })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(bucket(NEXT).deferred).toBe(56)
    bucket(NEXT).used = 100
    expect((await api("delete", `/leave-expiry/settlements/${res.body.id}`)).body.error).toBe("in_use")
    expect(bucket(NEXT).deferred).toBe(56)
    expect(live()).toHaveLength(1)
    // 隔年：同一筆再到期
    bucket(NEXT).used = 0
    bucket(NEXT).period_end = "2026-12-20"
    fake.db.salary_structures![0]!.base_salary = 60000
    const [item] = (await list()).items
    expect(item).toMatchObject({ balanceId: NEXT, remainingHours: 136, deferredHours: 56, canDefer: false, amount: 7 * 1500 + 10 * 2000 })
    expect((await settle({ action: "defer", expectedHours: 136, expectedAmount: 30500 }, NEXT)).body.error).toBe("cannot_defer")
    expect((await api("delete", `/leave-expiry/settlements/${res.body.id}`)).status).toBe(204)
    expect(bucket(NEXT).deferred).toBe(0)
  })
  it("沒有下一年度 → 不能延期；離職 → 到期日是離職日、不能延期", async () => {
    fake.db.leave_balances = fake.db.leave_balances!.filter((r) => r.id !== NEXT)
    expect((await settle({ action: "defer" })).body.error).toBe("next_period_missing")
    fake.db.employees!.find((e) => e.id === EMP)!.terminated_at = "2026-09-15"
    expect((await list()).items[0]).toMatchObject({ dueDate: "2026-09-15", reason: "termination", canDefer: false })
    expect((await settle({ action: "defer" })).body.error).toBe("cannot_defer")
    expect(live()).toHaveLength(0)
  })
  it("不用折現要寫原因；處理後時數又變會提醒核對（只看折現與延期）", async () => {
    expect((await settle({ action: "dismiss" })).body.error).toBe("note_required")
    expect((await settle({ action: "dismiss", note: "上線前已休完" })).status).toBe(201)
    expect(adjustments()).toHaveLength(0)
    expect((await list()).settled[0]).toMatchObject({ action: "dismiss", note: "上線前已休完", changed: false })
  })
  it("加減項已寫入、後面的查詢才失敗 → 收回加減項；重做只付一次", async () => {
    // payslips 的第 3 次查詢＝加減項寫入之後的「剛好被定稿嗎」檢查。
    fake.injectError({ table: "payslips", action: "select", error: { message: "timeout" }, skip: 2 })
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).status).toBe(500)
    expect(fake.db.payroll_adjustments).toHaveLength(1) // 真的寫進去過
    expect(adjustments()).toHaveLength(0)
    expect(live()).toHaveLength(0)
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).status).toBe(201)
    expect(adjustments()).toHaveLength(1)
  })
  it("收回也失敗 → 紀錄留著、名單不再列出，不會付第二次", async () => {
    fake.injectError({ table: "payslips", action: "select", error: { message: "timeout" }, skip: 2 })
    fake.injectError({ table: "payroll_adjustments", action: "update", error: { message: "timeout" } })
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).status).toBe(500)
    expect(adjustments()).toHaveLength(1)
    expect((await list()).items).toHaveLength(0)
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).body.error).toBe("already_settled")
  })
  it("多人待處理：只處理指定的那一筆；別家公司的 id → 404", async () => {
    const [EMP3, OLD3, NEXT3] = [id(4), id(62), id(63)]
    fake.db.employees!.push(person({ id: EMP3, user_id: "u-3", name: "員工丙" }))
    fake.db.leave_balances!.push(
      balance({ id: OLD3, employee_id: EMP3, period_start: "2025-11-01", period_end: "2026-10-31", used: 24 }),
      balance({ id: NEXT3, employee_id: EMP3, period_start: "2026-11-01", period_end: "2027-10-31" }),
    )
    fake.db.salary_structures!.push({ id: id(75), tenant_id: TENANT_ID, employee_id: EMP3, method: "monthly", base_salary: 45000 })
    const paid = await settle({ action: "payout", payrollPeriod: "2026-12" }, OLD3)
    expect(paid.status).toBe(201)
    expect(adjustments().map((a) => a.employee_id)).toEqual([EMP3])
    expect((await list()).items.map((i: Row) => i.balanceId)).toEqual([OLD])
    await api("delete", `/leave-expiry/settlements/${paid.body.id}`)
    // 金額不同也能處理第二位
    fake.db.salary_structures!.at(-1)!.base_salary = 60000
    expect((await settle({ action: "payout", payrollPeriod: "2026-12", expectedAmount: 14000 }, OLD3)).status).toBe(201)
    await api("delete", `/leave-expiry/settlements/${live()[0]!.id}`)
    expect((await settle({ action: "defer" }, OLD3)).status).toBe(201)
    expect([bucket(NEXT).deferred, bucket(NEXT3).deferred]).toEqual([0, 56])
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" }, id(99))).status).toBe(404)
    expect(adjustments()).toHaveLength(0)
  })
  it("下一年度已處理過或也到期 → 不能延過去", async () => {
    bucket(NEXT).period_end = "2026-12-20"
    expect((await list()).items.find((i: Row) => i.balanceId === OLD).canDefer).toBe(false)
    expect((await settle({ action: "defer" })).body.error).toBe("cannot_defer")
    expect(bucket(NEXT).deferred).toBe(0)
  })
  it("離職日＝年度終結日 → 不能延期；沒本薪 → 不能延期", async () => {
    fake.db.employees!.find((e) => e.id === EMP)!.terminated_at = "2026-10-31"
    expect((await settle({ action: "defer" })).body.error).toBe("cannot_defer")
    fake.db.employees!.find((e) => e.id === EMP)!.terminated_at = null
    fake.db.salary_structures![0]!.base_salary = null
    expect((await settle({ action: "defer", expectedAmount: null })).body.error).toBe("cannot_defer")
  })
  it("下一年度已手動填延期 → 不能折現或延期，只能標不用折現", async () => {
    bucket(NEXT).deferred = 56
    expect((await list()).items[0].blockedReason).toContain("56 小時")
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).body.error).toBe("manual_deferred")
    expect((await settle({ action: "defer" })).body.error).toBe("manual_deferred")
    expect((await settle({ action: "dismiss", note: "已延到下一年度" })).status).toBe(201)
  })
  it("到期後調薪沒有原本薪 → 用到期前最近一筆新本薪；都沒有就提醒核對", async () => {
    const adj = (n: number, effective_date: string, new_salary: number): Row => ({ id: id(n), tenant_id: TENANT_ID, employee_id: EMP, effective_date, prev_salary: null, new_salary, created_at: "2026-01-01T00:00:00Z" })
    fake.db.salary_adjustments = [adj(80, "2026-12-01", 60000)]
    expect((await list()).items[0].wageNote).toContain("請核對")
    fake.db.salary_adjustments.push(adj(81, "2026-01-01", 45000))
    fake.db.salary_structures![0]!.base_salary = 60000
    expect((await list()).items[0]).toMatchObject({ dailyWage: 1500, wageNote: "本薪 45,000 ÷ 30；依 2026-01-01 的調薪紀錄推算，請核對" })
  })
  it("薪資頁改了折現金額、手動改了延期時數 → 提醒核對；延期被改成 0 仍可取消；月份太遠擋下", async () => {
    expect((await settle({ action: "payout", payrollPeriod: "2206-12" })).body.error).toBe("invalid_period")
    const paid = await settle({ action: "payout", payrollPeriod: "2026-12" })
    adjustments()[0]!.amount = 1
    expect((await list()).settled[0].changed).toBe(true)
    await api("delete", `/leave-expiry/settlements/${paid.body.id}`)
    const deferred = await settle({ action: "defer" })
    expect((await list()).settled[0].changed).toBe(false)
    bucket(NEXT).deferred = 0
    expect((await list()).settled[0].changed).toBe(true)
    expect((await api("delete", `/leave-expiry/settlements/${deferred.body.id}`)).status).toBe(204)
    expect(bucket(NEXT).deferred).toBe(0)
  })
  it("寫薪資時失敗 → 佔位作廢，可以重試", async () => {
    fake.injectError({ table: "payroll_adjustments", action: "insert", error: { message: "db down" } })
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).status).toBe(500)
    expect(live()).toHaveLength(0)
    expect((await list()).items).toHaveLength(1)
  })
})

it("內容裡有民國年日期 → 400 並說明怎麼改；備註文字不受影響", async () => {
  const res = await settle({ action: "dismiss", note: "x", nested: { hireDate: "0115-11-02" } })
  expect(res.status).toBe(400)
  expect(res.body).toEqual({ error: "implausible_date", message: "日期 0115-11-02 看起來填成民國年了，請改成西元 2026-11-02" })
  expect((await settle({ action: "dismiss", note: "0115-11-02 起算錯誤" })).status).toBe(201)
})
