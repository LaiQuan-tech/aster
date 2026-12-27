import { createHmac } from "node:crypto"
import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，LINE／Email 全部假裝；不連任何外部服務、不寄任何通知。
vi.mock("../lib/supabase.js", async () =>
  (await import("./helpers/json-path-select.js")).withJsonPathSelect((await import("./helpers/fake-supabase.js")).fakeSupabaseModule()),
)
vi.mock("../lib/resend.js", () => ({ sendMail: vi.fn(async () => ({ id: "fake" })), isMailConfigured: () => true }))

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { internalCronRouter } from "../routes/internal-cron.js"
import { internalJobsRouter } from "../routes/internal-jobs.js"
import { lineBindingRouter, lineNotifyWebhookRouter } from "../routes/line-binding.js"
import { lineFilesRouter } from "../routes/line-files.js"
import { tenantSettingsSchema } from "../routes/tenant.js"
import { bindMessageUrl, clearLineAccountCache } from "../services/line-binding.js"
import { dueInAttempt, resolvePunchReminders, runPunchReminders } from "../services/punch-reminders.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/** LINE 連續打卡提醒（2026-12-27）。2026-10-12 是週一。⚠️ 識別碼、金鑰、LINE id 全是假值。 */
const app = express()
app.use(lineNotifyWebhookRouter, lineFilesRouter)
app.use(express.json())
app.use(internalJobsRouter, internalCronRouter, lineBindingRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
let server: Server
beforeAll(async () => {
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s))
  })
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

const DAY = "2026-10-12"
const id = (n: number) => `e2000000-0000-4000-8000-00000000000${n}`
const [A, B, C] = [id(1), id(2), id(3)]
const HR = id(9)
const lineId = (n: number) => `U${String(n).repeat(32)}`
const SHIFT10 = "f2000000-0000-4000-8000-000000000001"
const NOTIFY = { LINE_CHANNEL_SECRET: "fake-notify-secret", LINE_CHANNEL_ACCESS_TOKEN: "fake-notify-token" }
const FILES = { LINE_FILES_CHANNEL_SECRET: "fake-files-secret", LINE_FILES_CHANNEL_ACCESS_TOKEN: "fake-files-token", LINE_FILES_TENANT_ID: TENANT_ID }
const ENV_KEYS = [...Object.keys(NOTIFY), ...Object.keys(FILES), "CRON_SECRET", "ENABLE_INTERNAL_JOBS", "INTERNAL_JOB_TOKEN", "LINE_ADD_FRIEND_URL", "NOTIFICATION_DEFAULT_CHANNELS", "WEB_URL"]
const saved: Record<string, string | undefined> = {}
const rows = (t: string): Row[] => fake.db[t] ?? []
const tpe = (hm: string, date = DAY) => new Date(`${date}T${hm}:00+08:00`).toISOString()
const at = (hm: string, date = DAY) => vi.setSystemTime(new Date(tpe(hm, date)))
const emp = (eid: string, name: string, extra: Row = {}): Row => ({
  id: eid, tenant_id: TENANT_ID, user_id: `u-${eid.slice(-1)}`, role: "employee", name, dept_id: null, status: "active", employment_type: "regular",
  hire_date: "2026-01-05", terminated_at: null, default_shift_id: null, features: {}, emp_no: null, ...extra,
})
const remind = (extra: Row = {}) => (rows("tenants")[0]!.features = { punchReminders: { enabled: true, channels: ["line"], ...extra } })
const punchIn = (eid: string, hm: string) => rows("punch_records").push({ id: `p${rows("punch_records").length}`, tenant_id: TENANT_ID, employee_id: eid, type: "in", punch_at: tpe(hm), source: "web" })
const requestRow = (eid: string, kind: string, extra: Row = {}) =>
  rows("leave_requests").push({ id: `r${rows("leave_requests").length}`, tenant_id: TENANT_ID, employee_id: eid, kind, status: "approved", deleted_at: null, leave_type: null, trip_type: null, segments: null, start_at: tpe("09:00"), end_at: tpe("18:00"), ...extra })

type Push = { to: string; text: string; auth: string }
let pushes: Push[] = []
let replies: string[] = []
let pushResponse: (to: string) => globalThis.Response
let botInfo: () => globalThis.Response
/** worker 每 5 分鐘打的那一支。 */
const tick = async () => {
  const res = await request(server).post("/internal/notifications/deliver-pending").set("x-internal-job-token", "fake-job").send({ limit: 50 })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}
