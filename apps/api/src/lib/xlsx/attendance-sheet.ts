import { modernizeOtTierLabels } from "../../services/attendance-sheet-notes.js"
import type ExcelJS from "exceljs"
import { buildHourlyAttendanceStatementGrid } from "../statements/hourly-attendance-statement.js"
import { buildLegacyAttendanceStatementGrid } from "../statements/attendance-statement.js"
import { hourlyLeaveRows } from "../statements/payslip-statement.js"
import { moneyFromPreview } from "../statements/preview-money.js"
import type { StatementData } from "../statements/types.js"
import { writeStatementSheet } from "./statement-grid.js"
import type {
  SheetAnomaly,
  SheetDayView,
  SheetMoney,
  SheetStatus,
  SheetView,
} from "../../services/attendance-sheet-types.js"
import { insuranceDaysNote } from "../insurance-days.js"
import { formatLeaveDurationMinutes } from "../leave-duration.js"
import { addDaysKey, diffDaysKey, localParts, monthRangeKeys, weekdayOfKey } from "../tz.js"

/**
 * xlsx 出勤統計表產生器（純函式，不連 DB／不連 express）。
 *
 * 目標是重現老闆現在看的手工 Excel 版面（見
 * docs/test/fixtures/attendance-115-06/README.md 的欄位語意），一人一
 * worksheet、一份 workbook 可以裝全公司。輸入是 P1 的 `SheetView`
 * （services/attendance-sheet-types.ts）——逐日分鐘數欄位（workedMinutes /
 * leaveMinutes / overtime.tier1-3 / overtime.computed-override-effective）
 * 全部是分鐘，這裡統一用 `minutesToHours` 轉成 1 位小數的小時數再寫入儲存格；
 * `firstIn`/`lastOut` 是 UTC ISO 字串（DB `timestamp with time zone`，見
 * attendance-sheets.ts 的 `toDayView`），這裡用 `opts.tz` 換算成當地 h:mm。
 *
 * 日期／時間儲存格一律寫「真的」Excel 值＋numFmt（不是預先格式化的字串）：
 *   • 日期：UTC 午夜建構的 Date（exceljs 的序號換算是取 `date.getTime()`，
 *     UTC-based，跟主機時區無關，見 exceljs/lib/utils/utils.js dateToExcel）。
 *   • 時間：只需要「一天中的某個時刻」，用 Excel 紀元（1899-12-30）當日期部份、
 *     hh/mm 當時間部份；numFmt 是純 "h:mm"（無日期部份）時 Excel 只看小數部份，
 *     所以哪一天當底完全不影響顯示。
 * 兩者皆已用一支探測腳本實際 write→reload 驗證過往返正確（見任務回報）。
 *
 * M24（2026-09-23）：三個加班級距的欄名改由 `view.totals.otTierLabels` 帶進來
 * （規則的 tiers 決定，預設仍是 ≤2h／3-8h／9-12h）；逐日列多一欄「超額(另計)」
 * （M1 月加班上限之外、改為另行給付的分鐘），「內容」欄對在家工作日加前綴。
 */

// ─────────────────────────────────────────────────────────────────────────────
// Shared small utilities (re-exported via ./index.ts for P3's 年度總表)
// ─────────────────────────────────────────────────────────────────────────────

/** 民國年 = 西元年 − 1911。 */
export function toRocYear(year: number): number {
  return year - 1911
}

/** 分鐘 → 小時，四捨五入到小數 1 位（90 → 1.5；null/undefined 當 0）。 */
export function minutesToHours(minutes: number | null | undefined): number {
  return Math.round(((minutes ?? 0) / 60) * 10) / 10
}

/**
 * 通用表頭列樣式：粗體置中、淺灰底、細框線，套用在該列目前已寫值的每一格
 * （呼叫前請先把這一列的標籤都寫完）。供本檔的每個表頭列使用，也給 P3 的
 * 年度總表重用。
 */
export function applyHeaderStyle(row: ExcelJS.Row): void {
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { bold: true }
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true }
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE7E6E6" } }
    cell.border = {
      top: { style: "thin" },
      left: { style: "thin" },
      bottom: { style: "thin" },
      right: { style: "thin" },
    }
  })
}

