import { describe, expect, it } from "vitest"
import { computePayslip, parseRuleConfig, type AttendanceDay } from "@hr/rules"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { buildAttendanceStatementGrid, buildLegacyAttendanceStatementGrid, statementRateRows } from "../lib/statements/attendance-statement.js"
import { buildHourlyAttendanceStatementGrid, earlyMorningMinutes, hourlyStatementNote } from "../lib/statements/hourly-attendance-statement.js"
import { maskMoney, type StatementGrid } from "../lib/statements/grid.js"
import { buildStatementWorkbook } from "../lib/xlsx/statement-grid.js"
import { buildAttendanceWorkbook } from "../lib/xlsx/attendance-sheet.js"
import { hourlyLayoutOf } from "../services/hourly-sheet-layout.js"
import { hourlyStatementColumnsFor, monthlyStatementRateRows, otTierMultipliersFor } from "../services/attendance-sheet-notes.js"
import type { SheetDayView } from "../services/attendance-sheet-types.js"
import { fakeStatementData } from "./fixtures/statement-fixture.js"

/**
 * 時薪制出勤統計表（2026-12-11 業主時薪 Excel 版型）＋月薪制表尾費率列的時段標題。假資料。
 */

// 業主時薪 Excel 的口徑：三個時薪制選項全開、平日加班第一段 ×1.34。
const rules = parseRuleConfig({
  ...DEFAULT_RULE_CONFIG,
  overtime: {
    ...DEFAULT_RULE_CONFIG.overtime,
    rounding: { unitMinutes: 30, mode: "floor", minimumMinutes: 30 },
    rules: DEFAULT_RULE_CONFIG.overtime.rules.map((r) =>
      r.when === "weekday_ot" ? { ...r, multiplier: 1.34, tiers: r.tiers?.map((t, i) => (i === 0 ? { ...t, multiplier: 1.34 } : t)) } : r,
    ),
  },
  payroll: { ...DEFAULT_RULE_CONFIG.payroll, method: "monthly", hourlyDailyRounding: { unitMinutes: 30, mode: "floor" } },
  attendance: { hourlyLunchDeductMode: "full_span_only", hourlyIgnoreFlexStartCutoff: true },
})

/** 台北時間 → UTC ISO（可跨日：hh ≥ 24 算隔天）。 */
function tpe(date: string, hh: number, mm: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCHours(hh - 8, mm, 0, 0)
  return d.toISOString()
}
function day(date: string, inHm: [number, number], outHm: [number, number], worked: number, tier1 = 0, tier2 = 0, tier3 = 0): SheetDayView {
  const effective = tier1 + tier2 + tier3
  return {
    date,
    weekday: new Date(`${date}T00:00:00Z`).getUTCDay(),
    dayType: "workday",
    firstIn: tpe(date, ...inHm),
    lastOut: tpe(date, ...outHm),
    workedMinutes: worked,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    outingMinutes: 0,
    leaveMinutes: 0,
    leaveSummary: null,
    wfh: false,
    overtime: { computed: effective, override: null, overrideReason: null, effective, tier1, tier2, tier3, beyondCap: 0 },
    content: null,
    outingNote: null,
    projectId: null,
    projectName: null,
    note: null,
    anomalyAck: null,
    anomalies: [],
  }
}

const days: SheetDayView[] = [
  day("2026-11-02", [8, 55], [18, 0], 485), // 8
  day("2026-11-03", [9, 5], [12, 10], 185), // 3（午休整段才扣）
  day("2026-11-04", [8, 50], [18, 40], 530, 30), // 8 ＋ 加班 0.5
  day("2026-11-05", [7, 50], [16, 20], 450), // 7.5（08:00 前照實）
  day("2026-11-10", [13, 0], [17, 10], 250), // 4
  day("2026-11-11", [14, 0], [25, 30], 630, 120, 30), // 跨午夜：8 ＋ 2 ＋ 0.5；凌晨 1.5h
]
const view = { ...fakeStatementData().attendance!, period: "2026-11", days, frozen: false }