const reminders = () => rows("notifications").filter((n) => n.type === "punch_reminder")
const to = () => pushes.map((p) => p.to)

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  Object.assign(process.env, NOTIFY, { ENABLE_INTERNAL_JOBS: "true", INTERNAL_JOB_TOKEN: "fake-job", CRON_SECRET: "fake-cron", WEB_URL: "https://hr.example.test" })
  vi.useFakeTimers({ toFake: ["Date"] })
  fake.reset()
  resetColumnProbeCache()
  clearTenantTimezoneCache()
  clearLineAccountCache()
  fake.uniques.punch_reminder_log = [["tenant_id", "employee_id", "work_date", "slot"]]
  fake.uniques.employee_profiles = [["tenant_id", "employee_id"]]
  fake.rpcHandlers.rate_limit_touch = () => ({ data: true, error: null })
  for (const t of ["punch_records", "leave_requests", "leave_types", "departments", "notifications", "schedules", "attendance_days", "tenant_calendar_days", "special_leave_days", "punch_reminder_log", "line_bind_codes", "user_preferences", "line_file_backups"]) fake.db[t] = []
  fake.db.tenants = [{ id: TENANT_ID, status: "active", timezone: "Asia/Taipei", features: {} }]
  fake.db.shifts = [{ id: SHIFT10, tenant_id: TENANT_ID, name: "十點班", start_time: "10:00:00", end_time: "19:00:00", break_minutes: 60, break_start: "12:00", created_at: "2026-01-01" }]
  fake.db.employees = [emp(A, "員工甲"), emp(B, "員工乙")]
  fake.db.employee_profiles = [A, B].map((e, i) => ({ tenant_id: TENANT_ID, employee_id: e, line_user_id: lineId(i + 1), company_email: null, personal_email: null }))
  pushes = []
  replies = []
  pushResponse = () => Response.json({ sentMessages: [] })
  botInfo = () => Response.json({ basicId: "@fake123", displayName: "假帳號" })
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(init.body as string) : null
    if (url.endsWith("/message/push")) {
      pushes.push({ to: body.to, text: body.messages[0].text, auth: (init.headers as Record<string, string>).authorization! })
      return pushResponse(body.to)
    }
    if (url.endsWith("/message/reply")) return replies.push(body.messages[0].text), Response.json({})
    if (url.endsWith("/bot/info")) return botInfo()
    if (url.endsWith("/message/quota")) return Response.json({ type: "limited", value: 200 })
    if (url.endsWith("/quota/consumption")) return Response.json({ totalUsage: 57 })
    throw new Error(`測試不可連外：${url}`)
  }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe("時間：09:00 起每 5 分鐘、共 3 次", () => {
  it("08:59 不發；09:00、09:05、09:10 各一則；之後不再發；站內只留一則", async () => {
    remind()
    at("08:59")
    await tick()
    expect(pushes).toHaveLength(0)
    for (const [hm, n] of [["09:00", 1], ["09:05", 2], ["09:10", 3]] as const) {
      at(hm)
      const body = await tick()
      expect(body.reminders).toEqual({ sent: 2, failed: 0 })
      expect(pushes).toHaveLength(n * 2)
      expect(pushes.at(-1)!.text).toBe(`早安，你今天還沒打上班卡（第 ${n}／3 次）。已到請立即打卡；請假請補假單。\n打卡：https://hr.example.test/ess?openExternalBrowser=1`)
    }
    for (const hm of ["09:15", "09:20", "09:25", "09:30", "10:00"]) {
      at(hm)
      await tick()
    }
    expect(pushes).toHaveLength(6)
    expect(reminders()).toHaveLength(2)
    expect(reminders()[0]).toMatchObject({ title: "今天還沒有上班打卡", channel: "inapp", status: "sent" })
    expect(reminders()[0]!.payload.deliveryHistory).toHaveLength(2)
  })

  it("09:02 打卡後不再提醒；沒打的人繼續", async () => {
    remind()
    at("09:00")
    await tick()
    punchIn(A, "09:02")
    at("09:05")
    await tick()
    expect(to().sort()).toEqual([lineId(1), lineId(2), lineId(2)])
  })

  it("09:07 才第一次觸發 → 只發當下那一次；09:30 才觸發 → 不補", async () => {
    remind()
    at("09:07")
    await tick()
    expect(pushes).toHaveLength(2)
    expect(pushes[0]!.text).toContain("第 2／3 次")
    fake.db.punch_reminder_log = []
    fake.db.notifications = []
    pushes = []
    at("09:30")
    await tick()
    expect(pushes).toHaveLength(0)
    expect(reminders()).toHaveLength(0)
  })

  it("10:00 班的人從 10:00 起；比設定早的班用設定時間；彈性（最晚 10:00）的人 09:00 就提醒", async () => {
    remind()
    rows("shifts").push({ ...rows("shifts")[0]!, id: "early", start_time: "08:00:00", end_time: "17:00:00" })
    rows("employees")[1]!.default_shift_id = SHIFT10
    rows("employees").push(emp(C, "早班丙", { default_shift_id: "early" }))
    rows("employee_profiles").push({ tenant_id: TENANT_ID, employee_id: C, line_user_id: lineId(3) })
    at("09:00")
    await tick()
    expect(to().sort()).toEqual([lineId(1), lineId(3)])
    pushes = []
    for (const hm of ["09:55", "10:00", "10:05", "10:10", "10:15", "10:30"]) {
      at(hm)
      await tick()
    }
    expect(to()).toEqual([lineId(2), lineId(2), lineId(2)])
    expect(pushes[0]!.text).toContain("第 1／3 次")
  })

  it("用租戶時區（台北）判斷，不看伺服器時區", async () => {
    remind()
    // 台北 09:00 ＝ UTC 01:00；UTC 09:00 是台北 17:00。
    vi.setSystemTime(new Date("2026-10-12T09:00:00Z"))
    await tick()
    expect(pushes).toHaveLength(0)
    vi.setSystemTime(new Date("2026-10-12T01:00:00Z"))
    await tick()
    expect(pushes).toHaveLength(2)
  })

  it("純函式：新設定優先、舊清單仍可讀、壞值退回預設；間隔 7 分鐘也只取目前那次", () => {
    expect(resolvePunchReminders({ punchReminders: { enabled: true } })).toMatchObject({ startTime: "09:00", offsets: [0, 5, 10] })
    expect(resolvePunchReminders({ punchReminders: { startTime: "08:30", intervalMinutes: 10, count: 2, inTimes: ["10:05"] } })).toMatchObject({ startTime: "08:30", offsets: [0, 10] })
    expect(resolvePunchReminders({ punchReminders: { startTime: "8:30", intervalMinutes: 1, count: 99 } })).toMatchObject({ startTime: "09:00", offsets: [0, 5, 10] })
    const s = resolvePunchReminders({ punchReminders: { enabled: true, intervalMinutes: 7 } })
    expect([539, 540, 546, 547, 554, 568, 569].map((m) => dueInAttempt(s, null, m))).toEqual([null, 1, 1, 2, 3, 3, null])
    const ok = (v: Row) => tenantSettingsSchema.safeParse({ features: { punchReminders: v } }).success
    expect([ok({ startTime: "09:00", intervalMinutes: 5, count: 3 }), ok({ intervalMinutes: 4 }), ok({ count: 7 })]).toEqual([true, false, false])
  })
})

