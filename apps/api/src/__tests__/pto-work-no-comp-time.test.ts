import type { SupabaseClient } from "@supabase/supabase-js"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { settleAttendance } from "../services/settlement.js"
import { applyApprovalEffects } from "../services/ledger.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { zonedTimeToUtc } from "../lib/tz.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 特休出勤日一律付現金、不轉補休（2026-12-15 驗收 A／B／G、H；勞基法 §39 特休日出勤給工資，§32-1 補休只適用延長工時與休息日）：
 *   • 結算：ptoWork 那天的加班單選了補休 → 不帶 anomaly.flags.compTimeMinutes（薪資引擎付現）。非特休日照舊帶。
 *   • 核准：ptoWork 那天的加班單（payout='comp_time'，或規則 compTime）→ 不入 comp_time_ledger。非特休日照舊入帳。
 *   • H：時薪制約定週 20 小時 → 當日應到 240 分；整天特休 240 分＋打卡 → ptoWork（舊門檻 480 判不到）。
 * 2026-09-08（二）特休整天；2026-09-07（一）一般上班日。⚠️ 識別碼都是假值。
 */
const TPE = "Asia/Taipei"
const EMP = "e0000000-0000-4000-8000-0000000000c1"
const PT = "e0000000-0000-4000-8000-0000000000c2"
const LT_ANNUAL = "l0000000-0000-4000-8000-0000000000c1"
const client = fake as unknown as SupabaseClient

const at = (date: string, hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number)
  return zonedTimeToUtc(date, h, m, TPE).toISOString()
}
const work = (emp: string, date: string, from: string, to: string): Row[] => [
  { tenant_id: TENANT_ID, employee_id: emp, type: "in", punch_at: at(date, from), source: "web" },
  { tenant_id: TENANT_ID, employee_id: emp, type: "out", punch_at: at(date, to), source: "web" },
]
const annual = (id: string, emp: string, date: string, from: string, to: string, hours: number): Row => ({
  id,
  tenant_id: TENANT_ID,
  employee_id: emp,
  kind: "leave",
  status: "approved",
  leave_type_id: LT_ANNUAL,
  start_at: at(date, from),
  end_at: at(date, to),
  hours: String(hours),
  segments: [{ date, startTime: from, endTime: to, hours }],
  deleted_at: null,
})
const ot = (id: string, emp: string, date: string, from: string, to: string, hours: number, payout: string | null): Row => ({
  id,
  tenant_id: TENANT_ID,
  employee_id: emp,
  kind: "ot",
  status: "approved",
  payout,
  leave_type_id: null,
  start_at: at(date, from),
  end_at: at(date, to),
  hours: String(hours),
  deleted_at: null,
})
const row = (emp: string, date: string): Row => {
  const r = (fake.db.attendance_days ?? []).find((x) => x.employee_id === emp && x.work_date === date)
  if (!r) throw new Error(`no attendance_days row ${emp} ${date}`)
  return r
}
const flagsOf = (r: Row): Record<string, unknown> => (((r.anomaly ?? {}) as Record<string, unknown>).flags ?? {}) as Record<string, unknown>
const ledgerFor = (reqId: string) => (fake.db.comp_time_ledger ?? []).filter((x) => x.source_request_id === reqId)
const rules = (holidayComp: boolean, weekdayComp = false) => [
  {
    tenant_id: TENANT_ID,
    version: 1,
    active: true,
    effective_from: "2020-01-01",
    config: {
      attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
      overtime: {
        rules: [
          { when: "weekday_ot", multiplier: 1.34, ...(weekdayComp ? { compTime: true } : {}) },
          { when: "fixed_holiday", multiplier: 1, minChargeHours: 8, ...(holidayComp ? { compTime: true } : {}) },
        ],
      },
      night: { window: { from: "22:00", to: "06:00" }, multiplier: 0.2 },
      payroll: { method: "monthly", dailyRegularHours: 8, requireAnomalyAck: false },
    },
  },
]

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: TPE, features: {} }]
  fake.db.employees = [
    { id: EMP, tenant_id: TENANT_ID, status: "active", features: {} },
    { id: PT, tenant_id: TENANT_ID, status: "active", features: {} },
  ]
  fake.db.salary_structures = [
    { tenant_id: TENANT_ID, employee_id: EMP, method: "hourly", hourly_wage: "200", agreed_hours_per_week: null },
    { tenant_id: TENANT_ID, employee_id: PT, method: "hourly", hourly_wage: "200", agreed_hours_per_week: "20" },
  ]
  fake.db.leave_types = [{ id: LT_ANNUAL, tenant_id: TENANT_ID, code: "annual", name: "特休", paid: true, deduct_rate: null }]
  fake.db.rule_configs = rules(false)
  fake.db.comp_time_ledger = []
  fake.db.leave_requests = [
    annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8),
    // 情境 A：特休日出勤 540 分（09:00–19:00 扣午休），申請補休 480 分（8h）
    ot("r-ot-pto", EMP, "2026-09-08", "10:00", "19:00", 8, "comp_time"),
    // 對照：一般上班日加班選補休 → 照舊入帳
    ot("r-ot-normal", EMP, "2026-09-07", "18:00", "20:00", 2, "comp_time"),
  ]
  fake.db.punch_records = [...work(EMP, "2026-09-07", "09:00", "20:00"), ...work(EMP, "2026-09-08", "09:00", "19:00")]
})