/** SheetStatus → 中文（底部「狀態：」與月表其他畫面共用可從這裡拿）。 */
export const SHEET_STATUS_LABELS: Record<SheetStatus, string> = {
  draft: "草稿",
  submitted: "已送出",
  manager_reviewed: "主管已核",
  approved: "已核准",
  locked: "已鎖定",
  returned: "已退回",
}

/** 月累計加班警示文字（值＝已達的門檻小時數；門檻來自規則，預設 36／40／46）。 */
function otAlertLabel(alert: SheetView["totals"]["overtimeMonthlyAlert"]): string {
  if (alert === "none") return "無"
  if (alert === "36") return "已達 36 小時（第一階預警）"
  return Number(alert) >= 46 ? `已達 ${alert} 小時（法定單月上限）` : `已達 ${alert} 小時`
}

// ─────────────────────────────────────────────────────────────────────────────
// Local constants / helpers (not re-exported — attendance-sheet-specific)
// ─────────────────────────────────────────────────────────────────────────────

const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"] // weekdayOfKey(): 0=日…6=六

/**
 * M24：三個加班級距的欄名不再寫死，改由 `SheetView.totals.otTierLabels` 帶進來
 * （後端依規則的 `overtime.rules[weekday_ot].tiers` 產生）。舊快照／舊版 API 沒有
 * 這欄時退回預設值，輸出與手工 Excel 完全相同。
 */
const DEFAULT_OT_TIER_LABELS: [string, string, string] = ["前2小時", "超過2小時", "超過8小時"]

function otTierLabelsOf(view: SheetView): [string, string, string] {
  // 舊快照的「≤2h／3-8h／9-12h」換成新欄名格式（2026-12-11）。
  const raw = modernizeOtTierLabels(view.totals.otTierLabels)
  if (!Array.isArray(raw) || raw.length < 3) return DEFAULT_OT_TIER_LABELS
  return [
    String(raw[0] ?? DEFAULT_OT_TIER_LABELS[0]),
    String(raw[1] ?? DEFAULT_OT_TIER_LABELS[1]),
    String(raw[2] ?? DEFAULT_OT_TIER_LABELS[2]),
  ]
}

/** 逐日列的表頭（13 欄）。第 6–8 欄是加班級距、第 9 欄是 M1 的超額（另計）。 */
function headersFor(labels: [string, string, string]): string[] {
  return [
    "日期",
    "星期",
    "起",
    "迄",
    "請假",
    labels[0],
    labels[1],
    labels[2],
    "超額(另計)",
    "內容",
    "外出／專案",
    "備註",
    "待確認",
  ]
}

const COLUMN_COUNT = 13
const COLUMN_WIDTHS = [8, 5, 8, 8, 9, 9, 9, 9, 10, 16, 14, 18, 20, 2, 14, 16, 2, 14, 16, 2, 14, 16]

const FILL_HOLIDAY = "FFF2F2F2" // 假日列淡灰底
const FILL_WARN = "FFFFEB9C" // warn 淡黃底（Excel 內建「注意」色）
const FILL_ERROR = "FFFFC7CE" // error 淡紅底（Excel 內建「不佳」色）

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

/** UTC 午夜建構的 Date（純日期儲存格；見檔頭註解）。 */
function excelDateOnly(dateKey: string): Date {
  const [y, m, d] = dateKey.split("-").map(Number)
  return new Date(Date.UTC(y, m - 1, d))
}

/** Excel 紀元當日期部份、hh:mm 當時間部份（純時間儲存格；見檔頭註解）。 */
function excelTimeOnly(hh: number, mm: number): Date {
  return new Date(Date.UTC(1899, 11, 30, hh, mm, 0))
}

interface LocalClock {
  hh: number
  mm: number
  dateKey: string
}

/** UTC ISO 字串（或 null）→ 該 tz 的 wall-clock 時刻。 */
function resolveClock(iso: string | null, tz: string): LocalClock | null {
  if (!iso) return null
  const p = localParts(iso, tz)
  return { hh: p.hh, mm: p.mm, dateKey: p.date }
}

/** period ('YYYY-MM') 涵蓋的每一個 'YYYY-MM-DD'，由頭到尾。 */
function daysInPeriod(period: string): string[] {
  const { from, to } = monthRangeKeys(period)
  const span = diffDaysKey(from, to)
  const out: string[] = []
  for (let i = 0; i <= span; i += 1) out.push(addDaysKey(from, i))
  return out
}

