import { describe, it, expect } from "vitest"
import { computePayslip, parseRuleConfig, type AttendanceDay, type DayType, type RuleConfig } from "@hr/rules"
import { DEFAULT_RULE_CONFIG, LEGACY_RULE_CONFIG_2026_09 } from "../lib/default-rule-config.js"
import { otPayByTierFromDays, otPayByTierFromSegments, sheetOvertimeTiers } from "../services/attendance-sheets.js"
import { toAttendanceDay, type AttendanceDayRow } from "../services/payroll-inputs.js"
import { statementDayContent } from "../lib/statements/attendance-statement.js"
import { attendanceOtHours } from "../lib/statements/payslip-statement.js"
import type { SheetDayView, SheetView } from "../services/attendance-sheet-types.js"

/**
 * 月表加班分欄 ＝ 薪資引擎實際選中的計價段（2026-12-10）。
 * 例假／國定假日「取高者」選中休息日／平日分段時，三欄照那條規則與實際分鐘切；
 * 平日／休息日照該日規則逐日累進切，與 computePayslip 的 overtimeSegments 一一對應。
 * 全部假資料（月薪 50,000 → 時薪 208.33）。
 */

const SALARY = { method: "monthly" as const, baseSalary: 50000 }
const HOURLY = 50000 / 240

const DATE: Record<DayType, string> = {
  workday: "2026-11-03",
  rest_day: "2026-11-07",
  regular_leave: "2026-11-08",
  fixed_holiday: "2026-10-10",
}

function adRow(dayType: DayType, workedMinutes: number, overtimeMinutes: number, anomaly?: unknown): AttendanceDayRow {
  return {
    employee_id: "emp-fake",
    work_date: DATE[dayType],
    worked_minutes: workedMinutes,
    late_minutes: 0,
    overtime_minutes: overtimeMinutes,
    night_minutes: 0,
    day_type: dayType,
    ...(anomaly ? { anomaly } : {}),
  }
}

/** 與薪資執行同一條路：attendance_days 列 → toAttendanceDay → computePayslip。 */
function enginePay(row: AttendanceDayRow, rules: RuleConfig) {
  const day: AttendanceDay = toAttendanceDay(row, new Map())
  return computePayslip([day], SALARY, rules)
}

const withOvertime = (rules: RuleConfig, patch: Partial<RuleConfig["overtime"]>): RuleConfig =>
  parseRuleConfig({ ...rules, overtime: { ...rules.overtime, ...patch } })

describe("例假出勤：取高者選中休息日分段", () => {
  // 週日（例假）實做 5.5h（330 分；照分鐘、未勾晚餐）→ 結算加班分鐘套法定保底 480。
  const row = adRow("regular_leave", 330, 480)

  it("分欄 2h／3.5h、標「依休息日分段計價」", () => {
    const out = sheetOvertimeTiers(480, "regular_leave", DEFAULT_RULE_CONFIG, row)
    expect(out).toEqual({
      tier1: 120,
      tier2: 210,
      tier3: 0,
      pricing: { basis: "alternative", label: "依休息日分段計價" },
    })
  })

  it("引擎金額 = 2h×1.334 + 3.5h×1.666667（1,771.11），高於法定 8h×1（1,666.67）；分段時數與分欄一致", () => {
    const slip = enginePay(row, DEFAULT_RULE_CONFIG)
    expect(slip.overtimePay).toBe(1771.11)
    expect(slip.overtimePay).toBe(Math.round(HOURLY * (2 * 1.334 + 3.5 * 1.666667) * 100) / 100)
    expect(slip.overtimePay).toBeGreaterThan(Math.round(HOURLY * 8 * 100) / 100)
    expect(slip.overtimeSegments.map((s) => [s.multiplier, s.hours])).toEqual([
      [1.334, 2],
      [1.666667, 3.5],
    ])
  })

  it("沒有出勤列（不進引擎）→ 退回法定規則切法、不標說明", () => {
    expect(sheetOvertimeTiers(480, "regular_leave", DEFAULT_RULE_CONFIG, undefined)).toEqual({ tier1: 480, tier2: 0, tier3: 0 })
  })
})

