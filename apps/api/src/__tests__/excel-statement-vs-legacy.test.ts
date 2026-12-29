import { describe, expect, it } from "vitest"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { buildAttendanceStatementGrid, buildLegacyAttendanceStatementGrid, netPay } from "../lib/statements/attendance-statement.js"
import { excelDayRemark } from "../lib/statements/hourly-attendance-statement.js"
import type { StatementGrid } from "../lib/statements/grid.js"
import type { StatementData } from "../lib/statements/types.js"
import { fakeStatementData } from "./fixtures/statement-fixture.js"

/**
 * 同一份資料用兩種版型印出來要對得上：1-8 版（時薪／兼職用）與 14 欄紙本版（正職月薪用，2026-12-28 起）。
 * 假資料（fixture 兼職、領月薪 2026-06；兼職一律走 1-8 版），另加早退、外出、第 3 段加班、國定假日各一天。
 */
const cell = (g: StatementGrid, r: number, c: number) => g.cells.find((x) => x.row === r && x.col === c)
const rowOf = (g: StatementGrid, text: string) => g.cells.find((x) => x.text === text)?.row ?? -1
const ROW = (date: string) => 5 + Number(date.slice(8)) - 1

function fixture(): StatementData {
  const base = fakeStatementData()
  const att = base.attendance!
  const days = att.days.map((d) => {
    if (d.date === "2026-06-03") return { ...d, earlyLeaveMinutes: 15 }
    if (d.date === "2026-06-04") return { ...d, outingNote: "銀行對帳" }
    if (d.date === "2026-06-05")
      return { ...d, overtime: { ...d.overtime, computed: 660, effective: 660, tier1: 120, tier2: 360, tier3: 180 } }
    return d
  })
  return { ...base, employee: { ...base.employee, employmentType: "part_time" }, rules: DEFAULT_RULE_CONFIG, payMethod: "monthly", attendance: { ...att, days }, calendar: { ...(base.calendar ?? {}), "2026-06-19": { dayType: "fixed_holiday", label: "端午節" } } }
}

describe("1-8 版 vs 正職紙本 14 欄版（2026-06 fixture）", () => {
  const d = fixture()
  const neu = buildAttendanceStatementGrid(d)
  const old = buildLegacyAttendanceStatementGrid(d)
  const T = 5 + 31

  it("請假：逐日「假別＋時數」在備註；合計＝舊版請假欄合計", () => {
    for (const day of d.attendance!.days.filter((x) => x.leaveMinutes > 0)) {
      const oldHours = cell(old, ROW(day.date), 7)?.value
      expect(oldHours).toBe(Math.round((day.leaveMinutes / 60) * 100) / 100)
      expect(cell(neu, ROW(day.date), 8)?.text).toContain(`${day.leaveSummary}`)
    }
    expect(cell(neu, T + 2, 3)?.text).toBe("請假時數:")
    expect(cell(neu, T + 2, 4)?.value).toBe(cell(old, T, 7)?.value)
    expect(cell(neu, T + 2, 4)?.value).toBeGreaterThan(0)
  })

  it("早退、外出、國定假日：舊版獨立欄位 → 新版備註", () => {
    expect(cell(old, ROW("2026-06-03"), 5)?.value).toBe(0.25)
    expect(cell(neu, ROW("2026-06-03"), 8)?.text).toContain("早退 15 分")
    expect(cell(old, ROW("2026-06-04"), 13)?.text).toBe("銀行對帳")
    expect(cell(neu, ROW("2026-06-04"), 8)?.text).toContain("外出：銀行對帳")
    expect(cell(neu, ROW("2026-06-19"), 8)?.text ?? "").toContain("端午節")
    expect(excelDayRemark({ label: null, dayType: "fixed_holiday", day: null })).toBe("國定假日")
  })

  it("加班時數：第 1／2 段合計相同；第 3 段在備註、費率區有對應列", () => {
    // 假日照法定（B）：休息日／例假的時數不進三欄（寫在備註「休息日出勤 N 小時」），所以新版合計＝舊版合計 − 非上班日
    const off = d.attendance!.days.filter((x) => x.dayType !== "workday")
    const offT = (k: "tier1" | "tier2") => off.reduce((a, x) => a + x.overtime[k], 0) / 60
    expect(off.length).toBeGreaterThan(0)
    expect(cell(neu, T, 5)?.value).toBe((cell(old, T, 8)?.value as number) - offT("tier1"))
    expect(cell(neu, T, 6)?.value).toBe((cell(old, T, 9)?.value as number) - offT("tier2"))
    for (const x of off) expect(cell(neu, ROW(x.date), 8)?.text).toMatch(/(休息日|例假)出勤/)
    expect(cell(old, T, 10)?.value).toBe(3)
    expect(cell(neu, ROW("2026-06-05"), 8)?.text).toContain("超過8小時加班 3 小時")
    const H = rowOf(neu, "姓  名")
    const rates = Array.from({ length: H - T }, (_, i) => cell(neu, T + i, 7)?.text)
    expect(rates[3]).toBe("超過8小時加班（3 小時）")
    const otBase = d.money!.overtimeHourlyBase ?? d.money!.hourlyWage
    expect(cell(neu, T + 3, 8)?.value).toBe(Math.round(otBase * 2.67 * 100) / 100)
    // B：當月有休息日／例假出勤 → 費率區再依日別加列；薪資列往下推，不跟費率列重疊
    expect(rates.some((x) => x?.startsWith("休息日"))).toBe(true)
    if (off.some((x) => x.dayType === "regular_leave")) expect(rates).toContain("例假（加發一日、補假）")
    expect(rates.every(Boolean)).toBe(true)
    expect(cell(neu, H, 6)?.text).toBe("加給") // 紙本八欄：加給佔 G:H（沒有獎金欄）
  })

  it("金額：本薪、加班、實領與舊版同值", () => {
    const H = rowOf(neu, "姓  名")
    const oldH = rowOf(old, "姓  名")
    expect(cell(neu, H + 1, 1)?.value).toBe(cell(old, oldH + 1, 1)?.value)
    expect(cell(neu, H + 1, 4)?.value).toBe(cell(old, oldH + 1, 4)?.value)
    expect(cell(neu, H + 1, 8)?.value).toBe(netPay(d.money!))
    expect(cell(old, oldH + 1, 13)?.value).toBe(netPay(d.money!))
  })
})
