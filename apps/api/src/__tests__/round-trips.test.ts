import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成「一波一波放行」的記憶體版（helpers/round-trips.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/round-trips.js")).tripCountingModule())

import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { runWithRequestContext } from "../lib/request-context.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { employeesRouter } from "../routes/employees.js"
import { meRouter } from "../routes/me.js"
import { payrollPeriodsRouter } from "../routes/payroll-periods.js"
import { projectsRouter } from "../routes/projects.js"
import { punchRouter } from "../routes/punch.js"
import { loadEngineDays } from "../services/payroll-days.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"
import { dumpTrips, trips } from "./helpers/round-trips.js"

/**
 * 讀取並行化（2026-12-26 效能）：每支端點要等幾趟 DB 往返，以及並行後回應內容、錯誤優先序、權限都不變。
 * 趟數量的是暖機後（schema-compat 探測、租戶時區已快取）。⚠️ 識別碼、名稱、金額都是明顯的假值。
 */

const app = express()
app.use(express.json())
app.use((_req, _res, next) => runWithRequestContext({}, () => next()))
app.use(meRouter, punchRouter, employeesRouter, projectsRouter, payrollPeriodsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const id = (prefix: string, n: number) => `${prefix}000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const E = { staff: id("e1", 1), mgr: id("e1", 2), boss: id("e1", 3), hr: id("e1", 4), acc: id("e1", 5), pt: id("e1", 6), left: id("e1", 7) }
const U = { staff: "u-staff", mgr: "u-mgr", boss: "u-boss", hr: "u-hr", acc: "u-acc", pt: "u-pt", left: "u-left" }
const DEPT = id("d1", 1)
const SHIFT = id("f1", 1)
const COMPANY = id("c1", 1)
const PROJECT = id("a1", 1)

let cooldown: string | undefined
const rejections: unknown[] = []
const onRejection = (err: unknown) => rejections.push(err)
let server: Server
beforeAll(async () => {
  // 固定一個 server：supertest 每個請求各開一個時，機器忙會偶發 socket hang up。
  server = await new Promise<Server>((ok) => {
    const s = app.listen(0, "127.0.0.1", () => ok(s))
  })
  cooldown = process.env.PUNCH_COOLDOWN_SECONDS
  process.env.PUNCH_COOLDOWN_SECONDS = "0"
  process.on("unhandledRejection", onRejection)
})
afterAll(async () => {
  await new Promise<void>((ok) => server.close(() => ok()))
  if (cooldown === undefined) delete process.env.PUNCH_COOLDOWN_SECONDS
  else process.env.PUNCH_COOLDOWN_SECONDS = cooldown
  process.off("unhandledRejection", onRejection)
})

const tpe = (date: string, hm: string) => new Date(`${date}T${hm}:00+08:00`).toISOString()
const setNow = (date: string, hm: string) => vi.setSystemTime(new Date(tpe(date, hm)))
let seq = 0
const punch = (type: string, at: string, employeeId = E.staff): Row => ({
  id: id("b1", ++seq), tenant_id: TENANT_ID, employee_id: employeeId, punch_at: at, type, source: "web",
  lat: null, lng: null, device_id: null, geo_status: null, wfh: false,
})
const employee = (empId: string, userId: string, role: string, name: string, over: Row = {}): Row => ({
  id: empId, tenant_id: TENANT_ID, user_id: userId, role, name, emp_no: `T-${name}`, dept_id: null, status: "active",
  employment_type: "regular", must_change_password: false, hire_date: "2026-01-05", terminated_at: null,
  created_at: "2026-01-01T00:00:00.000Z", features: {}, default_shift_id: null, company_id: null, ...over,
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  setNow("2026-10-12", "20:00") // 週一
  seq = 0
  rejections.length = 0
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: E.boss } } }]
  fake.db.rule_configs = [{ tenant_id: TENANT_ID, config: DEFAULT_RULE_CONFIG, version: 1, effective_from: "2026-01-01", active: true }]
  fake.db.employees = [
    employee(E.staff, U.staff, "employee", "員工甲", { dept_id: DEPT, default_shift_id: SHIFT, company_id: COMPANY, features: { wfhPunch: true } }),
    employee(E.mgr, U.mgr, "employee", "主管乙", { dept_id: DEPT }),
    employee(E.boss, U.boss, "employee", "老闆丙"),
    employee(E.hr, U.hr, "hr_admin", "人資丁", { features: { seeGroupFinancials: true } }),
    employee(E.acc, U.acc, "accountant", "會計戊"),
    employee(E.pt, U.pt, "employee", "兼職己", { employment_type: "parttime" }),
    employee(E.left, U.left, "platform_admin", "離職庚", { status: "terminated" }),
  ]
  fake.db.departments = [
    { id: DEPT, tenant_id: TENANT_ID, parent_id: null, name: "測試部", manager_emp_id: E.mgr, manager_emp_ids: [E.mgr], created_at: "2026-01-01T00:00:00Z" },
  ]
  fake.db.shifts = [{ id: SHIFT, tenant_id: TENANT_ID, name: "測試班", start_time: "09:00", end_time: "18:00", break_minutes: 60, break_start: "12:00" }]
  fake.db.companies = [{ id: COMPANY, tenant_id: TENANT_ID, name: "測試公司", is_default: true, status: "active", created_at: "2026-01-01T00:00:00Z" }]
  fake.db.salary_structures = [{ id: "s1", tenant_id: TENANT_ID, employee_id: E.staff, method: "hourly" }]
  fake.db.projects = [
    {
      id: PROJECT, tenant_id: TENANT_ID, name: "測試案", code: "T-115-1", fiscal_year: 2026, status: "active", opened_on: "2026-01-01",
      dept_id: null, lead_emp_id: E.mgr, share_mode: "pool_pct", bonus_pool: null, bonus_rate_pct: null, created_at: "2026-01-01T00:00:00.000Z",
      client_id: null, parent_project_id: null, kind: "main", design_scope: [], other_expenses: "1000", engineers: {}, company_id: COMPANY,
      share_pct_by_role: null, guild_repayment_note: null, archived_at: null, reserved_at: null, deleted_at: null,
    },
  ]
  fake.db.project_settings = [{ tenant_id: TENANT_ID, vat_rate: "0.1", disciplines: ["電機"] }]
  fake.db.contracts = [
    { id: "k1", tenant_id: TENANT_ID, project_id: PROJECT, doc_type: "contract", our_role: "party_b", title: "測試合約", amount: "100000", is_primary: true, signed_on: "2026-01-02", created_at: "2026-01-02T00:00:00Z", deleted_at: null, status: "active" },
  ]
  fake.db.project_subcontracts = [{ id: "sc1", tenant_id: TENANT_ID, project_id: PROJECT, kind: "subcontract", amount: "20000", sort_order: 1, created_at: "2026-01-02T00:00:00Z", deleted_at: null }]
  fake.db.project_subcontract_payments = [{ id: "sp1", tenant_id: TENANT_ID, subcontract_id: "sc1", amount: "5000", seq: 1, created_at: "2026-01-02T00:00:00Z", deleted_at: null }]
})
afterEach(async () => {
  vi.useRealTimers()
  await new Promise((r) => setTimeout(r, 10))
  expect(rejections).toEqual([]) // 提前 return 留下的預讀不可變成 unhandledRejection
})

const get = (user: string, path: string) => request(server).get(path).set("Authorization", `Bearer ${user}`)
/** 暖機一次、量第二次。 */
async function measure(label: string, user: string, path: string) {
  await get(user, path)
  const { result, waves } = await trips.count(async () => await get(user, path))
  dumpTrips(label, waves, { status: result.status, body: result.body })
  return { status: result.status, body: result.body as Row, waves }
}
const fail = (table: string, message: string, skip = 0) => fake.injectError({ table, action: "select", error: { message }, skip })

describe("GET /me", () => {
  it("員工列只讀一次、2 趟；內容完整", async () => {
    const r = await measure("me staff", U.staff, "/me")
    expect(r.waves).toHaveLength(2)
    expect(r.waves.flat().filter((t) => t === "employees")).toHaveLength(1)
    expect(r.body).toEqual({
      id: E.staff, name: "員工甲", role: "employee", deptId: DEPT, empNo: "T-員工甲", status: "active", email: null, mustChangePassword: false,
      employmentType: "regular", essTabs: null, isManager: false, features: expect.objectContaining({ wfhPunch: true }), sparseDays: true,
      defaultShift: { id: SHIFT, name: "測試班", start: "09:00", end: "18:00" }, companyId: COMPANY, companyName: "測試公司",
      canSeeGroupFinancials: false, canGrantGroupFinancials: false, canSeeGroupOverview: false, canReviewVendorBankChanges: false, canManageBoundSubcontracts: false,
    })
  })

  it("主管、老闆、授權 HR、兼職、離職的平台管理員：旗標不變", async () => {
    expect((await measure("me mgr", U.mgr, "/me")).body).toMatchObject({ isManager: true, sparseDays: false, defaultShift: null, companyId: null, companyName: null })
    expect((await measure("me boss", U.boss, "/me")).body).toMatchObject({ canSeeGroupFinancials: true, canGrantGroupFinancials: true, canSeeGroupOverview: false })
    expect((await measure("me hr", U.hr, "/me")).body).toMatchObject({ role: "hr_admin", canSeeGroupFinancials: true, canGrantGroupFinancials: false })
    expect((await measure("me pt", U.pt, "/me")).body).toMatchObject({ sparseDays: true })
    expect((await measure("me left", U.left, "/me")).body).toMatchObject({ role: "employee", isManager: false, canSeeGroupOverview: false, canGrantGroupFinancials: false })
  })

  it("沒有員工列 → 404（就算租戶設定同時讀失敗）", async () => {
    fail("tenants", "tenants down")
    const r = await get("u-ghost", "/me")
    expect([r.status, r.body]).toEqual([404, { error: "not_found" }])
  })

  it("錯誤處理：公司／薪資／老闆讀不到降級；班別錯誤排在主管錯誤前面", async () => {
    await get(U.staff, "/me")
    fail("companies", "x")
    fail("salary_structures", "x")
    fail("tenants", "x")
    let r = await get(U.staff, "/me")
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ companyId: null, companyName: null, sparseDays: false, canGrantGroupFinancials: false })
    fail("departments", "dept down")
    fail("shifts", "shift down")
    r = await get(U.staff, "/me")
    expect([r.status, r.body.error]).toEqual([500, "GET /me (default shift): shift down"])
  })
})

describe("GET /punch/today", () => {
  it("上班中（有勾才扣晚餐）：4 趟；提示時間不變", async () => {
    fake.db.punch_records = [punch("in", tpe("2026-10-12", "09:00"))]
    const r = await measure("today working", U.staff, "/punch/today")
    expect(r.body.status).toBe("working")
    expect(r.body.dinnerPrompt).toMatchObject({ optIn: true, workDate: "2026-10-12" })
    expect(r.body.dinnerPrompt.fromAt).toBeTruthy()
    expect(r.body).not.toHaveProperty("worklogPrompt")
    expect(r.waves).toHaveLength(4)
    // 前一天的卡、今天的卡、規則、租戶設定同一波。
    expect(r.waves[1]).toEqual(expect.arrayContaining(["punch_records", "punch_records", "rule_configs", "tenants"]))
  })

  it("跨午夜帶過來的上班卡照舊排第一、標 carry_over", async () => {
    fake.db.punch_records = [punch("in", tpe("2026-10-12", "14:30"))]
    setNow("2026-10-13", "00:30")
    const r = await measure("today carry", U.staff, "/punch/today")
    expect(r.body.status).toBe("working")
    expect(r.body.records).toHaveLength(1)
    expect(r.body.records[0]).toMatchObject({ type: "in", carry_over: true })
    expect(r.body.dinnerPrompt.workDate).toBe("2026-10-12")
  })

  it("已下班、日誌通知暫停（預設）：不查打卡配對，也不帶日誌欄位", async () => {
    fake.db.punch_records = [punch("in", tpe("2026-10-12", "09:00")), punch("out", tpe("2026-10-12", "18:00"))]
    const r = await measure("today off paused", U.staff, "/punch/today")
    expect(r.body).toEqual({ records: expect.any(Array), status: "off", dinnerPrompt: null })
    expect(r.waves).toHaveLength(2)
    expect(r.waves.flat().filter((t) => t === "punch_records")).toHaveLength(2)
  })

  it("日誌通知有開：照舊帶提示", async () => {
    fake.db.tenants[0]!.features = { worklog: { notificationsEnabled: true } }
    fake.db.punch_records = [punch("in", tpe("2026-10-12", "09:00")), punch("out", tpe("2026-10-12", "18:00"))]
    const r = await measure("today off worklog", U.staff, "/punch/today")
    expect(r.body.worklogPrompts.map((p: Row) => p.kind)).toEqual(["weekly_monday", "daily_today"])
  })

  it("錯誤處理：前一天的卡查失敗＝新的一天；今天的卡查失敗 → 500；規則讀不到只少晚餐提示", async () => {
    fake.db.punch_records = [punch("in", tpe("2026-10-12", "09:00"))]
    await get(U.staff, "/punch/today")
    fail("punch_records", "carry down")
    let r = await get(U.staff, "/punch/today")
    expect([r.status, r.body.records.length]).toEqual([200, 1])
    fail("punch_records", "today down", 1)
    r = await get(U.staff, "/punch/today")
    expect([r.status, r.body.error]).toEqual([500, "GET /punch/today: today down"])
    fail("rule_configs", "rules down")
    fail("rule_configs", "rules down")
    r = await get(U.staff, "/punch/today")
    expect([r.status, r.body.status, r.body.dinnerPrompt]).toEqual([200, "working", null])
  })
})

describe("POST /punch — 遲到與假日通知", () => {
  const post = (body: Row) => request(server).post("/punch").set("Authorization", `Bearer ${U.staff}`).send(body)

  it("遲到：先寫說明、再寫打卡、掛 id、最後通知主管與老闆", async () => {
    setNow("2026-10-12", "10:30")
    const { result, waves } = await trips.count(async () => await post({ type: "in", lateReason: "測試原因" }))
    expect(result.status).toBe(201)
    expect(fake.writes.map((w) => `${w.action} ${w.table}`).slice(0, 4)).toEqual(["upsert late_reports", "insert punch_records", "update late_reports", "insert notifications"])
    expect(fake.db.notifications.map((n: Row) => n.employee_id).sort()).toEqual([E.mgr, E.boss].sort())
    expect(fake.db.notifications[0]!.title).toBe("遲到說明：員工甲")
    dumpTrips("punch late", waves, { late: result.body.lateReport.lateMinutes, n: fake.db.notifications.map((n: Row) => [n.employee_id, n.title, n.body]) })
  })

  it("例假日沒有核准加班單：站內通知主管，內容不變", async () => {
    const rules = { ...DEFAULT_RULE_CONFIG, overtime: { ...DEFAULT_RULE_CONFIG.overtime, requirePreApproval: true } }
    fake.db.rule_configs[0]!.config = rules
    setNow("2026-10-11", "10:30")
    const { result, waves } = await trips.count(async () => await post({ type: "in" }))
    expect(result.status).toBe(201)
    expect(result.body.overtimeNotice.kind).toBe("regular_leave_day")
    expect(fake.db.notifications).toHaveLength(1)
    expect(fake.db.notifications[0]).toMatchObject({ employee_id: E.mgr, title: "待確認：員工甲 例假日出勤" })
    dumpTrips("punch holiday", waves, { notice: result.body.overtimeNotice, n: fake.db.notifications.map((n: Row) => [n.employee_id, n.title, n.body]) })
  })
})

describe("GET /employees", () => {
  beforeEach(() => {
    fake.db.__list_users = [{ id: U.staff, email: "staff@example.test" }]
  })

  it("員工、公司、帳號 email 同一波；內容不變", async () => {
    const r = await measure("employees", U.hr, "/employees")
    // 角色與權限矩陣（tenants）同一波
    expect(r.waves).toEqual([["employees", "tenants"], ["auth.listUsers", "companies", "employees"]])
    expect(r.body.employees.find((e: Row) => e.id === E.staff)).toMatchObject({ email: "staff@example.test", company_name: "測試公司" })
    expect(r.body.employees.find((e: Row) => e.id === E.mgr)).toMatchObject({ email: null, company_name: null })
  })

  it("一般員工 → 403，而且沒有發出名冊／帳號查詢", async () => {
    const { result, waves } = await trips.count(async () => await get(U.staff, "/employees"))
    expect(result.status).toBe(403)
    expect(waves).toEqual([["employees", "tenants"]])
  })

  it.each([
    ["員工列、公司、帳號都失敗 → 員工列", ["employees", "companies"], /^GET \/employees: employees down$/],
    ["公司、帳號失敗 → 公司", ["companies"], /companies down/],
    ["只有帳號失敗 → 帳號", [], /listUsers page 1: auth down/],
  ])("錯誤優先序：%s", async (_label, tables, expected) => {
    await get(U.hr, "/employees")
    fake.db.__list_users_error = [{ message: "auth down" }]
    // employees 先放過一次：第一次是角色檢查。
    for (const t of tables) fail(t, `${t} down`, t === "employees" ? 1 : 0)
    const r = await get(U.hr, "/employees")
    expect(r.status).toBe(500)
    expect(r.body.error).toMatch(expected)
  })
})

describe("GET /projects/:id", () => {
  it("會計（有金流權限）：5 趟，金流明細與基本資料同一波；金額用租戶稅率", async () => {
    const r = await measure("project accountant", U.acc, `/projects/${PROJECT}`)
    expect(r.waves).toHaveLength(5)
    expect(r.waves[3]).toEqual(expect.arrayContaining(["companies", "project_billings", "project_settings", "project_subcontracts"]))
    expect(r.body.access).toMatchObject({ finance: true, bonus: false, profit: false })
    expect(r.body.contracts).toHaveLength(1)
    expect(r.body.subcontracts[0].payments).toHaveLength(1)
    expect(r.body.money).toMatchObject({ profit: null, grossMarginPct: null })
  })

  it("授權 HR、老闆、專案負責人、申請單", async () => {
    expect((await measure("project hr", U.hr, `/projects/${PROJECT}`)).body.money.profit).not.toBeNull()
    expect((await measure("project boss", U.boss, `/projects/${PROJECT}`)).body.access.editBonus).toBe(true)
    expect((await measure("project lead", U.mgr, `/projects/${PROJECT}`)).body.access).toMatchObject({ finance: true, bonus: true, profit: false })
    expect((await measure("project application", U.hr, `/projects/${PROJECT}/application`)).status).toBe(200)
  })

  it("沒有金流權限的人：完全不查請款／複委託／付款", async () => {
    const r = await measure("project staff", U.staff, `/projects/${PROJECT}`)
    expect(r.body).toMatchObject({ money: null, billings: [], subcontracts: [], contracts: [], access: { finance: false } })
    for (const t of ["project_billings", "project_subcontracts", "project_subcontract_payments"]) expect(r.waves.flat()).not.toContain(t)
  })

  it.each([
    ["專案、老闆設定都失敗 → 專案", PROJECT, ["projects", "tenants"], 500, /^loadScope: projects down$/],
    ["專案不存在、老闆設定失敗 → 404", id("a1", 9), ["tenants"], 404, /^not_found$/],
    ["老闆設定失敗 → 500", PROJECT, ["tenants"], 500, /tenants down/],
    ["稅率設定、請款都失敗 → 稅率設定（基本資料先）", PROJECT, ["project_settings", "project_billings"], 500, /^loadP3Settings: project_settings down$/],
    ["只有付款失敗 → 付款", PROJECT, ["project_subcontract_payments"], 500, /project_subcontract_payments down/],
  ])("錯誤優先序：%s", async (_label, projectId, tables, status, expected) => {
    await get(U.hr, `/projects/${PROJECT}`)
    for (const t of tables) fail(t, `${t} down`)
    const r = await get(U.hr, `/projects/${projectId}`)
    expect(r.status).toBe(status)
    expect(r.body.error).toMatch(expected)
  })

  it("別的租戶的專案 → 404", async () => {
    fake.db.projects[0]!.tenant_id = OTHER_TENANT_ID
    expect((await get(U.hr, `/projects/${PROJECT}`)).status).toBe(404)
  })
})

describe("薪資", () => {
  it("GET /payroll-periods：沒權限 403 且不查月結；有權限內容不變", async () => {
    fake.db.period_closes = [{ id: "pc1", tenant_id: TENANT_ID, period: "2026-09", status: "closed", closed_at: "2026-10-01T00:00:00Z", closed_by_emp_id: E.hr, sheet_count: 1, locked_count: 1, snapshot_manifest_path: null, note: null, reopened_at: null, reopened_by_emp_id: null, reopen_reason: null }]
    const denied = await measure("periods staff", U.staff, "/payroll-periods?months=2")
    expect(denied.status).toBe(403)
    expect(denied.waves.flat()).not.toContain("period_closes")
    const r = await measure("periods hr", U.hr, "/payroll-periods?months=2")
    expect(r.body.currentPeriod).toBe("2026-10")
    expect(r.body.periods[1]).toMatchObject({ period: "2026-09", status: "closed" })
  })

  it("loadEngineDays：遲到說明與月表同一波；結果不變", async () => {
    fake.db.attendance_days = [
      { id: "ad1", tenant_id: TENANT_ID, employee_id: E.staff, work_date: "2026-10-12", worked_minutes: 480, late_minutes: 30, overtime_minutes: 0, night_minutes: 0, day_type: "workday" },
    ]
    fake.db.late_reports = [{ id: "lr1", tenant_id: TENANT_ID, employee_id: E.staff, work_date: "2026-10-12", punch_at: tpe("2026-10-12", "10:30"), late_minutes: 30, reason: "測試", attendance_decision: "exempt" }]
    const run = () => loadEngineDays(TENANT_ID, "2026-10", [E.staff], { rules: DEFAULT_RULE_CONFIG, leaveRatesOf: () => new Map() as never })
    const { result, waves } = await trips.count(run)
    expect(result.daysByEmployee.get(E.staff)).toEqual([expect.objectContaining({ date: "2026-10-12", lateMinutes: 30, lateExempt: true })])
    dumpTrips("engine days", waves, [...result.daysByEmployee])
    expect(waves[0]).toEqual(["attendance_sheets", "late_reports"])
  })

  it.each([
    ["月表、遲到說明都失敗 → 月表", ["attendance_sheets", "late_reports"], /attendance_sheets down/],
    ["出勤、遲到說明都失敗 → 出勤", ["attendance_days", "late_reports"], /attendance_days down/],
    ["只有遲到說明失敗", ["late_reports"], /late_reports down/],
  ])("loadEngineDays 錯誤優先序：%s", async (_label, tables, expected) => {
    for (const t of tables) fail(t, `${t} down`)
    await expect(loadEngineDays(TENANT_ID, "2026-10", [E.staff], { rules: DEFAULT_RULE_CONFIG, leaveRatesOf: () => new Map() as never })).rejects.toThrow(expected)
  })
})
