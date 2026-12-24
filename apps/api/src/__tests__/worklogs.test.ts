import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { punchRouter } from "../routes/punch.js"
import { worklogsRouter } from "../routes/worklogs.js"
import { internalCronRouter } from "../routes/internal-cron.js"
import { tabsForRoute, essTabsFor } from "../middleware/ess-tab-guard.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { dailyMissing, mondayOf, pairOutWorkDate, pickWorklogPrompt, weeklyStateOf } from "../services/worklog-status.js"
import { RACE_CANCEL_NOTE, resolveInterviewRace, toInterview } from "../services/worklog-store.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 工作日誌＋每週計畫＋面談紀錄（2026-12-07）——走真的路由與服務，資料在記憶體版 supabase。
 * 日期：2026-11-30（一）、12-01（二）、12-02（三）、12-03（四）、12-04（五）、12-07（一）、12-08（二）；台北 UTC+8。
 * ⚠️ 識別碼、名稱都是明顯的假值（repo 是公開的）。
 */

const app = express()
app.use(express.json())
app.use(punchRouter)
app.use(worklogsRouter)
app.use(internalCronRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

let server: Server
const saved: Record<string, string | undefined> = {}
const ENV_KEYS = ["PUNCH_COOLDOWN_SECONDS", "INTERNAL_JOB_TOKEN", "ENABLE_INTERNAL_JOBS", "NOTIFICATION_DEFAULT_CHANNELS"]
const JOB_TOKEN = "test-job-token-not-real"
beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env.PUNCH_COOLDOWN_SECONDS = "0"
  process.env.INTERNAL_JOB_TOKEN = JOB_TOKEN
  process.env.ENABLE_INTERNAL_JOBS = "true"
  delete process.env.NOTIFICATION_DEFAULT_CHANNELS
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s))
  })
})
afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const EMP = "e2000000-0000-4000-8000-000000000001"
const MGR = "e2000000-0000-4000-8000-000000000002"
const BOSS = "e2000000-0000-4000-8000-000000000003"
const HR = "e2000000-0000-4000-8000-000000000004"
const OTHER = "e2000000-0000-4000-8000-000000000005" // 別部門（主管看不到）
const SUB = "e2000000-0000-4000-8000-000000000006" // 子部門（主管看得到）
const FOREIGN = "e2000000-0000-4000-8000-000000000009" // 別租戶
const DEPT = "d2000000-0000-4000-8000-000000000001"
const DEPT2 = "d2000000-0000-4000-8000-000000000002"
const SUBDEPT = "d2000000-0000-4000-8000-000000000003"
const PROJ = "a2000000-0000-4000-8000-000000000001"
const PROJ_LED = "a2000000-0000-4000-8000-000000000002"
const PROJ_ARCHIVED = "a2000000-0000-4000-8000-000000000003"
const PROJ_FOREIGN = "a2000000-0000-4000-8000-000000000009"

const TOKENS = { emp: "u-emp", mgr: "u-mgr", boss: "u-boss", hr: "u-hr", other: "u-other", sub: "u-sub" } as const
const as = (token: string) => ({
  get: (path: string) => request(server).get(path).set("Authorization", `Bearer ${token}`),
  post: (path: string) => request(server).post(path).set("Authorization", `Bearer ${token}`),
  put: (path: string) => request(server).put(path).set("Authorization", `Bearer ${token}`),
  patch: (path: string) => request(server).patch(path).set("Authorization", `Bearer ${token}`),
})
const cron = (path: string, body: Record<string, unknown> = {}) =>
  request(server).post(path).set("x-internal-job-token", JOB_TOKEN).send(body)

const tpe = (date: string, hms: string) => new Date(`${date}T${hms.length === 5 ? `${hms}:00` : hms}+08:00`).toISOString()
const setNow = (date: string, hms: string) => vi.setSystemTime(new Date(tpe(date, hms)))

let punchSeq = 0
/** 直接放一張打卡（不走 API）。 */
function seedPunch(employeeId: string, date: string, type: "in" | "out", hms = type === "in" ? "09:00" : "18:00", tenantId = TENANT_ID) {
  ;(fake.db.punch_records ??= []).push({
    id: `p-${++punchSeq}`,
    tenant_id: tenantId,
    employee_id: employeeId,
    type,
    source: "web",
    punch_at: tpe(date, hms),
  })
}
/** 一整天上班（in＋out）。 */
function seedDay(employeeId: string, date: string, tenantId = TENANT_ID) {
  seedPunch(employeeId, date, "in", "09:00", tenantId)
  seedPunch(employeeId, date, "out", "18:00", tenantId)
}
function seedLog(employeeId: string, date: string, tenantId = TENANT_ID) {
  ;(fake.db.work_logs ??= []).push({
    id: `l-${date}-${employeeId}`,
    tenant_id: tenantId,
    employee_id: employeeId,
    work_date: date,
    content: "寫了",
    items: [],
    filled_late: false,
    filled_in_meeting: false,
    submitted_at: tpe(date, "18:00"),
    updated_at: tpe(date, "18:00"),
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  fake.reset()
  resetColumnProbeCache()
  clearTenantTimezoneCache()
  punchSeq = 0
  fake.db.tenants = [
    { id: TENANT_ID, status: "active", timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: BOSS }, worklog: { notificationsEnabled: true } } },
    { id: OTHER_TENANT_ID, status: "active", timezone: "Asia/Taipei", features: { worklog: { notificationsEnabled: true } } },
  ]
  const emp = (id: string, user: string | null, role: string, name: string, dept: string | null, tenant = TENANT_ID) => ({
    id,
    tenant_id: tenant,
    user_id: user,
    role,
    name,
    emp_no: name.slice(-1),
    dept_id: dept,
    status: "active",
    employment_type: "regular",
    hire_date: "2026-01-05",
    terminated_at: null,
  })
  fake.db.employees = [
    emp(EMP, TOKENS.emp, "employee", "員工A", DEPT),
    emp(MGR, TOKENS.mgr, "manager", "主管B", DEPT),
    emp(BOSS, TOKENS.boss, "employee", "老闆C", null),
    emp(HR, TOKENS.hr, "hr_admin", "人資D", null),
    emp(OTHER, TOKENS.other, "employee", "員工E", DEPT2),
    emp(SUB, TOKENS.sub, "employee", "員工F", SUBDEPT),
    emp(FOREIGN, "u-foreign", "employee", "外人G", null, OTHER_TENANT_ID),
  ]
  fake.db.departments = [
    { id: DEPT, tenant_id: TENANT_ID, parent_id: null, name: "工程部", manager_emp_id: MGR, manager_emp_ids: [MGR], created_at: "2026-01-01T00:00:00Z" },
    { id: DEPT2, tenant_id: TENANT_ID, parent_id: null, name: "業務部", manager_emp_id: null, manager_emp_ids: [], created_at: "2026-01-02T00:00:00Z" },
    { id: SUBDEPT, tenant_id: TENANT_ID, parent_id: DEPT, name: "工程一課", manager_emp_id: null, manager_emp_ids: [], created_at: "2026-01-03T00:00:00Z" },
  ]
  fake.db.projects = [
    { id: PROJ, tenant_id: TENANT_ID, code: "P-001", name: "測試案一", status: "active", archived_at: null, deleted_at: null, reserved_at: null, lead_emp_id: MGR },
    { id: PROJ_LED, tenant_id: TENANT_ID, code: "P-002", name: "測試案二", status: "active", archived_at: null, deleted_at: null, reserved_at: null, lead_emp_id: EMP },
    { id: PROJ_ARCHIVED, tenant_id: TENANT_ID, code: "P-003", name: "封存案", status: "active", archived_at: "2026-06-01T00:00:00Z", deleted_at: null, reserved_at: null, lead_emp_id: EMP },
    { id: PROJ_FOREIGN, tenant_id: OTHER_TENANT_ID, code: "X-001", name: "別家案", status: "active", archived_at: null, deleted_at: null, reserved_at: null, lead_emp_id: FOREIGN },
  ]
  fake.db.project_members = [
    { id: "pm1", tenant_id: TENANT_ID, project_id: PROJ, employee_id: EMP },
    { id: "pm2", tenant_id: TENANT_ID, project_id: PROJ_ARCHIVED, employee_id: EMP },
  ]
  fake.db.shifts = []
  fake.db.leave_types = []
  fake.db.work_logs = []
  fake.db.work_plans = []
  fake.db.worklog_interviews = []
})

