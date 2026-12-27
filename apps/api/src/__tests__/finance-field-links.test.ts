import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 後台欄位連動：應付清單帶專案承接公司、廠商改名、應收的預計收款日、報表統編退回預設公司主檔。
 * ⚠️ 全是假資料（repo 公開）。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))

import { resolveLetterhead } from "../lib/letterhead.js"
import { buildPayables, serializeAllocation, type AllocationRow } from "../services/disbursements.js"
import { buildReceivables, currentVendorName, loadP3Settings, loadSettledSubcontractIds, serializeSubcontract, type PaymentRow, type SubcontractRow } from "../services/project-application-store.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const C1 = "cccccccc-0000-4000-8000-000000000001"
const C2 = "cccccccc-0000-4000-8000-000000000002"
const P1 = "dddddddd-0000-4000-8000-000000000001"
const V1 = "aaaaaaaa-0000-4000-8000-00000000000a"
const S1 = "dddddddd-0000-4000-8000-0000000000a1"
const S2 = "dddddddd-0000-4000-8000-0000000000a2"

const company = (id: string, extra: Row = {}): Row => ({ id, tenant_id: TENANT_ID, name: `測試公司${id.slice(-1)}`, tax_id: null, is_default: false, is_active: true, ...extra })
const billing = (id: string, no: number, extra: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, project_id: P1, installment_no: no, kind: "installment", percentage: "50", milestone: null, planned_on: null,
  calculated_amount: "500", residue_applied: null, override_amount: null, override_reason: null, billed_on: null, billed_amount: null,
  invoice_no: null, invoiced_on: null, received_on: null, received_amount: null, note: null, deleted_at: null, created_at: "2026-01-01T00:00:00.000Z", ...extra,
})
const payment = (id: string, sub: string, no: number, extra: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, subcontract_id: sub, installment_no: no, percentage: "50", amount: "500", override_amount: null, override_reason: null,
  due_when: null, paid_on: null, paid_amount: null, withheld_amount: "0", paying_company_id: null, receipt_issuer_company_id: null, receipt_ref: null,
  disbursement_id: null, note: null, accepted_on: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", ...extra,
})

beforeEach(() => {
  fake.reset()
  fake.db.tenants = [{ id: TENANT_ID, name: "測試租戶", branding: {}, features: {} }]
  fake.db.companies = [company(C1, { is_default: true, tax_id: "00000000" }), company(C2, { tax_id: "11111111" })]
  fake.db.clients = []
  fake.db.contracts = []
  fake.db.projects = [{ id: P1, tenant_id: TENANT_ID, name: "測試專案", code: "ZZ-001", project_no: null, company_id: C2, client_id: null, lead_emp_id: null, archived_at: null, reserved_at: null, replaced_by_project_id: null, deleted_at: null }]
  fake.db.project_billings = []
  fake.db.project_subcontracts = [{
    id: S1, tenant_id: TENANT_ID, project_id: P1, deleted_at: null, kind: "subcontract", amount: "1000", discipline: null, withholding_rate: "0", withholding_threshold: 20000,
    vendor_id: V1, vendor_name: "測試舊名行", contact: null, item: null, billing_basis: null, order_type: null, contract_id: null, sort_order: 0, note: null,
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
  }]
  fake.db.project_subcontract_payments = [payment("pay-1", S1, 1, { paying_company_id: C1 }), payment("pay-2", S1, 2)]
})

describe("應付清單帶付款公司需要的資料", () => {
  it("每期帶期款的放款公司與專案承接公司；金額不變", async () => {
    const r = await buildPayables(TENANT_ID, {})
    expect(r.payables.map((p) => [p.installmentNo, p.payingCompanyId, p.projectCompanyId, p.netAmount])).toEqual([
      [1, C1, C2, 500],
      [2, null, C2, 500],
    ])
    expect(r.summary).toEqual({ count: 2, grossTotal: 1000, withheldTotal: 0, netTotal: 1000 })
  })
})

describe("應付清單超過 1000 案", () => {
  it("專案分頁讀完，排在第 1000 案之後的應付也算進去", async () => {
    const template = fake.db.projects![0]!
    const filler = Array.from({ length: 1200 }, (_, i) => ({ ...template, id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }))
    fake.db.projects = [...filler, template]
    fake.limits.maxRows = 1000
    const r = await buildPayables(TENANT_ID, {})
    expect(r.summary).toEqual({ count: 2, grossTotal: 1000, withheldTotal: 0, netTotal: 1000 })
  })
})

