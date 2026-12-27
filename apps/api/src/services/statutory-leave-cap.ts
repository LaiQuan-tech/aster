/**
 * 法定假別額度（API 端入口）。數字、分版、假別判斷全部在 @hr/rules statutory-leave-tw.ts，這裡只轉出，不另寫一份。
 *
 * ── 適用條件 ────────────────────────────────────────────────────────
 * 只在該假別「沒有 HR 設定的額度桶」時套用（桶 entitled＋deferred ≤ 0，即 leave-balance-cap 的「不限額」）。
 * HR 若已在 leave_balances 給了額度（entitled > 0），沿用既有「有額度一律擋」的規則（HR 明確設定為準）。
 * 超過法定額度的處理見 services/statutory-leave-split.ts。
 *
 * ── 育嬰假／育兒假「整日」───────────────────────────────────────────────
 * 以**班別整天工時**為準（與 ESS 請假表單「整天」同一來源，見 services/full-day-hours.ts）；取不到班別才退回
 * payroll.dailyRegularHours。每一段時數 ≥ 整天工時才算整日。
 */
export {
  bereavementDaysOfName,
  isWholeDayLeave,
  statutoryCapDays,
  statutoryCapHours,
  statutoryCapKindOf,
  statutoryCapLabel,
  statutoryLeaveKindOf,
  statutoryLeaveVersion,
  type StatutoryCapKind,
  type StatutoryLeaveKind,
} from "@hr/rules"

export const PARENTAL_LEAVE_WHOLE_DAYS = "parental_leave_whole_days"
export const PARENTAL_LEAVE_WHOLE_DAYS_MESSAGE = "育嬰假、育兒假須以日申請；臨時照顧小孩請改請家庭照顧假（可按小時）"

/**
 * 班別整天工時（小時）：(下班 − 上班 − 休息分鐘) / 60，跨日 +24h，四捨五入 2 位。與 web lib/leave-hours.shiftWorkHours 同算法。
 * 時間格式不對 → null。
 */
export function shiftFullDayHours(
  shift: { start_time?: string | null; end_time?: string | null; break_minutes?: number | string | null } | null | undefined,
): number | null {
  if (!shift) return null
  const parse = (v: string | null | undefined) => {
    const m = /^(\d{1,2}):(\d{2})/.exec((v ?? "").trim())
    return m ? Number(m[1]) * 60 + Number(m[2]) : null
  }
  const start = parse(shift.start_time)
  let end = parse(shift.end_time)
  if (start == null || end == null) return null
  if (end <= start) end += 24 * 60
  const brk = Number(shift.break_minutes ?? 0)
  const hours = Math.max(0, (end - start - (Number.isFinite(brk) ? brk : 0)) / 60)
  return hours > 0 ? Math.round(hours * 100) / 100 : null
}
