import { describe, expect, it } from "vitest"
import { buildAttendanceStatementGrid, statementRateRows } from "../lib/statements/attendance-statement.js"
import { fakeStatementData } from "./fixtures/statement-fixture.js"
import type { StatementData } from "../lib/statements/types.js"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { parseRuleConfig } from "@hr/rules"

const withPay = (d: StatementData): StatementData => ({ ...d, payMethod: "monthly", rules: parseRuleConfig(DEFAULT_RULE_CONFIG) })

/**
 * 欄位聯動（2026-12-27 使用者要求）：薪資/勞保/健保/加班/請假/加給/實領/支出
 * 每欄來源追溯、改一處全表跟著變，且合計對帳（紙本口徑）。
 * 來源：薪資=本薪設定、勞保/健保=投保級距×費率（引擎）、加班=區間時數×單價（引擎 segments）、
 * 請假=假單扣款、津貼（1-8 版叫「加給」）=應發−本薪−加班+免稅津貼、實領=引擎 net−支出、支出=手機申請明細合計。
 */
function salaryCells(data: StatementData) {
  const grid = buildAttendanceStatementGrid(withPay(data))
  const rows = new Map<number, typeof grid.cells>()
  for (const c of grid.cells) rows.set(c.row, [...(rows.get(c.row) ?? []), c])
  const headerRow = [...rows.entries()].find(([, cs]) => cs.some((c) => typeof c.value === "string" && c.value.replace(/\s/g, "") === "薪資") && cs.some((c) => c.value === "實領"))![0]
  const byHeader = new Map<string, number>()
  for (const c of rows.get(headerRow)!) {
    const v = rows.get(headerRow + 1)?.find((x) => x.col === c.col)
    if (typeof c.value === "string") byHeader.set(c.value.replace(/\s/g, ""), typeof v?.value === "number" ? v.value : 0)
  }
  const findRowValue = (label: string, last = false) => {
    const row = [...rows.values()].find((cs) => cs.some((c) => c.value === label))
    const nums = row?.filter((c) => typeof c.value === "number") ?? []
    return nums.length ? ((last ? nums[nums.length - 1] : nums[0]).value as number) : null
  }
  return { grid, rows, byHeader, expense: findRowValue("支出："), salaryPlusExpense: findRowValue("薪資+支出", true) }
}

describe("出勤統計表欄位聯動", () => {
  it("合計對帳：薪資+加班+獎金+津貼−勞保−健保−請假−其他扣款=實領；實領+支出=薪資+支出", () => {
    const data = fakeStatementData()
    const { byHeader, expense, salaryPlusExpense } = salaryCells(data)
    const m = data.money!
    const other = m.totalDeductions - m.laborInsurance - m.healthInsurance - m.leaveDeduction
    const expected =
      byHeader.get("薪資")! + byHeader.get("加班")! + (byHeader.get("獎金") ?? 0) + byHeader.get("津貼")! -
      byHeader.get("勞保")! - byHeader.get("健保")! - byHeader.get("請假")! - other
    expect(Math.abs(expected - byHeader.get("實領")!)).toBeLessThanOrEqual(1)
    expect(expense).toBe(350) // 支出明細 50+300
    expect(salaryPlusExpense).toBe(byHeader.get("實領")! + 350)
  })

  it("逐欄改一處、全表跟著變", () => {
    const base = salaryCells(fakeStatementData()).byHeader
    const mutate = (fn: (d: StatementData) => void) => {
      const d = fakeStatementData()
      fn(d)
      return salaryCells(d)
    }
    // 本薪 +1,000 → 薪資欄 +1,000
    expect(mutate((d) => (d.money!.base += 1000)).byHeader.get("薪資")).toBe(base.get("薪資")! + 1000)
    // 勞保/健保（引擎依投保級距算好帶入）→ 對應欄同步
    expect(mutate((d) => (d.money!.laborInsurance += 100)).byHeader.get("勞保")).toBe(base.get("勞保")! + 100)
    expect(mutate((d) => (d.money!.healthInsurance += 100)).byHeader.get("健保")).toBe(base.get("健保")! + 100)
    // 加班費 → 加班欄同步（津貼不被吃掉）
    const ot = mutate((d) => {
      d.money!.overtimePay += 500
      d.money!.gross += 500
    })
    expect(ot.byHeader.get("加班")).toBe(base.get("加班")! + 500)
    expect(ot.byHeader.get("津貼")).toBe(base.get("津貼"))
    // 請假扣款 → 請假欄同步
    expect(mutate((d) => (d.money!.leaveDeduction += 200)).byHeader.get("請假")).toBe(base.get("請假")! + 200)
    // 津貼/加給（應發增加）→ 津貼欄同步
    expect(mutate((d) => (d.money!.gross += 1000)).byHeader.get("津貼")).toBe(base.get("津貼")! + 1000)
    // 手機支出申請多一筆 → 支出與薪資+支出同步
    const exp = mutate((d) => d.expenses!.push({ date: "2026-06-20", amount: 70, description: "油資+停車費", project: "三重社宅", pending: true }))
    expect(exp.expense).toBe(420)
    expect(exp.salaryPlusExpense).toBe(salaryCells(fakeStatementData()).salaryPlusExpense! + 70)
    // 專案名稱列在支出明細
    expect(exp.grid.cells.some((c) => c.value === "三重社宅")).toBe(true)
  })

  it("正職紙本版：加班時數合計＝逐日加總；三段加班時薪＝加班時薪基數×該月規則倍率", () => {
    const data = withPay(fakeStatementData())
    const { grid } = salaryCells(data)
    const at = (r: number, c: number) => grid.cells.find((x) => x.row === r && x.col === c)?.value
    const T = 36
    for (const col of [7, 8, 9]) {
      const daily = Array.from({ length: 31 }, (_, i) => Number(at(5 + i, col) ?? 0)).reduce((a, b) => a + b, 0)
      expect(daily).toBeGreaterThan(0)
      expect(at(T, col)).toBeCloseTo(daily, 2)
    }
    const base = data.money!.overtimeHourlyBase ?? data.money!.hourlyWage
    const rates = statementRateRows(data)
    expect(rates).toHaveLength(3)
    rates.forEach(({ label, multiplier }, i) => {
      expect(at(T + 1 + i, 9)).toBe(label)
      expect(at(T + 1 + i, 12)).toBeCloseTo(base * multiplier, 6)
    })
  })

  it("1-8 版（時薪／兼職）：區間時數×單價=小計（9-10 / 11-12 薪水統計）", () => {
    const d = fakeStatementData()
    const { rows } = salaryCells({ ...d, employee: { ...d.employee, employmentType: "part_time" } })
    const rateRows = [...rows.values()].filter((r) => r.some((c) => typeof c.value === "string" && /小時（/.test(c.value)) && r.some((c) => typeof c.text === "string" && c.text.startsWith("單價")))
    expect(rateRows.length).toBeGreaterThanOrEqual(2)
    for (const row of rateRows) {
      const label = row.find((c) => typeof c.value === "string" && /小時（/.test(c.value))!.value as string
      const value = row.find((c) => typeof c.text === "string" && c.text.startsWith("單價"))!.text as string
      const hours = Number(label.match(/（([\d.]+) 小時）/)![1])
      const rate = Number(value.match(/單價 ([\d,]+)/)![1].replace(/,/g, ""))
      const subtotal = Number(value.match(/小計 ([\d,]+)/)![1].replace(/,/g, ""))
      expect(Math.abs(hours * rate - subtotal)).toBeLessThanOrEqual(hours) // 單價顯示四捨五入
    }
  })
})