it("沒設定過提醒：預設就推 LINE；LINE 金鑰一把都沒設 → 自動只發站內，不算失敗（I-15）", async () => {
  rows("tenants")[0]!.features = {}
  at("09:00")
  await tick()
  expect(to().sort()).toEqual([lineId(1), lineId(2)])

  rows("notifications").length = 0
  rows("punch_reminder_log").length = 0
  pushes = []
  for (const k of [...Object.keys(NOTIFY), ...Object.keys(FILES)]) delete process.env[k]
  const res = await tick()
  expect(pushes).toHaveLength(0)
  expect(res.reminders).toMatchObject({ sent: 2, failed: 0 })
  expect(reminders()).toHaveLength(2)
})

describe("誰不提醒", () => {
  const cases: Array<[string, () => void]> = [
    ["整天請假", () => requestRow(A, "leave", { leave_type: "personal" })],
    ["上午半天請假", () => requestRow(A, "leave", { leave_type: "personal", end_at: tpe("12:00") })],
    ["出差", () => requestRow(A, "business_trip")],
    ["公出", () => requestRow(A, "business_trip", { trip_type: "outing" })],
    ["在家上班單", () => requestRow(A, "wfh")],
    ["已送補卡單（待簽核）", () => requestRow(A, "fix_punch", { status: "pending", segments: [{ date: DAY, type: "in", startTime: "09:00" }] })],
    ["已送請假單（待簽核）", () => requestRow(A, "leave", { status: "pending", leave_type: "personal" })],
    ["離職", () => Object.assign(rows("employees")[0]!, { status: "terminated", terminated_at: "2026-10-01" })],
    ["離職日就是今天", () => Object.assign(rows("employees")[0]!, { status: "terminated", terminated_at: DAY })],
    ["非在職狀態（留停）", () => Object.assign(rows("employees")[0]!, { status: "inactive" })],
    ["排除名單", () => remind({ excludeEmpIds: [A] })],
    ["兼職不排班", () => (rows("employees")[0]!.employment_type = "parttime")],
  ]
  it.each(cases)("%s", async (_name, arrange) => {
    remind()
    arrange()
    at("09:00")
    await tick()
    expect(to()).toEqual([lineId(2)])
    expect(reminders().map((n) => n.employee_id)).toEqual([B])
  })

  it("只送出下班補卡 → 上班照樣提醒；週日、國定假日、颱風假不提醒", async () => {
    remind()
    requestRow(A, "fix_punch", { status: "pending", segments: [{ date: DAY, type: "out", startTime: "18:00" }] })
    at("09:00")
    await tick()
    expect(pushes).toHaveLength(2)
    pushes = []
    at("09:00", "2026-10-11")
    await tick()
    expect(pushes, "週日").toHaveLength(0)
    rows("tenant_calendar_days").push({ id: "h", tenant_id: TENANT_ID, date: "2026-10-13", day_type: "fixed_holiday", name: "假日" })
    at("09:00", "2026-10-13")
    await tick()
    expect(pushes, "國定假日").toHaveLength(0)
    rows("special_leave_days").push({ id: "s", tenant_id: TENANT_ID, start_date: "2026-10-14", end_date: "2026-10-14", name: "颱風假", paid: false, scope: "all", department_ids: [], employee_ids: [], note: null, deleted_at: null })
    at("09:00", "2026-10-14")
    await tick()
    expect(pushes, "颱風假").toHaveLength(0)
  })

  it("關閉（或開關是壞值）的租戶一則都不發（也不留紀錄）", async () => {
    at("09:00")
    for (const features of [{ punchReminders: { enabled: false, channels: ["line"], startTime: "09:00" } }, { punchReminders: { enabled: "true", channels: ["line"] } }]) {
      rows("tenants")[0]!.features = features
      expect((await tick()).reminders).toEqual({ sent: 0, failed: 0 })
    }
    expect([pushes.length, rows("notifications").length, rows("punch_reminder_log").length]).toEqual([0, 0, 0])
  })
})