function data(payMethod: string | null, wage = 200) {
  const base = fakeStatementData()
  const engineDays: AttendanceDay[] = days.map((d) => ({
    date: d.date,
    workedMinutes: d.workedMinutes,
    lateMinutes: 0,
    overtimeMinutes: d.overtime.effective,
    nightMinutes: 0,
    dayType: "workday",
  }))
  const p = computePayslip(engineDays, { method: "hourly", hourlyWage: wage }, rules)
  return {
    payslip: p,
    data: {
      ...base,
      period: "2026-11",
      attendance: view,
      rules,
      payMethod,
      money: {
        ...base.money!,
        hourlyWage: wage,
        overtimeHourlyBase: undefined,
        base: p.base,
        overtimePay: p.overtimePay,
        hourlyRegularMinutes: p.hourlyRegularMinutes,
        salaryRaise: undefined,
      },
    },
  }
}

const cell = (g: StatementGrid, r: number, c: number) => g.cells.find((x) => x.row === r && x.col === c)
const rowOf = (g: StatementGrid, text: string) => g.cells.find((x) => x.text === text)?.row ?? -1
const rowText = (g: StatementGrid, r: number, from = 0, to = 9) =>
  Array.from({ length: to - from + 1 }, (_, i) => cell(g, r, from + i)?.text ?? "")

