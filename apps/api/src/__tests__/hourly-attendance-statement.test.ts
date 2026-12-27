import { describe, expect, it } from "vitest"
import { computePayslip, parseRuleConfig, type AttendanceDay } from "@hr/rules"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { allowanceTotal, buildAttendanceStatementGrid, buildLegacyAttendanceStatementGrid, netPay, statementRateRows } from "../lib/statements/attendance-statement.js"
import {
  HOURLY_SUMMARY_COLUMNS,
  buildHourlyAttendanceStatementGrid,
  earlyMorningMinutes,
  hourlyAllowanceNote,
  hourlyStatementNote,
} from "../lib/statements/hourly-attendance-statement.js"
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
    expect(rowText(g, 4, 0, 8)).toEqual(["日期", "星期", "起", "迄", "1-8", "9-10", "11-12", "金額", "備註"])
    expect(cell(g, 3, 0)?.text).toBe("115年11月  出勤統計表-測試員工甲")
    expect(g.page?.printArea?.startsWith("A1:I")).toBe(true)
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
    expect(col(10, 6)).toBe(0.5)
    expect(cell(g, T, 3)?.text).toBe("總時數")
    expect(cell(g, T, 4)?.value).toBe(38.5)
    expect((cell(g, T, 4)?.value as number) * 60).toBe(payslip.hourlyRegularMinutes)
    expect(cell(g, T, 5)?.value).toBe(2.5)
    expect(cell(g, T, 6)?.value).toBe(0.5)
    expect(payslip.base).toBe(38.5 * 200)
  })

  it("凌晨工時不另開欄（紙本 9 欄）：寫在當天備註「凌晨加班 1.5 小時」", () => {
    expect(cell(g, 5 + 10, 8)?.text).toContain("凌晨加班 1.5 小時")
    expect(earlyMorningMinutes(tpe("2026-11-11", 5, 0), tpe("2026-11-11", 9, 0), "2026-11-11", "Asia/Taipei")).toBe(60)
    expect(earlyMorningMinutes(tpe("2026-11-11", 9, 0), tpe("2026-11-11", 18, 0), "2026-11-11", "Asia/Taipei")).toBe(0)
  })

  it("費率列「標題｜金額」：1-8小時 200、9-10小時 268（×1.34）、11-12小時 333.4（×1.667）", () => {
    expect([cell(g, T, 7)?.text, cell(g, T, 8)?.value]).toEqual(["1-8小時（38.5 小時）", 200])
    expect(cell(g, T, 8)?.text).toBe("單價 200，小計 7,700")
    expect([cell(g, T + 1, 7)?.text, cell(g, T + 1, 8)?.value]).toEqual(["9-10小時（2.5 小時）", 268])
    expect(cell(g, T + 1, 8)?.text).toBe("單價 268，小計 670")
    expect([cell(g, T + 2, 7)?.text, cell(g, T + 2, 8)?.value]).toEqual(["11-12小時（0.5 小時）", 333.4])
    expect(cell(g, T + 2, 8)?.text).toBe("單價 333，小計 167")
  })

  it("薪資列照紙本八欄：姓名｜薪資｜勞保｜健保｜加班｜請假｜加給｜實領（沒有獎金欄，加給佔 G:H）；油資不出現", () => {
    expect(rowText(g, T + 3, 0, 8)).toEqual(["姓  名", "薪  資", "勞保", "健保", "加班", "請假", "加給", "", "實領"])
    expect(HOURLY_SUMMARY_COLUMNS.map(([label]) => label.replace(/\s/g, ""))).toEqual(["姓名", "薪資", "勞保", "健保", "加班", "請假", "加給", "實領"])
    expect(cell(g, T + 3, 6)?.colSpan).toBe(2)
    expect(cell(g, T + 4, 6)?.colSpan).toBe(2)
    expect(g.cells.some((c) => c.row === T + 3 && c.text === "獎金")).toBe(false)
    expect(cell(g, T + 4, 1)?.value).toBe(payslip.base)
    expect(JSON.stringify(g)).not.toContain("油資")
    expect(hourlyStatementNote(d)).toContain("上班超過8小時且加班滿30分鐘才算加班")
  })

  it("對帳：薪資＋加班＋加給−勞保−健保−請假−其他扣款＝實領；獎金／給薪假併入加給並附註", () => {
    const money = {
      ...d.money!,
      base: 7700,
      overtimePay: 837,
      attendanceBonus: 1000,
      hourlyLeavePay: 1600,
      ptoWorkTopUp: 800,
      nightPay: 0,
      allowances: 300,
      fixedAllowancesTaxFree: 200,
      gross: 7700 + 837 + 1000 + 1600 + 300,
      laborInsurance: 266,
      healthInsurance: 142,
      leaveDeduction: 400,
      pensionVoluntary: 120,
      advance: 0,
      lateEarlyDeduction: 50,
      adjustmentDeductions: 0,
      totalDeductions: 266 + 142 + 400 + 120 + 50,
    }
    const grid = buildHourlyAttendanceStatementGrid({ ...d, money })
    const H = rowOf(grid, "姓  名")
    const v = (c: number) => Number(cell(grid, H + 1, c)?.value ?? 0)
    // 加給＝全勤 1,000＋給薪假 1,600＋補貼 300＋免稅津貼 200
    expect(v(6)).toBe(3100)
    expect(v(6)).toBe(allowanceTotal(money))
    const other = money.totalDeductions - money.laborInsurance - money.healthInsurance - money.leaveDeduction
    expect(other).toBe(170)
    expect(v(1) + v(4) + v(6) - v(2) - v(3) - v(5) - other).toBe(v(8))
    expect(v(8)).toBe(netPay(money))
    const note = String(cell(grid, H + 2, 0)?.value ?? "")
    expect(note).toContain("加給含全勤獎金 1,000 元、給薪假 1,600 元（其中特休日出勤補足 800 元）")
    expect(note).toContain("其他扣款（勞退自提、遲到早退）−170")
    expect(hourlyAllowanceNote({ attendanceBonus: 0, hourlyLeavePay: 0 })).toBeNull()
    expect(hourlyAllowanceNote({ attendanceBonus: 500 })).toBe("加給含全勤獎金 500 元")
  })

  it("支出區：日期｜金額｜內容(單價含稅)｜專案名稱＋小計", () => {
    const E = g.cells.find((c) => c.text === "內容(單價含稅)")!.row
    expect(rowText(g, E, 0, 8)).toEqual(["日期", "金額", "", "內容(單價含稅)", "", "", "", "", "專案名稱"])
    const sub = g.cells.find((c) => c.text === "小計")!
    expect(cell(g, sub.row, 1)?.value).toBe(350)
    expect(g.cells.some((c) => c.text === "薪資+支出")).toBe(true)
  })

  it("Excel 匯出：同一份格線寫得出 xlsx，表頭順序不變", async () => {
    const wb = await buildStatementWorkbook([g], "測試")
    const ws = wb.worksheets[0]
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map((c) => String(ws.getRow(5).getCell(c).value ?? ""))).toEqual([
      "日期", "星期", "起", "迄", "1-8", "9-10", "11-12", "金額", "備註",
    ])
  })

  it("正職月薪用紙本欄位（2026-12-28）；時薪維持 1-8 版型", () => {
    const monthly = buildAttendanceStatementGrid(data("monthly").data)
    expect(monthly.columns.length).toBe(14)
    // 可見欄：日期/星期/起/迄/請假/加班/超過2/內容/外出（E/F/G/K/L 隱藏）
    expect([0, 1, 2, 3, 7, 8, 9, 12, 13].map((c) => rowText(monthly, 4, 0, 13)[c])).toEqual(
      ["日期", "星期", "起", "迄", "請假", "加班", "超過2", "內容", "外出"],
    )
    const hourly = buildAttendanceStatementGrid(data("hourly").data)
    expect(hourly.columns.length).toBe(9)
    expect(rowText(hourly, 4)[4]).toBe("1-8")
    // 沒有薪資制度（會計：看不到金額）→ 正職紙本版，金額格遮罩
    const masked = maskMoney(buildAttendanceStatementGrid({ ...d, payMethod: null }))
    expect(masked.columns.length).toBe(14)
  })
})