afterEach(() => {
  vi.useRealTimers()
})

const interviews = () => fake.db.worklog_interviews ?? []
const notes = (type?: string) => (fake.db.notifications ?? []).filter((n) => !type || n.type === type)

/* ── 純函式 ─────────────────────────────────────────────────────────── */

describe("worklog-status 純函式", () => {
  it("mondayOf：週日算前一週", () => {
    expect(mondayOf("2026-12-07")).toBe("2026-12-07")
    expect(mondayOf("2026-12-09")).toBe("2026-12-07")
    expect(mondayOf("2026-12-13")).toBe("2026-12-07")
  })

  it("沒打卡的日子不要求寫：缺寫只看有上班打卡的日子，連續數跳過沒打卡的日子", () => {
    const r = dailyMissing({
      today: "2026-12-08",
      requiredDates: ["2026-12-01", "2026-12-03", "2026-12-07", "2026-12-08"],
      loggedDates: ["2026-12-01"],
    })
    expect(r.missingDates).toEqual(["2026-12-07", "2026-12-03"]) // 12-02、12-04 沒打卡＝不算；今天不算
    expect(r.consecutiveMissing).toBe(2)
  })

  it("weeklyStateOf：週一 monday、週二 last_chance、之後 overdue、沒打卡 not_due、交了 done", () => {
    expect(weeklyStateOf({ today: "2026-12-07", required: true, submitted: false })).toBe("monday")
    expect(weeklyStateOf({ today: "2026-12-08", required: true, submitted: false })).toBe("last_chance")
    expect(weeklyStateOf({ today: "2026-12-09", required: true, submitted: false })).toBe("overdue")
    expect(weeklyStateOf({ today: "2026-12-09", required: false, submitted: false })).toBe("not_due")
    expect(weeklyStateOf({ today: "2026-12-09", required: true, submitted: true })).toBe("done")
  })

  it("pickWorklogPrompt：已選至主管辦公室的日子不再追問", () => {
    const p = pickWorklogPrompt({
      punchType: "out",
      today: "2026-12-03",
      missingDates: ["2026-12-02"],
      todayLogged: true,
      weekStart: "2026-11-30",
      weeklyRequired: true,
      weeklySubmitted: true,
      excludeDates: ["2026-12-02"],
    })
    expect(p).toBeNull()
  })
})

/* ── 打卡提示 ───────────────────────────────────────────────────────── */

