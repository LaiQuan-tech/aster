import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { rejectImplausibleDates } from "../middleware/date-guard.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { leaveExpiryRouter } from "../routes/leave-expiry.js"
import { overtimeBaseAllowanceTotal, parseRuleConfig } from "@hr/rules"
import { setPageSizeForTests } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { loadFixedAllowancesByEmployee } from "../services/fixed-allowances.js"
import { effectiveSalaryRowFor } from "../services/salary-raises.js"
import { BELOW_STATUTORY_WARNING, countLeaveExpiry, dailyWageOf, dueDateOf, loadWageSource, payoutAmount, remainingOf, settlementsHaveOverride } from "../services/annual-leave-expiry.js"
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
const api = (method: "get" | "post" | "delete" | "patch", path: string, user = "u-hr") => request(server)[method](path).set("Authorization", `Bearer ${user}`)
const list = async () => (await api("get", "/leave-expiry")).body
const settle = (body: Row, balance = OLD) => api("post", `/leave-expiry/${balance}`).send({ expectedHours: 56, expectedAmount: 10500, ...body })
const adjustments = () => (fake.db.payroll_adjustments ?? []).filter((r) => r.deleted_at == null)
const bucket = (b: string) => fake.db.leave_balances!.find((r) => r.id === b)!
const live = () => (fake.db.annual_leave_settlements ?? []).filter((r) => r.cancelled_at == null)

const balance = (over: Row): Row => ({ tenant_id: TENANT_ID, employee_id: EMP, leave_type_id: TYPE, year: 2025, entitled: 80, used: 0, deferred: 0, ...over })
const person = (over: Row): Row => ({ tenant_id: TENANT_ID, role: "employee", emp_no: "X1", dept_id: null, status: "active", hire_date: "2024-11-01", terminated_at: null, ...over })

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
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

