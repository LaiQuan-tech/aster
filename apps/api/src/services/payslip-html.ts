/**
 * 薪資條 Email 版面（M3，2026-09-23）——**純函式，不連 DB、不寄信**。
 *
 * 欄位與後台列印版（`apps/web/src/app/admin/payroll/_components/payslip-bits.tsx` 的 `printPayslip`）一致：
 * 應發（本薪／加班費／夜間加給／全勤獎金／定額補貼／應發合計）→ 應扣（勞保／健保／
 * 勞退自提／預支扣回／請假扣款／遲到早退扣款／應扣合計）→ 實發（代墊支出／實發金額），
 * 之後才是加班費分段與逐項明細。三段的順序與標題是驗收條件，改動前先看
 * `__tests__/payslip-html.test.ts`。
 *
 * 一次性加減項（前期更正；breakdown.adjustments）一筆一列、標題帶「(更正 YYYY-MM)」：課稅補發列在應發
 * （應發合計之前）、扣回列在應扣（應扣合計之前，金額顯示正值）、不課稅補發列在實發（實發金額之前，標「不計薪資所得」）。
 * 純文字版共用同一份資料列，所以兩版都列得出每一筆。
 *
 * 與列印版的兩個差別：
 *   ① **不含任何 `<script>`**（列印版結尾有 `window.print()`；信件裡的腳本不會執行，
 *      而且會被郵件服務判定成可疑內容）——測試直接斷言 html 不含 "<script"。
 *   ② 全部樣式寫成 inline style（`<style>` 區塊在多數郵件客戶端會被剝掉）。
 *
 * 金額一律 `toLocaleString("zh-TW")`（千分位、無小數），與畫面同一份格式；
 * 姓名／備註等自由文字一律 `esc()` 後才進 HTML。
 */

import { adjustmentDisplayLabel } from "@hr/rules"
import { insuranceDaysNote, partialInsuranceOf } from "../lib/insurance-days.js"

/** 薪資單上的一筆一次性加減項（前期更正；引擎 PayslipAdjustmentLine 的子集，舊薪資單沒有）。 */
export interface PayslipAdjustmentLike {
  label: string
  /** 帶正負號的原金額（正＝補發、負＝扣回）。 */
  amount: number
  taxable?: boolean
  /** 更正的月份 'YYYY-MM'；顯示為「(更正 YYYY-MM)」。 */
  relatedPeriod?: string | null
  /** earning＝課稅補發（列在應發）、deduction＝扣回（列在應扣）、non_taxable＝不課稅補發（列在實發）。 */
  treatment?: "earning" | "deduction" | "non_taxable"
}

/** 加班時薪基數括號說明：依實際含固定津貼／全勤獎金顯示；舊資料沒有旗標＝視為含固定津貼。 */
function overtimeBaseNote(b: { overtimeBaseIncludesAllowances?: boolean; overtimeBaseIncludesAttendanceBonus?: boolean }): string {
  const a = b.overtimeBaseIncludesAllowances
  const g = b.overtimeBaseIncludesAttendanceBonus
  if (a === undefined && g === undefined) return "（含固定津貼）"
  if (a && g) return "（含固定津貼與全勤獎金）"
  if (g) return "（含全勤獎金）"
  if (a) return "（含固定津貼）"
  return ""
}