/** view.days 沒有涵蓋到的日期（理論上 P1 服務永遠整月都有列；這裡是防呆)。 */
function fallbackDay(date: string): SheetDayView {
  const weekday = weekdayOfKey(date)
  return {
    date,
    weekday,
    // 防呆列沒有租戶設定可看：依預設週休（週日例假、週六休息日）。
    dayType: weekday === 0 ? "regular_leave" : weekday === 6 ? "rest_day" : "workday",
    firstIn: null,
    lastOut: null,
    workedMinutes: 0,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    outingMinutes: 0,
    leaveMinutes: 0,
    leaveSummary: null,
    wfh: false,
    overtime: { computed: 0, override: null, overrideReason: null, effective: 0, tier1: 0, tier2: 0, tier3: 0, beyondCap: 0 },
    content: null,
    outingNote: null,
    projectId: null,
    projectName: null,
    note: null,
    anomalyAck: null,
    anomalies: [],
  }
}

/** error > warn > 無 — 依當日異常的最高嚴重度決定要不要蓋掉假日的淺灰。 */
function anomalyFill(anomalies: SheetAnomaly[]): string | null {
  if (anomalies.some((a) => a.severity === "error")) return FILL_ERROR
  if (anomalies.some((a) => a.severity === "warn")) return FILL_WARN
  return null
}

function rowFill(day: SheetDayView): string | null {
  return anomalyFill(day.anomalies) ?? (day.dayType !== "workday" ? FILL_HOLIDAY : null)
}

function fillRow(row: ExcelJS.Row, argb: string | null, colCount: number): void {
  if (!argb) return
  for (let c = 1; c <= colCount; c += 1) {
    row.getCell(c).fill = { type: "pattern", pattern: "solid", fgColor: { argb } }
  }
}

/** Excel 合法 sheet 名：去掉 \ / ? * [ ] ':'、截到 31 字，同名加序號。 */
function sanitizeSheetName(name: string): string {
  const cleaned = (name || "sheet").replace(/[\\/?*[\]:]/g, "").trim()
  return (cleaned || "sheet").slice(0, 31)
}

function uniqueSheetName(used: Set<string>, name: string): string {
  const base = sanitizeSheetName(name)
  if (!used.has(base)) {
    used.add(base)
    return base
  }
  let n = 2
  let candidate = `${base.slice(0, 31 - String(n).length - 1)} ${n}`
  while (used.has(candidate)) {
    n += 1
    candidate = `${base.slice(0, 31 - String(n).length - 1)} ${n}`
  }
  used.add(candidate)
  return candidate
}

// ─────────────────────────────────────────────────────────────────────────────
// Section writers
// ─────────────────────────────────────────────────────────────────────────────

function writeLetterhead(
  ws: ExcelJS.Worksheet,
  view: SheetView,
  opts: { companyName: string; address: string; phone: string },
): void {
  const [yearStr, monthStr] = view.period.split("-")
  const rocYear = toRocYear(Number(yearStr))
  const month = Number(monthStr)

  const titleRows: string[] = [opts.companyName, opts.address, opts.phone]
  titleRows.forEach((text, idx) => {
    const r = idx + 1
    ws.mergeCells(`A${r}:I${r}`)
    const cell = ws.getCell(`A${r}`)
    cell.value = text
    cell.alignment = { horizontal: "center" }
    if (r === 1) cell.font = { bold: true, size: 14 }
  })

  ws.mergeCells("A4:I4")
  const titleCell = ws.getCell("A4")
  titleCell.value = `${rocYear}年${month}月  出勤統計表-${view.employeeName}`
  titleCell.font = { bold: true, size: 12 }
  titleCell.alignment = { horizontal: "center" }
}

function writeHeaderRow(ws: ExcelJS.Worksheet, labels: [string, string, string]): void {
  const row = ws.getRow(5)
  headersFor(labels).forEach((label, idx) => {
    row.getCell(idx + 1).value = label
  })
  applyHeaderStyle(row)
}