describe("時薪制出勤統計表版型", () => {
  const { data: d, payslip } = data("hourly")
  const g = buildAttendanceStatementGrid(d)
  const T = 5 + 31

  it("payMethod='hourly' → 走時薪版；表頭與業主 Excel 同序", () => {
    expect(g).toEqual(buildHourlyAttendanceStatementGrid(d))
    expect(rowText(g, 4)).toEqual(["日期", "星期", "起", "迄", "1-8", "9-10", "凌晨加班", "11-12", "金額", "備註"])
    expect(cell(g, 3, 0)?.text).toBe("115年11月  出勤統計表-測試員工甲")
    expect(g.page?.printArea?.startsWith("A1:J")).toBe(true)
    expect(g.hiddenColumns).toEqual([])
    // 只列有出勤的日子：11/6（週五、沒出勤）收起來，11/2 顯示
    expect(g.hiddenRows).toContain(5 + 5)
    expect(g.hiddenRows).not.toContain(5 + 1)
  })

  it("「1-8」逐日＝薪資引擎計薪正常工時（30 分捨去、每天最多 8）；合計 × 60 ＝ hourlyRegularMinutes", () => {
    const col = (dateIdx: number, c: number) => cell(g, 5 + dateIdx, c)?.value
    expect(col(1, 4)).toBe(8)
    expect(col(2, 4)).toBe(3)
    expect(col(3, 4)).toBe(8)
    expect(col(3, 5)).toBe(0.5)
    expect(col(4, 4)).toBe(7.5)
    expect(col(9, 4)).toBe(4)
    expect(col(10, 4)).toBe(8)
    expect(col(10, 5)).toBe(2)
    expect(col(10, 7)).toBe(0.5)
    expect(cell(g, T, 3)?.text).toBe("總時數")
    expect(cell(g, T, 4)?.value).toBe(38.5)
    expect((cell(g, T, 4)?.value as number) * 60).toBe(payslip.hourlyRegularMinutes)
    expect(cell(g, T, 5)?.value).toBe(2.5)
    expect(cell(g, T, 7)?.value).toBe(0.5)
    expect(payslip.base).toBe(38.5 * 200)
  })

  it("「凌晨加班」＝00:00–06:00 的工時、跨午夜歸上班那天（只顯示）", () => {
    expect(cell(g, 5 + 10, 6)?.value).toBe(1.5)
    expect(cell(g, T, 6)?.value).toBe(1.5)
    expect(earlyMorningMinutes(tpe("2026-11-11", 5, 0), tpe("2026-11-11", 9, 0), "2026-11-11", "Asia/Taipei")).toBe(60)
    expect(earlyMorningMinutes(tpe("2026-11-11", 9, 0), tpe("2026-11-11", 18, 0), "2026-11-11", "Asia/Taipei")).toBe(0)
  })

  it("費率列「標題｜金額」：1-8小時 200、9-10小時 268（×1.34）、11-12小時 333.33（×1.666667）", () => {
    expect([cell(g, T, 8)?.text, cell(g, T, 9)?.value]).toEqual(["1-8小時", 200])
    expect([cell(g, T + 1, 8)?.text, cell(g, T + 1, 9)?.value]).toEqual(["9-10小時", 268])
    expect([cell(g, T + 2, 8)?.text, cell(g, T + 2, 9)?.value]).toEqual(["11-12小時", 333.33])
    expect(cell(g, T + 2, 9)?.text).toBe("333")
  })

  it("薪資列：姓名｜薪資｜勞保｜健保｜加班｜請假｜獎金｜(空)｜加給｜實領；油資不出現", () => {
    expect(rowText(g, T + 3)).toEqual(["姓  名", "薪  資", "勞保", "健保", "加班", "請假", "獎金", "", "加給", "實領"])
    expect(cell(g, T + 4, 1)?.value).toBe(payslip.base)
    expect(JSON.stringify(g)).not.toContain("油資")
    expect(hourlyStatementNote(d)).toContain("上班超過8小時且加班滿30分鐘才算加班")
  })

  it("支出區：日期｜金額｜內容(單價含稅)｜專案名稱＋小計", () => {
    const E = g.cells.find((c) => c.text === "內容(單價含稅)")!.row
    expect(rowText(g, E)).toEqual(["日期", "金額", "", "內容(單價含稅)", "", "", "", "", "", "專案名稱"])
    const sub = g.cells.find((c) => c.text === "小計")!
    expect(cell(g, sub.row, 1)?.value).toBe(350)
    expect(g.cells.some((c) => c.text === "薪資+支出")).toBe(true)
  })

  it("Excel 匯出：同一份格線寫得出 xlsx，表頭順序不變", async () => {
    const wb = await buildStatementWorkbook([g], "測試")
    const ws = wb.worksheets[0]
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((c) => String(ws.getRow(5).getCell(c).value ?? ""))).toEqual([
      "日期", "星期", "起", "迄", "1-8", "9-10", "凌晨加班", "11-12", "金額", "備註",
    ])
  })

  it("月薪制也用同一 Excel 版型（2026-12-11 業主統一）；費率區第一列＝「本薪」，加班列照加班時薪基數", () => {
    const monthly = buildAttendanceStatementGrid(data("monthly").data)
    expect(rowText(monthly, 4)[4]).toBe("1-8")
    expect(monthly.columns.length).toBe(10)
    const T = rowOf(monthly, "總時數")
    expect([cell(monthly, T, 8)?.text, cell(monthly, T, 9)?.text]).toEqual(["1-8小時", "本薪"])
    // 沒有薪資制度（會計：看不到金額）→ 不顯示「本薪」，金額格遮罩，不洩漏制度
    const masked = maskMoney(buildAttendanceStatementGrid({ ...d, payMethod: null }))
    expect(masked.columns.length).toBe(10)
    expect(cell(masked, rowOf(masked, "總時數"), 9)?.text).toBe("—")
  })
})

