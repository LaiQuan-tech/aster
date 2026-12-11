import {
  HOURLY_LEGAL_HOLIDAY_MULTIPLIER,
  hourlyRegularMinutesOfDay,
  overtimeMinutesBeforeMinCharge,
  resolveHolidayPricing,
  resolveOvertimeBeyondCap,
  resolveOvertimeRounding,
  resolveOvertimeRule,
  type RuleConfig,
} from "@hr/rules"
import { EARLY_MORNING_MULTIPLIER, earlyMorningDoubledMinutes } from "./early-morning.js"
import type { EmployeeFeatures } from "./employee-features.js"
import { diffDaysKey, localParts } from "../lib/tz.js"
import { hourlyStatementColumnsFor } from "./attendance-sheet-notes.js"
import type { SheetDayView, SheetHourlyLayout } from "./attendance-sheet-types.js"

/**
 * 時薪制出勤統計表版型（2026-12-11 業主時薪 Excel：1-8｜9-10｜凌晨加班｜11-12）的逐日數字。純函式；
 * 後台月表（SheetView.hourlyLayout）與出勤統計表格線（lib/statements/hourly-attendance-statement.ts）共用，兩邊數字一致。
 *   • 「1-8」＝@hr/rules hourlyRegularMinutesOfDay（＝薪資引擎時薪制本俸的逐日正常工時）
 *   • 「9-10」「11-12」＝月表加班第 1／2 段（day.overtime.tier1／tier2，＝引擎計價段）
 *   • 「凌晨加班」＝逐段打卡落在 00–06 的分鐘（結算旗標 earlyMorning.worked；舊資料退回第一張～最後一張卡），只顯示。
 *     開了「凌晨加班至少 2 倍」的員工：當天真的改 ×2 的分鐘（earlyMorningDoubledMinutes，與薪資引擎入口同一個判斷）
 *     從 9-10／11-12（與第 3 段）移出、「凌晨加班」欄顯示這些分鐘，費率區另列「凌晨 ×2」——統計表與薪資單對得起來。
 */

const EARLY_MORNING_END = 6 * 60

/**
 * 「凌晨加班」舊算法（2026-12-11 業主）：上班卡～下班卡之間落在 00:00–06:00 的分鐘；跨午夜的班（下班在隔天凌晨）
 * 算在上班那天（＝月表該列）。只用在沒有結算旗標（earlyMorning.worked）的舊資料；新資料逐段打卡計算（與結算同口徑）。
 */
export function earlyMorningMinutes(firstIn: string | null, lastOut: string | null, date: string, tz: string): number {
  if (!firstIn || !lastOut) return 0
  const offset = (iso: string) => {
    const p = localParts(iso, tz)
    return diffDaysKey(date, p.date) * 1440 + p.minutesOfDay
  }
  const a = offset(firstIn)
  const b = offset(lastOut)
  if (!(b > a)) return 0
  let total = 0
  for (const dayStart of [0, 1440]) {
    total += Math.max(0, Math.min(b, dayStart + EARLY_MORNING_END) - Math.max(a, dayStart))
  }
  return total
}

/**
 * 某一天改以 ×2 計的凌晨加班分鐘（月表／統計表用；與薪資引擎入口 applyNightPolicy 同一個判斷）。
 * 留在薪資單的加班＝effective −（超額另計模式下的）beyondCap。
 */
export function earlyDoubledMinutesOfSheetDay(
  day: Pick<SheetDayView, "dayType" | "overtime" | "anomalies" | "earlyMorning">,
  rules: RuleConfig,
  features: EmployeeFeatures | null | undefined,
): number {
  if (!features?.earlyMorningDouble || !day.earlyMorning?.overtime) return 0
  const effective = day.overtime?.effective ?? 0
  const beyond = resolveOvertimeBeyondCap(rules) === "settle_separately" ? Math.min(effective, day.overtime?.beyondCap ?? 0) : 0
  return earlyMorningDoubledMinutes(
    features,
    {
      dayType: day.dayType,
      ptoWork: day.anomalies?.some((a) => a.code === "pto_work") || undefined,
      overtimeMinutes: effective - beyond,
      overtimeBeyondCapMinutes: beyond,
      workedMinutes: 0,
      nightMinutes: 0,
      earlyMorningMinutes: day.earlyMorning.overtime,
    },
    rules,
  )
}

/** 三段加班分鐘拿掉累計位置 [from, to) 那段（凌晨 ×2 移出的分鐘落在留在薪資單的最後）。純函式。 */
function cutTiers(tiers: [number, number, number], from: number, to: number): [number, number, number] {
  let pos = 0
  return tiers.map((t) => {
    const a = pos
    const b = pos + t
    pos = b
    return t - Math.max(0, Math.min(b, to) - Math.max(a, from))
  }) as [number, number, number]
}