/** 寫逐日列（列 6 起，整月每天都列）；回傳下一個可用的空白列號。 */
function writeDayRows(ws: ExcelJS.Worksheet, view: SheetView, tz: string): number {
  const byDate = new Map<string, SheetDayView>()
  for (const d of view.days) byDate.set(d.date, d)

  const orderedDates = daysInPeriod(view.period)
  const rows: SheetDayView[] = []
  for (const date of orderedDates) {
    const day = byDate.get(date)
    rows.push(day ?? fallbackDay(date))
    byDate.delete(date)
  }
  // 理論上不該發生（P1 的 SheetView.days 涵蓋整月），但如果 view.days 帶了period
  // 範圍外的日期（防呆／未來 edge case），照日期排序原樣附加在月底之後，不悄悄丟資料。
  const extra = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date))
  rows.push(...extra)

  let r = 6
  for (const day of rows) {
    const row = ws.getRow(r)
    const dateCell = row.getCell(1)
    dateCell.value = excelDateOnly(day.date)
    dateCell.numFmt = "m/d"
    row.getCell(2).value = WEEKDAY_LABELS[day.weekday] ?? ""

    const inClock = resolveClock(day.firstIn, tz)
    const outClock = resolveClock(day.lastOut, tz)
    if (inClock) {
      const c = row.getCell(3)
      c.value = excelTimeOnly(inClock.hh, inClock.mm)
      c.numFmt = "h:mm"
    }
    let crossedMidnight = false
    if (outClock) {
      const c = row.getCell(4)
      c.value = excelTimeOnly(outClock.hh, outClock.mm)
      c.numFmt = "h:mm"
      crossedMidnight = !!(inClock && outClock.dateKey !== inClock.dateKey)
    }

    const leaveCell = row.getCell(5)
    leaveCell.value = minutesToHours(day.leaveMinutes)
    leaveCell.numFmt = "0.0"

    const ot = day.overtime
    const tier1Cell = row.getCell(6)
    tier1Cell.value = minutesToHours(ot.tier1)
    tier1Cell.numFmt = "0.0"
    // override 只有「日總量」一個數字（無分級 override），註解固定寫在
    // (≤2h) 欄——見任務回報的取捨說明。
    if (ot.override !== null && ot.override !== undefined) {
      const sys = minutesToHours(ot.computed).toFixed(1)
      const eff = minutesToHours(ot.effective).toFixed(1)
      tier1Cell.note = `系統 ${sys} → 覆寫 ${eff}：${ot.overrideReason ?? ""}`
    }
    const tier2Cell = row.getCell(7)
    tier2Cell.value = minutesToHours(ot.tier2)
    tier2Cell.numFmt = "0.0"
    const tier3Cell = row.getCell(8)
    tier3Cell.value = minutesToHours(ot.tier3)
    tier3Cell.numFmt = "0.0"
    // M1 超額（另計）：已含在左邊三欄的加班時數裡，但不計加班費、另行給付。
    const beyondCell = row.getCell(9)
    beyondCell.value = minutesToHours(ot.beyondCap ?? 0)
    beyondCell.numFmt = "0.0"

    // M2：在家工作的日子在「內容」欄前面標出來（工時是認列的，不是打卡來的）。
    // 2026-10-17 晚餐勾選（規則「有勾才扣」）：當天有用公司晚餐也標在「內容」欄（扣了幾分看異常欄的 meal_deducted）。
    const dinnerNote = day.dinner?.optIn && day.dinner.taken === true ? "有晚餐" : ""
    // 2026-12-10：例假／國定假日「取高者」的計價基準（例「依休息日分段計價」），說明三欄為何不是法定 8h 一欄。
    const pricingNote = ot.pricing?.label ?? ""
    const content = [pricingNote, dinnerNote, day.content ?? ""].filter((v) => v).join("／")
    row.getCell(10).value = day.wfh ? (content ? `在家工作／${content}` : "在家工作") : content
    row.getCell(11).value = day.outingNote ?? day.projectName ?? ""
    row.getCell(12).value = crossedMidnight ? `${day.note ?? ""}(隔日)`.trim() : (day.note ?? "")
    row.getCell(13).value = day.anomalies.map((a) => a.message).join("; ")

    fillRow(row, rowFill(day), COLUMN_COUNT)
    r += 1
  }
  return r
}