describe("觸發與並發", () => {
  it("deliver-pending、worker 端點、Vercel Cron 同時觸發 → 每人只發一次", async () => {
    remind()
    at("09:00")
    await Promise.all([
      tick(),
      tick(),
      request(server).post("/internal/attendance/punch-reminders").set("x-internal-job-token", "fake-job").send({}),
      request(server).get("/internal/cron/punch-reminders").set("Authorization", "Bearer fake-cron"),
      runPunchReminders(TENANT_ID),
    ])
    expect(to().sort()).toEqual([lineId(1), lineId(2)])
    expect(reminders()).toHaveLength(2)
  })

  it("佇列已塞滿別的待送通知 → 提醒仍在同一輪送出，不佔那 50 筆", async () => {
    remind()
    for (let i = 0; i < 60; i++) rows("notifications").push({ id: `q${i}`, tenant_id: TENANT_ID, employee_id: A, type: "announcement", title: "t", body: null, channel: "inapp", status: "pending", payload: { channels: [] }, created_at: "2026-10-11T00:00:00Z" })
    at("09:00")
    const body = await tick()
    expect(pushes).toHaveLength(2)
    expect(body.scanned).toBe(50)
  })

  it("提醒整個失敗 → 待送通知照樣投遞；下一輪再補", async () => {
    remind()
    rows("notifications").push({ id: "q1", tenant_id: TENANT_ID, employee_id: A, type: "announcement", title: "公告", body: null, channel: "line", status: "pending", payload: {}, created_at: "2026-10-11T00:00:00Z" })
    fake.injectError({ table: "notifications", action: "insert", error: { code: "XX000", message: "boom" } })
    at("09:00")
    const body = await tick()
    expect(body.reminders).toEqual({ sent: 0, failed: 1 })
    expect(pushes.map((p) => p.text)[0]).toContain("公告")
    expect(rows("punch_reminder_log")).toHaveLength(0)
    pushes = []
    await tick()
    expect(pushes).toHaveLength(2)
  })
})