describe("POST /punch → worklogPrompt（三個時點）", () => {
  beforeEach(() => {
    // 本週計畫已交，專心看日誌提示。
    fake.db.work_plans = [{ id: "wp", tenant_id: TENANT_ID, employee_id: EMP, week_start: "2026-11-30", project_items: [], todos: [] }]
  })

  it("D 下班：今天還沒寫 → daily_today（可稍後）", async () => {
    setNow("2026-12-02", "09:00")
    seedPunch(EMP, "2026-12-02", "in")
    setNow("2026-12-02", "18:05")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.status).toBe(201)
    expect(res.body.worklogPrompt).toEqual({ kind: "daily_today", dates: ["2026-12-02"], weekStart: null, mustChoose: false })
  })

  it("D 下班前已寫 → worklogPrompt null", async () => {
    seedPunch(EMP, "2026-12-02", "in")
    seedLog(EMP, "2026-12-02")
    setNow("2026-12-02", "18:05")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.status).toBe(201)
    expect(res.body).toHaveProperty("worklogPrompt", null)
  })

  it("D+1 上班：D 沒寫 → daily_overdue（補寫提醒）", async () => {
    seedDay(EMP, "2026-12-02")
    setNow("2026-12-03", "08:55")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "in" })
    expect(res.status).toBe(201)
    expect(res.body.worklogPrompt).toEqual({ kind: "daily_overdue", dates: ["2026-12-02"], weekStart: null, mustChoose: false })
  })

  it("D+1 下班：D 仍沒寫 → daily_last_chance（只能現在填或至主管辦公室）", async () => {
    seedDay(EMP, "2026-12-02")
    seedPunch(EMP, "2026-12-03", "in")
    setNow("2026-12-03", "18:10")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.status).toBe(201)
    expect(res.body.worklogPrompt).toEqual({ kind: "daily_last_chance", dates: ["2026-12-02"], weekStart: null, mustChoose: true })
  })

  it("沒打卡的日子不要求寫：週五沒來，週一上班不追問週五", async () => {
    seedDay(EMP, "2026-12-03")
    seedLog(EMP, "2026-12-03")
    setNow("2026-12-07", "08:55")
    fake.db.work_plans = [{ id: "wp2", tenant_id: TENANT_ID, employee_id: EMP, week_start: "2026-12-07", project_items: [], todos: [] }]
    const res = await as(TOKENS.emp).post("/punch").send({ type: "in" })
    expect(res.status).toBe(201)
    expect(res.body.worklogPrompt).toBeNull()
  })

  it("GET /punch/today 也帶同一欄（依今天最後一張 in／out）", async () => {
    seedDay(EMP, "2026-12-02")
    seedPunch(EMP, "2026-12-03", "in")
    setNow("2026-12-03", "10:00")
    const res = await as(TOKENS.emp).get("/punch/today")
    expect(res.status).toBe(200)
    expect(res.body.worklogPrompt).toMatchObject({ kind: "daily_overdue", dates: ["2026-12-02"] })
  })

  it("worklog 計算失敗 → 打卡照回 201、不帶 worklogPrompt", async () => {
    seedPunch(EMP, "2026-12-02", "in")
    setNow("2026-12-02", "18:05")
    // skip:1＝放過資料表探測（schema-compat），讓真正讀日誌那次失敗。
    fake.injectError({ table: "work_logs", action: "select", error: { message: "boom", code: "XX000" }, skip: 1 })
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.status).toBe(201)
    expect(res.body).not.toHaveProperty("worklogPrompt")
    expect(fake.db.punch_records?.filter((p) => p.type === "out")).toHaveLength(1)
  })

  it("資料表不存在（migration 未套）→ 不帶欄位；模組關閉 → 不帶欄位", async () => {
    seedPunch(EMP, "2026-12-02", "in")
    setNow("2026-12-02", "18:05")
    fake.injectError({ table: "work_logs", action: "select", error: { message: "relation does not exist", code: "42P01" } })
    const missing = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(missing.status).toBe(201)
    expect(missing.body).not.toHaveProperty("worklogPrompt")

    resetColumnProbeCache()
    fake.db.tenants![0]!.features = { approval: { fallbackApproverEmpId: BOSS }, worklog: { notificationsEnabled: true }, adminModules: { worklog: false } }
    setNow("2026-12-02", "18:30")
    const off = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(off.status).toBe(201)
    expect(off.body).not.toHaveProperty("worklogPrompt")
  })
})

describe("POST /punch → 每週計畫提示（週一、週二）", () => {
  it("週一下班：本週有打卡、計畫未交 → weekly_monday（優先於 daily_today）", async () => {
    seedPunch(EMP, "2026-12-07", "in")
    setNow("2026-12-07", "18:00")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.status).toBe(201)
    expect(res.body.worklogPrompt).toEqual({ kind: "weekly_monday", dates: [], weekStart: "2026-12-07", mustChoose: false })
    // worklogPrompts 列出全部：週計畫與今日日誌都要跳。
    expect(res.body.worklogPrompts).toEqual([
      { kind: "weekly_monday", dates: [], weekStart: "2026-12-07", mustChoose: false },
      { kind: "daily_today", dates: ["2026-12-07"], weekStart: null, mustChoose: false },
    ])
  })

  it("週二下班：仍未交 → weekly_last_chance（mustChoose）", async () => {
    seedDay(EMP, "2026-12-07")
    seedLog(EMP, "2026-12-07")
    seedPunch(EMP, "2026-12-08", "in")
    setNow("2026-12-08", "18:00")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.status).toBe(201)
    expect(res.body.worklogPrompt).toEqual({ kind: "weekly_last_chance", dates: [], weekStart: "2026-12-07", mustChoose: true })
  })

  it("週二下班：計畫交了 → 回到日誌提示", async () => {
    seedDay(EMP, "2026-12-07")
    seedLog(EMP, "2026-12-07")
    seedPunch(EMP, "2026-12-08", "in")
    fake.db.work_plans = [{ id: "wp", tenant_id: TENANT_ID, employee_id: EMP, week_start: "2026-12-07", project_items: [], todos: [] }]
    setNow("2026-12-08", "18:00")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.body.worklogPrompt).toMatchObject({ kind: "daily_today", dates: ["2026-12-08"] })
  })

  it("週二中午排程：本週有打卡、未交的人收到提醒；交了的、沒打卡的不收；重跑不重發", async () => {
    seedDay(EMP, "2026-12-07")
    seedDay(OTHER, "2026-12-07")
    fake.db.work_plans = [{ id: "wp", tenant_id: TENANT_ID, employee_id: OTHER, week_start: "2026-12-07", project_items: [], todos: [] }]
    setNow("2026-12-08", "12:00")
    const first = await cron("/internal/worklog/weekly-reminder")
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ sent: 1, failed: 0 })
    expect(notes("worklog_reminder").map((n) => n.employee_id)).toEqual([EMP])
    expect(notes("worklog_reminder")[0].payload).toMatchObject({ kind: "weekly_plan", weekStart: "2026-12-07" })
    const again = await cron("/internal/worklog/weekly-reminder")
    expect(again.body).toMatchObject({ sent: 0, skipped: 1 })
    expect(notes("worklog_reminder")).toHaveLength(1)
  })
})

/* ── 員工端 ─────────────────────────────────────────────────────────── */