/**
 * 彙總區：一列標籤（bold）＋一列數值，回傳下一個可用的空白列號。
 *
 * 請假時數顯示成天＋時（2026-10-11）：逐日「請假」欄與「請假合計」**維持數字（小時）**——這張表照手工 Excel
 * 的版面做、數字會被拿去加總對帳，換成文字會破壞可加總性——另在第 13 欄加一格「請假合計(天時)」文字
 * （例「3 天」「1 天 4 時」，1 天 ＝ `hoursPerDay` 小時，預設 8）給人看。
 */
function writeSummarySection(
  ws: ExcelJS.Worksheet,
  startRow: number,
  totals: SheetView["totals"],
  labels: [string, string, string],
  outingMinutes: number,
  hoursPerDay?: number,
): number {
  const headerLabels = [
    "請假合計",
    `${labels[0]} 合計`,
    `${labels[1]} 合計`,
    `${labels[2]} 合計`,
    "加班總時數",
    "超額(另計)合計",
    "出勤天數",
    "遲到分鐘",
    "早退分鐘",
    "月累計加班提醒",
    "出勤工時",
    "外出時數",
    "請假合計(天時)",
  ]
  const labelRow = ws.getRow(startRow)
  headerLabels.forEach((label, idx) => (labelRow.getCell(idx + 1).value = label))
  applyHeaderStyle(labelRow)

  const valueRow = ws.getRow(startRow + 1)
  const hourCols = [
    minutesToHours(totals.leaveMinutes),
    minutesToHours(totals.otTier1),
    minutesToHours(totals.otTier2),
    minutesToHours(totals.otTier3),
    minutesToHours(totals.otTotal),
    minutesToHours(totals.overtimeBeyondCapMinutes ?? 0),
  ]
  hourCols.forEach((v, idx) => {
    const c = valueRow.getCell(idx + 1)
    c.value = v
    c.numFmt = "0.0"
  })
  const daysCell = valueRow.getCell(7)
  daysCell.value = totals.attendanceDays
  daysCell.numFmt = "0"
  const lateCell = valueRow.getCell(8)
  lateCell.value = totals.lateMinutes
  lateCell.numFmt = "0"
  const earlyCell = valueRow.getCell(9)
  earlyCell.value = totals.earlyLeaveMinutes
  earlyCell.numFmt = "0"
  valueRow.getCell(10).value = otAlertLabel(totals.overtimeMonthlyAlert)
  valueRow.getCell(11).value = minutesToHours(totals.workedMinutes)
  valueRow.getCell(11).numFmt = "0.0"
  valueRow.getCell(12).value = minutesToHours(outingMinutes)
  valueRow.getCell(12).numFmt = "0.0"
  valueRow.getCell(13).value = formatLeaveDurationMinutes(totals.leaveMinutes, hoursPerDay)

  return startRow + 2
}

