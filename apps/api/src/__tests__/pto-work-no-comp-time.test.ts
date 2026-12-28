import type { SupabaseClient } from "@supabase/supabase-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { computePayslip, parseRuleConfig } from "@hr/rules"
import { settleAttendance } from "../services/settlement.js"
import { toAttendanceDay } from "../services/payroll-inputs.js"
import { applyApprovalEffects, FAILED_COMP_MARKER_NOTE, NO_OT_COMP_MARKER_NOTE, PTO_COMP_MARKER_NOTE } from "../services/ledger.js"
import { isFullDayPto } from "../services/pto-work-day.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { zonedTimeToUtc } from "../lib/tz.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"
import { setPageSizeForTests } from "../lib/select-all-pages.js"

/**
 * 特休出勤日一律付現金、不轉補休（2026-12-15；勞基法 §39 特休日出勤給工資，§32-1 補休只適用延長工時與休息日）。
 * 判定唯一來源＝結算（attendance_days.anomaly.flags.ptoWork；門檻 pto-work-day.ts isFullDayPto）：
 *   • 結算：ptoWork 那天的加班單選了補休 → 不帶 flags.compTimeMinutes（薪資引擎付現）。
 *   • 核准入帳：讀結算結果；當天已判 ptoWork → 不入補休（寫 0 小時標記列），否則照常入帳。
 *   • 結算對帳（ledger.reconcilePtoWorkCompTime）：特休事後核准 → 沖回已入的補休；特休事後取消 → 補入；冪等；
 *     已鎖定月份／已定案薪資單不動帳、回 warning。
 * 2026-09-08（二）特休日；2026-09-07（一）一般上班日。⚠️ 識別碼都是假值。
 */
const TPE = "Asia/Taipei"
const EMP = "e0000000-0000-4000-8000-0000000000c1"
const PT = "e0000000-0000-4000-8000-0000000000c2"
const LT_ANNUAL = "l0000000-0000-4000-8000-0000000000c1"
const SHIFT7 = "s0000000-0000-4000-8000-0000000000c7"
const HR = "e0000000-0000-4000-8000-0000000000c9"
const client = fake as unknown as SupabaseClient

const at = (date: string, hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number)
  return zonedTimeToUtc(date, h, m, TPE).toISOString()
}
const work = (emp: string, date: string, from: string, to: string): Row[] => [
  { tenant_id: TENANT_ID, employee_id: emp, type: "in", punch_at: at(date, from), source: "web" },
  { tenant_id: TENANT_ID, employee_id: emp, type: "out", punch_at: at(date, to), source: "web" },
]
const annual = (id: string, emp: string, date: string, from: string, to: string, hours: number, opts: { segments?: boolean; segHours?: number } = {}): Row => ({
  id,
  tenant_id: TENANT_ID,
  employee_id: emp,
  kind: "leave",
  status: "approved",
  leave_type_id: LT_ANNUAL,
  start_at: at(date, from),
  end_at: at(date, to),
  hours: String(hours),
  segments: opts.segments === false ? null : [{ date, startTime: from, endTime: to, hours: opts.segHours ?? hours }],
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
const netHours = (reqId: string) => Math.round(ledgerFor(reqId).reduce((s, x) => s + Number(x.hours_earned) - Number(x.hours_used), 0) * 100) / 100 + 0
const rules = (opts: { holidayComp?: boolean; weekdayComp?: boolean; dailyHours?: number; basis?: "shift" } = {}) => [
  {
    tenant_id: TENANT_ID,
    version: 1,
    active: true,
    effective_from: "2020-01-01",
    config: {
      attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
      overtime: {
        ...(opts.basis ? { basis: opts.basis } : {}),
        rules: [
          { when: "weekday_ot", multiplier: 1.34, ...(opts.weekdayComp ? { compTime: true } : {}) },
          { when: "fixed_holiday", multiplier: 1, minChargeHours: 8, ...(opts.holidayComp ? { compTime: true } : {}) },
        ],
      },
      night: { window: { from: "22:00", to: "06:00" }, multiplier: 0.2 },
      payroll: { method: "monthly", dailyRegularHours: opts.dailyHours ?? 8, requireAnomalyAck: false },
    },
  },
]
/** 薪資引擎實際算出的加班費（時薪 200 元；讀結算寫出的 attendance_days，與薪資單同一條路）。 */
const otPay = (emp = EMP) => {
  const days = (fake.db.attendance_days ?? []).filter((x) => x.employee_id === emp).map((r) => toAttendanceDay(r as never, new Map([["annual", 0]])))
  const slip = computePayslip(days, { method: "hourly", hourlyWage: 200 } as never, parseRuleConfig(fake.db.rule_configs[0]!.config))
  return slip.lines.filter((l) => l.label === "加班費").reduce((acc, l) => acc + l.amount, 0)
}
/** 跨夜打卡：date from → 隔天 to。 */
const overnight = (emp: string, date: string, from: string, nextDate: string, to: string): Row[] => [
  { tenant_id: TENANT_ID, employee_id: emp, type: "in", punch_at: at(date, from), source: "web" },
  { tenant_id: TENANT_ID, employee_id: emp, type: "out", punch_at: at(nextDate, to), source: "web" },
]
const req = (id: string) => fake.db.leave_requests.find((x) => x.id === id)!
const approve = (id: string) => applyApprovalEffects(client, TENANT_ID, req(id) as unknown as Parameters<typeof applyApprovalEffects>[2])
const settle = (from = "2026-09-07", to = "2026-09-08", employeeId?: string) => settleAttendance({ tenantId: TENANT_ID, from, to, employeeId })

beforeEach(() => {
  fake.reset()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: TPE, features: {} }]
  fake.db.employees = [
    { id: EMP, tenant_id: TENANT_ID, status: "active", features: {}, name: "員工甲", role: "employee" },
    { id: PT, tenant_id: TENANT_ID, status: "active", features: {}, name: "工讀生乙", role: "employee" },
    { id: HR, tenant_id: TENANT_ID, status: "active", features: {}, name: "人資丙", role: "hr_admin" },
  ]
  fake.db.salary_structures = [
    { tenant_id: TENANT_ID, employee_id: EMP, method: "hourly", hourly_wage: "200", agreed_hours_per_week: null },
    { tenant_id: TENANT_ID, employee_id: PT, method: "hourly", hourly_wage: "200", agreed_hours_per_week: "20" },
  ]
  fake.db.leave_types = [{ id: LT_ANNUAL, tenant_id: TENANT_ID, code: "annual", name: "特休", paid: true, deduct_rate: null }]
  fake.db.rule_configs = rules()
  fake.db.comp_time_ledger = []
  fake.db.payslips = []
  fake.db.period_closes = []
  fake.db.attendance_sheets = []
  fake.db.notifications = []
  fake.db.leave_requests = [
    // 特休日出勤 09:00–19:00，加班單 10:00–19:00 選補休 8h（情境 A）
    ot("r-ot-pto", EMP, "2026-09-08", "10:00", "19:00", 8, "comp_time"),
    // 對照：一般上班日加班選補休 2h → 照舊入帳
    ot("r-ot-normal", EMP, "2026-09-07", "18:00", "20:00", 2, "comp_time"),
  ]
  fake.db.punch_records = [...work(EMP, "2026-09-07", "09:00", "20:00"), ...work(EMP, "2026-09-08", "09:00", "19:00")]
})

