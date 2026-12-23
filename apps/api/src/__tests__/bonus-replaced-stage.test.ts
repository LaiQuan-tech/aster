import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 2026-12-10 會議：舊階段（被新階段取代並封存）封存後才入帳的尾款，照舊階段的成員趴數進季獎金——
 * 已發的不重算、不重複發，也不與新階段重複計。fake-supabase，不連 DB；識別碼與金額都是假的。
 */

vi.hoisted(() => {
  process.env.SUPABASE_URL = "http://127.0.0.1:9"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "placeholder"
  process.env.SUPABASE_ANON_KEY = "placeholder"
})
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { estimateProjectBonus } from "../services/bonus-estimate.js"
import { previewRun } from "../services/bonus-run-store.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const A = "bbbbbbbb-0000-4000-8000-000000000001"
const B = "bbbbbbbb-0000-4000-8000-000000000002"
const OLD = "aaaaaaaa-0000-4000-8000-000000000001"
const NEW = "aaaaaaaa-0000-4000-8000-000000000002"
const OTHER_TENANT = "99999999-0000-4000-8000-000000000009"

let seq = 0
const billing = (projectId: string, amount: number, on: string | null): Row => ({
  id: `b-${++seq}`, tenant_id: TENANT_ID, project_id: projectId, installment_no: seq, kind: "installment", received_amount: String(amount), received_on: on, deleted_at: null,
})
const run = (id: string, asOf: string, paidOn: string | null, over: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, label: id, as_of: asOf, paid_on: paidOn, status: "paid", kind: "regular", reverses_run_id: null, deleted_at: null, ...over,
})
const item = (runId: string, projectId: string, employeeId: string, amount: number): Row => ({
  id: `i-${++seq}`, tenant_id: TENANT_ID, run_id: runId, project_id: projectId, employee_id: employeeId, amount: String(amount),
})
const amounts = async (asOf = "2026-09-30") => {
  const p = await previewRun(TENANT_ID, asOf)
  return { p, of: (id: string) => Object.fromEntries(p.items.filter((i) => i.projectId === id).map((i) => [i.employeeId, i.amount])) }
}

beforeEach(() => {
  fake.reset()
  seq = 0
  const project = (id: string, code: string, over: Row = {}): Row => ({
    id, tenant_id: TENANT_ID, code, name: `測試案 ${code}`, description: null, share_mode: "pool_pct",
    bonus_pool: null, bonus_rate_pct: "10", archived_at: null, archive_reason: null, deleted_at: null, ...over,
  })
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { bonus: { poolBasis: "gross_profit" } } }]
  fake.db.employees = [A, B].map((id, n) => ({ id, tenant_id: TENANT_ID, user_id: `u${n}`, role: "employee", name: `員工${n}`, emp_no: null, status: "active" }))
  fake.db.projects = [
    project(OLD, "T-001", { archived_at: "2026-05-01T02:00:00.000Z", archive_reason: "已由 T-001-1 取代：追加" }),
    project(NEW, "T-001-1"),
  ]
  const member = (id: string, projectId: string, employeeId: string, pct: number): Row => ({
    id, tenant_id: TENANT_ID, project_id: projectId, employee_id: employeeId, role_in_project: "member", share_pct: String(pct), share_amount: null,
  })
  // 舊階段 A 50%、B 20%；新階段只有 B 30%。
  fake.db.project_members = [member("m1", OLD, A, 50), member("m2", OLD, B, 20), member("m3", NEW, B, 30)]
  fake.db.contracts = [OLD, NEW].map((id, n) => ({ id: `c${n}`, tenant_id: TENANT_ID, project_id: id, our_role: "contractor", doc_type: "contract", amount: "1000000", deleted_at: null }))
  // 舊階段：封存前入帳 40 萬、封存後（7/1）入帳尾款 20 萬；新階段入帳 10 萬。
  fake.db.project_billings = [billing(OLD, 400_000, "2026-03-01"), billing(OLD, 200_000, "2026-07-01"), billing(NEW, 100_000, "2026-08-01")]
  fake.db.disbursements = []
  fake.db.disbursement_allocations = []
  fake.db.project_subcontracts = []
  fake.db.project_subcontract_payments = []
  // 封存前那 40 萬的獎金已在 Q1 發完：A 2 萬、B 8 千。
  fake.db.bonus_runs = [run("2026-Q1", "2026-03-31", "2026-04-10")]
  fake.db.bonus_run_items = [item("2026-Q1", OLD, A, 20_000), item("2026-Q1", OLD, B, 8_000)]
})

