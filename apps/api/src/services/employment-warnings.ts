import { pensionDaysFor } from "@hr/rules"
import { supabaseAdmin } from "../lib/supabase.js"
import type { EmploymentPeriod } from "./payroll-inputs.js"

/**
 * 薪資執行的到離職日提醒（2026-12-24）。2026-01 起勞健保與勞退按在職日數計，系統每人只存一段到職日～離職日：
 *   • hire_date_missing：沒有到職日 → 只能當整月在職
 *   • active_with_end_date：在職，但離職日早於或落在本月
 *   • rehired_in_period：本月有離職後又再任的空檔，一段日期算不準
 *   • partial_month_full_base：月薪制月中到職或離職，本薪仍照發整月（算法未改），附按日數折算的參考金額
 */
export interface EmploymentWarning {
  code: "hire_date_missing" | "active_with_end_date" | "rehired_in_period" | "partial_month_full_base"
  message: string
}

/** 改回在職的紀錄：當時清掉的離職日、改回在職的日期。 */
export interface Reactivation {
  terminatedAt: string
  reactivatedOn: string
}

/** 改回在職時寫的稽核 context（routes/employees.ts）；loadReactivations 靠它找。 */
export const REACTIVATE_CONTEXT = "PATCH /employees/:id — 改回在職（清掉舊離職日）"

export async function loadReactivations(tenantId: string, employeeIds: string[]): Promise<Map<string, Reactivation[]>> {
  const out = new Map<string, Reactivation[]>()
  if (employeeIds.length === 0) return out
  const { data, error } = await supabaseAdmin
    .from("audit_logs")
    .select("record_id, old_row, new_row")
    .eq("tenant_id", tenantId)
    .eq("table_name", "employees")
    .eq("context", REACTIVATE_CONTEXT)
    .in("record_id", employeeIds)
  if (error) throw new Error(`loadReactivations: ${error.message}`)
  for (const r of (data ?? []) as Array<{ record_id: string; old_row: { terminated_at?: string } | null; new_row: { reactivated_on?: string } | null }>) {
    const terminatedAt = r.old_row?.terminated_at?.slice(0, 10)
    const reactivatedOn = r.new_row?.reactivated_on
    if (terminatedAt && reactivatedOn) out.set(r.record_id, [...(out.get(r.record_id) ?? []), { terminatedAt, reactivatedOn }])
  }
  return out
}

/** 純函式。月薪制員工本月在職不滿整月、但本薪發整月 → 提醒；整月在職、整月不在職、不知道離職日 → null。 */
export function partialMonthWarning(p: EmploymentPeriod | undefined, period: string, base: number): EmploymentWarning | null {
  const days = pensionDaysFor(period, p) // 每月以 30 日計，月底離職＝整月
  if (days <= 0 || days >= 30 || !(base > 0)) return null
  const yuan = (n: number) => n.toLocaleString("zh-TW")
  const dates = [p?.from?.startsWith(period) ? `${p.from} 到職` : null, p?.to?.startsWith(period) ? `${p.to} 離職` : null].filter(Boolean).join("、")
  return {
    code: "partial_month_full_base",
    message: `${dates}，本月在職 ${days} 日（每月以 30 日計），本薪仍照發整月 ${yuan(base)} 元；按 ${days}/30 折算約 ${yuan(Math.round((base * days) / 30))} 元，要改請用加減項更正`,
  }
}

/** 純函式。沒有在職資料（舊庫缺欄位）→ 不提醒。 */
export function employmentWarnings(p: EmploymentPeriod | undefined, period: string, reactivations: readonly Reactivation[] = []): EmploymentWarning[] {
  if (!p) return []
  const out: EmploymentWarning[] = []
  const first = `${period}-01`
  const last = `${period}-31` // 只做字串比較，不必是真的月底
  const { hireDate, terminatedAt } = p
  if (!hireDate) out.push({ code: "hire_date_missing", message: "沒有到職日，勞健保與勞退先以整月在職計算；請到員工資料補上後重算" })
  if (p.active && terminatedAt && terminatedAt <= last) {
    out.push({
      code: "active_with_end_date",
      message: `狀態是在職，但離職日是 ${terminatedAt}；請確認是否已離職，仍在職請清掉離職日後重算`,
    })
  }
  // 離職日之後才到職（目前資料），或曾離職又改回在職（稽核紀錄）。
  const gaps = [
    ...(hireDate && terminatedAt && hireDate > terminatedAt ? [{ end: terminatedAt, back: hireDate }] : []),
    ...reactivations
      .filter((r) => r.reactivatedOn > r.terminatedAt || (hireDate !== null && hireDate > r.terminatedAt))
      .map((r) => ({ end: r.terminatedAt, back: hireDate && hireDate > r.terminatedAt ? hireDate : r.reactivatedOn })),
  ]
  // 到職日已改成再任日、且離職在更早的月份 → 本月由到職日起算，算得準，不提醒。
  const gap = gaps.find((g) => g.end <= last && g.back >= first && !(g.end < first && hireDate === g.back))
  if (gap) {
    out.push({
      code: "rehired_in_period",
      message: `${gap.end} 離職後又再任，系統只存一段在職期間，本月的勞健保與勞退日數可能不準；請人工核對，差額用加減項更正`,
    })
  }
  return out
}
