import { describe, expect, it } from "vitest"
import { computePayslip, parseRuleConfig, type AttendanceDay } from "@hr/rules"
import { applyNightPolicy, earlyMorningMinutesOfPairs, hasAnyEmployeeFeature, normalizeEmployeeFeatures } from "../services/employee-features.js"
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

describe("凌晨 00–06 全額 ×2（個人開關 earlyMorningDouble）", () => {
  it("預設關：normalize 不帶鍵、applyNightPolicy 原樣回傳（＝現行行為）", () => {
    const f = normalizeEmployeeFeatures({})
    expect("earlyMorningDouble" in f).toBe(false)
    expect(hasAnyEmployeeFeature(f)).toBe(false)
    const days = [day({ earlyMorningMinutes: 60 })]
    const out = applyNightPolicy(f, days, rules)
    expect(out.days).toBe(days)
    expect(out.rules).toBe(rules)
  })

  it("開了：凌晨那段從加班分段拿掉、改 ×2，不另加夜間加給", () => {
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true })
    expect(hasAnyEmployeeFeature(f)).toBe(true)
    const out = applyNightPolicy(f, [day({ earlyMorningMinutes: 60 })], rules)
    expect(out.days[0]).toMatchObject({ overtimeMinutes: 180, workedMinutes: 660 })
    // (120 − 60) × 1.34 + 60 × 2
    expect(out.days[0].nightMinutes).toBeCloseTo(60 * 1.34 + 120)
    expect(out.rules.night.multiplier).toBe(1)
    const salary = { method: "hourly" as const, hourlyWage: 200 }
    const before = computePayslip([day()], salary, rules)
    const after = computePayslip(out.days, salary, out.rules)
    // 本俸不變（正常工時 = 工時 − 加班 不變）
    expect(after.base).toBe(before.base)
    // 加班：2h×1.34 + 1h×1.67（原本 2h×1.34 + 2h×1.67）
    expect(after.overtimePay).toBe(Math.round(200 * (2 * 1.34 + 1.67)))
    expect(after.nightPay).toBe(Math.round(200 * (1 * 1.34 + 1 * 2)))
  })

  it("凌晨分鐘超過加班分鐘只換加班那段；假日／特休出勤／轉補休不換", () => {
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true })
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
    // 沒換的日子夜間分鐘照原倍率（加權）
    expect(out.days[1].nightMinutes).toBeCloseTo(120 * 1.34)
  })

  it("同時開不計夜間加給：凌晨仍 ×2、其他夜間分鐘 0", () => {
    const f = normalizeEmployeeFeatures({ earlyMorningDouble: true, noNightPremium: true })
    const out = applyNightPolicy(f, [day({ earlyMorningMinutes: 60 })], rules)
    expect(out.days[0].nightMinutes).toBe(120)
  })

  it("earlyMorningMinutesOfPairs：跨午夜算上班那天、當天凌晨也算", () => {
    const d = (h: number, m = 0, add = 0) => new Date(2026, 10, 2 + add, h, m)
    expect(earlyMorningMinutesOfPairs([{ inAt: d(9), outAt: d(18) }], "2026-11-02")).toBe(0)
    expect(earlyMorningMinutesOfPairs([{ inAt: d(18), outAt: d(2, 30, 1) }], "2026-11-02")).toBe(150)
    expect(earlyMorningMinutesOfPairs([{ inAt: d(4), outAt: d(13) }], "2026-11-02")).toBe(120)
  })

  it("dayFlagsOf 讀 anomaly.flags.earlyMorningMinutes", () => {
    expect(dayFlagsOf({ flags: { earlyMorningMinutes: 90 } }).earlyMorningMinutes).toBe(90)
    expect(dayFlagsOf({ flags: {} }).earlyMorningMinutes).toBeUndefined()
  })
})