describe("規則換算欄名與倍率", () => {
  it("段位 2／8、每日 8h → 1-8／9-10／11-12；倍率 [1, 1.34, 1.667]", () => {
    expect(hourlyStatementColumnsFor(rules)).toEqual({ labels: ["1-8", "9-10", "11-12"], multipliers: [1, 1.34, 1.667] })
    expect(otTierMultipliersFor(DEFAULT_RULE_CONFIG)).toEqual([1.334, 1.667, 2.67])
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
      { label: "超過2小時", multiplier: 1.667 },
      { label: "超過8小時", multiplier: 2.67 },
    ])
    expect(statementRateRows({ rules })[0]).toEqual({ label: "前2小時", multiplier: 1.34 })
    const g = buildLegacyAttendanceStatementGrid({ ...fakeStatementData(), rules: DEFAULT_RULE_CONFIG, payMethod: "monthly" })
    const T = 5 + 31
    expect([cell(g, T + 1, 9)?.text, cell(g, T + 1, 13)?.text]).toEqual(["前2小時", "加班時薪 ×1.334"])
    expect([cell(g, T + 2, 9)?.text, cell(g, T + 2, 13)?.text]).toEqual(["超過2小時", "加班時薪 ×1.667"])
    expect([cell(g, T + 3, 9)?.text, cell(g, T + 3, 13)?.text]).toEqual(["超過8小時", "加班時薪 ×2.67"])
  })
})

