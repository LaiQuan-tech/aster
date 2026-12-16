import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { requestsRouter } from "../routes/requests.js"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { zonedTimeToUtc } from "../lib/tz.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 加班單時段不可蓋到正常上班時間（2026-12-16 驗收 X2）：送出（POST /requests）與核准（POST /requests/:id/approve）
 * 都檢查 → 400 ot_overlaps_work_hours＋中文 message。正常上班時段與結算同一個來源：有排班看班表；沒排班的工作日看
 * 公司彈性上班的核心時段（預設 08:00–10:00 上班、8h、午休 60 → 10:00–17:00）；例假日／休息日不擋。
 * 2026-11-10（二）、11-11（三）工作日；11-14（六）休息日。⚠️ 識別碼、名稱都是假值（repo 是公開的）。
 */

const app = express()
app.use(express.json())
app.use(requestsRouter)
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

const TPE = "Asia/Taipei"
const MGR_TOKEN = "user-ovl-manager"
const STAFF_TOKEN = "user-ovl-staff"
const MGR_ID = "cccccccc-0000-4000-8000-0000000000b2"
const STAFF_ID = "cccccccc-0000-4000-8000-0000000000b4"
const DEPT = "dddddddd-0000-4000-8000-0000000000b1"
const SHIFT_LATE = "s0000000-0000-4000-8000-0000000000b1"

const iso = (date: string, h: number, m = 0) => zonedTimeToUtc(date, h, m, TPE).toISOString()
const post = (path: string, token: string) => request(server).post(path).set("Authorization", `Bearer ${token}`)
const employee = (id: string, userId: string, role: string, name: string): Row => ({
  id, tenant_id: TENANT_ID, user_id: userId, role, name, emp_no: null, dept_id: DEPT, status: "active", features: {}, default_shift_id: null, created_at: "2026-01-01T00:00:00.000Z",
})
const OT = (startDate: string, startH: number, endDate: string, endH: number) => ({
  kind: "ot", startAt: iso(startDate, startH), endAt: iso(endDate, endH), reason: "專案趕工",
})

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.employees = [employee(MGR_ID, MGR_TOKEN, "manager", "測試主管"), employee(STAFF_ID, STAFF_TOKEN, "employee", "測試員工")]
  fake.db.departments = [{ id: DEPT, tenant_id: TENANT_ID, parent_id: null, name: "測試部", manager_emp_id: MGR_ID, manager_emp_ids: [MGR_ID], created_at: "2026-01-01T00:00:00.000Z" }]
  fake.db.tenants = [{ id: TENANT_ID, timezone: TPE, features: {} }]
  fake.db.approval_flows = []
  fake.db.rule_configs = [{ id: "rc1", tenant_id: TENANT_ID, config: structuredClone(DEFAULT_RULE_CONFIG), version: 1, effective_from: "2026-01-01", active: true }]
  fake.db.leave_requests = []
  fake.db.shifts = [{ id: SHIFT_LATE, tenant_id: TENANT_ID, name: "午晚班", start_time: "13:00", end_time: "22:00", break_minutes: 60, break_start: "17:00" }]
  fake.db.schedules = []
  fake.db.tenant_calendar_days = []
})

