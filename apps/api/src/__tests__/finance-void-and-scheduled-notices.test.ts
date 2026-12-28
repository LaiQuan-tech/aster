import request from "supertest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { app } from "../app.js"
import { secretsMatch } from "../lib/internal-token.js"
import { setPageSizeForTests } from "../lib/select-all-pages.js"
import { collectDailyDigest } from "../services/daily-digest.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/** 預支作廢與分頁、放款撤回權限、會發通知的排程開關（2026-12-28）。全部是假資料。 */
const E = (n: number) => `eeeeeeee-0000-4000-8000-00000000000${n}`
const A = (n: number) => `dddddddd-0000-4000-8000-00000000000${n}`
const D = "bbbbbbbb-2222-4000-8000-000000000001"
const emp = (n: number, role: string) => ({ id: E(n), tenant_id: TENANT_ID, user_id: `u${n}`, role, dept_id: null, status: "active", name: `測試${n}` })
const adv = (n: number, status: string) => ({
  id: A(n), tenant_id: TENANT_ID, kind: "petty_cash", request_id: null, employee_id: E(3), amount: 500, status,
  paid_at: status === "paid" ? "2026-12-01T00:00:00Z" : null, created_at: `2026-12-0${n}T00:00:00Z`, note: null,
})
const post = (path: string, who: number, body: object = {}) => request(app).post(path).set("Authorization", `Bearer u${who}`).send(body)
const internal = (path: string, token = "fake-token") => request(app).post(path).set("x-internal-job-token", token).send({})

beforeEach(() => {
  fake.reset()
  vi.stubEnv("INTERNAL_JOB_TOKEN", "fake-token")
  vi.stubEnv("ENABLE_INTERNAL_JOBS", "true")
  fake.db.tenants = [{ id: TENANT_ID, status: "active", features: {} }]
  fake.db.employees = [emp(1, "hr_admin"), emp(2, "accountant"), emp(3, "employee")]
  fake.db.advances = [adv(1, "requested"), adv(2, "paid"), adv(3, "settled")]
  fake.db.expense_claims = []
  fake.db.audit_logs = []
  fake.db.notifications = []
})
afterEach(() => {
  vi.unstubAllEnvs()
  setPageSizeForTests()
})

describe("作廢預支", () => {
  it("已撥款：沒註明款項是否收回 → 400；註明後作廢並寫進備註", async () => {
    const res = await post(`/advances/${A(2)}/void`, 2, { reason: "重複" })
    expect(res.status).toBe(400)
    expect(res.body.message).toContain("是否已收回")
    expect((await post(`/advances/${A(2)}/void`, 2, { reason: "重複", moneyRecovered: false })).status).toBe(200)
    expect(fake.db.advances[1]).toMatchObject({ status: "voided", note: "作廢（款項未收回）：重複" })
  })
  it("還綁著報銷單 → 409；已撤回的單不算", async () => {
    fake.db.expense_claims = [{ id: "c1", tenant_id: TENANT_ID, advance_id: A(2), status: "submitted", amount: 1, incurred_on: "2026-12-01" }]
    const res = await post(`/advances/${A(2)}/void`, 1, { reason: "x", moneyRecovered: true })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: "advance_has_claims", claimCount: 1 })
    expect(fake.db.advances[1].status).toBe("paid")
    fake.db.expense_claims[0].status = "cancelled"
    expect((await post(`/advances/${A(2)}/void`, 1, { reason: "x", moneyRecovered: true })).status).toBe(200)
  })
  it("還沒撥款的只要原因；已核銷 409；讀取失敗是錯誤不是「找不到」；一般員工不行", async () => {
    expect((await post(`/advances/${A(1)}/void`, 2, { reason: "x" })).status).toBe(200)
    expect((await post(`/advances/${A(3)}/void`, 2, { reason: "x" })).status).toBe(409)
    fake.injectError({ table: "advances", action: "select", error: { message: "boom" } })
    expect((await post(`/advances/${A(2)}/void`, 2, { reason: "x" })).status).toBe(500)
    expect((await post(`/advances/${A(2)}/void`, 3, { reason: "x" })).status).toBe(403)
  })
  it("清單超過一頁也撈得完", async () => {
    setPageSizeForTests(2)
    fake.db.advances = [1, 2, 3, 4, 5].map((n) => adv(n, "paid"))
    const get = (path: string) => request(app).get(path).set("Authorization", "Bearer u2")
    expect((await get("/advances")).body.advances).toHaveLength(5)
    expect((await get("/advances/outstanding")).body).toMatchObject({ count: 5, total: 2500 })
  })
})