describe("員工端／月表匯出：SheetView.hourlyLayout 同一份版型", () => {
  const layout = hourlyLayoutOf(days, rules, "Asia/Taipei")
  it("hourlyLayoutOf：逐日 1-8／凌晨分鐘與格線相同；帶加班認定說明", () => {
    expect(layout.labels).toEqual(["1-8", "9-10", "11-12"])
    expect(layout.days["2026-11-03"]).toEqual({ regularMinutes: 180, segments: [180, 0, 0], earlyMorningMinutes: 0 })
    expect(layout.days["2026-11-11"]).toEqual({ regularMinutes: 480, segments: [480, 120, 30], earlyMorningMinutes: 90 })
    expect(layout.note).toContain("加班滿30分鐘才算加班")
  })
  it("沒有薪資制度時走正職紙本版（員工端月表沒有金額）；兼職走時薪版", () => {
    const base = fakeStatementData()
    const g = buildAttendanceStatementGrid({ ...base, period: "2026-11", attendance: { ...view, hourlyLayout: layout }, money: null, rules: null, payMethod: null })
    expect([0, 1, 2, 3, 7, 8, 9, 12, 13].map((c) => rowText(g, 4, 0, 13)[c])).toEqual(
      ["日期", "星期", "起", "迄", "請假", "加班", "超過2", "內容", "外出"],
    )
    expect(JSON.stringify(g)).toContain("加班半小時才算")
    const pt = buildAttendanceStatementGrid({ ...base, period: "2026-11", employee: { ...base.employee, employmentType: "parttime" }, attendance: { ...view, hourlyLayout: layout }, money: null, rules: null, payMethod: null })
    expect(rowText(pt, 4, 0, 8)).toEqual(["日期", "星期", "起", "迄", "1-8", "9-10", "11-12", "金額", "備註"])
  })
  it("月表 xlsx（後台／員工端下載）：時薪制員工輸出時薪 Excel 版型", async () => {
    const wb = await buildAttendanceWorkbook([{ ...view, employeeName: "測試員工甲", layoutKind: "hourly", hourlyLayout: layout, money: null }], {
      companyName: "測試公司",
      address: "測試地址",
      phone: "T:00",
      tz: "Asia/Taipei",
    })
    const ws = wb.worksheets[0]
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map((c) => String(ws.getRow(5).getCell(c).value ?? ""))).toEqual([
      "日期", "星期", "起", "迄", "1-8", "9-10", "11-12", "金額", "備註",
    ])
    const monthly = await buildAttendanceWorkbook([{ ...view, employeeName: "測試員工甲" }], { companyName: "測試公司", address: "", phone: "", tz: "Asia/Taipei" })
    expect(monthly.worksheets[0].getRow(5).getCell(5).value).not.toBe("1-8")
  })
})