describe("員工端 /my/*", () => {
  it("GET /my/worklog/status：缺寫日、連續數、週狀態、待面談數", async () => {
    seedDay(EMP, "2026-12-03")
    seedDay(EMP, "2026-12-04")
    seedPunch(EMP, "2026-12-07", "in")
    setNow("2026-12-07", "10:00")
    const res = await as(TOKENS.emp).get("/my/worklog/status")
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      enabled: true,
      missingDates: ["2026-12-04", "2026-12-03"],
      consecutiveMissing: 2,
      weekStart: "2026-12-07",
      weeklyPlanRequired: true,
      weeklyPlanSubmitted: false,
      weeklyState: "monday",
      pendingInterviews: 0,
    })
  })

  it("PUT /my/worklogs/:date：不能寫未來、不能全空；補寫標 filled_late；專案代號名稱以 DB 為準；別租戶專案 400", async () => {
    setNow("2026-12-03", "10:00")
    const future = await as(TOKENS.emp).put("/my/worklogs/2026-12-04").send({ content: "x", items: [] })
    expect(future.status).toBe(400)
    expect(future.body.error).toBe("future_date")
    const empty = await as(TOKENS.emp).put("/my/worklogs/2026-12-02").send({ content: "  ", items: [] })
    expect(empty.body.error).toBe("empty")
    const foreign = await as(TOKENS.emp)
      .put("/my/worklogs/2026-12-02")
      .send({ content: "", items: [{ project_id: PROJ_FOREIGN, project_code: null, project_name: null, note: "偷看" }] })
    expect(foreign.status).toBe(400)
    expect(foreign.body.error).toBe("invalid_project")

    const ok = await as(TOKENS.emp)
      .put("/my/worklogs/2026-12-02")
      .send({ content: "補寫", items: [{ project_id: PROJ, project_code: "假的", project_name: "假的", note: "畫圖", hours: 3 }] })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({
      work_date: "2026-12-02",
      content: "補寫",
      filled_late: true,
      filled_in_meeting: false,
      items: [{ project_id: PROJ, project_code: "P-001", project_name: "測試案一", note: "畫圖", hours: 3 }],
    })
    expect(fake.db.work_logs?.[0]).toMatchObject({ tenant_id: TENANT_ID, employee_id: EMP })

    const today = await as(TOKENS.emp).put("/my/worklogs/2026-12-03").send({ content: "今天", items: [] })
    expect(today.body.filled_late).toBe(false)
  })

  it("GET /my/worklogs 只回本人，requiredDates＝有上班打卡的日子", async () => {
    seedDay(EMP, "2026-12-02")
    seedDay(OTHER, "2026-12-01")
    seedLog(EMP, "2026-12-02")
    seedLog(OTHER, "2026-12-01")
    setNow("2026-12-03", "10:00")
    const res = await as(TOKENS.emp).get("/my/worklogs?from=2026-11-25&to=2026-12-03")
    expect(res.status).toBe(200)
    expect(res.body.logs.map((l: Row) => l.work_date)).toEqual(["2026-12-02"])
    expect(res.body.requiredDates).toEqual(["2026-12-02"])
  })

  it("GET /my/worklog/projects：成員或負責人、進行中、未封存；不含別租戶", async () => {
    setNow("2026-12-03", "10:00")
    const res = await as(TOKENS.emp).get("/my/worklog/projects")
    expect(res.status).toBe(200)
    expect(res.body.projects).toEqual([
      { id: PROJ, code: "P-001", name: "測試案一" },
      { id: PROJ_LED, code: "P-002", name: "測試案二" },
    ])
  })

  it("PUT /my/work-plans/:weekStart：不是週一 400；週三補交標 filled_late", async () => {
    setNow("2026-12-09", "10:00")
    const bad = await as(TOKENS.emp).put("/my/work-plans/2026-12-08").send({ project_items: [], todos: [] })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe("invalid_week_start")
    const ok = await as(TOKENS.emp)
      .put("/my/work-plans/2026-12-07")
      .send({ project_items: [{ project_id: PROJ_LED, code: "?", name: "?", tasks: [{ text: "出圖", done: false }] }], todos: [{ text: "回信", done: true }] })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({
      week_start: "2026-12-07",
      filled_late: true,
      project_items: [{ project_id: PROJ_LED, code: "P-002", name: "測試案二", tasks: [{ text: "出圖", done: false }] }],
      todos: [{ text: "回信", done: true }],
    })
    const got = await as(TOKENS.emp).get("/my/work-plans/2026-12-07")
    expect(got.body.plan.week_start).toBe("2026-12-07")
    const none = await as(TOKENS.other).get("/my/work-plans/2026-12-07")
    expect(none.body.plan).toBeNull()
  })

  it("office-visit：建面談紀錄並通知直屬主管＋老闆；重按冪等（同一筆、不再通知）；之後補寫標 filled_in_meeting", async () => {
    seedDay(EMP, "2026-12-02")
    setNow("2026-12-03", "18:15")
    const first = await as(TOKENS.emp).post("/my/worklog/office-visit").send({ kind: "daily", dates: ["2026-12-02"] })
    expect(first.status).toBe(201)
    expect(first.body.interview).toMatchObject({
      employee_id: EMP,
      kind: "daily",
      ref_dates: ["2026-12-02"],
      trigger: "chose_office",
      status: "pending",
      manager_emp_id: MGR,
    })
    expect(notes("worklog_interview").map((n) => n.employee_id).sort()).toEqual([MGR, BOSS].map((x) => x.toLowerCase()).sort())

    const again = await as(TOKENS.emp).post("/my/worklog/office-visit").send({ kind: "daily", dates: ["2026-12-02"] })
    expect(again.status).toBe(200)
    expect(again.body.interview.id).toBe(first.body.interview.id)
    expect(interviews()).toHaveLength(1)
    expect(notes("worklog_interview")).toHaveLength(2)

    setNow("2026-12-04", "09:10")
    const filled = await as(TOKENS.emp).put("/my/worklogs/2026-12-02").send({ content: "在主管辦公室寫", items: [] })
    expect(filled.body).toMatchObject({ filled_late: true, filled_in_meeting: true })

    const weekly = await as(TOKENS.emp).post("/my/worklog/office-visit").send({ kind: "weekly", weekStart: "2026-11-30" })
    expect(weekly.status).toBe(201)
    expect(weekly.body.interview).toMatchObject({ kind: "weekly", ref_dates: ["2026-11-30"] })
    const status = await as(TOKENS.emp).get("/my/worklog/status")
    expect(status.body.pendingInterviews).toBe(2)
  })
})

/* ── 排程：連續缺寫 ─────────────────────────────────────────────────── */

