import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  type Row = Record<string, any>
  const tenantId = "11111111-1111-4111-8111-111111111111"
  const projectId = "22222222-2222-4222-8222-222222222222"
  const db: Record<string, Row[]> = {}
  const operations: string[] = []
  let failPrimaryContractInsert = false
  let failBillingInsert = false
  let failSubcontractInsert = false
  let failQuotationInsert = false
  let idSeq = 0

  function fakeFrom(table: string) {
    const predicates: Array<(row: Row) => boolean> = []
    let action: "select" | "insert" | "update" | "delete" = "select"
    let payload: Row | Row[] | null = null
    let window: [number, number] | null = null
    const filtered = () => (db[table] ?? []).filter((row) => predicates.every((predicate) => predicate(row)))
    const execute = async (single: boolean) => {
      if (action === "insert") {
        operations.push(`insert:${table}`)
        if (table === "contracts" && failQuotationInsert && (payload as Row | null)?.doc_type === "quotation") {
          return { data: null, error: { message: "quotation insert failed", code: "XX000" } }
        }
        if (table === "contracts" && failPrimaryContractInsert) {
          return { data: null, error: { message: "contract insert failed", code: "XX000" } }
        }
        if (table === "project_billings" && failBillingInsert) {
          return { data: null, error: { message: "billing insert failed", code: "XX000" } }
        }
        const inputs = Array.isArray(payload) ? payload : [payload]
        const rows = inputs.map((input) => ({
          id: input?.id ?? (table === "projects" ? projectId : `00000000-0000-4000-8000-${String(++idSeq).padStart(12, "0")}`),
          created_at: "2026-10-01T00:00:00.000Z",
          deleted_at: null,
          version: 1,
          copies: 1,
          stamp_duty_required: "auto",
          ...input,
        }))
        db[table] ??= []
        db[table].push(...rows)
        return { data: single ? rows[0] : rows, error: null }
      }
      if (action === "update") {
        const rows = filtered()
        rows.forEach((row) => Object.assign(row, payload))
        return { data: single ? rows[0] ?? null : rows, error: null }
      }
      if (action === "delete") {
        operations.push(`delete:${table}`)
        if (table === "project_billings" || table === "contracts") {
          return { data: null, error: { message: `${table} hard delete forbidden`, code: "23001" } }
        }
        const doomed = new Set(filtered())
        db[table] = (db[table] ?? []).filter((row) => !doomed.has(row))
        return { data: null, error: null }
      }
      const all = filtered()
      const rows = window ? all.slice(window[0], window[1] + 1) : all
      return { data: single ? rows[0] ?? null : rows, error: null }
    }
    const builder: any = {
      select: () => builder,
      insert: (value: Row | Row[]) => ((action = "insert"), (payload = value), builder),
      update: (value: Row) => ((action = "update"), (payload = value), builder),
      delete: () => ((action = "delete"), builder),
      eq: (column: string, value: unknown) => (predicates.push((row) => row[column] === value), builder),
      is: (column: string, value: unknown) => (predicates.push((row) => (row[column] ?? null) === value), builder),
      in: (column: string, values: unknown[]) => (predicates.push((row) => values.includes(row[column])), builder),
      order: () => builder,
      limit: () => builder,
      range: (from: number, to: number) => ((window = [from, to]), builder),
      maybeSingle: () => execute(true),
      single: () => execute(true),
      then: (resolve: any, reject: any) => execute(false).then(resolve, reject),
    }
    return builder
  }

  async function fakeRpc(name: string, args: Row) {
    operations.push(`rpc:${name}`)
    if (name === "soft_delete_project") {
      const target = (db.projects ?? []).filter((row) => row.id === args.p_project_id).at(-1)
      if (!target) return { data: { status: "not_found" }, error: null }
      target.deleted_at = "2026-10-01T00:00:00.000Z"
      return { data: { status: "deleted", id: target.id, code: target.code ?? null, cascade: {}, restored: [], unverified: [] }, error: null }
    }
    if (name !== "create_project_application_atomic") return { data: null, error: { message: "unknown rpc" } }
    if (failPrimaryContractInsert) return { data: null, error: { message: "contract insert failed", code: "XX000" } }
    if (failBillingInsert) return { data: null, error: { message: "billing insert failed", code: "XX000" } }
    if (failSubcontractInsert && (args.p_subcontracts?.length ?? 0) > 0) {
      return { data: null, error: { message: "subcontract insert failed", code: "XX000" } }
    }

    const project = { id: projectId, created_at: "2026-10-01T00:00:00.000Z", ...args.p_project }
    const contract = args.p_primary_contract
      ? {
          id: `00000000-0000-4000-8000-${String(++idSeq).padStart(12, "0")}`,
          created_at: "2026-10-01T00:00:00.000Z",
          deleted_at: null,
          version: 1,
          ...args.p_primary_contract,
          tenant_id: args.p_tenant_id,
          project_id: projectId,
          is_primary: true,
        }
      : null
    const billingRows = (args.p_billings ?? []).map((billing: Row) => ({
      id: `00000000-0000-4000-8000-${String(++idSeq).padStart(12, "0")}`,
      created_at: "2026-10-01T00:00:00.000Z",
      ...billing,
      tenant_id: args.p_tenant_id,
      project_id: projectId,
    }))
    const subcontractRows = (args.p_subcontracts ?? []).map((subcontract: Row) => ({
      id: `00000000-0000-4000-8000-${String(++idSeq).padStart(12, "0")}`,
      created_at: "2026-10-01T00:00:00.000Z",
      updated_at: "2026-10-01T00:00:00.000Z",
      deleted_at: null,
      ...subcontract,
      tenant_id: args.p_tenant_id,
      project_id: projectId,
    }))
    db.projects ??= []
    db.projects.push(project)
    if (contract) {
      db.contracts ??= []
      db.contracts.push(contract)
    }
    db.project_billings ??= []
    db.project_billings.push(...billingRows)
    db.project_subcontracts ??= []
    db.project_subcontracts.push(...subcontractRows)
    return { data: { id: projectId, code: project.code }, error: null }
  }

  return {
    tenantId,
    projectId,
    db,
    operations,
    fakeFrom,
    fakeRpc,
    setFailPrimaryContractInsert(value: boolean) {
      failPrimaryContractInsert = value
    },
    setFailBillingInsert(value: boolean) {
      failBillingInsert = value
    },
    setFailSubcontractInsert(value: boolean) {
      failSubcontractInsert = value
    },
    setFailQuotationInsert(value: boolean) {
      failQuotationInsert = value
    },
  }
})