describe("例假出勤：取高者選中法定（給一日工資）", () => {
  it("例假實做 4h：休息日 2h×1.334＋2h×1.666667 < 8h×1 → 維持 8h 一欄、標「例假：給一日工資」", () => {
    const row = adRow("regular_leave", 240, 480)
    expect(sheetOvertimeTiers(480, "regular_leave", DEFAULT_RULE_CONFIG, row)).toEqual({
      tier1: 480,
      tier2: 0,
      tier3: 0,
      pricing: { basis: "statutory", label: "例假：給一日工資" },
    })
    const slip = enginePay(row, DEFAULT_RULE_CONFIG)
    expect(slip.overtimePay).toBe(Math.round(HOURLY * 8 * 100) / 100)
    expect(slip.overtimeSegments.map((s) => [s.multiplier, s.hours])).toEqual([[1, 8]])
  })

  it("regularLeavePay='statutory'（沒有取高者比較）→ 照法定切、不標說明", () => {
    const rules = withOvertime(DEFAULT_RULE_CONFIG, { regularLeavePay: "statutory" })
    const row = adRow("regular_leave", 330, 480)
    expect(sheetOvertimeTiers(480, "regular_leave", rules, row)).toEqual({ tier1: 480, tier2: 0, tier3: 0 })
    expect(enginePay(row, rules).overtimeSegments.map((s) => [s.multiplier, s.hours])).toEqual([[1, 8]])
  })

  it("例假 10h（法定保底 8h 之外 2h）且休息日分段較高 → 2h／6h／2h（休息日第三段 ×2.666667）", () => {
    const row = adRow("regular_leave", 600, 600)
    expect(sheetOvertimeTiers(600, "regular_leave", DEFAULT_RULE_CONFIG, row)).toEqual({
      tier1: 120,
      tier2: 360,
      tier3: 120,
      pricing: { basis: "alternative", label: "依休息日分段計價" },
    })
    expect(enginePay(row, DEFAULT_RULE_CONFIG).overtimeSegments.map((s) => [s.multiplier, s.hours])).toEqual([
      [1.334, 2],
      [1.666667, 6],
      [2.666667, 2],
    ])
  })
})

describe("國定假日 fixedHolidayPay='max_weekday'", () => {
  const rules = withOvertime(DEFAULT_RULE_CONFIG, { fixedHolidayPay: "max_weekday" })
  it("國定假日實做 7h：平日分段 2h×1.334＋5h×1.666667 > 8h×1 → 2h／5h、標「依平日加班分段計價」", () => {
    const row = adRow("fixed_holiday", 420, 480)
    expect(sheetOvertimeTiers(480, "fixed_holiday", rules, row)).toEqual({
      tier1: 120,
      tier2: 300,
      tier3: 0,
      pricing: { basis: "alternative", label: "依平日加班分段計價" },
    })
    expect(enginePay(row, rules).overtimeSegments.map((s) => [s.multiplier, s.hours])).toEqual([
      [1.334, 2],
      [1.666667, 5],
    ])
  })
  it("國定假日實做 3h → 法定較高，標「國定假日：給一日工資」", () => {
    const row = adRow("fixed_holiday", 180, 480)
    expect(sheetOvertimeTiers(480, "fixed_holiday", rules, row)).toEqual({
      tier1: 480,
      tier2: 0,
      tier3: 0,
      pricing: { basis: "statutory", label: "國定假日：給一日工資" },
    })
  })
})

