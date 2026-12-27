import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * I-13 承辦建放款草稿並簽收：承辦 → 經理 → 會計 → 老闆 → 放款。
 * ⚠️ 全是假資料（repo 公開）。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { tabsForRoute } from "../middleware/ess-tab-guard.js"
import { disbursementDraftsRouter } from "../routes/disbursement-drafts.js"
import { decideDisbursement, resetDisbursementApprovalProbe } from "../services/disbursement-approval.js"
import { disbursementsHaveHandler } from "../services/disbursements.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(disbursementDraftsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const id = (n: number) => `bbbbbbbb-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`
const [HANDLER, MANAGER, ACC, BOSS, HR, OTHER] = [1, 2, 3, 4, 5, 6].map(id) as [string, string, string, string, string, string]
const COMPANY = "cccccccc-0000-4000-8000-000000000001"
const DEPT = "dddddddd-0000-4000-8000-00000000000d"
const P1 = "dddddddd-0000-4000-8000-000000000001"
const P2 = "dddddddd-0000-4000-8000-000000000002"
const VENDOR = "aaaaaaaa-0000-4000-8000-00000000000a"
const SUB1 = "dddddddd-0000-4000-8000-0000000000a1"
const SUB2 = "dddddddd-0000-4000-8000-0000000000a2"
const PAY1 = "dddddddd-0000-4000-8000-0000000000b1"
const PAY2 = "dddddddd-0000-4000-8000-0000000000b2"
const NOW = "2026-01-01T00:00:00.000Z"

const emp = (eid: string, user: string, role: string, name: string, dept: string | null = null): Row => ({ id: eid, tenant_id: TENANT_ID, user_id: user, role, dept_id: dept, name, status: "active", emp_no: null, created_at: NOW })
const project = (pid: string, code: string, lead: string | null): Row => ({ id: pid, tenant_id: TENANT_ID, code, name: `測試專案 ${code}`, lead_emp_id: lead, dept_id: null, archived_at: null, reserved_at: null, client_id: null, deleted_at: null })
const sub = (sid: string, pid: string): Row => ({
  id: sid, tenant_id: TENANT_ID, project_id: pid, deleted_at: null, kind: "subcontract", amount: "1000", discipline: "電機", withholding_rate: "0", withholding_threshold: 20000,
  vendor_id: VENDOR, vendor_name: "測試甲工程行", contact: null, item: null, billing_basis: null, order_type: null, contract_id: null, sort_order: 0, note: null, withholding_date: null, invoice_no: null, invoice_date: null, created_at: NOW, updated_at: NOW,
})
const pay = (pid: string, sid: string): Row => ({
  id: pid, tenant_id: TENANT_ID, subcontract_id: sid, installment_no: 1, percentage: "100", amount: "1000", override_amount: null, override_reason: null, due_when: null, paid_on: null, paid_amount: null,
  withheld_amount: "0", paying_company_id: null, receipt_issuer_company_id: null, receipt_ref: null, disbursement_id: null, note: null, accepted_on: null, accepted_by_emp_id: null, acceptance_note: null, created_at: NOW, updated_at: NOW,
})

beforeEach(() => {
  fake.reset()
  resetDisbursementApprovalProbe()
  resetColumnProbeCache()
  fake.db.employees = [
    emp(HANDLER, "handler", "employee", "測試承辦", DEPT),
    emp(MANAGER, "manager", "employee", "測試經理", DEPT),
    emp(ACC, "acc", "accountant", "測試會計"),
    emp(BOSS, "boss", "employee", "測試老闆"),
    emp(HR, "hr", "hr_admin", "測試人資"),
    emp(OTHER, "other", "employee", "測試同事", DEPT),
  ]
  fake.db.tenants = [{ id: TENANT_ID, features: { approval: { fallbackApproverEmpId: BOSS } } }]
  fake.db.departments = [{ id: DEPT, tenant_id: TENANT_ID, parent_id: null, name: "測試部", manager_emp_id: MANAGER, manager_emp_ids: [MANAGER], created_at: NOW }]
  fake.db.companies = [
    { id: COMPANY, tenant_id: TENANT_ID, name: "測試付款公司", bank_name: null, bank_account: null, is_active: true, is_default: true },
    { id: "cccccccc-0000-4000-8000-000000000002", tenant_id: TENANT_ID, name: "測試停用公司", bank_name: null, bank_account: null, is_active: false, is_default: false },
  ]
  fake.db.projects = [project(P1, "ZZ-001", HANDLER), project(P2, "ZZ-002", null)]
  fake.db.vendors = [{ id: VENDOR, tenant_id: TENANT_ID, name: "測試甲工程行", short_name: null, bank_name: "測試銀行", bank_code: "999", bank_account: "0000111222", account_holder: "測試甲工程行", deleted_at: null, is_affiliate: false }]
  fake.db.project_subcontracts = [sub(SUB1, P1), sub(SUB2, P2)]
  fake.db.project_subcontract_payments = [pay(PAY1, SUB1), pay(PAY2, SUB2)]
  for (const t of ["approval_flows", "disbursement_approval_steps", "project_members", "contracts", "project_billings", "disbursements", "disbursement_allocations", "disbursement_attachments", "audit_logs", "notifications"]) fake.db[t] = []
})

