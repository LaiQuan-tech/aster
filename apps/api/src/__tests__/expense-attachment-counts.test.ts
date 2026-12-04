import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { expensesRouter } from "../routes/expenses.js"
import { countAttachmentsByClaim, withAttachmentCounts } from "../services/expense-attachment-counts.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * GET /expenses 每張單帶 attachment_count（後台費用核銷「本期單據」有憑證才顯示連結，2026-12 業主）。
 *   • 一次批次查詢（只讀一次 expense_claim_attachments），不是一張單一次；
 *   • 只數本租戶、只數已可見的單（員工只看到自己的單與自己的數字）；
 *   • 沒附件＝0。
 * ⚠️ 識別碼都是明顯的假值（repo 是公開的）。
 */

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

const HR_ID = "bbbbbbbb-0000-4000-8000-0000000000a1"
const STAFF_ID = "bbbbbbbb-0000-4000-8000-0000000000a2"
const OTHER_ID = "bbbbbbbb-0000-4000-8000-0000000000a3"
const C1 = "cccccccc-0000-4000-8000-000000000001"
const C2 = "cccccccc-0000-4000-8000-000000000002"
const C3 = "cccccccc-0000-4000-8000-000000000003"

const claim = (id: string, employeeId: string): Row => ({
  id,
  tenant_id: TENANT_ID,
  employee_id: employeeId,
  category_id: "dddddddd-0000-4000-8000-000000000001",
  period: "2026-11",
  incurred_on: "2026-11-05",
  amount: 100,
  nature: "reimbursement",
  status: "submitted",
})
let attSeq = 0
const att = (claimId: string, tenantId = TENANT_ID): Row => ({ id: `att-${++attSeq}`, tenant_id: tenantId, claim_id: claimId })

beforeEach(() => {
  fake.reset()
  fake.db.employees = [
    { id: HR_ID, tenant_id: TENANT_ID, user_id: "user-hr", role: "hr_admin", status: "active", name: "測試HR" },
    { id: STAFF_ID, tenant_id: TENANT_ID, user_id: "user-staff", role: "employee", status: "active", name: "測試員工" },
  ]
  fake.db.expense_claims = [claim(C1, STAFF_ID), claim(C2, STAFF_ID), claim(C3, OTHER_ID)]
  fake.db.expense_claim_attachments = [att(C1), att(C1), att(C3), att(C2, OTHER_TENANT_ID)]
})

const get = (path: string, token: string) => request(server).get(path).set("Authorization", `Bearer ${token}`)
const countsOf = (body: { claims: Array<{ id: string; attachment_count: number }> }) =>
  Object.fromEntries(body.claims.map((c) => [c.id, c.attachment_count]))

describe("GET /expenses attachment_count", () => {
  it("財務角色：每張單帶附件數，沒附件＝0，別租戶的附件不算", async () => {
    const res = await get("/expenses?period=2026-11", "user-hr")
    expect(res.status).toBe(200)
    expect(countsOf(res.body)).toEqual({ [C1]: 2, [C2]: 0, [C3]: 1 })
  })

  it("批次查詢：讀附件表的次數不隨單數增加（無 N+1）", async () => {
    fake.reads.length = 0
    await get("/expenses?period=2026-11", "user-hr")
    const fewClaims = fake.reads.filter((t) => t === "expense_claim_attachments").length
    fake.db.expense_claims = Array.from({ length: 60 }, (_, i) =>
      claim(`cccccccc-0000-4000-8000-${String(100 + i).padStart(12, "0")}`, STAFF_ID),
    )
    fake.db.expense_claim_attachments = fake.db.expense_claims.map((c) => att(c.id as string))
    fake.reads.length = 0
    await get("/expenses?period=2026-11", "user-hr")
    // 60 張單（各 1 個附件）與 3 張單讀附件表的次數相同：一頁有資料＋一頁空頁收尾
    expect(fake.reads.filter((t) => t === "expense_claim_attachments").length).toBe(fewClaims)
    expect(fewClaims).toBe(2)
  })

  it("單批附件超過 PostgREST max-rows（1000）仍全部算到（.range() 分頁撈完）", async () => {
    fake.limits.maxRows = 1000
    fake.db.expense_claim_attachments = [
      ...Array.from({ length: 1500 }, (_, i) => ({ id: `att-a-${String(i).padStart(5, "0")}`, tenant_id: TENANT_ID, claim_id: C1 })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: `att-b-${i}`, tenant_id: TENANT_ID, claim_id: C3 })),
    ]
    const res = await get("/expenses?period=2026-11", "user-hr")
    expect(res.status).toBe(200)
    expect(countsOf(res.body)).toEqual({ [C1]: 1500, [C2]: 0, [C3]: 3 })
  })

  it("計數查詢失敗不擋列表：照回單據、不帶 attachment_count（前端退回顯示「憑證」連結）", async () => {
    fake.injectError({ table: "expense_claim_attachments", action: "select", error: { message: "boom" } })
    const res = await get("/expenses?period=2026-11", "user-hr")
    expect(res.status).toBe(200)
    expect(res.body.claims).toHaveLength(3)
    for (const c of res.body.claims) expect(c).not.toHaveProperty("attachment_count")
  })

  it("一般員工：只看到自己的單與其附件數（權限過濾不變）", async () => {
    const res = await get("/expenses?period=2026-11", "user-staff")
    expect(res.status).toBe(200)
    expect(countsOf(res.body)).toEqual({ [C1]: 2, [C2]: 0 })
  })

  it("沒有單 → 不查附件表", async () => {
    fake.db.expense_claims = []
    fake.reads.length = 0
    const res = await get("/expenses?period=2026-11", "user-hr")
    expect(res.body.claims).toEqual([])
    expect(fake.reads).not.toContain("expense_claim_attachments")
  })
})

describe("countAttachmentsByClaim／withAttachmentCounts", () => {
  it("純計數", () => {
    expect(countAttachmentsByClaim([{ claim_id: "a" }, { claim_id: "a" }, { claim_id: "b" }, { claim_id: null }])).toEqual(
      new Map([["a", 2], ["b", 1]]),
    )
  })
  it("空陣列直接回空", async () => {
    expect(await withAttachmentCounts(TENANT_ID, [])).toEqual([])
  })
})