describe("isFullDayPto（唯一門檻）", () => {
  it("正常工時 480：特休 480 是、420 不是；約定日 240：特休 240 是；特休 0 不是", () => {
    expect(isFullDayPto({ ptoMinutes: 480, dayRegularMinutes: 480 })).toBe(true)
    expect(isFullDayPto({ ptoMinutes: 420, dayRegularMinutes: 480 })).toBe(false)
    expect(isFullDayPto({ ptoMinutes: 240, dayRegularMinutes: 480, agreedDailyMinutes: 240 })).toBe(true)
    expect(isFullDayPto({ ptoMinutes: 0, dayRegularMinutes: 0 })).toBe(false)
  })
})

describe("核准當下入帳失敗（2026-12-28）", () => {
  const boom = (table: string, action: "insert") => fake.injectError({ table, action, error: { message: "boom", code: "XX000" } })
  it("補休沒寫進去 → 回警告、通知人資、留待補標記；結算補入一次，重跑不重複", async () => {
    await settle()
    boom("comp_time_ledger", "insert")
    expect(await approve("r-ot-normal")).toMatchObject({ code: "approval_effect_failed", kind: "ot", autoRetry: true })
    expect(ledgerFor("r-ot-normal").map((x) => x.note)).toEqual([FAILED_COMP_MARKER_NOTE])
    expect(fake.db.notifications.filter((n) => n.employee_id === HR && n.type === "approval_effect_failed")).toHaveLength(1)
    await settle()
    expect(netHours("r-ot-normal")).toBe(2)
    await settle()
    expect(netHours("r-ot-normal")).toBe(2)
    expect(ledgerFor("r-ot-normal")).toHaveLength(2)
  })
  it("連標記列都寫不進去 → 記在 audit_logs，結算照樣補入一次", async () => {
    await settle()
    boom("comp_time_ledger", "insert")
    boom("comp_time_ledger", "insert")
    expect(await approve("r-ot-normal")).toMatchObject({ autoRetry: true })
    expect(ledgerFor("r-ot-normal")).toHaveLength(0)
    await settle()
    await settle()
    expect(netHours("r-ot-normal")).toBe(2)
  })
  it("待補的單後來作廢或改發現金 → 不補", async () => {
    await settle()
    for (const over of [{ status: "canceled" }, { payout: "pay" }, { deleted_at: "2026-09-10T00:00:00Z" }] as Row[]) {
      fake.db.comp_time_ledger = []
      fake.db.leave_requests = [ot("r-ot-normal", EMP, "2026-09-07", "18:00", "20:00", 2, "comp_time")]
      boom("comp_time_ledger", "insert")
      await approve("r-ot-normal")
      Object.assign(req("r-ot-normal"), over)
      await settle()
      expect(netHours("r-ot-normal"), JSON.stringify(over)).toBe(0)
    }
  })
  it("沒有失敗紀錄、帳上也沒有列的舊單 → 不動；已定案的月份也不補", async () => {
    await settle()
    expect(ledgerFor("r-ot-normal")).toHaveLength(0)
    boom("comp_time_ledger", "insert")
    await approve("r-ot-normal")
    fake.db.payslips = [{ tenant_id: TENANT_ID, employee_id: EMP, period: "2026-09", status: "finalized" }]
    await settle()
    expect(netHours("r-ot-normal")).toBe(0)
  })
  it("成功 → 沒有警告、不通知", async () => {
    await settle()
    expect(await approve("r-ot-normal")).toBeNull()
    expect(fake.db.notifications).toHaveLength(0)
  })
})

