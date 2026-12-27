import { insuranceDaysRemark } from "../insurance-days.js"
import { localParts } from "../tz.js"
import { earlyMorningMinutes, hourlyLayoutOf, hourlyOvertimeNote, hourlyRegularMinutesOfSheetDay } from "../../services/hourly-sheet-layout.js"
import { hourlyStatementColumnsFor, otTierMultipliersFor } from "../../services/attendance-sheet-notes.js"
import {
  DAY_ROW_START,
  DAY_ROWS,
  allowanceTotal,
  letterheadRows,
  netPay,
  otherDeductionsNote,
  salaryRaiseNote,
  statementDays,
  type StatementDayInfo,
} from "./attendance-statement.js"
import { GridBuilder, MISSING_TEXT, STATEMENT_FONT, rocDate, rocPeriodShort, rocPeriodTitle, type CellInput, type StatementGrid } from "./grid.js"
import { expenseTotals, type StatementData, type StatementMoney } from "./types.js"

const HEADER_FILL = "#D6E3BC"
const YELLOW = "#FFFF00"
const RED = "#FF0000"

/** 紙本版欄寬（A–I，照業主紙本出勤支出統計表：日期｜星期｜起｜迄｜1-8｜9-10｜11-12｜金額｜備註）。 */
export const HOURLY_ATTENDANCE_COLUMN_WIDTHS = [11.8, 8.1, 7.5, 8.4, 9, 9, 9, 12.5, 30]
/** 逐日列最少列出的支出列數（原檔 3 列）。 */
const MIN_EXPENSE_ROWS = 3

function localHm(iso: string | null, tz: string): string | null {
  if (!iso) return null
  const p = localParts(iso, tz)
  return `${String(p.hh).padStart(2, "0")}:${String(p.mm).padStart(2, "0")}`
}

