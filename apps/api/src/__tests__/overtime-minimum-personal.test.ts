import { describe, expect, it } from "vitest"
import { computeAttendanceDay, parseRuleConfig, resolveOvertimeRounding } from "@hr/rules"
import { asMinimumMinutes, hasAnyEmployeeFeature, normalizeEmployeeFeatures, rulesForEmployee } from "../services/employee-features.js"
import { hourlyOvertimeNote } from "../services/hourly-sheet-layout.js"

const rules = parseRuleConfig({
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "monthly", dailyRegularHours: 8 },
  overtime: {
    rules: [{ when: "weekday_ot", multiplier: 1.34 }],
    rounding: { unitMinutes: 30, mode: "floor", minimumMinutes: 30 },
    mealBreak: null,
  },
  attendance_bonus: { base: 0, tiers: [{ deduct: 0, lateMinutesUpTo: null }] },
})

describe("個人加班最低門檻（features.overtimeMinimumMinutes）", () => {
  it("沒設＝原規則物件（現行行為）", () => {
    const f = normalizeEmployeeFeatures({})
    expect("overtimeMinimumMinutes" in f).toBe(false)
    expect(hasAnyEmployeeFeature(f)).toBe(false)
    expect(rulesForEmployee(f, rules)).toBe(rules)
    expect(rulesForEmployee(null, rules)).toBe(rules)
  })

  it("設 60 → 只換 minimumMinutes，取整單位／方向照公司", () => {
    const f = normalizeEmployeeFeatures({ overtimeMinimumMinutes: 60 })
    expect(hasAnyEmployeeFeature(f)).toBe(true)
    const r = rulesForEmployee(f, rules)
    expect(resolveOvertimeRounding(r)).toEqual({ unitMinutes: 30, mode: "floor", minimumMinutes: 60 })
    expect(resolveOvertimeRounding(rules).minimumMinutes).toBe(30)
    expect(hourlyOvertimeNote(r)).toContain("加班滿60分鐘")
  })

  it("結算：加班 45 分（取整 30）公司規則算 30、個人 60 門檻算 0", () => {
    const pairs = [{ inAt: new Date(2026, 10, 2, 9, 0), outAt: new Date(2026, 10, 2, 18, 45) }]
    const shift = { start: "09:00", end: "18:00", breakMinutes: 60, breakStart: "12:00" }
    const ctx = { date: "2026-11-02", dayType: "workday" as const, regularMinutes: 480 }
    const base = computeAttendanceDay(pairs, shift as never, rules, ctx)
    const personal = computeAttendanceDay(pairs, shift as never, rulesForEmployee(normalizeEmployeeFeatures({ overtimeMinimumMinutes: 60 }), rules), ctx)
    expect(base.overtimeMinutes).toBe(30)
    expect(personal.overtimeMinutes).toBe(0)
  })

  it("asMinimumMinutes：只收 0–480 整數", () => {
    expect([asMinimumMinutes(60), asMinimumMinutes(0), asMinimumMinutes(481), asMinimumMinutes("60"), asMinimumMinutes(1.5), asMinimumMinutes(null)]).toEqual([60, 0, null, null, null, null])
  })
})
