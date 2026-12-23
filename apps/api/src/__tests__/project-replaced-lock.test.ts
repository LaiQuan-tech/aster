import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 2026-12-10 會議：舊階段鎖定與新階段金額預帶——純測試（fake-supabase，不連 DB）。
 *   • 被新階段取代且封存的專案：合約金額、期款、成員與趴數、下包金額 → 409 project_replaced_locked、零寫入；已請款期款照樣入帳。
 *   • 一般手動封存、已取消封存 → 不鎖。取消封存只有老闆／平台管理員。別租戶一律 404。
 *   • duplicate-defaults：原合約 − 已請款。
 * ⚠️ 全部是假資料。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))
vi.mock("../services/bonus-run-store.js", async (original) => ({ ...(await original<object>()), scheduleBonusRecompute: () => {} }))

import { billingsRouter } from "../routes/billings.js"
import { contractsRouter } from "../routes/contracts.js"
import { projectDuplicateRouter } from "../routes/project-duplicate.js"
import { projectsRouter } from "../routes/projects.js"
import { subcontractsRouter } from "../routes/subcontracts.js"
import { resetBillingSharesProbe } from "../services/billing-shares.js"
import { DEFAULT_COPY_OPTIONS, duplicateProject } from "../services/project-duplicate.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
for (const r of [billingsRouter, contractsRouter, projectDuplicateRouter, projectsRouter, subcontractsRouter]) app.use(r)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
const as = (token: string, r: request.Test) => r.set("Authorization", `Bearer ${token}`)

const P = "dddddddd-0000-4000-8000-000000000701"
const NEXT = "dddddddd-0000-4000-8000-000000000702"
const FOREIGN = "dddddddd-0000-4000-8000-000000000703"
const BILLED = "f0000000-0000-4000-8000-000000000701"
const UNBILLED = "f0000000-0000-4000-8000-000000000702"
const CONTRACT = "c0000000-0000-4000-8000-000000000701"
const SUB = "50000000-0000-4000-8000-000000000701"
const MEMBER = "a0000000-0000-4000-8000-000000000701"
const BOSS = "bbbbbbbb-0000-4000-8000-000000000701"
const HR = "bbbbbbbb-0000-4000-8000-000000000702"
const STAFF = "bbbbbbbb-0000-4000-8000-000000000703"
const STAFF2 = "bbbbbbbb-0000-4000-8000-000000000704"

const project = (over: Row): Row => ({
  tenant_id: TENANT_ID, name: "測試舊階段", code: "T-115-701", fiscal_year: 2026, description: null, status: "closed", status_reason: null,
  status_effective_on: null, status_changed_at: null, archived_at: "2026-06-01T00:00:00.000Z", archive_reason: "測試", replaced_by_project_id: NEXT,
  starts_on: null, ends_on: null, opened_on: "2026-01-01", dept_id: null, lead_emp_id: null, share_mode: "pool_pct", bonus_pool: null, bonus_rate_pct: "3",
  created_at: "2026-01-01T00:00:00.000Z", client_id: null, parent_project_id: null, kind: "main", reserved_at: null, site_address: null, site_area_m2: null,
  design_scope: [], invoice_type: null, payment_method: null, closing_day: null, payment_day: null, other_expenses: "0", engineers: {}, company_id: null,
  share_pct_by_role: null, deleted_at: null, project_no: null, ...over,
})
const billing = (id: string, no: number, over: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, project_id: P, installment_no: no, kind: "installment", percentage: "50", milestone: null, planned_on: null,
  calculated_amount: "50000", residue_applied: null, override_amount: null, override_reason: null, billed_on: null, billed_amount: null, invoice_no: null,
  invoiced_on: null, received_on: null, received_amount: null, note: null, created_at: "2026-01-05T00:00:00.000Z", deleted_at: null, ...over,
})
const old = () => fake.db.projects!.find((p) => p.id === P)!
const writes = () => fake.writes.filter((w) => w.table !== "audit_logs")

