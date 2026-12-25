/** 申請單讀取測試的假資料：三關鏈、HR 候選關、老闆關、法定假（拆段）、改派候選人。全部是假值。 */
import { fake, TENANT_ID, type Row } from "./fake-supabase.js"

const id = (prefix: string, n: number) => `${prefix}000000-0000-4000-8000-${String(n).padStart(12, "0")}`
export const EMP = { hr: id("bb", 1), mgr: id("bb", 2), boss: id("bb", 3), staff: id("bb", 4), pa: id("bb", 5), hr2: id("bb", 6), left: id("bb", 7), staff2: id("bb", 8) } as const
export const TOKEN = { hr: "u-hr", mgr: "u-mgr", boss: "u-boss", staff: "u-staff", pa: "u-pa", hr2: "u-hr2", left: "u-left", staff2: "u-staff2" } as const
export const DEPT = id("dd", 1)
export const TYPE = { annual: id("cc", 1), family: id("cc", 2), personal: id("cc", 3), proof: id("cc", 4) } as const
export const REQ = (n: number) => id("aa", n)

const emp = (key: keyof typeof EMP, role: string, status = "active"): Row => ({
  id: EMP[key], tenant_id: TENANT_ID, user_id: TOKEN[key], role, name: `測試${key}`, emp_no: `T-${key}`, dept_id: DEPT, status, hire_date: "2020-01-01", features: {},
})
const type = (typeId: string, code: string, name: string, requires = false): Row => ({
  id: typeId, tenant_id: TENANT_ID, code, name, deduct_rate: "1.00", special: false, requires_attachment: requires, created_at: "2026-01-01T00:00:00Z",
})
/** 一張單（6/n 當天 8 小時）。 */
export const leave = (n: number, employeeId: string, leaveTypeId: string | null, over: Row = {}): Row => {
  const day = `2027-06-${String(n).padStart(2, "0")}`
  return {
    id: REQ(n), tenant_id: TENANT_ID, employee_id: employeeId, kind: "leave", leave_type_id: leaveTypeId, status: "pending", current_step: 1, deleted_at: null,
    start_at: `${day}T01:00:00.000Z`, end_at: `${day}T09:00:00.000Z`, hours: 8, segments: [{ date: day, startTime: "09:00", endTime: "17:00", hours: 8 }],
    reason: "測試", payout: null, advance_requested: null, statutory_split: null, statutory_event_date: null, beyond_cap: false, beyond_cap_detail: null,
    created_at: `2027-05-${String(n).padStart(2, "0")}T00:00:00.000Z`, ...over,
  }
}
export const step = (n: number, order: number, approver: string, over: Row = {}): Row => ({
  id: id("ee", n * 10 + order), tenant_id: TENANT_ID, request_id: REQ(n), step_order: order, approver_emp_id: approver, candidate_emp_ids: [], step_kind: "manager",
  decision: "pending", comment: null, acted_at: null, acted_by_emp_id: null, ...over,
})
const done = (by: string): Row => ({ decision: "approved", acted_by_emp_id: by, acted_at: "2027-05-20T00:00:00.000Z" })

export function seedRequests(): void {
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: EMP.boss } } }]
  fake.db.employees = [emp("hr", "hr_admin"), emp("mgr", "manager"), emp("boss", "employee"), emp("staff", "employee"), emp("pa", "platform_admin"), emp("hr2", "hr_admin"), emp("left", "manager", "terminated"), emp("staff2", "employee")]
  fake.db.departments = [{ id: DEPT, tenant_id: TENANT_ID, parent_id: null, name: "測試部", manager_emp_id: EMP.mgr, manager_emp_ids: [EMP.mgr] }]
  fake.db.leave_types = [type(TYPE.annual, "annual", "特休"), type(TYPE.family, "family_care", "家庭照顧假"), type(TYPE.personal, "personal", "事假"), type(TYPE.proof, "option_p", "公假", true)]
  fake.db.leave_balances = [
    { id: id("ab", 1), tenant_id: TENANT_ID, employee_id: EMP.staff, leave_type_id: TYPE.annual, year: 2027, period_start: "2027-01-01", period_end: "2027-12-31", source: "manual", entitled: 80, used: 8, deferred: 0, created_at: "2027-01-01T00:00:00Z" },
  ]
  fake.db.leave_requests = [
    // 主管關
    leave(1, EMP.staff, TYPE.annual),
    // 主管已簽 → HR 候選關（hr、hr2 任一）
    leave(2, EMP.staff, TYPE.family, { current_step: 2 }),
    // 主管自己的單，停在主管關（自己不能簽）
    leave(3, EMP.mgr, TYPE.annual),
    // 零用金：主管已簽 → 老闆關
    leave(4, EMP.staff, null, { kind: "petty_cash", current_step: 2, segments: null, hours: null, advance_requested: 1000 }),
    // 舊的零用金：鏈裡沒有老闆關，最後一關視為老闆關
    leave(5, EMP.staff2, null, { kind: "petty_cash", segments: null, hours: null, advance_requested: 500 }),
    // 主管關還沒簽、HR 在第二關：HR 還沒輪到
    leave(6, EMP.staff2, TYPE.personal),
    // 已核准（拆過）、已駁回
    leave(7, EMP.staff, TYPE.family, { status: "approved", current_step: 1, statutory_split: { kind: "family_care", toLeaveTypeId: TYPE.personal, hours: 4, entries: [{ date: "2027-06-07", hours: 4 }] } }),
    leave(8, EMP.staff, TYPE.annual, { status: "rejected" }),
    // 平台管理員自己的零用金停在老闆關
    leave(9, EMP.pa, null, { kind: "petty_cash", segments: null, hours: null, advance_requested: 300 }),
  ]
  fake.db.approval_steps = [
    step(1, 1, EMP.mgr),
    step(2, 1, EMP.mgr, done(EMP.mgr)), step(2, 2, EMP.hr, { step_kind: "hr", candidate_emp_ids: [EMP.hr, EMP.hr2] }),
    step(3, 1, EMP.mgr),
    step(4, 1, EMP.mgr, done(EMP.mgr)), step(4, 2, EMP.boss, { step_kind: "fallback", candidate_emp_ids: [EMP.boss] }),
    step(5, 1, EMP.mgr),
    step(6, 1, EMP.mgr), step(6, 2, EMP.hr, { step_kind: "hr", candidate_emp_ids: [EMP.hr, EMP.hr2] }),
    step(7, 1, EMP.mgr, done(EMP.mgr)),
    step(8, 1, EMP.mgr, { decision: "rejected", comment: "不同意", acted_by_emp_id: EMP.mgr }),
    step(9, 1, EMP.boss, { step_kind: "fallback", candidate_emp_ids: [EMP.boss] }),
  ]
  fake.db.request_attachments = [{ id: id("ac", 1), tenant_id: TENANT_ID, request_id: REQ(1) }]
  fake.db.period_closes = []
}