describe("結算與核准同口徑", () => {
  it("特休先核准、先結算 → ptoWork、不帶 compTimeMinutes；加班單核准 → 補休 0（只寫標記列）", async () => {
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    await settle()
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBeUndefined()
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(120)
    await approve("r-ot-pto")
    await approve("r-ot-normal")
    expect(netHours("r-ot-pto")).toBe(0)
    expect(ledgerFor("r-ot-pto").map((x) => x.note)).toEqual([PTO_COMP_MARKER_NOTE])
    expect(netHours("r-ot-normal")).toBe(2)
  })

  it("單日假 09:00–17:00、hours=7、沒有 segments：不是特休出勤日；當天工時 180 分沒有超過正常工時 → 引擎加班 0，補休 0（X1：不超過實際加班）", async () => {
    fake.db.leave_requests = [
      annual("r-annual-7", EMP, "2026-09-08", "09:00", "17:00", 7, { segments: false }),
      ot("r-ot-3h", EMP, "2026-09-08", "17:00", "20:00", 3, "comp_time"),
    ]
    fake.db.punch_records = [...work(EMP, "2026-09-08", "17:00", "20:00")]
    await settle("2026-09-08", "2026-09-08")
    expect(row(EMP, "2026-09-08").leave_minutes).toBe(420)
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBeUndefined()
    expect(row(EMP, "2026-09-08").overtime_minutes).toBe(0)
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBeUndefined()
    await approve("r-ot-3h") // 已結算、當天沒有加班 → 補休 0（標記列）
    expect(netHours("r-ot-3h")).toBe(0)
    expect(ledgerFor("r-ot-3h").map((x) => x.note)).toEqual([NO_OT_COMP_MARKER_NOTE])
    await settle("2026-09-08", "2026-09-08") // 對帳不動
    expect(netHours("r-ot-3h")).toBe(0)
  })

  it("7 小時班（basis=shift、班表淨工時 420）、特休 7h：兩邊都是特休出勤日，補休 0", async () => {
    fake.db.rule_configs = rules({ basis: "shift" })
    fake.db.shifts = [{ id: SHIFT7, tenant_id: TENANT_ID, name: "七小時班", start_time: "09:00", end_time: "17:00", break_minutes: 60, break_start: "12:00" }]
    fake.db.schedules = [{ tenant_id: TENANT_ID, employee_id: EMP, work_date: "2026-09-08", shift_id: SHIFT7 }]
    fake.db.leave_requests = [
      annual("r-annual-7s", EMP, "2026-09-08", "09:00", "17:00", 7),
      ot("r-ot-7s", EMP, "2026-09-08", "17:00", "19:00", 2, "comp_time"),
    ]
    fake.db.punch_records = [...work(EMP, "2026-09-08", "17:00", "19:00")]
    await settle("2026-09-08", "2026-09-08")
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    await approve("r-ot-7s")
    expect(netHours("r-ot-7s")).toBe(0)
  })

  it("segment hours=0（起訖 09:00–18:00）：結算以起訖算分鐘判定，核准照結算結果 → 兩邊一致", async () => {
    fake.db.leave_requests = [
      annual("r-annual-seg0", EMP, "2026-09-08", "09:00", "18:00", 8, { segHours: 0 }),
      ot("r-ot-seg0", EMP, "2026-09-08", "18:00", "19:00", 1, "comp_time"),
    ]
    await settle("2026-09-08", "2026-09-08")
    const pto = flagsOf(row(EMP, "2026-09-08")).ptoWork === true
    await approve("r-ot-seg0")
    expect(netHours("r-ot-seg0")).toBe(pto ? 0 : 1)
    await settle("2026-09-08", "2026-09-08")
    expect(netHours("r-ot-seg0")).toBe(pto ? 0 : 1)
  })

  it("H：約定週 20 小時（當日應到 240 分），整天特休 4h＋出勤 4h → ptoWork；當天加班選補休 → 0", async () => {
    fake.db.leave_requests.push(annual("r-annual-pt", PT, "2026-09-08", "09:00", "13:00", 4))
    fake.db.leave_requests.push(ot("r-ot-pt", PT, "2026-09-08", "14:00", "18:00", 4, "comp_time"))
    fake.db.punch_records.push(...work(PT, "2026-09-08", "14:00", "18:00"))
    await settle("2026-09-08", "2026-09-08", PT)
    expect(flagsOf(row(PT, "2026-09-08")).ptoWork).toBe(true)
    await approve("r-ot-pt")
    expect(netHours("r-ot-pt")).toBe(0)
  })

  it("H 對照：沒約定週工時的時薪制，特休 4h 不算整天 → 不是 ptoWork", async () => {
    fake.db.leave_requests = [annual("r-annual-half", EMP, "2026-09-09", "09:00", "13:00", 4)]
    fake.db.punch_records = [...work(EMP, "2026-09-09", "14:00", "18:00")]
    await settle("2026-09-09", "2026-09-09")
    expect(flagsOf(row(EMP, "2026-09-09")).ptoWork).toBeUndefined()
  })

  it("規則轉補休（weekday_ot compTime、沒選給付方式）：特休日 → 0；一般日 → 照入帳", async () => {
    fake.db.rule_configs = rules({ holidayComp: true, weekdayComp: true })
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    fake.db.leave_requests.push(ot("r-ot-rule-pto", EMP, "2026-09-08", "18:00", "19:00", 1, null))
    fake.db.leave_requests.push(ot("r-ot-rule-normal", EMP, "2026-09-07", "18:00", "19:00", 1, null))
    await settle()
    await approve("r-ot-rule-pto")
    await approve("r-ot-rule-normal")
    expect(netHours("r-ot-rule-pto")).toBe(0)
    expect(netHours("r-ot-rule-normal")).toBe(1)
  })
})