describe("X2 送出時檢查", () => {
  it("跨夜加班單蓋到隔天正常上班時間（11-10 18:00 → 11-11 12:00）→ 400，訊息帶日期與時段，不建單", async () => {
    const res = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 18, "2026-11-11", 12))
    expect(res.status, JSON.stringify(res.body)).toBe(400)
    expect(res.body).toMatchObject({ error: "ot_overlaps_work_hours", date: "2026-11-11", start: "10:00", end: "17:00" })
    expect(res.body.message).toContain("2026-11-11 的正常上班時間（10:00–17:00）重疊")
    expect(fake.db.leave_requests).toHaveLength(0)
  })

  it("正常下班後的加班（18:00–21:00）、跨夜到隔天上班前（20:00 → 隔天 06:00）→ 201", async () => {
    const a = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 18, "2026-11-10", 21))
    expect(a.status, JSON.stringify(a.body)).toBe(201)
    const b = await post("/requests", STAFF_TOKEN).send(OT("2026-11-11", 20, "2026-11-12", 6))
    expect(b.status, JSON.stringify(b.body)).toBe(201)
  })

  it("彈性上下班不誤擋：早到早走的人 17:00 起加班（核心時段 10:00–17:00 之外）→ 201；07:00–10:00 上班前 → 201；16:00 起 → 400", async () => {
    const after = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 17, "2026-11-10", 19))
    expect(after.status, JSON.stringify(after.body)).toBe(201)
    const before = await post("/requests", STAFF_TOKEN).send(OT("2026-11-11", 7, "2026-11-11", 10))
    expect(before.status, JSON.stringify(before.body)).toBe(201)
    const inside = await post("/requests", STAFF_TOKEN).send(OT("2026-11-12", 16, "2026-11-12", 18))
    expect(inside.status).toBe(400)
    expect(inside.body.error).toBe("ot_overlaps_work_hours")
  })

  it("休息日（11-14 週六）整天加班 → 201（那天沒有正常上班時段）", async () => {
    const res = await post("/requests", STAFF_TOKEN).send(OT("2026-11-14", 9, "2026-11-14", 18))
    expect(res.status, JSON.stringify(res.body)).toBe(201)
  })

  it("有排班看班表：11-12 排午晚班 13:00–22:00 → 09:00–13:00 加班 201；20:00–23:00 → 400（訊息帶 13:00–22:00）", async () => {
    fake.db.schedules = [{ tenant_id: TENANT_ID, employee_id: STAFF_ID, work_date: "2026-11-12", shift_id: SHIFT_LATE }]
    const ok = await post("/requests", STAFF_TOKEN).send(OT("2026-11-12", 9, "2026-11-12", 13))
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    const bad = await post("/requests", STAFF_TOKEN).send(OT("2026-11-12", 20, "2026-11-12", 23))
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: "ot_overlaps_work_hours", start: "13:00", end: "22:00" })
  })
})

describe("X2 核准時檢查", () => {
  it("送出後才排班、加班時段變成蓋到正常上班時間 → 核准 400（帶中文 message），單子仍待簽核", async () => {
    // 07:00–09:00（彈性核心時段 10:00–17:00 之外）→ 送得出去
    const filed = await post("/requests", STAFF_TOKEN).send(OT("2026-11-12", 7, "2026-11-12", 9))
    expect(filed.status, JSON.stringify(filed.body)).toBe(201)
    // 之後排了早班 07:00–16:00 → 07:00–09:00 落在正常上班時間
    fake.db.shifts.push({ id: "s-early", tenant_id: TENANT_ID, name: "早班", start_time: "07:00", end_time: "16:00", break_minutes: 60, break_start: "12:00" })
    fake.db.schedules = [{ tenant_id: TENANT_ID, employee_id: STAFF_ID, work_date: "2026-11-12", shift_id: "s-early" }]
    const res = await post(`/requests/${filed.body.requestId}/approve`, MGR_TOKEN).send({})
    expect(res.status, JSON.stringify(res.body)).toBe(400)
    expect(res.body.error).toBe("ot_overlaps_work_hours")
    expect(res.body.message).toContain("07:00–16:00")
    expect(fake.db.leave_requests.find((r) => r.id === filed.body.requestId)?.status).toBe("pending")
  })

  it("下班後的加班單照常核准", async () => {
    const filed = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 18, "2026-11-10", 20))
    expect(filed.status, JSON.stringify(filed.body)).toBe(201)
    const res = await post(`/requests/${filed.body.requestId}/approve`, MGR_TOKEN).send({})
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.status).toBe("approved")
  })
})

const leave = (id: string, date: string, from: string, to: string, hours: number, status = "approved"): Row => ({
  id, tenant_id: TENANT_ID, employee_id: STAFF_ID, kind: "leave", status, deleted_at: null, leave_type_id: null, hours: String(hours),
  start_at: zonedTimeToUtc(date, Number(from.slice(0, 2)), Number(from.slice(3)), TPE).toISOString(),
  end_at: zonedTimeToUtc(date, Number(to.slice(0, 2)), Number(to.slice(3)), TPE).toISOString(),
  segments: [{ date, startTime: from, endTime: to, hours }], current_step: 1, created_at: "2026-11-01T00:00:00.000Z",
})

