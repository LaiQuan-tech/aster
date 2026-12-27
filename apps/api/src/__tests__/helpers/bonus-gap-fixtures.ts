import { fake, TENANT_ID, type Row } from "./fake-supabase.js"

/**
 * 獎金「待補」清單與計算快照共用的假資料（2026-Q4）。識別碼、姓名、金額全部是假的。
 * 每個專案代表一種狀況，代號看得出用途。
 */
const uid = (prefix: string, n: number) => `${prefix}000000-0000-4000-8000-${String(n).padStart(12, "0")}`

export const OTHER_TENANT = "99999999-0000-4000-8000-000000000009"
export const EMP = { hr: uid("bb", 1), boss: uid("bb", 2), a: uid("bb", 3), b: uid("bb", 4), left: uid("bb", 5), acct: uid("bb", 6), mgr: uid("bb", 7), pa: uid("bb", 8) } as const
export const TOKEN = { hr: "u-hr", boss: "u-boss", staff: "u-a", acct: "u-acct", mgr: "u-mgr", pa: "u-pa" } as const

const CODES = [
  "OK", "NOMEM", "NORATE", "NOCONTRACT", "UNDER", "OVER", "LEFT", "UNDATED", "NOPEOPLE", "DUAL", "PARTIAL",
  "ARCH-SETTLED", "ARCH-DUE", "ARCH-NORATE", "RESERVED", "OLD-STAGE", "NEW-STAGE", "ZERO-RATE", "NO-RECEIPT", "DELETED",
  "BILLING-ONLY", "LEFT-SETTLED", "FULLY-PAID",
] as const
export type GapCode = (typeof CODES)[number]
export const PID = Object.fromEntries(CODES.map((c, i) => [c, uid("aa", i + 1)])) as Record<GapCode, string>
export const FOREIGN_PROJECT = uid("aa", 900)
/** 期別 id：`BID("DUAL", 2)`＝該案第 2 期。 */
export const BID = (code: GapCode, no: number) => uid("cc", (CODES.indexOf(code) + 1) * 100 + no)

const project = (code: GapCode, over: Row = {}): Row => ({
  id: PID[code], tenant_id: TENANT_ID, code: `T-${code}`, name: `測試案 ${code}`, description: null, share_mode: "pool_pct",
  bonus_pool: null, bonus_rate_pct: "10", archived_at: null, archive_reason: null, replaced_by_project_id: null, reserved_at: null,
  created_at: "2026-01-01T00:00:00.000Z", deleted_at: null, ...over,
})

let seq = 0
const member = (code: GapCode, employeeId: string, pct: number): Row => ({
  id: `m-${String(++seq).padStart(3, "0")}`, tenant_id: TENANT_ID, project_id: PID[code], employee_id: employeeId,
  role_in_project: "member", share_pct: String(pct), share_amount: null,
})
const billing = (code: GapCode, no: number, received: number | null, on: string | null, over: Row = {}): Row => ({
  id: BID(code, no), tenant_id: TENANT_ID, project_id: PID[code], installment_no: no, kind: "installment", milestone: `第${no}期`,
  percentage: null, planned_on: null, calculated_amount: String(received ?? 100_000), residue_applied: "0", override_amount: null, override_reason: null,
  billed_on: null, billed_amount: null, invoice_no: null, invoiced_on: null, note: null,
  received_amount: received === null ? null : String(received), received_on: on, deleted_at: null, ...over,
})
const date = (code: GapCode, no: number, paidOn: string | null, amount: number | null): Row => ({
  billing_id: BID(code, no), tenant_id: TENANT_ID, project_id: PID[code], bonus_paid_on: paidOn, bonus_amount: amount === null ? null : String(amount), formula_note: null,
})
const share = (code: GapCode, no: number, employeeId: string, amount: number): Row => ({
  id: `s-${String(++seq).padStart(3, "0")}`, tenant_id: TENANT_ID, project_id: PID[code], billing_id: BID(code, no), employee_id: employeeId, amount: String(amount), note: null,
})
export const paidRun = (id: string, label: string, asOf: string, paidOn: string, over: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, label, as_of: asOf, paid_on: paidOn, status: "paid", kind: "regular", reverses_run_id: null, totals: {}, snapshot: null,
  note: null, created_by_emp_id: null, paid_by_emp_id: null, created_at: "2026-04-01T00:00:00.000Z", updated_at: "2026-04-01T00:00:00.000Z", deleted_at: null, ...over,
})
export const runItem = (runId: string, code: GapCode, employeeId: string, amount: number, received: number): Row => ({
  id: `i-${String(++seq).padStart(3, "0")}`, tenant_id: TENANT_ID, run_id: runId, project_id: PID[code], employee_id: employeeId,
  amount: String(amount), received_total: String(received), snapshot: null,
})

