import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { clientsRouter } from "../routes/clients.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"
import { kpiBonusForScore, kpiBonusPeriod, kpiBonusSettingsOf, DEFAULT_KPI_BONUS } from "../services/kpi-bonus.js"

/** 有往來紀錄的客戶擋刪除（2026-12-27）；考核獎金係數計算。假資料。 */
const app = express()
app.use(express.json())
app.use(clientsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
const HR = "user-hr"
const CLIENT = "aaaaaaaa-0000-4000-8000-00000000000a"

beforeEach(() => {
  fake.reset()
  fake.db.employees = [{ id: "bbbbbbbb-0000-4000-8000-000000000001", tenant_id: TENANT_ID, user_id: HR, role: "hr_admin", dept_id: null, status: "active" }]
  fake.db.clients = [{ id: CLIENT, tenant_id: TENANT_ID, name: "測試客戶", deleted_at: null }]
  fake.db.projects = []
  fake.db.contracts = []
  fake.db.project_billings = []
})

const del = () => request(app).delete(`/clients/${CLIENT}`).set("Authorization", `Bearer ${HR}`)

describe("DELETE /clients/:id 往來紀錄擋刪除", () => {
  it("無往來可刪", async () => {
    expect((await del()).status).toBe(200)
  })
  it("有專案不可刪，回筆數與改停用提示", async () => {
    fake.db.projects = [{ id: "p1", tenant_id: TENANT_ID, client_id: CLIENT }]
    fake.db.project_billings = [{ id: "b1", tenant_id: TENANT_ID, project_id: "p1", received_on: "2026-12-01" }]
    const res = await del()
    expect(res.status).toBe(409)
    expect(res.body.error).toBe("client_in_use")
    expect(res.body.usage).toEqual({ projects: 1, contracts: 0, billings: 1, receipts: 1 })
    expect(res.body.message).toContain("停用")
    expect(fake.db.clients[0].deleted_at).toBeNull()
  })
})

describe("考核獎金連動計算", () => {
  it("預設等級係數", () => {
    expect(kpiBonusForScore(DEFAULT_KPI_BONUS, 95)).toEqual({ grade: "A", coefficient: 1.5, amount: 15000 })
    expect(kpiBonusForScore(DEFAULT_KPI_BONUS, 80).amount).toBe(10000)
    expect(kpiBonusForScore(DEFAULT_KPI_BONUS, 60).amount).toBe(0)
  })
  it("設定可調、期間對應月份", () => {
    const s = kpiBonusSettingsOf({ kpiBonus: { enabled: false, baseAmount: 20000, tiers: [{ minScore: 85, grade: "優", coefficient: 2 }] } })
    expect(s.enabled).toBe(false)
    expect(kpiBonusForScore(s, 90).amount).toBe(40000)
    expect(kpiBonusPeriod("2026-Q4")).toBe("2026-12")
    expect(kpiBonusPeriod("2026-11")).toBe("2026-11")
  })
})