describe("舊階段封存後才入帳的尾款", () => {
  it("只發尾款那 20 萬、照舊階段趴數；新階段只算自己的入帳，兩邊不重複", async () => {
    const { p, of } = await amounts()
    expect(of(OLD)).toEqual({ [A]: 10_000, [B]: 4_000 })
    expect(of(NEW)).toEqual({ [B]: 3_000 })
    expect(p.items.find((i) => i.projectId === NEW)).not.toHaveProperty("replacedStageArchivedOn")
    expect(p.items.find((i) => i.projectId === OLD)).toMatchObject({ replacedStageArchivedOn: "2026-05-01" })
    expect((p.snapshot.excludedArchived as Row[]).some((e) => e.projectId === OLD)).toBe(false)
  })

  it("尾款已在 Q3 發過 → Q4 不再列、不重複發", async () => {
    fake.db.bonus_runs.push(run("2026-Q3", "2026-09-30", "2026-10-10"))
    fake.db.bonus_run_items.push(item("2026-Q3", OLD, A, 10_000), item("2026-Q3", OLD, B, 4_000), item("2026-Q3", NEW, B, 3_000))
    const { p, of } = await amounts("2026-12-31")
    expect(of(OLD)).toEqual({})
    expect((p.snapshot.excludedArchived as Row[]).find((e) => e.projectId === OLD)).toMatchObject({ reason: "duplicate_replaced" })
  })

  it("Q3 那批沖銷後，尾款重新列入（沖銷跟著原批歸類，不當成封存前的退回）", async () => {
    fake.db.bonus_runs.push(run("2026-Q3", "2026-09-30", "2026-10-10"), run("2026-Q3-R", "2026-09-30", "2026-10-20", { kind: "reversal", reverses_run_id: "2026-Q3" }))
    fake.db.bonus_run_items.push(item("2026-Q3", OLD, A, 10_000), item("2026-Q3-R", OLD, A, -10_000))
    const { of } = await amounts("2026-12-31")
    expect(of(OLD)).toEqual({ [A]: 10_000, [B]: 4_000 })
  })

  it("封存前沒發完的部分不自動補（那是複製時老闆強制略過的），只發尾款", async () => {
    fake.db.bonus_run_items = [item("2026-Q1", OLD, A, 5_000)]
    const { of } = await amounts()
    expect(of(OLD)).toEqual({ [A]: 10_000, [B]: 4_000 })
  })

  it("封存日當天入帳、已發批次沒算過 → 列入尾款；入帳日在基準日之後 → 不列", async () => {
    fake.db.project_billings[1].received_on = "2026-05-01"
    expect((await amounts()).of(OLD)).toEqual({ [A]: 10_000, [B]: 4_000 })
    fake.db.project_billings[1].received_on = "2026-10-05"
    expect((await amounts()).of(OLD)).toEqual({})
  })

  it("別租戶的已發批次不影響本租戶", async () => {
    fake.db.bonus_runs.push(run("other", "2026-03-31", "2026-04-01", { tenant_id: OTHER_TENANT }))
    fake.db.bonus_run_items.push({ ...item("other", OLD, A, 999_999), tenant_id: OTHER_TENANT })
    expect((await amounts()).of(OLD)).toEqual({ [A]: 10_000, [B]: 4_000 })
  })

  it("估算服務：待發＝尾款；尾款發完後待發 0（不冒出封存前沒發的）", async () => {
    const [before] = await estimateProjectBonus(TENANT_ID, [OLD])
    expect(before!.members.map((m) => [m.employeeId, m.estimatedAmount - m.paidAmount])).toEqual(expect.arrayContaining([[A, 10_000], [B, 4_000]]))
  })
})
