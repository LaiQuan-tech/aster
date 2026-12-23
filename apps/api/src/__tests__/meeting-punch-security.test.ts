import { createHmac } from "node:crypto"
import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 與 Storage 換成記憶體版，LINE API 以 global fetch 假裝；不連任何外部服務。
const storage = vi.hoisted(() => ({ objects: new Map<string, Buffer>() }))
vi.mock("../lib/supabase.js", async () => {
  const mod = (await import("./helpers/fake-supabase.js")).fakeSupabaseModule()
  const from = () => ({ upload: async (path: string, bytes: Buffer) => (storage.objects.set(path, bytes), { data: { path }, error: null }) })
  return { ...mod, supabaseAdmin: { ...mod.supabaseAdmin, storage: { from } } }
})

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { lineBindingRouter, lineNotifyWebhookRouter } from "../routes/line-binding.js"
import { lineFilesRouter } from "../routes/line-files.js"
import { profileChangeRequestsRouter } from "../routes/profile-change-requests.js"
import { tenantRouter } from "../routes/tenant.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/** 打卡／通知功能的安全驗收修正（2026-12-24）。⚠️ 識別碼、secret 都是明顯的假值（repo 是公開的）。 */
const app = express()
app.use(lineNotifyWebhookRouter, lineFilesRouter)
app.use(express.json())
app.use(lineBindingRouter, profileChangeRequestsRouter, tenantRouter)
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
const HR = "e1000000-0000-4000-8000-00000000000a"
const OTHER_TENANT_EMP = "e2000000-0000-4000-8000-000000000001"
const LINE_A = `U${"a".repeat(32)}`
const ENV = {
  LINE_CHANNEL_SECRET: "fake-shared-secret",
  LINE_CHANNEL_ACCESS_TOKEN: "fake-token",
  LINE_FILES_CHANNEL_SECRET: "fake-shared-secret",
  LINE_FILES_CHANNEL_ACCESS_TOKEN: "fake-token",
  LINE_FILES_TENANT_ID: TENANT_ID,
  LINE_FILES_SYNC_TOKEN: "fake-sync",
}
const saved: Record<string, string | undefined> = {}
const rows = (table: string): Row[] => fake.db[table] ?? []

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  fake.reset()
  storage.objects.clear()
  resetColumnProbeCache()
  clearTenantTimezoneCache()
  const emp = (id: string, token: string, role: string, tenant = TENANT_ID): Row => ({ id, tenant_id: tenant, user_id: token, role, name: "測試", dept_id: null, status: "active" })
  fake.db.tenants = [{ id: TENANT_ID, status: "active", timezone: "Asia/Taipei", branding: { appName: "測試" }, features: {} }]
  fake.db.employees = [emp(EMP, "u-emp", "employee"), emp(HR, "u-hr", "hr_admin"), emp(OTHER_TENANT_EMP, "u-x", "employee", "99999999-9999-4999-8999-999999999999")]
  for (const t of ["line_file_backups", "line_bind_codes", "employee_profiles", "employee_profile_change_requests", "audit_logs"]) fake.db[t] = []
  fake.uniques.employee_profiles = [["tenant_id", "employee_id"]]
  fake.rpcHandlers.rate_limit_touch = () => ({ data: true, error: null })
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    String(url).includes("api-data.line.me") ? new Response("fake-bytes", { status: 200, headers: { "content-type": "application/pdf" } }) : Response.json({ displayName: "測試" }),
  ))
})
afterEach(() => {
  vi.unstubAllGlobals()
  for (const k of Object.keys(ENV)) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe("LINE 通知 webhook 與檔案備份共用官方帳號", () => {
  const file = { type: "message", timestamp: Date.parse("2026-12-04T07:30:12Z"), source: { type: "user", userId: LINE_A }, message: { id: "m1", type: "file", fileName: "測試.pdf", fileSize: 10 } }
  const text = (t: string) => ({ type: "message", replyToken: "rt", source: { type: "user", userId: LINE_A }, message: { id: "m2", type: "text", text: t } })
  const post = (path: string, events: unknown[], secret = ENV.LINE_CHANNEL_SECRET) => {
    const body = JSON.stringify({ events })
    return request(server).post(path).set("Content-Type", "application/json").set("x-line-signature", createHmac("sha256", secret).update(body).digest("base64")).send(body)
  }

  it("檔案照樣備份、同一批的綁定碼照樣綁；重送不重複", async () => {
    const { code } = (await request(server).post("/me/line-binding/code").set("Authorization", "Bearer u-emp")).body
    const res = await post("/line/notify/webhook", [file, text(code)])
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ received: 1, results: { stored: 1 } })
    expect(storage.objects.size).toBe(1)
    expect(rows("employee_profiles")[0]).toMatchObject({ employee_id: EMP, line_user_id: LINE_A })
    await post("/line/notify/webhook", [file])
    expect(rows("line_file_backups")).toHaveLength(1)
  })

  it("綁定碼的表還沒建：仍收檔", async () => {
    fake.injectError({ table: "line_bind_codes", action: "select", error: { code: "42P01", message: "does not exist" } })
    expect((await post("/line/notify/webhook", [file])).body.results).toEqual({ stored: 1 })
  })

  it.each(["/line/notify/webhook", "/line/files/webhook"])("%s：檔案連登記都失敗 → 不回 200", async (path) => {
    fake.injectError({ table: "line_file_backups", action: "select", error: { message: "db down" } })
    const res = await post(path, [file])
    expect(res.status).toBe(500)
    expect(res.body.error).toBe("file_events_failed")
  })

  it("不同帳號（secret 不同）：不碰檔案；簽章錯 401", async () => {
    process.env.LINE_FILES_CHANNEL_SECRET = "another-fake-secret"
    expect((await post("/line/notify/webhook", [file])).status).toBe(200)
    expect(rows("line_file_backups")).toHaveLength(0)
    expect((await post("/line/notify/webhook", [file], "wrong")).status).toBe(401)
  })
})

