import { resolveOvertimeRounding, type RuleConfig } from "@hr/rules"
import { supabaseAdmin } from "../lib/supabase.js"
import { employeesHavePersonalSettings } from "./employee-shifts.js"

/**
 * 員工個人功能開關（employees.features jsonb，migration 0068；2026-10-13）。
 * 目前有：
 *   wfhPunch        允許「在家上班」打卡（2026-12-27 起**預設開放**、員工自己勾＝自主申報；後台明確關掉存 false 才不能用）——員工端打卡卡片出現勾選框，勾了該筆打卡記 punch_records.wfh=true。
 *   noNightPremium  不計夜間加給（2026-10-13 業主決定，個人開關、不改租戶規則）：結算時 night_minutes 寫 0、
 *                   薪資引擎（薪資執行／月表試算）對這位員工夜間分鐘歸 0、夜間倍率 0（見 applyNightPolicy）。
 *   regularLeaveWeekday  個人例假日（一例一休的「例」，0＝週日…6＝週六；null＝依公司 tenants.features.attendance）。
 *   restDayWeekday       個人休息日（同上；null＝未設時：與公司例假日相同→公司休息日，否則→公司例假日那天）。
 *                        兩者的解讀見 services/day-type.ts（2026-10-17 一例一休）。
 *   seeGroupFinancials   可看集團財務（2026-10-26；只對 hr_admin 有效、只有老闆／platform_admin 能改）。
 *   overtimeMinimumMinutes 個人加班最低門檻（分鐘；取代規則 overtime.rounding.minimumMinutes，見 rulesForEmployee）。
 *   employmentInsuranceExempt 不適用就業保險（2026-12-24；例：雇主。已領勞保老年給付者不用這個開關，勞保設為不在本公司投保）：勞保費只算普通事故、不算就保。
 *   skipLateReason       不提示遲到理由（2026-12-10；遲到照算，只是不強制填理由，與薪資無關）。
 *   earlyMorningDouble   凌晨 00:00–06:00 全額 ×2、取代加班倍率（2026-12-11，預設關；見 applyNightPolicy）。
 * 未知鍵原樣保留（PATCH 是合併寫入），讀取時只吐出已知鍵。
 */
export interface EmployeeFeatures {
  wfhPunch: boolean
  noNightPremium: boolean
  /** 個人例假日 0–6（0＝週日）；null＝依公司設定。 */
  regularLeaveWeekday?: number | null
  /** 個人休息日 0–6；null＝依預設推導（services/day-type.ts employeeWeekendPolicy）。 */
  restDayWeekday?: number | null
  /**
   * 可看集團財務（2026-10-26 業主：老闆與一般 HR 分開）。只對 hr_admin 有效，只有老闆／platform_admin 能改
   * （見 services/financial-visibility.ts）。與出勤／薪資無關，不算進 hasAnyEmployeeFeature。
   */
  seeGroupFinancials?: boolean
  /** 勞健保自付額由公司負擔（2026-12-11；薪資列顯示 0、備註「勞健保自付額由公司負擔 N 元」）。 */
  employerPaysInsurance?: boolean
  /** 不適用就業保險（2026-12-24）：勞保費不含就保 1%。 */
  employmentInsuranceExempt?: boolean
  /**
   * 凌晨加班至少 2 倍（2026-12-11 業主 Excel，預設關＝跟以前一樣；驗收 B2：業主未回覆前取最安全的「取高者」）。
   * 結算時用實際打卡段算出「加班那一段」（從下班往前推當天加班分鐘、扣掉休息）與 00–06 的交集，
   * 記在 anomaly.flags.earlyMorningMinutes（只有開了的人才記）；薪資引擎入口（applyNightPolicy）逐日比較
   * 「×2」與「原加班倍率＋夜間加給」取高者，開了絕不比沒開少領。
   */
  earlyMorningDouble?: boolean
  /**
   * 不提示遲到理由（2026-12-10 會議：主管／外勤等特殊職務）。開了＝打卡或補卡遲到時不強制填理由；
   * 遲到分鐘、全勤與扣款照常計算。沒開＝現行（一定要填）。
   */
  skipLateReason?: boolean
  /**
   * 個人加班最低門檻（2026-12-11，分鐘，例 60＝加班滿 60 分鐘才算）；取代規則 overtime.rounding.minimumMinutes。
   * 沒設定（null／缺）＝照公司規則（現行行為）。結算（settlement）與月表／出勤統計表的加班認定文字都用 rulesForEmployee。
   */
  overtimeMinimumMinutes?: number | null
}