describe("結算對帳（特休事後核准／取消）", () => {
  it("情境 A／B：出勤 540 申請補休 480、出勤 550 全申請、出勤 20 申請 20 → 特休日補休帳都是 0", async () => {
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    fake.db.leave_requests.push(ot("r-ot-b1", EMP, "2026-09-08", "09:00", "18:10", 550 / 60, "comp_time"))
    fake.db.leave_requests.push(ot("r-ot-b2", EMP, "2026-09-08", "18:00", "18:20", 20 / 60, "comp_time"))
    // 先核准（當天尚未結算 → 照常入帳），之後結算對帳沖回
    await approve("r-ot-pto")
    await approve("r-ot-b1")
    await approve("r-ot-b2")
    expect(netHours("r-ot-pto")).toBe(8)
    await settle()
    expect(netHours("r-ot-pto")).toBe(0)
    expect(netHours("r-ot-b1")).toBe(0)
    expect(netHours("r-ot-b2")).toBe(0)
  })

  it("加班先核准入帳 8h，之後才補核准特休 → 結算沖回（引擎付現、補休 0，不重複給付）", async () => {
    await approve("r-ot-pto")
    expect(netHours("r-ot-pto")).toBe(8)
    await settle()
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBeUndefined()
    // 還沒特休：一般上班日 09:00–19:00 實際加班只有 60 分（18:00–19:00）→ 補休帳修正成 1h（X1：不超過實際加班）
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBe(60)
    expect(netHours("r-ot-pto")).toBe(1)
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    const res = await settle()
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBeUndefined() // 引擎付現
    expect(netHours("r-ot-pto")).toBe(0) // 補休沖回
    expect(res.compTimeWarnings).toBeUndefined()
    expect(netHours("r-ot-normal")).toBe(0) // 沒核准過的一般日單不歸對帳管
  })

  it("特休先核准、加班後核准（不入帳），之後取消特休 → 結算補入實際加班 1h（引擎扣現金、改給補休，不漏付）", async () => {
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    await settle()
    await approve("r-ot-pto")
    expect(netHours("r-ot-pto")).toBe(0)
    req("r-annual").status = "cancelled"
    await settle()
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBeUndefined()
    // 取消特休後是一般上班日：09:00–19:00 實際加班 60 分（18:00–19:00），加班單 10:00–19:00 只有這 60 分能轉補休
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBe(60) // 引擎從加班費扣掉這 60 分
    expect(netHours("r-ot-pto")).toBe(1) // 補休補入
  })

  it("重算三次：補休帳列數與淨額都不變（冪等）", async () => {
    await approve("r-ot-pto")
    await approve("r-ot-normal")
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    await settle()
    const snapshot = JSON.stringify(fake.db.comp_time_ledger.map((x) => [x.source_request_id, x.hours_earned, x.hours_used]))
    await settle()
    await settle()
    await settle()
    expect(JSON.stringify(fake.db.comp_time_ledger.map((x) => [x.source_request_id, x.hours_earned, x.hours_used]))).toBe(snapshot)
    expect(netHours("r-ot-pto")).toBe(0)
    expect(netHours("r-ot-normal")).toBe(2)
  })

  it("該員工該月薪資單已定案（已發薪）→ 不回沖，回 warning，既有帳不動", async () => {
    await approve("r-ot-pto")
    fake.db.payslips = [{ id: "p1", tenant_id: TENANT_ID, employee_id: EMP, period: "2026-09", status: "finalized" }]
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    const before = fake.db.comp_time_ledger.length
    const res = await settle()
    expect(fake.db.comp_time_ledger.length).toBe(before)
    expect(netHours("r-ot-pto")).toBe(8)
    expect(res.compTimeWarnings).toEqual([
      { employeeId: EMP, date: "2026-09-08", requestId: "r-ot-pto", reason: "payslip_finalized", deltaHours: -8 },
    ])
  })

  it("已鎖定月份 → 結算本身 409（period_closed），補休帳不動", async () => {
    await approve("r-ot-pto")
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    fake.db.period_closes = [{ tenant_id: TENANT_ID, period: "2026-09", status: "closed" }]
    const before = JSON.stringify(fake.db.comp_time_ledger)
    await expect(settle()).rejects.toThrow()
    expect(JSON.stringify(fake.db.comp_time_ledger)).toBe(before)
  })

  it("月表已核准後才補核准特休 → 不沖回（薪資讀快照），回 sheet_frozen，補休帳不動", async () => {
    await approve("r-ot-pto")
    await settle()
    fake.db.attendance_sheets = [{ id: "sh1", tenant_id: TENANT_ID, employee_id: EMP, period: "2026-09", status: "approved" }]
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    const before = JSON.stringify(fake.db.comp_time_ledger)
    const res = await settle()
    expect(JSON.stringify(fake.db.comp_time_ledger)).toBe(before)
    expect(netHours("r-ot-pto")).toBe(1) // 第一次結算已依實際加班（60 分）修正成 1h
    expect(res.compTimeWarnings).toEqual([{ employeeId: EMP, date: "2026-09-08", requestId: "r-ot-pto", reason: "sheet_frozen", deltaHours: -1 }])
    expect(res.warnings?.[0]).toContain("月表已核准")
  })

  it("月表已鎖定後才取消特休 → 不補入，回 sheet_frozen，補休帳不動", async () => {
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    await settle()
    await approve("r-ot-pto")
    fake.db.attendance_sheets = [{ id: "sh1", tenant_id: TENANT_ID, employee_id: EMP, period: "2026-09", status: "locked" }]
    req("r-annual").status = "cancelled"
    const before = JSON.stringify(fake.db.comp_time_ledger)
    const res = await settle()
    expect(JSON.stringify(fake.db.comp_time_ledger)).toBe(before)
    expect(netHours("r-ot-pto")).toBe(0)
    expect(res.compTimeWarnings?.[0]).toMatchObject({ reason: "sheet_frozen", deltaHours: 1 }) // 應補入實際加班 1h
  })

  it("並發：三次結算同時跑（Promise.all）→ 只有一列對帳列，淨額 0（不會重複沖回成 -16）", async () => {
    await approve("r-ot-pto")
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    await Promise.all([settle(), settle(), settle()])
    expect(netHours("r-ot-pto")).toBe(0)
    expect(ledgerFor("r-ot-pto")).toHaveLength(2) // 核准入帳 8 ＋ 對帳列 −8
    await Promise.all([settle(), settle(), settle()])
    expect(netHours("r-ot-pto")).toBe(0)
    expect(ledgerFor("r-ot-pto")).toHaveLength(2)
  })

  it("沖回後補休餘額為負（已休掉）→ 回 balance_negative 並通知 HR（站內通知，重算不重複發）", async () => {
    await approve("r-ot-pto")
    fake.db.comp_time_ledger.push({ id: "used-1", tenant_id: TENANT_ID, employee_id: EMP, source_request_id: "r-comp-leave", hours_earned: 0, hours_used: 8, note: "請補休" })
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    const res = await settle()
    expect(netHours("r-ot-pto")).toBe(0)
    expect(res.compTimeWarnings).toContainEqual({ employeeId: EMP, date: "", requestId: "", reason: "balance_negative", deltaHours: -8 })
    const notes = () => fake.db.notifications.filter((n) => n.type === "comp_time_reconcile")
    expect(notes()).toHaveLength(1)
    expect(notes()[0]).toMatchObject({ employee_id: HR })
    expect(String(notes()[0]!.body)).toContain("員工甲")
    await settle() // 對帳已平，不再有 warning
    expect(notes()).toHaveLength(1)
  })

  it("R4 跨日加班單 09-07 18:00 → 09-08 19:00（真的落在兩個出勤日）、09-08 是特休出勤日：依出勤日歸屬拆，09-08 那段付現", async () => {
    // 打卡：09-07 09:00–20:00、09-08 09:00–19:00（兩個出勤日）。加班單 25 小時與打卡段重疊：09-07 120 分、09-08 600 分
    // → 依出勤日等比例：09-07 1,500 × 120/720 = 250 分、09-08 1,250 分（特休出勤日，付現）。
    // X1（2026-12-16）：09-07 實際加班只有 120 分（18:00–20:00）→ 補休只算 120 分＝2h。
    fake.db.leave_requests = [
      annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8),
      ot("r-ot-x", EMP, "2026-09-07", "18:00", "19:00", 25, "comp_time"),
    ]
    req("r-ot-x").end_at = at("2026-09-08", "19:00")
    await approve("r-ot-x") // 兩天都還沒結算 → 照申請時數入帳 25h
    expect(netHours("r-ot-x")).toBe(25)
    await settle()
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(120)
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBeUndefined()
    expect(netHours("r-ot-x")).toBe(2) // min(250, 實際加班 120) ÷ 60
    await settle()
    expect(netHours("r-ot-x")).toBe(2)
  })
})