/** 某一天的「1-8」正常工時分鐘（規則讀不到＝照分鐘：工時 − 加班）。 */
export function hourlyRegularMinutesOfSheetDay(day: Pick<SheetDayView, "workedMinutes" | "overtime">, rules: RuleConfig | null): number {
  const effective = day.overtime?.effective ?? 0
  return rules ? hourlyRegularMinutesOfDay(day.workedMinutes, effective, rules) : Math.max(0, day.workedMinutes - effective)
}

/** 時薪制備註的加班認定說明（規則 overtime.rounding）。不含油資（業主 2026-12-11：不做）。 */
export function hourlyOvertimeNote(rules: RuleConfig): string {
  const reg = rules.payroll.dailyRegularHours
  const r = resolveOvertimeRounding(rules)
  const min = Math.max(r.minimumMinutes ?? 0, r.unitMinutes)
  const mode = r.mode === "floor" ? "無條件捨去" : r.mode === "ceil" ? "無條件進位" : "四捨五入"
  return `上班超過${reg}小時且加班滿${min}分鐘才算加班（以${r.unitMinutes}分為單位${mode}）`
}

/**
 * 非上班日的備註（2026-12-11 業主：假日照法定）。國定假日依薪資制度（2026-12-11 驗收）：時薪＝「（加倍，至少一日）」、
 * 月薪／日薪＝「（加發一日）」；payMethod 省略或 null（看不到金額的視圖、制度不明）＝中性「國定假日出勤」。
 */
export function holidayRemarkOf(day: Pick<SheetDayView, "dayType" | "anomalies">, payMethod?: string | null): string | null {
  if (day.dayType === "rest_day") return "休息日出勤"
  if (day.dayType === "fixed_holiday" || day.anomalies?.some((a) => a.code === "pto_work")) {
    if (payMethod == null) return "國定假日出勤"
    return payMethod === "hourly" ? "國定假日出勤（加倍，至少一日）" : "國定假日出勤（加發一日）"
  }
  if (day.dayType === "regular_leave") return "例假出勤（加發一日、補假）"
  return null
}

/**
 * 休息日／例假／國定假日（含特休出勤）的實際出勤分鐘（不含做 1 給 8 的保底；有人工覆寫＝覆寫值）。上班日＝null。
 */
export function excelHolidayMinutes(day: Pick<SheetDayView, "workedMinutes" | "overtime" | "dayType" | "anomalies">, rules: RuleConfig | null): number | null {
  if (!holidayRemarkOf(day)) return null
  const ot = day.overtime
  const effective = ot?.effective ?? 0
  if (effective <= 0) return 0
  const derived = rules
    ? overtimeMinutesBeforeMinCharge(day.workedMinutes, rules, day.dayType, undefined, {
        ptoWork: day.anomalies?.some((a) => a.code === "pto_work") ?? false,
      })
    : day.workedMinutes
  // 有人工覆寫或超過保底＝實際值；否則取管線前三步的實際分鐘（不含保底）。
  // 重跑得到 0（工時資料缺）→ 退回月表的加班分鐘，不讓有加班的假日變成「沒出勤」。
  return effective > 480 || ot?.override != null || derived <= 0 ? effective : Math.min(effective, derived)
}

/**
 * 某一天在 Excel 版型三個時數欄（1-8／9-10／11-12）的分鐘。
 *   • 上班日：1-8＝計薪正常工時（hourlyRegularMinutesOfDay）、9-10＝加班第 1 段、11-12＝第 2 段；第 3 段寫在備註、費率區加列。
 *   • 休息日／例假／國定假日（含特休出勤）：三欄都不填（驗收 2026-12-11：放進 9-10／11-12 會被誤讀成平日加班），
 *     時數寫在備註（「休息日出勤 9.5 小時」），費率區依日別加列（excelExtraRates）。
 */
export function excelDaySegments(day: Pick<SheetDayView, "workedMinutes" | "overtime" | "dayType" | "anomalies">, rules: RuleConfig | null): [number, number, number] {
  if (holidayRemarkOf(day)) return [0, 0, 0]
  const ot = day.overtime
  return [hourlyRegularMinutesOfSheetDay(day, rules), ot?.tier1 ?? 0, ot?.tier2 ?? 0]
}

/** 費率區依當月實際出現的假日別加列（標題、倍率、乘的時數；amountBase＝wage 用時薪、ot 用加班時薪基數）。 */
export interface ExcelExtraRate {
  label: string
  multiplier: number
  /** 有值＝一日定額（例「加發一日」＝8 小時 × 倍率）；沒有＝每小時。 */
  perDayHours?: number
  amountBase: "wage" | "ot"
}