vi.mock("../lib/supabase.js", () => ({
  supabaseAdmin: {
    from: (table: string) => h.fakeFrom(table),
    rpc: (name: string, args: Record<string, unknown>) => h.fakeRpc(name, args),
  },
  getUserFromToken: async (token: string) =>
    token ? { userId: token, email: null, appMetadata: { tenant_id: h.tenantId } } : null,
}))

vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))
vi.mock("../lib/schema-compat.js", () => ({ columnsExist: async () => false }))

import { projectsRouter } from "../routes/projects.js"
import { contractsRouter } from "../routes/contracts.js"
import { loadSubcontracts } from "../services/project-application-store.js"

const app = express()
app.use(express.json())
app.use(projectsRouter, contractsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

function auth(path: string, user = "finance-user") {
  return request(app).get(path).set("Authorization", `Bearer ${user}`)
}

beforeEach(() => {
  h.setFailPrimaryContractInsert(false)
  h.setFailBillingInsert(false)
  h.setFailSubcontractInsert(false)
  h.setFailQuotationInsert(false)
  h.operations.length = 0
  h.db.tenants = [{ id: h.tenantId, timezone: "Asia/Taipei" }]
  h.db.employees = [
    { id: "aaaaaaaa-0000-4000-8000-000000000001", tenant_id: h.tenantId, user_id: "finance-user", role: "accountant", dept_id: null },
    { id: "aaaaaaaa-0000-4000-8000-000000000002", tenant_id: h.tenantId, user_id: "staff-user", role: "employee", dept_id: null },
    { id: "aaaaaaaa-0000-4000-8000-000000000003", tenant_id: h.tenantId, user_id: "hr-user", role: "hr_admin", dept_id: null },
  ]
  h.db.projects = [{ id: h.projectId, tenant_id: h.tenantId, dept_id: null, lead_emp_id: null, code: "AT-115-001" }]
  h.db.project_members = []
  h.db.project_settings = [{ tenant_id: h.tenantId, stamp_duty_rate: "0.001", stamp_duty_lookback_years: 7 }]
  h.db.contracts = [{
    id: "33333333-3333-4333-8333-333333333333",
    tenant_id: h.tenantId,
    project_id: h.projectId,
    doc_type: "contract",
    our_role: "contractor",
    title: "主合約",
    counterparty: null,
    amount: "1000000",
    signed_on: "2026-10-01",
    version: 1,
    supersedes_id: null,
    copies: 1,
    stamp_duty_required: "auto",
    stamp_duty_rate: "0.001",
    stamp_duty_amount: "1000",
    stamp_duty_paid_on: null,
    stamp_duty_note: null,
    created_at: "2026-10-01T00:00:00.000Z",
    deleted_at: null,
    is_primary: true,
  }]
  h.db.project_billings = []
  h.db.project_subcontracts = []
  h.db.vendors = [{
    id: "44444444-4444-4444-8444-444444444444",
    tenant_id: h.tenantId,
    name: "合格廠商",
    deleted_at: null,
  }]
})

describe("primary contract authorization", () => {
  it("requires authentication and project finance access for contract reads", async () => {
    expect((await request(app).get(`/projects/${h.projectId}/contracts`)).status).toBe(401)
    expect((await auth(`/projects/${h.projectId}/contracts`, "staff-user")).status).toBe(403)
    const allowed = await auth(`/projects/${h.projectId}/contracts`)
    expect(allowed.status).toBe(200)
    expect(allowed.body.contracts[0]).toMatchObject({ amount: 1_000_000, isPrimary: true })
  })

  it("requires finance access and validates a nonnegative primary amount", async () => {
    const forbidden = await request(app)
      .put(`/projects/${h.projectId}/main-contract`)
      .set("Authorization", "Bearer staff-user")
      .send({ amount: 2_000_000 })
    expect(forbidden.status).toBe(403)

    const invalid = await request(app)
      .put(`/projects/${h.projectId}/main-contract`)
      .set("Authorization", "Bearer finance-user")
      .send({ amount: -1 })
    expect(invalid.status).toBe(400)
    expect(invalid.body.error).toBe("invalid_body")
  })

  it("loads and upserts the authoritative primary contract", async () => {
    const loaded = await auth(`/projects/${h.projectId}/main-contract`)
    expect(loaded.status).toBe(200)
    expect(loaded.body.contract).toMatchObject({ amount: 1_000_000, isPrimary: true })

    const updated = await request(app)
      .put(`/projects/${h.projectId}/main-contract`)
      .set("Authorization", "Bearer finance-user")
      .send({ amount: 2_000_000, title: "統包主合約", copies: 2 })
    expect(updated.status).toBe(200)
    expect(updated.body.contract).toMatchObject({ amount: 2_000_000, title: "統包主合約", stampDutyAmount: 4_000, isPrimary: true })
  })

  it("adopts the sole active contractor leaf instead of inserting a second base contract", async () => {
    h.db.contracts = [{ ...h.db.contracts[0], is_primary: false, amount: "750000" }]
    const existingId = h.db.contracts[0].id
    const response = await request(app)
      .put(`/projects/${h.projectId}/main-contract`)
      .set("Authorization", "Bearer finance-user")
      .send({ amount: 900_000 })
    expect(response.status).toBe(200)
    expect(response.body.contract).toMatchObject({ id: existingId, amount: 900_000, isPrimary: true })
    expect(h.db.contracts).toHaveLength(1)
  })

  it("does not guess among ambiguous legacy leaves and creates a dedicated primary", async () => {
    h.db.contracts = [
      { ...h.db.contracts[0], id: "33333333-3333-4333-8333-333333333331", is_primary: false },
      { ...h.db.contracts[0], id: "33333333-3333-4333-8333-333333333332", is_primary: false },
    ]
    const response = await request(app)
      .put(`/projects/${h.projectId}/main-contract`)
      .set("Authorization", "Bearer finance-user")
      .send({ amount: 900_000 })
    expect(response.status).toBe(200)
    expect(h.db.contracts).toHaveLength(3)
    expect(h.db.contracts.filter((row) => row.is_primary)).toHaveLength(1)
  })
})

describe("POST /projects primary contract", () => {
  it("rejects bonus fields from accountants; HR needs to be the boss to set them (2026-10-26 #6)", async () => {
    h.db.projects = []
    const forbidden = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "會計不可碰獎金", code: "BONUS-NO", shareMode: "pool_pct", bonusPool: 10_000 })
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error).toBe("forbidden_bonus")
    expect(h.db.projects).toHaveLength(0)

    // 2026-10-27 分潤簡化：指定金額模式停用——任何人建案帶 fixed_amount 都 400，不建案。
    const retired = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer hr-user")
      .send({ name: "指定金額停用", code: "BONUS-FIXED", shareMode: "fixed_amount" })
    expect(retired.status).toBe(400)
    expect(retired.body.error).toBe("share_mode_fixed_amount_retired")
    expect(h.db.projects).toHaveLength(0)

    // 分潤改版 #6：只有老闆可以設定獎金池。沒設老闆 → 409；HR 不是老闆 → 403。
    const noBoss = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer hr-user")
      .send({ name: "沒設老闆", code: "BONUS-409", shareMode: "pool_pct", bonusPool: 10_000 })
    expect(noBoss.status).toBe(409)
    expect(noBoss.body.error).toBe("boss_not_configured")
    h.db.tenants = [{ id: h.tenantId, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: "aaaaaaaa-0000-4000-8000-000000000002" } } }]
    const notBoss = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer hr-user")
      .send({ name: "HR 不是老闆", code: "BONUS-403", shareMode: "pool_pct", bonusPool: 10_000 })
    expect(notBoss.status).toBe(403)
    expect(notBoss.body.error).toBe("bonus_edit_boss_only")
    // HR 建案帶預設分潤模式、沒帶獎金池 → 不算改分潤，照常建立。
    const plain = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer hr-user")
      .send({ name: "HR 一般建案", code: "BONUS-DEFAULT", shareMode: "pool_pct" })
    expect(plain.status).toBe(201)
    h.db.projects = []

    h.db.tenants = [{ id: h.tenantId, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: "aaaaaaaa-0000-4000-8000-000000000003" } } }]
    const allowed = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer hr-user")
      .send({ name: "老闆可設定獎金", code: "BONUS-YES", shareMode: "pool_pct", bonusPool: 10_000 })
    expect(allowed.status).toBe(201)
    expect(h.db.projects[0]).toMatchObject({ share_mode: "pool_pct", bonus_pool: 10_000 })
  })

  it.each([
    [{ contractAmount: 880_000 }, 880_000],
    [{ primaryContract: { amount: 990_000, title: "專案主約", signedOn: "2026-09-30" } }, 990_000],
  ])("creates one primary contractor contract from %o", async (contractInput, amount) => {
    h.db.projects = []
    h.db.contracts = []
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "新專案", code: `MANUAL-${amount}`, ...contractInput })
    expect(response.status).toBe(201)
    expect(h.db.projects).toHaveLength(1)
    expect(h.db.contracts).toHaveLength(1)
    expect(h.db.contracts[0]).toMatchObject({
      tenant_id: h.tenantId,
      project_id: response.body.id,
      doc_type: "contract",
      our_role: "contractor",
      amount,
      is_primary: true,
    })
  })

  it("rejects negative shorthand amounts before inserting a project", async () => {
    h.db.projects = []
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "負數專案", code: "NEG-1", contractAmount: -1 })
    expect(response.status).toBe(400)
    expect(h.db.projects).toHaveLength(0)
  })

  it("atomically leaves no related rows when primary-contract creation fails", async () => {
    h.db.projects = [{ id: "99999999-9999-4999-8999-999999999999", tenant_id: h.tenantId, name: "既有專案" }]
    h.db.contracts = []
    h.db.project_billings = []
    h.setFailPrimaryContractInsert(true)
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({
        name: "會回滾的新專案",
        code: "ROLLBACK-1",
        contractAmount: 123_000,
        billings: [{ installmentNo: 1, percentage: 100 }],
      })
    expect(response.status).toBe(500)
    expect(response.body.error).toBe("project_application_create_failed")
    expect(h.db.projects.map((project) => project.id)).toEqual(["99999999-9999-4999-8999-999999999999"])
    expect(h.db.project_billings).toHaveLength(0)
    expect(h.operations.filter((operation) => operation.startsWith("rpc:"))).toEqual(["rpc:create_project_application_atomic"])
    expect(h.operations.filter((operation) => operation.startsWith("delete:"))).toEqual([])
  })

  it("atomically leaves no project or primary when billing batch creation fails", async () => {
    h.db.projects = []
    h.db.contracts = []
    h.db.project_billings = []
    h.setFailBillingInsert(true)
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({
        name: "清理失敗專案",
        code: "CLEANUP-FAIL",
        contractAmount: 123_000,
        billings: [{ installmentNo: 1, percentage: 100 }],
      })
    expect(response.status).toBe(500)
    expect(response.body.error).toBe("project_application_create_failed")
    expect(h.db.projects).toHaveLength(0)
    expect(h.db.contracts).toHaveLength(0)
    expect(h.db.project_billings).toHaveLength(0)
    expect(h.operations.filter((operation) => operation.startsWith("rpc:"))).toEqual(["rpc:create_project_application_atomic"])
    expect(h.operations.filter((operation) => operation.startsWith("delete:"))).toEqual([])
  })

  it("creates the requested billing schedule and recalculates it from the new primary amount", async () => {
    h.db.projects = []
    h.db.contracts = []
    h.db.project_billings = []
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({
        name: "含期程專案",
        code: "WITH-BILLINGS",
        contractAmount: 1_000_000,
        billings: [
          { installmentNo: 1, percentage: 30, milestone: "簽約" },
          { installmentNo: 2, percentage: 70, milestone: "完工" },
          { installmentNo: 3, kind: "guild_advance", percentage: 10, milestone: "公會代墊" },
        ],
      })
    expect(response.status).toBe(201)
    expect(h.db.project_billings).toHaveLength(3)
    expect(h.db.project_billings.map((row) => row.calculated_amount)).toEqual([300_000, 700_000, 100_000])
  })

  it("atomically creates initial subcontracts that the application and annual stores can read", async () => {
    h.db.projects = []
    h.db.contracts = []
    h.db.project_subcontracts = []
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({
        name: "含副委託專案",
        code: "WITH-SUBCONTRACTS",
        contractAmount: 1_000_000,
        initialSubcontracts: [
          { discipline: "機電", vendorId: h.db.vendors[0].id, vendorName: "合格廠商", amount: 300_000, item: "機電設計" },
          { kind: "technician", discipline: "消防", vendorName: "未建檔技師", amount: 80_000 },
        ],
      })
    expect(response.status).toBe(201)
    const stored = await loadSubcontracts(h.tenantId, response.body.id)
    expect(stored).toHaveLength(2)
    expect(stored[0]).toMatchObject({ discipline: "機電", vendor_id: h.db.vendors[0].id, amount: 300_000 })
    expect(stored[1]).toMatchObject({ kind: "technician", vendor_name: "未建檔技師", amount: 80_000 })
  })

  it("rejects invalid-tenant vendors before invoking the atomic RPC", async () => {
    h.db.projects = []
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({
        name: "錯誤廠商專案",
        code: "BAD-VENDOR",
        initialSubcontracts: [{ vendorId: "55555555-5555-4555-8555-555555555555", amount: 10_000 }],
      })
    expect(response.status).toBe(400)
    expect(response.body.error).toBe("invalid_vendor")
    expect(h.operations.filter((operation) => operation.startsWith("rpc:"))).toEqual([])
  })

  describe("initialSubcontracts：vendorName 必須是 vendorId 在名冊上的名稱（2026-11-16）", () => {
    const VENDOR_ID = "44444444-4444-4444-8444-444444444444"
    const post = (initialSubcontracts: unknown[], code: string) =>
      request(app)
        .post("/projects")
        .set("Authorization", "Bearer finance-user")
        .send({ name: "測試副委託廠商專案", code, initialSubcontracts })
    const rpcCalls = () => h.operations.filter((operation) => operation.startsWith("rpc:"))

    beforeEach(() => {
      h.db.projects = []
      h.db.contracts = []
      h.db.project_subcontracts = []
      h.operations.length = 0
    })

    it("{甲的 id, 名稱乙} → 400 vendor_name_mismatch，且未呼叫 RPC", async () => {
      const response = await post([{ discipline: "機電", vendorId: VENDOR_ID, vendorName: "測試乙廠商", amount: 10_000 }], "VN-BAD")
      expect(response.status).toBe(400)
      expect(response.body).toMatchObject({ error: "vendor_name_mismatch", id: null, vendorId: VENDOR_ID })
      expect(response.body.message).toBe("廠商名稱與登錄廠商不符，請使用名冊上的名稱或改為非登錄廠商（vendorId: null）")
      expect(rpcCalls()).toEqual([])
      expect(h.db.project_subcontracts).toEqual([])
    })

    it("第二列名稱不符 → 整批 400、未呼叫 RPC", async () => {
      const response = await post([
        { discipline: "機電", vendorId: VENDOR_ID, vendorName: "合格廠商", amount: 10_000 },
        { discipline: "消防", vendorId: VENDOR_ID, vendorName: "測試乙廠商", amount: 20_000 },
      ], "VN-BAD2")
      expect(response.status).toBe(400)
      expect(response.body.error).toBe("vendor_name_mismatch")
      expect(rpcCalls()).toEqual([])
    })

    it("只帶 vendorId（名稱沒帶／null／空白）→ 201，名稱用名冊名稱補上（2026-11-16）", async () => {
      const response = await post([
        { vendorId: VENDOR_ID, amount: 10_000 },
        { vendorId: VENDOR_ID, vendorName: null, amount: 20_000 },
        { vendorId: VENDOR_ID, vendorName: "   ", amount: 30_000 },
      ], "VN-NONAME")
      expect(response.status).toBe(201)
      const stored = await loadSubcontracts(h.tenantId, response.body.id)
      expect(stored).toHaveLength(3)
      for (const row of stored) expect(row).toMatchObject({ vendor_id: VENDOR_ID, vendor_name: "合格廠商" })
    })

    it("{甲的 id, 名稱甲}（前後空白不計）→ 201", async () => {
      const response = await post([{ discipline: "機電", vendorId: VENDOR_ID, vendorName: " 合格廠商 ", amount: 10_000 }], "VN-OK")
      expect(response.status).toBe(201)
      const stored = await loadSubcontracts(h.tenantId, response.body.id)
      expect(stored[0]).toMatchObject({ vendor_id: VENDOR_ID, vendor_name: "合格廠商" })
    })

    it("第五輪 #4／第八輪：{vendorId: null／沒帶, 名稱＝名冊廠商名稱} → 409 must_bind_vendor；相近 → 409 vendor_name_similar；都未呼叫 RPC", async () => {
      for (const [i, row] of [
        { vendorId: null, vendorName: "合格廠商", amount: 10_000 },
        { vendorName: "合格-廠商.", amount: 10_000 },
      ].entries()) {
        h.operations.length = 0
        const response = await post([{ vendorId: null, vendorName: "測試名冊外廠商", amount: 5_000 }, row], `VN-BIND-${i}`)
        expect(response.status, JSON.stringify(row)).toBe(409)
        expect(response.body).toMatchObject({ error: "must_bind_vendor", matchedVendorName: "合格廠商", index: 1 })
        expect(response.body.message).toBe(`「${row.vendorName}」與名冊廠商「合格廠商」名稱相同，請在下拉選擇該廠商`)
        expect(rpcCalls()).toEqual([])
        expect(h.db.project_subcontracts).toEqual([])
      }
      for (const [i, row] of [
        { vendorName: "合格廠商股份有限公司", amount: 10_000 },
        { vendorName: "(股)合格-廠商.", amount: 10_000 },
      ].entries()) {
        h.operations.length = 0
        const response = await post([{ vendorId: null, vendorName: "測試名冊外廠商", amount: 5_000 }, row], `VN-SIM-${i}`)
        expect(response.status, JSON.stringify(row)).toBe(409)
        expect(response.body).toMatchObject({ error: "vendor_name_similar", matchedVendorName: "合格廠商", index: 1 })
        expect(response.body.message).toContain("若是不同公司請填寫說明")
        expect(rpcCalls()).toEqual([])
        expect(h.db.project_subcontracts).toEqual([])
      }
    })

    it("第八輪：相近名稱帶 confirmDistinctReason → 201（維持非登錄）", async () => {
      const response = await post(
        [{ vendorId: null, vendorName: "合格廠商股份有限公司", amount: 10_000, confirmDistinctReason: "測試：不同統編的另一家" }],
        "VN-SIM-OK",
      )
      expect(response.status, JSON.stringify(response.body)).toBe(201)
      const stored = await loadSubcontracts(h.tenantId, response.body.id)
      expect(stored[0]).toMatchObject({ vendor_id: null, vendor_name: "合格廠商股份有限公司" })
    })

    it("第九輪 D：相近說明的嚴格稽核建案前先寫（帶 confirmationId），建案後補一筆帶 project_id 與副委託 id", async () => {
      h.db.audit_logs = []
      const response = await post(
        [
          { vendorId: null, vendorName: "測試名冊外廠商", amount: 5_000 },
          { vendorId: null, vendorName: "合格廠商股份有限公司", amount: 10_000, confirmDistinctReason: "測試：不同統編的另一家" },
        ],
        "VN-SIM-AUDIT",
      )
      expect(response.status, JSON.stringify(response.body)).toBe(201)
      const audits = (h.db.audit_logs ?? []).filter((a) => a.table_name === "project_subcontracts" && a.new_row?.confirmDistinctVendor)
      expect(audits).toHaveLength(2)
      const [before, after] = audits
      expect(before.new_row).toMatchObject({ vendor_name: "合格廠商股份有限公司", confirmDistinctReason: "測試：不同統編的另一家" })
      expect(before.new_row.confirmationId).toEqual(expect.any(String))
      const stored = await loadSubcontracts(h.tenantId, response.body.id)
      const sub = stored.find((r) => r.vendor_name === "合格廠商股份有限公司")!
      expect(after.record_id).toBe(sub.id)
      expect(after.new_row).toMatchObject({
        confirmationId: before.new_row.confirmationId,
        project_id: response.body.id,
        subcontract_id: sub.id,
        similarVendorNames: ["合格廠商"],
      })
      // 建案前的嚴格稽核在 RPC 之前
      const rpcAt = h.operations.indexOf("rpc:create_project_application_atomic")
      expect(rpcAt).toBeGreaterThan(h.operations.indexOf("insert:audit_logs"))
    })

    it("第十輪：同名非登錄多列（同 sortOrder）各帶說明 → 建案後補記的副委託 id 依列 index 對回各自那列（不是全指到同一列）", async () => {
      h.db.audit_logs = []
      const response = await post(
        [
          { vendorId: null, vendorName: "合格廠商股份有限公司", amount: 1_000, sortOrder: 0, confirmDistinctReason: "測試：第一列說明" },
          { vendorId: null, vendorName: "測試名冊外廠商", amount: 5_000, sortOrder: 0 },
          { vendorId: null, vendorName: "合格廠商股份有限公司", amount: 2_000, sortOrder: 0, confirmDistinctReason: "測試：第三列說明" },
        ],
        "VN-SIM-SAME",
      )
      expect(response.status, JSON.stringify(response.body)).toBe(201)
      const stored = await loadSubcontracts(h.tenantId, response.body.id)
      const first = stored.find((r) => r.vendor_name === "合格廠商股份有限公司" && Number(r.amount) === 1_000)!
      const third = stored.find((r) => r.vendor_name === "合格廠商股份有限公司" && Number(r.amount) === 2_000)!
      const after = (h.db.audit_logs ?? []).filter((a) => a.table_name === "project_subcontracts" && a.new_row?.project_id)
      expect(after).toHaveLength(2)
      const byReason = new Map(after.map((a) => [a.new_row.confirmDistinctReason, a]))
      expect(byReason.get("測試：第一列說明")).toMatchObject({ record_id: first.id, new_row: { subcontract_id: first.id, index: 0 } })
      expect(byReason.get("測試：第三列說明")).toMatchObject({ record_id: third.id, new_row: { subcontract_id: third.id, index: 2 } })
    })

    it("第九輪 H-2：只撞名冊廠商帳戶戶名／簡稱 → 相近需說明（不 must_bind）；H-1：包含名冊名稱 → 相近", async () => {
      h.db.vendors = [
        ...h.db.vendors,
        { id: "44444444-4444-4444-8444-44444444445a", tenant_id: h.tenantId, name: "測試陳大文水電行", short_name: "大文水電行", account_holder: "陳大文", deleted_at: null },
      ]
      for (const [i, vendorName] of ["陳大文", "大文水電行", "(台中)合格廠商", "合格廠商台中辦事處"].entries()) {
        h.operations.length = 0
        const response = await post([{ vendorId: null, vendorName, amount: 5_000 }], `VN-H2-${i}`)
        expect(response.status, vendorName).toBe(409)
        expect(response.body.error, vendorName).toBe("vendor_name_similar")
        expect(rpcCalls()).toEqual([])
        const ok = await post([{ vendorId: null, vendorName, amount: 5_000, confirmDistinctReason: "測試：確為不同對象" }], `VN-H2-OK-${i}`)
        expect(ok.status, vendorName).toBe(201)
      }
    })

    it("收尾輪 F1／F3：名冊 2 字名稱夾在地名／產業詞／公司型態字中間 → 相近需說明（不 must_bind）", async () => {
      h.db.vendors = [...h.db.vendors, { id: "44444444-4444-4444-8444-44444444445b", tenant_id: h.tenantId, name: "測宏", short_name: null, account_holder: null, deleted_at: null }]
      for (const [i, vendorName] of ["台中測宏股份有限公司", "(台中)測宏工程有限公司"].entries()) {
        h.operations.length = 0
        const response = await post([{ vendorId: null, vendorName, amount: 5_000 }], `VN-F1-${i}`)
        expect(response.status, vendorName).toBe(409)
        expect(response.body, vendorName).toMatchObject({ error: "vendor_name_similar", matchedVendorName: "測宏" })
        expect(rpcCalls()).toEqual([])
        const ok = await post([{ vendorId: null, vendorName, amount: 5_000, confirmDistinctReason: "測試：確為不同對象" }], `VN-F1-OK-${i}`)
        expect(ok.status, vendorName).toBe(201)
      }
    })

    it("第七輪：副委託名稱全西里爾／含希臘字母／不可見字元 → 400 invalid_subcontract_vendor_name，未呼叫 RPC", async () => {
      for (const [i, name] of ["Тест Вендор", "測試Ωmega工程", "測試\u200b廠商"].entries()) {
        h.operations.length = 0
        const response = await post([{ vendorId: null, vendorName: "測試名冊外廠商", amount: 5_000 }, { vendorId: null, vendorName: name, amount: 5_000 }], `VN-CYR-${i}`)
        expect(response.status, name).toBe(400)
        expect(response.body).toMatchObject({ error: "invalid_subcontract_vendor_name", index: 1 })
        expect(rpcCalls()).toEqual([])
        expect(h.db.project_subcontracts).toEqual([])
      }
    })

    it("{vendorId: null, 任意名稱} → 201，不比對", async () => {
      const response = await post([{ discipline: "機電", vendorId: null, vendorName: "測試名冊外廠商", amount: 10_000 }], "VN-NULL")
      expect(response.status).toBe(201)
      const stored = await loadSubcontracts(h.tenantId, response.body.id)
      expect(stored[0]).toMatchObject({ vendor_id: null, vendor_name: "測試名冊外廠商" })
    })

    it("大寫 uuid＋名冊名稱 → 201，寫入轉小寫；大寫 uuid＋錯名 → 400", async () => {
      const ok = await post([{ discipline: "機電", vendorId: VENDOR_ID.toUpperCase(), vendorName: "合格廠商", amount: 10_000 }], "VN-UPPER")
      expect(ok.status).toBe(201)
      const stored = await loadSubcontracts(h.tenantId, ok.body.id)
      expect(stored[0]).toMatchObject({ vendor_id: VENDOR_ID, vendor_name: "合格廠商" })

      h.operations.length = 0
      const bad = await post([{ discipline: "機電", vendorId: VENDOR_ID.toUpperCase(), vendorName: "測試乙廠商", amount: 10_000 }], "VN-UPPER-BAD")
      expect(bad.status).toBe(400)
      expect(bad.body.error).toBe("vendor_name_mismatch")
      expect(rpcCalls()).toEqual([])
    })
  })

  it.each([
    [{ deptId: "55555555-5555-4555-8555-555555555551" }, "invalid_department"],
    [{ leadEmpId: "55555555-5555-4555-8555-555555555552" }, "invalid_lead_employee"],
    [{ engineers: { 電機: { vendorId: "55555555-5555-4555-8555-555555555553", name: "跨租戶廠商" } } }, "invalid_vendor"],
  ])("rejects cross-tenant project references %o", async (reference, error) => {
    h.db.projects = []
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "跨租戶關聯專案", code: `BAD-${error}`, ...reference })

    expect(response.status).toBe(400)
    expect(response.body.error).toBe(error)
    expect(h.operations.filter((operation) => operation.startsWith("rpc:"))).toEqual([])
  })

  it("rolls back project, contract, billings, and subcontracts when subcontract insertion fails", async () => {
    h.db.projects = []
    h.db.contracts = []
    h.db.project_billings = []
    h.db.project_subcontracts = []
    h.setFailSubcontractInsert(true)
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({
        name: "副委託失敗專案",
        code: "SUB-ROLLBACK",
        contractAmount: 100_000,
        billings: [{ installmentNo: 1, percentage: 100 }],
        initialSubcontracts: [{ amount: 40_000 }],
      })
    expect(response.status).toBe(500)
    expect(response.body.error).toBe("project_application_create_failed")
    expect(h.db.projects).toHaveLength(0)
    expect(h.db.contracts).toHaveLength(0)
    expect(h.db.project_billings).toHaveLength(0)
    expect(h.db.project_subcontracts).toHaveLength(0)
    expect(h.operations.filter((operation) => operation.startsWith("delete:"))).toEqual([])
  })

  it("rejects non-finance creation with initial subcontracts", async () => {
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer staff-user")
      .send({ name: "無權限專案", code: "NO-FINANCE", initialSubcontracts: [{ amount: 10_000 }] })
    expect(response.status).toBe(403)
    expect(h.operations.filter((operation) => operation.startsWith("rpc:"))).toEqual([])
  })

  it.each([
    [[{ installmentNo: 1, percentage: 101 }], "invalid_body"],
    // 2026-12-03 起只填金額（沒填 %）不必理由；有填 % 又指定金額才要理由。
    [[{ installmentNo: 1, percentage: 10, overrideAmount: 10, overrideReason: "   " }], "override_reason_required"],
    [[{ installmentNo: 1, percentage: 50 }, { installmentNo: 1, percentage: 50 }], "duplicate_installment_no"],
    [[{ installmentNo: 1, kind: "guild_advance" }, { installmentNo: 2, kind: "guild_advance" }], "multiple_guild_advances"],
    [[{ installmentNo: 1, percentage: 80 }, { installmentNo: 2, percentage: 30 }], "billing_percentage_total_exceeded"],
    [[{ installmentNo: 1, overrideAmount: 120, overrideReason: "議價" }, { installmentNo: 2, percentage: 0 }], "negative_installment_amount"],
  ])("rejects invalid creation billings %o", async (billings, error) => {
    h.db.projects = []
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "期程錯誤", code: `BAD-${error}`, contractAmount: 100, billings })
    expect(response.status).toBe(400)
    expect(response.body.error).toBe(error)
    expect(h.db.projects).toHaveLength(0)
  })
})