describe("N1 跨夜加班依出勤日歸屬（與 attendance_days 同口徑）", () => {
  // 打卡 09-07 09:00 → 09-08 02:00（整段歸 09-07 出勤列，09-08 沒有出勤列）；加班單 18:00–02:00 選補休 8h。
  const repro = () => {
    fake.db.leave_requests = [ot("r-ot-night", EMP, "2026-09-07", "18:00", "19:00", 8, "comp_time")]
    req("r-ot-night").end_at = at("2026-09-08", "02:00")
    fake.db.punch_records = [...overnight(EMP, "2026-09-07", "09:00", "2026-09-08", "02:00")]
  }

  it("一般跨夜加班選補休（兩天都不是特休）：現金 0、補休＝實際加班 450 分（7.5h），重算三次不變", async () => {
    repro()
    await approve("r-ot-night")
    expect(netHours("r-ot-night")).toBe(8)
    for (let i = 0; i < 3; i += 1) {
      await settle()
      expect(row(EMP, "2026-09-07").overtime_minutes).toBeGreaterThan(0)
      // 整張歸 09-07（上班那天）；引擎當天加班 450 分（09:00→02:00 扣午休 60、正常 480），補休＝450 分
      expect(row(EMP, "2026-09-07").overtime_minutes).toBe(450)
      expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(450)
      expect((fake.db.attendance_days ?? []).some((x) => x.employee_id === EMP && x.work_date === "2026-09-08" && flagsOf(x).compTimeMinutes)).toBe(false)
      expect(otPay()).toBe(0)
      expect(netHours("r-ot-night")).toBe(7.5)
    }
  })

  it("隔天另有 120 分現金加班：隔天照付 536 元（不被拿去抵補休），前一天現金 0，補休 7.5h", async () => {
    repro()
    // 09-08 另一班 10:00–21:00（扣午休 60 → 600 分，加班 120 分，沒申請補休 → 付現 200 × 1.34 × 2 = 536）
    fake.db.punch_records.push(...work(EMP, "2026-09-08", "10:00", "21:00"))
    await approve("r-ot-night")
    await settle()
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(450)
    expect(row(EMP, "2026-09-08").overtime_minutes).toBe(120)
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBeUndefined()
    expect(otPay()).toBe(536)
    expect(netHours("r-ot-night")).toBe(7.5)
    await settle()
    expect(otPay()).toBe(536)
    expect(netHours("r-ot-night")).toBe(7.5)
  })

  it("隔天是整天特休、白天另有出勤：跨夜那段仍歸 09-07（非特休）→ 補休 7.5h（實際加班）；隔天 ptoWork 照付現", async () => {
    repro()
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    fake.db.punch_records.push(...work(EMP, "2026-09-08", "10:00", "14:00"))
    await settle()
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(450)
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBeUndefined()
    await approve("r-ot-night") // 09-08 已結算為特休出勤日，但這張單歸 09-07（已結算、實際加班 450 分）→ 入 7.5h
    expect(netHours("r-ot-night")).toBe(7.5)
    await settle()
    await settle()
    expect(netHours("r-ot-night")).toBe(7.5)
  })

  it("上班那天本身是特休出勤日的跨夜加班（09-08 09:00 → 09-09 02:00）：整張付現，補休 0，隔天也不帶補休", async () => {
    fake.db.leave_requests = [
      annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8),
      ot("r-ot-pto-night", EMP, "2026-09-08", "18:00", "19:00", 8, "comp_time"),
    ]
    req("r-ot-pto-night").end_at = at("2026-09-09", "02:00")
    fake.db.punch_records = [...overnight(EMP, "2026-09-08", "09:00", "2026-09-09", "02:00")]
    await approve("r-ot-pto-night") // 還沒結算 → 照常入帳
    expect(netHours("r-ot-pto-night")).toBe(8)
    await settle("2026-09-08", "2026-09-09")
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBeUndefined()
    expect((fake.db.attendance_days ?? []).some((x) => x.work_date === "2026-09-09" && flagsOf(x).compTimeMinutes)).toBe(false)
    expect(netHours("r-ot-pto-night")).toBe(0) // 沖回（舊的日曆日切法會留 2h）
    await settle("2026-09-08", "2026-09-09")
    expect(netHours("r-ot-pto-night")).toBe(0)
  })
})

describe("N2 核准當下就用出勤日歸屬算補休目標值", () => {
  it("09-08 特休已結算後才核准 09-07 → 09-08 跨日加班單：核准當下只入 09-07 那段的實際加班（2h），不先多入帳", async () => {
    fake.db.leave_requests = [
      annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8),
      ot("r-ot-x", EMP, "2026-09-07", "18:00", "19:00", 25, "comp_time"),
    ]
    req("r-ot-x").end_at = at("2026-09-08", "19:00")
    await settle()
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    await approve("r-ot-x")
    expect(netHours("r-ot-x")).toBe(2) // 舊版只看開始那天（09-07 非特休）→ 先入 25h
    expect(ledgerFor("r-ot-x")).toHaveLength(1)
    await settle()
    expect(netHours("r-ot-x")).toBe(2)
    expect(ledgerFor("r-ot-x")).toHaveLength(1) // 對帳不需再動
  })

  it("上班那天是特休出勤日、已結算後才核准跨夜加班：核准當下補休 0（只寫標記列）", async () => {
    fake.db.leave_requests = [
      annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8),
      ot("r-ot-pto-night", EMP, "2026-09-08", "18:00", "19:00", 8, "comp_time"),
    ]
    req("r-ot-pto-night").end_at = at("2026-09-09", "02:00")
    fake.db.punch_records = [...overnight(EMP, "2026-09-08", "09:00", "2026-09-09", "02:00")]
    await settle("2026-09-08", "2026-09-09")
    await approve("r-ot-pto-night")
    expect(netHours("r-ot-pto-night")).toBe(0)
    expect(ledgerFor("r-ot-pto-night").map((x) => x.note)).toEqual([PTO_COMP_MARKER_NOTE])
  })
})

describe("N3 通知 62 天內不重發", () => {
  it("同一個 warning 觸發兩次（通知 created_at＝現在）→ 只發一則；超過 62 天才會再發", async () => {
    await approve("r-ot-pto")
    fake.db.payslips = [{ id: "p1", tenant_id: TENANT_ID, employee_id: EMP, period: "2026-09", status: "finalized" }]
    fake.db.leave_requests.push(annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8))
    const notes = () => fake.db.notifications.filter((n) => n.type === "comp_time_reconcile")
    const r1 = await settle()
    expect(r1.compTimeWarnings).toHaveLength(1)
    expect(notes()).toHaveLength(1)
    for (const n of notes()) n.created_at = new Date().toISOString()
    const r2 = await settle()
    expect(r2.compTimeWarnings).toEqual(r1.compTimeWarnings) // 同一個 warning 再觸發
    expect(notes()).toHaveLength(1) // 不重發
    for (const n of notes()) n.created_at = new Date(Date.now() - 70 * 24 * 60 * 60 * 1000).toISOString()
    await settle()
    expect(notes()).toHaveLength(2) // 超過 62 天 → 再發
  })
})