export const RUN_Q1 = uid("dd", 1)

export function seedBonusGaps(): void {
  fake.reset()
  seq = 0
  const emp = (id: string, userId: string, role: string, name: string, status = "active"): Row => ({
    id, tenant_id: TENANT_ID, user_id: userId, role, name, emp_no: `E-${name}`, status, terminated_at: null, features: {},
  })
  fake.db.employees = [
    emp(EMP.hr, TOKEN.hr, "hr_admin", "測試人資"),
    emp(EMP.boss, TOKEN.boss, "employee", "測試老闆"),
    emp(EMP.a, TOKEN.staff, "employee", "測試員甲"),
    emp(EMP.b, "u-b", "employee", "測試員乙"),
    emp(EMP.left, "u-left", "employee", "測試離職者", "inactive"),
    emp(EMP.acct, TOKEN.acct, "accountant", "測試會計"),
    emp(EMP.mgr, TOKEN.mgr, "manager", "測試主管"),
    emp(EMP.pa, TOKEN.pa, "platform_admin", "測試平台"),
  ]
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: EMP.boss } } }]
  fake.db.projects = [
    project("OK"),
    project("NOMEM"),
    project("NORATE", { bonus_rate_pct: null }),
    project("NOCONTRACT", { bonus_rate_pct: null, bonus_pool: "50000" }),
    project("UNDER"),
    project("OVER"),
    project("LEFT"),
    project("UNDATED", { bonus_rate_pct: null }),
    project("NOPEOPLE", { bonus_rate_pct: null }),
    project("DUAL"),
    project("PARTIAL", { bonus_rate_pct: null }),
    project("ARCH-SETTLED", { archived_at: "2026-05-01T02:00:00.000Z" }),
    project("ARCH-DUE", { archived_at: "2026-11-01T02:00:00.000Z" }),
    project("ARCH-NORATE", { archived_at: "2026-05-01T02:00:00.000Z", bonus_rate_pct: null }),
    project("RESERVED", { reserved_at: "2026-01-01T00:00:00.000Z" }),
    project("OLD-STAGE", { archived_at: "2026-05-01T02:00:00.000Z", archive_reason: "已由 T-NEW-STAGE 取代：追加", replaced_by_project_id: PID["NEW-STAGE"] }),
    project("NEW-STAGE", { created_at: "2026-05-01T02:00:00.000Z" }),
    project("ZERO-RATE", { bonus_rate_pct: "0" }),
    project("NO-RECEIPT"),
    project("DELETED", { deleted_at: "2026-06-01T00:00:00.000Z" }),
    project("BILLING-ONLY", { bonus_rate_pct: null }),
    project("LEFT-SETTLED"),
    project("FULLY-PAID"),
    { ...project("NOMEM"), id: FOREIGN_PROJECT, tenant_id: OTHER_TENANT, code: "X-1", name: "別家的案" },
  ]
  fake.db.project_members = [
    member("OK", EMP.a, 60), member("OK", EMP.b, 40),
    member("NORATE", EMP.a, 100),
    member("NOCONTRACT", EMP.a, 100),
    member("UNDER", EMP.a, 50), member("UNDER", EMP.b, 30),
    member("OVER", EMP.a, 70), member("OVER", EMP.b, 40),
    member("LEFT", EMP.a, 50), member("LEFT", EMP.left, 50),
    member("DUAL", EMP.a, 100),
    member("ARCH-SETTLED", EMP.a, 80),
    member("ARCH-NORATE", EMP.a, 100),
    member("NEW-STAGE", EMP.a, 100),
    member("NO-RECEIPT", EMP.a, 100),
    member("LEFT-SETTLED", EMP.left, 100),
  ]
  const contracted = CODES.filter((c) => c !== "NOCONTRACT")
  fake.db.contracts = contracted.map((c, i) => ({
    id: `k-${String(i).padStart(3, "0")}`, tenant_id: TENANT_ID, project_id: PID[c], our_role: "contractor", doc_type: "contract", amount: "1000000", signed_on: null,
    is_primary: false, created_at: "2026-01-01T00:00:00.000Z", deleted_at: null,
  }))
  fake.db.project_billings = [
    billing("OK", 1, 100_000, "2026-10-10"),
    billing("NOMEM", 1, 100_000, "2026-10-10"),
    billing("NORATE", 1, 100_000, "2026-10-10"),
    billing("NOCONTRACT", 1, 100_000, "2026-08-10"),
    billing("UNDER", 1, 100_000, "2026-10-10"),
    billing("OVER", 1, 100_000, "2026-10-10"),
    billing("LEFT", 1, 100_000, "2026-10-10"),
    billing("UNDATED", 1, 100_000, "2026-10-10"),
    billing("NOPEOPLE", 1, 100_000, "2026-10-10"),
    billing("DUAL", 1, 100_000, "2026-10-10"),
    billing("PARTIAL", 1, 60_000, "2026-10-10", { calculated_amount: "100000" }),
    billing("ARCH-SETTLED", 1, 100_000, "2026-03-10"),
    billing("ARCH-DUE", 1, 100_000, "2026-10-10"),
    billing("ARCH-NORATE", 1, 100_000, "2026-03-10"),
    billing("RESERVED", 1, 100_000, "2026-10-10"),
    billing("OLD-STAGE", 1, 100_000, "2026-03-10"),
    billing("ZERO-RATE", 1, 100_000, "2026-10-10"),
    billing("NO-RECEIPT", 1, null, null),
    billing("DELETED", 1, 100_000, "2026-10-10"),
    billing("BILLING-ONLY", 1, 100_000, "2026-10-10"),
    billing("BILLING-ONLY", 2, null, null),
    billing("LEFT-SETTLED", 1, 100_000, "2026-03-10"),
    billing("FULLY-PAID", 1, 100_000, "2026-03-10"),
    { ...billing("NOMEM", 1, 100_000, "2026-10-10"), id: uid("cc", 9001), project_id: FOREIGN_PROJECT, tenant_id: OTHER_TENANT },
  ]
  fake.db.project_billing_bonus_dates = [
    date("UNDATED", 1, null, 1_000),
    date("NOPEOPLE", 1, "2026-10-20", 1_000),
    date("DUAL", 1, "2026-10-20", 2_000),
    date("PARTIAL", 1, "2026-10-20", 3_000),
    date("BILLING-ONLY", 1, "2026-10-20", 1_000),
    date("BILLING-ONLY", 2, "2026-12-20", 1_000),
  ]
  fake.db.project_billing_shares = [
    share("UNDATED", 1, EMP.a, 1_000),
    share("DUAL", 1, EMP.a, 2_000),
    share("PARTIAL", 1, EMP.a, 3_000),
    share("BILLING-ONLY", 1, EMP.a, 1_000),
    share("BILLING-ONLY", 2, EMP.a, 1_000),
  ]
  fake.db.project_billing_bonus_caps = []
  // Q1 已發：封存已結清（8 成）、離職者那案、成員後來移除那案（10,500＝含稅 105,000 × 10%）。
  fake.db.bonus_runs = [paidRun(RUN_Q1, "2026-Q1", "2026-03-31", "2026-04-10")]
  fake.db.bonus_run_items = [
    runItem(RUN_Q1, "ARCH-SETTLED", EMP.a, 8_400, 100_000),
    runItem(RUN_Q1, "LEFT-SETTLED", EMP.left, 10_500, 100_000),
    runItem(RUN_Q1, "FULLY-PAID", EMP.a, 10_500, 100_000),
  ]
  fake.db.bonus_run_billing_items = []
  for (const t of ["disbursements", "disbursement_allocations", "project_subcontracts", "project_subcontract_payments", "notifications", "audit_logs", "project_share_adjustments"]) fake.db[t] = []
  let billingItemSeq = 0
  // 照 migration 0121 的語意模擬：已發批次不可換；同一次呼叫內先刪後插。
  fake.rpcHandlers.replace_bonus_run_billing_items = (a: Row) => {
    const run = (fake.db.bonus_runs as Row[]).find((r) => r.id === a.p_run_id && r.tenant_id === a.p_tenant_id && !r.deleted_at)
    if (!run) return { data: null, error: { code: "P0002", message: "run not found" } }
    if (run.status === "paid") return { data: null, error: { code: "23001", message: "run already paid" } }
    fake.db.bonus_run_billing_items = (fake.db.bonus_run_billing_items ?? []).filter((r) => r.run_id !== a.p_run_id)
    for (const i of a.p_items as Row[]) {
      fake.db.bonus_run_billing_items.push({ id: `bi-${++billingItemSeq}`, tenant_id: a.p_tenant_id, run_id: a.p_run_id, project_id: i.project_id, billing_id: i.billing_id, employee_id: i.employee_id, amount: String(i.amount), bonus_paid_on: i.bonus_paid_on ?? null, snapshot: i.snapshot ?? null })
    }
    return { data: (a.p_items as Row[]).length, error: null }
  }
}
