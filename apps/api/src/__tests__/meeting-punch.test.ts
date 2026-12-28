import { createHmac } from "node:crypto"
import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，LINE API 以 global fetch 假裝；不連任何外部服務、不寄任何通知。
vi.mock("../lib/supabase.js", async () =>
  (await import("./helpers/json-path-select.js")).withJsonPathSelect((await import("./helpers/fake-supabase.js")).fakeSupabaseModule()),
)

import { announcementsRouter } from "../routes/announcements.js"
import { attendanceSheetsRouter } from "../routes/attendance-sheets.js"
import { internalCronRouter } from "../routes/internal-cron.js"
import { lineBindingRouter, lineNotifyWebhookRouter } from "../routes/line-binding.js"
import { payrollRouter } from "../routes/payroll.js"
import { punchRouter } from "../routes/punch.js"
import { punchNoticeRouter } from "../routes/punch-notice.js"
import { requestsRouter } from "../routes/requests.js"
import { tenantSettingsSchema } from "../routes/tenant.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { defaultOutTime, inTimeSourceFor } from "../services/fix-punch-policy.js"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { generateSheets, getSheetView, listSheets } from "../services/attendance-sheets.js"
import { parseBindCode } from "../services/line-binding.js"
import { deliverPendingNotifications, deliveryChannels } from "../services/notification-delivery.js"
import { excludeUnapprovedOvertime } from "../services/overtime-approval.js"
import { DEFAULT_PUNCH_REMINDERS, dueInAttempt, needsReminder, outDue, resolvePunchReminders } from "../services/punch-reminders.js"
import { resolvePunchNotice } from "../services/punch-notice.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 12/10 會議的打卡／通知功能（2026-12-24）。2026-10-12 是週一、10-11 週日、10-10 國慶（台北 UTC+8）。
 * ⚠️ 識別碼、名稱、LINE id、secret 都是明顯的假值（repo 是公開的）。
 */
const app = express()
app.use(lineNotifyWebhookRouter)
app.use(express.json())
app.use(announcementsRouter, attendanceSheetsRouter, internalCronRouter, lineBindingRouter, payrollRouter, punchRouter, punchNoticeRouter, requestsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
// 整檔共用一個綁 127.0.0.1 的 server：每次 request(app) 各開一個臨時 port，機器忙時可能撞到別的程序（回空的 404）。
let server: Server
beforeAll(async () => {
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s))
  })
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

const EMP = "e1000000-0000-4000-8000-000000000001"
const MGR = "e1000000-0000-4000-8000-000000000002"
const HR = "e1000000-0000-4000-8000-000000000004"
const PART = "e1000000-0000-4000-8000-000000000006"
const DEPT = "d1000000-0000-4000-8000-000000000001"
const EARLY = "f1000000-0000-4000-8000-000000000001"
const DAY = "f1000000-0000-4000-8000-000000000002"
const ANN = "a1000000-0000-4000-8000-000000000001"
const LINE_A = `U${"a".repeat(32)}`
const LINE_B = `U${"b".repeat(32)}`
const SECRET = "fake-line-secret"
const ENV_KEYS = ["CRON_SECRET", "ENABLE_INTERNAL_JOBS", "LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN", "LINE_ADD_FRIEND_URL", "NOTIFICATION_DEFAULT_CHANNELS", "PUNCH_COOLDOWN_SECONDS"] as const
const saved: Record<string, string | undefined> = {}

