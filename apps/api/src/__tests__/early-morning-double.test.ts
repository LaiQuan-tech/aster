import { describe, expect, it } from "vitest"
import { computePayslip, parseRuleConfig, type AttendanceDay } from "@hr/rules"
import {
  applyNightPolicy,
  earlyMorningDoubledMinutes,
  earlyMorningMinutesOfPairs,
  earlyMorningOvertimeMinutesOfPairs,
  fixedBreakWindowOf,
  hasAnyEmployeeFeature,
  normalizeEmployeeFeatures,
} from "../services/employee-features.js"
import { dayFlagsOf } from "../services/day-flags.js"

const rules = parseRuleConfig({
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "hourly", dailyRegularHours: 8, hourlyWageDivisor: 240 },
  overtime: {
    rules: [{ when: "weekday_ot", multiplier: 1.34, tiers: [{ uptoHours: 2, multiplier: 1.34 }, { multiplier: 1.67 }] }],
  },
  attendance_bonus: { base: 0, tiers: [{ deduct: 0, lateMinutesUpTo: null }] },
})

const day = (over: Partial<AttendanceDay> & { earlyMorningMinutes?: number } = {}) => ({
  date: "2026-11-02",
  workedMinutes: 720,
  lateMinutes: 0,
  overtimeMinutes: 240,
  nightMinutes: 120,
  dayType: "workday" as const,
  ...over,
})

