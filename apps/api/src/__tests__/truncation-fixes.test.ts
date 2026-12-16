import { Router } from "express"
import request from "supertest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。打真正的 app.ts。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))
vi.mock("../routes/mcp.js", () => ({ mcpRouter: Router() }))
vi.mock("../services/mcp/tools.js", () => ({ createMcpServer: () => ({}), formatResult: () => "" }))

import { app } from "../app.js"
import { listSheets } from "../services/attendance-sheets.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 資料被截斷的修正（2026-12）：PostgREST max-rows＝1000 時，超過上限的資料都要全部拿到。
 * fake.limits.maxRows = 1000 仿伺服器靜默截斷。⚠️ 識別碼、名稱都是明顯的假值。
 */

const pad = (i: number) => String(i).padStart(12, "0")
const uuid = (p: string, i: number) => `${p}-0000-4000-8000-${pad(i)}`
const HR = "user-hr"
const MGR = "user-mgr"
const STAFF = "user-staff"
const get = (path: string, token: string) => request(app).get(path).set("Authorization", `Bearer ${token}`)

beforeEach(() => {
  fake.reset()
  fake.limits.maxRows = 1000
  fake.db.tenants = [{ id: TENANT_ID, status: "active", timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    { id: "e-hr", tenant_id: TENANT_ID, user_id: HR, role: "hr_admin", status: "active", name: "人資", dept_id: null, employment_type: "regular" },
    { id: "e-mgr", tenant_id: TENANT_ID, user_id: MGR, role: "employee", status: "active", name: "主管", dept_id: null, employment_type: "regular" },
    { id: "e-staff", tenant_id: TENANT_ID, user_id: STAFF, role: "employee", status: "active", name: "員工", dept_id: null, employment_type: "regular" },
  ]
})
afterEach(() => {
  fake.limits.maxRows = null
})

describe("HR 月表列表：attendance_sheet_days 分頁讀完", () => {
  it("40 人 × 31 天（1240 列 > 1000）：每張月表的異常數與加班分鐘都算到", async () => {
    const sheets: Row[] = []
    const days: Row[] = []
    const emps: Row[] = []
    let n = 0
    for (let e = 0; e < 40; e++) {
      const empId = uuid("eeeeeeee", e)
      emps.push({ id: empId, tenant_id: TENANT_ID, name: `員工${String(e).padStart(2, "0")}`, emp_no: null, hire_date: null, dept_id: null })
      const sheetId = uuid("55555555", e)
      sheets.push({ id: sheetId, tenant_id: TENANT_ID, employee_id: empId, period: "2026-10", status: "draft", manager_emp_id: null, month_anomalies: [] })
      for (let d = 1; d <= 31; d++) {
        days.push({
          id: uuid("dddddddd", ++n),
          tenant_id: TENANT_ID,
          sheet_id: sheetId,
          work_date: `2026-10-${String(d).padStart(2, "0")}`,
          anomalies: d === 31 ? [{ severity: "warn", code: "late" }] : [],
          overtime_minutes_computed: 10,
          overtime_minutes_override: null,
        })
      }
    }
    fake.db.employees = emps
    fake.db.attendance_sheets = sheets
    fake.db.attendance_sheet_days = days
    const items = await listSheets(TENANT_ID, { period: "2026-10" })
    expect(items).toHaveLength(40)
    for (const it of items) {
      expect(it.otTotalMinutes).toBe(310)
      expect(it.anomalyCount).toEqual({ error: 0, warn: 1, info: 0 })
    }
  })
})

describe("GET /reports/leave：DB 端篩選、分頁讀完", () => {
  it("窗內 1500 筆全部進報表；窗外的不算（建立時間與期間都在窗外）", async () => {
    const reqs: Row[] = []
    for (let i = 0; i < 1500; i++) {
      // 一半是「窗內建立」，一半是「窗前建立、期間與窗重疊」。
      const createdIn = i % 2 === 0
      reqs.push({
        id: uuid("77777777", i),
        tenant_id: TENANT_ID,
        employee_id: "e-staff",
        kind: "leave",
        status: "approved",
        hours: 1,
        created_at: createdIn ? "2026-10-05T02:00:00.000Z" : "2026-09-01T02:00:00.000Z",
        start_at: createdIn ? "2026-12-01T01:00:00.000Z" : "2026-10-10T01:00:00.000Z",
        end_at: createdIn ? "2026-12-01T02:00:00.000Z" : "2026-10-10T02:00:00.000Z",
      })
    }
    for (let i = 0; i < 1200; i++) {
      reqs.push({
        id: uuid("88888888", i),
        tenant_id: TENANT_ID,
        employee_id: "e-staff",
        kind: "leave",
        status: "approved",
        hours: 1,
        created_at: "2026-08-01T02:00:00.000Z",
        start_at: "2026-08-10T01:00:00.000Z",
        end_at: "2026-08-10T02:00:00.000Z",
      })
    }
    fake.db.leave_requests = reqs
    const res = await get("/reports/leave?from=2026-10-01&to=2026-10-31", HR)
    expect(res.status).toBe(200)
    expect(res.body.details).toHaveLength(1500)
    expect(res.body.rows).toEqual([{ kind: "leave", status: "approved", count: 1500, hours: 1500 }])
    expect(res.body.details[0]).toMatchObject({ employeeName: "員工" })
  })
})

describe("GET /notifications：limit／offset 分頁", () => {
  beforeEach(() => {
    fake.db.notifications = Array.from({ length: 1500 }, (_, i) => ({
      id: uuid("99999999", i),
      tenant_id: TENANT_ID,
      employee_id: i % 2 === 0 ? "e-staff" : "e-mgr",
      type: "approval",
      title: `通知${i}`,
      body: null,
      channel: "in_app",
      status: "sent",
      payload: {},
      created_at: new Date(Date.UTC(2026, 9, 1) + i * 60_000).toISOString(),
      sent_at: null,
    }))
  })

  it("HR 全租戶：預設一頁 1000（與以前相同、新的在前），nextOffset 指向下一頁；兩頁合起來拿到全部 1500", async () => {
    const first = await get("/notifications", HR)
    expect(first.status).toBe(200)
    expect(first.body.notifications).toHaveLength(1000)
    expect(first.body.notifications[0].title).toBe("通知1499")
    expect(first.body.nextOffset).toBe(1000)
    const second = await get(`/notifications?offset=${first.body.nextOffset}`, HR)
    expect(second.body.notifications).toHaveLength(500)
    expect(second.body.nextOffset).toBeNull()
    const ids = new Set([...first.body.notifications, ...second.body.notifications].map((n: { id: string }) => n.id))
    expect(ids.size).toBe(1500)
  })

  it("limit 小於上限：多讀一列判斷還有沒有下一頁；scope=mine 只回自己的", async () => {
    const page = await get("/notifications?scope=mine&limit=700", STAFF)
    expect(page.body.notifications).toHaveLength(700)
    expect(page.body.notifications.every((n: { employee_id: string }) => n.employee_id === "e-staff")).toBe(true)
    expect(page.body.nextOffset).toBe(700)
    const rest = await get("/notifications?scope=mine&limit=700&offset=700", STAFF)
    expect(rest.body.notifications).toHaveLength(50)
    expect(rest.body.nextOffset).toBeNull()
  })

  it("limit 超過上限 → 400", async () => {
    expect((await get("/notifications?limit=1001", HR)).status).toBe(400)
  })
})

describe("GET /requests：分頁讀完；主管待簽只看 pending 單上的關卡", () => {
  const leaveRow = (id: string, employeeId: string, status: string, createdAt: string, currentStep = 1): Row => ({
    id,
    tenant_id: TENANT_ID,
    employee_id: employeeId,
    kind: "leave",
    leave_type_id: null,
    start_at: "2026-10-10T01:00:00.000Z",
    end_at: "2026-10-10T02:00:00.000Z",
    hours: 1,
    status,
    current_step: currentStep,
    created_at: createdAt,
    deleted_at: null,
  })

  it("HR 全租戶 1300 筆、本人（scope=mine）1100 筆都全部拿到", async () => {
    const rows: Row[] = []
    for (let i = 0; i < 1100; i++) rows.push(leaveRow(uuid("aaaaaaaa", i), "e-staff", "approved", new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString()))
    for (let i = 0; i < 200; i++) rows.push(leaveRow(uuid("bbbbbbbb", i), "e-mgr", "approved", new Date(Date.UTC(2026, 1, 1) + i * 60_000).toISOString()))
    fake.db.leave_requests = rows
    const hr = await get("/requests", HR)
    expect(hr.status).toBe(200)
    expect(hr.body.requests).toHaveLength(1300)
    // 新的在前。
    expect(hr.body.requests[0].id).toBe(uuid("bbbbbbbb", 199))
    const mine = await get("/requests?scope=mine", STAFF)
    expect(mine.body.requests).toHaveLength(1100)
  })

  it("主管有 1200 筆歷史簽核關：只回輪到他的 pending 單＋自己的單，網址不再塞歷史 id", async () => {
    const rows: Row[] = []
    const steps: Row[] = []
    for (let i = 0; i < 1200; i++) {
      const id = uuid("cccccccc", i)
      rows.push(leaveRow(id, "e-staff", "approved", new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString()))
      steps.push({ id: uuid("12121212", i), tenant_id: TENANT_ID, request_id: id, step_order: 1, approver_emp_id: "e-mgr", candidate_emp_ids: ["e-mgr"], decision: "approved" })
    }
    // 輪到主管（current_step=1）的 pending 單 → 要看得到。
    rows.push(leaveRow("pending-mine-0000-4000-8000-000000000001", "e-staff", "pending", "2026-11-01T00:00:00.000Z", 1))
    steps.push({ id: "s-p1", tenant_id: TENANT_ID, request_id: "pending-mine-0000-4000-8000-000000000001", step_order: 1, approver_emp_id: "e-mgr", candidate_emp_ids: ["e-mgr"], decision: "pending" })
    // pending 但現行關卡是第 2 關（別人）→ 看不到。
    rows.push(leaveRow("pending-other-0000-4000-8000-000000000002", "e-staff", "pending", "2026-11-02T00:00:00.000Z", 2))
    steps.push({ id: "s-p2", tenant_id: TENANT_ID, request_id: "pending-other-0000-4000-8000-000000000002", step_order: 1, approver_emp_id: "e-mgr", candidate_emp_ids: ["e-mgr"], decision: "approved" })
    // 主管自己的單（1050 筆，超過一頁）→ 全部看得到。
    for (let i = 0; i < 1050; i++) rows.push(leaveRow(uuid("dddddddd", i), "e-mgr", "approved", new Date(Date.UTC(2026, 2, 1) + i * 60_000).toISOString()))
    fake.db.leave_requests = rows
    fake.db.approval_steps = steps

    const res = await get("/requests", MGR)
    expect(res.status).toBe(200)
    const ids: string[] = res.body.requests.map((r: { id: string }) => r.id)
    expect(ids).toHaveLength(1051)
    expect(ids[0]).toBe("pending-mine-0000-4000-8000-000000000001")
    expect(ids).not.toContain("pending-other-0000-4000-8000-000000000002")
    expect(fake.orFilters.some((f) => f.includes("id.in."))).toBe(false)

    const count = await get("/requests?countOnly=1", MGR)
    expect(count.body).toEqual({ count: 1051 })
    const pendingOnly = await get("/requests?status=pending", MGR)
    expect(pendingOnly.body.requests.map((r: { id: string }) => r.id)).toEqual(["pending-mine-0000-4000-8000-000000000001"])
  })
})
