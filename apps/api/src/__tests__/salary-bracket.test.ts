import { describe, it, expect } from "vitest"
import { bracketFor, insuredBaseFor, parseRuleConfig, resolveInsuranceBrackets } from "@hr/rules"

/**
 * 投保級距的基本算術（純函式）：向上取級距、依生效日選版、投保基數。
 * 法定級距與留空／0／申報值的規則見 packages/rules statutory-insurance.test.ts；PUT /salary 見 statutory-insurance.test.ts。
 *
 * 級距數字取自勞保投保薪資分級表的中段（28,590／30,300／31,800／33,300），
 * 只當測試資料用，不是正式租戶的設定值。
 */

const LABOR = [28590, 30300, 31800, 33300]
const HEALTH = [28800, 30300, 31800, 33300]

const rules2025 = { effectiveFrom: "2025-01-01", labor: [26400, 27600, 28800], health: [26400, 27600, 28800] }
const rules2026 = { effectiveFrom: "2026-01-01", labor: LABOR, health: HEALTH }

/** 最小可解析的規則骨架（attendance_bonus／overtime／night／payroll 都是必填）。 */
const baseConfig = {
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: { rules: [{ when: "weekday_ot", multiplier: 1.34 }] },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "monthly" },
}

function configWithBrackets(sets: Array<{ effectiveFrom: string; labor: number[]; health: number[] }>) {
  return parseRuleConfig({
    ...baseConfig,
    insurance: {
      labor: { rate: 0.125, employeeShare: 0.2 },
      health: { rate: 0.0517, employeeShare: 0.3 },
      brackets: sets,
    },
  })
}

describe("bracketFor — 金額 → 級距", () => {
  it("剛好落在級距 → 該級；多 1 元 → 下一級；低於最低取最低、超過最高取最高；空清單 null", () => {
    expect(bracketFor(30300, LABOR)).toBe(30300)
    expect(bracketFor(30301, LABOR)).toBe(31800)
    expect(bracketFor(1, LABOR)).toBe(28590)
    expect(bracketFor(1, HEALTH)).toBe(28800)
    expect(bracketFor(999999, LABOR)).toBe(33300)
    expect(bracketFor(30000, [])).toBeNull()
  })
})

describe("resolveInsuranceBrackets — 依生效日選版", () => {
  const parsed = configWithBrackets([rules2026, rules2025]) // 故意亂序

  it("2026-09-23 用 2026 版 → 30,301 選 31,800", () => {
    const set = resolveInsuranceBrackets(parsed, "2026-09-23")!
    expect(set.effectiveFrom).toBe("2026-01-01")
    expect(bracketFor(30301, set.labor)).toBe(31800)
  })

  it("2025-06-01 用 2025 版 → 同一個基數選到不同級距（28,800）", () => {
    const set = resolveInsuranceBrackets(parsed, "2025-06-01")!
    expect(set.effectiveFrom).toBe("2025-01-01")
    expect(bracketFor(30301, set.labor)).toBe(28800) // 舊表最高只到 28,800
  })

  it("早於全部生效日 → null（不自動選）；完全沒設 brackets 也是 null", () => {
    expect(resolveInsuranceBrackets(parsed, "2024-12-31")).toBeNull()
    const noBrackets = parseRuleConfig({
      ...baseConfig,
      insurance: { labor: { rate: 0.125, employeeShare: 0.2 }, health: { rate: 0.0517, employeeShare: 0.3 } },
    })
    expect(resolveInsuranceBrackets(noBrackets, "2026-09-23")).toBeNull()
  })
})

describe("insuredBaseFor — 投保基數", () => {
  it("月薪制＝本薪", () => {
    expect(insuredBaseFor({ method: "monthly", baseSalary: 42000 })).toBe(42000)
    expect(insuredBaseFor({ method: "by_attendance_days", baseSalary: 36000 })).toBe(36000)
  })

  it("時薪制＝時薪 × 每週約定時數 × 52 ÷ 12（200×35×52/12 ＝ 30,333 → 級距 31,800）", () => {
    const base = insuredBaseFor({ method: "hourly", hourlyWage: 200, agreedHoursPerWeek: 35 })
    expect(base).toBe(30333)
    expect(bracketFor(base!, LABOR)).toBe(31800)
  })

  it("資料不足 → null（不自動選：時薪制缺每週時數、月薪制沒有本薪）", () => {
    expect(insuredBaseFor({ method: "hourly", hourlyWage: 200, agreedHoursPerWeek: null })).toBeNull()
    expect(insuredBaseFor({ method: "hourly", hourlyWage: 0, agreedHoursPerWeek: 35 })).toBeNull()
    expect(insuredBaseFor({ method: "monthly", baseSalary: null })).toBeNull()
    expect(insuredBaseFor({ method: "monthly", baseSalary: 0 })).toBeNull()
  })
})
