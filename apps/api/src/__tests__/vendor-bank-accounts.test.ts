import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 廠商多收款帳號（0127）：雙人覆核、放款選帳號的守門、租戶與廠商隔離、migration 未套用。
 * 純測試（fake-supabase）；真正的 DB 函式在 packages/db/src/vendor-bank-change-fn.live.test.ts。全部是假資料。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))
const gap = vi.hoisted(() => ({ missing: false }))
vi.mock("../lib/schema-compat.js", async (original) => {
  const real = await original<typeof import("../lib/schema-compat.js")>()
  return { ...real, columnsExist: async (t: string, c: string) => !(gap.missing && c.includes("vendor_bank_account_id")) && real.columnsExist(t, c) }
})

import { disbursementsRouter } from "../routes/disbursements.js"
import { vendorBankAccountsRouter } from "../routes/vendor-bank-accounts.js"
import { vendorBankChangesRouter } from "../routes/vendor-bank-changes.js"
import { subcontractsRouter } from "../routes/subcontracts.js"
import { vendorsRouter } from "../routes/vendors.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { assertPayeeNotRegisteredVendor, payDisbursement } from "../services/disbursements.js"
import { resetDisbursementApprovalProbe, submitDisbursement } from "../services/disbursement-approval.js"
import { loadRosterNameKeyIndex, rosterMatchesOf } from "../services/roster-name-keys.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"
import { HR_DISBURSE } from "./helpers/hr-permissions.js"

const app = express()
app.use(express.json())
for (const r of [vendorsRouter, vendorBankAccountsRouter, vendorBankChangesRouter, disbursementsRouter, subcontractsRouter]) app.use(r)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
const as = (token: string, r: request.Test) => r.set("Authorization", `Bearer ${token}`)

const HR = "bbbbbbbb-0000-4000-8000-000000000801"
const ACCT = "bbbbbbbb-0000-4000-8000-000000000802"
const BOSS = "bbbbbbbb-0000-4000-8000-000000000803"
const STAFF = "bbbbbbbb-0000-4000-8000-000000000804"
const PA = "bbbbbbbb-0000-4000-8000-000000000805"
const COMPANY = "cccccccc-0000-4000-8000-000000000801"
const V = "aaaaaaaa-0000-4000-8000-000000000801"
const V2 = "aaaaaaaa-0000-4000-8000-000000000802"
const VX = "aaaaaaaa-0000-4000-8000-000000000803"
const A = "acacacac-0000-4000-8000-000000000801"
const A2 = "acacacac-0000-4000-8000-000000000802"
const P = "dddddddd-0000-4000-8000-000000000801"
const AX = "acacacac-0000-4000-8000-000000000803"
const actor = { empId: HR, role: "hr_admin" }

const account = (id: string, vendorId: string, over: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, vendor_id: vendorId, label: "備用", bank_code: "001", bank_name: "測試二銀", bank_account: "0000555", account_holder: "測試甲專戶",
  is_default: false, disabled_at: null, bank_changed_at: null, bank_verified_at: "2026-11-01T00:00:00.000Z", bank_verified_by: BOSS, created_at: "2026-11-01T00:00:00.000Z", ...over,
})
const vendor = (id: string, name: string, over: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, name, short_name: null, bank_name: "測試銀行", bank_code: "999", bank_account: "0000111", account_holder: name,
  deleted_at: null, bank_changed_at: null, bank_verified_at: "2026-11-01T00:00:00.000Z", bank_verified_by: null, ...over,
})
const NEW = { label: "工程款專戶", bankCode: "002", bankName: "測試三銀", bankAccount: "0000-777", accountHolder: "測試甲工程行" }
const newDisb = (over: Row = {}): Row => ({
  payeeKind: "vendor", vendorId: V, payingCompanyId: COMPANY, method: "transfer", amount: 1000, purpose: "測試用途", allocations: [], ...over,
})