/** 薪資明細（只有 money 非 null 才輸出）；回傳下一個可用的空白列號。 */
function writeMoneySection(
  ws: ExcelJS.Worksheet,
  view: SheetView,
  money: SheetMoney | null,
  tierLabels: [string, string, string],
): void {
  if (!money) return

  ws.mergeCells("O5:V5")
  ws.getCell("O5").value = "薪資明細表"
  ws.getCell("O5").font = { bold: true, size: 12 }
  ws.getCell("O5").alignment = { horizontal: "center" }
  const metadata = [
    ["職稱", view.title ?? "—", "姓名", view.employeeName, "月份", view.period, "到職日", view.hireDate ?? "—"],
    // 加班費的時薪基數：月薪制含計入加班基數的固定津貼時改標「加班時薪基數」（2026-11-08），否則照舊「基準時薪」。
    money.overtimeHourlyBase !== undefined
      ? ["工號", view.employeeNo ?? "—", "部門", view.department ?? "—", "加班時薪基數", money.overtimeHourlyBase]
      : ["工號", view.employeeNo ?? "—", "部門", view.department ?? "—", "基準時薪", money.hourlyWage],
  ]
  metadata.forEach((values, rowIndex) => {
    const rowNumber = 6 + rowIndex
    const columns = rowIndex === 0 ? [15, 16, 17, 18, 19, 20, 21, 22] : [15, 16, 18, 19, 21, 22]
    values.forEach((value, index) => {
      const cell = ws.getRow(rowNumber).getCell(columns[index])
      cell.value = value
      if (index % 2 === 0) cell.font = { bold: true }
    })
  })
  ws.getCell("V7").numFmt = "#,##0.00"

  const sections = [
    { header: "應發項目", labelCol: 15, valueCol: 16, rows: [
      // 時薪制本俸逐日取整有開（2026-12-11）：標出計薪正常工時（本薪＝工時 × 時薪）；沒開照舊「本薪」。
      [money.hourlyRegularMinutes !== undefined ? `本薪(${Math.round((money.hourlyRegularMinutes / 60) * 100) / 100}h)` : "本薪", money.base],
      // 時薪制給薪假工資（含特休日出勤補足；2026-12-15）：已在應發合計，另列；月薪／日薪沒有＝不多列。
      ...hourlyLeaveRows(money).map((r) => [r.label, r.amount ?? 0] as [string, number]),
      [`加班費(${tierLabels[0]})`, money.otPayByTier.tier1],
      [`加班費(${tierLabels[1]})`, money.otPayByTier.tier2],
      [`加班費(${tierLabels[2]})`, money.otPayByTier.tier3],
      ["夜間加給", money.nightPay],
      ["全勤獎金", money.attendanceBonus],
      ["定額補貼", money.allowances],
      // 課稅補發（前期更正；2026-12-15 驗收 I）：已在應發合計，沒有就不出列（版面與以前相同）。
      ...(money.adjustmentEarnings ? ([["課稅補發", money.adjustmentEarnings]] as Array<[string, number]>) : []),
      ["應發合計", money.gross],
    ] as Array<[string, number | undefined]> },
    { header: "應扣項目", labelCol: 18, valueCol: 19, rows: [
      [`勞保自付${insuranceDaysNote(money).labor}`, money.laborInsurance],
      [`健保自付${insuranceDaysNote(money).health}`, money.healthInsurance],
      ["勞退自提", money.pensionVoluntary],
      ["預支扣回", money.advance],
      ["請假扣款", money.leaveDeduction],
      ["遲到早退扣款", money.lateEarlyDeduction],
      ["應扣合計", money.totalDeductions],
    ] as Array<[string, number]> },
    { header: "實發明細", labelCol: 21, valueCol: 22, rows: [
      ["實發金額", money.net],
      ["代墊支出", money.expenses],
      ["薪資＋代墊", money.netPlusExpenses],
    ] as Array<[string, number]> },
  ]

  for (const section of sections) {
    const header = ws.getRow(9)
    for (const [column, value] of [[section.labelCol, section.header], [section.valueCol, "金額"]] as const) {
      const cell = header.getCell(column)
      cell.value = value
      cell.font = { bold: true }
      cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true }
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE7E6E6" } }
      cell.border = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } }
    }
    section.rows.forEach(([label, value], index) => {
      const row = ws.getRow(10 + index)
      row.getCell(section.labelCol).value = label
      row.getCell(section.valueCol).value = value == null ? "—" : value
      if (typeof value === "number") row.getCell(section.valueCol).numFmt = "#,##0.00"
      if (["應發合計", "應扣合計", "實發金額", "薪資＋代墊"].includes(label)) {
        row.getCell(section.labelCol).font = { bold: true }
        row.getCell(section.valueCol).font = { bold: true }
      }
    })
  }
}