const as = (token: string) => ({
  get: (path: string) => request(server).get(path).set("Authorization", `Bearer ${token}`),
  post: (path: string) => request(server).post(path).set("Authorization", `Bearer ${token}`),
  delete: (path: string) => request(server).delete(path).set("Authorization", `Bearer ${token}`),
})
const tpe = (date: string, hm: string) => new Date(`${date}T${hm.length === 5 ? `${hm}:00` : hm}+08:00`).toISOString()
const setNow = (date: string, hm: string) => vi.setSystemTime(new Date(tpe(date, hm)))
const rows = (table: string): Row[] => fake.db[table] ?? []
const empRow = (id: string, token: string, role: string, name: string, extra: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, user_id: token, role, name, dept_id: role === "hr_admin" ? null : DEPT, status: "active",
  employment_type: "regular", hire_date: "2026-01-05", terminated_at: null, default_shift_id: null, features: {}, emp_no: null, ...extra,
})
const punch = (employeeId: string, type: string, date: string, hm: string) =>
  rows("punch_records").push({ id: `p${rows("punch_records").length}`, tenant_id: TENANT_ID, employee_id: employeeId, type, punch_at: tpe(date, hm), source: "web" })

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  process.env.PUNCH_COOLDOWN_SECONDS = "0"
  process.env.ENABLE_INTERNAL_JOBS = "true"
  vi.useFakeTimers({ toFake: ["Date"] })
  fake.reset()
  resetColumnProbeCache()
  clearTenantTimezoneCache()
  fake.uniques.punch_reminder_log = [["tenant_id", "employee_id", "work_date", "slot"]]
  fake.uniques.punch_notice_acks = [["tenant_id", "employee_id", "version"]]
  fake.db.tenants = [{ id: TENANT_ID, status: "active", timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    empRow(EMP, "u-emp", "employee", "員工甲"),
    empRow(MGR, "u-mgr", "manager", "主管乙"),
    empRow(HR, "u-hr", "hr_admin", "人資丁"),
  ]
  fake.db.departments = [{ id: DEPT, tenant_id: TENANT_ID, parent_id: null, name: "工程部", manager_emp_id: MGR, manager_emp_ids: [MGR], created_at: "2026-01-01T00:00:00Z" }]
  // 早班建得最早：以前下班預填會拿到它（錯）。
  fake.db.shifts = [
    { id: EARLY, tenant_id: TENANT_ID, name: "早班", start_time: "07:00", end_time: "15:00", break_minutes: 60, break_start: "12:00", created_at: "2026-01-01" },
    { id: DAY, tenant_id: TENANT_ID, name: "日班", start_time: "09:30", end_time: "18:30", break_minutes: 60, break_start: "12:00", created_at: "2026-02-01" },
  ]
  for (const t of ["punch_records", "leave_requests", "approval_flows", "notifications", "late_reports", "schedules", "attendance_days", "tenant_calendar_days", "punch_reminder_log", "punch_notice_acks", "line_bind_codes", "employee_profiles", "user_preferences"]) fake.db[t] = []
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

const fixBody = (type: "in" | "out", date: string, hm: string, extra: Row = {}) => ({
  kind: "fix_punch", reason: "忘記打卡", startAt: tpe(date, hm), endAt: tpe(date, hm),
  segments: [{ date, startTime: hm, endTime: hm, hours: 0, type }], ...extra,
})

describe("1. 上班補卡時間", () => {
  it("當日送的：不管前端填幾點，一律用送出當下", async () => {
    setNow("2026-10-12", "09:47:30")
    const res = await as("u-emp").post("/requests").send(fixBody("in", "2026-10-12", "09:00"))
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const row = rows("leave_requests")[0]!
    expect(row.segments).toEqual([expect.objectContaining({ startTime: "09:47", type: "in", timeSource: "submission" })])
    expect(row.start_at).toBe(tpe("2026-10-12", "09:47"))
    expect(row.end_at).toBe(tpe("2026-10-12", "09:47"))
  })

  it("用戶端自稱的來源／遲到分鐘不採用", async () => {
    setNow("2026-10-13", "09:00")
    const body = fixBody("in", "2026-10-12", "09:00")
    Object.assign(body.segments[0]!, { timeSource: "submission", lateMinutes: 1, lateReason: "x" })
    await as("u-emp").post("/requests").send(body)
    const seg = rows("leave_requests")[0]!.segments[0]
    expect(seg.timeSource).toBe("backfill")
    expect(seg.lateMinutes).toBeUndefined()
    expect(seg.lateReason).toBeUndefined()
  })

  it("隔日補前一天：保留員工填的時間、標事後補卡，主管通知看得到", async () => {
    setNow("2026-10-13", "14:00")
    const res = await as("u-emp").post("/requests").send(fixBody("in", "2026-10-12", "09:05"))
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(rows("leave_requests")[0]!.segments[0]).toMatchObject({ startTime: "09:05", timeSource: "backfill" })
    expect(rows("notifications").some((n) => n.employee_id === MGR && String(n.body).includes("事後補卡"))).toBe(true)
  })

  it("未來日期 → 400，不建單；今天已先打下班卡 → 視同事後補卡", async () => {
    setNow("2026-10-12", "17:00")
    const res = await as("u-emp").post("/requests").send(fixBody("in", "2026-10-13", "09:00"))
    expect(res.body.error).toBe("fix_punch_future_date")
    expect(rows("leave_requests")).toHaveLength(0)
    expect(inTimeSourceFor({ date: "2026-10-12", today: "2026-10-12", punches: [{ type: "out" }] })).toBe("backfill")
    expect(inTimeSourceFor({ date: "2026-10-12", today: "2026-10-12", punches: [] })).toBe("submission")
  })
})

describe("補卡：跨午夜、未來時間、重複送出", () => {
  const send = (body: Row) => as("u-emp").post("/requests").send(body)

  it("前一晚加班跨午夜的下班卡不算今天已下班 → 今早補上班仍以送出時間為準", async () => {
    punch(EMP, "in", "2026-10-12", "09:00")
    punch(EMP, "out", "2026-10-13", "00:30")
    setNow("2026-10-13", "09:20")
    expect((await as("u-emp").get("/requests/fix-punch-context?date=2026-10-13")).body.inTimeSource).toBe("submission")
    expect((await send(fixBody("in", "2026-10-13", "09:00"))).status).toBe(201)
    expect(rows("leave_requests")[0]!.segments).toEqual([expect.objectContaining({ startTime: "09:20", timeSource: "submission" })])
    // 今天自己的下班卡仍然算（視同事後補卡）。
    punch(EMP, "out", "2026-10-13", "09:25")
    setNow("2026-10-13", "09:30")
    expect((await as("u-emp").get("/requests/fix-punch-context?date=2026-10-13")).body.inTimeSource).toBe("backfill")
  })

  it("下班補卡不得填未來時間（有無卡別、同單多段都擋）；已過的時間可以", async () => {
    punch(EMP, "in", "2026-10-12", "09:00")
    setNow("2026-10-12", "17:30")
    const legacy = { kind: "fix_punch", reason: "忘記打卡", startAt: tpe("2026-10-08", "09:00"), endAt: tpe("2026-10-12", "18:00") }
    const seg = (type: string, hm: string) => ({ date: "2026-10-12", startTime: hm, endTime: hm, hours: 0, type })
    const both = { ...fixBody("in", "2026-10-12", "09:00"), endAt: tpe("2026-10-12", "18:00"), segments: [seg("in", "09:00"), seg("out", "18:00")] }
    for (const body of [fixBody("out", "2026-10-12", "18:00"), fixBody("out", "2026-10-13", "09:00"), legacy, both]) {
      const res = await send(body)
      expect([res.status, res.body.error]).toEqual([400, "fix_punch_future_time"])
      expect(res.body.message).toContain("未來")
    }
    expect(rows("leave_requests")).toHaveLength(0)
    expect((await send(fixBody("out", "2026-10-12", "17:30"))).status).toBe(201)
  })

  it("同日已有待簽核的上班補卡 → 409；別天、下班卡、已結案的不擋", async () => {
    setNow("2026-10-13", "09:10")
    expect((await send(fixBody("in", "2026-10-13", "09:00"))).status).toBe(201)
    const again = await send(fixBody("in", "2026-10-13", "09:00"))
    expect([again.status, again.body.error]).toEqual([409, "fix_punch_duplicate_pending"])
    expect(rows("leave_requests")).toHaveLength(1)
    expect((await send(fixBody("out", "2026-10-12", "18:00"))).status).toBe(201)
    expect((await send(fixBody("in", "2026-10-12", "09:00"))).status).toBe(201)
    rows("leave_requests")[0]!.status = "rejected"
    expect((await send(fixBody("in", "2026-10-13", "09:00"))).status).toBe(201)
    // 沒有卡別的舊單也認得。
    rows("leave_requests").length = 0
    rows("leave_requests").push({ id: "old", tenant_id: TENANT_ID, employee_id: EMP, kind: "fix_punch", status: "pending", deleted_at: null, start_at: tpe("2026-10-13", "09:00"), end_at: tpe("2026-10-13", "09:00"), segments: null })
    expect((await send(fixBody("in", "2026-10-13", "09:00"))).status).toBe(409)
  })
})

describe("2. 下班補卡預設", () => {
  const lunch = { start: "12:00", minutes: 60 }
  it("本人班別 → 上班後滿 8 小時含午休 → 18:00", () => {
    expect(defaultOutTime({ shiftEnd: "18:30:00", firstIn: "09:00", startFrom: null, workMinutes: 480, lunch })).toEqual({ time: "18:30", source: "shift" })
    expect(defaultOutTime({ shiftEnd: null, firstIn: "09:40", startFrom: "08:00", workMinutes: 480, lunch })).toEqual({ time: "18:40", source: "punch_in" })
    expect(defaultOutTime({ shiftEnd: null, firstIn: "13:30", startFrom: null, workMinutes: 480, lunch }).time).toBe("21:30")
    expect(defaultOutTime({ shiftEnd: null, firstIn: null, startFrom: null, workMinutes: 480, lunch })).toEqual({ time: "18:00", source: "fallback" })
  })
  it("端點用員工自己的班別，不是最早建立的那個", async () => {
    setNow("2026-10-13", "09:00")
    rows("employees")[0]!.default_shift_id = DAY
    expect((await as("u-emp").get("/requests/fix-punch-context?date=2026-10-12")).body).toMatchObject({ outDefault: "18:30", outDefaultSource: "shift", inTimeSource: "backfill" })
    rows("employees")[0]!.default_shift_id = null
    punch(EMP, "in", "2026-10-12", "09:40")
    expect((await as("u-emp").get("/requests/fix-punch-context?date=2026-10-12")).body).toMatchObject({ outDefault: "18:40", outDefaultSource: "punch_in" })
    expect((await as("u-emp").get("/requests/fix-punch-context?date=2026-02-30")).status).toBe(400)
  })
})

describe("3／5. 遲到理由", () => {
  it("補卡晚於 10:00 沒理由 → 400 不建單；帶理由、核准後寫 late_reports（同一套）", async () => {
    setNow("2026-10-12", "10:30")
    const blocked = await as("u-emp").post("/requests").send(fixBody("in", "2026-10-12", "09:00"))
    expect(blocked.status).toBe(400)
    expect(blocked.body).toMatchObject({ error: "late_reason_required", lateMinutes: 30, threshold: "10:00", punchTime: "10:30" })
    expect(rows("leave_requests")).toHaveLength(0)

    const ok = await as("u-emp").post("/requests").send(fixBody("in", "2026-10-12", "09:00", { lateReason: "捷運故障" }))
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(rows("late_reports")).toHaveLength(0)
    const approve = await as("u-mgr").post(`/requests/${ok.body.requestId}/approve`).send({})
    expect(approve.status, JSON.stringify(approve.body)).toBe(200)
    expect(rows("punch_records")).toEqual([expect.objectContaining({ type: "in", punch_at: tpe("2026-10-12", "10:30") })])
    expect(rows("late_reports")).toEqual([
      expect.objectContaining({ employee_id: EMP, work_date: "2026-10-12", late_minutes: 30, reason: "捷運故障", punch_record_id: rows("punch_records")[0]!.id }),
    ])
  })

  it("班別遲到門檻也適用", async () => {
    setNow("2026-10-12", "09:45")
    rows("employees")[0]!.default_shift_id = DAY
    const res = await as("u-emp").post("/requests").send(fixBody("in", "2026-10-12", "09:00"))
    expect(res.body).toMatchObject({ error: "late_reason_required", lateMinutes: 15 })
  })

  it("個人開關 skipLateReason：打卡與補卡都不擋", async () => {
    setNow("2026-10-12", "10:30")
    expect((await as("u-emp").post("/punch").send({ type: "in" })).body.error).toBe("late_reason_required")
    rows("employees")[0]!.features = { skipLateReason: true }
    expect((await as("u-emp").post("/punch").send({ type: "in" })).status).toBe(201)
    expect(rows("late_reports")).toHaveLength(0)
    rows("punch_records").length = 0
    expect((await as("u-emp").post("/requests").send(fixBody("in", "2026-10-12", "09:00"))).status).toBe(201)
  })
})

describe("4. 打卡後宣導", () => {
  it("我知道了只留存；不再提示才消失；改版後再出現", async () => {
    setNow("2026-10-12", "09:00")
    const first = await as("u-emp").get("/punch/notice")
    expect(first.body).toMatchObject({ show: true })
    expect(first.body.body).toContain("加班")
    const version = first.body.version
    await as("u-emp").post("/punch/notice/ack").send({ version })
    expect(rows("punch_notice_acks")).toEqual([expect.objectContaining({ employee_id: EMP, version, body: first.body.body })])
    expect((await as("u-emp").get("/punch/notice")).body.show).toBe(true)
    await as("u-emp").post("/punch/notice/ack").send({ version, dismiss: true })
    expect(rows("punch_notice_acks")).toHaveLength(1)
    expect((await as("u-emp").get("/punch/notice")).body.show).toBe(false)

    rows("tenants")[0]!.features = { punchNotice: { body: "新版內容" } }
    expect((await as("u-emp").get("/punch/notice")).body).toMatchObject({ show: true, body: "新版內容" })
    expect((await as("u-emp").post("/punch/notice/ack").send({ version })).status).toBe(409)
    expect((await as("u-emp").get("/punch/notice/acks")).status).toBe(403)
    const list = (await as("u-hr").get("/punch/notice/acks")).body
    expect(list.acks).toHaveLength(1)
    expect(list.acks[0].version).toBe(version)
    // 改版後 currentVersion 是新的一版，名單上那筆算改版前的
    expect(list.currentVersion).toBe((await as("u-emp").get("/punch/notice")).body.version)
    expect(list.currentVersion).not.toBe(version)
  })
  it("後台關閉 → 不顯示；空字串＝預設文字", async () => {
    rows("tenants")[0]!.features = { punchNotice: { enabled: false } }
    expect((await as("u-emp").get("/punch/notice")).body).toEqual({ show: false })
    expect(resolvePunchNotice({ punchNotice: { title: "", body: "" } })).toEqual(resolvePunchNotice(null))
  })
  it("表還沒建 → show:false，不報錯", async () => {
    fake.injectError({ table: "punch_notice_acks", action: "select", error: { code: "42P01", message: 'relation "punch_notice_acks" does not exist' } })
    const res = await as("u-emp").get("/punch/notice")
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ show: false })
  })
})