beforeEach(() => {
  gap.missing = false
  fake.reset()
  resetColumnProbeCache()
  resetDisbursementApprovalProbe()
  fake.db.tenants = [{ id: TENANT_ID, features: { ...HR_DISBURSE, approval: { fallbackApproverEmpId: BOSS } } }]
  const emp = (id: string, user: string, role: string): Row => ({ id, tenant_id: TENANT_ID, user_id: user, role, dept_id: null, name: `測試${role}`, status: "active" })
  fake.db.employees = [emp(HR, "hr-user", "hr_admin"), emp(ACCT, "acct-user", "accountant"), emp(BOSS, "boss-user", "employee"), emp(STAFF, "staff-user", "employee"), emp(PA, "pa-user", "platform_admin")]
  fake.db.companies = [{ id: COMPANY, tenant_id: TENANT_ID, name: "測試付款公司", bank_name: null, bank_account: null, is_active: true, is_default: true }]
  fake.db.vendors = [vendor(V, "測試甲工程行"), vendor(V2, "範例乙水電"), vendor(VX, "外部丙", { tenant_id: OTHER_TENANT_ID })]
  fake.db.vendor_bank_accounts = [account(A, V), account(A2, V2), account(AX, VX, { tenant_id: OTHER_TENANT_ID })]
  for (const t of ["disbursements", "disbursement_allocations", "disbursement_attachments", "audit_logs", "vendor_bank_change_requests", "disbursement_approval_steps", "project_subcontracts", "project_subcontract_payments"]) fake.db[t] = []
  // 模擬 0127 的 decide_vendor_bank_change。
  fake.rpcHandlers.decide_vendor_bank_change = (args: Row) => {
    const r = fake.db.vendor_bank_change_requests!.find((x) => x.id === args.p_request_id)!
    const status = args.p_action === "approve" ? "approved" : args.p_action === "reject" ? "rejected" : "cancelled"
    const target = r.vendor_bank_account_id ? fake.db.vendor_bank_accounts!.find((x) => x.id === r.vendor_bank_account_id)! : fake.db.vendors!.find((x) => x.id === r.vendor_id)!
    if (status === "approved") Object.assign(target, { bank_code: r.new_bank_code, bank_name: r.new_bank_name, bank_account: r.new_bank_account, account_holder: r.new_account_holder, bank_verified_at: new Date().toISOString(), bank_verified_by: args.p_actor_emp_id })
    else if (r.vendor_bank_account_id && !target.bank_verified_at) target.disabled_at = new Date().toISOString()
    Object.assign(r, { status })
    return { data: { id: r.id, vendor_id: r.vendor_id, status }, error: null }
  }
})
const list = async (id = V) => (await as("acct-user", request(app).get(`/vendors/${id}/bank-accounts`))).body.accounts as Row[]
const row = (id = A) => fake.db.vendor_bank_accounts!.find((x) => x.id === id)!