export function excelExtraRates(days: SheetDayView[], rules: RuleConfig, method: string | null | undefined): ExcelExtraRate[] {
  const worked = (t: SheetDayView["dayType"]) => days.some((d) => d.dayType === t && (d.overtime?.effective ?? 0) > 0)
  const holiday = days.some((d) => (d.dayType === "fixed_holiday" || d.anomalies?.some((a) => a.code === "pto_work")) && (d.overtime?.effective ?? 0) > 0)
  const out: ExcelExtraRate[] = []
  if (worked("rest_day")) {
    const rule = resolveOvertimeRule(rules, "rest_day")
    const tiers = rule?.tiers ?? (rule ? [{ multiplier: rule.multiplier }] : [])
    let from = 1
    for (const t of tiers) {
      const to = "uptoHours" in t && t.uptoHours != null ? t.uptoHours : 12
      out.push({ label: `休息日${from}-${to}小時`, multiplier: t.multiplier, amountBase: "ot" })
      from = to + 1
      if (from > 12) break
    }
  }
  if (holiday) {
    const rule = resolveOvertimeRule(rules, "fixed_holiday")
    const m = rule?.tiers?.[0]?.multiplier ?? rule?.multiplier ?? 1
    if (method === undefined) out.push({ label: "國定假日出勤", multiplier: m, perDayHours: 8, amountBase: "ot" })
    else if (method === "hourly" && resolveHolidayPricing(rules) === "legal") out.push({ label: "國定假日1-8小時", multiplier: HOURLY_LEGAL_HOLIDAY_MULTIPLIER, amountBase: "wage" })
    else out.push({ label: "國定假日（加發一日）", multiplier: m, perDayHours: 8, amountBase: "ot" })
  }
  if (worked("regular_leave")) {
    const rule = resolveOvertimeRule(rules, "regular_leave")
    out.push({ label: "例假（加發一日、補假）", multiplier: rule?.tiers?.[0]?.multiplier ?? rule?.multiplier ?? 1, perDayHours: 8, amountBase: "ot" })
  }
  return out
}

/**
 * 月表的 Excel 版型資料（欄名、費率倍率、逐日三欄／凌晨分鐘、假日別費率列）。
 * payMethod＝員工薪資制度；只在看得到金額的視圖傳（undefined＝不帶，國定假日費率列用不分制度的中性標題）。
 */
export function hourlyLayoutOf(
  days: SheetDayView[],
  rules: RuleConfig,
  tz: string,
  payMethod?: string | null,
  features?: EmployeeFeatures | null,
): SheetHourlyLayout {
  const cols = hourlyStatementColumnsFor(rules)
  const byDate: SheetHourlyLayout["days"] = {}
  let doubledTotal = 0
  for (const d of days) {
    let segments = excelDaySegments(d, rules)
    const remark = holidayRemarkOf(d, payMethod)
    const holidayMinutes = excelHolidayMinutes(d, rules)
    const doubled = remark ? 0 : earlyDoubledMinutesOfSheetDay(d, rules, features)
    let tier3: number | undefined
    if (doubled > 0) {
      const ot = d.overtime
      const tiers: [number, number, number] = [ot?.tier1 ?? 0, ot?.tier2 ?? 0, ot?.tier3 ?? 0]
      const kept = (ot?.effective ?? 0) - (resolveOvertimeBeyondCap(rules) === "settle_separately" ? Math.min(ot?.effective ?? 0, ot?.beyondCap ?? 0) : 0)
      const cut = cutTiers(tiers, kept - doubled, kept)
      segments = [segments[0], cut[0], cut[1]]
      tier3 = cut[2]
      doubledTotal += doubled
    }
    byDate[d.date] = {
      regularMinutes: segments[0],
      segments,
      earlyMorningMinutes: doubled > 0 ? doubled : (d.earlyMorning?.worked ?? earlyMorningMinutes(d.firstIn, d.lastOut, d.date, tz)),
      ...(doubled > 0 ? { earlyDoubledMinutes: doubled, tier3Minutes: tier3 } : {}),
      ...(remark && holidayMinutes ? { remark, holidayMinutes } : {}),
    }
  }
  const extraRates = excelExtraRates(days, rules, payMethod)
  if (doubledTotal > 0) {
    extraRates.unshift({ label: `凌晨 ×${EARLY_MORNING_MULTIPLIER}（${Math.round((doubledTotal / 60) * 100) / 100} 小時）`, multiplier: EARLY_MORNING_MULTIPLIER, amountBase: "ot" })
  }
  return {
    labels: cols.labels,
    multipliers: cols.multipliers,
    days: byDate,
    note: hourlyOvertimeNote(rules),
    ...(payMethod !== undefined ? { payMethod } : {}),
    extraRates,
  }
}
