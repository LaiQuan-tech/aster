/**
 * 育嬰假「整日」判斷用的整天工時（2026-12-08 驗收：要以班別為準，不是 payroll.dailyRegularHours）。
 *
 * 來源與 ESS 請假表單「整天」相同：租戶**最早建立的班別**（web ess/requests pickDefaultShift；班表功能已移除，
 * 表單每天都用這個班別）的 (下班−上班−休息)/60。租戶沒有班別、或班別時間讀不出來 → 退回 payroll.dailyRegularHours。
 * 讀取失敗（DB 錯誤）→ 退回 dailyRegularHours（記 warn）。
 *
 * 另提供 loadParentalNonCompliantCounts：某年度員工「非整日」的育嬰假單（已核准＋簽核中）筆數，
 * 給後台假別總覽／員工假別卡片標「單位不合規（應以日計）」（既有資料不改，供 HR 人工更正）。
 */
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { localDateKey } from "../lib/tz.js"
import { loadDailyRegularHours } from "./daily-regular-hours.js"
import { isWholeDayLeave, shiftFullDayHours, statutoryCapKindOf } from "./statutory-leave-cap.js"

export async function loadFullDayHours(tenantId: string): Promise<number> {
  try {
    const { data, error } = await supabaseAdmin
      .from("shifts")
      .select("start_time, end_time, break_minutes, created_at")
      .eq("tenant_id", tenantId)
      .order("created_at", { ascending: true })
      .limit(1)
    if (error) throw new Error(error.message)
    const hours = shiftFullDayHours(((data ?? []) as Array<{ start_time?: string; end_time?: string; break_minutes?: number }>)[0])
    if (hours != null) return hours
  } catch (err) {
    logger.warn({ err, tenantId }, "loadFullDayHours: 讀班別失敗，退回每日工時")
  }
  return loadDailyRegularHours(tenantId)
}

/**
 * 某年度（曆年，請假起日〔租戶時區〕）各員工非整日育嬰假（approved／pending、未註銷）的筆數。
 * leaveTypes：租戶假別（判斷哪些是育嬰假）。沒有育嬰假假別 → 空 Map、不查。
 */
export async function loadParentalNonCompliantCounts(
  tenantId: string,
  year: number,
  leaveTypes: ReadonlyArray<{ id: string; code?: string | null; name?: string | null; statutory_kind?: string | null }>,
  employeeId?: string,
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const parentalIds = leaveTypes.filter((t) => statutoryCapKindOf(t) === "parental").map((t) => t.id)
  if (parentalIds.length === 0) return out
  // 起日跨年邊界（時區）前後各放一天，再以租戶時區的起日過濾。
  let q = supabaseAdmin
    .from("leave_requests")
    .select("employee_id, hours, start_at, end_at, segments")
    .eq("tenant_id", tenantId)
    .eq("kind", "leave")
    .in("status", ["approved", "pending"])
    .is("deleted_at", null)
    .in("leave_type_id", parentalIds)
    .gte("start_at", `${year - 1}-12-31T00:00:00.000Z`)
    .lt("start_at", `${year + 1}-01-02T00:00:00.000Z`)
  if (employeeId) q = q.eq("employee_id", employeeId)
  const { data, error } = await q
  if (error) throw new Error(`parental non-compliant: ${error.message}`)
  const [tz, fullDay] = await Promise.all([getTenantTimezone(tenantId), loadFullDayHours(tenantId)])
  for (const r of (data ?? []) as Array<{ employee_id: string; hours: number | string | null; start_at: string; segments?: unknown }>) {
    if (Number(localDateKey(r.start_at, tz).slice(0, 4)) !== year) continue
    if (isWholeDayLeave({ hours: r.hours, segments: r.segments }, fullDay)) continue
    out.set(r.employee_id, (out.get(r.employee_id) ?? 0) + 1)
  }
  return out
}