describe("帳號清單與雙人覆核", () => {
  it("主要帳戶由 vendors 相容讀取，排第一且預設", async () => {
    expect(await list()).toMatchObject([
      { id: null, isPrimary: true, bankAccount: "0000111", isDefault: true, verified: true },
      { id: A, isPrimary: false, bankAccount: "0000555", isDefault: false, verified: true },
    ])
  })

  it("新增 → 202 待覆核，核准前沒有帳戶內容也不能選；申請人不能自核、HR 不能核；老闆核准後可用", async () => {
    const res = await as("pa-user", request(app).post(`/vendors/${V}/bank-accounts`)).send(NEW)
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    const id = res.body.id as string
    expect(row(id)).toMatchObject({ bank_account: null, bank_verified_at: null })
    expect((await list()).find((a) => a.id === id)).toMatchObject({ verified: false, changePending: true })
    const pick = () => as("hr-user", request(app).post("/disbursements")).send(newDisb({ vendorBankAccountId: id }))
    expect((await pick()).body.error).toBe("vendor_bank_unverified")
    const approve = (who: string) => as(who, request(app).post(`/vendor-bank-changes/${res.body.bankChangeRequest.id}/approve`)).send({})
    expect((await approve("pa-user")).status).toBe(403)
    expect((await approve("hr-user")).status).toBe(403)
    const changes = await as("boss-user", request(app).get("/vendor-bank-changes"))
    expect(changes.body.requests[0]).toMatchObject({ vendorBankAccountId: id, vendorBankAccountLabel: "工程款專戶" })
    expect((await approve("boss-user")).status).toBe(200)
    expect((await pick()).status).toBe(201)
    expect(fake.db.vendors![0]!.bank_account).toBe("0000111")
  })

  it("退回新增 → 不留在清單", async () => {
    const res = await as("acct-user", request(app).post(`/vendors/${V}/bank-accounts`)).send(NEW)
    await as("boss-user", request(app).post(`/vendor-bank-changes/${res.body.bankChangeRequest.id}/reject`)).send({ note: "不符" })
    expect(await list()).toHaveLength(2)
  })

  it("沒有人能覆核 → 409，不留下空帳號列", async () => {
    fake.db.employees = fake.db.employees!.filter((e) => e.id !== BOSS && e.id !== PA)
    const res = await as("acct-user", request(app).post(`/vendors/${V}/bank-accounts`)).send(NEW)
    expect(res.body.error).toBe("no_bank_change_reviewer")
    expect(fake.db.vendor_bank_accounts).toHaveLength(3)
  })

  it("重複帳號、非數字帳號、別家廠商名稱當戶名 → 擋", async () => {
    const add = (over: Row) => as("acct-user", request(app).post(`/vendors/${V}/bank-accounts`)).send({ ...NEW, ...over })
    expect((await add({ bankAccount: "0000-111" })).body.error).toBe("vendor_bank_account_duplicate")
    expect((await add({ bankAccount: "TW-12" })).status).toBe(400)
    expect((await add({ accountHolder: "範例乙水電" })).body.error).toBe("vendor_name_similar")
    expect(fake.db.vendor_bank_change_requests).toHaveLength(0)
  })

  it("改帳戶內容：要原因、送覆核、核准前不變；有在途放款單 → 409", async () => {
    const patch = (body: Row) => as("acct-user", request(app).patch(`/vendors/${V}/bank-accounts/${A}`)).send(body)
    expect((await patch({ bankAccount: "0000888" })).body.error).toBe("change_reason_required")
    fake.db.disbursements = [{ id: "e1", tenant_id: TENANT_ID, vendor_id: V, vendor_bank_account_id: A, status: "approved" }]
    expect((await patch({ bankAccount: "0000888", changeReason: "測試" })).body.error).toBe("vendor_has_open_disbursements")
    fake.db.disbursements = []
    expect((await patch({ bankAccount: "0000888", changeReason: "測試" })).status).toBe(202)
    expect(row().bank_account).toBe("0000555")
  })

  it("預設只能設已確認的帳號，一家只有一個；取消就回主要帳戶", async () => {
    const patch = (isDefault: boolean) => as("acct-user", request(app).patch(`/vendors/${V}/bank-accounts/${A}`)).send({ isDefault })
    expect((await patch(true)).status).toBe(200)
    expect((await list()).map((a) => a.isDefault)).toEqual([false, true])
    expect((await patch(false)).status).toBe(200)
    expect((await list()).map((a) => a.isDefault)).toEqual([true, false])
    row().bank_verified_at = null
    expect((await patch(true)).body.error).toBe("vendor_bank_unverified")
  })

  it("權限與隔離：一般員工 403；別租戶廠商、別家廠商的帳號 404", async () => {
    expect((await as("staff-user", request(app).get(`/vendors/${V}/bank-accounts`))).status).toBe(403)
    expect((await as("staff-user", request(app).post(`/vendors/${V}/bank-accounts`)).send(NEW)).status).toBe(403)
    expect((await as("acct-user", request(app).get(`/vendors/${VX}/bank-accounts`))).status).toBe(404)
    for (const id of [A2, AX]) {
      expect((await as("acct-user", request(app).patch(`/vendors/${V}/bank-accounts/${id}`)).send({ label: "x" })).status).toBe(404)
      expect((await as("acct-user", request(app).post(`/vendors/${V}/bank-accounts/${id}/disable`))).status).toBe(404)
    }
    expect(fake.writes.filter((w) => w.table === "vendor_bank_accounts")).toHaveLength(0)
  })
})

describe("帳號名稱（標籤）", () => {
  const edit = (body: Row) => as("acct-user", request(app).patch(`/vendors/${V}/bank-accounts/${A}`)).send(body)

  it("不可冒用「主要帳戶」、不可含不可見或混用字元；新增與修改都擋、零寫入", async () => {
    for (const label of ["主要帳戶", "主要 帳戶", "主要帳戶。", "工程\u200b款", "工程а款"]) {
      const add = await as("acct-user", request(app).post(`/vendors/${V}/bank-accounts`)).send({ ...NEW, label })
      expect([add.status, add.body.error], label).toEqual([400, "invalid_account_label"])
      const upd = await edit({ label })
      expect([upd.status, upd.body.error], label).toEqual([400, "invalid_account_label"])
    }
    expect(fake.db.vendor_bank_accounts).toHaveLength(3)
    expect(row().label).toBe("備用")
    expect((await edit({ label: "材料款專戶" })).status).toBe(200)
    expect(row().label).toBe("材料款專戶")
  })

  it("待覆核期間不可改名稱；也不能跟帳戶變更同一次送", async () => {
    const both = await edit({ label: "新名稱", bankAccount: "0000888", changeReason: "換帳號" })
    expect([both.status, both.body.error]).toEqual([400, "label_change_separate"])
    expect(fake.db.vendor_bank_change_requests).toHaveLength(0)
    expect((await edit({ bankAccount: "0000888", changeReason: "換帳號" })).status).toBe(202)
    const pending = await edit({ label: "新名稱" })
    expect([pending.status, pending.body.error]).toEqual([409, "vendor_bank_change_pending"])
    expect(row().label).toBe("備用")
  })
})