beforeEach(() => {
  fake.reset()
  resetBillingSharesProbe()
  resetColumnProbeCache()
  fake.db.tenants = [{ id: TENANT_ID, features: { approval: { fallbackApproverEmpId: BOSS } } }]
  const emp = (id: string, user: string, role: string, name: string): Row => ({ id, tenant_id: TENANT_ID, user_id: user, role, dept_id: null, name, emp_no: null, status: "active" })
  fake.db.employees = [emp(BOSS, "boss-user", "employee", "測試老闆"), emp(HR, "hr-user", "hr_admin", "測試人資"), emp(STAFF, "staff-user", "employee", "測試員工"), emp(STAFF2, "staff2-user", "employee", "測試員工二")]
  fake.db.projects = [project({ id: P }), project({ id: NEXT, code: "T-115-701-1", archived_at: null, replaced_by_project_id: null, status: "active" }), project({ id: FOREIGN, tenant_id: OTHER_TENANT_ID })]
  fake.db.project_settings = [{ tenant_id: TENANT_ID, vat_rate: "0.05", disciplines: ["電機"], default_share_pct_by_role: {}, stamp_duty_rate: "0.001", stamp_duty_lookback_years: 7 }]
  fake.db.contracts = [{ id: CONTRACT, tenant_id: TENANT_ID, project_id: P, our_role: "contractor", doc_type: "contract", amount: "100000", is_primary: true, deleted_at: null, signed_on: null, created_at: "2026-01-01T00:00:00.000Z" }]
  fake.db.project_billings = [billing(BILLED, 1, { billed_on: "2026-02-01", billed_amount: "40000" }), billing(UNBILLED, 2)]
  fake.db.project_members = [{ id: MEMBER, tenant_id: TENANT_ID, project_id: P, employee_id: STAFF, role_in_project: "member", share_pct: "10", share_amount: null, created_at: "2026-01-01T00:00:00.000Z", deleted_at: null }]
  fake.db.project_subcontracts = [{ id: SUB, tenant_id: TENANT_ID, project_id: P, kind: "subcontract", amount: "20000", vendor_id: null, vendor_name: "測試下包", withholding_rate: "0", withholding_threshold: "20000", sort_order: 0, created_at: "2026-01-01T00:00:00.000Z", deleted_at: null }]
  fake.db.project_subcontract_payments = []
  fake.db.project_billing_shares = []
  fake.db.project_billing_bonus_dates = []
})

/** 鎖定要擋的操作（老闆本人也擋，要先取消封存）。 */
const blocked: Array<[string, () => request.Test]> = [
  ["改合約金額", () => request(app).patch(`/contracts/${CONTRACT}`).send({ amount: 1 })],
  ["新增合約", () => request(app).post(`/projects/${P}/contracts`).send({ docType: "contract", ourRole: "contractor", amount: 1, title: "測試" })],
  ["改期款", () => request(app).put(`/projects/${P}/billings`).send({ installments: [{ installmentNo: 1, percentage: 100 }] })],
  ["未請款期款不能再請款", () => request(app).post(`/billings/${UNBILLED}/bill`).send({ billedOn: "2026-07-01" })],
  ["新增成員", () => request(app).post(`/projects/${P}/members`).send({ employeeId: STAFF2, roleInProject: "member" })],
  ["改趴數", () => request(app).patch(`/projects/${P}/members/${MEMBER}`).send({ sharePct: 20 })],
  ["移除成員", () => request(app).delete(`/projects/${P}/members/${MEMBER}`)],
  ["改獎金池", () => request(app).patch(`/projects/${P}`).send({ bonusPool: 9 })],
  ["改各角色趴數", () => request(app).patch(`/projects/${P}`).send({ sharePctByRole: { manager: 1, lead: 1, support: 1, member: 1 } })],
  ["改下包金額", () => request(app).put(`/projects/${P}/subcontracts`).send({ subcontracts: [{ id: SUB, kind: "subcontract", vendorName: "測試下包", amount: 1 }] })],
  ["新增下包", () => request(app).put(`/projects/${P}/subcontracts`).send({ subcontracts: [{ id: SUB, kind: "subcontract", vendorName: "測試下包", amount: 20000 }, { kind: "subcontract", vendorName: "測試下包二", amount: 5 }] })],
]