describe("POST /internal/worklog/overdue-scan", () => {
  it("連續缺寫 2 日不建；超過 2 日才建＋通知主管；重跑與隔天都不重複", async () => {
    seedDay(EMP, "2026-12-01")
    seedDay(EMP, "2026-12-02")
    setNow("2026-12-03", "07:30")
    const two = await cron("/internal/worklog/overdue-scan")
    expect(two.status).toBe(200)
    expect(two.body).toMatchObject({ sent: 0 })
    expect(interviews()).toHaveLength(0)

    seedDay(EMP, "2026-12-03")
    setNow("2026-12-04", "07:30")
    const three = await cron("/internal/worklog/overdue-scan")
    expect(three.body).toMatchObject({ sent: 1, failed: 0 })
    expect(interviews()).toHaveLength(1)
    expect(interviews()[0]).toMatchObject({
      employee_id: EMP,
      kind: "daily",
      trigger: "overdue_2days",
      status: "pending",
      manager_emp_id: MGR,
      ref_dates: ["2026-12-01", "2026-12-02", "2026-12-03"],
    })
    expect(notes("worklog_interview").map((n) => n.employee_id).sort()).toEqual([MGR, BOSS].map((x) => x.toLowerCase()).sort())

    const rerun = await cron("/internal/worklog/overdue-scan")
    expect(rerun.body).toMatchObject({ sent: 0, skipped: 1 })
    seedDay(EMP, "2026-12-04")
    setNow("2026-12-07", "07:30")
    const nextDay = await cron("/internal/worklog/overdue-scan")
    expect(nextDay.body).toMatchObject({ sent: 0, skipped: 1 })
    expect(interviews()).toHaveLength(1)
    expect(notes("worklog_interview")).toHaveLength(2)
  })

  it("中間有寫就斷：缺 3 天但不連續 → 不建；員工已選至主管辦公室的同一段 → 不重複建", async () => {
    seedDay(EMP, "2026-12-01")
    seedDay(EMP, "2026-12-02")
    seedLog(EMP, "2026-12-02")
    seedDay(EMP, "2026-12-03")
    seedDay(EMP, "2026-12-04")
    setNow("2026-12-07", "07:30")
    expect((await cron("/internal/worklog/overdue-scan")).body).toMatchObject({ sent: 0 })

    seedDay(EMP, "2026-12-07")
    fake.db.worklog_interviews = [
      { id: "iv1", tenant_id: TENANT_ID, employee_id: EMP, kind: "daily", ref_dates: ["2026-12-03", "2026-12-04"], trigger: "chose_office", status: "pending", created_at: "2026-12-04T10:00:00Z" },
    ]
    setNow("2026-12-08", "07:30")
    const res = await cron("/internal/worklog/overdue-scan")
    expect(res.body).toMatchObject({ sent: 0, skipped: 1 })
    expect(interviews()).toHaveLength(1)
  })

  it("沒帶 token → 401；模組關閉的租戶不跑", async () => {
    const unauth = await request(server).post("/internal/worklog/overdue-scan").send({})
    expect(unauth.status).toBe(401)
    fake.db.tenants![0]!.features = { worklog: { notificationsEnabled: true }, adminModules: { worklog: false } }
    seedDay(EMP, "2026-12-01")
    seedDay(EMP, "2026-12-02")
    seedDay(EMP, "2026-12-03")
    setNow("2026-12-04", "07:30")
    const res = await cron("/internal/worklog/overdue-scan")
    expect(res.body.results.map((r: Row) => r.tenantId)).toEqual([OTHER_TENANT_ID])
    expect(interviews()).toHaveLength(0)
  })
})

describe("通知暫停（預設，2026-12-25）", () => {
  beforeEach(() => {
    fake.db.tenants![0]!.features = { approval: { fallbackApproverEmpId: BOSS } }
  })

  it("打卡不帶提示；排程不跑、不建面談紀錄；員工選主管辦公室仍建紀錄但不通知", async () => {
    for (const d of ["2026-12-01", "2026-12-02", "2026-12-03"]) seedDay(EMP, d)
    setNow("2026-12-04", "07:30")
    for (const path of ["/internal/worklog/overdue-scan", "/internal/worklog/weekly-reminder"]) {
      const res = await cron(path)
      expect(res.status).toBe(200)
      expect(res.body.results.map((r: Row) => r.tenantId)).toEqual([OTHER_TENANT_ID])
    }
    expect(interviews()).toHaveLength(0)

    seedPunch(EMP, "2026-12-04", "in")
    setNow("2026-12-04", "18:05")
    const punch = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(punch.status).toBe(201)
    expect(punch.body).not.toHaveProperty("worklogPrompts")

    const status = await as(TOKENS.emp).get("/my/worklog/status")
    expect(status.body).toMatchObject({ enabled: false, missingDates: [] }) // 首頁提醒卡不顯示
    const today = await as(TOKENS.emp).get("/punch/today")
    expect(today.status).toBe(200)
    expect(today.body).not.toHaveProperty("worklogPrompts")
    expect((await as(TOKENS.emp).get("/my/worklogs?from=2026-12-01&to=2026-12-04")).status).toBe(200) // 日誌頁照常可用
    const office = await as(TOKENS.emp).post("/my/worklog/office-visit").send({ kind: "daily", dates: ["2026-12-03"] })
    expect(office.status).toBeLessThan(300)
    expect(interviews()).toHaveLength(1)
    expect((fake.db.notifications ?? []).filter((n) => String(n.type).startsWith("worklog"))).toHaveLength(0)
  })
})

/* ── 權限範圍與跨租戶 ───────────────────────────────────────────────── */