describe("generic contract routes protect the primary record", () => {
  it("allows only stamp-duty workflow metadata on a primary contract", async () => {
    const id = h.db.contracts[0].id
    const response = await request(app)
      .patch(`/contracts/${id}`)
      .set("Authorization", "Bearer finance-user")
      .send({ stampDutyPaidOn: "2026-10-02", stampDutyNote: "已貼花", stampDutyRequired: "yes" })
    expect(response.status).toBe(200)
    expect(response.body.contract).toMatchObject({
      isPrimary: true,
      stampDutyPaidOn: "2026-10-02",
      stampDutyNote: "已貼花",
      stampDutyRequired: "yes",
    })
  })

  it("rejects generic patch and delete for a primary contract", async () => {
    const id = h.db.contracts[0].id
    const patched = await request(app)
      .patch(`/contracts/${id}`)
      .set("Authorization", "Bearer finance-user")
      .send({ amount: 10 })
    expect(patched.status).toBe(409)
    expect(patched.body.error).toBe("primary_contract_requires_main_endpoint")

    const deleted = await request(app)
      .delete(`/contracts/${id}`)
      .set("Authorization", "Bearer finance-user")
      .send({ reason: "不應允許" })
    expect(deleted.status).toBe(409)
    expect(deleted.body.error).toBe("primary_contract_requires_main_endpoint")
  })

  it("rejects generic versioning from a primary contract", async () => {
    const response = await request(app)
      .post(`/projects/${h.projectId}/contracts`)
      .set("Authorization", "Bearer finance-user")
      .send({
        docType: "contract",
        title: "主約新版",
        amount: 2_000_000,
        supersedesId: h.db.contracts[0].id,
      })
    expect(response.status).toBe(409)
    expect(response.body.error).toBe("primary_contract_requires_main_endpoint")
    expect(h.db.contracts).toHaveLength(1)
  })
})

