import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * I-4 年度總額含封存的結案／解約案；I-5「已開票未入帳」與逾期分開；I-6 催款排序、年度、沒建期款的案、看板排序欄位。
 * fake-supabase，不連 DB；全部假資料。今天＝2026-12-27。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))

import { projectBoardRouter } from "../routes/project-board.js"
import { projectsAnnualRouter } from "../routes/projects-annual.js"
import { isLegacyReplacedDuplicate } from "../services/project-application-store.js"
import { receivableComparator, receivableStage } from "../services/project-money.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(projectBoardRouter)
app.use(projectsAnnualRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
const get = async (path: string) => {
  const res = await request(app).get(path).set("Authorization", "Bearer hr")
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body as Row
}

const uid = (p: string, n: number) => `${p}000000-0000-4000-8000-${String(n).padStart(12, "0")}`
let seq = 0
/** 一案一份未稅 amount 的合約。 */
function addProject(code: string, amount: number | null, over: Row = {}): string {
  const id = uid("aa", ++seq)
  fake.db.projects!.push({
    id, tenant_id: TENANT_ID, code, name: `測試案${code}`, fiscal_year: 2026, description: null, status: "active", archived_at: null, archive_reason: null, replaced_by_project_id: null,
    opened_on: "2026-01-01", dept_id: null, lead_emp_id: null, share_mode: "pool_pct", bonus_pool: null, bonus_rate_pct: null, created_at: `2026-01-0${seq % 9 + 1}T00:00:00Z`, client_id: null,
    parent_project_id: null, kind: "main", reserved_at: null, design_scope: [], other_expenses: "0", engineers: {}, company_id: null, deleted_at: null, project_no: null, starts_on: null, ends_on: null, ...over,
  })
  if (amount !== null) fake.db.contracts!.push({ id: uid("cc", seq), tenant_id: TENANT_ID, project_id: id, our_role: "contractor", doc_type: "contract", amount: String(amount), is_primary: true, deleted_at: null, signed_on: null, created_at: "2026-01-01T00:00:00Z" })
  return id
}
function addBilling(projectId: string, no: number, amount: number, over: Row = {}) {
  fake.db.project_billings!.push({
    id: uid("bb", ++seq), tenant_id: TENANT_ID, project_id: projectId, installment_no: no, kind: "installment", percentage: null, milestone: null, planned_on: null, calculated_amount: String(amount),
    residue_applied: null, override_amount: null, override_reason: null, billed_on: null, billed_amount: null, invoice_no: null, invoiced_on: null, received_on: null, received_amount: null,
    note: null, created_at: "2026-01-05T00:00:00Z", deleted_at: null, ...over,
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T04:00:00Z") })
  fake.reset()
  seq = 0
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [{ id: uid("ee", 1), tenant_id: TENANT_ID, user_id: "hr", role: "hr_admin", dept_id: null, name: "測試人資", status: "active" }]
  fake.db.project_settings = [{ tenant_id: TENANT_ID, vat_rate: "0.05", disciplines: ["電機"], stamp_duty_rate: "0.001", stamp_duty_lookback_years: 7 }]
  for (const t of ["projects", "contracts", "project_billings", "clients", "companies", "departments", "project_members", "project_subcontracts", "project_subcontract_payments", "disbursements", "disbursement_allocations", "project_board_statuses"]) fake.db[t] = []
})
afterEach(() => vi.useRealTimers())

describe("I-4 年度總額", () => {
  const annual = async (q = "") => {
    const t = await get(`/projects/annual?year=2026${q}`)
    return { total: t.totals.amountUntaxed as number, codes: (t.rows as Row[]).map((r) => r.code).sort() }
  }
  const archived = { archived_at: "2026-06-01T00:00:00Z" }

  it("封存的結案、解約案預設就計入；暫停中收起來的仍要勾「顯示已封存」", async () => {
    addProject("A", 100)
    addProject("B-結案", 200, { ...archived, status: "closed" })
    addProject("C-解約", 400, { ...archived, status: "terminated" })
    addProject("D-暫停", 800, { ...archived, status: "suspended" })
    expect(await annual()).toEqual({ total: 700, codes: ["A", "B-結案", "C-解約"] })
    expect(await annual("&includeArchived=1")).toMatchObject({ total: 1500 })
  })

  it("舊式複製留下的取代案（金額已移到新案）就算是結案狀態也不重複計；別年度、已刪不算", async () => {
    addProject("NEW", 1000)
    addProject("OLD", 1000, { ...archived, status: "closed", archive_reason: "已由 NEW 取代：追加" })
    addProject("LAST-YEAR", 5, { ...archived, status: "closed", fiscal_year: 2025 })
    addProject("GONE", 7, { status: "closed", deleted_at: "2026-02-01T00:00:00Z" })
    expect(await annual()).toEqual({ total: 1000, codes: ["NEW"] })
  })

  it("isLegacyReplacedDuplicate：只認「封存＋取代理由＋沒有新階段連結」", () => {
    const reason = "已由 NEW 取代：追加"
    expect(isLegacyReplacedDuplicate({ archived_at: "2026-06-01", archive_reason: reason })).toBe(true)
    expect(isLegacyReplacedDuplicate({ archived_at: "2026-06-01", archive_reason: reason, replaced_by_project_id: "x" })).toBe(false)
    expect(isLegacyReplacedDuplicate({ archived_at: null, archive_reason: reason })).toBe(false)
    expect(isLegacyReplacedDuplicate({ archived_at: "2026-06-01", archive_reason: "結案" })).toBe(false)
  })
})

describe("I-5 已開票未入帳與逾期分開", () => {
  const list = async (state: string) => {
    const b = await get(`/projects/receivables?status=all&state=${state}`)
    return { nos: (b.receivables as Row[]).map((r) => r.installmentNo).sort(), body: b }
  }
  beforeEach(() => {
    const p = addProject("A", 1000)
    addBilling(p, 1, 100, { billed_on: "2026-03-01", billed_amount: "100", invoiced_on: "2026-03-02", invoice_no: "AA00000001" }) // 已開票、逾期
    addBilling(p, 2, 100, { billed_on: "2026-12-27", billed_amount: "100", invoiced_on: "2026-12-27", invoice_no: "AA00000002" }) // 已開票、未逾期
    addBilling(p, 3, 100, { billed_on: "2026-03-01", billed_amount: "100" }) // 已請款未開票、逾期
    addBilling(p, 4, 100, { billed_on: "2026-03-01", billed_amount: "100", invoiced_on: "2026-03-02", received_on: "2026-04-01", received_amount: "100" }) // 已入帳
    addBilling(p, 5, 100) // 未請款
  })

  it("篩「已開票未入帳」含已逾期的；逾期仍可單獨篩；各段不重不漏", async () => {
    expect((await list("invoiced")).nos).toEqual([1, 2])
    expect((await list("overdue")).nos).toEqual([1, 3])
    expect((await list("billed")).nos).toEqual([3])
    expect((await list("received")).nos).toEqual([4])
    expect((await list("unbilled")).nos).toEqual([5])
  })

  it("逾期的已開票列同時帶 stage=invoiced 與 state=overdue；summary 分開計數", async () => {
    const { body } = await list("all")
    expect((body.receivables as Row[]).find((r) => r.installmentNo === 1)).toMatchObject({ stage: "invoiced", state: "overdue" })
    expect(body.summary).toMatchObject({ overdueCount: 2, invoicedUnpaidCount: 2 })
  })

  it("receivableStage：只有發票號碼也算已開票；部分入帳仍是未收完", () => {
    const base = { billedOn: "2026-03-01", invoicedOn: null, receivedOn: null }
    expect(receivableStage({ ...base, invoiceNo: "AA00000001" })).toBe("invoiced")
    expect(receivableStage({ ...base, receivedOn: "2026-04-01", unreceived: 40 })).toBe("billed")
    expect(receivableStage({ ...base, receivedOn: "2026-04-01", unreceived: 0 })).toBe("received")
  })
})

describe("I-6 催款清單", () => {
  const codes = async (q: string) => ((await get(`/projects/receivables?status=open${q}`)).receivables as Row[]).map((r) => r.code)
  beforeEach(() => {
    const a = addProject("A", 1000, { name: "乙工程", opened_on: "2026-03-01" })
    addBilling(a, 1, 1000, { billed_on: "2026-11-01", billed_amount: "1000" }) // 100% 未收、逾期較短
    const b = addProject("B", 1000, { name: "甲工程", opened_on: "2025-05-01", fiscal_year: 2025 })
    addBilling(b, 1, 500, { billed_on: "2025-06-01", billed_amount: "500", received_on: "2025-07-01", received_amount: "500" })
    addBilling(b, 2, 500, { billed_on: "2026-01-01", billed_amount: "500" }) // 50% 未收、逾期較久
  })

  it("可依未收比例（預設）、拖欠時間、名稱、開案日期排序，方向可反轉", async () => {
    expect(await codes("")).toEqual(["A", "B"])
    expect(await codes("&sort=unreceived_pct&dir=asc")).toEqual(["B", "A"])
    expect(await codes("&sort=time")).toEqual(["B", "A"])
    expect(await codes("&sort=date")).toEqual(["A", "B"])
    expect(await codes("&sort=date&dir=asc")).toEqual(["B", "A"])
    const byName = await codes("&sort=name")
    expect(await codes("&sort=name&dir=desc")).toEqual([...byName].reverse())
  })

  it("年度篩選（西元或民國）；years 不受篩選影響", async () => {
    expect(await codes("&year=2025")).toEqual(["B"])
    expect(await codes("&year=115")).toEqual(["A"])
    expect((await get("/projects/receivables?status=open&year=2025")).years).toEqual([2026, 2025])
  })

  it("參數不對 → 400", async () => {
    for (const [q, error] of [["sort=x", "invalid_sort"], ["dir=up", "invalid_dir"], ["year=abc", "invalid_year"]]) {
      const res = await request(app).get(`/projects/receivables?${q}`).set("Authorization", "Bearer hr")
      expect([res.status, res.body.error]).toEqual([400, error])
    }
  })

  it("沒建期款的案：includeNoBillings=1 才列，一案一列、金額＝合約未稅；封存、空號、解約、0 元不列", async () => {
    addProject("C", 300)
    addProject("D-封存", 300, { archived_at: "2026-06-01T00:00:00Z", status: "closed" })
    addProject("E-空號", 300, { reserved_at: "2026-06-01T00:00:00Z" })
    addProject("F-解約", 300, { status: "terminated" })
    addProject("G-零元", 0)
    expect(await codes("")).toEqual(["A", "B"])
    const rows = (await get("/projects/receivables?status=open&includeNoBillings=1")).receivables as Row[]
    expect(rows.map((r) => r.code).sort()).toEqual(["A", "B", "C"])
    expect(rows.find((r) => r.code === "C")).toMatchObject({ billingId: null, installmentNo: 0, noBillings: true, amount: 300, unreceived: 300, overdueDays: null, stage: "unbilled" })
    // 篩「未請款」也看得到，不會漏
    expect(((await get("/projects/receivables?status=open&state=unbilled&includeNoBillings=1")).receivables as Row[]).map((r) => r.code)).toEqual(["C"])
  })

  it("receivableComparator：沒有值的不管升冪降冪都排最後", () => {
    const r = (name: string, overdue: number | null) => ({ projectName: name, projectOpenedOn: null, projectUnreceivedPct: null, overdueDays: overdue, projectCode: name, code: name, installmentNo: 1, projectId: name }) as never
    for (const dir of ["asc", "desc"] as const) {
      const sorted = [r("x", null), r("y", 3), r("z", 9)].sort(receivableComparator("time", dir)) as Row[]
      expect(sorted.at(-1)!.projectName, dir).toBe("x")
    }
  })
})

it("I-6 看板：卡片帶建立日、開案日、年度，讓前端排序與篩選", async () => {
  addProject("A", 1000, { opened_on: "2026-03-01", created_at: "2026-02-01T00:00:00Z" })
  const card = ((await get("/projects/board")).cards as Row[])[0]
  expect(card).toMatchObject({ code: "A", openedOn: "2026-03-01", createdAt: "2026-02-01T00:00:00Z", fiscalYear: 2026 })
})