/** 只取用得到的欄位，舊資料 breakdown 可能是 `{}`，全部 optional。 */
export interface PayslipBreakdownLike {
  hourlyWage?: number
  /** 加班類給付的時薪基數（月薪制含計入加班基數的固定津貼；2026-11-08）。 */
  overtimeHourlyBase?: number
  overtimeBaseIncludesAllowances?: boolean
  overtimeBaseIncludesAttendanceBonus?: boolean
  allowances?: number
  /** 時薪制給薪假工資（含特休日出勤補足；已含在 gross，2026-12-15）。只有時薪制有才帶。 */
  hourlyLeavePay?: number
  /** hourlyLeavePay 裡「特休日出勤補足」的部分。 */
  ptoWorkTopUp?: number
  laborInsurance?: number
  /** 法定勞健保的計算依據；這裡只用計費日數。 */
  insuredSalary?: { laborDays?: number; healthCharged?: boolean }
  healthInsurance?: number
  pensionVoluntary?: number
  advance?: number
  leaveDeduction?: number
  lateEarlyDeduction?: number
  totalDeductions?: number
  expenses?: number
  net?: number
  overtimeSegments?: Array<{ when: string; multiplier: number; hours: number; amount: number }>
  /** 逐假別請假彙總（天數＋扣款／給薪金額；2026-12-27，舊薪資單沒有）。 */
  leaveSummary?: Array<{
    code: string; name?: string; minutes: number; hours: number; days: number
    deductRates: number[]; deduction: number; paidAmount: number
  }>
  lines?: Array<{ label: string; amount: number }>
  /** 調薪中（2026-11-17）：本薪列顯示 prevBase，另列「調薪差額」diff（base＝新本薪）。 */
  salaryRaise?: { prevBase: number; newBase: number; diff: number; since?: string }
  /** 一次性加減項（前期更正）；只有本期有加減項的薪資單才有。 */
  adjustments?: PayslipAdjustmentLike[]
  /** 員工固定津貼（2026-11-08）；只有本期有有效津貼的薪資單才有。 */
  fixedAllowances?: Array<{ name: string; amount: number; taxableAmount?: number; taxFreeAmount?: number }>
  /** 雇主勞退提撥（公司負擔，不從實發扣除）；只有有投保薪資的薪資單才有。 */
  employerPension?: number
  employerPensionRate?: number
  pensionWage?: number
  /** 勞退提繳日數（月中到職／離職才有）。 */
  pensionDays?: number
}

/** PostgREST 的 numeric 欄位回字串；這裡一律接受 string | number | null。 */
export interface PayslipLike {
  period: string
  base?: string | number | null
  overtime_pay?: string | number | null
  night_pay?: string | number | null
  attendance_bonus?: string | number | null
  gross?: string | number | null
  status?: string | null
}

export interface RenderPayslipInput {
  payslip: PayslipLike
  employeeName: string
  empNo?: string | null
  breakdown?: PayslipBreakdownLike | null
  /** 信尾署名（租戶名稱）；省略＝不加署名段。 */
  appName?: string | null
  /** 線上查看網址（`<WEB_URL>/ess/payslips`，寄信端用 auth-invite.webUrl 組）；省略＝不加這一行。 */
  onlineUrl?: string | null
}

const OT_LABEL: Record<string, string> = {
  weekday_ot: "平日加班",
  rest_day: "休息日",
  regular_leave: "例假",
  fixed_holiday: "國定假日",
}

/** 數字化：字串 numeric、null、NaN 一律當 0（與畫面 `n()` 同語意）。 */
function n(v: string | number | null | undefined): number {
  const x = typeof v === "number" ? v : Number(v)
  return Number.isFinite(x) ? x : 0
}

/** 金額格式：千分位、無小數（與畫面 `money()` 同一份）。 */
export function money(v: number): string {
  return Math.round(v).toLocaleString("zh-TW")
}