describe("LINE 投遞失敗", () => {
  const line = (eid: string) => reminders().find((n) => n.employee_id === eid)!.payload.delivery.line
  it("額度用完：記原因、這一輪不再打別人、同一次不重試", async () => {
    remind()
    rows("employees").push(...[4, 5, 6, 7, 8].map((n) => emp(id(n), `員工${n}`)))
    rows("employee_profiles").push(...[4, 5, 6, 7, 8].map((n) => ({ tenant_id: TENANT_ID, employee_id: id(n), line_user_id: lineId(n) })))
    pushResponse = () => Response.json({ message: "You have reached your monthly limit." }, { status: 429 })
    at("09:00")
    await tick()
    expect(pushes.length).toBeLessThanOrEqual(5)
    expect(reminders().every((n) => n.status === "failed" && n.payload.delivery.line.reason === "quota_exceeded")).toBe(true)
    const calls = pushes.length
    await tick()
    expect(pushes).toHaveLength(calls)
  })
  it("封鎖／收件人無效只影響那個人；限流、金鑰失效、連線失敗各記原因", async () => {
    remind()
    at("09:00")
    pushResponse = (t) => (t === lineId(1) ? Response.json({ message: "Failed to send messages" }, { status: 400 }) : Response.json({}))
    await tick()
    expect(line(A)).toMatchObject({ status: "failed", reason: "blocked" })
    expect(line(B)).toMatchObject({ status: "sent" })
    pushResponse = () => Response.json({ message: "The API rate limit has been exceeded. Try again later." }, { status: 429 })
    at("09:05")
    await tick()
    expect(line(A).reason).toBe("rate_limited")
    pushResponse = () => {
      throw new Error("network down")
    }
    at("09:10")
    await tick()
    expect(line(A)).toMatchObject({ status: "failed", reason: "error" })
  })
  it("沒綁定、自己關掉 LINE 的人不推，站內照留", async () => {
    remind()
    rows("employee_profiles")[0]!.line_user_id = "my-line-id"
    rows("user_preferences").push({ tenant_id: TENANT_ID, employee_id: B, key: "notify.channels.v1", value: { line: false } })
    at("09:00")
    await tick()
    expect(pushes).toHaveLength(0)
    expect(reminders()).toHaveLength(2)
  })
})

const eventBody = (event: Row) => JSON.stringify({ events: [event] })
const hook = (path: string, secret: string, event: Row, signature?: string) => {
  const body = eventBody(event)
  return request(server).post(path).set("Content-Type", "application/json").set("x-line-signature", signature ?? createHmac("sha256", secret).update(body).digest("base64")).send(body)
}
const text = (t: string, n: number) => ({ type: "message", replyToken: "rt", source: { type: "user", userId: lineId(n) }, message: { id: "m", type: "text", text: t } })
const as = (n: number) => ({
  get: (path: string) => request(server).get(path).set("Authorization", `Bearer u-${n}`),
  post: (path: string) => request(server).post(path).set("Authorization", `Bearer u-${n}`),
})
const onlyFiles = () => {
  for (const k of Object.keys(NOTIFY)) delete process.env[k]
  Object.assign(process.env, FILES)
}