/** 0–6 的整數 → 星期；其他（含字串、小數、null）→ null。純函式。 */
export function asWeekday(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 6 ? v : null
}

/** jsonb（可能是 null、陣列、亂型別）→ 已知鍵、布林化／星期化。純函式。 */
export function normalizeEmployeeFeatures(raw: unknown): EmployeeFeatures {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    // 2026-12-27（I-12）：預設開放自主申報，只有後台明確存 false 才關。
    wfhPunch: obj.wfhPunch !== false,
    noNightPremium: obj.noNightPremium === true,
    regularLeaveWeekday: asWeekday(obj.regularLeaveWeekday),
    restDayWeekday: asWeekday(obj.restDayWeekday),
    seeGroupFinancials: obj.seeGroupFinancials === true,
    // 只有開了才帶鍵（沒開＝跟以前一樣的形狀，不影響既有 API 回應）。
    ...(obj.employerPaysInsurance === true ? { employerPaysInsurance: true } : {}),
    ...(obj.employmentInsuranceExempt === true ? { employmentInsuranceExempt: true } : {}),
    ...(obj.earlyMorningDouble === true ? { earlyMorningDouble: true } : {}),
    ...(obj.skipLateReason === true ? { skipLateReason: true } : {}),
    ...(asMinimumMinutes(obj.overtimeMinimumMinutes) != null ? { overtimeMinimumMinutes: asMinimumMinutes(obj.overtimeMinimumMinutes) } : {}),
  }
}

/** 員工有沒有任何一個非預設的個人設定（loadEmployeeFeaturesMap 只收這些人）。純函式。 */
export function hasAnyEmployeeFeature(f: EmployeeFeatures): boolean {
  // wfhPunch 只管打卡時能不能勾「在家上班」，與結算／薪資無關，且預設就是開的 → 不列入。
  return f.noNightPremium || f.regularLeaveWeekday != null || f.restDayWeekday != null || f.employerPaysInsurance === true || f.employmentInsuranceExempt === true || f.earlyMorningDouble === true || f.overtimeMinimumMinutes != null
}

/** 個人加班最低門檻：0–480 的整數分鐘；其他（null、字串、小數、負數）→ null（照公司規則）。純函式。 */
export function asMinimumMinutes(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 480 ? v : null
}

/**
 * 員工適用的規則（純函式）：設了個人加班最低門檻 → overtime.rounding.minimumMinutes 換成個人值（取整單位、方向照公司）。
 * 沒設＝原物件（現行行為）。
 */
export function rulesForEmployee(features: EmployeeFeatures | null | undefined, rules: RuleConfig): RuleConfig {
  const min = features?.overtimeMinimumMinutes
  if (min == null) return rules
  const rounding = resolveOvertimeRounding(rules)
  return { ...rules, overtime: { ...rules.overtime, rounding: { ...rounding, minimumMinutes: min } } }
}

/** 薪資結構套個人開關（純函式）：employerPaysInsurance → 引擎照算勞健保自付額但不扣；employmentInsuranceExempt → 不算就保。其他原樣。 */
export function applyEmployeeSalaryPolicy<S extends object>(features: EmployeeFeatures | null | undefined, salary: S): S {
  if (!features?.employerPaysInsurance && !features?.employmentInsuranceExempt) return salary
  return {
    ...salary,
    ...(features.employerPaysInsurance ? { employerPaysInsurance: true } : {}),
    ...(features.employmentInsuranceExempt ? { employmentInsuranceExempt: true } : {}),
  }
}

export { EARLY_MORNING_MULTIPLIER, earlyMorningDoubledMinutes } from "./early-morning.js"
import { EARLY_MORNING_MULTIPLIER, earlyMorningDoubledMinutes, type PolicyDay } from "./early-morning.js"

