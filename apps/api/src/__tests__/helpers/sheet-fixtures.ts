/** 出勤月表讀取測試的假資料：月薪、時薪兼職、個人加班門檻、已核准快照、沒有薪資結構。全部是假值。 */
import { fake, TENANT_ID, type Row } from "./fake-supabase.js"

const id = (prefix: string, n: number) => `${prefix}000000-0000-4000-8000-${String(n).padStart(12, "0")}`
export const PERIOD = "2026-06"
export const PEOPLE = [1, 2, 3, 4, 5, 6, 7].map((n) => id("b1", n))
export const HR = id("b1", 90)
export const MGR = id("b1", 91)
export const SHEET_OF = (n: number) => id("c1", n)
const DEPT_A = id("d1", 1)
const DEPT_B = id("d1", 2)
export const DEPTS = { a: DEPT_A, b: DEPT_B } as const

const emp = (empId: string, token: string, role: string, over: Row = {}): Row => ({
  id: empId, tenant_id: TENANT_ID, user_id: token, role, name: `測試${token}`, emp_no: token, dept_id: DEPT_A, status: "active", hire_date: "2021-01-01", terminated_at: null,
  employment_type: "regular", default_shift_id: null, features: {}, ...over,
})
const at = (day: number, hm: string) => new Date(`${PERIOD}-${String(day).padStart(2, "0")}T${hm}:00+08:00`).toISOString()

export function seedSheets(): void {
  fake.db.tenants = [{ id: TENANT_ID, name: "測試公司", branding: {}, timezone: "Asia/Taipei", features: {} }]
  fake.db.departments = [{ id: DEPT_A, tenant_id: TENANT_ID, name: "甲部", manager_emp_id: MGR, manager_emp_ids: [MGR] }, { id: DEPT_B, tenant_id: TENANT_ID, name: "乙部", manager_emp_id: null, manager_emp_ids: [] }]
  fake.db.employees = [
    emp(HR, "u-hr", "hr_admin", { dept_id: null }),
    emp(MGR, "u-mgr", "manager"),
    emp(PEOPLE[0]!, "p1", "employee"),
    emp(PEOPLE[1]!, "p2", "employee", { employment_type: "part_time" }),
    emp(PEOPLE[2]!, "p3", "employee", { dept_id: DEPT_B, features: { overtimeMinimumMinutes: 60 } }),
    emp(PEOPLE[3]!, "p4", "employee", { dept_id: DEPT_B }),
    emp(PEOPLE[4]!, "p5", "employee"),
    emp(PEOPLE[5]!, "p6", "employee"),
    emp(PEOPLE[6]!, "p7", "employee"),
  ]
  fake.db.employee_job_history = [{ id: "j1", tenant_id: TENANT_ID, employee_id: PEOPLE[0], title: "工程師", effective_date: "2024-01-01" }]
  // p5 沒有薪資結構；p2、p6 時薪。
  fake.db.salary_structures = [0, 1, 2, 3, 5, 6].map((i) => ({
    id: `s${i}`, tenant_id: TENANT_ID, employee_id: PEOPLE[i], effective_from: "2021-01-01",
    ...(i === 1 || i === 5 ? { method: "hourly", base_salary: null, hourly_wage: 200 } : { method: "monthly", base_salary: 48000, hourly_wage: null }),
  }))
  fake.db.leave_types = [{ id: "lt1", tenant_id: TENANT_ID, code: "annual", name: "特休", deduct_rate: "0.00", created_at: "2026-01-01T00:00:00Z" }]
  fake.db.projects = [{ id: id("e1", 1), tenant_id: TENANT_ID, name: "測試專案", deleted_at: null }]
  fake.db.punch_records = PEOPLE.flatMap((employeeId, i) =>
    [1, 2, 3].flatMap((day) => [
      { id: `in-${i}-${day}`, tenant_id: TENANT_ID, employee_id: employeeId, type: "in", punch_at: at(day, "09:00"), source: "web" },
      { id: `out-${i}-${day}`, tenant_id: TENANT_ID, employee_id: employeeId, type: "out", punch_at: at(day, i % 2 ? "18:00" : "21:00"), source: "web" },
    ]),
  )
  fake.db.attendance_sheets = PEOPLE.map((employeeId, i) => ({
    id: SHEET_OF(i + 1), tenant_id: TENANT_ID, employee_id: employeeId, period: PERIOD, status: "draft", manager_emp_id: MGR, submitted_at: null, submitted_by: null,
    manager_reviewed_at: null, manager_reviewed_by: null, approved_at: null, approved_by: null, locked_at: null, returned_at: null, returned_by: null, return_reason: null,
    reopen_reason: null, rule_config_version: 0, computed_at: null, month_anomalies: [], snapshot: null, version: 1,
  }))
  for (const table of ["attendance_sheet_days", "attendance_days", "leave_requests", "tenant_calendar_days", "period_closes", "expense_claims", "payslips", "late_reports", "companies"]) fake.db[table] = []
}