describe("X1 補休不超過引擎實際能用掉的加班（申請時數 vs 實際打卡加班）", () => {
  const settle3 = async (from = "2026-09-07", to = "2026-09-08") => {
    for (let i = 0; i < 3; i += 1) await settle(from, to)
  }

  it("一般單日：申請 3h（18:00–21:00）、實際打卡加班 2h（09:00–20:00）→ 補休 2h，重算三次不變", async () => {
    fake.db.leave_requests = [ot("r-3h", EMP, "2026-09-07", "18:00", "21:00", 3, "comp_time")]
    await approve("r-3h") // 還沒結算 → 先全額入帳
    expect(netHours("r-3h")).toBe(3)
    await settle3()
    expect(row(EMP, "2026-09-07").overtime_minutes).toBe(120)
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(120)
    expect(otPay()).toBe(268) // 只剩 09-08（09:00–19:00）那 60 分的現金加班；09-07 的 120 分全轉補休
    expect(netHours("r-3h")).toBe(2)
    expect(ledgerFor("r-3h")).toHaveLength(2) // 核准入帳 3 ＋ 對帳列 −1
  })

  it("V3：申請 24h（09-07 18:00 → 09-08 18:00）、實際打卡加班 9h（09:00 → 隔天 03:30，扣午休與晚餐）→ 補休 9h，重算三次不變", async () => {
    fake.db.leave_requests = [ot("r-24h", EMP, "2026-09-07", "18:00", "19:00", 24, "comp_time")]
    req("r-24h").end_at = at("2026-09-08", "18:00")
    fake.db.punch_records = [...overnight(EMP, "2026-09-07", "09:00", "2026-09-08", "03:30")]
    await approve("r-24h")
    expect(netHours("r-24h")).toBe(24)
    await settle3()
    expect(row(EMP, "2026-09-07").overtime_minutes).toBe(540)
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(540)
    expect(otPay()).toBe(0)
    expect(netHours("r-24h")).toBe(9)
  })

  it("V3p：同 V3，隔天 09-08 是整天特休、白天另有出勤 → 09-08 那段付現，補休仍＝09-07 實際加班 9h", async () => {
    fake.db.leave_requests = [
      annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8),
      ot("r-24h", EMP, "2026-09-07", "18:00", "19:00", 24, "comp_time"),
    ]
    req("r-24h").end_at = at("2026-09-08", "18:00")
    fake.db.punch_records = [...overnight(EMP, "2026-09-07", "09:00", "2026-09-08", "03:30"), ...work(EMP, "2026-09-08", "10:00", "14:00")]
    await approve("r-24h")
    await settle3()
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    expect(flagsOf(row(EMP, "2026-09-08")).compTimeMinutes).toBeUndefined()
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(540)
    expect(netHours("r-24h")).toBe(9)
  })

  it("V4：加班單完全沒對到打卡（09-09 18:00–20:00，當天沒打卡）→ 結算後補休 0，重算三次不變", async () => {
    fake.db.leave_requests = [ot("r-none", EMP, "2026-09-09", "18:00", "20:00", 2, "comp_time")]
    await approve("r-none")
    expect(netHours("r-none")).toBe(2) // 還沒結算 → 先全額
    await settle3("2026-09-07", "2026-09-09")
    expect(netHours("r-none")).toBe(0)
    expect((fake.db.attendance_days ?? []).some((x) => flagsOf(x).compTimeMinutes)).toBe(false)
  })

  it("凍結：月表已核准後結算 → 不動帳，回 sheet_frozen（應沖回 1h）", async () => {
    fake.db.leave_requests = [ot("r-3h", EMP, "2026-09-07", "18:00", "21:00", 3, "comp_time")]
    await approve("r-3h")
    fake.db.attendance_sheets = [{ id: "sh1", tenant_id: TENANT_ID, employee_id: EMP, period: "2026-09", status: "approved" }]
    const before = JSON.stringify(fake.db.comp_time_ledger)
    const res = await settle()
    expect(JSON.stringify(fake.db.comp_time_ledger)).toBe(before)
    expect(netHours("r-3h")).toBe(3)
    expect(res.compTimeWarnings).toEqual([{ employeeId: EMP, date: "2026-09-07", requestId: "r-3h", reason: "sheet_frozen", deltaHours: -1 }])
  })

  it("沖回後餘額為負 → balance_negative 通知 HR", async () => {
    fake.db.leave_requests = [ot("r-3h", EMP, "2026-09-07", "18:00", "21:00", 3, "comp_time")]
    await approve("r-3h")
    fake.db.comp_time_ledger.push({ id: "used-1", tenant_id: TENANT_ID, employee_id: EMP, source_request_id: "r-comp-leave", hours_earned: 0, hours_used: 3, note: "請補休" })
    const res = await settle()
    expect(netHours("r-3h")).toBe(2)
    expect(res.compTimeWarnings).toContainEqual({ employeeId: EMP, date: "", requestId: "", reason: "balance_negative", deltaHours: -1 })
    expect(fake.db.notifications.filter((n) => n.type === "comp_time_reconcile")).toHaveLength(1)
  })
})

describe("X2 結算端防護：舊的已核准單蓋到正常上班時間", () => {
  it("班表 09:00–18:00、打卡 09:00–20:00（加班 18:00–20:00）、舊單 10:00–19:00 選補休 9h → 補休只算重疊的 60 分，19:00–20:00 照付現", async () => {
    fake.db.shifts = [{ id: "s-day", tenant_id: TENANT_ID, name: "日班", start_time: "09:00", end_time: "18:00", break_minutes: 60, break_start: "12:00" }]
    fake.db.schedules = [{ tenant_id: TENANT_ID, employee_id: EMP, work_date: "2026-09-07", shift_id: "s-day" }]
    fake.db.leave_requests = [ot("r-old", EMP, "2026-09-07", "10:00", "19:00", 9, "comp_time")]
    await approve("r-old")
    await settle()
    expect(row(EMP, "2026-09-07").overtime_minutes).toBe(120)
    expect(flagsOf(row(EMP, "2026-09-07")).otWindows).toEqual([[at("2026-09-07", "18:00"), at("2026-09-07", "20:00")]])
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(60)
    expect(otPay()).toBe(536) // 09-07 19:00–20:00 一小時 268 ＋ 09-08（09:00–19:00）60 分 268
    expect(netHours("r-old")).toBe(1)
    await settle()
    expect(netHours("r-old")).toBe(1)
  })
})

/** 引擎實際從加班費扣掉、轉成補休的分鐘（各出勤日 min(compTimeMinutes, 加班分鐘)）。 */
const engineCompMinutes = (emp = EMP) =>
  (fake.db.attendance_days ?? [])
    .filter((x) => x.employee_id === emp)
    .reduce((acc, x) => acc + Math.min(Number(flagsOf(x).compTimeMinutes ?? 0), Number(x.overtime_minutes ?? 0)), 0)
