import { describe, it, expect } from "vitest"
import {
  bonusSupplementaryPremium,
  otherIncomeSupplementaryPremium,
  salaryWithholdingFixedRate,
  nonResidentWithholding,
  nhiEmployeePremium,
} from "../tw-tax.js"

describe("二代健保補充保費 — 高額獎金", () => {
  const insured = 40_000 // 門檻 = 4 × 40000 = 160,000

  it("累計未超過 4 倍投保金額 → 0", () => {
    expect(bonusSupplementaryPremium(insured, 0, 100_000)).toBe(0)
    expect(bonusSupplementaryPremium(insured, 100_000, 60_000)).toBe(0) // 累計剛好 160,000
  })

  it("本次跨越門檻 → 只對超過部分計費 (2.11%)", () => {
    // 之前 100,000，本次 100,000 → 累計 200,000，超過門檻 40,000 → 40000*0.0211=844
    expect(bonusSupplementaryPremium(insured, 100_000, 100_000)).toBe(844)
  })

  it("先前已全部超過門檻 → 本次全額計費", () => {
    // 之前 200,000(已超)，本次 50,000 → 全數 50,000 計費 → 1055
    expect(bonusSupplementaryPremium(insured, 200_000, 50_000)).toBe(1055)
  })

  it("零或負獎金 → 0", () => {
    expect(bonusSupplementaryPremium(insured, 0, 0)).toBe(0)
    expect(bonusSupplementaryPremium(insured, 0, -10)).toBe(0)
  })
})

describe("二代健保補充保費 — 其他類所得", () => {
  it("未達單筆門檻 (20,000) → 0", () => {
    expect(otherIncomeSupplementaryPremium(19_999)).toBe(0)
  })
  it("達門檻 → 全額 × 2.11%", () => {
    expect(otherIncomeSupplementaryPremium(20_000)).toBe(422) // 20000*0.0211
    expect(otherIncomeSupplementaryPremium(50_000)).toBe(1055)
  })
})

describe("薪資所得扣繳（定率法）", () => {
  it("未達起扣門檻 → 0", () => {
    expect(salaryWithholdingFixedRate(40_000, { threshold: 88_501 })).toBe(0)
  })
  it("達門檻 → 5% (預設)", () => {
    expect(salaryWithholdingFixedRate(100_000, { threshold: 88_501 })).toBe(5000)
  })
  it("可覆寫費率", () => {
    expect(salaryWithholdingFixedRate(100_000, { rate: 0.06 })).toBe(6000)
  })
})

describe("非居住者扣繳", () => {
  it("薪資預設 18%", () => {
    expect(nonResidentWithholding(100_000)).toBe(18_000)
  })
  it("零/負 → 0", () => {
    expect(nonResidentWithholding(0)).toBe(0)
  })
})

describe("健保費（本人 + 眷屬）", () => {
  const rate = 0.0517
  const share = 0.3

  // 依健保署負擔金額表：每人金額先四捨五入到元，再 ×（1 + 計費眷口）。每人 30000 × 0.0517 × 0.3 = 465.3 → 465。
  it("本人無眷屬 → 465", () => {
    expect(nhiEmployeePremium(30_000, 0, rate, share)).toBe(465)
  })

  it("2 名眷屬 → 465 × 3 = 1395（不是總額取整的 1396）", () => {
    expect(nhiEmployeePremium(30_000, 2, rate, share)).toBe(1395)
  })

  it("眷屬超過 3 口以 3 口封頂 (本人+3 = ×4) → 465 × 4 = 1860", () => {
    expect(nhiEmployeePremium(30_000, 5, rate, share)).toBe(1860)
  })

  // 健保署「全民健康保險保險費負擔金額表」（費率 5.17%、受僱者自付 30%）公告固定值，不用同公式自驗。
  it("負擔金額表：45,800 級 本人＋1 口 = 1,420；＋2 口 = 2,130", () => {
    expect(nhiEmployeePremium(45_800, 1, rate, share)).toBe(1420)
    expect(nhiEmployeePremium(45_800, 2, rate, share)).toBe(2130)
  })

  it("負擔金額表：48,200 級 本人＋3 口 = 2,992", () => {
    expect(nhiEmployeePremium(48_200, 3, rate, share)).toBe(2992)
  })

  it("負擔金額表：40,100 級 本人 622、＋1 口 1,244、＋2 口 1,866、＋3 口 2,488；＋5 口仍 2,488", () => {
    expect([0, 1, 2, 3, 5].map((n) => nhiEmployeePremium(40_100, n, rate, share))).toEqual([622, 1244, 1866, 2488, 2488])
  })
})