describe("額外帳號的戶名也納入相近比對", () => {
  beforeEach(() => {
    row().account_holder = "範例丁營造有限公司"
    fake.db.projects = [{ id: P, tenant_id: TENANT_ID, code: "T-1", name: "測試案", kind: "main", lead_emp_id: null, dept_id: null, archived_at: null, deleted_at: null }]
  })

  it("新增或改名廠商撞到別家的額外戶名 → 409；自己的額外戶名不算；停用後不比", async () => {
    const add = () => as("hr-user", request(app).post("/vendors")).send({ name: "範例丁營造" })
    const hit = await add()
    expect([hit.status, hit.body.error, hit.body.matchedVendorName]).toEqual([409, "vendor_name_similar", "測試甲工程行"])
    expect((await as("hr-user", request(app).patch(`/vendors/${V2}`)).send({ name: "範例丁營造" })).body.error).toBe("vendor_name_similar")
    expect((await as("hr-user", request(app).patch(`/vendors/${V}`)).send({ name: "範例丁營造" })).status).toBe(200)
    fake.db.vendors![0]!.name = "測試甲工程行"
    row().disabled_at = "2026-12-01T00:00:00.000Z"
    expect((await add()).status).toBe(201)
  })

  it("副委託填非登錄名稱撞到額外戶名 → 409 vendor_name_similar", async () => {
    const index = await loadRosterNameKeyIndex(TENANT_ID, "test")
    expect(rosterMatchesOf(index, "範例丁營造").similar.map((v) => v.id)).toEqual([V])
    const put = await as("hr-user", request(app).put(`/projects/${P}/subcontracts`)).send({ subcontracts: [{ kind: "subcontract", vendorId: null, vendorName: "範例丁營造", amount: 100 }] })
    expect([put.status, put.body.error], JSON.stringify(put.body)).toEqual([409, "vendor_name_similar"])
  })
})