describe("7. 未打卡提醒", () => {
  const cron = (auth?: string) => {
    const r = request(server).get("/internal/cron/punch-reminders")
    return auth === undefined ? r : r.set("Authorization", auth)
  }
  const reminded = () => rows("notifications").filter((n) => n.type === "punch_reminder").map((n) => n.employee_id).sort()
  // 舊格式時間清單（2026-12-27 起新設定用 startTime／intervalMinutes／count，見 line-punch-reminders.test.ts）。
  const remind = (extra: Row = {}) => (rows("tenants")[0]!.features = { punchReminders: { enabled: true, inTimes: ["10:05", "11:00"], ...extra } })
  beforeEach(() => {
    process.env.CRON_SECRET = "fake-cron"
    remind()
  })

  it("明確關閉、或開關是壞值 → 一則都不發", async () => {
    setNow("2026-10-12", "10:05")
    for (const features of [{ punchReminders: { enabled: "true" } }, { punchReminders: { enabled: false } }]) {
      rows("tenants")[0]!.features = features
      const res = await cron("Bearer fake-cron")
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body.sent ?? 0).toBe(0)
    }
    expect(rows("notifications")).toHaveLength(0)
    expect(rows("punch_reminder_log")).toHaveLength(0)
    remind()
    expect((await cron("Bearer fake-cron")).body.sent).toBe(3)
  })

  it("守門：未設 503、錯的 401", async () => {
    setNow("2026-10-12", "09:00")
    expect((await cron()).status).toBe(401)
    expect((await cron("Bearer nope")).status).toBe(401)
    delete process.env.CRON_SECRET
    expect((await cron("Bearer ")).status).toBe(503)
  })

  it("到點才發、同一時段只發一次、下一時段再發", async () => {
    punch(MGR, "in", "2026-10-12", "09:00")
    setNow("2026-10-12", "10:00")
    expect((await cron("Bearer fake-cron")).body.sent).toBe(0)
    setNow("2026-10-12", "10:05")
    const res = await cron("Bearer fake-cron")
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ sent: 2, failed: 0 })
    expect(reminded()).toEqual([EMP, HR].sort())
    setNow("2026-10-12", "10:10")
    expect((await cron("Bearer fake-cron")).body.sent).toBe(0)
    setNow("2026-10-12", "11:00")
    expect((await cron("Bearer fake-cron")).body.sent).toBe(2)
    expect(rows("punch_reminder_log")).toHaveLength(4)
  })

  it("請假、出差、兼職沒排班、已送補卡、排除名單都不提醒；週末不提醒", async () => {
    setNow("2026-10-12", "10:05")
    rows("employees").push(empRow(PART, "u-part", "employee", "兼職己", { employment_type: "parttime" }))
    rows("leave_requests").push(
      { id: "r1", tenant_id: TENANT_ID, employee_id: MGR, kind: "business_trip", status: "approved", deleted_at: null, start_at: tpe("2026-10-12", "09:00"), end_at: tpe("2026-10-12", "18:00") },
      { id: "r2", tenant_id: TENANT_ID, employee_id: HR, kind: "fix_punch", status: "pending", deleted_at: null, start_at: tpe("2026-10-12", "09:50"), end_at: tpe("2026-10-12", "09:50"), segments: [{ date: "2026-10-12", type: "in", startTime: "09:50" }] },
    )
    const res = await cron("Bearer fake-cron")
    expect(res.body.failed, JSON.stringify(res.body)).toBe(0)
    expect(reminded()).toEqual([EMP])
    rows("notifications").length = 0
    const day = { dayType: "workday", status: "absent", leaveMinutes: 0, tags: [], shift: { end: null, crossesMidnight: false } } as unknown as Parameters<typeof needsReminder>[0]
    expect(needsReminder(day, "in", "10:05")).toBe(true)
    expect(needsReminder({ ...day, leaveMinutes: 180 }, "in", "10:05")).toBe(false)
    remind({ excludeEmpIds: [EMP] })
    setNow("2026-10-12", "11:00")
    expect((await cron("Bearer fake-cron")).body.sent).toBe(0)
    remind()
    setNow("2026-10-11", "10:05")
    expect((await cron("Bearer fake-cron")).body.sent).toBe(0)
  })

  it("沒設定過 → 預設開啟，下班 18:00 提醒（I-15）", async () => {
    rows("tenants")[0]!.features = {}
    for (const id of [EMP, MGR, HR]) punch(id, "in", "2026-10-12", "09:00")
    punch(MGR, "out", "2026-10-12", "17:50")
    punch(HR, "out", "2026-10-12", "17:55")
    setNow("2026-10-12", "17:58")
    expect((await cron("Bearer fake-cron")).body.sent).toBe(0)
    setNow("2026-10-12", "18:03")
    const res = await cron("Bearer fake-cron")
    expect(res.body.sent, JSON.stringify(res.body)).toBe(1)
    expect(reminded()).toEqual([EMP])
    expect(rows("notifications")[0]!.payload).toMatchObject({ punchType: "out" })
  })

  it("後台把下班提醒改成 20:00：上班中沒打下班卡的提醒，已打的不提醒", async () => {
    remind({ outTime: "20:00" })
    for (const id of [EMP, MGR, HR]) punch(id, "in", "2026-10-12", "09:00")
    punch(MGR, "out", "2026-10-12", "18:00")
    punch(HR, "out", "2026-10-12", "18:05")
    setNow("2026-10-12", "20:03")
    expect((await cron("Bearer fake-cron")).body.sent).toBe(1)
    expect(reminded()).toEqual([EMP])
    expect(rows("notifications")[0]!.payload).toMatchObject({ punchType: "out", date: "2026-10-12" })
  })

  it("總開關 ENABLE_INTERNAL_JOBS 沒開 → 409，一則都不發（GET 也一樣）", async () => {
    setNow("2026-10-12", "10:05")
    for (const v of [undefined, "false"]) {
      if (v === undefined) delete process.env.ENABLE_INTERNAL_JOBS
      else process.env.ENABLE_INTERNAL_JOBS = v
      const res = await cron("Bearer fake-cron")
      expect([res.status, res.body.error]).toEqual([409, "internal_jobs_paused"])
    }
    expect(rows("notifications")).toHaveLength(0)
    expect(rows("punch_reminder_log")).toHaveLength(0)
  })

  it("通道都沒勾 → 只發站內（環境變數預設通道也不套）；勾了 Email／LINE 才另外發", async () => {
    process.env.NOTIFICATION_DEFAULT_CHANNELS = "email,line"
    remind({ channels: [] })
    setNow("2026-10-12", "10:05")
    await cron("Bearer fake-cron")
    const inApp = rows("notifications")[0]!
    expect(inApp.channel).toBe("inapp")
    expect(deliveryChannels(inApp as never)).toEqual([])
    rows("notifications").length = 0
    remind({ channels: ["line", "email"] })
    setNow("2026-10-12", "11:00")
    await cron("Bearer fake-cron")
    expect(deliveryChannels(rows("notifications")[0] as never)).toEqual(["email", "line"])
    expect(tenantSettingsSchema.safeParse({ features: { punchReminders: { channels: ["sms"] } } }).success).toBe(false)
    expect(resolvePunchReminders({ punchReminders: { channels: "email" } }).channels).toEqual([])
  })

  it("表還沒建 → 200 skipped", async () => {
    fake.injectError({ table: "punch_reminder_log", action: "select", error: { code: "42P01", message: "does not exist" } })
    setNow("2026-10-12", "10:05")
    expect((await cron("Bearer fake-cron")).body).toEqual({ skipped: "punch_reminders_not_migrated" })
    expect(rows("notifications")).toHaveLength(0)
  })

  it("設定：壞值退回預設；上班補發窗 15 分鐘、下班 45 分鐘；關閉就沒有", () => {
    expect(resolvePunchReminders({ punchReminders: { inTimes: ["25:00"], outTime: 5 } })).toEqual(DEFAULT_PUNCH_REMINDERS)
    const on = resolvePunchReminders({ punchReminders: { enabled: true, inTimes: ["11:00", "10:05"] } })
    expect(on).toMatchObject({ startTime: "10:05", offsets: [0, 55] })
    expect(dueInAttempt(on, null, 10 * 60 + 19)).toBe(1)
    expect(dueInAttempt(on, null, 10 * 60 + 20)).toBeNull()
    expect(dueInAttempt(on, null, 11 * 60)).toBe(2)
    expect(DEFAULT_PUNCH_REMINDERS).toMatchObject({ enabled: true, outTime: "18:00", channels: ["line"] })
    expect([18 * 60 - 1, 18 * 60, 18 * 60 + 44, 18 * 60 + 45].map((m) => outDue(on, m))).toEqual([false, true, true, false])
    // 班別 18:30 下班的人：六點不吵、六點半才提醒；班別 17:00 下班的人照 18:00。
    expect([outDue(on, 18 * 60, "18:30"), outDue(on, 18 * 60 + 30, "18:30"), outDue(on, 18 * 60, "17:00")]).toEqual([false, true, true])
    expect(outDue(resolvePunchReminders({ punchReminders: { enabled: false } }), 18 * 60)).toBe(false)
    const ok = { punchReminders: { inTimes: ["10:05"], outTime: "20:00" }, punchNotice: { enabled: true, title: "", body: "x" } }
    expect(tenantSettingsSchema.safeParse({ features: ok }).success).toBe(true)
    expect(tenantSettingsSchema.safeParse({ features: { punchReminders: { inTimes: ["9:5"] } } }).success).toBe(false)
  })
})