describe("假日照法定（B）：非上班日時數不進三欄、備註寫日別、費率區依日別加列", () => {
  const off = (date: string, dayType: SheetDayView["dayType"], inHm: [number, number], outHm: [number, number], worked: number, effective: number, t = [0, 0, 0]): SheetDayView => ({
    ...day(date, inHm, outHm, worked, t[0], t[1], t[2]),
    dayType,
    overtime: { computed: effective, override: null, overrideReason: null, effective, tier1: t[0], tier2: t[1], tier3: t[2], beyondCap: 0 },
  })
  const hDays: SheetDayView[] = [
    day("2026-11-02", [9, 0], [18, 0], 480),
    off("2026-11-07", "rest_day", [9, 0], [19, 30], 570, 570, [120, 360, 90]), // 休息日 9.5h
    off("2026-11-08", "fixed_holiday", [9, 0], [13, 0], 240, 480, [480, 0, 0]), // 國定假日 4h（保底 8h）
    off("2026-11-14", "rest_day", [6, 0], [19, 30], 780, 780, [120, 360, 300]), // 休息日 13h（超過 12h）
  ]
  const layout = hourlyLayoutOf(hDays, rules, "Asia/Taipei", "hourly")
  it("hourlyLayoutOf：非上班日 segments 全 0、帶日別與實際分鐘（不含保底）", () => {
    expect(layout.days["2026-11-07"]).toMatchObject({ segments: [0, 0, 0], remark: "休息日出勤", holidayMinutes: 570 })
    expect(layout.days["2026-11-08"]).toMatchObject({ segments: [0, 0, 0], remark: "國定假日出勤（加倍，至少一日）", holidayMinutes: 240 })
    expect(layout.days["2026-11-02"]).toMatchObject({ segments: [480, 0, 0] })
    expect(layout.days["2026-11-02"].remark).toBeUndefined()
  })
  it("費率區：時薪制國定假日＝時薪 ×2；休息日依規則分段；看不到金額（payMethod 未帶）→ 中性標題", () => {
    const labels = layout.extraRates!.map((x) => x.label)
    expect(labels).toContain("國定假日1-8小時")
    expect(labels.some((l) => l.startsWith("休息日1-"))).toBe(true)
    expect(layout.extraRates!.find((x) => x.label === "國定假日1-8小時")).toMatchObject({ multiplier: 2, amountBase: "wage" })
    const neutral = hourlyLayoutOf(hDays, rules, "Asia/Taipei")
    expect(neutral.payMethod).toBeUndefined()
    expect(neutral.extraRates!.map((x) => x.label)).toContain("國定假日出勤")
    const monthly = hourlyLayoutOf(hDays, rules, "Asia/Taipei", "monthly")
    expect(monthly.extraRates!.map((x) => x.label)).toContain("國定假日（加發一日）")
    // 備註依制度（2026-12-11 驗收）：月薪＝加發一日；看不到金額＝中性
    expect(monthly.days["2026-11-08"].remark).toBe("國定假日出勤（加發一日）")
    expect(neutral.days["2026-11-08"].remark).toBe("國定假日出勤")
  })
  it("格線：非上班日三欄空白、備註「休息日出勤 9.5 小時」，超過 12 小時另註；總時數不含假日", () => {
    const base = fakeStatementData()
    const g = buildAttendanceStatementGrid({
      ...base,
      period: "2026-11",
      attendance: { ...view, days: hDays, hourlyLayout: layout },
      rules,
      payMethod: "hourly",
      money: { ...base.money!, hourlyWage: 200, overtimeHourlyBase: undefined, salaryRaise: undefined },
    })
    const r7 = 5 + 6
    expect([4, 5, 6].map((c) => cell(g, r7, c)?.value ?? null)).toEqual([null, null, null])
    expect(cell(g, r7, 8)?.text).toContain("休息日出勤 9.5 小時")
    expect(cell(g, 5 + 7, 8)?.text).toContain("國定假日出勤（加倍，至少一日） 4 小時")
    expect(cell(g, 5 + 13, 8)?.text).toContain("超過12小時 1 小時")
    const T = rowOf(g, "總時數")
    expect(cell(g, T, 4)?.value).toBe(8)
    expect(cell(g, T, 5)?.value).toBe(0)
    const rateLabels = [0, 1, 2, 3, 4, 5, 6].map((i) => cell(g, T + i, 7)?.text)
    expect(rateLabels).toContain("國定假日1-8小時")
    const hol = rateLabels.indexOf("國定假日1-8小時")
    expect(cell(g, T + hol, 8)?.value).toBe(400)
    // 費率列超過 3 列 → 薪資列往下推
    expect(rowOf(g, "姓  名")).toBeGreaterThan(T + 3)
  })
})