describe("平日／休息日：分欄與引擎逐日累進切段一致", () => {
  for (const rules of [DEFAULT_RULE_CONFIG, LEGACY_RULE_CONFIG_2026_09]) {
    const tag = rules === DEFAULT_RULE_CONFIG ? "新預設" : "舊預設"
    it(`${tag} 平日加班 3.5h → 超過 2h 的 1.5h 進「超過2」欄；引擎 2h×1.334＋1.5h×1.666667`, () => {
      const row = adRow("workday", 480 + 210, 210)
      const out = sheetOvertimeTiers(210, "workday", rules, row)
      expect(out).toEqual({ tier1: 120, tier2: 90, tier3: 0 })
      expect(enginePay(row, rules).overtimeSegments.map((s) => [s.multiplier, s.hours])).toEqual([
        [1.334, 2],
        [1.666667, 1.5],
      ])
    })
    it(`${tag} 休息日 9h → 2h／6h／1h；引擎同樣三段`, () => {
      const row = adRow("rest_day", 540, 540)
      const out = sheetOvertimeTiers(540, "rest_day", rules, row)
      expect(out).toEqual({ tier1: 120, tier2: 360, tier3: 60 })
      expect(enginePay(row, rules).overtimeSegments.map((s) => [s.multiplier, s.hours])).toEqual([
        [1.334, 2],
        [1.666667, 6],
        [2.666667, 1],
      ])
    })
  }

  it("逐日累進：同月兩天平日各 3h，每天都在第 2 小時切段（不是當月累計）", () => {
    const rows = [adRow("workday", 660, 180), { ...adRow("workday", 660, 180), work_date: "2026-11-04" }]
    const sheet = rows.map((r) => sheetOvertimeTiers(180, "workday", DEFAULT_RULE_CONFIG, r))
    expect(sheet).toEqual([
      { tier1: 120, tier2: 60, tier3: 0 },
      { tier1: 120, tier2: 60, tier3: 0 },
    ])
    const slip = computePayslip(rows.map((r) => toAttendanceDay(r, new Map())), SALARY, DEFAULT_RULE_CONFIG)
    expect(slip.overtimeSegments.map((s) => [s.multiplier, s.hours])).toEqual([
      [1.334, 4],
      [1.666667, 2],
    ])
  })
})

describe("列印／匯出帶出計價說明", () => {
  const dayView = (overtime: Partial<SheetDayView["overtime"]>): SheetDayView => ({
    date: DATE.regular_leave,
    weekday: 0,
    dayType: "regular_leave",
    firstIn: null,
    lastOut: null,
    workedMinutes: 330,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    outingMinutes: 0,
    leaveMinutes: 0,
    leaveSummary: null,
    wfh: false,
    overtime: { computed: 480, override: null, overrideReason: null, effective: 480, tier1: 0, tier2: 0, tier3: 0, beyondCap: 0, ...overtime },
    content: null,
    outingNote: null,
    projectId: null,
    projectName: null,
    note: null,
    anomalyAck: null,
    anomalies: [],
  })

  it("出勤表「內容」欄帶「依休息日分段計價」", () => {
    const day = dayView({ tier1: 120, tier2: 210, pricing: { basis: "alternative", label: "依休息日分段計價" } })
    expect(statementDayContent({ label: "", day } as never)).toBe("依休息日分段計價")
  })

  it("薪資明細（無分段金額時）：例假選中休息日分段 → 時數歸到 ×1.334／×1.666667 兩列，不算「加發一日」", () => {
    const view = { days: [dayView({ tier1: 120, tier2: 210, pricing: { basis: "alternative", label: "依休息日分段計價" } })] } as unknown as SheetView
    expect(attendanceOtHours(view).regular).toEqual([0, 2, 3.5])
    const statutory = { days: [dayView({ tier1: 480, pricing: { basis: "statutory", label: "例假：給一日工資" } })] } as unknown as SheetView
    expect(attendanceOtHours(statutory).regular).toEqual([8, 0, 0])
  })
})