describe("後台權限範圍", () => {
  beforeEach(() => {
    seedDay(EMP, "2026-12-02")
    seedDay(OTHER, "2026-12-02")
    seedDay(SUB, "2026-12-02")
    seedLog(OTHER, "2026-12-02")
    seedDay(FOREIGN, "2026-12-02", OTHER_TENANT_ID)
    seedLog(FOREIGN, "2026-12-02", OTHER_TENANT_ID)
    fake.db.worklog_interviews = [
      { id: "c3000000-0000-4000-8000-000000000001", tenant_id: TENANT_ID, employee_id: EMP, kind: "daily", ref_dates: ["2026-12-02"], trigger: "chose_office", status: "pending", manager_emp_id: MGR, created_at: "2026-12-03T10:00:00Z" },
      { id: "c3000000-0000-4000-8000-000000000002", tenant_id: TENANT_ID, employee_id: OTHER, kind: "daily", ref_dates: ["2026-12-01"], trigger: "overdue_2days", status: "pending", manager_emp_id: null, created_at: "2026-12-03T10:00:00Z" },
      { id: "c3000000-0000-4000-8000-000000000009", tenant_id: OTHER_TENANT_ID, employee_id: FOREIGN, kind: "daily", ref_dates: ["2026-12-01"], trigger: "overdue_2days", status: "pending", manager_emp_id: null, created_at: "2026-12-03T10:00:00Z" },
    ]
    setNow("2026-12-03", "10:00")
  })

  it("主管只看得到所轄部門（含子部門）：日誌列表、面談紀錄", async () => {
    const logs = await as(TOKENS.mgr).get("/worklogs?from=2026-12-01&to=2026-12-03")
    expect(logs.status).toBe(200)
    const who = new Set(logs.body.rows.map((r: Row) => r.employee_id))
    expect(who.has(EMP)).toBe(true)
    expect(who.has(SUB)).toBe(true)
    expect(who.has(OTHER)).toBe(false)
    const missing = logs.body.rows.find((r: Row) => r.employee_id === EMP)
    expect(missing).toMatchObject({ work_date: "2026-12-02", required: true, log: null, dept_name: "工程部", employee_name: "員工A" })

    const ivs = await as(TOKENS.mgr).get("/worklog-interviews")
    expect(ivs.body.interviews.map((i: Row) => i.employee_id)).toEqual([EMP])
    expect(ivs.body.interviews[0]).toMatchObject({ employee_name: "員工A", employee_code: "A" })

    const deptFilter = await as(TOKENS.mgr).get(`/worklogs?from=2026-12-01&to=2026-12-03&deptId=${DEPT2}`)
    expect(deptFilter.body.rows).toEqual([])
  })

  it("老闆／HR 看全部（但只有本租戶）；一般員工 403", async () => {
    for (const token of [TOKENS.boss, TOKENS.hr]) {
      const logs = await as(token).get("/worklogs?from=2026-12-01&to=2026-12-03")
      expect(logs.status).toBe(200)
      const who = new Set(logs.body.rows.map((r: Row) => r.employee_id))
      expect(who.has(OTHER)).toBe(true)
      expect(who.has(FOREIGN)).toBe(false)
      const ivs = await as(token).get("/worklog-interviews?status=pending")
      expect(ivs.body.interviews.map((i: Row) => i.employee_id).sort()).toEqual([EMP, OTHER].sort())
    }
    const plain = await as(TOKENS.other).get("/worklogs")
    expect(plain.status).toBe(403)
    expect((await as(TOKENS.emp).get("/worklog-interviews")).status).toBe(403)
    expect((await as(TOKENS.emp).get("/work-plans")).status).toBe(403)
  })

  it("GET /work-plans：範圍內員工＋required（當週有打卡）", async () => {
    const res = await as(TOKENS.mgr).get("/work-plans?weekStart=2026-11-30")
    expect(res.status).toBe(200)
    const byEmp = new Map(res.body.rows.map((r: Row) => [r.employee_id, r]))
    expect(byEmp.get(EMP)).toMatchObject({ required: true, plan: null })
    expect(byEmp.has(OTHER)).toBe(false)
    expect((await as(TOKENS.mgr).get("/work-plans?weekStart=2026-12-01")).body.error).toBe("invalid_week_start")
  })

  it("PATCH 面談：主管排時間 → scheduled、完成 → done＋completed_by；別部門／別租戶 404；處理自己的 403；結案後不能改狀態", async () => {
    const id = "c3000000-0000-4000-8000-000000000001"
    const sched = await as(TOKENS.mgr).patch(`/worklog-interviews/${id}`).send({ scheduled_at: "2026-12-04T09:00:00+08:00", note: "週四早上" })
    expect(sched.status).toBe(200)
    expect(sched.body.interview).toMatchObject({ status: "scheduled", note: "週四早上" })
    const done = await as(TOKENS.mgr).patch(`/worklog-interviews/${id}`).send({ status: "done" })
    expect(done.body.interview.status).toBe("done")
    expect(interviews().find((i) => i.id === id)).toMatchObject({ completed_by: MGR })
    expect((await as(TOKENS.mgr).patch(`/worklog-interviews/${id}`).send({ status: "pending" })).status).toBe(409)

    expect((await as(TOKENS.mgr).patch("/worklog-interviews/c3000000-0000-4000-8000-000000000002").send({ note: "x" })).status).toBe(404)
    expect((await as(TOKENS.boss).patch("/worklog-interviews/c3000000-0000-4000-8000-000000000009").send({ note: "x" })).status).toBe(404)
    expect(interviews().find((i) => i.id === "c3000000-0000-4000-8000-000000000009")?.note).toBeUndefined()

    fake.db.worklog_interviews!.push({ id: "c3000000-0000-4000-8000-000000000003", tenant_id: TENANT_ID, employee_id: MGR, kind: "daily", ref_dates: ["2026-12-02"], trigger: "chose_office", status: "pending", created_at: "2026-12-03T10:00:00Z" })
    expect((await as(TOKENS.mgr).patch("/worklog-interviews/c3000000-0000-4000-8000-000000000003").send({ status: "done" })).status).toBe(403)
  })

  it("員工端只碰本人：別人的日誌改不到（寫入一律掛在 token 本人身上）", async () => {
    const res = await as(TOKENS.other).put("/my/worklogs/2026-12-02").send({ content: "改寫", items: [], employee_id: EMP })
    expect(res.status).toBe(200)
    const own = fake.db.work_logs!.filter((l) => l.tenant_id === TENANT_ID && l.work_date === "2026-12-02")
    expect(own.map((l) => l.employee_id).sort()).toEqual([OTHER])
    expect(own[0]!.content).toBe("改寫")
  })

  it("別租戶的人（token 對不到本租戶員工）→ 403 not_an_employee", async () => {
    const res = await as("u-foreign").get("/my/worklogs")
    expect(res.status).toBe(403)
    expect(res.body.error).toBe("not_an_employee")
  })
})

/* ── ESS 分頁 ───────────────────────────────────────────────────────── */

describe("ESS 分頁 worklog", () => {
  it("/my/worklog*、/my/worklogs*、/my/work-plans* 對應 worklog 分頁；後台端點不擋", () => {
    expect(tabsForRoute("GET", "/my/worklog/status")).toEqual(["worklog"])
    expect(tabsForRoute("POST", "/my/worklog/office-visit")).toEqual(["worklog"])
    expect(tabsForRoute("PUT", "/my/worklogs/2026-12-02")).toEqual(["worklog"])
    expect(tabsForRoute("GET", "/my/work-plans/2026-12-07")).toEqual(["worklog"])
    expect(tabsForRoute("GET", "/worklogs")).toEqual([])
    expect(tabsForRoute("GET", "/worklog-interviews")).toEqual([])
  })

  it("實習生預設看得到 worklog（沒另外設定時）；租戶有設定且沒勾 → 看不到", () => {
    expect(essTabsFor(null, "intern")).toContain("worklog")
    expect(essTabsFor({ intern: ["home", "punches"] }, "intern")).not.toContain("worklog")
  })
})