describe("月薪套用（A，excelCalcAppliesTo='all'）：1-8 只顯示、薪資＝固定本薪、加班依加班時薪基數、請假照扣", () => {
  const all = parseRuleConfig({ ...rules, payroll: { ...rules.payroll, excelCalcAppliesTo: "all" } })
  const monthlyDays: AttendanceDay[] = days.map((d) => ({
    date: d.date,
    workedMinutes: d.workedMinutes,
    lateMinutes: 0,
    overtimeMinutes: d.overtime.effective,
    nightMinutes: 0,
    dayType: "workday",
  }))
  // 11/3 請事假 4 小時（扣款＝時數 × 本薪÷240 × 比例 1）
  monthlyDays[1] = { ...monthlyDays[1], leaves: [{ code: "personal", minutes: 240, deductRate: 1 }] }
  const sal = { method: "monthly" as const, baseSalary: 37000 }
  const p = computePayslip(monthlyDays, sal, all)
  const pOff = computePayslip(monthlyDays, sal, rules)
  it("引擎：本俸固定 37,000（不隨 1-8 時數）、加班與請假扣款與 'hourly' 範圍相同；'all' 只多帶 hourlyRegularMinutes", () => {
    expect(p.base).toBe(37000)
    expect(p.overtimePay).toBe(pOff.overtimePay)
    expect(p.leaveDeduction).toBe(pOff.leaveDeduction)
    expect(p.hourlyRegularMinutes).toBe(38.5 * 60)
    expect(p.leaveDeduction).toBe(Math.round(4 * (37000 / 240) * 100) / 100)
    expect(pOff.hourlyRegularMinutes).toBeUndefined()
  })
  it("格線：費率第一列「本薪」、9-10／11-12＝加班時薪基數 × 倍率；薪資欄＝本薪；請假欄＝請假扣款", () => {
    const base = fakeStatementData()
    const otBase = 37000 / 240
    const g = buildHourlyAttendanceStatementGrid({
      ...base,
      period: "2026-11",
      attendance: view,
      rules: all,
      payMethod: "monthly",
      money: { ...base.money!, hourlyWage: otBase, overtimeHourlyBase: undefined, base: p.base, overtimePay: p.overtimePay, leaveDeduction: p.leaveDeduction, hourlyRegularMinutes: p.hourlyRegularMinutes, salaryRaise: undefined },
    })
    const T = rowOf(g, "總時數")
    expect(cell(g, T, 4)?.value).toBe(38.5)
    expect([cell(g, T, 7)?.text, cell(g, T, 8)?.text]).toEqual(["1-8小時（38.5 小時）", "本薪"])
    expect(cell(g, T + 1, 8)?.value).toBe(Math.round(otBase * 1.34 * 100) / 100)
    expect(cell(g, T + 2, 8)?.value).toBe(Math.round(otBase * 1.667 * 100) / 100)
    const H = rowOf(g, "姓  名")
    expect(cell(g, H + 1, 1)?.value).toBe(37000)
    expect(cell(g, H + 1, 4)?.value).toBe(p.overtimePay)
    expect(cell(g, H + 1, 5)?.value).toBe(p.leaveDeduction)
  })
})

describe("S2：凌晨加班至少 2 倍 → 統計表與薪資單對得起來", () => {
  const f = { wfhPunch: false, noNightPremium: true, earlyMorningDouble: true }
  // 18:00–03:00：工時 480＋加班 180（tier1 120、tier2 60），加班段 00–03 中凌晨 180
  const d = { ...day("2026-11-03", [18, 0], [27, 0], 660, 120, 60, 0), earlyMorning: { overtime: 180, worked: 180 } }
  it("凌晨改 ×2 的分鐘從 9-10／11-12 移出、凌晨欄顯示、費率區加「凌晨 ×2」列", () => {
    const layout = hourlyLayoutOf([d], rules, "Asia/Taipei", "hourly", f)
    const fig = layout.days["2026-11-03"]
    expect(fig.earlyDoubledMinutes).toBe(180)
    expect(fig.segments).toEqual([fig.segments![0], 0, 0])
    expect(fig.earlyMorningMinutes).toBe(180)
    expect(layout.extraRates![0]).toMatchObject({ multiplier: 2, amountBase: "ot" })
    expect(layout.extraRates![0].label).toContain("凌晨 ×2")
  })
  it("沒開：照舊（凌晨欄＝逐段打卡的凌晨分鐘、不加列）", () => {
    const layout = hourlyLayoutOf([d], rules, "Asia/Taipei", "hourly", null)
    const fig = layout.days["2026-11-03"]
    expect(fig.earlyDoubledMinutes).toBeUndefined()
    expect(fig.segments!.slice(1)).toEqual([120, 60])
    expect(fig.earlyMorningMinutes).toBe(180)
    expect((layout.extraRates ?? []).some((x) => x.label.includes("凌晨"))).toBe(false)
  })
})

describe("出勤統計表標示勞健保計費日數（2026-12-24）", () => {
  const texts = (g: StatementGrid) => JSON.stringify(g.cells)
  it.each([
    ["Excel 版型", buildHourlyAttendanceStatementGrid],
    ["月薪版型", buildAttendanceStatementGrid],
  ])("%s：不足整月才標，整月在職版面不變", (_name, build) => {
    const data = fakeStatementData()
    expect(texts(build(data))).not.toMatch(/勞保計費|本月免繳/)
    const partial = texts(build({ ...data, money: { ...data.money!, laborInsuranceDays: 10, healthInsuranceExempt: true } }))
    expect(partial).toContain("勞保計費 10 日、健保本月免繳")
  })
})