describe("POST /projects 訂單類型與尾差（2026-12-10）", () => {
  const created = () => (h.db.projects ?? []).filter((row) => row.code === "NEW-Q").at(-1)

  it("各期都指定金額、合計與合約金額不一致：不再回 invalid_billing_total，照存", async () => {
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "尾差", code: "NEW-R", contractAmount: 100, billings: [{ installmentNo: 1, overrideAmount: 60, overrideReason: "議價" }, { installmentNo: 2, overrideAmount: 30, overrideReason: "議價" }] })
    expect(response.status).toBe(201)
  })

  it("contractDocType=quotation：不建主合約、補一張報價單（不課印花稅），期程依報價單 × % 試算（2026-12-11）", async () => {
    // 測試骨架的 rpc 固定回同一個 projectId：先清掉該案既有合約與期別，分母只剩這次補建的報價單。
    h.db.contracts = h.db.contracts.filter((row) => row.project_id !== h.projectId)
    h.db.project_billings = h.db.project_billings.filter((row) => row.project_id !== h.projectId)
    const before = h.db.contracts.length
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "報價單案", code: "NEW-Q", contractAmount: 159000, contractDocType: "quotation", billings: [{ installmentNo: 1, percentage: 20 }, { installmentNo: 2, percentage: 80 }] })
    expect(response.status).toBe(201)
    const rpcIdx = h.operations.indexOf("rpc:create_project_application_atomic")
    expect(rpcIdx).toBeGreaterThanOrEqual(0)
    const added = h.db.contracts.slice(before)
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({ doc_type: "quotation", is_primary: false, title: "報價單", amount: 159000, stamp_duty_rate: null, stamp_duty_amount: null })
    const rows = h.db.project_billings.filter((row) => row.project_id === h.projectId && [1, 2].includes(row.installment_no)).slice(-2)
    expect(rows.map((row) => Number(row.calculated_amount))).toEqual([31800, 127200])
    expect(created()?.deleted_at ?? null).toBeNull()
  })

  it("省略 contractDocType：舊行為（建主合約）", async () => {
    const before = h.db.contracts.length
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "合約案", code: "NEW-C", contractAmount: 100000, billings: [{ installmentNo: 1, percentage: 100 }] })
    expect(response.status).toBe(201)
    expect(h.db.contracts.slice(before)).toEqual([expect.objectContaining({ doc_type: "contract", is_primary: true, amount: 100000 })])
  })

  it("補建報價單失敗：專案自動撤銷（軟刪），回 500 project_followup_failed，不回成功", async () => {
    h.setFailQuotationInsert(true)
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "報價單案", code: "NEW-Q", contractAmount: 159000, contractDocType: "quotation" })
    expect(response.status).toBe(500)
    expect(response.body).toMatchObject({ error: "project_followup_failed", step: "quotation", compensated: true })
    expect(h.operations).toContain("rpc:soft_delete_project")
    expect(created()?.deleted_at).toBeTruthy()
  })

  it("contractDocType=contract 沒帶金額：400 contract_amount_required，不建案", async () => {
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "合約沒金額", code: "NEW-CN", contractDocType: "contract" })
    expect(response.status).toBe(400)
    expect(response.body).toMatchObject({ error: "contract_amount_required" })
    expect(h.operations).not.toContain("rpc:create_project_application_atomic")
  })

  it("contractDocType=quotation 沒帶金額：照建案，但不建空白報價單", async () => {
    const before = h.db.contracts.length
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "報價單沒金額", code: "NEW-QN", contractDocType: "quotation" })
    expect(response.status).toBe(201)
    expect(h.db.contracts.slice(before)).toEqual([])
  })

  it("審迄還款：欄位還沒 migration → 409 migration_required，建案前就擋", async () => {
    const response = await request(app)
      .post("/projects")
      .set("Authorization", "Bearer finance-user")
      .send({ name: "審迄", code: "NEW-G", guildRepaymentNote: "115.9.30 還款" })
    expect(response.status).toBe(409)
    expect(response.body).toMatchObject({ error: "migration_required", column: "guild_repayment_note" })
    expect(h.operations).not.toContain("rpc:create_project_application_atomic")
  })
})

