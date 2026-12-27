import { describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB（toMoney 所在模組會在 import 時建 client）。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import ExcelJS from "exceljs"
import { applyOvertimePipeline, computePayslip, parseRuleConfig, type AttendanceDay, type RuleConfig, type SalaryStructure } from "@hr/rules"
import { buildPayslipStatementGrid, earningRows } from "../lib/statements/payslip-statement.js"
import { buildHourlyAttendanceStatementGrid } from "../lib/statements/hourly-attendance-statement.js"
import { moneyFromPreview } from "../lib/statements/preview-money.js"
import type { StatementGrid } from "../lib/statements/grid.js"
import { buildAttendanceWorkbook } from "../lib/xlsx/attendance-sheet.js"
import { moneyFromBreakdown } from "../services/employee-statements.js"
import { renderPayslipText } from "../services/payslip-html.js"
import { toMoney } from "../services/attendance-sheets.js"
import type { SheetView } from "../services/attendance-sheet-types.js"
import { fakeSheetView, fakeStatementData } from "./fixtures/statement-fixture.js"

/**
 * 時薪制給薪假工資（hourlyLeavePay，含「特休日出勤補足」）在每個出口獨立列出、應發各項加總＝gross（2026-12-15 驗收）。
 * 案例：時薪 200、一天正常班 8h ＋ 一天特休日出勤 8h（整天特休）、沒設國定假日規則。
 *   本俸 1,600（正常班）、特休日 8h 整段算加班但沒有規則可付 → 加班 0、本俸 0；
 *   §39 下限 1,600 ＋ 1,600 → 給薪假工資(特休) 1,600 ＋ 特休日出勤補足 1,600；gross 4,800。
 * 對照：月薪制同樣的出勤 → 沒有 hourlyLeavePay，各出口不多任何一列。假資料。
 */

const rulesOf = (method: string): RuleConfig =>
  parseRuleConfig({
    attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
    overtime: { rules: [{ when: "weekday_ot", multiplier: 1.334 }] },
    night: { window: { from: "00:00", to: "00:00" }, multiplier: 2 },
    payroll: { method, dailyRegularHours: 8 },
  })

function engineDays(rules: RuleConfig): AttendanceDay[] {
  return [
    { date: "2026-06-01", workedMinutes: 480, lateMinutes: 0, overtimeMinutes: 0, nightMinutes: 0, dayType: "workday" },
    {
      date: "2026-06-19",
      workedMinutes: 480,
      lateMinutes: 0,
      overtimeMinutes: applyOvertimePipeline(480, rules, "workday", undefined, { ptoWork: true }),
      nightMinutes: 0,
      dayType: "workday",
      ptoWork: true,
      leaves: [{ code: "annual", minutes: 480, deductRate: 0 }],
    },
  ]
}

const hourlyRules = rulesOf("hourly")
const hourlySalary: SalaryStructure = { method: "hourly", hourlyWage: 200, laborInsuredSalary: 0, healthInsuredSalary: 0 }
const hourlySlip = computePayslip(engineDays(hourlyRules), hourlySalary, hourlyRules)
const monthlyRules = rulesOf("monthly")
const monthlySalary: SalaryStructure = { method: "monthly", baseSalary: 48000, laborInsuredSalary: 0, healthInsuredSalary: 0 }
const monthlySlip = computePayslip(engineDays(monthlyRules), monthlySalary, monthlyRules)

const r2 = (n: number) => Math.round(n * 100) / 100
const cell = (g: StatementGrid, r: number, c: number) => g.cells.find((x) => x.row === r && x.col === c)
const at = (g: StatementGrid, text: string) => g.cells.find((x) => x.value === text || x.text === text)

describe("引擎：時薪 200、正常班＋特休日出勤 8h、沒設國定假日規則", () => {
  it("gross 4,800 ＝ 本俸 1,600 ＋ 給薪假工資 1,600 ＋ 特休日出勤補足 1,600", () => {
    expect(hourlySlip.base).toBe(1600)
    expect(hourlySlip.overtimePay).toBe(0)
    expect(hourlySlip.hourlyLeavePay).toBe(3200)
    expect(hourlySlip.ptoWorkTopUp).toBe(1600)
    expect(hourlySlip.gross).toBe(4800)
    expect(monthlySlip.hourlyLeavePay).toBeUndefined()
    expect(monthlySlip.ptoWorkTopUp).toBeUndefined()
  })
})

describe("薪資明細表（payslip-statement grid／xlsx）", () => {
  const grid = (slip: typeof hourlySlip) => {
    const money = moneyFromBreakdown(slip as unknown as Record<string, unknown>, "draft")!
    return { money, g: buildPayslipStatementGrid({ ...fakeStatementData(), money }) }
  }

  it("時薪制：工資欄獨立列「給薪假工資」「特休日出勤補足」，應發薪資＝gross", () => {
    const { money, g } = grid(hourlySlip)
    const { wages, welfare } = earningRows(money)
    expect(wages.map((w) => [w.label, w.amount])).toEqual([
      ["本薪", 1600],
      ["給薪假工資", 1600],
      ["特休日出勤補足", 1600],
    ])
    const sum = r2([...wages, ...welfare].reduce((s, r) => s + (r.amount ?? 0), 0) + money.overtimePay)
    expect(sum).toBe(hourlySlip.gross)
    const label = at(g, "應發薪資")!
    expect(cell(g, label.row, 6)?.value).toBe(hourlySlip.gross)
  })

  it("月薪制：不多任何一列", () => {
    const { money, g } = grid(monthlySlip)
    expect(money.hourlyLeavePay).toBeUndefined()
    expect(earningRows(money).wages.map((w) => w.label)).toEqual(["本薪"])
    expect(at(g, "給薪假工資")).toBeUndefined()
    expect(cell(g, at(g, "應發薪資")!.row, 6)?.value).toBe(monthlySlip.gross)
  })
})

describe("出勤統計表（hourly-attendance-statement，員工端／xlsx）", () => {
  const build = (slip: typeof hourlySlip, rules: RuleConfig) => {
    const money = moneyFromBreakdown(slip as unknown as Record<string, unknown>, "draft")!
    return buildHourlyAttendanceStatementGrid({ ...fakeStatementData(), money, rules })
  }

  // 2026-12-28 張祐婷紙本：薪資列只有 姓名｜薪資｜勞保｜健保｜加班｜請假｜加給｜實領（沒有獎金／給薪假欄），
  // 給薪假工資併入「加給」（G:H）、附註說明金額；薪資＋加班＋加給＝gross。
  it("時薪制：表尾薪資列沒有「給薪假」「獎金」格，給薪假 3,200 併入加給並附註；薪資＋加班＋加給＝gross", () => {
    const g = build(hourlySlip, hourlyRules)
    expect(at(g, "給薪假")).toBeUndefined()
    expect(at(g, "獎金")).toBeUndefined()
    const H = at(g, "加給")!.row
    expect(at(g, "加給")!.col).toBe(6)
    const v = (c: number) => Number(cell(g, H + 1, c)?.value ?? 0)
    expect(v(6)).toBe(3200)
    expect(r2(v(1) + v(4) + v(6))).toBe(hourlySlip.gross)
    expect(g.cells.some((c) => typeof c.value === "string" && c.value.includes("加給含給薪假 3,200 元"))).toBe(true)
  })

  it("F：有特休日出勤補足 → 表尾附註「其中特休日出勤補足 1,600 元」；月薪制沒有", () => {
    const has = (g: StatementGrid) => g.cells.some((c) => typeof c.value === "string" && c.value.includes("其中特休日出勤補足 1,600 元"))
    expect(has(build(hourlySlip, hourlyRules))).toBe(true)
    expect(build(monthlySlip, monthlyRules).cells.some((c) => typeof c.value === "string" && c.value.includes("特休日出勤補足"))).toBe(false)
  })

  it("月薪制：同一版面（紙本八欄、沒有獎金格），加給照舊；沒有給薪假附註", () => {
    const g = build(monthlySlip, monthlyRules)
    expect(at(g, "給薪假")).toBeUndefined()
    expect(at(g, "獎金")).toBeUndefined()
    const H = at(g, "加給")!.row
    expect(at(g, "加給")!.col).toBe(6)
    const v = (c: number) => Number(cell(g, H + 1, c)?.value ?? 0)
    expect(r2(v(1) + v(4) + v(6))).toBe(monthlySlip.gross)
    expect(g.cells.some((c) => typeof c.value === "string" && c.value.includes("加給含給薪假"))).toBe(false)
  })
})

describe("Email／列印（payslip-html sections，html 與純文字共用）", () => {
  const text = (slip: typeof hourlySlip) =>
    renderPayslipText({
      payslip: { period: "2026-06", base: slip.base, overtime_pay: slip.overtimePay, night_pay: slip.nightPay, attendance_bonus: slip.attendanceBonus, gross: slip.gross, status: "draft" },
      employeeName: "測試員工甲",
      breakdown: slip as never,
    })
  const earnings = (t: string) => {
    const lines = t.split("\n")
    const start = lines.indexOf("【應發】")
    const out: Array<[string, number]> = []
    for (const line of lines.slice(start + 1)) {
      if (!line.includes("：")) break
      const [label, value] = line.split("：")
      out.push([label, Number(value.replace(/,/g, ""))])
    }
    return out
  }

  it("時薪制：【應發】列出「給薪假工資」「特休日出勤補足」，各項加總＝應發合計＝gross", () => {
    const rows = earnings(text(hourlySlip))
    expect(rows).toContainEqual(["給薪假工資", 1600])
    expect(rows).toContainEqual(["特休日出勤補足", 1600])
    const total = rows.find(([l]) => l === "應發合計")![1]
    expect(total).toBe(hourlySlip.gross)
    expect(rows.filter(([l]) => l !== "應發合計").reduce((s, [, v]) => s + v, 0)).toBe(hourlySlip.gross)
  })

  it("月薪制：【應發】不多列", () => {
    const rows = earnings(text(monthlySlip))
    expect(rows.map(([l]) => l)).toEqual(["本薪", "加班費", "夜間加給", "全勤獎金", "定額補貼", "應發合計"])
  })
})

describe("月表薪資（toMoney → SheetMoney → 月表 xlsx 應發項目）", () => {
  const sheetView = (slip: typeof hourlySlip, rules: RuleConfig): SheetView => ({ ...fakeSheetView(), money: toMoney(slip, rules) })
  const moneyRows = async (view: SheetView) => {
    const wb = await buildAttendanceWorkbook([view], { companyName: "測試公司", address: "測試地址", phone: "00-0000", tz: "Asia/Taipei" })
    const ws = wb.worksheets[0] as ExcelJS.Worksheet
    const rows: Array<[string, number]> = []
    for (let r = 10; r < 30; r += 1) {
      const label = ws.getRow(r).getCell(15).value
      if (typeof label !== "string") break
      rows.push([label, Number(ws.getRow(r).getCell(16).value ?? 0)])
    }
    return rows
  }

  it("SheetMoney 帶 hourlyLeavePay／ptoWorkTopUp；月表 xlsx 應發各項加總＝應發合計＝gross", async () => {
    const m = toMoney(hourlySlip, hourlyRules)
    expect(m.hourlyLeavePay).toBe(3200)
    expect(m.ptoWorkTopUp).toBe(1600)
    const rows = await moneyRows(sheetView(hourlySlip, hourlyRules))
    expect(rows).toContainEqual(["給薪假工資", 1600])
    expect(rows).toContainEqual(["特休日出勤補足", 1600])
    const total = rows.find(([l]) => l === "應發合計")![1]
    expect(total).toBe(hourlySlip.gross)
    expect(r2(rows.filter(([l]) => l !== "應發合計").reduce((s, [, v]) => s + v, 0))).toBe(hourlySlip.gross)
    // 月表試算 → StatementMoney 也帶得到（時薪版出勤統計表用）
    expect(moneyFromPreview(m).hourlyLeavePay).toBe(3200)
  })

  it("I：有課稅補發 → 月表 xlsx 應發項目列「課稅補發」，各項加總＝應發合計＝gross", async () => {
    const slip = computePayslip(engineDays(monthlyRules), monthlySalary, monthlyRules, undefined, undefined, [
      { label: "補發 11 月加班費", amount: 1234, relatedPeriod: "2026-11" },
    ])
    expect(slip.adjustmentEarnings).toBe(1234)
    const rows = await moneyRows(sheetView(slip, monthlyRules))
    expect(rows).toContainEqual(["課稅補發", 1234])
    expect(rows.find(([l]) => l === "應發合計")![1]).toBe(slip.gross)
    expect(r2(rows.filter(([l]) => l !== "應發合計").reduce((s, [, v]) => s + v, 0))).toBe(slip.gross)
  })

  it("月薪制：SheetMoney 沒有這兩欄、月表 xlsx 不多列", async () => {
    const m = toMoney(monthlySlip, monthlyRules)
    expect("hourlyLeavePay" in m).toBe(false)
    expect("ptoWorkTopUp" in m).toBe(false)
    const rows = await moneyRows(sheetView(monthlySlip, monthlyRules))
    expect(rows.some(([l]) => l === "給薪假工資" || l === "特休日出勤補足")).toBe(false)
  })
})