describe("廠商改名", () => {
  const sub = (over: Partial<SubcontractRow> = {}) => ({ id: S1, vendor_id: V1, vendor_name: "測試舊名行", vendors: { name: "測試新名行" }, ...over }) as unknown as SubcontractRow

  it("登錄廠商顯示名冊現名；非登錄或查不到名冊用當時的名稱", () => {
    expect(currentVendorName(sub())).toBe("測試新名行")
    expect(currentVendorName(sub({ vendors: [{ name: "測試新名行" }] }))).toBe("測試新名行")
    expect(currentVendorName(sub({ vendor_id: null }))).toBe("測試舊名行")
    expect(currentVendorName(sub({ vendors: null }))).toBe("測試舊名行")
    expect(currentVendorName(null)).toBeNull()
  })

  it("專案頁副委託：vendorName 一律是存檔的名稱（原樣存檔不變）；未付清才加註現名", () => {
    const pay = (paid_on: string | null) => payment("p", S1, 1, { paid_on }) as unknown as PaymentRow
    expect(serializeSubcontract(sub(), [pay(null)])).toMatchObject({ vendorName: "測試舊名行", vendorCurrentName: "測試新名行" })
    expect(serializeSubcontract(sub(), [pay("2026-02-01")])).toMatchObject({ vendorName: "測試舊名行", vendorCurrentName: null })
    expect(serializeSubcontract(sub({ vendor_name: "測試新名行" }), [pay(null)]).vendorCurrentName).toBeNull()
  })

  it("放款單分攤：未付款顯示現名、已付款保留當時的名稱", () => {
    const row = { id: "a1", project_id: P1, subcontract_id: S1, subcontract_payment_id: null, amount: "500", withheld_amount: "0", note: null, created_at: "2026-01-01" } as unknown as AllocationRow
    const ctx = { projects: new Map(), subcontracts: new Map([[S1, sub()]]), payments: new Map() }
    expect(serializeAllocation(row, ctx).vendorName).toBe("測試新名行")
    expect(serializeAllocation(row, ctx, true).vendorName).toBe("測試舊名行")
  })

  it("總表：期款全部付清才算付清（沒有期款或還有未付都不算）", async () => {
    fake.db.project_subcontract_payments!.push(payment("pay-3", S2, 1, { paid_on: "2026-02-01" }))
    expect([...(await loadSettledSubcontractIds(TENANT_ID, [S1, S2, "none"]))]).toEqual([S2])
    fake.reads.length = 0
    expect((await loadSettledSubcontractIds(TENANT_ID, [])).size).toBe(0)
    expect(fake.reads).toEqual([])
  })
})

describe("應收清單的預計收款日", () => {
  it("未開票的期別也帶預計日；逾期天數、未收、排序不受影響", async () => {
    const load = async () => buildReceivables(TENANT_ID, { projectIds: null, status: "open", today: "2026-12-27", settings: await loadP3Settings(TENANT_ID) })
    const rows = () => [billing("b1", 1, { invoiced_on: "2026-12-01", billed_on: "2026-12-01" }), billing("b2", 2)]
    fake.db.project_billings = rows()
    const before = await load()
    fake.db.project_billings = rows().map((b, i) => ({ ...b, planned_on: i === 0 ? "2027-01-31" : "2026-01-01" }))
    const after = await load()
    expect(after.map((r) => [r.installmentNo, r.plannedOn])).toEqual([[1, "2027-01-31"], [2, "2026-01-01"]])
    expect(after.map((r) => ({ ...r, plannedOn: null }))).toEqual(before)
  })
})

describe("報表抬頭統編", () => {
  it("公司空間有填用公司空間的；沒填用預設公司主檔；都沒有回空字串", async () => {
    expect((await resolveLetterhead(TENANT_ID)).taxId).toBe("00000000")
    fake.db.tenants![0].branding = { taxId: "22222222" }
    expect((await resolveLetterhead(TENANT_ID)).taxId).toBe("22222222")
    fake.db.tenants![0].branding = { taxId: " " }
    fake.db.companies![0].tax_id = null
    expect((await resolveLetterhead(TENANT_ID)).taxId).toBe("")
  })

  it("查公司主檔失敗不擋報表", async () => {
    fake.injectError({ table: "companies", action: "select", error: { message: "boom" } })
    expect((await resolveLetterhead(TENANT_ID)).taxId).toBe("")
  })
})