import { salaryWithholdingByTable, withholdingTableFor, incomeTaxSettingsOf } from "../tw-tax.js"
describe("薪資所得扣繳稅額表（查表，115/116 年度）", () => {
  it("官方表值核對：無扶養 90,500 以下 0、90,501 起扣 2,020", () => {
    expect(salaryWithholdingByTable(90500, 0, 2027)).toBe(0)
    expect(salaryWithholdingByTable(90501, 0, 2027)).toBe(2020)
    expect(salaryWithholdingByTable(91000, 0, 2027)).toBe(2020)
    expect(salaryWithholdingByTable(91500, 0, 2027)).toBe(2050)
    expect(salaryWithholdingByTable(92000, 0, 2027)).toBe(2070)
    expect(salaryWithholdingByTable(100000, 0, 2027)).toBe(2470)
  })
  it("扶養人數越多起扣越高：100,000 扶養 1 人 2,050、2 人 0", () => {
    expect(salaryWithholdingByTable(100000, 1, 2027)).toBe(2050)
    expect(salaryWithholdingByTable(100000, 2, 2027)).toBe(0)
    expect(salaryWithholdingByTable(99000, 1, 2027)).toBe(0)
    expect(salaryWithholdingByTable(99500, 1, 2027)).toBe(2020)
    expect(salaryWithholdingByTable(99501, 1, 2027)).toBe(2050)
  })
  it("115 與 116 年度金額相同；未公告年度用最新版", () => {
    expect(salaryWithholdingByTable(120000, 0, 2026)).toBe(salaryWithholdingByTable(120000, 0, 2027))
    expect(withholdingTableFor(2028).label).toBe("116年度")
    expect(withholdingTableFor(2027).thresholdNoDependents).toBe(90501)
  })
  it("公司設定預設啟用查表，管理員可關閉", () => {
    expect(incomeTaxSettingsOf(null)).toEqual({ enabled: true, method: "table" })
    expect(incomeTaxSettingsOf({ payroll: { incomeTax: { enabled: false } } }).enabled).toBe(false)
    expect(incomeTaxSettingsOf({ payroll: { incomeTax: { method: "flat5" } } }).method).toBe("flat5")
  })
})

import { computePayslip } from "../payroll-engine.js"
import { parseRuleConfig } from "../rules-schema.js"
import type { AttendanceDay, SalaryStructure } from "../types.js"
describe("月薪所得稅扣繳基礎：請假扣款、遲到早退扣款先減掉（2026-12-28）", () => {
  const rules = parseRuleConfig({
    attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
    overtime: { rules: [{ when: "weekday_ot", multiplier: 1.34 }] },
    night: { window: { from: "22:00", to: "06:00" }, multiplier: 0.2 },
    payroll: { method: "monthly", dailyRegularHours: 8 },
    leave_deduction: { lateEarly: { enabled: true } },
  })
  const day = (over: Partial<AttendanceDay>): AttendanceDay => ({ date: "2026-12-01", workedMinutes: 480, lateMinutes: 0, earlyLeaveMinutes: 0, overtimeMinutes: 0, nightMinutes: 0, dayType: "workday", ...over }) as AttendanceDay
  const unpaid = (hours: number) => day({ workedMinutes: 0, leaves: [{ code: "personal", minutes: hours * 60, deductRate: 1 }] } as Partial<AttendanceDay>)
  const slip = (base: number, days: AttendanceDay[], method: "table" | "flat5" = "table", over: Partial<SalaryStructure> = {}) =>
    computePayslip(days, { method: "monthly", baseSalary: base, ...over } as SalaryStructure, rules, 0, 0, [], { period: "2026-12", incomeTax: { enabled: true, method, dependents: 0 } })
  it("沒請假：基礎＝應發，和以前相同", () => {
    expect(slip(96000, [day({})]).incomeTax).toBe(salaryWithholdingByTable(96000, 0, 2026))
  })
  it("96,000 請事假 2 天（扣 6,400）→ 用 89,600 查表＝0，不再扣 2,270", () => {
    const s = slip(96000, [unpaid(16)])
    expect(s.leaveDeduction).toBe(6400)
    expect(s.gross).toBe(96000)
    expect(salaryWithholdingByTable(96000, 0, 2026)).toBe(2270)
    expect(s.incomeTax ?? 0).toBe(0)
    expect(s.net).toBe(89600)
  })
  it("固定 5%：遲到扣款與勞退自提也先減", () => {
    const s = slip(48000, [day({ lateMinutes: 60 }), unpaid(8)], "flat5", { pensionVoluntaryRate: 0.06 })
    expect(s.lateEarlyDeduction).toBeGreaterThan(0)
    expect(s.incomeTax).toBe(Math.round((s.gross - s.pensionVoluntary - s.leaveDeduction - s.lateEarlyDeduction) * 0.05))
  })
  it("整月沒領到薪水 → 稅 0，不會變負", () => {
    expect(slip(48000, [unpaid(400)], "flat5").incomeTax ?? 0).toBe(0)
  })
})