describe("沿用收檔的官方帳號", () => {
  const profile = () => rows("employee_profiles").find((p) => p.employee_id === A)
  it("提醒沒開、或沒勾 LINE → 不推、不能綁、webhook 不回應；打開並勾 LINE 就用收檔的 token，不必其他設定", async () => {
    onlyFiles()
    at("09:00")
    for (const features of [{ punchReminders: { enabled: false, channels: ["line"] } }, { punchReminders: { enabled: true, channels: [] } }]) {
      rows("tenants")[0]!.features = features
      await tick()
      expect((await as(1).get("/me/line-binding")).body.available).toBe(false)
      expect((await as(1).post("/me/line-binding/code")).status).toBe(409)
      for (const event of [{ type: "follow", replyToken: "rt", source: { type: "user", userId: lineId(5) } }, text("ASTER-2345-6789", 5), { type: "unfollow", source: { type: "user", userId: lineId(1) } }]) {
        expect((await hook("/line/files/webhook", FILES.LINE_FILES_CHANNEL_SECRET, event)).status).toBe(200)
      }
    }
    expect([pushes.length, replies.length]).toEqual([0, 0])
    expect(profile()!.line_user_id).toBe(lineId(1))

    remind()
    at("09:05")
    await tick()
    expect(pushes.map((p) => p.auth)).toEqual(["Bearer fake-files-token", "Bearer fake-files-token"])
    await hook("/line/files/webhook", FILES.LINE_FILES_CHANNEL_SECRET, { type: "follow", replyToken: "rt", source: { type: "user", userId: lineId(5) } })
    expect(replies).toHaveLength(1)
  })

  it("兩組帳號都設了 → 用通知專用的，收檔帳號不發", async () => {
    Object.assign(process.env, FILES)
    remind()
    at("09:00")
    await tick()
    expect(new Set(pushes.map((p) => p.auth))).toEqual(new Set(["Bearer fake-notify-token"]))
  })

  it("綁定走 /line/files/webhook；別的通知類型不從收檔帳號送；/line/notify/webhook 仍 404", async () => {
    onlyFiles()
    remind()
    at("09:00")
    profile()!.line_user_id = null
    const { code } = (await as(1).post("/me/line-binding/code")).body
    expect((await hook("/line/files/webhook", "wrong-secret", text(code, 5))).status).toBe(401)
    expect(profile()!.line_user_id).toBeNull()
    expect((await hook("/line/notify/webhook", FILES.LINE_FILES_CHANNEL_SECRET, text(code, 5))).status).toBe(404)
    await hook("/line/files/webhook", FILES.LINE_FILES_CHANNEL_SECRET, text(code, 2))
    expect(replies.at(-1)).toContain("已綁定其他同仁")
    await hook("/line/files/webhook", FILES.LINE_FILES_CHANNEL_SECRET, { ...text(code, 5), source: { type: "group", groupId: "Cfake", userId: lineId(5) } })
    expect(profile()!.line_user_id).toBeNull()
    await hook("/line/files/webhook", FILES.LINE_FILES_CHANNEL_SECRET, text(code, 5))
    expect(profile()!.line_user_id).toBe(lineId(5))

    rows("notifications").push({ id: "n1", tenant_id: TENANT_ID, employee_id: A, type: "announcement", title: "t", body: null, channel: "inapp", status: "pending", payload: { channels: ["line"] }, created_at: tpe("08:00") })
    at("08:30")
    await tick()
    expect(pushes).toHaveLength(0)
    expect(rows("notifications").find((n) => n.id === "n1")).toMatchObject({ status: "skipped" })
  })

  it("別的租戶開了也用不到；別的租戶的綁定碼在收檔帳號無效", async () => {
    onlyFiles()
    process.env.LINE_FILES_TENANT_ID = OTHER_TENANT_ID
    remind()
    at("09:00")
    expect((await as(1).get("/me/line-binding")).body.available).toBe(false)
    await tick()
    expect(pushes).toHaveLength(0)
    process.env.LINE_FILES_TENANT_ID = TENANT_ID
    profile()!.line_user_id = null
    const { code } = (await as(1).post("/me/line-binding/code")).body
    rows("line_bind_codes")[0]!.tenant_id = OTHER_TENANT_ID
    await hook("/line/files/webhook", FILES.LINE_FILES_CHANNEL_SECRET, text(code, 5))
    expect(replies.at(-1)).toContain("無效")
    expect(profile()!.line_user_id).toBeNull()
  })
})