/* ── 驗收修正（2026-12-07）─────────────────────────────────────────── */

describe("跨午夜下班：日誌日期＝配對的上班卡那天", () => {
  beforeEach(() => {
    fake.db.work_plans = [{ id: "wp", tenant_id: TENANT_ID, employee_id: EMP, week_start: "2026-11-30", project_items: [], todos: [] }]
  })

  it("D 10:00 上班、D+1 01:00 下班 → daily_today（D），不是 last_chance，也不出現 D+1", async () => {
    seedDay(EMP, "2026-12-02")
    seedLog(EMP, "2026-12-02")
    seedPunch(EMP, "2026-12-03", "in", "10:00")
    setNow("2026-12-04", "01:00")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.status).toBe(201)
    expect(res.body.worklogPrompt).toEqual({ kind: "daily_today", dates: ["2026-12-03"], weekStart: null, mustChoose: false })
    expect(res.body.worklogPrompts).toEqual([res.body.worklogPrompt])
    expect(JSON.stringify(res.body.worklogPrompts)).not.toContain("2026-12-04")

    // GET /punch/today（隔天 01:30）：最後一張是下班卡，配對前一天的上班卡 → 同一個提示。
    setNow("2026-12-04", "01:30")
    const today = await as(TOKENS.emp).get("/punch/today")
    expect(today.status).toBe(200)
    expect(today.body.worklogPrompts).toEqual([{ kind: "daily_today", dates: ["2026-12-03"], weekStart: null, mustChoose: false }])
  })

  it("跨午夜下班時 D 已寫 → 沒有提示（D-1 有寫、D 有寫）", async () => {
    seedPunch(EMP, "2026-12-03", "in", "10:00")
    seedLog(EMP, "2026-12-03")
    setNow("2026-12-04", "01:00")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.body.worklogPrompt).toBeNull()
    expect(res.body.worklogPrompts).toEqual([])
  })
})

describe("跨午夜下班：日誌專用 24 小時配對（不受打卡 16 小時／06:00 規則影響）", () => {
  beforeEach(() => {
    fake.db.work_plans = [{ id: "wp", tenant_id: TENANT_ID, employee_id: EMP, week_start: "2026-11-30", project_items: [], todos: [] }]
    seedDay(EMP, "2026-12-02")
    seedLog(EMP, "2026-12-02")
  })
  const TODAY_D = [{ kind: "daily_today", dates: ["2026-12-03"], weekStart: null, mustChoose: false }]

  for (const [inAt, outAt, getAt] of [
    ["09:00:10", "01:00:30", "06:30"],
    ["08:30", "01:00", "07:00"],
    ["23:00", "07:00", "07:30"],
  ] as const) {
    it(`D ${inAt} 上班、D+1 ${outAt} 下班 → 只有 D 的 daily_today；GET /punch/today（D+1 ${getAt}）一致`, async () => {
      seedPunch(EMP, "2026-12-03", "in", inAt)
      setNow("2026-12-04", outAt)
      const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
      expect(res.status).toBe(201)
      expect(res.body.worklogPrompts).toEqual(TODAY_D)
      expect(res.body.worklogPrompt).toEqual(TODAY_D[0])

      setNow("2026-12-04", getAt)
      const today = await as(TOKENS.emp).get("/punch/today")
      expect(today.status).toBe(200)
      expect(today.body.worklogPrompts).toEqual(TODAY_D)
    })
  }

  it("工作日當天沒有上班卡（忘打上班卡就下班）→ 不產生 daily_today", async () => {
    seedDay(EMP, "2026-12-03")
    seedLog(EMP, "2026-12-03")
    setNow("2026-12-04", "17:00")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.status).toBe(201)
    expect(res.body.worklogPrompts).toEqual([])
  })

  it("pickWorklogPrompt：todayRequired=false → 不給 daily_today", () => {
    const base = { punchType: "out" as const, today: "2026-12-04", missingDates: [], todayLogged: false, weekStart: "2026-11-30", weeklyRequired: false, weeklySubmitted: false }
    expect(pickWorklogPrompt({ ...base, todayRequired: false })).toBeNull()
    expect(pickWorklogPrompt(base)?.kind).toBe("daily_today")
  })

  it("pairOutWorkDate：最後一張是未配對上班卡才算它那天；超過 24 小時或最後是下班卡 → 下班卡那天", () => {
    const out = new Date(tpe("2026-12-04", "01:00:30"))
    expect(pairOutWorkDate([{ type: "in", punch_at: tpe("2026-12-03", "09:00:10") }], out, "Asia/Taipei")).toBe("2026-12-03")
    expect(pairOutWorkDate([{ type: "in", punch_at: tpe("2026-12-03", "01:00") }], out, "Asia/Taipei")).toBe("2026-12-04")
    expect(
      pairOutWorkDate(
        [
          { type: "in", punch_at: tpe("2026-12-03", "20:00") },
          { type: "out", punch_at: tpe("2026-12-03", "23:00") },
        ],
        out,
        "Asia/Taipei",
      ),
    ).toBe("2026-12-04")
  })
})

describe("worklogPrompts：多個提示全部列出（last_chance 在前）", () => {
  it("週二下班、週一日誌缺寫、計畫未交 → daily_last_chance、weekly_last_chance、daily_today", async () => {
    seedDay(EMP, "2026-12-07")
    seedPunch(EMP, "2026-12-08", "in")
    setNow("2026-12-08", "18:00")
    const res = await as(TOKENS.emp).post("/punch").send({ type: "out" })
    expect(res.status).toBe(201)
    expect(res.body.worklogPrompts.map((p: Row) => p.kind)).toEqual(["daily_last_chance", "weekly_last_chance", "daily_today"])
    expect(res.body.worklogPrompts[0]).toMatchObject({ dates: ["2026-12-07"], mustChoose: true })
    expect(res.body.worklogPrompt).toEqual(res.body.worklogPrompts[0])
  })
})

