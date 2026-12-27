import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * I-3（2026-12-27）封放款旁路：專案頁的下包期款不能自己填放款日／實付，只能由放款單（驗收→簽核→放款）連動。
 * fake-supabase，不連 DB；全部假資料。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))

import { subcontractsRouter } from "../routes/subcontracts.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(subcontractsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const HR = "bbbbbbbb-0000-4000-8000-000000000001"
const PROJECT = "dddddddd-0000-4000-8000-000000000001"
const SUB = "dddddddd-0000-4000-8000-0000000000b1"
const DISB = "eeeeeeee-0000-4000-8000-000000000001"
const pid = (n: number) => `dddddddd-0000-4000-8000-0000000000e${n}`

const payment = (n: number, over: Row = {}): Row => ({
  id: pid(n), tenant_id: TENANT_ID, subcontract_id: SUB, installment_no: n, percentage: "50", amount: "50000", override_amount: null, override_reason: null,
  withheld_amount: "0", due_when: null, paid_on: null, paid_amount: null, paying_company_id: null, receipt_issuer_company_id: null, receipt_ref: null, note: null,
  disbursement_id: null, accepted_on: null, accepted_by_emp_id: null, acceptance_note: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z", deleted_at: null, ...over,
})
const row = (n: number) => fake.db.project_subcontract_payments!.find((p) => p.installment_no === n) as Row
const put = (payments: Row[], reason?: string) =>
  request(app).put(`/projects/${PROJECT}/subcontracts/${SUB}/payments`).set("Authorization", "Bearer hr-user").send({ payments, ...(reason ? { reason } : {}) })
const item = (n: number, over: Row = {}): Row => ({ installmentNo: n, percentage: 50, ...over })
const paymentWrites = () => fake.writes.filter((w) => w.table === "project_subcontract_payments")

beforeEach(() => {
  fake.reset()
  fake.db.tenants = [{ id: TENANT_ID, features: {} }]
  fake.db.employees = [{ id: HR, tenant_id: TENANT_ID, user_id: "hr-user", role: "hr_admin", dept_id: null }]
  fake.db.projects = [{ id: PROJECT, tenant_id: TENANT_ID, dept_id: null, lead_emp_id: null }]
  for (const t of ["project_members", "vendors", "contracts", "companies", "disbursements", "disbursement_allocations", "bonus_runs", "audit_logs"]) fake.db[t] = []
  fake.db.project_subcontracts = [{
    id: SUB, tenant_id: TENANT_ID, project_id: PROJECT, kind: "subcontract", discipline: null, vendor_id: null, vendor_name: "測試廠商", contact: null, item: null, amount: "100000",
    billing_basis: null, order_type: null, contract_id: null, withholding_rate: "0", withholding_threshold: "20000", sort_order: 0, note: null, deleted_at: null, created_at: "2026-10-01T00:00:00Z",
  }]
  fake.db.project_subcontract_payments = [payment(1), payment(2)]
})

describe("專案頁不能直接填放款日", () => {
  it.each([["沒驗收", {}], ["已驗收但沒有放款單", { accepted_on: "2026-11-01" }]])("%s → 409 payment_requires_disbursement，整批不寫", async (_label, over) => {
    Object.assign(row(1), over)
    const res = await put([item(1, { paidOn: "2026-11-05", paidAmount: 50_000 }), item(2, { note: "同一批的備註" })])
    expect([res.status, res.body.error, res.body.installmentNo]).toEqual([409, "payment_requires_disbursement", 1])
    expect(res.body.message).toContain("放款單")
    expect(paymentWrites()).toHaveLength(0)
    expect(row(1)).toMatchObject({ paid_on: null, paid_amount: null })
  })

  it("新增一期就帶放款日也擋", async () => {
    const res = await put([item(1), item(2), item(3, { percentage: 0, paidOn: "2026-11-05" })])
    expect([res.status, res.body.error]).toEqual([409, "payment_requires_disbursement"])
    expect(paymentWrites()).toHaveLength(0)
  })

  it("沒填放款日 → 照常存；未付的期別完全不寫 paid_on／paid_amount（不蓋掉同時進行的放款）", async () => {
    const res = await put([item(1, { note: "測試備註", paidOn: null }), item(2)])
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(row(1).note).toBe("測試備註")
    for (const w of paymentWrites()) expect(Object.keys(w.payload as Row)).not.toContain("paid_on")
  })
})

describe("規則上線前手動登記的付款", () => {
  beforeEach(() => Object.assign(row(1), { paid_on: "2026-10-05", paid_amount: "50000" }))

  it("原樣送回（改備註）→ 200，放款日與實付不變", async () => {
    const res = await put([item(1, { paidOn: "2026-10-05", paidAmount: 50_000, note: "補收據" }), item(2)])
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(row(1)).toMatchObject({ paid_on: "2026-10-05", paid_amount: "50000", note: "補收據" })
  })

  it("改日期或改實付 → 409", async () => {
    for (const over of [{ paidOn: "2026-10-06" }, { paidOn: "2026-10-05", paidAmount: 1 }]) {
      const res = await put([item(1, over), item(2)])
      expect([res.status, res.body.error], JSON.stringify(over)).toEqual([409, "payment_requires_disbursement"])
    }
    expect(paymentWrites()).toHaveLength(0)
  })

  it("撤銷要理由；填了就清掉並在備註留痕", async () => {
    expect((await put([item(1, { paidOn: null }), item(2)])).body.error).toBe("reason_required")
    const res = await put([item(1, { paidOn: null }), item(2)], "登記錯誤")
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(row(1)).toMatchObject({ paid_on: null, paid_amount: null })
    expect(row(1).note).toContain("登記錯誤")
  })
})

it("放款單連動付清的期別：不能在這裡改日期（linked_to_disbursement）", async () => {
  Object.assign(row(1), { paid_on: "2026-10-05", paid_amount: "50000", disbursement_id: DISB })
  fake.db.disbursements = [{ id: DISB, tenant_id: TENANT_ID, status: "paid", disbursement_no: "D-1" }]
  const res = await put([item(1, { paidOn: "2026-10-06" }), item(2)])
  expect([res.status, res.body.error]).toEqual([409, "linked_to_disbursement"])
  expect(row(1).paid_on).toBe("2026-10-05")
})