describe("規則換算欄名與倍率", () => {
  it("段位 2／8、每日 8h → 1-8／9-10／11-12；倍率 [1, 1.34, 1.666667]", () => {
    expect(hourlyStatementColumnsFor(rules)).toEqual({ labels: ["1-8", "9-10", "11-12"], multipliers: [1, 1.34, 1.666667] })
    expect(otTierMultipliersFor(DEFAULT_RULE_CONFIG)).toEqual([1.334, 1.666667, 2.666667])
  })
  it("段位 3 → 1-8／9-11／12（一日上限 12 小時）", () => {
    const r = parseRuleConfig({
      ...rules,
      overtime: { ...rules.overtime, rules: [{ when: "weekday_ot", multiplier: 1.34, tiers: [{ uptoHours: 3, multiplier: 1.34 }, { multiplier: 1.67 }] }] },
    })
    expect(hourlyStatementColumnsFor(r).labels).toEqual(["1-8", "9-11", "12"])
  })
  it("月薪制表尾費率列：每列有時段標題、倍率照規則（1.334 不再顯示成 1.33）", () => {
    expect(monthlyStatementRateRows(DEFAULT_RULE_CONFIG)).toEqual([
      { label: "前2小時", multiplier: 1.334 },
      { label: "超過2小時", multiplier: 1.666667 },
      { label: "超過8小時", multiplier: 2.666667 },
    ])
    expect(statementRateRows({ rules })[0]).toEqual({ label: "前2小時", multiplier: 1.34 })
    const g = buildLegacyAttendanceStatementGrid({ ...fakeStatementData(), rules: DEFAULT_RULE_CONFIG, payMethod: "monthly" })
    const T = 5 + 31
    expect([cell(g, T + 1, 9)?.text, cell(g, T + 1, 13)?.text]).toEqual(["前2小時", "加班時薪 ×1.334"])
    expect([cell(g, T + 2, 9)?.text, cell(g, T + 2, 13)?.text]).toEqual(["超過2小時", "加班時薪 ×1.666667"])
    expect([cell(g, T + 3, 9)?.text, cell(g, T + 3, 13)?.text]).toEqual(["超過8小時", "加班時薪 ×2.666667"])
  })
})

describe("員工端／月表匯出：SheetView.hourlyLayout 同一份版型", () => {
  const layout = hourlyLayoutOf(days, rules, "Asia/Taipei")
  it("hourlyLayoutOf：逐日 1-8／凌晨分鐘與格線相同；帶加班認定說明", () => {
    expect(layout.labels).toEqual(["1-8", "9-10", "11-12"])
    expect(layout.days["2026-11-03"]).toEqual({ regularMinutes: 180, earlyMorningMinutes: 0 })
    expect(layout.days["2026-11-11"]).toEqual({ regularMinutes: 480, earlyMorningMinutes: 90 })
    expect(layout.note).toContain("加班滿30分鐘才算加班")
  })
  it("沒有規則／薪資制度時，有 hourlyLayout 也走時薪版（員工端月表沒有金額）", () => {
    const base = fakeStatementData()
    const g = buildAttendanceStatementGrid({ ...base, period: "2026-11", attendance: { ...view, hourlyLayout: layout }, money: null, rules: null, payMethod: null })
    expect(rowText(g, 4)).toEqual(["日期", "星期", "起", "迄", "1-8", "9-10", "凌晨加班", "11-12", "金額", "備註"])
    expect(cell(g, 5 + 36 - 5, 9)?.text).toBe("—")
    expect(JSON.stringify(g)).toContain("加班滿30分鐘才算加班")
  })
  it("月表 xlsx（後台／員工端下載）：時薪制員工輸出時薪 Excel 版型", async () => {
    const wb = await buildAttendanceWorkbook([{ ...view, employeeName: "測試員工甲", hourlyLayout: layout, money: null }], {
      companyName: "測試公司",
      address: "測試地址",
      phone: "T:00",
      tz: "Asia/Taipei",
    })
    const ws = wb.worksheets[0]
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((c) => String(ws.getRow(5).getCell(c).value ?? ""))).toEqual([
      "日期", "星期", "起", "迄", "1-8", "9-10", "凌晨加班", "11-12", "金額", "備註",
    ])
    const monthly = await buildAttendanceWorkbook([{ ...view, employeeName: "測試員工甲" }], { companyName: "測試公司", address: "", phone: "", tz: "Asia/Taipei" })
    expect(monthly.worksheets[0].getRow(5).getCell(5).value).not.toBe("1-8")
  })
})

