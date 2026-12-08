/**
 * 法定假別額度（2026-12-08 業主：事假、家庭照顧假、育嬰假、婚假依法有上限，簽核卡／員工假勤餘額／後台都要看得到
 * 「已請／剩餘」，超過只提示、不擋）。web 端 apps/web/src/lib/statutory-leave-cap.ts 是同一套規則（各自的 build 邊界，各寫一份）。
 *
 * ── 適用條件 ────────────────────────────────────────────────────────
 * 只在該假別「沒有 HR 設定的額度桶」時套用（桶 entitled＋deferred ≤ 0，即 leave-balance-cap 的「不限額」）。
 * HR 若已在 leave_balances 給了額度（entitled > 0），沿用既有「有額度一律擋」的規則（HR 明確設定為準）。
 * 法定額度**只提示不擋**：送單／核准都不回 400／409（法規允許勞資協商、以特休抵充等）。
 *
 * ── 假別判斷（系統沒有「法定假別」設定欄可標這幾種，依名稱／code 推斷，同 isCompLeaveType 的做法）──
 *   • 事假 personal：名稱（去空白）以「事假」開頭，或 code＝personal／personal_leave。
 *   • 家庭照顧假 family_care：名稱含「家庭照顧」，或 code＝family／family_care（_leave）。
 *   • 育嬰假 parental：名稱含「育嬰」或「育兒」，或 code＝parental／childcare（_leave）。
 *   • 婚假 marriage：名稱含「婚假」，或 code＝marriage（_leave）。
 *
 * ── 額度（日 × 每日工時 payroll.dailyRegularHours；年度＝曆年，與事假等記帳桶的曆年桶一致）──
 *   • 事假：勞工請假規則第 7 條，一年 14 日；家庭照顧假（性平法第 20 條）併入事假計算——事假的已請／簽核中
 *     含家庭照顧假的時數。
 *   • 家庭照顧假：自身一年 7 日，同時吃事假 14 日；剩餘取兩者較緊的那一個。可按小時請（請假規則第 7 條第 2 項，
 *     2026/1/1 起）；全勤只看遲到（payroll-engine attendance_bonus），請假本來就不扣全勤。
 *   • 育嬰假：請假日期 ≤ 2026-12-31「以日申請上限 30 日」；2027-01-01 起「育兒假 60 日」（性平法新制，每名子女 60 日）。
 *     系統沒有子女資料 → 依員工曆年合計、不分子女；多子女由 HR 人工判斷。最小單位是「日」：送單非整日 → 400
 *     parental_leave_whole_days（見 checkParentalWholeDays）；既有非整日紀錄不改，只在簽核卡標「單位不合規」。
 *   • 婚假：勞工請假規則第 2 條，2026-10-01 起 14 日（之前 8 日），依請假起日判斷。系統沒有「每次結婚」的事件資料，
 *     以曆年累計近似。
 */

export type StatutoryCapKind = "personal" | "family_care" | "parental" | "marriage"

export const PERSONAL_LEAVE_DAYS = 14
export const FAMILY_CARE_LEAVE_DAYS = 7
export const PARENTAL_LEAVE_DAYS_BY_DAY = 30
export const PARENTAL_LEAVE_DAYS_2027 = 60
export const PARENTAL_LEAVE_2027_FROM = "2027-01-01"
export const MARRIAGE_LEAVE_DAYS_OLD = 8
export const MARRIAGE_LEAVE_DAYS_NEW = 14
export const MARRIAGE_LEAVE_NEW_FROM = "2026-10-01"

export const PARENTAL_LEAVE_WHOLE_DAYS = "parental_leave_whole_days"
export const PARENTAL_LEAVE_WHOLE_DAYS_MESSAGE = "育嬰假須以日申請；臨時照顧小孩請改請家庭照顧假（可按小時）"

/** 假別 → 法定額度種類；不是這四種 → null。 */
export function statutoryCapKindOf(type: { code?: string | null; name?: string | null } | null | undefined): StatutoryCapKind | null {
  if (!type) return null
  const name = (type.name ?? "").replace(/\s+/g, "")
  const code = (type.code ?? "").trim()
  if (/^事假/.test(name) || /^personal(_leave)?$/i.test(code)) return "personal"
  if (/家庭照顧/.test(name) || /^family(_care)?(_leave)?$/i.test(code)) return "family_care"
  if (/育嬰|育兒/.test(name) || /^(parental|childcare)(_leave)?$/i.test(code)) return "parental"
  if (/婚假/.test(name) || /^marriage(_leave)?$/i.test(code)) return "marriage"
  return null
}

/** 法定日數（dateKey＝請假起日 YYYY-MM-DD）。 */
export function statutoryCapDays(kind: StatutoryCapKind, dateKey: string): number {
  switch (kind) {
    case "personal":
      return PERSONAL_LEAVE_DAYS
    case "family_care":
      return FAMILY_CARE_LEAVE_DAYS
    case "parental":
      return dateKey >= PARENTAL_LEAVE_2027_FROM ? PARENTAL_LEAVE_DAYS_2027 : PARENTAL_LEAVE_DAYS_BY_DAY
    case "marriage":
      return dateKey >= MARRIAGE_LEAVE_NEW_FROM ? MARRIAGE_LEAVE_DAYS_NEW : MARRIAGE_LEAVE_DAYS_OLD
  }
}

/** 額度說明文字（畫面括號內）。 */
export function statutoryCapLabel(kind: StatutoryCapKind, dateKey: string): string {
  switch (kind) {
    case "personal":
      return "法定事假一年 14 日，含家庭照顧假"
    case "family_care":
      return "法定家庭照顧假一年 7 日，併入事假 14 日計算"
    case "parental":
      return dateKey >= PARENTAL_LEAVE_2027_FROM ? "育兒假 60 日" : "以日申請上限 30 日"
    case "marriage":
      return `法定婚假 ${statutoryCapDays("marriage", dateKey)} 日`
  }
}

/** 法定額度（小時）。 */
export function statutoryCapHours(kind: StatutoryCapKind, dateKey: string, hoursPerDay: number): number {
  const hpd = hoursPerDay > 0 ? hoursPerDay : 8
  return Math.round(statutoryCapDays(kind, dateKey) * hpd * 100) / 100
}

/**
 * 是否「以日」請（育嬰假用）：有 segments → 每一段時數都 ≥ 1 日（每日工時）；沒有 segments → 總時數是正的整日倍數。
 * 0.01 小時容差。
 */
export function isWholeDayLeave(
  input: { hours?: number | string | null; segments?: unknown },
  hoursPerDay: number,
): boolean {
  const hpd = hoursPerDay > 0 ? hoursPerDay : 8
  const EPS = 0.01
  if (Array.isArray(input.segments) && input.segments.length > 0) {
    return input.segments.every((s) => {
      const h = Number((s as { hours?: unknown } | null)?.hours)
      return Number.isFinite(h) && h >= hpd - EPS
    })
  }
  const total = Number(input.hours)
  if (!Number.isFinite(total) || total <= 0) return false
  const days = total / hpd
  return Math.abs(days - Math.round(days)) * hpd <= EPS && Math.round(days) >= 1
}