describe("Y1 正常上班時段要扣掉當天的請假", () => {
  it("整天特休 09–18（已核准）＋加班 10–19 → 201（特休日出勤的加班不誤擋）；簽核中的特休也一樣", async () => {
    fake.db.leave_requests.push(leave("lv-pto", "2026-11-10", "09:00", "18:00", 8))
    const a = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 10, "2026-11-10", 19))
    expect(a.status, JSON.stringify(a.body)).toBe(201)
    fake.db.leave_requests.push(leave("lv-pto-p", "2026-11-11", "09:00", "18:00", 8, "pending"))
    const b = await post("/requests", STAFF_TOKEN).send(OT("2026-11-11", 10, "2026-11-11", 19))
    expect(b.status, JSON.stringify(b.body)).toBe(201)
  })

  it("請假 7h（09:00–17:00）＋加班 17–20 → 201", async () => {
    fake.db.leave_requests.push(leave("lv-7h", "2026-11-10", "09:00", "17:00", 7))
    const res = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 17, "2026-11-10", 20))
    expect(res.status, JSON.stringify(res.body)).toBe(201)
  })

  it("部分請假只扣請假那段：請假 10:00–13:00 → 加班 10–13 不擋、14–16 照擋", async () => {
    fake.db.leave_requests.push(leave("lv-3h", "2026-11-10", "10:00", "13:00", 3))
    const ok = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 10, "2026-11-10", 13))
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    const bad = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 14, "2026-11-10", 16))
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: "ot_overlaps_work_hours", start: "13:00", end: "17:00" })
  })

  it("特休日送出的加班單，之後特休取消 → 核准照常擋（400）", async () => {
    fake.db.leave_requests.push(leave("lv-pto", "2026-11-10", "09:00", "18:00", 8))
    const filed = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 10, "2026-11-10", 19))
    expect(filed.status, JSON.stringify(filed.body)).toBe(201)
    fake.db.leave_requests.find((r) => r.id === "lv-pto")!.status = "cancelled"
    const res = await post(`/requests/${filed.body.requestId}/approve`, MGR_TOKEN).send({})
    expect(res.status, JSON.stringify(res.body)).toBe(400)
    expect(res.body.error).toBe("ot_overlaps_work_hours")
  })
})

describe("Y2 同一段時間只能一張加班單", () => {
  it("兩張相同的 18–20 → 第二張送出 400 ot_request_overlap（中文訊息）；18–20 後再送 19–21 也擋；20–22 不擋", async () => {
    const a = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 18, "2026-11-10", 20))
    expect(a.status, JSON.stringify(a.body)).toBe(201)
    const dup = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 18, "2026-11-10", 20))
    expect(dup.status).toBe(400)
    expect(dup.body.error).toBe("ot_request_overlap")
    expect(dup.body.message).toContain("另一張加班單（2026-11-10 18:00–2026-11-10 20:00）重疊")
    const part = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 19, "2026-11-10", 21))
    expect(part.status).toBe(400)
    const next = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 20, "2026-11-10", 22))
    expect(next.status, JSON.stringify(next.body)).toBe(201)
  })

  it("已撤回／駁回的單不算；核准時另一張重疊的單已核准 → 400", async () => {
    const a = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 18, "2026-11-10", 20))
    fake.db.leave_requests.find((r) => r.id === a.body.requestId)!.status = "cancelled"
    const b = await post("/requests", STAFF_TOKEN).send(OT("2026-11-10", 18, "2026-11-10", 20))
    expect(b.status, JSON.stringify(b.body)).toBe(201)
    // 舊資料：另一張重疊的已核准單（新規則之前送出的）
    fake.db.leave_requests.push({
      id: "old-ot", tenant_id: TENANT_ID, employee_id: STAFF_ID, kind: "ot", status: "approved", deleted_at: null, hours: 2,
      start_at: zonedTimeToUtc("2026-11-10", 19, 0, TPE).toISOString(), end_at: zonedTimeToUtc("2026-11-10", 21, 0, TPE).toISOString(),
      current_step: 1, created_at: "2026-11-01T00:00:00.000Z",
    })
    const res = await post(`/requests/${b.body.requestId}/approve`, MGR_TOKEN).send({})
    expect(res.status, JSON.stringify(res.body)).toBe(400)
    expect(res.body.error).toBe("ot_request_overlap")
  })
})