describe("加好友、封鎖、一鍵綁定、後台狀態", () => {
  it("加好友 → 回綁定說明；驗簽不過不回；封鎖 → 解除綁定", async () => {
    at("08:00")
    const follow = { type: "follow", replyToken: "rt", source: { type: "user", userId: lineId(1) }, follow: { isUnblocked: false } }
    expect((await hook("/line/notify/webhook", "wrong", follow)).status).toBe(401)
    expect(replies).toHaveLength(0)
    await hook("/line/notify/webhook", NOTIFY.LINE_CHANNEL_SECRET, follow)
    expect(replies).toEqual([expect.stringContaining("https://hr.example.test/ess/more?openExternalBrowser=1#line")])
    await hook("/line/notify/webhook", NOTIFY.LINE_CHANNEL_SECRET, { type: "unfollow", source: { type: "user", userId: lineId(1) } })
    expect(rows("employee_profiles").map((p) => p.line_user_id)).toEqual([null, lineId(2)])
  })

  it("產碼附上預填綁定碼的 LINE 連結；帳號 ID 有快取；查不到就沒有連結但仍可手動輸入", async () => {
    at("08:00")
    const first = (await as(1).post("/me/line-binding/code")).body
    expect(first.openUrl).toBe(`https://line.me/R/oaMessage/%40fake123/?${first.code}`)
    await as(1).post("/me/line-binding/code")
    expect(vi.mocked(fetch).mock.calls.filter(([u]) => String(u).endsWith("/bot/info"))).toHaveLength(1)
    clearLineAccountCache()
    botInfo = () => new Response("", { status: 500 })
    const manual = (await as(1).post("/me/line-binding/code")).body
    expect(manual).toMatchObject({ code: expect.stringMatching(/^ASTER-/), openUrl: null })
    expect(bindMessageUrl("@a b", "x&y")).toBe("https://line.me/R/oaMessage/%40a%20b/?x%26y")
  })

  it("員工狀態：功能開、會發 LINE、不在排除名單才提示綁定", async () => {
    at("08:00")
    rows("employee_profiles")[0]!.line_user_id = null
    rows("tenants")[0]!.features = { punchReminders: { enabled: false } }
    const status = async () => (await as(1).get("/me/line-binding")).body
    expect(await status()).toEqual({ available: true, bound: false, addFriendUrl: "https://line.me/R/ti/p/%40fake123", remind: false })
    remind()
    expect((await status()).remind).toBe(true)
    remind({ channels: [] })
    expect((await status()).remind).toBe(false)
    remind({ excludeEmpIds: [A] })
    expect((await status()).remind).toBe(false)
  })

  it("後台狀態：綁定人數、未綁定名單、額度、失敗原因；員工看不到；回應沒有金鑰", async () => {
    remind({ excludeEmpIds: [HR] })
    rows("employees").push(emp(C, "未綁丙"), emp(HR, "人資", { role: "hr_admin" }), emp(id(8), "離職庚", { status: "terminated" }))
    pushResponse = (t) => (t === lineId(1) ? Response.json({ message: "You have reached your monthly limit." }, { status: 429 }) : Response.json({}))
    at("09:00")
    await tick()
    expect((await as(1).get("/punch-reminders/line-status")).status).toBe(403)
    const res = await as(9).get("/punch-reminders/line-status")
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ account: "notify", active: true, accountId: "@fake123", boundCount: 2, unbound: [{ id: C, name: "未綁丙" }], quota: { used: 57, limit: 200 } })
    expect(res.body.failures.quota_exceeded).toBeGreaterThan(0)
    onlyFiles()
    const files = await as(9).get("/punch-reminders/line-status")
    expect(files.body).toMatchObject({ account: "files", active: true, accountId: "@fake123" })
    rows("tenants")[0]!.features = { punchReminders: { enabled: false } }
    expect((await as(9).get("/punch-reminders/line-status")).body).toMatchObject({ account: "files", active: false, accountId: "@fake123", quota: { used: 57, limit: 200 } })
    process.env.LINE_FILES_TENANT_ID = OTHER_TENANT_ID
    expect((await as(9).get("/punch-reminders/line-status")).body).toMatchObject({ account: "none", active: false, accountId: null, quota: null })
    for (const secret of [...Object.values(NOTIFY), FILES.LINE_FILES_CHANNEL_SECRET, FILES.LINE_FILES_CHANNEL_ACCESS_TOKEN]) expect(JSON.stringify([res.body, files.body])).not.toContain(secret)
  })
})