describe("面談完成後又繼續缺寫 → 能再建；done 涵蓋的舊日期不算進新一段", () => {
  it("overdue-scan：done 面談涵蓋 12-01～12-03，之後再缺 2 天不建、缺滿 3 天才建（只含新日期）", async () => {
    for (const d of ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07"]) seedDay(EMP, d)
    fake.db.worklog_interviews = [
      { id: "c3000000-0000-4000-8000-0000000000d1", tenant_id: TENANT_ID, employee_id: EMP, kind: "daily", ref_dates: ["2026-12-01", "2026-12-02", "2026-12-03"], trigger: "overdue_2days", status: "done", created_at: "2026-12-04T00:00:00Z" },
    ]
    setNow("2026-12-08", "07:30")
    expect((await cron("/internal/worklog/overdue-scan")).body).toMatchObject({ sent: 0 })
    expect(interviews()).toHaveLength(1)

    seedDay(EMP, "2026-12-08")
    setNow("2026-12-09", "07:30")
    const res = await cron("/internal/worklog/overdue-scan")
    expect(res.body).toMatchObject({ sent: 1 })
    const fresh = interviews().find((i) => i.status === "pending")
    expect(fresh).toMatchObject({ trigger: "overdue_2days", ref_dates: ["2026-12-04", "2026-12-07", "2026-12-08"] })
  })

  it("office-visit：同一組日期的面談已 done → 再選一次會建新的（201）", async () => {
    seedDay(EMP, "2026-12-02")
    fake.db.worklog_interviews = [
      { id: "c3000000-0000-4000-8000-0000000000d2", tenant_id: TENANT_ID, employee_id: EMP, kind: "daily", ref_dates: ["2026-12-02"], trigger: "chose_office", status: "done", created_at: "2026-12-03T00:00:00Z" },
    ]
    setNow("2026-12-04", "18:00")
    const res = await as(TOKENS.emp).post("/my/worklog/office-visit").send({ kind: "daily", dates: ["2026-12-02"] })
    expect(res.status).toBe(201)
    expect(res.body.interview.id).not.toBe("c3000000-0000-4000-8000-0000000000d2")
  })
})

describe("office-visit 與 overdue-scan 同時建立（race）", () => {
  it("寫入後發現有較早、日期有交集的未結案面談 → 自己改 cancelled（重複自動取消）、回較早那筆", async () => {
    const earlier = { id: "c3000000-0000-4000-8000-0000000000e1", tenant_id: TENANT_ID, employee_id: EMP, kind: "daily", ref_dates: ["2026-12-01", "2026-12-02", "2026-12-03"], trigger: "overdue_2days", status: "pending", manager_emp_id: MGR, created_at: "2026-12-04T07:30:00.000Z" }
    const mine = { id: "c3000000-0000-4000-8000-0000000000e2", tenant_id: TENANT_ID, employee_id: EMP, kind: "daily", ref_dates: ["2026-12-03"], trigger: "chose_office", status: "pending", manager_emp_id: MGR, created_at: "2026-12-04T07:30:00.001Z" }
    fake.db.worklog_interviews = [mine, earlier]
    const kept = await resolveInterviewRace(TENANT_ID, toInterview(mine))
    expect(kept?.id).toBe(earlier.id)
    expect(interviews().find((i) => i.id === mine.id)).toMatchObject({ status: "cancelled", note: RACE_CANCEL_NOTE })
    expect(interviews().find((i) => i.id === earlier.id)?.status).toBe("pending")
    // 較早那筆自己檢查 → 不動。
    expect(await resolveInterviewRace(TENANT_ID, toInterview(earlier))).toBeNull()
  })

  it("同一時間建立（created_at 相同）→ 以 id 決定，兩邊結論一致", async () => {
    const a = { id: "c3000000-0000-4000-8000-0000000000f1", tenant_id: TENANT_ID, employee_id: EMP, kind: "weekly", ref_dates: ["2026-12-07"], trigger: "chose_office", status: "pending", created_at: "2026-12-08T10:00:00Z" }
    const b = { ...a, id: "c3000000-0000-4000-8000-0000000000f2", trigger: "chose_office" }
    fake.db.worklog_interviews = [b, a]
    expect((await resolveInterviewRace(TENANT_ID, toInterview(b)))?.id).toBe(a.id)
    expect(await resolveInterviewRace(TENANT_ID, toInterview(a))).toBeNull()
    expect(interviews().filter((i) => i.status !== "cancelled").map((i) => i.id)).toEqual([a.id])
  })
})

describe("office-visit 日期驗證", () => {
  it("daily：沒打卡、已寫、超過 14 天、未來 → 400 invalid_dates；不建紀錄", async () => {
    seedDay(EMP, "2026-12-02")
    seedDay(EMP, "2026-12-03")
    seedLog(EMP, "2026-12-03")
    seedDay(EMP, "2026-11-10")
    setNow("2026-12-04", "18:00")
    for (const dates of [["2026-12-01"], ["2026-12-03"], ["2026-11-10"], ["2026-12-05"], ["2026-12-02", "2026-12-01"]]) {
      const res = await as(TOKENS.emp).post("/my/worklog/office-visit").send({ kind: "daily", dates })
      expect(res.status, dates.join(",")).toBe(400)
      expect(res.body.error).toBe("invalid_dates")
    }
    expect(interviews()).toHaveLength(0)
    expect((await as(TOKENS.emp).post("/my/worklog/office-visit").send({ kind: "daily", dates: ["2026-12-02"] })).status).toBe(201)
  })

  it("weekly：只能本週或上週、且未交；否則 400 invalid_week", async () => {
    setNow("2026-12-09", "18:00")
    fake.db.work_plans = [{ id: "wp", tenant_id: TENANT_ID, employee_id: EMP, week_start: "2026-11-30", project_items: [], todos: [] }]
    for (const weekStart of ["2026-11-23", "2026-12-14", "2026-12-08", "2026-11-30"]) {
      const res = await as(TOKENS.emp).post("/my/worklog/office-visit").send({ kind: "weekly", weekStart })
      expect(res.status, weekStart).toBe(400)
      expect(res.body.error).toBe("invalid_week")
    }
    expect((await as(TOKENS.emp).post("/my/worklog/office-visit").send({ kind: "weekly", weekStart: "2026-12-07" })).status).toBe(201)
  })
})