it("改版前送的異動單核准時，不會蓋掉綁好的 LINE ID", async () => {
  fake.db.employee_profiles = [{ id: "p1", tenant_id: TENANT_ID, employee_id: EMP, line_user_id: LINE_A, phone: "0900000000" }]
  fake.db.employee_profile_change_requests = [
    { id: "c1", tenant_id: TENANT_ID, employee_id: EMP, status: "pending", changes: { line_user_id: { from: null, to: "typed" }, phone: { from: "0900000000", to: "0911111111" } } },
  ]
  const res = await request(server).post("/profile-change-requests/c1/approve").set("Authorization", "Bearer u-hr").send({})
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  expect(rows("employee_profiles")[0]).toMatchObject({ line_user_id: LINE_A, phone: "0911111111" })
})

describe("不提醒名單", () => {
  const save = (excludeEmpIds: string[]) => request(server).put("/api/tenant/settings").set("Authorization", "Bearer u-hr").send({ features: { punchReminders: { excludeEmpIds } } })
  const branding = (token: string) => request(server).get("/api/tenant/branding").set("Authorization", `Bearer ${token}`)
  const stored = () => (rows("tenants")[0]!.features as { punchReminders?: Row }).punchReminders

  it("存檔：別家公司或不存在的員工 → 400 且不存；本公司的去重、轉小寫，其他設定保留", async () => {
    rows("tenants")[0]!.features = { punchReminders: { enabled: true, outTime: "19:00" } }
    const bad = await save([EMP, OTHER_TENANT_EMP])
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: "invalid_employee", employeeIds: [OTHER_TENANT_EMP] })
    expect(stored()!.excludeEmpIds).toBeUndefined()
    const ok = await save([HR.toUpperCase(), HR])
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(stored()).toEqual({ enabled: true, outTime: "19:00", excludeEmpIds: [HR] })
    expect((await save([])).status).toBe(200)
    expect(stored()!.excludeEmpIds).toEqual([])
  })

  it("branding：HR 看得到名單；一般員工、沒有員工列的帳號看不到（其他設定照給）", async () => {
    rows("tenants")[0]!.features = { adminModules: { x: true }, punchReminders: { enabled: true, excludeEmpIds: [EMP] } }
    expect((await branding("u-hr")).body.features.punchReminders.excludeEmpIds).toEqual([EMP])
    for (const token of ["u-emp", "u-nobody"]) {
      const res = await branding(token)
      expect(res.status).toBe(200)
      expect(JSON.stringify(res.body)).not.toContain(EMP)
      expect(res.body.features).toEqual({ adminModules: { x: true }, punchReminders: { enabled: true } })
    }
    expect((stored()!.excludeEmpIds as string[])).toEqual([EMP])
  })
})
