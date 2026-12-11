import { beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { parseRuleConfig } from "@hr/rules"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { settleAttendance } from "../services/settlement.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/**
 * 時薪制出勤口徑（2026-12-11）：規則開 attendance.hourlyLunchDeductMode='full_span_only'＋hourlyIgnoreFlexStartCutoff，
 * 結算只對薪資結構 method='hourly' 的員工生效；月薪員工同樣的打卡結果不變。2026-11-03 週二（彈性上班已生效）。假資料。
 */
const HOURLY = "dddddddd-0000-4000-8000-0000000000a1"
const MONTHLY = "dddddddd-0000-4000-8000-0000000000a2"
const DAY = "2026-11-03"

function emp(id: string) {
  return { id, tenant_id: TENANT_ID, user_id: null, name: `測試${id.slice(-2)}`, emp_no: `T${id.slice(-2)}`, role: "employee", status: "active", dept_id: null, employment_type: "regular", hire_date: null, terminated_at: null, default_shift_id: null, features: {} }
}
let seq = 0
function punch(employeeId: string, type: string, at: string) {
  seq += 1
  fake.db.punch_records!.push({ id: `p-${seq}`, tenant_id: TENANT_ID, employee_id: employeeId, type, punch_at: new Date(at).toISOString(), source: "web", lat: null, lng: null, geo_status: null, ip_address: "203.0.113.10" })
}
function seed(options: boolean, appliesTo?: "all") {
  const config = options
    ? parseRuleConfig({
        ...DEFAULT_RULE_CONFIG,
        ...(appliesTo ? { payroll: { ...DEFAULT_RULE_CONFIG.payroll, excelCalcAppliesTo: appliesTo } } : {}),
        attendance: { hourlyLunchDeductMode: "full_span_only", hourlyIgnoreFlexStartCutoff: true },
      })
    : DEFAULT_RULE_CONFIG
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.rule_configs = [{ tenant_id: TENANT_ID, config, version: 1, effective_from: "1900-01-01", active: true }]
  fake.db.departments = []
  fake.db.shifts = []
  fake.db.employees = [emp(HOURLY), emp(MONTHLY)]
  fake.db.salary_structures = [
    { tenant_id: TENANT_ID, employee_id: HOURLY, method: "hourly", hourly_wage: "200", base_salary: null },
    { tenant_id: TENANT_ID, employee_id: MONTHLY, method: "monthly", hourly_wage: null, base_salary: "40000" },
  ]
  fake.db.schedules = []
  fake.db.punch_records = []
  fake.db.leave_requests = []
  fake.db.leave_types = []
  fake.db.attendance_days = []
  fake.db.tenant_calendar_days = []
  fake.db.late_reports = []
  for (const id of [HOURLY, MONTHLY]) {
    punch(id, "in", `${DAY}T07:54:00+08:00`)
    punch(id, "out", `${DAY}T12:07:00+08:00`)
  }
}
const worked = (id: string) => (fake.db.attendance_days!.find((r) => r.employee_id === id && r.work_date === DAY) as { worked_minutes: number }).worked_minutes

beforeEach(() => {
  fake.reset()
  seq = 0
})

describe("settleAttendance — 時薪制出勤口徑", () => {
  it("選項開：時薪制 07:54–12:07 照實 253 分（不切 08:00、不扣 12:00–12:07）；月薪制照舊 240 分", async () => {
    seed(true)
    await settleAttendance({ tenantId: TENANT_ID, from: DAY, to: DAY })
    expect(worked(HOURLY)).toBe(253)
    expect(worked(MONTHLY)).toBe(240)
  })
  it("選項沒開：兩人都 240 分（現行算法），也不查薪資結構", async () => {
    seed(false)
    fake.db.salary_structures = undefined as never
    await settleAttendance({ tenantId: TENANT_ID, from: DAY, to: DAY })
    expect(worked(HOURLY)).toBe(240)
    expect(worked(MONTHLY)).toBe(240)
  })
  it("套用範圍 'all'：月薪制也照 Excel 口徑（不需查薪資結構）", async () => {
    seed(true, "all")
    fake.db.salary_structures = undefined as never
    await settleAttendance({ tenantId: TENANT_ID, from: DAY, to: DAY })
    expect(worked(HOURLY)).toBe(253)
    expect(worked(MONTHLY)).toBe(253)
  })
})