describe("凌晨加班至少 2 倍（個人開關 earlyMorningDouble）", () => {
  it("預設關：normalize 不帶鍵、applyNightPolicy 原樣回傳（＝現行行為）", () => {
    const f = normalizeEmployeeFeatures({})
    expect("earlyMorningDouble" in f).toBe(false)
    expect(hasAnyEmployeeFeature(f)).toBe(false)
    const days = [day({ earlyMorningMinutes: 60 })]
    const out = applyNightPolicy(f, days, rules)
    expect(out.days).toBe(days)
    expect(out.rules).toBe(rules)
  })

  it("取高者（B2）：原加班倍率＋夜間加給（1.67＋1.34）比 ×2 高 → 不換，金額與沒開相同", () => {
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true })
    expect(hasAnyEmployeeFeature(f)).toBe(true)
    const salary = { method: "hourly" as const, hourlyWage: 200 }
    const off = computePayslip([day({ earlyMorningMinutes: 60 })], salary, rules)
    const out = applyNightPolicy(f, [day({ earlyMorningMinutes: 60 })], rules)
    expect(earlyMorningDoubledMinutes(f, day({ earlyMorningMinutes: 60 }), rules)).toBe(0)
    const on = computePayslip(out.days, salary, out.rules)
    expect(on.overtimePay + on.nightPay).toBeCloseTo(off.overtimePay + off.nightPay, 6)
  })

  it("取高者：加班倍率＋夜間加給低於 2（夜間 0.2）→ 換成 ×2，凌晨那段從加班分段拿掉、不另加夜間加給", () => {
    const low = parseRuleConfig({ ...rules, night: { ...rules.night, multiplier: 0.2 } })
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true })
    const out = applyNightPolicy(f, [day({ earlyMorningMinutes: 60 })], low)
    expect(out.days[0]).toMatchObject({ overtimeMinutes: 180, workedMinutes: 660 })
    // (120 − 60) × 0.2 + 60 × 2
    expect(out.days[0].nightMinutes).toBeCloseTo(60 * 0.2 + 120)
    expect(out.rules.night.multiplier).toBe(1)
    const salary = { method: "hourly" as const, hourlyWage: 200 }
    const before = computePayslip([day()], salary, low)
    const after = computePayslip(out.days, salary, out.rules)
    expect(after.base).toBe(before.base)
    expect(after.overtimePay).toBe(Math.round(200 * (2 * 1.34 + 1.67)))
    expect(after.overtimePay + after.nightPay).toBeGreaterThan(before.overtimePay + before.nightPay)
  })

  it("開了絕不比沒開少領：各種凌晨分鐘／加班分鐘／夜間倍率組合", () => {
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true })
    const salary = { method: "hourly" as const, hourlyWage: 200 }
    for (const nightM of [0, 0.2, 0.5, 1, 1.34]) {
      const r = parseRuleConfig({ ...rules, night: { ...rules.night, multiplier: nightM } })
      for (const ot of [30, 60, 120, 180, 300]) {
        for (const early of [0, 30, 60, 120, 400]) {
          const d = day({ overtimeMinutes: ot, earlyMorningMinutes: early, nightMinutes: Math.max(early, 60) })
          const off = computePayslip([d], salary, r)
          const p = applyNightPolicy(f, [d], r)
          const on = computePayslip(p.days, salary, p.rules)
          expect(on.overtimePay + on.nightPay + on.base).toBeGreaterThanOrEqual(off.overtimePay + off.nightPay + off.base - 1)
        }
      }
    }
  })

  it("凌晨分鐘超過加班分鐘只換加班那段；假日／特休出勤／轉補休不換（不計夜間加給時基準＝加班倍率本身）", () => {
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true, noNightPremium: true })
    const out = applyNightPolicy(
      f,
      [
        day({ earlyMorningMinutes: 300, overtimeMinutes: 60 }),
        day({ earlyMorningMinutes: 60, dayType: "rest_day" }),
        day({ earlyMorningMinutes: 60, ptoWork: true }),
        day({ earlyMorningMinutes: 60, compTimeMinutes: 60 }),
      ],
      rules,
    )
    expect(out.days[0].overtimeMinutes).toBe(0)
    expect(out.days.slice(1).map((d) => d.overtimeMinutes)).toEqual([240, 240, 240])
    // 不計夜間加給：沒換的日子夜間 0
    expect(out.days[1].nightMinutes).toBe(0)
  })

  it("同時開不計夜間加給：1.67 < 2 → 凌晨 ×2、其他夜間分鐘 0", () => {
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true, noNightPremium: true })
    const out = applyNightPolicy(f, [day({ earlyMorningMinutes: 60 })], rules)
    expect(out.days[0].nightMinutes).toBe(120)
  })

  it("超額另計：先從凌晨段扣掉超額，剩下的才 ×2", () => {
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true, noNightPremium: true })
    // 加班 240（留 180、超額 60），凌晨 90 → 留在薪資單的凌晨 30
    expect(earlyMorningDoubledMinutes(f, day({ overtimeMinutes: 180, overtimeBeyondCapMinutes: 60, earlyMorningMinutes: 90 }), rules)).toBe(30)
    expect(earlyMorningDoubledMinutes(f, day({ overtimeMinutes: 180, overtimeBeyondCapMinutes: 60, earlyMorningMinutes: 50 }), rules)).toBe(0)
  })

  it("earlyMorningMinutesOfPairs：逐段打卡、跨午夜算上班那天、當天凌晨也算", () => {
    const d = (h: number, m = 0, add = 0) => new Date(2026, 10, 2 + add, h, m)
    expect(earlyMorningMinutesOfPairs([{ inAt: d(9), outAt: d(18) }], "2026-11-02")).toBe(0)
    expect(earlyMorningMinutesOfPairs([{ inAt: d(18), outAt: d(2, 30, 1) }], "2026-11-02")).toBe(150)
    expect(earlyMorningMinutesOfPairs([{ inAt: d(4), outAt: d(13) }], "2026-11-02")).toBe(120)
    // 兩段之間的空檔不算
    expect(earlyMorningMinutesOfPairs([{ inAt: d(22), outAt: d(1, 0, 1) }, { inAt: d(3, 0, 1), outAt: d(4, 0, 1) }], "2026-11-02")).toBe(120)
  })

  it("B3：加班那一段＝從下班往前推（扣休息）∩ 00–06", () => {
    const d = (h: number, m = 0, add = 0) => new Date(2026, 10, 2 + add, h, m)
    // 04:00–13:00、加班 60 → 加班段 12–13 → 0
    expect(earlyMorningOvertimeMinutesOfPairs([{ inAt: d(4), outAt: d(13) }], "2026-11-02", 60)).toBe(0)
    // 22:00–07:00、加班 60 → 06–07 → 0
    expect(earlyMorningOvertimeMinutesOfPairs([{ inAt: d(22), outAt: d(7, 0, 1) }], "2026-11-02", 60)).toBe(0)
    // 18:00–03:00、加班 60 → 02–03 → 60
    expect(earlyMorningOvertimeMinutesOfPairs([{ inAt: d(18), outAt: d(3, 0, 1) }], "2026-11-02", 60)).toBe(60)
    // 加班 180 → 00–03 → 180；加班 240 → 23–03 → 180
    expect(earlyMorningOvertimeMinutesOfPairs([{ inAt: d(18), outAt: d(3, 0, 1) }], "2026-11-02", 240)).toBe(180)
    // 休息窗（01:00–02:00）不算加班段：加班 120 → 00:00–01:00 ＋ 02:00–03:00 → 120；23:00–03:00 扣休息 → 加班 180 中凌晨 120
    const brk = fixedBreakWindowOf({ start: "18:00", breakStart: "01:00", breakMinutes: 60 }, "2026-11-02")
    expect(earlyMorningOvertimeMinutesOfPairs([{ inAt: d(18), outAt: d(3, 0, 1) }], "2026-11-02", 180, brk)).toBe(120)
    // 沒加班 → 0
    expect(earlyMorningOvertimeMinutesOfPairs([{ inAt: d(18), outAt: d(3, 0, 1) }], "2026-11-02", 0)).toBe(0)
  })

  it("dayFlagsOf 讀 anomaly.flags.earlyMorningMinutes", () => {
    expect(dayFlagsOf({ flags: { earlyMorningMinutes: 90 } }).earlyMorningMinutes).toBe(90)
    expect(dayFlagsOf({ flags: {} }).earlyMorningMinutes).toBeUndefined()
  })
})

describe("B1：凌晨加班至少 2 倍＋超額另計（settle_separately）", () => {
  it("薪資單（扣超額）＋另計金額＝不扣超額時的加班費＋夜間加給，另計不是 0", async () => {
    const { beyondCapSettlementAmount } = await import("../services/attendance-sheets.js")
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true, noNightPremium: true })
    const salary = { method: "hourly" as const, hourlyWage: 200 }
    // 18:00–04:00：加班 240（凌晨段 240 分中 00–04 ＝ 240），月超額 120 → 薪資單留 120、全在凌晨
    const uncapped = [day({ overtimeMinutes: 240, earlyMorningMinutes: 240, nightMinutes: 360 })]
    const capped = [day({ overtimeMinutes: 120, overtimeBeyondCapMinutes: 120, earlyMorningMinutes: 240, nightMinutes: 360 })]
    const r = beyondCapSettlementAmount({ salary, rules, features: f }, capped, uncapped)
    expect(r.amount).not.toBeNull()
    expect(r.amount!).toBeGreaterThan(0)
    const pay = (days: typeof capped) => {
      const p = applyNightPolicy(f, days, rules)
      const s = computePayslip(p.days, salary, p.rules)
      return s.overtimePay + s.nightPay
    }
    expect(pay(capped) + r.amount!).toBeCloseTo(pay(uncapped), 1)
  })
})