/**
 * 薪資引擎的單一入口（純函式）。
 *   • noNightPremium（不計夜間加給）→ 每天的夜間分鐘歸 0、規則夜間倍率 0（兩道一起：舊的 attendance_days 或已核准
 *     月表快照裡殘留的夜間分鐘也算不出錢）。
 *   • earlyMorningDouble（凌晨加班至少 2 倍）→ 每天 x＝earlyMorningDoubledMinutes（取高者後真的要換的分鐘）
 *     從加班分段拿掉（引擎分段從最早的分鐘開始計，拿掉的是最晚的那段＝凌晨），工時同步減 x（時薪制正常工時
 *     ＝工時−加班不變），改以「加班時薪基數 × 2」計——引擎只有夜間加給一條能帶「分鐘 × 加班時薪基數 × 倍率」，
 *     所以夜間倍率改 1、夜間分鐘改成加權分鐘：(夜間 − x) × 原夜間倍率 + x × 2（凌晨那段不再另加夜間加給）。
 *     金額出現在薪資單「夜間加給」那列。
 *   • overtimeMinimumMinutes（個人加班最低門檻）→ 回傳的規則換成個人門檻（rulesForEmployee）。
 *   • 都沒開＝原樣回傳（預設＝現行行為）。
 */
export function applyNightPolicy<D extends PolicyDay>(
  features: EmployeeFeatures | null | undefined,
  days: D[],
  companyRules: RuleConfig,
): { days: D[]; rules: RuleConfig } {
  // 個人加班最低門檻（2026-12-11 驗收 S5）：引擎裡用到門檻的地方（時薪制國定假日的實際分鐘 actualOvertimeMinutes）
  // 也要照個人門檻 → 從這個單一入口回傳個人規則（沒設＝同一個物件）。
  const rules = rulesForEmployee(features, companyRules)
  const noNight = !!features?.noNightPremium
  const early = !!features?.earlyMorningDouble
  if (!noNight && !early) return { days, rules }
  if (!early) {
    return {
      days: days.map((d) => (d.nightMinutes ? { ...d, nightMinutes: 0 } : d)),
      rules: { ...rules, night: { ...rules.night, multiplier: 0 } },
    }
  }
  const nightMultiplier = noNight ? 0 : rules.night.multiplier
  return {
    days: days.map((d) => {
      const x = earlyMorningDoubledMinutes(features, d, rules)
      const night = Math.max(0, (d.nightMinutes ?? 0) - x) * nightMultiplier + x * EARLY_MORNING_MULTIPLIER
      if (x === 0 && night === d.nightMinutes) return d
      return {
        ...d,
        overtimeMinutes: d.overtimeMinutes - x,
        workedMinutes: Math.max(0, d.workedMinutes - x),
        nightMinutes: night,
      }
    }),
    rules: { ...rules, night: { ...rules.night, multiplier: 1 } },
  }
}

type PairLike = { inAt: Date | string; outAt: Date | string }

/** 某天 00–06（當天與隔天；跨午夜的班算在上班那天）的時間窗（naive local ms）。 */
function earlyWindows(workDate: string): Array<[number, number]> {
  const [y, m, d] = workDate.split("-").map(Number)
  return [0, 1].map((add) => [new Date(y, m - 1, d + add).getTime(), new Date(y, m - 1, d + add, 6).getTime()])
}

/** 打卡段（naive local）扣掉休息窗後的工作區間（排序、去重疊）。 */
function workIntervals(pairs: PairLike[], breaks: Array<[number, number]>): Array<[number, number]> {
  let ivs: Array<[number, number]> = pairs
    .map((p) => [new Date(p.inAt).getTime(), new Date(p.outAt).getTime()] as [number, number])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0])
  for (const [bs, be] of breaks) {
    if (!(be > bs)) continue
    ivs = ivs.flatMap(([a, b]): Array<[number, number]> => {
      if (be <= a || bs >= b) return [[a, b]]
      const out: Array<[number, number]> = []
      if (bs > a) out.push([a, bs])
      if (be < b) out.push([be, b])
      return out
    })
  }
  return ivs
}

/**
 * 出勤段落在 00:00–06:00 的分鐘（引擎 pairs＝naive local Date，見 lib/tz.ts toNaiveLocal；跨午夜的段算在上班那天：
 * 當天與隔天的 00–06 都算）。逐段打卡計算（不是第一張卡～最後一張卡）。純函式。
 */
export function earlyMorningMinutesOfPairs(pairs: PairLike[], workDate: string): number {
  let total = 0
  for (const [a, b] of workIntervals(pairs, [])) {
    for (const [s, e] of earlyWindows(workDate)) total += Math.max(0, Math.min(b, e) - Math.max(a, s))
  }
  return Math.round(total / 60000)
}