describe("放款單選帳號", () => {
  const create = async (over: Row = {}) => as("hr-user", request(app).post("/disbursements")).send(newDisb({ vendorBankAccountId: A, ...over }))
  const stored = () => fake.db.disbursements![0]!

  it("選額外帳號 → 快照存該帳號；不選 → 主要帳戶", async () => {
    const res = await create()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(stored()).toMatchObject({ vendor_bank_account_id: A, vendor_bank_account_label: "備用", payee_bank_code: "001", payee_bank_account_number: "0000555", payee_account_holder: "測試甲專戶" })
    fake.db.disbursements = []
    expect((await create({ vendorBankAccountId: undefined })).status).toBe(201)
    expect(stored()).toMatchObject({ vendor_bank_account_id: null, payee_bank_account_number: "0000111" })
  })

  it("別家廠商、別租戶、不存在、停用的帳號 → 400；帳號與手填內容不符 → 400；零寫入", async () => {
    for (const id of [A2, AX, "acacacac-0000-4000-8000-000000000899"]) expect((await create({ vendorBankAccountId: id })).body.error).toBe("invalid_vendor_bank_account")
    expect((await create({ payeeBankAccount: "0000111" })).body.error).toBe("payee_bank_mismatch")
    expect((await create({ payeeName: "範例乙水電" })).body.error).toBe("payee_name_mismatch")
    expect((await create({ payeeKind: "other", vendorId: null, payeeName: "其他對象" })).body.error).toBe("invalid_vendor_bank_account")
    row().disabled_at = "2026-12-01T00:00:00.000Z"
    expect((await create()).body.error).toBe("invalid_vendor_bank_account")
    expect(fake.db.disbursements).toHaveLength(0)
  })

  it("直接建成已匯款也過同一套防線", async () => {
    row().bank_verified_at = null
    expect((await create({ status: "paid", paidOn: "2026-12-01", forceReason: "測試" })).body.error).toBe("vendor_bank_unverified")
    expect(fake.db.disbursements).toHaveLength(0)
  })

  it.each([
    ["帳號停用", () => { row().disabled_at = "2026-12-01T00:00:00.000Z" }, "vendor_bank_account_unavailable"],
    ["確認被清掉", () => { row().bank_verified_at = null }, "vendor_bank_unverified"],
    ["帳號內容已變", () => { row().bank_account = "0000999" }, "payee_bank_changed"],
    ["該帳號變更待覆核", () => { fake.db.vendor_bank_change_requests = [{ id: "r1", tenant_id: TENANT_ID, vendor_id: V, vendor_bank_account_id: A, status: "pending" }] }, "vendor_bank_change_pending"],
    ["主要帳戶變更待覆核", () => { fake.db.vendor_bank_change_requests = [{ id: "r1", tenant_id: TENANT_ID, vendor_id: V, vendor_bank_account_id: null, status: "pending" }] }, "vendor_bank_change_pending"],
  ] as Array<[string, () => void, string]>)("開單後%s → 送審、付款都擋", async (_name, change, code) => {
    await create()
    change()
    await expect(submitDisbursement(TENANT_ID, actor, stored().id)).rejects.toMatchObject({ httpStatus: 409, code })
    stored().status = "approved"
    await expect(payDisbursement(TENANT_ID, actor, stored().id, { paidOn: "2026-12-02" })).rejects.toMatchObject({ httpStatus: 409, code })
    expect(stored().status).toBe("approved")
  })

  it("另一個帳號待覆核不擋主要帳戶的單", async () => {
    await create({ vendorBankAccountId: null })
    fake.db.vendor_bank_change_requests = [{ id: "r1", tenant_id: TENANT_ID, vendor_id: V, vendor_bank_account_id: A, status: "pending" }]
    stored().status = "approved"
    expect((await payDisbursement(TENANT_ID, actor, stored().id, { paidOn: "2026-12-02" }))?.status).toBe("paid")
  })

  it("草稿改選帳號 → 快照整組換；帳號停用後仍可改備註；換廠商 → 清掉帳號", async () => {
    await create({ vendorBankAccountId: null })
    const patch = (body: Row) => as("hr-user", request(app).patch(`/disbursements/${stored().id}`)).send(body)
    const res = await patch({ vendorBankAccountId: A })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(stored()).toMatchObject({ vendor_bank_account_id: A, payee_bank_account_number: "0000555", payee_bank_code: "001" })
    expect((await patch({ vendorBankAccountId: A2 })).body.error).toBe("invalid_vendor_bank_account")
    row().disabled_at = "2026-12-01T00:00:00.000Z"
    expect((await patch({ note: "測試備註" })).status).toBe(200)
    expect((await patch({ vendorId: V2 })).status).toBe(200)
    expect(stored()).toMatchObject({ vendor_id: V2, vendor_bank_account_id: null, payee_bank_account_number: "0000111" })
  })

  it("已核准的單不能改帳號", async () => {
    await create()
    stored().status = "approved"
    expect((await as("hr-user", request(app).patch(`/disbursements/${stored().id}`)).send({ vendorBankAccountId: null })).status).toBe(409)
    expect(stored().vendor_bank_account_id).toBe(A)
  })

  it("「其他」收款用額外帳號的戶名 → 仍要求說明", async () => {
    await expect(assertPayeeNotRegisteredVendor(TENANT_ID, "測試甲專戶")).rejects.toMatchObject({ code: "payee_name_similar" })
  })
})

describe("migration 0127 未套用", () => {
  beforeEach(() => { gap.missing = true })
  it("清單只有主要帳戶；新增與選帳號 → 409 migration_required", async () => {
    const res = await as("acct-user", request(app).get(`/vendors/${V}/bank-accounts`))
    expect(res.body).toMatchObject({ supported: false, accounts: [{ isPrimary: true }] })
    expect((await as("acct-user", request(app).post(`/vendors/${V}/bank-accounts`)).send(NEW)).body.error).toBe("migration_required")
    expect((await as("hr-user", request(app).post("/disbursements")).send(newDisb({ vendorBankAccountId: A }))).body.error).toBe("migration_required")
  })
  it("主要帳戶放款照舊，寫入不帶新欄位；主要帳戶變更照走覆核", async () => {
    const res = await as("hr-user", request(app).post("/disbursements")).send(newDisb())
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(fake.db.disbursements![0]).not.toHaveProperty("vendor_bank_account_id")
    fake.db.disbursements![0]!.status = "approved"
    expect((await payDisbursement(TENANT_ID, actor, fake.db.disbursements![0]!.id as string, { paidOn: "2026-12-02" }))?.status).toBe("paid")
    expect((await as("acct-user", request(app).patch(`/vendors/${V}`)).send({ bankAccount: "0000222", changeReason: "測試" })).status).toBe(202)
    expect(fake.db.vendor_bank_change_requests![0]).not.toHaveProperty("vendor_bank_account_id")
  })
})