const post = (user: string, path: string, body: Row = {}) => request(app).post(path).set("Authorization", `Bearer ${user}`).send(body)
const get = (user: string, path: string) => request(app).get(path).set("Authorization", `Bearer ${user}`)
const DRAFT = { payingCompanyId: COMPANY, subcontractPaymentId: PAY1, received: true }
const GENERAL = { payingCompanyId: COMPANY, vendorId: VENDOR, amount: 500, purpose: "圖說印刷", confirmNonInstallment: true, received: true }
const disb = (did: string) => fake.db.disbursements!.find((d) => d.id === did) as Row
const kinds = (did: string) =>
  fake.db.disbursement_approval_steps!
    .filter((s) => s.disbursement_id === did)
    .sort((a, b) => Number(a.step_order) - Number(b.step_order))
    .map((s) => (s.candidate_emp_ids as string[] | null) ?? [s.approver_emp_id])

describe("承辦建草稿＋簽收 → 經理 → 會計 → 老闆 → 已核准", () => {
  it("期款：建單、記承辦簽收與驗收、送出三關，逐關簽完才是已核准", async () => {
    const res = await post("handler", "/my/disbursement-drafts", DRAFT)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body.submitError).toBeNull()
    const did = res.body.disbursement.id as string
    expect(res.body.disbursement).toMatchObject({ status: "pending_approval", amount: 1000, handlerName: "測試承辦" })
    expect(disb(did)).toMatchObject({ handler_emp_id: HANDLER, handler_name: "測試承辦", created_by_emp_id: HANDLER })
    expect(fake.db.project_subcontract_payments!.find((p) => p.id === PAY1)).toMatchObject({ accepted_by_emp_id: HANDLER })
    expect(kinds(did)).toEqual([[MANAGER], [ACC], [BOSS]])

    const sign = (empId: string, role: string) => decideDisbursement({ action: "approve", tenantId: TENANT_ID, id: did, actor: { empId, role } })
    await expect(sign(ACC, "accountant")).rejects.toBeTruthy() // 還沒輪到會計
    await sign(MANAGER, "employee")
    expect(disb(did).status).toBe("pending_approval")
    await sign(ACC, "accountant")
    expect(disb(did).status).toBe("pending_approval")
    await sign(BOSS, "employee")
    expect(disb(did).status).toBe("approved")
  })

  it("一般支出：任何在職員工可建，照名冊帶帳戶，但回應不含收款帳號", async () => {
    const res = await post("other", "/my/disbursement-drafts", GENERAL)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(disb(res.body.disbursement.id).payee_bank_account).toContain("0000111222")
    expect(JSON.stringify(res.body)).not.toContain("0000111222")
  })

  it("沒勾已收到 → 400，不建單", async () => {
    const { received: _r, ...rest } = DRAFT
    expect((await post("handler", "/my/disbursement-drafts", rest)).status).toBe(400)
    expect(fake.db.disbursements).toHaveLength(0)
  })

  it("不是自己負責的專案期款 → 403；同一期重複請款 → 409", async () => {
    const other = await post("handler", "/my/disbursement-drafts", { ...DRAFT, subcontractPaymentId: PAY2 })
    expect([other.status, other.body.error]).toEqual([403, "payment_not_allowed"])
    await post("handler", "/my/disbursement-drafts", DRAFT)
    const dup = await post("handler", "/my/disbursement-drafts", DRAFT)
    expect([dup.status, dup.body.error]).toEqual([409, "payment_already_requested"])
    expect(fake.db.disbursements).toHaveLength(1)
  })

  it("選項只列自己負責、還沒請款的期款與啟用中的公司", async () => {
    const before = await get("handler", "/my/disbursement-drafts/options")
    expect(before.body.payments.map((p: Row) => p.subcontractPaymentId)).toEqual([PAY1])
    expect(before.body.companies.map((c: Row) => c.name)).toEqual(["測試付款公司"])
    expect((await get("other", "/my/disbursement-drafts/options")).body.payments).toEqual([])
    await post("handler", "/my/disbursement-drafts", DRAFT)
    expect((await get("handler", "/my/disbursement-drafts/options")).body.payments).toEqual([])
  })

  it("退回後承辦可改並重新簽收送出；別人看不到、也動不了", async () => {
    const did = (await post("other", "/my/disbursement-drafts", GENERAL)).body.disbursement.id as string
    await decideDisbursement({ action: "reject", tenantId: TENANT_ID, id: did, actor: { empId: MANAGER, role: "employee" }, comment: "金額不對" })
    expect((await get("handler", "/my/disbursement-drafts")).body.drafts).toEqual([])
    expect((await post("handler", `/my/disbursement-drafts/${did}/resubmit`, { received: true })).status).toBe(404)
    const mine = await get("other", "/my/disbursement-drafts")
    expect(mine.body.drafts[0].approvalSteps.some((s: Row) => s.decision === "rejected" && s.comment === "金額不對")).toBe(true)
    const again = await post("other", `/my/disbursement-drafts/${did}/resubmit`, { amount: 450, received: true })
    expect(again.status, JSON.stringify(again.body)).toBe(200)
    expect(again.body.disbursement).toMatchObject({ status: "pending_approval", amount: 450 })
  })

  it("簽收欄位還沒套用（migration 0220）→ 照常建單送簽，簽收寫在備註", async () => {
    fake.injectError({ table: "disbursements", action: "select", error: { code: "42703", message: "column handler_emp_id does not exist" } })
    expect(await disbursementsHaveHandler()).toBe(false)
    const res = await post("handler", "/my/disbursement-drafts", DRAFT)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(disb(res.body.disbursement.id).note).toContain("承辦簽收（測試承辦")
  })
})

it("員工端頁籤權限：代廠商請款跟著「費用報銷」", () => {
  expect(tabsForRoute("GET", "/my/disbursement-drafts/options")).toEqual(["expenses"])
})
