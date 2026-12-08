/**
 * 法定假別額度（2026-12-08 業主：事假、家庭照顧假、育嬰假、婚假依法有上限，簽核卡／員工假勤餘額／後台都要看得到
 * 「已請／剩餘」，超過只提示、不擋）。web 端 apps/web/src/lib/statutory-leave-cap.ts 是同一套規則（各自的 build 邊界，各寫一份）。
 *
 * ── 適用條件 ────────────────────────────────────────────────────────
 * 只在該假別「沒有 HR 設定的額度桶」時套用（桶 entitled＋deferred ≤ 0，即 leave-balance-cap 的「不限額」）。
 * HR 若已在 leave_balances 給了額度（entitled > 0），沿用既有「有額度一律擋」的規則（HR 明確設定為準）。
 * 法定額度**只提示不擋**：送單／核准都不回 400／409（法規允許勞資協商、以特休抵充等）。
 *
 * ── 假別判斷 ────────────────────────────────────────────────────────
 *   1. 先看 leave_types.statutory_kind（migration 0102）：有值就以它為準——是本檔四種之一 → 該種；
 *      是其他值（sick／menstrual）→ 不是法定額度假別，不再比對名稱。
 *   2. 沒有值才用名稱／code 推斷（fallback）。名稱含「留職停薪」「留停」「津貼」→ 不算（育嬰留停、津貼不是請假額度）。
 *      • 家庭照顧假 family_care：名稱含「家庭照顧」，或 code＝family_care（不認 code family、「家庭日」）。
 *        名稱同時含「事假」與「家庭照顧」→ 判為家庭照顧假。
 *      • 事假 personal：名稱（去空白）以「事假」開頭，或 code＝personal／personal_leave。
 *      • 育嬰假 parental：名稱含「育嬰」或「育兒」，或 code＝parental／childcare（_leave）。
 *      • 婚假 marriage：名稱含「婚假」，或 code＝marriage（_leave）。
 *
 * ── 育嬰假「整日」──────────────────────────────────────────────────────
 * 以**班別整天工時**為準（與 ESS 請假表單「整天」同一來源：租戶最早建立的班別的 (下班−上班−休息)/60，
 * 見 services/full-day-hours.ts、web lib/leave-hours.shiftWorkHours）；取不到班別才退回 payroll.dailyRegularHours。
 * 每一段時數 ≥ 整天工時才算整日（7.5h 班請 7.5h ＝整日；9h 班請 8h ＝不是）。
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

const KINDS: ReadonlySet<string> = new Set(["personal", "family_care", "parental", "marriage"])

/** 假別 → 法定額度種類；不是這四種 → null（規則見檔頭「假別判斷」）。 */
export function statutoryCapKindOf(
  type:
    | { code?: string | null; name?: string | null; statutory_kind?: string | null; statutoryKind?: string | null }
    | null
    | undefined,
): StatutoryCapKind | null {
  if (!type) return null
  const declared = (type.statutory_kind ?? type.statutoryKind ?? "").trim()
  if (declared) return KINDS.has(declared) ? (declared as StatutoryCapKind) : null
  const name = (type.name ?? "").replace(/\s+/g, "")
  const code = (type.code ?? "").trim()
  if (/留職停薪|留停|津貼/.test(name)) return null
  if (/家庭照顧/.test(name) || /^family_care$/i.test(code)) return "family_care"
  if (/^事假/.test(name) || /^personal(_leave)?$/i.test(code)) return "personal"
  if (/育嬰|育兒/.test(name) || /^(parental|childcare)(_leave)?$/i.test(code)) return "parental"
  if (/婚假/.test(name) || /^marriage(_leave)?$/i.test(code)) return "marriage"
  return null
}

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
 * 是否「以日」請（育嬰假用）：有 segments → 每一段時數都 ≥ 整天工時；沒有 segments → 總時數是正的整日倍數。
 * fullDayHours＝班別整天工時（見檔頭；取不到班別時呼叫端傳每日工時）。0.01 小時容差。
 */
export function isWholeDayLeave(
  input: { hours?: number | string | null; segments?: unknown },
  fullDayHours: number,
): boolean {
  const hpd = fullDayHours > 0 ? fullDayHours : 8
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