/** 班別固定休息窗（naive local，接在上班那天；休息開始早於上班＝跨午夜的班，算隔天）。沒有 breakStart／0 分＝null。 */
export function fixedBreakWindowOf(
  shift: { start: string; breakStart?: string | null; breakMinutes: number } | null | undefined,
  workDate: string,
): { start: Date; minutes: number } | null {
  if (!shift?.breakStart || !(shift.breakMinutes > 0)) return null
  const [y, m, d] = workDate.split("-").map(Number)
  const hm = (t: string) => t.split(":").map(Number) as [number, number]
  const [bh, bm] = hm(shift.breakStart)
  const [sh, sm] = hm(shift.start)
  const add = bh * 60 + bm < sh * 60 + sm ? 1 : 0
  return { start: new Date(y, m - 1, d + add, bh, bm), minutes: shift.breakMinutes }
}

/**
 * 「加班那一段」∩ 00:00–06:00 的分鐘（驗收 B3，純函式）：從最後一張下班卡往前推 overtimeMinutes 分鐘的工作時間
 * （打卡段之間的空檔不算；沒打休息卡時扣掉班別固定休息窗 breakWindow）就是加班段，再與當天／隔天 00–06 取交集。
 * 例：04:00–13:00 加班 60 分 → 加班段 12–13 → 0；22:00–07:00 → 06–07 → 0；18:00–03:00 → 02–03 → 60。
 */
export function earlyMorningOvertimeMinutesOfPairs(
  pairs: PairLike[],
  workDate: string,
  overtimeMinutes: number,
  breakWindow?: { start: Date | string; minutes: number } | null,
): number {
  if (!(overtimeMinutes > 0)) return 0
  const breaks: Array<[number, number]> = []
  if (breakWindow && breakWindow.minutes > 0) {
    const s = new Date(breakWindow.start).getTime()
    breaks.push([s, s + breakWindow.minutes * 60000])
  }
  const ivs = workIntervals(pairs, breaks)
  let need = overtimeMinutes * 60000
  const ot: Array<[number, number]> = []
  for (let i = ivs.length - 1; i >= 0 && need > 0; i -= 1) {
    const [a, b] = ivs[i]
    const take = Math.min(need, b - a)
    ot.push([b - take, b])
    need -= take
  }
  let total = 0
  for (const [a, b] of ot) for (const [s, e] of earlyWindows(workDate)) total += Math.max(0, Math.min(b, e) - Math.max(a, s))
  return Math.round(total / 60000)
}

/** 區間 [a, b) 扣掉一組區間後剩下的片段。 */
function subtractIntervals(a: number, b: number, cut: ReadonlyArray<[number, number]>): Array<[number, number]> {
  let parts: Array<[number, number]> = [[a, b]]
  for (const [cs, ce] of cut) {
    if (!(ce > cs)) continue
    parts = parts.flatMap(([x, y]): Array<[number, number]> => {
      if (ce <= x || cs >= y) return [[x, y]]
      const out: Array<[number, number]> = []
      if (cs > x) out.push([x, cs])
      if (ce < y) out.push([ce, y])
      return out
    })
  }
  return parts
}

/**
 * 「加班段」的時間區間（純函式；naive local ms，與 pairs 同一個時鐘）：當天加班分鐘來自哪些工作時間。
 *   1. 2026-12-16 Y4：先認在「選補休的加班單」時段內（`preferred` 依單序：開始時間、單號），且只認正常上班時段以外的部分；
 *      前面的單已認走的部分不重複認（提早上班加班、補休單在早上時，不會被認到傍晚）；
 *   2. 剩下的從「正常上班時段 `normal` 以外」的工作時間、由最晚往前取；
 *   3. 還不夠再從正常時段內由最晚往前補。
 * 沒有正常時段（例假日、休息日、沒排班、整天請假）＝全部算「時段以外」。打卡段之間的空檔不算；沒打休息卡時扣掉班別固定休息窗。
 * 補休上限只算加班單與這些區間重疊的分鐘（2026-12-16 X1/X2）。
 */