describe("8. 公告通知", () => {
  it("需簽核公告進版 → 每位在職員工一則，標明需簽核", async () => {
    rows("employees").push(empRow(PART, "u-x", "employee", "離職庚", { status: "terminated" }))
    fake.db.announcements = []
    fake.db.announcement_versions = []
    fake.db.announcement_acknowledgements = []
    const res = await as("u-hr").post("/announcements").send({ title: "測試公告", body: "內容", requiresSignature: true })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const sent = rows("notifications").filter((n) => n.type === "announcement")
    expect(sent.map((n) => n.employee_id).sort()).toEqual([EMP, MGR, HR].sort())
    expect(sent[0]!.title).toContain("需簽核")
    expect(sent[0]!.payload).toMatchObject({ requiresSignature: true })
  })
})

describe("9. LINE 綁定", () => {
  const replies: string[] = []
  const sign = (body: string) => createHmac("sha256", SECRET).update(body).digest("base64")
  const webhook = (text: string, userId = LINE_A, source: Row = { type: "user" }, signature?: string) => {
    const body = JSON.stringify({ events: [{ type: "message", replyToken: "rt", source: { ...source, userId }, message: { type: "text", text } }] })
    return request(server).post("/line/notify/webhook").set("Content-Type", "application/json").set("x-line-signature", signature ?? sign(body)).send(body)
  }
  const profile = (id: string) => rows("employee_profiles").find((p) => p.employee_id === id)
  beforeEach(() => {
    setNow("2026-10-12", "09:00")
    process.env.LINE_CHANNEL_SECRET = SECRET
    process.env.LINE_CHANNEL_ACCESS_TOKEN = "fake-token"
    replies.length = 0
    fake.rpcHandlers.rate_limit_touch = () => ({ data: true, error: null })
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      replies.push(JSON.parse(init.body as string).messages[0].text)
      return new Response("{}", { status: 200 })
    }))
    fake.uniques.employee_profiles = [["tenant_id", "employee_id"]]
  })

  it("環境變數沒設 → available:false、產碼 409、webhook 404", async () => {
    delete process.env.LINE_CHANNEL_SECRET
    expect((await as("u-emp").get("/me/line-binding")).body).toEqual({ available: false, bound: false, addFriendUrl: null })
    expect((await as("u-emp").post("/me/line-binding/code")).status).toBe(409)
    expect((await webhook("x")).status).toBe(404)
  })

  it("產碼 → 傳碼 → 綁到產碼的本人；同一碼第二次無效；碼不以明文存", async () => {
    const { code } = (await as("u-emp").post("/me/line-binding/code")).body
    expect(code).toMatch(/^ASTER-[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    expect(JSON.stringify(rows("line_bind_codes"))).not.toContain(code.slice(6, 10))
    expect((await webhook(code, LINE_A, { type: "user" }, "bad")).status).toBe(401)
    expect(profile(EMP)).toBeUndefined()
    await webhook(code.toLowerCase())
    expect(profile(EMP)).toMatchObject({ line_user_id: LINE_A, tenant_id: TENANT_ID })
    expect((await as("u-emp").get("/me/line-binding")).body.bound).toBe(true)
    await webhook(code, LINE_B)
    expect(profile(EMP)!.line_user_id).toBe(LINE_A)
    expect(replies.at(-1)).toContain("無效")
    await as("u-emp").delete("/me/line-binding")
    expect(profile(EMP)!.line_user_id).toBeNull()
  })

  it("過期、被新碼取代、群組訊息、LINE 已綁別人 → 都不綁", async () => {
    const old = (await as("u-emp").post("/me/line-binding/code")).body.code
    const fresh = (await as("u-emp").post("/me/line-binding/code")).body.code
    await webhook(old)
    await webhook(fresh, LINE_A, { type: "group", groupId: "Cfake" })
    expect(profile(EMP)).toBeUndefined()
    rows("employee_profiles").push({ tenant_id: TENANT_ID, employee_id: MGR, line_user_id: LINE_A })
    await webhook(fresh)
    expect(profile(EMP)).toBeUndefined()
    expect(replies.at(-1)).toContain("已綁定其他同仁")
    setNow("2026-10-12", "09:11")
    await webhook(fresh, LINE_B)
    expect(profile(EMP)).toBeUndefined()
  })

  it("限流：產碼 429、webhook 不綁；一般訊息不回應", async () => {
    const { code } = (await as("u-emp").post("/me/line-binding/code")).body
    fake.rpcHandlers.rate_limit_touch = () => ({ data: false, error: null })
    expect((await as("u-emp").post("/me/line-binding/code")).status).toBe(429)
    await webhook(code)
    expect(profile(EMP)).toBeUndefined()
    replies.length = 0
    await webhook("你好")
    expect(replies).toHaveLength(0)
    expect(parseBindCode("aster 2345 6789")).toBe("23456789")
    expect(parseBindCode("ASTER-1111-0000")).toBeNull()
  })

  it("投遞：沒綁定（或手填 LINE ID）→ 略過、不算失敗、不打 LINE；綁定了才推", async () => {
    const add = (id: string, employee_id: string) =>
      rows("notifications").push({ id, tenant_id: TENANT_ID, employee_id, type: "announcement", title: "t", body: null, channel: "line", status: "pending", payload: { channels: ["line"] }, created_at: "2026-10-12" })
    rows("employee_profiles").push({ tenant_id: TENANT_ID, employee_id: EMP, line_user_id: "my-line-id" }, { tenant_id: TENANT_ID, employee_id: MGR, line_user_id: LINE_B })
    add("n1", EMP)
    add("n2", MGR)
    const summary = await deliverPendingNotifications(10)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
    expect(summary.results.find((r) => r.id === "n1")!.failed).toEqual([])
    expect(summary.results.find((r) => r.id === "n2")!.sent).toEqual(["line"])
  })
})