function writeFooter(ws: ExcelJS.Worksheet, startRow: number, view: SheetView, tz: string): void {
  const now = localParts(new Date(), tz)
  const generatedAt = `${now.date} ${pad2(now.hh)}:${pad2(now.mm)}`
  ws.getCell(`A${startRow}`).value = `製表：系統自動產生 ${generatedAt}`
  ws.getCell(`A${startRow + 1}`).value = `狀態：${SHEET_STATUS_LABELS[view.status]}`
  const approvedText = view.approvedAt
    ? (() => {
        const p = localParts(view.approvedAt as string, tz)
        return `${p.date} ${pad2(p.hh)}:${pad2(p.mm)}`
      })()
    : "—"
  ws.getCell(`A${startRow + 2}`).value = `核准：${approvedText}`
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

export interface BuildAttendanceWorkbookOptions {
  companyName: string
  address: string
  phone: string
  /** IANA tz，用來把 firstIn/lastOut（UTC ISO）與「製表」時間換算成當地 h:mm。 */
  tz: string
  /** 1 天 ＝ 幾小時（規則 payroll.dailyRegularHours）：只用在彙總區「請假合計(天時)」；省略＝8。 */
  hoursPerDay?: number
}

/**
 * 一份 workbook，每個 SheetView 一個 worksheet（sheet 名＝姓名，重名加序號）。
 * 純函式：不吃 IO，`views` 為空陣列時回傳 0 個 worksheet 的空 workbook（不丟錯）。
 */
export async function buildAttendanceWorkbook(
  views: SheetView[],
  opts: BuildAttendanceWorkbookOptions,
): Promise<ExcelJS.Workbook> {
  // exceljs 只在真的要產生 workbook 時才載入（動態 import）：靜態 import 會讓每次 API
  // 冷啟動都付這筆載入成本，即使那次請求根本不需要 xlsx（見任務回報的冷啟動量測）。
  const { default: ExcelJSRuntime } = await import("exceljs")
  const wb = new ExcelJSRuntime.Workbook()
  wb.creator = opts.companyName
  wb.created = new Date()

  const usedNames = new Set<string>()
  for (const view of views) {
    const ws = wb.addWorksheet(uniqueSheetName(usedNames, view.employeeName))
    // 2026-12-28 版型分流：時薪／兼職匯出 1-8 版型；正職月薪匯出紙本欄位版型（李瓊英紙本）。
    // 舊版 API 沒有 layoutKind 時退回 hourlyLayout.payMethod 判斷。
    const kind = view.layoutKind ?? (view.hourlyLayout?.payMethod === "hourly" ? "hourly" : "fulltime")
    if (kind === "hourly") {
      writeStatementSheet(ws, buildHourlyAttendanceStatementGrid(hourlyStatementDataOf(view, opts)))
      continue
    }
    if (view.hourlyLayout) {
      writeStatementSheet(ws, buildLegacyAttendanceStatementGrid(statementDataOf(view, opts, "monthly")))
      continue
    }
    ws.columns = COLUMN_WIDTHS.map((width) => ({ width }))
    ws.views = [{ state: "frozen", ySplit: 5 }]
    ws.pageSetup = {
      paperSize: 9, // A4
      orientation: "landscape",
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
    }

    const tierLabels = otTierLabelsOf(view)
    writeLetterhead(ws, view, opts)
    writeHeaderRow(ws, tierLabels)
    const afterDays = writeDayRows(ws, view, opts.tz)
    const outingMinutes = view.days.reduce((sum, day) => sum + day.outingMinutes, 0)
    const afterSummary = writeSummarySection(ws, afterDays + 1, view.totals, tierLabels, outingMinutes, opts.hoursPerDay)
    writeMoneySection(ws, view, view.money, tierLabels)
    writeFooter(ws, afterSummary + 1, view, opts.tz)
  }

  return wb
}

/** 月表 → 出勤統計表的輸入（支出明細取月表帶的 expenseItems，沒帶＝「—」；沒有投保資料）。 */
function statementDataOf(view: SheetView, opts: BuildAttendanceWorkbookOptions, payMethod: string): StatementData {
  return {
    period: view.period,
    tz: opts.tz,
    employee: { id: view.employeeId, name: view.employeeName, empNo: view.employeeNo, title: view.title, hireDate: view.hireDate ?? null },
    company: { name: opts.companyName, address: opts.address, phone: opts.phone, taxId: view.companyTaxId ?? undefined },
    attendance: view,
    money: view.money ? moneyFromPreview(view.money) : null,
    expenses: view.expenseItems ?? null,
    salary: null,
    leaveNames: {},
    mealNote: "",
    payDate: null,
    insuredSince: null,
    payMethod,
  }
}

function hourlyStatementDataOf(view: SheetView, opts: BuildAttendanceWorkbookOptions): StatementData {
  return statementDataOf(view, opts, "hourly")
}

/** Workbook → Buffer（可直接當 HTTP body 送出，或存檔）。 */
export async function workbookToBuffer(wb: ExcelJS.Workbook): Promise<Buffer> {
  const data = await wb.xlsx.writeBuffer()
  return Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
}