const totalNet = (ids: string[]) => Math.round(ids.reduce((acc, id) => acc + netHours(id), 0) * 100) / 100
/** 補休帳淨額 × 60 ＝ 引擎扣的補休分鐘（沒有重複給付、沒有漏付），重算三次都一樣。 */
async function expectConsistent3x(ids: string[], expectHours: number, from = "2026-09-07", to = "2026-09-08", employeeId?: string) {
  for (let i = 0; i < 3; i += 1) {
    await settle(from, to, employeeId)
    expect(totalNet(ids)).toBe(expectHours)
    expect(Math.round(totalNet(ids) * 60)).toBe(engineCompMinutes())
  }
}

describe("Y2 同一天多張補休單時段重疊（舊資料）：補休帳與結算共用同一份分配", () => {
  it("兩張相同的 18–20、實際加班 120 分 → 補休帳合計 2h（不是 4h）", async () => {
    fake.db.leave_requests = [ot("r-a", EMP, "2026-09-07", "18:00", "20:00", 2, "comp_time"), ot("r-b", EMP, "2026-09-07", "18:00", "20:00", 2, "comp_time")]
    fake.db.punch_records = [...work(EMP, "2026-09-07", "09:00", "20:00")]
    await approve("r-a")
    await approve("r-b")
    await expectConsistent3x(["r-a", "r-b"], 2)
    expect(netHours("r-a")).toBe(2)
    expect(netHours("r-b")).toBe(0)
    expect(otPay()).toBe(0)
  })

  it("18–20 ＋ 19–21、實際加班 180 分 → 合計 3h", async () => {
    fake.db.leave_requests = [ot("r-a", EMP, "2026-09-07", "18:00", "20:00", 2, "comp_time"), ot("r-b", EMP, "2026-09-07", "19:00", "21:00", 2, "comp_time")]
    fake.db.punch_records = [...work(EMP, "2026-09-07", "09:00", "21:00")]
    await approve("r-a")
    await approve("r-b")
    await settle()
    expect(row(EMP, "2026-09-07").overtime_minutes).toBe(180)
    await expectConsistent3x(["r-a", "r-b"], 3)
    expect(otPay()).toBe(0)
  })
})

describe("Y3 先結算、後核准：核准當下就用打卡重算加班段", () => {
  it("09-07 已結算（打卡 09–20、加班 18–20）後才核准 06:00–07:00 的補休單 → 核准當下 0（標記列），結算後仍 0", async () => {
    fake.db.leave_requests = [ot("r-early", EMP, "2026-09-07", "06:00", "07:00", 1, "comp_time")]
    fake.db.punch_records = [...work(EMP, "2026-09-07", "09:00", "20:00")]
    fake.db.leave_requests[0]!.status = "pending"
    await settle()
    req("r-early").status = "approved"
    await approve("r-early")
    expect(netHours("r-early")).toBe(0)
    expect(ledgerFor("r-early").map((x) => x.note)).toEqual([NO_OT_COMP_MARKER_NOTE])
    await expectConsistent3x(["r-early"], 0)
  })
})

describe("Y4 提早上班的加班：加班段先認在補休單時段內", () => {
  const dayShift = () => {
    fake.db.shifts = [{ id: "s-day", tenant_id: TENANT_ID, name: "日班", start_time: "09:00", end_time: "18:00", break_minutes: 60, break_start: "12:00" }]
    fake.db.schedules = [{ tenant_id: TENANT_ID, employee_id: EMP, work_date: "2026-09-07", shift_id: "s-day" }]
  }

  it("班表 09–18、打卡 07–18、加班單 07–09 選補休 → 補休 2h、現金 0", async () => {
    dayShift()
    fake.db.leave_requests = [ot("r-am", EMP, "2026-09-07", "07:00", "09:00", 2, "comp_time")]
    fake.db.punch_records = [...work(EMP, "2026-09-07", "07:00", "18:00")]
    await approve("r-am")
    await settle()
    expect(row(EMP, "2026-09-07").overtime_minutes).toBe(120)
    expect(flagsOf(row(EMP, "2026-09-07")).otWindows).toEqual([[at("2026-09-07", "07:00"), at("2026-09-07", "09:00")]])
    expect(otPay()).toBe(0)
    await expectConsistent3x(["r-am"], 2)
  })

  it("混合：打卡 07–20、早上 07–09 補休單＋傍晚 18–20 付現單 → 補休 2h、傍晚 2h 付現", async () => {
    dayShift()
    fake.db.leave_requests = [ot("r-am", EMP, "2026-09-07", "07:00", "09:00", 2, "comp_time"), ot("r-pm", EMP, "2026-09-07", "18:00", "20:00", 2, "pay")]
    fake.db.punch_records = [...work(EMP, "2026-09-07", "07:00", "20:00")]
    await approve("r-am")
    await approve("r-pm")
    await settle()
    // 加班 240 分扣晚餐 30 → 210；加班段先認早上補休單 07–09（120），剩 90 分從最晚往前：18:30–20:00
    // → 晚餐 30 分落在付現那段：補休 2h、現金 90 分 × 200 × 1.34 ＝ 402
    expect(row(EMP, "2026-09-07").overtime_minutes).toBe(210)
    expect(flagsOf(row(EMP, "2026-09-07")).compTimeMinutes).toBe(120)
    expect(flagsOf(row(EMP, "2026-09-07")).otWindows).toEqual([
      [at("2026-09-07", "07:00"), at("2026-09-07", "09:00")],
      [at("2026-09-07", "18:30"), at("2026-09-07", "20:00")],
    ])
    expect(otPay()).toBe(402)
    await expectConsistent3x(["r-am", "r-pm"], 2)
  })
})

describe("Z1 完全沒打卡時也要沖回補休", () => {
  const seed = () => {
    fake.db.leave_requests = [ot("r-none", EMP, "2026-09-07", "18:00", "20:00", 2, "comp_time")]
    fake.db.punch_records = []
  }

  it("全租戶結算（別的員工有出勤列、這位沒有）→ 補休帳 0，重算三次不變", async () => {
    seed()
    fake.db.punch_records = [...work(PT, "2026-09-07", "09:00", "13:00")]
    await approve("r-none")
    expect(netHours("r-none")).toBe(2)
    await expectConsistent3x(["r-none"], 0)
  })

  it("帶 employeeId 的結算 → 0", async () => {
    seed()
    await approve("r-none")
    await expectConsistent3x(["r-none"], 0, "2026-09-07", "2026-09-08", EMP)
  })

  it("整個區間都沒有任何出勤列 → 0；已凍結時只回 warning、不動帳", async () => {
    seed()
    await approve("r-none")
    fake.db.attendance_sheets = [{ id: "sh1", tenant_id: TENANT_ID, employee_id: EMP, period: "2026-09", status: "approved" }]
    const frozen = await settle()
    expect(netHours("r-none")).toBe(2)
    expect(frozen.compTimeWarnings).toEqual([{ employeeId: EMP, date: "2026-09-07", requestId: "r-none", reason: "sheet_frozen", deltaHours: -2 }])
    fake.db.attendance_sheets = []
    await expectConsistent3x(["r-none"], 0)
    expect(fake.db.attendance_days ?? []).toHaveLength(0)
  })
})