export function overtimeIntervalsOfPairs(
  pairs: PairLike[],
  overtimeMinutes: number,
  breakWindow?: { start: Date | string; minutes: number } | null,
  normal?: ReadonlyArray<[number, number]> | null,
  preferred?: ReadonlyArray<[number, number]> | null,
): Array<[number, number]> {
  if (!(overtimeMinutes > 0)) return []
  const breaks: Array<[number, number]> = []
  if (breakWindow && breakWindow.minutes > 0) {
    const s = new Date(breakWindow.start).getTime()
    breaks.push([s, s + breakWindow.minutes * 60000])
  }
  const ivs = workIntervals(pairs, breaks)
  const normalList = (normal ?? []).filter(([a, b]) => b > a)
  const outside: Array<[number, number]> = []
  const inside: Array<[number, number]> = []
  for (const [a, b] of ivs) {
    const out = subtractIntervals(a, b, normalList)
    outside.push(...out)
    const outLen = out.reduce((acc, [x, y]) => acc + (y - x), 0)
    if (outLen < b - a) inside.push(...subtractIntervals(a, b, out))
  }
  let need = overtimeMinutes * 60000
  const ot: Array<[number, number]> = []
  const takeLatest = (list: Array<[number, number]>) => {
    const avail = list.flatMap(([a, b]) => subtractIntervals(a, b, ot)).sort((x, y) => y[1] - x[1])
    for (const [a, b] of avail) {
      if (need <= 0) break
      const take = Math.min(need, b - a)
      ot.push([b - take, b])
      need -= take
    }
  }
  for (const [ps, pe] of preferred ?? []) {
    if (need <= 0) break
    const clipped = outside.map(([a, b]): [number, number] => [Math.max(a, ps), Math.min(b, pe)]).filter(([a, b]) => b > a)
    takeLatest(clipped)
  }
  takeLatest(outside)
  takeLatest(inside)
  return mergeIntervals(ot)
}

function mergeIntervals(list: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...list].sort((x, y) => x[0] - y[0])
  const out: Array<[number, number]> = []
  for (const [a, b] of sorted) {
    const last = out[out.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

/**
 * 一批員工的功能開關（employee_id → features）；`employeeIds` 省略＝全租戶。0068 未套 → 空 Map（全關）。
 * 只收至少有一個開關打開（或設了個人例假／休息日）的員工（其他人查不到＝全關、依公司設定）。
 */
export async function loadEmployeeFeaturesMap(tenantId: string, employeeIds?: string[]): Promise<Map<string, EmployeeFeatures>> {
  const out = new Map<string, EmployeeFeatures>()
  if (employeeIds && employeeIds.length === 0) return out
  if (!(await employeesHavePersonalSettings())) return out
  let q = supabaseAdmin.from("employees").select("id, features").eq("tenant_id", tenantId)
  if (employeeIds) q = q.in("id", employeeIds)
  const { data, error } = await q
  if (error) throw new Error(`loadEmployeeFeaturesMap: ${error.message}`)
  for (const row of (data ?? []) as Array<{ id: string; features?: unknown }>) {
    const f = normalizeEmployeeFeatures(row.features)
    if (hasAnyEmployeeFeature(f)) out.set(row.id, f)
  }
  return out
}

/**
 * POST /punch 的在家打卡守門（純函式）：沒帶或帶 false 一律放行；帶 true 但員工沒開通 → 拒絕。
 */
export function checkWfhPunch(requested: boolean | undefined, features: EmployeeFeatures): { ok: true } | { ok: false; error: "wfh_punch_not_enabled" } {
  if (requested !== true) return { ok: true }
  return features.wfhPunch ? { ok: true } : { ok: false, error: "wfh_punch_not_enabled" }
}

/** 讀某員工的個人功能開關；0068 未套 → 全關（含在家打卡：punch_records 還沒有 wfh 欄位，寫不進去）。 */
export async function loadEmployeeFeatures(tenantId: string, employeeId: string): Promise<EmployeeFeatures> {
  if (!(await employeesHavePersonalSettings())) return { ...normalizeEmployeeFeatures(null), wfhPunch: false }
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("features")
    .eq("tenant_id", tenantId)
    .eq("id", employeeId)
    .maybeSingle()
  if (error) throw new Error(`loadEmployeeFeatures: ${error.message}`)
  return normalizeEmployeeFeatures((data as { features?: unknown } | null)?.features)
}