describe("放款單撤回／變更簽核人／強制付款的權限", () => {
  it("會計過得了守門（不再是 HR 專屬），一般員工不行；調成只能看就不能撤回", async () => {
    for (const path of [`/disbursements/${D}/withdraw`, `/disbursements/${D}/change-approver`]) {
      expect((await post(path, 2, { step: 1, approverEmpId: E(1) })).status, path).not.toBe(403)
      expect((await post(path, 3, { step: 1, approverEmpId: E(1) })).status, path).toBe(403)
    }
    fake.db.tenants[0].features = { permissionMatrix: { "finance.disbursements": { accountant: "view" } } }
    expect((await post(`/disbursements/${D}/withdraw`, 2)).status).toBe(403)
  })
})

describe("會計撤回自己送出的放款單", () => {
  it("待簽核 → 會計撤回成功，退回草稿並留稽核；一般員工不行", async () => {
    fake.db.disbursements = [{ id: D, tenant_id: TENANT_ID, status: "pending_approval", created_by_emp_id: E(2), payee_kind: "vendor", amount: 100, deleted_at: null, approval_round: 1 }]
    fake.db.approval_steps = []
    expect((await post(`/disbursements/${D}/withdraw`, 3)).status).toBe(403)
    expect(fake.db.disbursements[0].status).toBe("pending_approval")
    const res = await post(`/disbursements/${D}/withdraw`, 2, { reason: "金額打錯" })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(fake.db.disbursements[0].status).toBe("draft")
  })
})

describe("排程", () => {
  const PATHS = ["/internal/daily-digest", "/internal/project-tasks/reminders"]
  it("token 不符 401；沒開開關 → skipped，什麼都不讀不寫", async () => {
    for (const path of PATHS) {
      expect((await internal(path, "wrong")).status).toBe(401)
      expect((await internal(path, "fake-tokeX")).status).toBe(401)
      const res = await internal(path)
      expect(res.body).toMatchObject({ skipped: true, results: [{ tenantId: TENANT_ID, skipped: true, queued: 0 }] })
    }
    expect(fake.db.notifications).toHaveLength(0)
  })
  it("開了才發；查詢失敗回報失敗，不當成 0", async () => {
    fake.db.tenants[0].features = { scheduledNotices: { dailyDigest: true } }
    fake.db.leave_requests = [{ id: "r1", tenant_id: TENANT_ID, status: "pending" }]
    expect((await internal(PATHS[0])).body).toMatchObject({ skipped: false, results: [{ ok: true, queued: 1 }] })
    expect(fake.db.notifications[0]).toMatchObject({ employee_id: E(1), type: "daily_digest" })
    fake.injectError({ table: "leave_requests", action: "select", error: { message: "boom" } })
    expect((await internal(PATHS[0])).body.results[0]).toMatchObject({ ok: false })
  })
  it("摘要的請款筆數不含已刪除／封存專案與公會代墊", async () => {
    const p = (id: string, extra: object = {}) => ({ id, tenant_id: TENANT_ID, deleted_at: null, archived_at: null, ...extra })
    const b = (id: string, project_id: string, kind = "installment") => ({ id, tenant_id: TENANT_ID, project_id, kind, deleted_at: null, billed_on: null, received_on: null, planned_on: "2026-01-01" })
    fake.db.projects = [p("p1"), p("p2", { deleted_at: "x" }), p("p3", { archived_at: "x" })]
    fake.db.project_billings = [b("b1", "p1"), b("b2", "p2"), b("b3", "p3"), b("b4", "p1", "guild_advance")]
    const acc = (await collectDailyDigest(TENANT_ID)).find((d) => d.role === "accountant")
    expect(acc?.items).toEqual([{ label: "7 天內要請款（未請）", count: 1 }])
  })
  it("secretsMatch：長度不同或空值一律 false", () => {
    expect(secretsMatch("abc", "abc")).toBe(true)
    for (const v of ["ab", "abd", "", null, undefined]) expect(secretsMatch(v, "abc")).toBe(false)
  })
})