/** 時薪（基準時薪、加班時薪基數）一律 2 位小數，與後台列印、薪資明細 Excel、月表 xlsx／卡片同一個口徑。 */
export function hourlyRate(v: number): string {
  return v.toLocaleString("zh-TW", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** HTML escape（與畫面列印版的 `esc()` 同一份，另補上引號）。 */
export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/** 實發：有 breakdown.net 用引擎算的；沒有就等於應發（舊資料沒扣項）。 */
export function netOf(p: PayslipLike, b: PayslipBreakdownLike): number {
  return typeof b.net === "number" ? b.net : n(p.gross)
}

function displayName(employeeName: string, empNo?: string | null): string {
  return empNo ? `${empNo} · ${employeeName}` : employeeName
}

/** 信件主旨：`{period} 薪資單`（§3.2）。 */
export function payslipMailSubject(period: string): string {
  return `${period} 薪資單`
}

type Row = [label: string, value: string]

type AdjustmentTreatment = NonNullable<PayslipAdjustmentLike["treatment"]>

function treatmentOf(a: PayslipAdjustmentLike): AdjustmentTreatment {
  if (a.treatment) return a.treatment
  return n(a.amount) < 0 ? "deduction" : a.taxable === false ? "non_taxable" : "earning"
}

/**
 * 某一種歸屬的加減項資料列（一筆一列，標題帶「(更正 YYYY-MM)」）：課稅補發列在應發、扣回列在應扣、不課稅補發列在實發。
 * 金額一律顯示正值（應扣段的其他列也是正值）。三處顯示（後台列印、員工、Email）規則一致。
 */
function adjustmentRows(b: PayslipBreakdownLike, treatment: AdjustmentTreatment): Row[] {
  return (b.adjustments ?? [])
    .filter((a) => treatmentOf(a) === treatment)
    .map((a) => {
      const label = adjustmentDisplayLabel(String(a.label ?? ""), a.relatedPeriod ?? null)
      return [treatment === "non_taxable" ? `${label}（不計薪資所得）` : label, money(Math.abs(n(a.amount)))] as Row
    })
}

/**
 * 固定津貼資料列：應稅部分列在應發（伙食費超過 2,400 的部分標「(超過免稅額)」），免稅部分列在實發（標「(免稅)」）。
 * 與引擎 lines 的標題一致；三處顯示（後台列印、員工、Email）規則一致。舊薪資單沒有這個欄位 → 不出列。
 */
function fixedAllowanceRows(b: PayslipBreakdownLike, part: "taxable" | "tax_free"): Row[] {
  const rows: Row[] = []
  for (const f of b.fixedAllowances ?? []) {
    const taxFree = n(f.taxFreeAmount)
    const taxable = f.taxableAmount !== undefined ? n(f.taxableAmount) : n(f.amount) - taxFree
    if (part === "taxable" && taxable > 0) rows.push([taxFree > 0 ? `${f.name}(超過免稅額)` : f.name, money(taxable)])
    if (part === "tax_free" && taxFree > 0) rows.push([`${f.name}(免稅)`, money(taxFree)])
  }
  return rows
}

/** 雇主提撥率的顯示（0.06 → "6%"、0.075 → "7.5%"）。 */
export function pensionRateLabel(rate: number | undefined): string {
  if (typeof rate !== "number" || !Number.isFinite(rate)) return "—"
  return `${Math.round(rate * 10000) / 100}%`
}

function tableHtml(rows: Row[], sumIndex: number): string {
  const tds = rows.map(([label, value], i) => {
    const bold = i === sumIndex ? "font-weight:600;background:#f7f7f7;" : ""
    return `<tr><td style="border:1px solid #ddd;padding:6px 8px;font-size:13px;${bold}">${esc(label)}</td><td style="border:1px solid #ddd;padding:6px 8px;font-size:13px;text-align:right;${bold}">${esc(value)}</td></tr>`
  })
  return `<table style="border-collapse:collapse;width:100%">${tds.join("")}</table>`
}

/**
 * 時薪制給薪假工資列（2026-12-15）：「給薪假工資」＝hourlyLeavePay − 特休日出勤補足，「特休日出勤補足」另列；
 * 金額 0 不出列（月薪／日薪沒有 hourlyLeavePay → 版面與以前相同）。
 */
function hourlyLeaveHtmlRows(b: PayslipBreakdownLike): Row[] {
  const total = n(b.hourlyLeavePay)
  const topUp = n(b.ptoWorkTopUp)
  const leave = Math.round((total - topUp) * 100) / 100
  const rows: Row[] = []
  if (leave) rows.push(["給薪假工資", money(leave)])
  if (topUp) rows.push(["特休日出勤補足", money(topUp)])
  return rows
}

/** 逐假別請假明細列（2026-12-27）：「生日假（全薪）1 天」→「全薪不扣款」；舊薪資單沒有 leaveSummary 就不出段。 */
function leaveSummaryRows(b: PayslipBreakdownLike): Row[] {
  return (b.leaveSummary ?? [])
    .filter((e) => e && typeof e.code === "string" && n(e.minutes) > 0)
    .map((e) => {
      const rates = (e.deductRates ?? []).map((r) => (r === 0 ? "全薪" : r === 0.5 ? "半薪" : r === 1 ? "無薪" : `扣薪 ${Math.round(r * 100)}%`))
      const amount =
        n(e.deduction) > 0
          ? `扣款 ${money(n(e.deduction))}`
          : n(e.paidAmount) > 0
            ? `給薪 ${money(n(e.paidAmount))}`
            : rates.length === 1 && rates[0] === "全薪"
              ? "全薪不扣款"
              : rates.length === 1 && rates[0] === "無薪"
                ? "無薪"
                : money(0)
      return [`${e.name ?? e.code}（${rates.join("＋")}）${n(e.days)} 天（${n(e.hours)} 小時）`, amount] as Row
    })
}

/** 三段（應發／應扣／實發）的資料列——html 與純文字共用同一份，兩版不會走鐘。 */
function sections(p: PayslipLike, b: PayslipBreakdownLike): Array<{ title: string; rows: Row[]; sumLast?: boolean }> {
  return [
    {
      title: "應發",
      rows: [
        ...(b.salaryRaise
          ? ([
              ["本薪", money(n(b.salaryRaise.prevBase))],
              ["調薪差額（調薪中）", money(n(b.salaryRaise.diff))],
            ] as Row[])
          : ([["本薪", money(n(p.base))]] as Row[])),
        ...hourlyLeaveHtmlRows(b),
        ["加班費", money(n(p.overtime_pay))],
        ["夜間加給", money(n(p.night_pay))],
        ["全勤獎金", money(n(p.attendance_bonus))],
        ["定額補貼", money(n(b.allowances))],
        ...fixedAllowanceRows(b, "taxable"),
        ...adjustmentRows(b, "earning"),
        ["應發合計", money(n(p.gross))],
      ],
    },
    {
      title: "應扣",
      rows: [
        [`勞保自付${insuranceDaysNote(partialInsuranceOf(b.insuredSalary)).labor}`, money(n(b.laborInsurance))],
        [`健保自付${insuranceDaysNote(partialInsuranceOf(b.insuredSalary)).health}`, money(n(b.healthInsurance))],
        ["勞退自提", money(n(b.pensionVoluntary))],
        ["預支扣回", money(n(b.advance))],
        ["請假扣款", money(n(b.leaveDeduction))],
        ["遲到早退扣款", money(n(b.lateEarlyDeduction))],
        ...adjustmentRows(b, "deduction"),
        ["應扣合計", money(n(b.totalDeductions))],
      ],
    },
    {
      title: "實發",
      rows: [
        ["代墊支出（不計薪資所得）", money(n(b.expenses))],
        ...adjustmentRows(b, "non_taxable"),
        ...fixedAllowanceRows(b, "tax_free"),
        ["實發金額", money(netOf(p, b))],
      ],
    },
    // 請假明細（2026-12-27）：逐假別天數與金額；沒有請假彙總的舊薪資單不出段。
    ...(leaveSummaryRows(b).length > 0 ? [{ title: "請假明細（逐假別）", rows: leaveSummaryRows(b), sumLast: false }] : []),
    // 公司負擔（2026-11-08）：雇主勞退提撥，不從實發扣除。舊薪資單／沒有投保薪資的沒有這段。
    ...(typeof b.employerPension === "number"
      ? [
          {
            title: "公司負擔（不從實發扣除）",
            rows: [
              [
                `雇主勞退提撥（月提繳工資 ${money(n(b.pensionWage))} × ${pensionRateLabel(b.employerPensionRate)}${b.pensionDays !== undefined ? ` × ${b.pensionDays}/30 日` : ""}）`,
                money(b.employerPension),
              ] as Row,
              ["公司負擔合計", money(b.employerPension)] as Row,
            ],
          },
        ]
      : []),
  ]
}

/**
 * 薪資條 HTML（信件本文）。**不含 `<script>`**，樣式全部 inline。
 */
export function renderPayslipHtml(input: RenderPayslipInput): string {
  const p = input.payslip
  const b = input.breakdown ?? {}
  const h2 = 'style="font-size:14px;margin:20px 0 6px;color:#555"'
  const parts: string[] = []

  parts.push(
    `<div style="font-family:ui-sans-serif,system-ui,'Noto Sans TC',sans-serif;color:#111;max-width:680px">`,
    `<h1 style="font-size:20px;margin:0 0 4px">薪資單　${esc(displayName(input.employeeName, input.empNo))}</h1>`,
    `<div style="color:#777;font-size:12px">期間 ${esc(p.period)}　狀態 ${p.status === "finalized" ? "已定案" : "草稿"}　基準時薪 ${hourlyRate(n(b.hourlyWage))}${typeof b.overtimeHourlyBase === "number" ? `　加班時薪基數 ${hourlyRate(b.overtimeHourlyBase)}${overtimeBaseNote(b)}` : ""}</div>`,
  )

  for (const s of sections(p, b)) {
    parts.push(`<h2 ${h2}>${s.title}</h2>`, tableHtml(s.rows, s.sumLast === false ? -1 : s.rows.length - 1))
  }

  const ot = b.overtimeSegments ?? []
  if (ot.length > 0) {
    const rows = ot
      .map(
        (s) =>
          `<tr><td style="border:1px solid #ddd;padding:6px 8px;font-size:13px">${esc(OT_LABEL[s.when] ?? s.when)} × ${s.multiplier}</td><td style="border:1px solid #ddd;padding:6px 8px;font-size:13px;text-align:right">${s.hours} 小時</td><td style="border:1px solid #ddd;padding:6px 8px;font-size:13px;text-align:right">${money(s.amount)}</td></tr>`,
      )
      .join("")
    parts.push(`<h2 ${h2}>加班費分段</h2><table style="border-collapse:collapse;width:100%">${rows}</table>`)
  }

  const lines = b.lines ?? []
  if (lines.length > 0) {
    parts.push(
      `<h2 ${h2}>逐項明細</h2>`,
      tableHtml(
        lines.map((l) => [l.label, money(l.amount)] as Row),
        -1,
      ),
    )
  }

  if (input.onlineUrl) {
    parts.push(
      `<p style="margin-top:20px;font-size:14px">線上查看：<a href="${esc(input.onlineUrl)}">${esc(input.onlineUrl)}</a></p>`,
    )
  }
  parts.push(
    `<p style="color:#777;font-size:12px;margin-top:24px">本信由系統自動寄出，內容以公司出具之工資清冊為準；如有疑問請洽人資。${input.appName ? `<br>${esc(input.appName)}` : ""}</p>`,
    `</div>`,
  )
  return parts.join("")
}

/**
 * 純文字版（信件的 text 欄；不支援 HTML 的客戶端看這份）。段落順序與 html 相同。
 */
export function renderPayslipText(input: RenderPayslipInput): string {
  const p = input.payslip
  const b = input.breakdown ?? {}
  const out: string[] = [
    `薪資單　${displayName(input.employeeName, input.empNo)}`,
    `期間 ${p.period}　狀態 ${p.status === "finalized" ? "已定案" : "草稿"}　基準時薪 ${hourlyRate(n(b.hourlyWage))}${typeof b.overtimeHourlyBase === "number" ? `　加班時薪基數 ${hourlyRate(b.overtimeHourlyBase)}${overtimeBaseNote(b)}` : ""}`,
  ]
  for (const s of sections(p, b)) {
    out.push("", `【${s.title}】`)
    for (const [label, value] of s.rows) out.push(`${label}：${value}`)
  }
  if (input.onlineUrl) out.push("", `線上查看：${input.onlineUrl}`)
  out.push("", "本信由系統自動寄出，內容以公司出具之工資清冊為準；如有疑問請洽人資。")
  if (input.appName) out.push(input.appName)
  return out.join("\n")
}