describe("特休出勤日不轉補休 — 結算（settleAttendance）", () => {
  it("情境 A：特休日加班單選補休 480 → 不帶 compTimeMinutes（付現）；一般日照帶 120", async () => {
    await settleAttendance({ tenantId: TENANT_ID, from: "2026-09-07", to: "2026-09-08" })
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBeUndefined()
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(120)
  })

  it("H：約定週 20 小時（當日應到 240 分），整天特休 4h＋出勤 4h → ptoWork", async () => {
    fake.db.leave_requests.push(annual("r-annual-pt", PT, "2026-09-08", "09:00", "13:00", 4))
    fake.db.punch_records.push(...work(PT, "2026-09-08", "14:00", "18:00"))
    await settleAttendance({ tenantId: TENANT_ID, from: "2026-09-08", to: "2026-09-08" })
    expect(flagsOf(row(PT, "2026-09-08")).ptoWork).toBe(true)
  })

  it("H 對照：沒約定週工時的時薪制，特休 4h 不算整天 → 不是 ptoWork", async () => {
    fake.db.leave_requests = [annual("r-annual-half", EMP, "2026-09-09", "09:00", "13:00", 4)]
    fake.db.punch_records = [...work(EMP, "2026-09-09", "14:00", "18:00")]
    await settleAttendance({ tenantId: TENANT_ID, from: "2026-09-09", to: "2026-09-09" })
    expect(flagsOf(row(EMP, "2026-09-09")).ptoWork).toBeUndefined()
  })
})

describe("特休出勤日不轉補休 — 核准入帳（applyApprovalEffects）", () => {
  const approved = (r: Row) => r as unknown as Parameters<typeof applyApprovalEffects>[2]
  const req = (id: string) => fake.db.leave_requests.find((x) => x.id === id)!

  it("情境 A：特休日加班單 payout='comp_time'（8h）→ 補休帳 0", async () => {
    await applyApprovalEffects(client, TENANT_ID, approved(req("r-ot-pto")))
    expect(ledgerFor("r-ot-pto")).toHaveLength(0)
  })

  it("情境 B：特休日出勤 550 分全申請補休、出勤 20 分申請補休 20 → 補休帳都是 0", async () => {
    fake.db.leave_requests.push(ot("r-ot-b1", EMP, "2026-09-08", "09:00", "18:10", 550 / 60, "comp_time"))
    fake.db.leave_requests.push(ot("r-ot-b2", EMP, "2026-09-08", "18:00", "18:20", 20 / 60, "comp_time"))
    await applyApprovalEffects(client, TENANT_ID, approved(req("r-ot-b1")))
    await applyApprovalEffects(client, TENANT_ID, approved(req("r-ot-b2")))
    expect(ledgerFor("r-ot-b1")).toHaveLength(0)
    expect(ledgerFor("r-ot-b2")).toHaveLength(0)
  })

  it("規則轉補休（weekday_ot compTime、沒選給付方式）：特休日 → 0；一般日 → 照入帳", async () => {
    fake.db.rule_configs = rules(true, true)
    fake.db.leave_requests.push(ot("r-ot-rule-pto", EMP, "2026-09-08", "18:00", "19:00", 1, null))
    fake.db.leave_requests.push(ot("r-ot-rule-normal", EMP, "2026-09-07", "18:00", "19:00", 1, null))
    await applyApprovalEffects(client, TENANT_ID, approved(req("r-ot-rule-pto")))
    await applyApprovalEffects(client, TENANT_ID, approved(req("r-ot-rule-normal")))
    expect(ledgerFor("r-ot-rule-pto")).toHaveLength(0)
    expect(ledgerFor("r-ot-rule-normal")).toHaveLength(1)
  })

  it("對照：一般上班日加班單 payout='comp_time'（2h）→ 照入帳 2 小時", async () => {
    await applyApprovalEffects(client, TENANT_ID, approved(req("r-ot-normal")))
    expect(ledgerFor("r-ot-normal")).toHaveLength(1)
    expect(Number(ledgerFor("r-ot-normal")[0]!.hours_earned)).toBe(2)
  })

  it("H：約定週 20 小時的人特休 4h（整天）當天加班選補休 → 0", async () => {
    fake.db.leave_requests.push(annual("r-annual-pt", PT, "2026-09-08", "09:00", "13:00", 4))
    fake.db.leave_requests.push(ot("r-ot-pt", PT, "2026-09-08", "14:00", "18:00", 4, "comp_time"))
    await applyApprovalEffects(client, TENANT_ID, approved(req("r-ot-pt")))
    expect(ledgerFor("r-ot-pt")).toHaveLength(0)
  })
})