describe("三級加班費（otPayByTierFromDays）：依時數段位分格，三格加總 = 加班費", () => {
  const tiersOf = (rows: AttendanceDayRow[], rules: RuleConfig, salary: { method: "monthly"; baseSalary: number } = SALARY) => {
    const days = rows.map((r) => toAttendanceDay(r, new Map()))
    const slip = computePayslip(days, salary, rules)
    const out = otPayByTierFromDays(days, rules, slip.overtimeHourlyBase ?? slip.hourlyWage, slip.overtimePay)
    return { slip, out, sum: Math.round((out.tier1 + out.tier2 + out.tier3) * 100) / 100 }
  }

  it("例假 5.5h 選中休息日分段 → ≤2h 格 2h×1.334、3-8h 格 3.5h×1.666667（舊的倍率反推會錯放到 3-8h／9-12h）", () => {
    const { slip, out, sum } = tiersOf([adRow("regular_leave", 330, 480)], DEFAULT_RULE_CONFIG)
    expect(out).toEqual({
      tier1: Math.round(HOURLY * 2 * 1.334 * 100) / 100,
      tier2: Math.round(HOURLY * 3.5 * 1.666667 * 100) / 100,
      tier3: 0,
    })
    expect(sum).toBe(slip.overtimePay)
    expect(sum).toBe(1771.11)
    // 舊算法：×1.334 對到例假規則的第 2 段（9–10h）→ 歸錯格。
    const old = otPayByTierFromSegments(slip.overtimeSegments, DEFAULT_RULE_CONFIG)
    expect(old.tier1).toBe(0)
  })

  it("例假法定（regularLeavePay='statutory'）10h → 8h×1 在第一格、9–10h ×1.334 在第二格", () => {
    const rules = withOvertime(DEFAULT_RULE_CONFIG, { regularLeavePay: "statutory" })
    const { slip, out, sum } = tiersOf([adRow("regular_leave", 600, 600)], rules)
    expect(out).toEqual({
      tier1: Math.round(HOURLY * 8 * 100) / 100,
      tier2: Math.round(HOURLY * 2 * 1.334 * 100) / 100,
      tier3: 0,
    })
    expect(sum).toBe(slip.overtimePay)
  })

  it("整月混合（平日、休息日、例假兩種、國定假日、補休）：三格加總 = computePayslip 加班費，尾差在最後一格", () => {
    const rows: AttendanceDayRow[] = [
      { ...adRow("workday", 690, 210), work_date: "2026-11-03" },
      { ...adRow("workday", 617, 137), work_date: "2026-11-04" },
      { ...adRow("rest_day", 540, 540), work_date: "2026-11-07" },
      { ...adRow("regular_leave", 330, 480), work_date: "2026-11-08" },
      { ...adRow("regular_leave", 240, 480), work_date: "2026-11-15" },
      { ...adRow("rest_day", 300, 300, { flags: { compTimeMinutes: 90 } }), work_date: "2026-11-14" },
      adRow("fixed_holiday", 420, 480),
    ]
    for (const rules of [DEFAULT_RULE_CONFIG, LEGACY_RULE_CONFIG_2026_09, withOvertime(DEFAULT_RULE_CONFIG, { fixedHolidayPay: "max_weekday" })]) {
      for (const baseSalary of [50000, 33333, 47123]) {
        const { slip, out, sum } = tiersOf(rows, rules, { method: "monthly", baseSalary })
        expect(sum).toBe(slip.overtimePay)
        expect(out.tier1).toBeGreaterThan(0)
      }
    }
  })

  it("尾差：三格各自四捨五入加起來差一分時，差額補進最後一格", () => {
    // 三天各 1 分鐘平日加班 ×1.334、時薪 208.333… → 每天 4.6297 元；三格只有第一格，四捨五入 13.89 vs 總額 13.89。
    // 直接構造：總額比三格四捨五入和多 0.01 → 補進 tier3。
    const days = [toAttendanceDay(adRow("workday", 481, 1), new Map())]
    const out = otPayByTierFromDays(days, DEFAULT_RULE_CONFIG, HOURLY, 4.64)
    expect(out.tier1).toBe(4.63)
    expect(out.tier3).toBe(0.01)
    expect(Math.round((out.tier1 + out.tier2 + out.tier3) * 100) / 100).toBe(4.64)
  })
})