describe("W1 對帳讀資料分頁（PostgREST max-rows 截斷）", () => {
  it("假 DB 每次只回 1 列：3 張沒打卡的補休單全部沖回；付現單不碰", async () => {
    fake.db.leave_requests = [
      ot("r-n1", EMP, "2026-09-07", "18:00", "20:00", 2, "comp_time"),
      ot("r-n2", EMP, "2026-09-08", "18:00", "20:00", 2, "comp_time"),
      ot("r-n3", EMP, "2026-09-09", "18:00", "20:00", 2, "comp_time"),
      ot("r-pay", EMP, "2026-09-09", "06:00", "07:00", 1, "pay"),
    ]
    fake.db.punch_records = []
    for (const id of ["r-n1", "r-n2", "r-n3", "r-pay"]) await approve(id)
    expect(["r-n1", "r-n2", "r-n3"].map(netHours)).toEqual([2, 2, 2])
    fake.limits.maxRows = 1
    setPageSizeForTests(1)
    await settle("2026-09-07", "2026-09-09", EMP)
    fake.limits.maxRows = null
    setPageSizeForTests()
    expect(["r-n1", "r-n2", "r-n3"].map(netHours)).toEqual([0, 0, 0])
    expect(ledgerFor("r-pay")).toHaveLength(0)
    expect(fake.orFilters.some((f) => String(JSON.stringify(f)).includes("payout.neq.pay"))).toBe(true)
  })
})

describe("W2 月結涵蓋還沒到的日子：事先核准的補休不先沖回", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("09-10 結算整個 9 月 → 09-15 事先核准的補休維持 2h、不發通知；09-16 結算（當天沒打卡）才沖回 0", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(at("2026-09-10", "12:00")))
    fake.db.leave_requests = [ot("r-future", EMP, "2026-09-15", "18:00", "20:00", 2, "comp_time")]
    fake.db.punch_records = [...work(EMP, "2026-09-07", "09:00", "18:00")]
    await approve("r-future")
    expect(netHours("r-future")).toBe(2)
    for (let i = 0; i < 3; i += 1) {
      const res = await settle("2026-09-01", "2026-09-30")
      expect(res.compTimeWarnings ?? []).toEqual([])
      expect(netHours("r-future")).toBe(2)
    }
    expect(fake.db.notifications).toHaveLength(0)
    // 當天（租戶時區）也還沒結算
    vi.setSystemTime(new Date(at("2026-09-15", "20:30")))
    await settle("2026-09-01", "2026-09-30")
    expect(netHours("r-future")).toBe(2)
    // 隔天結算：當天實際沒打卡 → 照規則沖回
    vi.setSystemTime(new Date(at("2026-09-16", "03:00")))
    await expectConsistent3x(["r-future"], 0, "2026-09-01", "2026-09-30")
  })

  it("那天有打卡（09–20、加班 18–20）→ 結算後照規則維持 2h", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(at("2026-09-10", "12:00")))
    fake.db.leave_requests = [ot("r-future", EMP, "2026-09-15", "18:00", "20:00", 2, "comp_time")]
    fake.db.punch_records = []
    await approve("r-future")
    await settle("2026-09-01", "2026-09-30")
    expect(netHours("r-future")).toBe(2)
    fake.db.punch_records = [...work(EMP, "2026-09-15", "09:00", "20:00")]
    vi.setSystemTime(new Date(at("2026-09-16", "03:00")))
    await expectConsistent3x(["r-future"], 2, "2026-09-01", "2026-09-30")
  })
})

describe("核准路徑讀資料分頁（loadWorkSpans／otCompTargetHours）", () => {
  it("假 DB 每次只回 1 列：N2 跨日加班單核准當下就是 2h", async () => {
    fake.db.leave_requests = [
      annual("r-annual", EMP, "2026-09-08", "09:00", "18:00", 8),
      ot("r-ot-x", EMP, "2026-09-07", "18:00", "19:00", 25, "comp_time"),
    ]
    req("r-ot-x").end_at = at("2026-09-08", "19:00")
    await settle()
    expect(flagsOf(row(EMP, "2026-09-08")).ptoWork).toBe(true)
    fake.limits.maxRows = 1
    setPageSizeForTests(1)
    await approve("r-ot-x")
    fake.limits.maxRows = null
    setPageSizeForTests()
    expect(netHours("r-ot-x")).toBe(2)
    await settle()
    expect(netHours("r-ot-x")).toBe(2)
  })
})

describe("結算區間含今天：今天選補休的加班單沒對帳 → 提示（不發站內通知）", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("09-15 白天結算整個 9 月 → compTimeWarnings／warnings 帶一則「今日加班單尚未對帳」，補休維持 2h、沒有通知", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(at("2026-09-15", "12:00")))
    fake.db.leave_requests = [
      ot("r-today", EMP, "2026-09-15", "18:00", "20:00", 2, "comp_time"),
      ot("r-today-2", EMP, "2026-09-15", "20:00", "21:00", 1, "comp_time"),
    ]
    fake.db.punch_records = []
    await approve("r-today")
    await approve("r-today-2")
    const res = await settle("2026-09-01", "2026-09-30")
    expect(res.compTimeWarnings).toEqual([{ employeeId: "", date: "2026-09-15", requestId: "", reason: "today_pending", deltaHours: 0 }])
    expect(res.warnings).toEqual(["今日加班單尚未對帳，請於次日後再定案薪資"])
    expect(netHours("r-today")).toBe(2)
    expect(fake.db.notifications).toHaveLength(0)
    // 區間不含今天 → 不提示
    const past = await settle("2026-09-01", "2026-09-14")
    expect(past.compTimeWarnings ?? []).toEqual([])
    // 付現單不算
    fake.db.leave_requests = [ot("r-today-pay", EMP, "2026-09-15", "18:00", "20:00", 2, "pay")]
    const pay = await settle("2026-09-01", "2026-09-30")
    expect(pay.compTimeWarnings ?? []).toEqual([])
  })
})