describe("舊階段鎖定", () => {
  it.each(blocked)("%s → 409 project_replaced_locked、零寫入", async (_name, make) => {
    const res = await as("boss-user", make())
    expect(res.body.error, `${res.status} ${JSON.stringify(res.body)}`).toBe("project_replaced_locked")
    expect(res.status).toBe(409)
    expect(writes()).toHaveLength(0)
  })

  it.each([["一般手動封存", { replaced_by_project_id: null }], ["已取消封存", { archived_at: null }]] as Array<[string, Row]>)("%s → 不回鎖定錯誤", async (_name, over) => {
    for (const [name, make] of blocked) {
      Object.assign(old(), over)
      const res = await as("boss-user", make())
      expect(res.body.error, name).not.toBe("project_replaced_locked")
      expect(res.status, name).not.toBe(500)
    }
  })

  it("已請款期款仍可登錄入帳；未請款也未開票的不行", async () => {
    const ok = await as("hr-user", request(app).post(`/billings/${BILLED}/receive`)).send({ receivedOn: "2026-07-10", receivedAmount: 40000 })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(fake.db.project_billings!.find((b) => b.id === BILLED)!.received_on).toBe("2026-07-10")
    const no = await as("hr-user", request(app).post(`/billings/${UNBILLED}/receive`)).send({ receivedOn: "2026-07-10", receivedAmount: 1 })
    expect(no.status).toBe(409)
    expect(fake.db.project_billings!.find((b) => b.id === UNBILLED)!.received_on).toBeNull()
  })

  it("取消封存：HR 403 project_unlock_boss_only；老闆可以，之後就能改", async () => {
    const hr = await as("hr-user", request(app).patch(`/projects/${P}`)).send({ archived: false })
    expect(hr.status).toBe(403)
    expect(hr.body.error).toBe("project_unlock_boss_only")
    expect(old().archived_at).not.toBeNull()
    const boss = await as("boss-user", request(app).patch(`/projects/${P}`)).send({ archived: false })
    expect(boss.status, JSON.stringify(boss.body)).toBe(200)
    expect(old().archived_at).toBeNull()
    expect((await as("boss-user", request(app).patch(`/projects/${P}/members/${MEMBER}`)).send({ sharePct: 20 })).body.error).not.toBe("project_replaced_locked")
  })

  it("沒有權限的人先被權限擋下，不透露鎖定狀態；別租戶的專案 404", async () => {
    const staff = await as("staff2-user", request(app).patch(`/contracts/${CONTRACT}`)).send({ amount: 1 })
    expect([403, 404]).toContain(staff.status)
    expect(staff.body.error).not.toBe("project_replaced_locked")
    expect((await as("boss-user", request(app).get(`/projects/${FOREIGN}/duplicate-defaults`))).status).toBe(404)
    expect((await as("boss-user", request(app).put(`/projects/${FOREIGN}/billings`)).send({ installments: [] })).status).toBe(404)
    expect(writes()).toHaveLength(0)
  })
})

describe("複製新階段", () => {
  it("預帶金額＝原合約 − 已請款；一般員工拿不到", async () => {
    const res = await as("hr-user", request(app).get(`/projects/${P}/duplicate-defaults`))
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ contractTotal: 100000, claimedTotal: 40000, suggestedAmount: 60000 })
    expect([403, 404]).toContain((await as("staff2-user", request(app).get(`/projects/${P}/duplicate-defaults`))).status)
  })

  it("複製並封存 → 原案狀態同步為結案並鎖定；不封存則維持原狀態", async () => {
    Object.assign(old(), { status: "active", archived_at: null, replaced_by_project_id: null })
    const base = { tenantId: TENANT_ID, sourceProjectId: P, actorEmpId: HR, kind: "change" as const, amount: 60000, reason: "測試", copy: DEFAULT_COPY_OPTIONS, openedOn: "2026-06-01" }
    expect((await duplicateProject({ ...base, archiveOriginal: false })).ok).toBe(true)
    expect(old()).toMatchObject({ status: "active", archived_at: null })
    const out = await duplicateProject({ ...base, archiveOriginal: true })
    expect(out.ok).toBe(true)
    expect(old().status).toBe("closed")
    expect(old().archived_at).toBeTruthy()
    expect(old().replaced_by_project_id).toBe(out.ok ? out.project.id : "")
  })
})

describe("科目上限", () => {
  const put = (n: number) => as("hr-user", request(app).put("/project-settings")).send({ disciplines: Array.from({ length: n }, (_, i) => `科別${i + 1}`) })
  it("技師科別可存 50 科，51 科 400", async () => {
    expect((await put(51)).status).toBe(400)
    const ok = await put(50)
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
  })
  it("下包專業科目清單存在，上限至少 50", async () => {
    const { OPTION_LISTS } = await import("../services/option-lists.js")
    const list = OPTION_LISTS.find((l) => l.key === "subcontract_discipline")
    expect(list?.maxItems ?? 0).toBeGreaterThanOrEqual(50)
  })
})
