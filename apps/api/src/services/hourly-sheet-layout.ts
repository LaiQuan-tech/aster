import { hourlyRegularMinutesOfDay, resolveOvertimeRounding, type RuleConfig } from "@hr/rules"
import { diffDaysKey, localParts } from "../lib/tz.js"
import { hourlyStatementColumnsFor } from "./attendance-sheet-notes.js"
import type { SheetDayView, SheetHourlyLayout } from "./attendance-sheet-types.js"

/**
 * 時薪制出勤統計表版型（2026-12-11 業主時薪 Excel：1-8｜9-10｜凌晨加班｜11-12）的逐日數字。純函式；
 * 後台月表（SheetView.hourlyLayout）與出勤統計表格線（lib/statements/hourly-attendance-statement.ts）共用，兩邊數字一致。
 *   • 「1-8」＝@hr/rules hourlyRegularMinutesOfDay（＝薪資引擎時薪制本俸的逐日正常工時）
 *   • 「9-10」「11-12」＝月表加班第 1／2 段（day.overtime.tier1／tier2，＝引擎計價段）
 *   • 「凌晨加班」＝earlyMorningMinutes，只顯示
 */

const EARLY_MORNING_END = 6 * 60

/**
 * 「凌晨加班」（2026-12-11 業主）：上班卡～下班卡之間落在 00:00–06:00 的分鐘；跨午夜的班（下班在隔天凌晨）
 * 算在上班那天（＝月表該列）。只是顯示時數，計價照既有規則（夜間加給 night.window、加班分段），不另加倍率。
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

/** 月表的時薪制版型資料（欄名、費率倍率、逐日 1-8／凌晨分鐘）。 */
export function hourlyLayoutOf(days: SheetDayView[], rules: RuleConfig, tz: string, payMethod?: string | null): SheetHourlyLayout {
  const cols = hourlyStatementColumnsFor(rules)
  const byDate: SheetHourlyLayout["days"] = {}
  for (const d of days) {
    byDate[d.date] = {
      regularMinutes: hourlyRegularMinutesOfSheetDay(d, rules),
      earlyMorningMinutes: earlyMorningMinutes(d.firstIn, d.lastOut, d.date, tz),
    }
  }
  return {
    labels: cols.labels,
    multipliers: cols.multipliers,
    days: byDate,
    note: hourlyOvertimeNote(rules),
    ...(payMethod !== undefined ? { payMethod } : {}),
  }
}
