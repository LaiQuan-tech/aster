import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { expensesRouter } from "../routes/expenses.js"
import { fake, OTHER_TENANT_ID, TENANT_ID } from "./helpers/fake-supabase.js"

/** GET /expenses 財務視角附「綁哪張出差單、哪筆預支」的摘要（後台報銷明細）。識別碼都是假值。 */
const app = express()
app.use(express.json())
app.use(expensesRouter)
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

const STAFF = "bbbbbbbb-0000-4000-8000-0000000000b2"
const claim = (id: string, extra: object = {}) => ({
  id, tenant_id: TENANT_ID, employee_id: STAFF, category_id: "c", period: "2026-11", incurred_on: "2026-11-05", amount: 100,
  nature: "reimbursement", status: "cancelled", status_reason: "重複", trip_request_id: null, advance_id: null, ...extra,
})
const trip = (id: string, tenantId = TENANT_ID) => ({
  id, tenant_id: tenantId, kind: "business_trip", start_at: "2026-11-04T00:00:00Z", end_at: "2026-11-05T00:00:00Z", location: "台中", reason: "測試事由", trip_type: "business_trip", trip_scope: "local",
})

beforeEach(() => {
  fake.reset()
  fake.db.employees = [
    { id: "bbbbbbbb-0000-4000-8000-0000000000b1", tenant_id: TENANT_ID, user_id: "user-acc", role: "accountant", status: "active", name: "測試會計" },
    { id: STAFF, tenant_id: TENANT_ID, user_id: "user-staff", role: "employee", status: "active", name: "測試員工" },
  ]
  fake.db.expense_claims = [claim("c1", { trip_request_id: "t1", advance_id: "a1" }), claim("c2"), claim("c3", { trip_request_id: "t-other" })]
  fake.db.leave_requests = [trip("t1"), trip("t-other", OTHER_TENANT_ID)]
  fake.db.advances = [{ id: "a1", tenant_id: TENANT_ID, kind: "trip", amount: 3000, status: "paid", paid_at: null, created_at: "2026-11-01T00:00:00Z", request_id: "t1" }]
})
const get = async (path: string, token: string) => {
  const res = await request(server).get(path).set("Authorization", `Bearer ${token}`)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return Object.fromEntries((res.body.claims as Array<{ id: string }>).map((c) => [c.id, c])) as Record<string, Record<string, unknown>>
}

describe("GET /expenses 綁定摘要", () => {
  it("財務視角：帶出差單（不含事由）與預支；別租戶的單不帶出", async () => {
    const rows = await get("/expenses?period=2026-11", "user-acc")
    expect(rows.c1!.trip).toMatchObject({ id: "t1", location: "台中", trip_scope: "local" })
    expect(rows.c1!.trip).not.toHaveProperty("reason")
    expect(rows.c1!.advance).toMatchObject({ id: "a1", amount: 3000, status: "paid", request: { id: "t1" } })
    expect(rows.c2).toMatchObject({ trip: null, advance: null, status_reason: "重複" })
    expect(rows.c3!.trip).toBeNull()
  })
  it("員工自己看、或財務 scope=mine：不附摘要，欄位與以前相同", async () => {
    expect((await get("/expenses?period=2026-11", "user-staff")).c1).not.toHaveProperty("trip")
    expect(await get("/expenses?period=2026-11&scope=mine", "user-acc")).toEqual({})
  })
  it("摘要讀取失敗不擋列表", async () => {
    fake.injectError({ table: "advances", action: "select", error: { message: "boom" } })
    const rows = await get("/expenses?period=2026-11", "user-acc")
    expect(Object.keys(rows)).toHaveLength(3)
    expect(rows.c1).not.toHaveProperty("advance")
  })
})