describe("一日工資批次讀取（2026-12-28）", () => {
  const RULES = parseRuleConfig({ attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] }, overtime: { rules: [{ when: "weekday_ot", multiplier: 1.34 }] }, night: { window: { from: "22:00", to: "06:00" }, multiplier: 0.2 }, payroll: { method: "monthly", dailyRegularHours: 8 } })
  const num = (v: unknown) => Number(v ?? 0) || 0
  const SALARY_RAISE_TABLE = "salary_raises"
  /** 改批次之前的逐筆算法（commit 7439b769 的 dailyWageAt 原樣搬來當對照）。 */
  async function dailyWageAt(tenantId: string, employeeId: string, date: string, hoursPerDay: number, rules: typeof RULES): Promise<{ wage: number | null; note: string }> {
    const period = date.slice(0, 7)
    const row = await effectiveSalaryRowFor(tenantId, employeeId, period, rules)
    if (!row) return { wage: null, note: "還沒有薪資資料" }
    const fmt = (n: number) => n.toLocaleString("zh-TW", { maximumFractionDigits: 2 })

    // 到期後才生效的調薪不算。先找到期日之後第一筆調薪的「原本薪」，沒有就用到期日以前最近一筆的「新本薪」。
    const { data, error } = await supabaseAdmin
      .from("salary_adjustments")
      .select("effective_date, prev_salary, new_salary")
      .eq("tenant_id", tenantId)
      .eq("employee_id", employeeId)
      .order("effective_date", { ascending: true })
      .order("created_at", { ascending: true })
    if (error) throw new Error(`leave-expiry (salary_adjustments): ${error.message}`)
    const history = (data ?? []) as Array<{ effective_date: string; prev_salary: unknown; new_salary: unknown }>
    const after = history.find((h) => h.effective_date > date)
    const before = history.filter((h) => h.effective_date <= date).at(-1)
    const past = after ? num(after.prev_salary) || num(before?.new_salary) : 0
    const check = !after || num(after.prev_salary) > 0 ? "" : past > 0 ? `；依 ${before!.effective_date} 的調薪紀錄推算，請核對` : "；到期後有調薪，這裡用的是現在的薪資，請核對"

    if (row.method === "hourly") {
      const hourly = num(row.hourly_wage)
      return hourly > 0
        ? { wage: hourly * hoursPerDay, note: `時薪 ${fmt(hourly)} × ${hoursPerDay} 小時${after ? "；到期後有調薪，這裡用的是現在的時薪，請核對" : ""}` }
        : { wage: null, note: "還沒填時薪" }
    }
    if (row.method === "by_attendance_days") {
      const daily = num(row.daily_wage)
      return daily > 0 ? { wage: daily, note: `日薪 ${fmt(daily)}${after ? "；到期後有調薪，這裡用的是現在的日薪，請核對" : ""}` } : { wage: null, note: "還沒填日薪" }
    }
    let base = past > 0 ? past : num(row.base_salary)
    // 調薪中（還沒按完成）整個月都套新本薪；生效日在到期日之後就用舊本薪，和完成後算出來的一樣。
    const raise = row.salary_raise
    if (past <= 0 && raise && raise.mode !== "revert" && raise.prev_base > 0) {
      const { data: raiseRow, error: raiseErr } = await supabaseAdmin.from(SALARY_RAISE_TABLE).select("effective_on").eq("tenant_id", tenantId).eq("id", raise.raise_id).maybeSingle()
      if (raiseErr) throw new Error(`leave-expiry (salary_raises): ${raiseErr.message}`)
      if (((raiseRow as { effective_on: string | null } | null)?.effective_on ?? "") > date) base = raise.prev_base
    }
    if (base <= 0) return { wage: null, note: "還沒填本薪" }
    const allowances = overtimeBaseAllowanceTotal((await loadFixedAllowancesByEmployee(tenantId, period, [employeeId])).get(employeeId) ?? [])
    return {
      wage: (base + allowances) / 30,
      note: (allowances > 0 ? `（本薪 ${fmt(base)} ＋ 固定津貼 ${fmt(allowances)}）÷ 30` : `本薪 ${fmt(base)} ÷ 30`) + check,
    }
  }
  const people = Array.from({ length: 24 }, (_, i) => id(200 + i))
  beforeEach(() => {
    fake.db.salary_structures = people.slice(1).map((e, i) => ({ id: id(300 + i), tenant_id: TENANT_ID, employee_id: e, ...(i % 6 === 0 ? { method: "hourly", hourly_wage: "200" } : { method: "monthly", base_salary: String(40000 + i * 1000) }) }))
    fake.db.salary_adjustments = people.flatMap((e, i) => (i % 3 === 0 ? [] : [
      { id: id(400 + i), tenant_id: TENANT_ID, employee_id: e, effective_date: "2026-03-01", prev_salary: 30000 + i, new_salary: 35000 + i, created_at: "2026-03-01T00:00:00Z" },
      ...(i % 3 === 1 ? [{ id: id(450 + i), tenant_id: TENANT_ID, employee_id: e, effective_date: "2026-11-15", prev_salary: 35000 + i, new_salary: 39000 + i, created_at: "2026-11-15T00:00:00Z" }] : []),
    ]))
    fake.db.salary_raises = people.filter((_, i) => i % 4 === 0).map((e, i) => ({ id: id(500 + i), tenant_id: TENANT_ID, employee_id: e, status: "pending", effective_on: "2026-10-20", start_period: "2026-10", new_base_salary: "60000", created_at: "2026-10-01T00:00:00Z" }))
    fake.db.employee_fixed_allowances = people.filter((_, i) => i % 2 === 0).map((e, i) => ({ id: id(600 + i), tenant_id: TENANT_ID, employee_id: e, name: "職務津貼", amount: "3000", insurable: false, tax_type: "taxable", overtime_base: i % 3 !== 0, effective_from: "2026-10-01", effective_to: i % 2 === 0 ? "2026-10-31" : null, note: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z", deleted_at: null }))
  })
  it("各種身分（時薪、調薪前後、調薪中、固定津貼起訖）× 三個到期月份：金額和逐筆算完全相同", async () => {
    const targets = people.flatMap((employeeId) => ["2026-02-28", "2026-10-15", "2026-10-31", "2026-11-30"].map((date) => ({ employeeId, date })))
    const source = await loadWageSource(TENANT_ID, targets)
    const got = targets.map((t) => dailyWageOf(source, t.employeeId, t.date, 8, RULES))
    const want = []
    for (const t of targets) want.push(await dailyWageAt(TENANT_ID, t.employeeId, t.date, 8, RULES))
    expect(got).toEqual(want)
    expect(new Set(got.map((g) => g.wage)).size).toBeGreaterThan(20)
    expect(got.slice(0, 4).map((g) => g.wage)).toEqual([null, null, null, null])
  })
  it("查詢次數不隨人數增加", async () => {
    const count = async (n: number) => {
      const before = fake.reads.length
      await loadWageSource(TENANT_ID, people.slice(0, n).map((employeeId) => ({ employeeId, date: "2026-10-31" })))
      return fake.reads.length - before
    }
    await count(1)
    const one = await count(1)
    expect(one).toBeGreaterThan(0)
    expect(await count(24)).toBe(one)
  })
  it("簽核中的特休與已定稿薪資單超過一頁也不漏", async () => {
    fake.db.leave_requests = Array.from({ length: 7 }, (_, i) => ({ id: id(700 + i), tenant_id: TENANT_ID, employee_id: i === 6 ? EMP : STAFF, leave_type_id: TYPE, status: "pending", deleted_at: null, start_at: "2026-10-30T01:00:00Z" }))
    fake.db.payslips = Array.from({ length: 7 }, (_, i) => ({ id: id(720 + i), tenant_id: TENANT_ID, employee_id: i === 6 ? EMP : id(800 + i), period: "2026-12", status: "finalized" }))
    fake.limits.maxRows = 3
    setPageSizeForTests(3)
    try {
      expect((await list()).items[0]).toMatchObject({ pendingRequests: 1, suggestedPeriod: "2027-01" })
    } finally {
      setPageSizeForTests()
    }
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

describe("人工修改折現金額（sql/0212）", () => {
  const [EMP3, OLD3] = [id(4), id(62)]
  const amend = (sid: string, body: Row, user = "u-hr") => api("patch", `/leave-expiry/settlements/${sid}`, user).send(body)
  const settlementOf = (balanceId: string) => live().find((r) => r.balance_id === balanceId)!
  /** 第二位員工：同樣剩 56 小時、本薪 45,000（系統試算 10,500）。 */
  const addSecondEmployee = () => {
    fake.db.employees!.push(person({ id: EMP3, user_id: "u-3", name: "員工丙" }))
    fake.db.leave_balances!.push(balance({ id: OLD3, employee_id: EMP3, period_start: "2025-11-01", period_end: "2026-10-31", used: 24 }))
    fake.db.salary_structures!.push({ id: id(75), tenant_id: TENANT_ID, employee_id: EMP3, method: "monthly", base_salary: 45000 })
  }

  it("多人待處理：只改指定那一筆；必填原因；系統數字與手改數字都留著；重試不重複發放；之後調薪不會蓋掉", async () => {
    addSecondEmployee()
    // 沒寫原因 → 擋下，什麼都不寫
    expect((await settle({ action: "payout", payrollPeriod: "2026-12", overrideAmount: 12000 }, OLD3)).body.error).toBe("override_reason_required")
    expect(adjustments()).toHaveLength(0)
    expect(live()).toHaveLength(0)
    const res = await settle({ action: "payout", payrollPeriod: "2026-12", overrideAmount: 12000, overrideReason: "勞資協議加發" }, OLD3)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(adjustments()).toHaveLength(1)
    expect(adjustments()[0]).toMatchObject({ employee_id: EMP3, amount: 12000, note: "人工調整金額（系統試算 10,500 元）：勞資協議加發" })
    expect(settlementOf(OLD3)).toMatchObject({ employee_id: EMP3, amount: 12000, calculated_amount: 10500, override_reason: "勞資協議加發", overridden_by_emp_id: HR })
    // 重試（同一筆再送一次）→ 擋下，薪資裡仍只有一筆
    expect((await settle({ action: "payout", payrollPeriod: "2026-12", overrideAmount: 12000, overrideReason: "勞資協議加發" }, OLD3)).body.error).toBe("already_settled")
    expect(adjustments()).toHaveLength(1)
    // 另一位還在待處理、金額仍是系統試算
    let body = await list()
    expect(body.items.map((i: Row) => [i.balanceId, i.amount])).toEqual([[OLD, 10500]])
    expect(body.settled).toHaveLength(1)
    expect(body.settled[0]).toMatchObject({ employeeId: EMP3, amount: 12000, calculatedAmount: 10500, overrideReason: "勞資協議加發", belowCalculated: false, canEditAmount: true, changed: false })
    // 之後調薪（系統若重算會是別的數字）→ 已處理的手改金額與當時的系統數字都不變
    fake.db.salary_structures!.at(-1)!.base_salary = 90000
    body = await list()
    expect(body.settled[0]).toMatchObject({ amount: 12000, calculatedAmount: 10500, changed: false })
    expect(adjustments()[0]!.amount).toBe(12000)
    // 另一位照系統金額處理：不需要原因，也不算手改
    expect((await settle({ action: "payout", payrollPeriod: "2026-12" })).status).toBe(201)
    expect(settlementOf(OLD)).toMatchObject({ amount: 10500, calculated_amount: 10500, override_reason: null })
    expect(adjustments().map((a) => [a.employee_id, a.amount]).sort()).toEqual([[EMP, 10500], [EMP3, 12000]].sort())
  })

  it("填的金額和系統試算一樣 → 不算手改、不用原因；低於系統試算 → 可以存，但回提醒", async () => {
    expect((await settle({ action: "payout", payrollPeriod: "2026-12", overrideAmount: 10500 })).status).toBe(201)
    expect(settlementOf(OLD)).toMatchObject({ amount: 10500, override_reason: null })
    await api("delete", `/leave-expiry/settlements/${settlementOf(OLD).id}`)
    const low = await settle({ action: "payout", payrollPeriod: "2026-12", overrideAmount: 9000, overrideReason: "已另外付過一部分" })
    expect(low.status).toBe(201)
    expect(low.body.warnings).toContain(BELOW_STATUTORY_WARNING)
    expect((await list()).settled[0]).toMatchObject({ amount: 9000, calculatedAmount: 10500, belowCalculated: true })
  })

  it("沒有薪資資料：不填金額擋下；人工填金額＋原因可以折現（多人時只動那一筆）", async () => {
    addSecondEmployee()
    fake.db.salary_structures!.at(-1)!.base_salary = null
    expect((await list()).items.find((i: Row) => i.balanceId === OLD3)).toMatchObject({ amount: null })
    expect((await settle({ action: "payout", payrollPeriod: "2026-12", expectedAmount: null }, OLD3)).body.error).toBe("wage_missing")
    expect((await settle({ action: "payout", payrollPeriod: "2026-12", expectedAmount: null, overrideAmount: 8000 }, OLD3)).body.error).toBe("override_reason_required")
    const res = await settle({ action: "payout", payrollPeriod: "2026-12", expectedAmount: null, overrideAmount: 8000, overrideReason: "薪資資料尚未建檔，依合約日薪計" }, OLD3)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(adjustments().map((a) => [a.employee_id, a.amount])).toEqual([[EMP3, 8000]])
    expect(settlementOf(OLD3)).toMatchObject({ amount: 8000, calculated_amount: null, override_reason: "薪資資料尚未建檔，依合約日薪計" })
    const body = await list()
    expect(body.settled[0]).toMatchObject({ amount: 8000, calculatedAmount: null, belowCalculated: false })
    expect(body.items.map((i: Row) => i.balanceId)).toEqual([OLD])
    // 系統沒算出數字 → 沒得還原
    expect((await amend(res.body.id, { amount: null })).body.error).toBe("no_calculated_amount")
  })

  it("處理後再改金額：薪資加減項一起改、系統數字保留；可還原；員工 403；只動指定那一筆", async () => {
    addSecondEmployee()
    const mine = await settle({ action: "payout", payrollPeriod: "2026-12" })
    const other = await settle({ action: "payout", payrollPeriod: "2026-12" }, OLD3)
    const amountOf = (emp: string) => adjustments().find((a) => a.employee_id === emp)!.amount
    expect((await amend(mine.body.id, { amount: 9000, reason: "x" }, "u-staff")).status).toBe(403)
    expect((await amend(mine.body.id, { amount: 9000 })).body.error).toBe("override_reason_required")
    const res = await amend(mine.body.id, { amount: 9000, reason: "已先預付 1,500" })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ amount: 9000, calculatedAmount: 10500, warnings: [BELOW_STATUTORY_WARNING] })
    expect([amountOf(EMP), amountOf(EMP3)]).toEqual([9000, 10500])
    expect(settlementOf(OLD)).toMatchObject({ amount: 9000, calculated_amount: 10500, override_reason: "已先預付 1,500", overridden_by_emp_id: HR })
    expect(settlementOf(OLD3)).toMatchObject({ amount: 10500, id: other.body.id })
    expect((await list()).settled.find((r: Row) => r.id === mine.body.id)).toMatchObject({ amount: 9000, calculatedAmount: 10500, belowCalculated: true, changed: false })
    // 一鍵還原
    const back = await amend(mine.body.id, { amount: null })
    expect(back.body).toMatchObject({ amount: 10500, warnings: [] })
    expect(amountOf(EMP)).toBe(10500)
    expect(settlementOf(OLD)).toMatchObject({ amount: 10500, calculated_amount: 10500, override_reason: null })
    expect(adjustments()).toHaveLength(2)
  })

  it("薪資單已定稿、該月已發薪鎖定 → 不能改金額，數字不動", async () => {
    const paid = await settle({ action: "payout", payrollPeriod: "2026-12" })
    fake.db.payslips = [{ id: id(72), tenant_id: TENANT_ID, employee_id: EMP, period: "2026-12", status: "finalized" }]
    const res = await amend(paid.body.id, { amount: 9000, reason: "想改" })
    expect([res.status, res.body.error]).toEqual([409, "payslip_finalized"])
    fake.db.payslips = []
    fake.db.period_closes = [{ id: id(73), tenant_id: TENANT_ID, period: "2026-12", status: "closed" }]
    const locked = await amend(paid.body.id, { amount: 9000, reason: "想改" })
    expect([locked.status, locked.body.error]).toEqual([409, "period_closed"])
    expect(adjustments()[0]!.amount).toBe(10500)
    expect(live()[0]).toMatchObject({ amount: 10500 })
    // 不是折現的紀錄不能改金額
    fake.db.period_closes = []
    await api("delete", `/leave-expiry/settlements/${paid.body.id}`)
    const dismissed = await settle({ action: "dismiss", note: "已另外付過" })
    expect((await amend(dismissed.body.id, { amount: 9000, reason: "想改" })).body.error).toBe("not_payout")
  })

  it("金額格式：0、0.00、負數、超過兩位小數、超過上限 → 400，不寫入；兩位小數可以", async () => {
    for (const overrideAmount of [0, 0.001, -5, 9000.555, 100_000_000]) {
      expect((await settle({ action: "payout", payrollPeriod: "2026-12", overrideAmount, overrideReason: "x" })).status, String(overrideAmount)).toBe(400)
    }
    expect(live()).toHaveLength(0)
    expect(adjustments()).toHaveLength(0)
    const paid = await settle({ action: "payout", payrollPeriod: "2026-12", overrideAmount: 9000.55, overrideReason: "含零頭" })
    expect(paid.status, JSON.stringify(paid.body)).toBe(201)
    for (const amount of [0, 0.004, -1, 1.234, 100_000_000]) expect((await amend(paid.body.id, { amount, reason: "x" })).status, String(amount)).toBe(400)
    expect(adjustments()[0]!.amount).toBe(9000.55)
  })

  it("改金額的同時薪資單剛好被定稿 → 加減項回復成改之前讀到的現值（不是折現紀錄上的數字）", async () => {
    const paid = await settle({ action: "payout", payrollPeriod: "2026-12", note: "原備註" })
    // 薪資頁另外把這筆改成 7,777：和折現紀錄上的 10,500 已經不一樣
    Object.assign(adjustments()[0]!, { amount: 7777, note: "薪資頁改過" })
    // 加減項一被寫入，薪資單就定稿（模擬兩件事同時發生）
    fake.checks.payroll_adjustments = () => {
      if (!(fake.db.payslips ?? []).length) fake.db.payslips = [{ id: id(72), tenant_id: TENANT_ID, employee_id: EMP, period: "2026-12", status: "finalized" }]
      return null
    }
    const res = await amend(paid.body.id, { amount: 9000, reason: "想改" })
    expect([res.status, res.body.error]).toEqual([409, "payslip_finalized"])
    expect(fake.writes.some((w) => w.table === "payroll_adjustments" && w.action === "update" && (w.payload as Row).amount === 9000)).toBe(true)
    expect(adjustments()[0]).toMatchObject({ amount: 7777, note: "薪資頁改過" })
    expect(live()[0]).toMatchObject({ amount: 10500, override_reason: null })
  })

  it("資料庫欄位還沒套用（0212 未跑）：照系統金額折現照常、清單照常；改金額回尚未啟用", async () => {
    fake.injectError({ table: "annual_leave_settlements", action: "select", error: { message: "column annual_leave_settlements.calculated_amount does not exist", code: "42703" } })
    expect(await settlementsHaveOverride()).toBe(false)
    expect((await settle({ action: "payout", payrollPeriod: "2026-12", overrideAmount: 12000, overrideReason: "加發" })).body.error).toBe("migration_required")
    expect(live()).toHaveLength(0)
    const res = await settle({ action: "payout", payrollPeriod: "2026-12" })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const inserted = fake.writes.find((w) => w.table === "annual_leave_settlements" && w.action === "insert")!.payload as Row
    expect(Object.keys(inserted)).not.toContain("calculated_amount")
    expect(Object.keys(inserted)).not.toContain("override_reason")
    expect((await list()).settled[0]).toMatchObject({ amount: 10500, calculatedAmount: 10500, overrideReason: null, canEditAmount: false })
    expect((await amend(res.body.id, { amount: 9000, reason: "想改" })).body.error).toBe("migration_required")
    expect(adjustments()[0]!.amount).toBe(10500)
  })
})

it("內容裡有民國年日期 → 400 並說明怎麼改；備註文字不受影響", async () => {
  const res = await settle({ action: "dismiss", note: "x", nested: { hireDate: "0115-11-02" } })
  expect(res.status).toBe(400)
  expect(res.body).toEqual({ error: "implausible_date", message: "日期 0115-11-02 看起來填成民國年了，請改成西元 2026-11-02" })
  expect((await settle({ action: "dismiss", note: "0115-11-02 起算錯誤" })).status).toBe(201)
})