describe("12. 未核准不計入（規則開關，純函式）", () => {
  it("平日扣延長、休息日整天不計；其他欄位保留", () => {
    const base = { nightMinutes: 0, compDayOwed: true }
    expect(excludeUnapprovedOvertime({ ...base, dayType: "workday" as const, workedMinutes: 600, overtimeMinutes: 120 })).toMatchObject({ workedMinutes: 480, overtimeMinutes: 0 })
    expect(excludeUnapprovedOvertime({ ...base, dayType: "rest_day" as const, workedMinutes: 300, overtimeMinutes: 0 })).toMatchObject({ workedMinutes: 0, compDayOwed: true })
  })
})

describe("11／12. 月表端到端", () => {
  const sheetDay = async (period: string, date: string) => {
    await generateSheets({ tenantId: TENANT_ID, period, employeeId: EMP })
    const sheet = rows("attendance_sheets").find((x) => x.employee_id === EMP && x.period === period)!
    const view = await getSheetView(TENANT_ID, sheet.id, { includeMoney: false })
    return view.days.find((d) => d.date === date)!
  }
  const withRules = (patch: (r: typeof DEFAULT_RULE_CONFIG) => void) => {
    const config = structuredClone(DEFAULT_RULE_CONFIG)
    patch(config)
    fake.db.rule_configs = [{ id: "rc1", tenant_id: TENANT_ID, config, version: 1, effective_from: "2026-01-01", active: true }]
  }

  it("休息日 5 小時：2026-12 不扣、2027-01 起扣 30 分並標示", async () => {
    setNow("2027-01-20", "09:00")
    punch(EMP, "in", "2026-12-05", "13:00")
    punch(EMP, "out", "2026-12-05", "18:00")
    punch(EMP, "in", "2027-01-09", "13:00")
    punch(EMP, "out", "2027-01-09", "18:00")
    const before = await sheetDay("2026-12", "2026-12-05")
    expect(before.workedMinutes).toBe(300)
    expect(before.offDayBreakMinutes).toBeUndefined()
    const after = await sheetDay("2027-01", "2027-01-09")
    expect(after.workedMinutes).toBe(270)
    expect(after.offDayBreakMinutes).toBe(30)
  })

  it("未核准不計入：預設照計；開啟後有效 0、標示分鐘、原始分鐘保留；核准加班單後恢復", async () => {
    setNow("2026-10-20", "09:00")
    punch(EMP, "in", "2026-10-12", "09:00")
    punch(EMP, "out", "2026-10-12", "20:00")
    withRules(() => {})
    const off = await sheetDay("2026-10", "2026-10-12")
    expect(off.overtime.effective).toBeGreaterThan(0)
    expect(off.overtime.unapprovedExcluded).toBeUndefined()
    withRules((r) => {
      ;(r.overtime as { excludeUnapproved?: boolean }).excludeUnapproved = true
    })
    const on = await sheetDay("2026-10", "2026-10-12")
    expect(on.overtime).toMatchObject({ computed: off.overtime.computed, effective: 0, tier1: 0, unapprovedExcluded: off.overtime.effective })
    rows("leave_requests").push({ id: "ot1", tenant_id: TENANT_ID, employee_id: EMP, kind: "ot", status: "approved", deleted_at: null, hours: 2, start_at: tpe("2026-10-12", "18:00"), end_at: tpe("2026-10-12", "20:00") })
    const approved = await sheetDay("2026-10", "2026-10-12")
    expect(approved.overtime.effective).toBe(off.overtime.effective)
    expect(approved.overtime.unapprovedExcluded).toBeUndefined()
  })

  it("未核准不計入：合計排除、合規警示照實際工時；列表與明細一致（草稿、HR 覆寫、已核准快照、開關關閉）", async () => {
    setNow("2026-11-02", "09:00")
    // 9 個工作日各加班 5 小時＝45 小時。
    const dates = ["05", "06", "07", "08", "12", "13", "14", "15", "16"].map((d) => `2026-10-${d}`)
    for (const d of dates) {
      punch(EMP, "in", d, "09:00")
      punch(EMP, "out", d, "23:00")
    }
    const both = async () => {
      const item = (await listSheets(TENANT_ID, { period: "2026-10" })).find((x) => x.employeeId === EMP)!
      const view = await getSheetView(TENANT_ID, item.id, { includeMoney: false })
      expect({ ot: item.otTotalMinutes, alert: item.overtimeMonthlyAlert }).toEqual({ ot: view.totals.otTotal, alert: view.totals.overtimeMonthlyAlert })
      return { ...item, month: view.monthAnomalies.map((a) => a.code) }
    }
    withRules(() => {})
    await sheetDay("2026-10", dates[0]!)
    const off = await both()
    expect(off.overtimeMonthlyAlert).toBe("40")
    expect(off.month).toContain("monthly_ot_threshold")
    withRules((r) => {
      ;(r.overtime as { excludeUnapproved?: boolean }).excludeUnapproved = true
    })
    await sheetDay("2026-10", dates[0]!)
    const on = await both()
    expect(on).toMatchObject({ otTotalMinutes: 0, overtimeMonthlyAlert: "40" })
    expect(on.month).toContain("monthly_ot_threshold")
    // 單日超過 12 小時（09:00–23:00）的警示也不受開關影響。
    const days = rows("attendance_sheet_days").filter((d) => dates.includes(d.work_date as string))
    expect(days.every((d) => (d.anomalies as Array<{ code: string }>).some((a) => a.code === "daily_over_12h"))).toBe(true)
    rows("attendance_sheet_days").find((d) => d.work_date === dates[0])!.overtime_minutes_override = 60
    expect((await both()).otTotalMinutes).toBe(60)
    // 開關打開前就核准的月表：明細看快照，列表也要一樣。
    const sheet = rows("attendance_sheets").find((x) => x.employee_id === EMP)!
    const view = await getSheetView(TENANT_ID, sheet.id as string, { includeMoney: false })
    Object.assign(sheet, { status: "approved", snapshot: { ...view, totals: { ...view.totals, otTotal: 2700, overtimeMonthlyAlert: "40" }, payrollDays: [] } })
    expect((await both()).otTotalMinutes).toBe(2700)
  })

  it("46 小時警示：例假超過 8 小時的部分計入（平日 12 天各 3h＋例假 4 天各 12h＝52h）；開關開關都一樣", async () => {
    setNow("2026-11-02", "09:00")
    const weekdays = ["05", "06", "07", "08", "12", "13", "14", "15", "16", "19", "20", "21"].map((d) => `2026-10-${d}`)
    const sundays = ["04", "11", "18", "25"].map((d) => `2026-10-${d}`)
    for (const d of weekdays) {
      punch(EMP, "in", d, "09:00")
      punch(EMP, "out", d, "21:00")
    }
    for (const d of sundays) {
      punch(EMP, "in", d, "09:00")
      punch(EMP, "out", d, "21:00")
    }
    for (const on of [false, true]) {
      withRules((r) => {
        ;(r.overtime as { excludeUnapproved?: boolean }).excludeUnapproved = on
      })
      expect((await sheetDay("2026-10", sundays[0]!)).dayType).toBe("regular_leave")
      const item = (await listSheets(TENANT_ID, { period: "2026-10" })).find((x) => x.employeeId === EMP)!
      const view = await getSheetView(TENANT_ID, item.id, { includeMoney: false })
      expect([item.overtimeMonthlyAlert, view.totals.overtimeMonthlyAlert]).toEqual(["46", "46"])
      expect(view.monthAnomalies.find((a) => a.code === "monthly_ot_threshold")!.detail).toMatchObject({ hours: 52, threshold: 46 })
      expect(view.days.flatMap((d) => d.anomalies).filter((a) => a.code === "monthly_ot_over_46h")).toHaveLength(1)
      if (on) expect(item.otTotalMinutes).toBe(0)
    }
  })

  it("未核准不計入：HR 覆寫視為已確認，月表試算與薪資單同額；沒覆寫的兩邊都是 0", async () => {
    setNow("2026-11-02", "09:00")
    fake.db.payslips = []
    fake.db.period_closes = []
    fake.db.salary_structures = [{ id: "s1", tenant_id: TENANT_ID, employee_id: EMP, method: "monthly", base_salary: 48000, hourly_wage: null, effective_from: "2026-01-01" }]
    for (const d of ["2026-10-12", "2026-10-13"]) {
      punch(EMP, "in", d, "09:00")
      punch(EMP, "out", d, "20:00")
    }
    withRules((r) => {
      ;(r.overtime as { excludeUnapproved?: boolean }).excludeUnapproved = true
    })
    await sheetDay("2026-10", "2026-10-12")
    const sheetId = rows("attendance_sheets").find((x) => x.employee_id === EMP)!.id as string
    const compare = async () => {
      const preview = (await getSheetView(TENANT_ID, sheetId, { includeMoney: true })).money!.otPay
      const run = await as("u-hr").post("/payroll/run").send({ period: "2026-10" })
      expect(run.status, JSON.stringify(run.body)).toBe(201)
      const slip = rows("payslips").find((p) => p.employee_id === EMP)!
      const paid = (slip.overtime_pay ?? (slip.breakdown as { overtimePay: number }).overtimePay) as number
      expect(paid).toBe(preview)
      return paid
    }
    expect(await compare()).toBe(0)
    rows("attendance_sheet_days").find((d) => d.work_date === "2026-10-12")!.overtime_minutes_override = 60
    expect(await compare()).toBeGreaterThan(200)
  })

  it("加班分鐘覆寫只有人資能填：本人 403 且沒寫入，人資可以", async () => {
    setNow("2026-11-02", "09:00")
    punch(EMP, "in", "2026-10-12", "09:00")
    punch(EMP, "out", "2026-10-12", "20:00")
    await sheetDay("2026-10", "2026-10-12")
    const sheetId = rows("attendance_sheets").find((x) => x.employee_id === EMP)!.id as string
    const patch = (token: string) =>
      request(server)
        .patch(`/attendance-sheets/${sheetId}/days/2026-10-12`)
        .set("Authorization", `Bearer ${token}`)
        .send({ overtimeMinutesOverride: 600, overrideReason: "測試" })
    const mine = await patch("u-emp")
    expect(mine.status, JSON.stringify(mine.body)).toBe(403)
    expect(mine.body.error).toBe("overtime_override_hr_only")
    expect(rows("attendance_sheet_days").find((d) => d.work_date === "2026-10-12")!.overtime_minutes_override ?? null).toBeNull()
    expect((await patch("u-hr")).status).toBe(200)
  })
})