function hours2(minutes: number | null | undefined): number {
  return Math.round(((minutes ?? 0) / 60) * 100) / 100
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function sumFormat(n: number): "int" | "dec1" | "dec2" {
  const r = round2(n)
  if (Number.isInteger(r)) return "int"
  return Number.isInteger(r * 10) ? "dec1" : "dec2"
}

/**
 * A:I 版「備註」欄（2026-12-11 複驗）：舊 14 欄版有獨立欄位的資訊都併進來，不能遺失——
 * 假日名稱（沒有名稱的國定假日寫「國定假日」）、請假假別＋時數（「病假 1.5h」）、早退分鐘、外出地點、在家工作、
 * 例假／國定假日計價基準、當日內容。
 */
export function excelDayRemark(info: Pick<StatementDayInfo, "label" | "day" | "dayType">, hasHolidayRemark = false): string {
  const parts: string[] = []
  if (info.label) parts.push(info.label)
  else if (info.dayType === "fixed_holiday" && !hasHolidayRemark) parts.push("國定假日")
  const day = info.day
  if (day) {
    const leave = (day.leaveSummary ?? "")
      .split("；")
      .map((x) => x.trim())
      .filter(Boolean)
      .join("／")
    if (leave) parts.push(leave)
    else if ((day.leaveMinutes ?? 0) > 0) parts.push(`請假 ${hours2(day.leaveMinutes)}h`)
    if ((day.earlyLeaveMinutes ?? 0) > 0) parts.push(`早退 ${day.earlyLeaveMinutes} 分`)
    if (day.outingNote?.trim()) parts.push(`外出：${day.outingNote.trim()}`)
    if (day.wfh) parts.push("在家工作")
    if (day.overtime?.pricing?.label) parts.push(day.overtime.pricing.label)
    if (day.content) parts.push(day.content)
  }
  return parts.join("／")
}

/** 時薪制備註：加班認定（規則 overtime.rounding；沒有規則時用月表帶的說明）＋晚餐規則。不含油資。 */
export function hourlyStatementNote(data: Pick<StatementData, "rules" | "mealNote" | "attendance"> & { company?: StatementData["company"] }): string {
  const ot = data.rules ? hourlyOvertimeNote(data.rules) : (data.attendance?.hourlyLayout?.note ?? "")
  // 2026-12-11 業主 Excel：加班認定文字之後接「發票請打公司統編NO.xxxxxxxx」（統編取預設公司主檔；沒填＝不印）。
  const taxId = data.company?.taxId?.trim()
  return [ot, data.mealNote, taxId ? `發票請打公司統編NO.${taxId}` : null].filter(Boolean).join("；")
}

/** 紙本薪資列的欄（標題、起始欄、合併欄數）：A–I 九欄格線放紙本八欄，「加給」佔 G:H。 */
export const HOURLY_SUMMARY_COLUMNS: ReadonlyArray<readonly [label: string, col: number, span?: number]> = [
  ["姓  名", 0],
  ["薪  資", 1],
  ["勞保", 2],
  ["健保", 3],
  ["加班", 4],
  ["請假", 5],
  ["加給", 6, 2],
  ["實領", 8],
]

/**
 * 「加給」附註：紙本沒有獎金欄，全勤獎金與時薪制給薪假工資併在加給裡，這裡說明其中金額。都沒有＝null。純函式。
 * 例「加給含全勤獎金 1,000 元、給薪假 1,600 元（其中特休日出勤補足 800 元）」。
 */
export function hourlyAllowanceNote(money: Pick<StatementMoney, "attendanceBonus" | "hourlyLeavePay" | "ptoWorkTopUp">): string | null {
  const fmt = (n: number) => Math.round(n).toLocaleString("en-US")
  const parts: string[] = []
  if (money.attendanceBonus) parts.push(`全勤獎金 ${fmt(money.attendanceBonus)} 元`)
  if (money.hourlyLeavePay)
    parts.push(`給薪假 ${fmt(money.hourlyLeavePay)} 元${money.ptoWorkTopUp ? `（其中特休日出勤補足 ${fmt(money.ptoWorkTopUp)} 元）` : ""}`)
  return parts.length > 0 ? `加給含${parts.join("、")}` : null
}

/** 兼職（employees.employment_type）：與 services/employee-shifts.ts isPartTimeType 同一組值（這裡保持純函式、不引 DB 模組）。 */
function isPartTime(type: string | null | undefined): boolean {
  return typeof type === "string" && ["parttime", "part_time", "part-time", "兼職"].includes(type.trim().toLowerCase())
}

/**
 * 投保薪資列（2026-12-11 業主 Excel）：「115.3.26 投保薪資調整33000 115.4.21 投保薪資調整38200」（民國生效日、舊→新、空格分隔）；
 * 沒有調整歷程＝「投保薪資 N」；兼職加註「勞健保加保部分工時」。都沒有＝null。純函式。
 */
export function excelInsuredLine(
  salary: StatementData["salary"],
  employmentType: string | null | undefined,
): string | null {
  const adj = [...(salary?.insuredAdjustments ?? [])].sort((a, b) => a.effectiveOn.localeCompare(b.effectiveOn)).slice(-3)
  const base =
    adj.length > 0
      ? adj.map((i) => `${rocDate(i.effectiveOn)} 投保薪資調整${Math.round(i.laborInsuredSalary)}`).join(" ")
      : salary?.laborInsuredSalary
        ? `投保薪資 ${salary.laborInsuredSalary.toLocaleString("en-US")}`
        : null
  const parts = [base, isPartTime(employmentType) ? "勞健保加保部分工時" : null].filter(Boolean)
  return parts.length > 0 ? parts.join(" ") : null
}

/**
 * 時薪制出勤統計表（業主 Excel「115-11 出勤統計表」工作表「11月出勤」，列印 A:I）。純函式。
 *
 *   列 1–3 抬頭；列 4「115年11月 出勤統計表-姓名」（合併 A:I）；列 5 表頭「日期｜星期｜起｜迄｜1-8｜9-10｜11-12｜金額｜備註」（2026-12-27 紙本 9 欄，凌晨加班併入備註）；
 *   逐日 31 列（只顯示有出勤／請假的日子，其餘隱藏）；總時數列＋費率三列（「1-8小時｜200」「9-10小時｜268」「11-12小時｜時薪×第 2 段倍率」，
 *   時薪 × 規則倍率）；到職日／薪資月份／給付日期；薪資列（姓名｜薪資｜勞保｜健保｜加班｜請假｜加給｜實領；紙本沒有獎金欄，獎金／給薪假併入加給並附註）；
 *   支出／薪資+支出；備註；支出明細（日期｜金額｜內容(單價含稅)｜專案名稱）＋小計。
 * 「1-8」＝@hr/rules hourlyRegularMinutesOfDay（與薪資引擎本俸同一支）；「9-10」「11-12」＝月表加班第 1／2 段
 *（＝引擎計價段）；第 3 段（超過 8 小時加班）寫在當天備註。逐日「金額」欄原檔空白，系統也不填。
 */
export function buildHourlyAttendanceStatementGrid(data: StatementData): StatementGrid {
  const g = new GridBuilder()
  const money = data.money
  const name = data.employee.name
  const center = { align: "center" as const }
  const LAST = 8
  const rules = data.rules ?? null
  // 月表帶了時薪制版型（hourlyLayout，與後台／員工端畫面同一份數字）就用它；否則依規則現算。
  // 沒帶（舊呼叫端）且有規則 → 同一支 hourlyLayoutOf 現算（假日不進三欄、備註寫日別；薪資制度只在看得到金額時帶）。
  const layout =
    data.attendance?.hourlyLayout ??
    (data.attendance && data.rules ? hourlyLayoutOf(data.attendance.days, data.rules, data.tz, data.money ? (data.payMethod ?? null) : undefined) : null)
  const cols: { labels: readonly string[]; multipliers: ReadonlyArray<number | null> } = layout
    ? layout
    : rules
      ? hourlyStatementColumnsFor(rules)
      : { labels: ["1-8", "9-10", "11-12"], multipliers: [1, null, null] }
  const labels = cols.labels

  letterheadRows(g, data, LAST)
  g.set(3, 0, { value: `${rocPeriodTitle(data.period)}  出勤統計表-${name}`, colSpan: LAST + 1, size: 14, ...center })
  for (let c = 0; c <= LAST; c += 1) g.border(3, c, { bottom: "thin" })
  ;["日期", "星期", "起", "迄", labels[0], labels[1], labels[2] === "—" ? "" : labels[2], "金額", "備註"].forEach((label, c) =>
    g.set(4, c, { value: label, bold: true, fill: HEADER_FILL, ...center }),
  )
  g.thinGrid(4, 0, 4, LAST)

  const { infos, hiddenRows: baseHidden } = statementDays(data)
  // 時薪 Excel 只列有出勤／請假的日子：沒出勤的上班日也收起來（列印、匯出同樣隱藏；資料仍在）。
  const hiddenRows = Array.from(
    new Set([...baseHidden, ...infos.flatMap((info, i) => (info && !info.active ? [DAY_ROW_START + i] : []))]),
  ).sort((a, b) => a - b)
  const sum = { regular: 0, regularMinutes: 0, ot1: 0, early: 0, ot2: 0, ot3: 0, leave: 0 }
  const tier3Label = "超過8小時加班"
  infos.forEach((info, i) => {
    const r = DAY_ROW_START + i
    if (!info) {
      for (let c = 0; c <= LAST; c += 1) g.set(r, c, { value: null })
      return
    }
    const day = info.day
    const fill = info.fill ? { fill: info.fill } : {}
    const fig = layout?.days[info.date]
    // segments（2026-12-11）：三欄分鐘由 API 算好（假日照實際時數、超過 12 小時併入 11-12）；舊快照沒有 → 照舊欄位。
    const seg = fig?.segments
    const regMinutes = seg ? seg[0] : day ? (fig?.regularMinutes ?? hourlyRegularMinutesOfSheetDay(day, rules)) : 0
    const regular = hours2(regMinutes)
    const ot1 = hours2(seg ? seg[1] : day?.overtime?.tier1)
    const ot2 = hours2(seg ? seg[2] : day?.overtime?.tier2)
    // 第 3 段（超過 8 小時加班）不進三欄：寫在備註、費率區加列；非上班日整天寫在備註。
    // 凌晨加班至少 2 倍（2026-12-11）：當天改 ×2 的分鐘已從 9-10／11-12／第 3 段移出（fig.tier3Minutes）、寫在備註。
    const ot3 = fig?.remark ? 0 : hours2(fig?.tier3Minutes ?? day?.overtime?.tier3)
    const early = hours2(day ? (fig?.earlyMorningMinutes ?? day.earlyMorning?.worked ?? earlyMorningMinutes(day.firstIn, day.lastOut, info.date, data.tz)) : 0)
    sum.regular += regular
    sum.regularMinutes += regMinutes
    sum.ot1 += ot1
    sum.ot2 += ot2
    sum.early += early
    sum.ot3 += ot3
    sum.leave += hours2(day?.leaveMinutes)
    // 非上班日：時數不進三欄，寫在備註（驗收 2026-12-11：避免被誤讀成平日加班）；超過 12 小時另註（照付＋異常 daily_over_12h）。
    const hol = fig?.holidayMinutes ?? 0
    const remark = fig?.remark ? `${fig.remark} ${hours2(hol)} 小時` : ""
    const over12Min = fig?.remark ? hol - 720 : seg ? seg[0] + seg[1] + seg[2] + (fig?.tier3Minutes ?? day?.overtime?.tier3 ?? 0) + (fig?.earlyDoubledMinutes ?? 0) - 720 : 0
    const over12 = over12Min > 0 ? `超過12小時 ${hours2(over12Min)} 小時` : ""
    const earlyNote = early > 0 ? `凌晨加班 ${early} 小時` : ""
    const content = [excelDayRemark(info, !!remark), remark, over12, earlyNote, ot3 ? `${tier3Label} ${ot3} 小時` : ""].filter(Boolean).join("／")
    // 每日「金額」（2026-12-27 業主：欄位與紙本一模一樣、區間時數要有薪水統計）：
    // 時薪制＝1-8×時薪＋9-10／11-12／超過8小時×各段單價＋凌晨×2 段；月薪制 1-8 是本薪不逐日計價，金額只列加班段。
    // 非上班日（remark）時數不進三欄、金額空白（加發在薪資列「加班」，備註說明日別與時數）。看不到金額（money null）空白。
    const dayAmount = (() => {
      if (!data.money || fig?.remark) return null
      const wage0 = data.money.hourlyWage
      const otBase0 = data.money.overtimeHourlyBase ?? wage0
      const [, mm1, mm2] = cols.multipliers
      const m3 = rules ? otTierMultipliersFor(rules)[2] : null
      const salariedDay = (layout?.payMethod ?? data.payMethod ?? null) !== "hourly"
      let amt = salariedDay ? 0 : regular * wage0
      if (mm1 != null) amt += ot1 * otBase0 * mm1
      if (mm2 != null) amt += ot2 * otBase0 * mm2
      if (m3 != null) amt += ot3 * otBase0 * m3
      amt += hours2(fig?.earlyDoubledMinutes) * otBase0 * 2
      return amt > 0 ? round2(amt) : null
    })()
    g.set(r, 0, { value: info.date, format: "mdZh", ...center, ...fill })
    g.set(r, 1, { value: info.date, format: "weekdayZh", ...center, ...fill })
    g.set(r, 2, { value: localHm(day?.firstIn ?? null, data.tz), format: "hm", ...center, ...fill })
    g.set(r, 3, { value: localHm(day?.lastOut ?? null, data.tz), format: "hm", ...center, ...fill })
    g.set(r, 4, { value: regular || null, format: "general", ...center, ...fill })
    g.set(r, 5, { value: ot1 || null, format: "general", ...center, ...fill })
    g.set(r, 6, { value: ot2 || null, format: "general", ...center, ...fill })
    g.set(r, 7, { value: dayAmount, format: "intSp", money: true, ...center, ...fill })
    g.set(r, 8, { value: content, ...center, ...fill })
  })
  g.thinGrid(DAY_ROW_START, 0, DAY_ROW_START + DAY_ROWS - 1, LAST)

  const moneyCell = (value: number | null, extra: CellInput = {}): CellInput =>
    money ? { ...extra, value, money: true } : { ...extra, value: null, text: MISSING_TEXT, money: true }
  const wage = money ? money.hourlyWage : null
  const otBase = money ? (money.overtimeHourlyBase ?? money.hourlyWage) : null

  // 總時數＋費率三列（標題｜金額）
  const T = DAY_ROW_START + DAY_ROWS
  g.set(T, 3, { value: "總時數", ...center })
  ;[sum.regular, sum.ot1, sum.ot2].forEach((n, i) => g.set(T, 4 + i, { value: round2(n), format: sumFormat(n), ...center }))
  const rateRows: Array<{ label: string; amount: number | null; text?: string; subtotal?: number | null }> = []
  // 費率區第一列：時薪制＝時薪；月薪制等＝「本薪」（1-8 只列時數、不計價，2026-12-11 業主）。
  // 薪資制度只在看得到金額時才有（layout.payMethod／data.payMethod）；沒有 → 照金額欄（會計遮罩，不洩漏制度）。
  const payMethod = layout?.payMethod ?? data.payMethod ?? null
  const salaried = money != null && payMethod != null && payMethod !== "hourly"
  rateRows.push(
    salaried
      ? { label: `${labels[0]}小時（${round2(sum.regular)} 小時）`, amount: null, text: "本薪" }
      : { label: `${labels[0]}小時（${round2(sum.regular)} 小時）`, amount: wage, subtotal: wage != null ? sum.regular * wage : null },
  )
  const [, m1, m2] = cols.multipliers
  if (m1 != null)
    rateRows.push({ label: `${labels[1]}小時（${round2(sum.ot1)} 小時）`, amount: otBase != null ? otBase * m1 : null, subtotal: otBase != null ? sum.ot1 * otBase * m1 : null })
  if (m2 != null && labels[2] !== "—")
    rateRows.push({ label: `${labels[2]}小時（${round2(sum.ot2)} 小時）`, amount: otBase != null ? otBase * m2 : null, subtotal: otBase != null ? sum.ot2 * otBase * m2 : null })
  // 第 3 段（超過 8 小時加班）當月有時數才加列（2026-12-11 複驗：舊版有、新版不能沒有對應費率）。
  if (sum.ot3 > 0) {
    const m3 = rules ? otTierMultipliersFor(rules)[2] : null
    rateRows.push({ label: `${tier3Label}（${round2(sum.ot3)} 小時）`, amount: otBase != null && m3 != null ? otBase * m3 : null, subtotal: otBase != null && m3 != null ? sum.ot3 * otBase * m3 : null })
  }
  for (const x of layout?.extraRates ?? []) {
    const base = x.amountBase === "wage" ? wage : otBase
    rateRows.push({ label: x.label, amount: base != null ? base * x.multiplier * (x.perDayHours ?? 1) : null })
  }
  rateRows.forEach((row, i) => {
    g.set(T + i, 7, { value: row.label, ...center })
    // 單價＋區間小計（時數×單價）：紙本只印單價，業主 2026-12-27 要求各區間薪水統計一併列出。
    const fmt = (n: number) => Math.round(n).toLocaleString("en-US")
    g.set(
      T + i,
      8,
      row.text
        ? { value: row.text, ...center }
        : money
          ? {
              value: row.amount != null ? Math.round(row.amount * 100) / 100 : null,
              text:
                row.amount != null
                  ? row.subtotal != null
                    ? `單價 ${fmt(row.amount)}，小計 ${fmt(row.subtotal)}`
                    : fmt(row.amount)
                  : undefined,
              money: true,
              ...center,
            }
          : moneyCell(null, { ...center }),
    )
  })

  g.set(T + 1, 0, { value: "到職日：", ...center })
  g.set(T + 1, 1, { value: rocDate(data.employee.hireDate), align: "left" })
  g.set(T + 1, 3, { value: "薪資月份:", align: "right" })
  g.set(T + 1, 4, { value: rocPeriodShort(data.period), align: "left" })
  g.set(T + 2, 0, { value: "給付日期:", ...center })
  g.set(T + 2, 1, { value: rocDate(data.payDate), align: "left" })
  // 請假時數合計（舊 14 欄版「請假」欄合計；逐日假別＋時數在備註）。
  g.set(T + 2, 3, { value: "請假時數:", align: "right" })
  g.set(T + 2, 4, { value: round2(sum.leave), format: sumFormat(sum.leave), align: "left" })

  // 薪資列（費率列超過 3 列時往下推）
  const H = T + Math.max(3, rateRows.length)
  // 紙本薪資列（2026-12-28 張祐婷紙本）：姓名｜薪資｜勞保｜健保｜加班｜請假｜加給｜實領——紙本沒有「獎金」欄。
  // 全勤獎金、給薪假工資都併入「加給」（G:H 合併），附註列說明其中金額。
  // 加給＝應發 − 本薪 − 加班 ＋ 免稅津貼 → 薪資＋加班＋加給 − 勞保 − 健保 − 請假 − 其他扣款＝實領。
  HOURLY_SUMMARY_COLUMNS.forEach(([label, c, span]) => g.set(H, c, { value: label, ...center, ...(span ? { colSpan: span } : {}) }))
  g.set(H + 1, 0, { value: name, ...center })
  const raise = money?.salaryRaise
  g.set(H + 1, 1, moneyCell(raise ? raise.prevBase : (money?.base ?? null), { format: "intSp", ...center }))
  g.set(H + 1, 2, moneyCell(money?.laborInsurance ?? null, { format: "intSp", ...center }))
  g.set(H + 1, 3, moneyCell(money?.healthInsurance ?? null, { format: "intSp", ...center }))
  g.set(H + 1, 4, moneyCell(money?.overtimePay ?? null, { format: "intSp", ...center }))
  g.set(H + 1, 5, moneyCell(money ? money.leaveDeduction || null : null, { format: "intSp", ...center }))
  g.set(H + 1, 6, moneyCell(money ? allowanceTotal(money) || null : null, { format: "intSp", colSpan: 2, ...center }))
  g.set(H + 1, 8, moneyCell(money ? netPay(money) : null, { format: "intSp", bold: true, color: RED, ...center }))
  g.thinGrid(H, 0, H + 1, LAST)

  // 附註列：調薪差額、其他扣款、「1-8」合計與薪資單計薪工時不一致、投保薪資
  const notes = [
    salaryRaiseNote(raise),
    // 「加給」併入的全勤獎金／給薪假工資（含特休日出勤補足，2026-12-15 驗收 F）。
    money ? hourlyAllowanceNote(money) : null,
    insuranceDaysRemark(money),
    money ? otherDeductionsNote(money) : null,
    money?.insuranceBorneByEmployer ? `勞健保自付額由公司負擔 ${Math.round(money.insuranceBorneByEmployer).toLocaleString("en-US")} 元` : null,
  ]
  if (money?.hourlyRegularMinutes != null && Math.abs(money.hourlyRegularMinutes - sum.regularMinutes) > 0.5)
    notes.push(`計薪正常工時 ${hours2(money.hourlyRegularMinutes)} 小時（與上表「${labels[0]}」合計不同，以薪資單為準）`)
  const noteText = notes.filter((n): n is string => !!n).join("；")
  const insuredLine = excelInsuredLine(data.salary, data.employee.employmentType)
  g.set(H + 2, 0, {
    value: [noteText, insuredLine].filter(Boolean).join("　"),
    colSpan: LAST + 1,
    align: "left",
    size: 10,
    money: true,
    ...(noteText ? { color: RED } : {}),
  })

  // 支出／薪資+支出
  const S = H + 3
  const { total: expenseTotal, pending: expensePending } = expenseTotals(data.expenses)
  g.set(S, 0, { value: "支出：", ...center })
  g.set(S, 1, {
    value: data.expenses ? expenseTotal : null,
    text: data.expenses ? undefined : MISSING_TEXT,
    format: "intSp",
    bold: true,
    color: RED,
    align: "left",
    fill: YELLOW,
  })
  if (data.expenses && expensePending > 0)
    g.set(S, 2, { value: `（含待核銷 ${expensePending.toLocaleString("en-US")}）`, colSpan: 5, align: "left", color: RED, size: 10 })
  g.set(S, 7, { value: "薪資+支出", ...center })
  const salaryPlus =
    money?.source === "payslip"
      ? money.netWithExpenses + (data.expenses ? expensePending : 0)
      : money && data.expenses
        ? netPay(money) + expenseTotal
        : null
  g.set(S, 8, {
    ...moneyCell(salaryPlus, { format: "intSp", bold: true, color: RED, ...center, fill: YELLOW }),
    ...(salaryPlus == null ? { value: null, text: MISSING_TEXT } : {}),
  })

  // 備註
  g.set(S + 1, 0, { value: "備註：", ...center })
  g.set(S + 1, 1, { value: hourlyStatementNote(data), colSpan: LAST, align: "left" })
  if (data.attendance?.frozen && infos.some((i) => i?.label))
    g.set(S + 2, 0, { value: "註：已核准凍結版本；假日名稱為目前行事曆資料", colSpan: LAST + 1, align: "left", size: 10 })

  // 支出明細
  const E = S + 3
  g.set(E, 0, { value: "日期", ...center })
  g.set(E, 1, { value: "金額", colSpan: 2, ...center })
  g.set(E, 3, { value: "內容(單價含稅)", colSpan: 5, ...center })
  g.set(E, 8, { value: "專案名稱", ...center })
  const items = data.expenses ?? []
  const rows = Math.max(MIN_EXPENSE_ROWS, items.length)
  for (let i = 0; i < rows; i += 1) {
    const e = items[i]
    const r = E + 1 + i
    g.set(r, 0, { value: e ? e.date : null, format: "md", ...center })
    g.set(r, 1, { value: e ? e.amount : null, format: "intSp", colSpan: 2, ...center })
    g.set(r, 3, { value: e ? `${e.description}${e.pending ? "（待核銷）" : ""}` : "", colSpan: 5, align: "left" })
    g.set(r, 8, { value: e?.project ?? "", ...center })
  }
  const SUB = E + 1 + rows
  g.set(SUB, 0, { value: "小計", ...center })
  g.set(SUB, 1, {
    value: data.expenses ? expenseTotal : null,
    text: data.expenses ? undefined : MISSING_TEXT,
    format: "intSp",
    colSpan: 2,
    ...center,
  })
  g.thinGrid(E, 0, SUB, LAST)

  // 表尾最後一行：H:I「製表：姓名」。
  const MAKER = SUB + 1
  g.set(MAKER, 7, { value: `製表：${name}`, colSpan: 2, align: "left" })

  const rowCount = MAKER + 1
  const rowHeights = Array.from({ length: rowCount }, (_, i) => (i >= DAY_ROW_START && i < T ? 21 : 22.35))
  return {
    kind: "attendance",
    title: `${rocPeriodTitle(data.period)}出勤統計表-${name}`,
    columns: HOURLY_ATTENDANCE_COLUMN_WIDTHS,
    rowHeights,
    font: STATEMENT_FONT,
    cells: g.build(),
    hiddenColumns: [],
    hiddenRows,
    page: {
      orientation: "portrait",
      paperSize: 9,
      printTitleRows: [1, 4],
      fit: "none",
      margins: { left: 0.51, right: 0.31, top: 0.35, bottom: 0.35 },
      printArea: `A1:I${rowCount}`,
    },
  }
}


export { earlyMorningMinutes }
