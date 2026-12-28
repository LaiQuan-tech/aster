import { dayFlagsOf } from "./day-flags.js"
import { specialUnpaidLeaveCode } from "./special-leave-days.js"
import { loadNhiDependentDetailCounts, loadNhiDependentsOverrides, resolveNhiDependents } from "./nhi-dependents-count.js"
import {
  incomeTaxSettingsOf,
  parseRuleConfig,
  withStatutoryInsurance,
  type AttendanceDay,
  type DayType,
  type FixedAllowanceInput,
  type InsuredPeriod,
  type PayrollAdjustment,
  type RuleConfig,
  type SalaryStructure,
  resolveAnnualLeavePolicy,
} from "@hr/rules"
import { fetchAllPages } from "../lib/select-all-pages.js"
import { early } from "../lib/parallel.js"
import { forgetRequestMemo, requestMemo } from "../lib/request-context.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { SALARY_PREMIUM_COLS, computePayslip, premiumOverrideOf, type SalaryWithPremiumOverride } from "./premium-override.js"
import { columnsExist, isMissingColumnError, isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { DEFAULT_TIMEZONE, localDateKey, todayKey } from "../lib/tz.js"
import { sumClaimsForPayroll, type PayrollClaimRow } from "./payroll-claims.js"
import { loadAdjustmentsByEmployee } from "./payroll-adjustments.js"
import { loadFixedAllowancesByEmployee } from "./fixed-allowances.js"
import { leaveDeductRate, loadLeaveTypes } from "./settlement.js"
import {
  hireDateMissingOf,
  leaveEntriesOf,
  leavePayContextFor,
  loadLeavePayRaw,
  loadLegacyLeavePay,
  STATUTORY_LEAVE_PAY_FROM,
  type LeaveRates,
} from "./leave-pay-context.js"
import { applyEmployeeSalaryPolicy, applyNightPolicy, loadEmployeeFeaturesMap, type EmployeeFeatures } from "./employee-features.js"
import { asDayTypeOrWorkday } from "./day-type.js"
import { applySalaryRaises, type SalaryRowRaise } from "./salary-raises.js"
import { loadCustomLeaveQuotaByCode } from "./custom-leave.js"
import { readTenantFeatures } from "../lib/tenant-features.js"

/**
 * Payroll inputs — everything `computePayslip` needs besides the AttendanceDay[]
 * (rule config, salary structure, 健保眷屬, 已核銷報銷, 預支沖抵), gathered
 * per tenant × period × employee set in ONE round of queries.
 *
 * Extracted from routes/payroll.ts so the attendance-sheet money preview
 * (services/attendance-sheets.ts) and the payroll run compute from exactly
 * the same inputs — a sheet's 試算 must equal what the payroll run will pay,
 * otherwise the boss signs one number and the payslip shows another.
 *
 *   • `loadPayrollInputs(tenantId, period, employeeIds?)` — batch (payroll run)
 *   • `buildPayrollInputs(tenantId, employeeId, period)`  — one employee (sheet)
 *
 * Behaviour is byte-for-byte what payroll.ts did inline (same tables, same
 * filters, same coercions); only the packaging changed.
 */

/** Stored salary_structures row (PostgREST returns numerics as strings). */
export interface SalaryRow {
  employee_id: string
  method: string
  base_salary: string | null
  daily_wage: string | null
  hourly_wage: string | null
  labor_insured_salary: string | null
  health_insured_salary: string | null
  pension_voluntary_rate: string | null
  /** migration 0086（2026-11-08）：勞退月提繳工資（NULL＝自動算）、是否適用勞退新制。正式庫沒套前不存在 → undefined。 */
  pension_wage?: string | number | null
  pension_new_system?: boolean | null
  /** 勞健保自付額手填（migration 0221；沒套前不存在 → undefined）。 */
  labor_premium_override?: string | number | null
  health_premium_override?: string | number | null
  /** 約定週工時（時薪制給薪假工資的每日上限用；2026-12-11）。 */
  agreed_hours_per_week?: string | number | null
  /** 調薪中（2026-11-17，services/salary-raises.ts applySalaryRaises 掛上；不是 DB 欄位）。 */
  salary_raise?: SalaryRowRaise
  /** 在保期間＝到職日～離職日（2026-12-24，loadPayrollInputs 從 employees 帶入；不是 DB 欄位）。沒有＝整月在保。 */
  insured_period?: EmploymentPeriod
}

export const SALARY_COLS =
  "employee_id, method, base_salary, daily_wage, hourly_wage, labor_insured_salary, health_insured_salary, pension_voluntary_rate, agreed_hours_per_week"

/** migration 0086 的兩欄。 */
export const SALARY_PENSION_COLS = "pension_wage, pension_new_system"

/**
 * salary_structures 的 select 欄位：0086 已套用就帶勞退兩欄，沒套就退回舊欄位集（select 不存在的欄位 PostgREST 直接 500，
 * 會把整個薪資執行打掛——比照 routes/payroll.ts payslipSelectCols 的探測寫法）。沒套時引擎走預設：自動算、適用新制。
 */
export async function salarySelectCols(): Promise<string> {
  const [pension, premium] = await Promise.all([
    columnsExist("salary_structures", SALARY_PENSION_COLS),
    columnsExist("salary_structures", SALARY_PREMIUM_COLS),
  ])
  return [SALARY_COLS, pension ? SALARY_PENSION_COLS : null, premium ? SALARY_PREMIUM_COLS : null].filter(Boolean).join(", ")
}

/** Stored attendance_days row as the payroll run reads it. */
export interface AttendanceDayRow {
  employee_id: string
  work_date: string
  worked_minutes: number
  late_minutes: number
  overtime_minutes: number
  night_minutes: number
  day_type: string
  // P0 columns (migration 0038) — absent on a live DB that predates it.
  leave_minutes?: number | null
  leave_breakdown?: Record<string, number> | null
  outing_minutes?: number | null
  early_leave_minutes?: number | null
  /** jsonb；一例一休旗標 ptoWork／compDayOwed／compTimeMinutes／dinnerTaken 由 settleAttendance 寫在 anomaly.flags（2026-10-17）。 */
  anomaly?: unknown
}

export const ATTENDANCE_BASE_COLS =
  "employee_id, work_date, worked_minutes, late_minutes, overtime_minutes, night_minutes, day_type, anomaly"
export const ATTENDANCE_P0_COLS = `${ATTENDANCE_BASE_COLS}, leave_minutes, leave_breakdown, outing_minutes, early_leave_minutes`

/** The engine ignores fields it does not know; outingMinutes rides along for audit. */
export type AttendanceDayInput = AttendanceDay & { outingMinutes?: number; earlyMorningMinutes?: number }

/**
 * Map a stored salary_structures row → the engine's SalaryStructure (numerics
 * are returned by PostgREST as strings, so coerce).
 *
 * 投保薪資必須帶進來：引擎的保費計算是
 * `ins && salary.laborInsuredSalary ? ... : 0`，欄位缺漏時會靜默算成 0，
 * 導致每張薪資單都不扣勞健保、實發金額被高估。
 * 勞退自提率來自 salary_structures.pension_voluntary_rate（migration 0036）。
 *
 * @param advance 本期要從薪資扣回的預支（正值）。來自已核銷的出差預支差額，
 *   **不是** salary_structures 上的欄位——預支是逐期事件，不是薪資結構。
 */
export function toSalaryStructure(row: SalaryRow, nhiDependents = 0, advance = 0): SalaryWithPremiumOverride {
  const premiumOverride = premiumOverrideOf(row)
  return {
    // C5：row.method 現在有三種合法值('monthly'/'by_attendance_days'/'hourly'，
    // 由 apps/api/src/routes/salary.ts 的 zod enum 與 DB CHECK 共同把關)。先前這裡
    // 把非 by_attendance_days 一律塌成 monthly，會把 method='hourly' 的工讀生
    // 誤判成月薪制(改用 baseSalary 算本俸、時薪淪為純折算基準)——原樣傳遞三值。
    method:
      row.method === "by_attendance_days" || row.method === "hourly" ? row.method : "monthly",
    baseSalary: row.base_salary != null ? Number(row.base_salary) : undefined,
    dailyWage: row.daily_wage != null ? Number(row.daily_wage) : undefined,
    // 空或 0 → undefined：讓引擎以 本薪 ÷ payroll.hourlyWageDivisor（預設 240）
    // 推算時薪（亞斯特 37000 ÷ 240 = 154.1667）。兩者皆無時引擎會丟錯，由
    // run 端接住列入 skipped（hourly_wage_missing）。
    hourlyWage:
      row.hourly_wage != null && Number(row.hourly_wage) > 0 ? Number(row.hourly_wage) : undefined,
    laborInsuredSalary:
      row.labor_insured_salary != null ? Number(row.labor_insured_salary) : undefined,
    healthInsuredSalary:
      row.health_insured_salary != null ? Number(row.health_insured_salary) : undefined,
    nhiDependents,
    pensionVoluntaryRate:
      row.pension_voluntary_rate != null ? Number(row.pension_voluntary_rate) : undefined,
    // 勞退月提繳工資：有填（> 0）＝ HR 申報值；空＝引擎依分級表自動算（本薪＋計入投保的固定津貼）。
    pensionWage: row.pension_wage != null && Number(row.pension_wage) > 0 ? Number(row.pension_wage) : undefined,
    // 適用勞退新制：只有明確 false 才是不適用（欄位未套用／NULL＝適用）。
    pensionNewSystem: row.pension_new_system === false ? false : undefined,
    advance,
    // 約定週工時：只有時薪制、且有填（> 0）才帶（引擎拿來算給薪假每日上限）；其他制度輸出不變。
    ...(row.method === "hourly" && row.agreed_hours_per_week != null && Number(row.agreed_hours_per_week) > 0
      ? { agreedHoursPerWeek: Number(row.agreed_hours_per_week) }
      : {}),
    ...(row.salary_raise && row.salary_raise.mode !== "revert" ? { salaryRaise: { prevBase: row.salary_raise.prev_base, since: row.salary_raise.since } } : {}),
    ...(row.insured_period ? { insuredPeriod: row.insured_period } : {}),
    ...(premiumOverride ? { premiumOverride } : {}),
  }
}

/**
 * Map a stored attendance_days row → the engine's AttendanceDay. The P0
 * columns feed the leave deduction (leave_breakdown {code: minutes} × the
 * leave type's deduct_rate) and the late/early deduction (early_leave_minutes).
 */
export function toAttendanceDay(
  row: AttendanceDayRow,
  /** 2026-01 起的正式計薪傳 LeavePayContext（依請假日套法規）；只有比例表時照表。 */
  leaveRates: LeaveRates,
): AttendanceDayInput {
  // 含例假 regular_leave（services/day-type.ts）；不認得的值＝workday。
  const dayType: DayType = asDayTypeOrWorkday(row.day_type)
  const flags = oneRestOneOffFlags(row.anomaly)
  const breakdown =
    row.leave_breakdown && typeof row.leave_breakdown === "object" ? row.leave_breakdown : {}
  const leaves: NonNullable<AttendanceDay["leaves"]> = leaveEntriesOf(row.work_date, breakdown, leaveRates)
  // 特殊假日（2026-11-17）無薪：沒做到的約定工時照時薪 × 1 扣（同事假），薪資單明細「請假扣款(颱風假（無薪）)」。
  // monthlyOnly：只扣月薪制——日薪制本俸已只算有工時的天數、時薪制只付實際工時，再扣即重複。
  // 不影響全勤（全勤只看遲到；結算已把特殊假日的遲到早退歸零）。
  // 有薪且當天沒出勤 → paidDayOff：日薪制計入本俸天數（月薪制本來就不扣；時薪制不自動補，HR 以加減項處理）。
  const special = dayFlagsOf(row.anomaly).specialDay
  if (special && !special.paid && (special.unpaidMinutes ?? 0) > 0) {
    leaves.push({ code: specialUnpaidLeaveCode(special.name), minutes: special.unpaidMinutes ?? 0, deductRate: 1, monthlyOnly: true })
  }
  const paidDayOff = !!special && special.paid && (row.worked_minutes ?? 0) <= 0
  return {
    date: row.work_date,
    workedMinutes: row.worked_minutes,
    lateMinutes: row.late_minutes,
    earlyLeaveMinutes: row.early_leave_minutes ?? 0,
    overtimeMinutes: row.overtime_minutes,
    nightMinutes: row.night_minutes,
    dayType,
    leaves: leaves.length > 0 ? leaves : undefined,
    outingMinutes: row.outing_minutes ?? 0,
    ...flags,
    ...(paidDayOff ? { paidDayOff: true } : {}),
    // 凌晨 ×2（個人開關）的凌晨分鐘：只有結算記了才帶（employee-features.applyNightPolicy 用）。
    ...(dayFlagsOf(row.anomaly).earlyMorningMinutes ? { earlyMorningMinutes: dayFlagsOf(row.anomaly).earlyMorningMinutes } : {}),
  }
}

/**
 * attendance_days.anomaly → AttendanceDay 的一例一休旗標（只帶有值的鍵）。純函式。
 * 旗標在 anomaly.flags（舊列在頂層），讀法統一走 services/day-flags.ts dayFlagsOf。
 * dinnerTaken 是結算當時的最終值（手動優先），payroll-engine 只拿來反推例假／國定假日的實際加班分鐘。
 */
export function oneRestOneOffFlags(
  anomaly: unknown,
): Pick<AttendanceDay, "ptoWork" | "compDayOwed" | "compTimeMinutes" | "dinnerTaken"> {
  const f = dayFlagsOf(anomaly)
  const out: Pick<AttendanceDay, "ptoWork" | "compDayOwed" | "compTimeMinutes" | "dinnerTaken"> = {}
  if (f.ptoWork) out.ptoWork = true
  if (f.compDayOwed) out.compDayOwed = f.compDayOwed
  if (f.compTimeMinutes) out.compTimeMinutes = f.compTimeMinutes
  if (f.dinnerTaken !== undefined) out.dinnerTaken = f.dinnerTaken
  return out
}

/* ---------------------------------------------------------------------------
 * 規則版本選版（C4）
 *
 * rule_configs 是「有版本歷史」的表（version / effective_from / active）。
 * 舊的讀法是「active=true 裡 version 最高的那一筆」，完全不看正在算的是哪個
 * 月份——HR 今天調高加班倍率，昨天重算八月的月表就會被套上新倍率，跟客戶的
 * 期待（舊月份照當時的規則呈現）不符。
 *
 * 正確的語意是：**計算月份 → 該月份當時生效的版本**。判準只有一條——
 * 版本的 effective_from 必須早於「計算月份的下個月1號」（exclusive 上界），
 * 也就是該版本在這個月裡的任何一天生效過就算數；符合的版本裡取
 * effective_from 最晚的一筆，同日再取 version 最大的一筆。
 * ------------------------------------------------------------------------- */

/** 'YYYY-MM' → 下個月第一天 'YYYY-MM-DD'（選版的 exclusive 上界）。 */
export function nextPeriodFirstDay(period: string): string {
  const [y, m] = period.split("-").map(Number)
  const ny = m === 12 ? y + 1 : y
  const nm = m === 12 ? 1 : m + 1
  return `${ny}-${String(nm).padStart(2, "0")}-01`
}

/**
 * 從所有版本中挑出 `period`（'YYYY-MM'）當時生效的那一筆；沒有任何一筆在這個
 * 月份之前生效過就回 `null`（由呼叫端決定 fallback，不要退而求其次拿「最早那
 * 版」——那版技術上還沒生效）。
 *
 * 'YYYY-MM-DD' 是定寬零補的字串，字典序＝時間序，不必轉 Date。
 * 純函式、不碰 DB，選版規則的單元測試直接測這支（__tests__/rule-config.test.ts）。
 */
export function pickRuleConfigVersion<T extends { version: number; effectiveFrom: string }>(
  rows: readonly T[],
  period: string,
): T | null {
  const boundary = nextPeriodFirstDay(period) // exclusive 上界
  const eligible = rows.filter((r) => r.effectiveFrom < boundary)
  if (eligible.length === 0) return null
  return eligible.reduce<T | null>((best, r) => {
    if (!best) return r
    if (r.effectiveFrom !== best.effectiveFrom) return r.effectiveFrom > best.effectiveFrom ? r : best
    return r.version > best.version ? r : best
  }, null)
}

/**
 * 今天的 'YYYY-MM-DD'。
 *
 * 簡化：一律用產品預設營運時區（Asia/Taipei），不去查 tenants.timezone——選版
 * 只需要知道「今天算哪個月」，租戶時區差異只會在月底跨日的那幾個小時內造成
 * 落差，不值得為此多打一次 DB。
 */
export function todayDateString(): string {
  return todayKey(DEFAULT_TIMEZONE)
}

/** 今天所屬的計算月份 'YYYY-MM'（時區簡化同 todayDateString）。 */
export function currentPeriod(): string {
  return todayDateString().slice(0, 7)
}

/** `loadRuleConfigFor` 的回傳：選到的規則、版本、生效日，以及有沒有退回預設值。 */
export interface RuleConfigResult {
  rules: RuleConfig
  version: number
  /** 選到的版本的 effective_from；退回 DEFAULT_RULE_CONFIG（查無適用版本）時為 null。 */
  effectiveFrom: string | null
  /** true = rules 是 DEFAULT_RULE_CONFIG（查無適用版本，或存的 jsonb 壞掉）。 */
  isDefault: boolean
}

/**
 * 該租戶全部規則版本的原始列。**同一個請求只查一次**（lib/request-context.ts requestMemo）：一次打卡、一次月表
 * 重算會為不同月份／不同步驟呼叫 loadRuleConfigFor 好幾次，讀的都是同一張表。只做請求內 memo、不跨請求——
 * HR 改了規則，下一個請求一定讀到新版；同一請求內寫了 rule_configs 要呼叫 forgetRuleConfigRows。
 * 選版（pickRuleConfigVersion）與解析（parseRuleConfig）每次照舊做，結果與沒有 memo 時完全相同。
 */
function loadRuleConfigRows(
  tenantId: string,
): Promise<{ data: unknown[] | null; error: { message: string } | null }> {
  return requestMemo(
    `ruleConfigRows|${tenantId}`,
    async () => {
      const { data, error } = await supabaseAdmin
        .from("rule_configs")
        .select("config, version, effective_from")
        .eq("tenant_id", tenantId)
      return { data: (data as unknown[] | null) ?? null, error }
    },
    (res) => !res.error,
  )
}

/** 本請求內改寫了 rule_configs（PUT /rule-config）→ 丟掉請求內 memo，之後同一請求再讀會重新查。 */
export function forgetRuleConfigRows(tenantId: string): void {
  forgetRequestMemo(`ruleConfigRows|${tenantId}`)
}

/**
 * `period`（'YYYY-MM'）當時生效的規則版本。
 *
 * ⚠️ 這裡**故意不篩 `active = true`**：PUT /rule-config 每存一次新版就把該租戶
 * 舊列全部翻成 active=false，只留最新一筆 active=true。若選版還篩 active，永遠
 * 只會查到最新那一版，選版邏輯等於沒作用。active 現在只是「目前生效中的那版」
 * 的標記，不是選版條件。
 *
 * 查無適用版本（這個租戶完全沒有版本，或所有版本的 effective_from 都晚於這個
 * 月份）→ DEFAULT_RULE_CONFIG / version 0 / effectiveFrom null / isDefault true。
 * 選到了但 jsonb 壞掉 → 一樣退回 DEFAULT_RULE_CONFIG，但保留查到的
 * version / effectiveFrom（壞掉的 config 不該擋住薪資或結算）。
 */
export async function loadStoredRuleConfigFor(
  tenantId: string,
  period: string,
): Promise<RuleConfigResult> {
  const { data, error } = await loadRuleConfigRows(tenantId)
  if (error) throw new Error(`loadRuleConfigFor: ${error.message}`)
  const rows = ((data ?? []) as Array<{
    config: unknown
    version: number | null
    effective_from: string | null
  }>).map((r) => ({
    config: r.config,
    version: typeof r.version === "number" ? r.version : 0,
    // effective_from 是 NOT NULL DEFAULT '1900-01-01'；NULL 只可能出現在還沒
    // backfill 的資料上，當作「很久以前就生效」處理，不要讓它落選。
    effectiveFrom: typeof r.effective_from === "string" ? r.effective_from : "1900-01-01",
  }))
  const picked = pickRuleConfigVersion(rows, period)
  if (!picked) return { rules: DEFAULT_RULE_CONFIG, version: 0, effectiveFrom: null, isDefault: true }
  try {
    return {
      // 複本再解析：原始列在請求內 memo 共用，不能讓解析結果與別次呼叫共用同一個巢狀物件。
      rules: picked.config ? parseRuleConfig(structuredClone(picked.config)) : DEFAULT_RULE_CONFIG,
      version: picked.version,
      effectiveFrom: picked.effectiveFrom,
      isDefault: !picked.config,
    }
  } catch {
    // A malformed stored config should not block payroll — fall back safely.
    return {
      rules: DEFAULT_RULE_CONFIG,
      version: picked.version,
      effectiveFrom: picked.effectiveFrom,
      isDefault: true,
    }
  }
}

/**
 * 某月份生效的規則。2026-12-24 起勞健保費率、投保級距與勞退分級表不讀租戶設定：薪資月份 2026-01 起一律由
 * withStatutoryInsurance 帶入系統內建的法定數值（含沒設規則、規則壞掉退回預設的情形；回新物件，不動共用的預設常數）。
 */
export async function loadRuleConfigFor(tenantId: string, period: string): Promise<RuleConfigResult> {
  const result = await loadStoredRuleConfigFor(tenantId, period)
  return { ...result, rules: withStatutoryInsurance(result.rules, period) }
}

/**
 * 今天所屬月份生效的規則版本（`loadRuleConfigFor` 的薄包裝）。
 *
 * 「跟月份無關」的呼叫端（例如設定頁要顯示目前的規則）用這支；凡是在算「某個
 * 月份」的資料，一律改用 `loadRuleConfigFor(tenantId, period)`，否則舊月份會被
 * 套上今天的規則。
 */
export async function loadRuleConfig(tenantId: string): Promise<RuleConfigResult> {
  return loadRuleConfigFor(tenantId, currentPeriod())
}

/** attendance_days of `employeeIds` with work_date in [first, nextFirst), P0 columns with fallback. */
export async function loadAttendanceDays(
  tenantId: string,
  employeeIds: string[],
  first: string,
  nextFirst: string,
): Promise<AttendanceDayRow[]> {
  if (employeeIds.length === 0) return []
  // 員工數×天數，40 人一個月就超過 PostgREST max-rows（1000）→ 分頁撈完（以主鍵 id 排序）。
  const load = (cols: string) =>
    fetchAllPages<AttendanceDayRow>(
      (rFrom, rTo) =>
        supabaseAdmin
          .from("attendance_days")
          .select(cols)
          .eq("tenant_id", tenantId)
          .in("employee_id", employeeIds)
          .gte("work_date", first)
          .lt("work_date", nextFirst)
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "loadAttendanceDays",
    )
  let attendance = await load(ATTENDANCE_P0_COLS)
  if (attendance.error && isMissingColumnError(attendance.error)) {
    warnSchemaGapOnce("attendance_days.p0_columns", attendance.error)
    attendance = await load(ATTENDANCE_BASE_COLS)
  }
  if (attendance.error) throw new Error(`loadAttendanceDays: ${attendance.error.message}`)
  return attendance.data ?? []
}

/** 假別 code → 扣薪比例（NULL 時 paid→0、unpaid→1）。 */
export async function loadDeductRateByCode(tenantId: string): Promise<Map<string, number>> {
  const leaveTypes = await loadLeaveTypes(tenantId)
  const deductRateByCode = new Map<string, number>()
  for (const lt of leaveTypes.values()) deductRateByCode.set(lt.code, leaveDeductRate(lt))
  return deductRateByCode
}

export interface PayrollInputs {
  rules: RuleConfig
  ruleConfigVersion: number
  /** salary_structures rows in scope, keyed by employee id. */
  salaryByEmployee: Map<string, SalaryRow>
  /** 假別 code → deduct rate. */
  deductRateByCode: Map<string, number>
  /**
   * 員工 → 請假扣薪比例，優先於 deductRateByCode（services/leave-pay-context.ts）。
   * 2026-01 起每人一份法規背景；更早的月份只有產假未滿半年的人有（比例表）。
   */
  leavePayByEmployee?: Map<string, LeaveRates>
  /** 本期有產假類假單、但讀不到到職日（沒填或欄位不存在）的員工：無法判斷年資 → 照給，薪資執行 warnings 提醒。 */
  maternityHireDateMissing?: string[]
  /** 假別 code → 中文名稱（薪資單明細「請假扣款(…)」「給薪假工資(…)」顯示用）。 */
  leaveNameByCode?: Map<string, string>
  /** 公司自訂假別 code → 額度（薪資執行超額提醒用；2026-12-27，sql/0204）。 */
  customLeaveQuotaByCode?: Map<string, { period: "month" | "year"; days: number; name: string }>
  /** 健保眷屬人數：有直接輸入值（employees.nhi_dependents_override）用它，否則明細 insured=true 的筆數。 */
  dependentsByEmployee: Map<string, number>
  /** 本期加在實發的非所得項：已核銷實報實銷 ＋ 預支差額為正（公司補給員工）。 */
  expensesByEmployee: Map<string, number>
  /** 本期定額補貼（薪資所得，進 gross）。 */
  allowancesByEmployee: Map<string, number>
  /** 本期從薪資扣回的預支（預支差額為負 → 員工應退，正值）。 */
  advanceRecoveryByEmployee: Map<string, number>
  /**
   * 本期一次性加減項（前期更正：下月補發或扣回；payroll_adjustments，沒被軟刪除的）。
   * 課稅的補發進 gross、扣回進應扣、不課稅的補發只加在實發，規則見引擎檔頭（packages/rules payroll-engine）。
   */
  adjustmentsByEmployee: Map<string, PayrollAdjustment[]>
  /** 員工個人功能開關（只收有開關打開的人；noNightPremium 在引擎入口由 applyNightPolicy 套用）。 */
  featuresByEmployee?: Map<string, EmployeeFeatures>
  /**
   * 本期有效的員工固定津貼（employee_fixed_allowances；2026-11-08）→ 引擎第 7 個參數 extras.fixedAllowances。
   * 只收有有效津貼的人；資料表未套用時為空 Map。
   */
  fixedAllowancesByEmployee?: Map<string, FixedAllowanceInput[]>
  /** 所得稅代扣（2026-12-27：公司預設啟用查表、管理員可關；扶養人數＝income_tax_dependents 筆數）。 */
  incomeTaxByEmployee?: Map<string, { enabled: boolean; method: "table" | "flat5"; dependents: number }>
}

/**
 * Batch loader (the payroll run's shape). With `employeeIds` omitted the scope
 * is every employee of the tenant that has a salary structure (the run is
 * salary-driven); with ids it is those employees only (they need not have a
 * salary structure — the caller decides what to do without one).
 */
export async function loadPayrollInputs(
  tenantId: string,
  period: string,
  employeeIds?: string[],
): Promise<PayrollInputs> {
  // 2026-12-16（稽核 H7）：讀取並行化。彼此沒有依賴的讀取先一起發出（lib/parallel.ts early），之後**照原本的順序**
  // await、照原本的順序處理結果——同時失敗時丟出的仍是原順序裡第一個錯誤，計算與輸出逐位元不變。
  //   第 1 波：規則版本、salary_structures；有指定 employeeIds 時（scope 已知）連同下面全部 scope 讀取一起發。
  //   第 2 波：調薪（要 salary 的員工 id＋規則）；沒指定 employeeIds 時，scope＝salary 的 key → scope 讀取在這波發。
  // 規則依「計算月份」選版，不是「今天」——重算舊月份要拿當時的規則。
  const rulesP = early(() => loadRuleConfigFor(tenantId, period))

  // --- salary structures (the run is salary-driven) --------------------------
  // employeeIds＝[] → 不查（與序列版相同，下面直接回空結果）。
  const noScope = !!employeeIds && employeeIds.length === 0
  const salaryP = noScope
    ? null
    : early(async () => {
        const cols = await salarySelectCols()
        return await fetchAllPages<SalaryRow>((from, to) => {
          let salQuery = supabaseAdmin.from("salary_structures").select(cols).eq("tenant_id", tenantId)
          if (employeeIds) salQuery = salQuery.in("employee_id", employeeIds)
          return salQuery.order("id", { ascending: true }).range(from, to)
        }, "loadPayrollInputs (salaries)")
      })

  // scope（employeeIds 已知時）以外不依賴其他結果的讀取：假別主檔（扣薪比例；法定種類另由 loadLeavePayRaw 讀）。
  // 請假扣款比例：leave_breakdown 的 key 是假別 code → 假別主檔的 deduct_rate
  // （NULL 時 paid→0、unpaid→1）。
  const deductRateP = noScope ? null : early(() => loadDeductRateByCode(tenantId))
  const customQuotaP = noScope ? null : early(() => loadCustomLeaveQuotaByCode(tenantId))
  const legacyLeave = period < STATUTORY_LEAVE_PAY_FROM
  const startScopeReads = (scopeIds: string[]) => ({
    // 2025-12 以前重算要和當時相同 → 走舊的請假算法。
    legacyLeavePay: legacyLeave ? early(() => loadLegacyLeavePay(tenantId, period, scopeIds, deductRateP!)) : null,
    leavePay: legacyLeave ? null : early(() => loadLeavePayRaw(tenantId, period, scopeIds)),
    // --- 健保眷屬人數（依加保／退保日逐月計費，sql/0210）-------------------
    // 眷口數影響健保自付額（本人 + 眷口，法定上限 3 口由引擎裁切）。
    // 明細逐月判斷在 services/nhi-dependents-count.ts（加保當月起計、退保當月免計）；
    // 欄位未套用時退回舊行為（insured=true 全計）。
    dep: early(() => loadNhiDependentDetailCounts(tenantId, scopeIds, period)),
    overrides: early(() => loadNhiDependentsOverrides(tenantId, scopeIds)),
    insuredPeriods: early(() => loadInsuredPeriods(tenantId, scopeIds)),
    // 報銷、預支、扶養親屬全公司合計可能超過 1000 列（PostgREST 靜默截斷會少付／少扣）→ 分頁讀完。
    exp: early(() =>
      fetchAllPages<PayrollClaimRow>(
        (from, to) =>
          supabaseAdmin
            .from("expense_claims")
            .select("employee_id, nature, amount, advance_id")
            .eq("tenant_id", tenantId)
            .eq("period", period)
            .eq("status", "settled")
            .in("employee_id", scopeIds)
            .order("id", { ascending: true })
            .range(from, to),
        "loadPayrollInputs (expense_claims)",
      ),
    ),
    adv: early(() =>
      fetchAllPages<{ employee_id: string; balance: string | number | null }>(
        (from, to) =>
          supabaseAdmin
            .from("advances")
            .select("employee_id, balance")
            .eq("tenant_id", tenantId)
            .eq("status", "settled")
            .eq("balance_handling", "payroll")
            .eq("recovery_period", period)
            .in("employee_id", scopeIds)
            .order("id", { ascending: true })
            .range(from, to),
        "loadPayrollInputs (advances)",
      ),
    ),
    adjustments: early(() => loadAdjustmentsByEmployee(tenantId, period, scopeIds)),
    features: early(() => loadEmployeeFeaturesMap(tenantId, scopeIds)),
    fixedAllowances: early(() => loadFixedAllowancesByEmployee(tenantId, period, scopeIds)),
    incomeTaxDeps: early(async () => {
      const { data, error } = await fetchAllPages<{ employee_id: string }>(
        (from, to) =>
          supabaseAdmin
            .from("income_tax_dependents")
            .select("employee_id")
            .eq("tenant_id", tenantId)
            .in("employee_id", scopeIds)
            .order("id", { ascending: true })
            .range(from, to),
        "loadPayrollInputs (income_tax_dependents)",
      )
      if (error) {
        // 只有表／欄位還沒套用才當扶養 0 人；其他錯誤（連線、逾時）丟出——當成 0 人會多扣所得稅而且沒人知道。
        if (!isMissingTableError(error) && !isMissingColumnError(error)) throw new Error(`loadPayrollInputs (income_tax_dependents): ${error.message}`)
        warnSchemaGapOnce("income_tax_dependents", error)
        return new Map<string, number>()
      }
      const counts = new Map<string, number>()
      for (const r of data ?? []) counts.set(r.employee_id, (counts.get(r.employee_id) ?? 0) + 1)
      return counts
    }),
    tenantFeatures: early(() => readTenantFeatures(tenantId)),
  })
  let scopeReads = employeeIds && employeeIds.length > 0 ? startScopeReads(employeeIds) : null

  const { rules, version } = await rulesP
  if (noScope || !salaryP) {
    // 與序列版相同：salary 欄位探測仍要跑完（錯誤照丟），但不查任何員工資料。
    await salarySelectCols()
    return {
      rules,
      ruleConfigVersion: version,
      salaryByEmployee: new Map(),
      deductRateByCode: new Map(),
      dependentsByEmployee: new Map(),
      expensesByEmployee: new Map(),
      allowancesByEmployee: new Map(),
      advanceRecoveryByEmployee: new Map(),
      adjustmentsByEmployee: new Map(),
    }
  }
  const { data: salData, error: salErr } = await salaryP
  if (salErr) throw new Error(`loadPayrollInputs (salaries): ${salErr.message}`)
  const salaryByEmployee = new Map<string, SalaryRow>()
  for (const row of (salData ?? []) as unknown as SalaryRow[]) salaryByEmployee.set(row.employee_id, row)
  // applySalaryRaises 只改既有 key 的值（Map.set 同 key 不改順序、不增刪）→ scope 可在調薪前決定、與調薪並行。
  const scopeIds = employeeIds ?? Array.from(salaryByEmployee.keys())
  if (!scopeReads && scopeIds.length > 0) scopeReads = startScopeReads(scopeIds)
  // 調薪中（2026-11-17）：該月適用的員工改用新本薪＋舊投保（services/salary-raises.ts）。
  await applySalaryRaises(tenantId, period, salaryByEmployee, rules)

  const empty: PayrollInputs = {
    rules,
    ruleConfigVersion: version,
    salaryByEmployee,
    deductRateByCode: new Map(),
    dependentsByEmployee: new Map(),
    expensesByEmployee: new Map(),
    allowancesByEmployee: new Map(),
    advanceRecoveryByEmployee: new Map(),
    adjustmentsByEmployee: new Map(),
  }
  if (scopeIds.length === 0 || !scopeReads) return empty
  const reads = scopeReads

  const deductRateByCode = await deductRateP!
  const legacy = await reads.legacyLeavePay
  const leavePayRaw = await reads.leavePay
  const maternityHireDateMissing = leavePayRaw ? hireDateMissingOf(leavePayRaw) : (legacy?.hireDateMissing ?? [])
  const leaveNameByCode = (leavePayRaw ?? legacy)?.nameByCode
  const leavePayByEmployee: Map<string, LeaveRates> = leavePayRaw
    ? new Map(
        scopeIds.map((id) => [
          id,
          leavePayContextFor(leavePayRaw, id, {
            companyRateByCode: deductRateByCode,
            hoursPerDay: rules.payroll.dailyRegularHours,
            agreedHoursPerWeek: Number(salaryByEmployee.get(id)?.agreed_hours_per_week ?? 0),
            annualLeaveBasis: resolveAnnualLeavePolicy(rules).basis,
          }),
        ]),
      )
    : (legacy?.ratesByEmployee ?? new Map())

  // --- 健保眷屬人數（該月份計費口數；加保／退保日判斷見 nhi-dependents-count.ts）---
  const detailCountByEmployee = await reads.dep
  // 2026-11-17 直接輸入的眷屬人數（employees.nhi_dependents_override）：有填以此為準，沒填沿用明細筆數
  // （services/nhi-dependents-count.ts；migration 0108 未套用 → 只看明細）。試算與薪資執行都經這裡，健保欄一致。
  const overrideByEmployee = await reads.overrides
  const dependentsByEmployee = new Map<string, number>()
  for (const id of new Set([...detailCountByEmployee.keys(), ...overrideByEmployee.keys()])) {
    const n = resolveNhiDependents(overrideByEmployee.get(id), detailCountByEmployee.get(id) ?? 0)
    if (n > 0) dependentsByEmployee.set(id, n)
  }

  // --- 本期已核銷的報銷單（模組三第 1 條）---------------------------------
  // 兩種性質走引擎的不同路徑，**不可混算**：
  //   • reimbursement 實報實銷 → expenses，非所得，不進 gross、不影響保費
  //   • allowance     定額補貼 → allowances，屬薪資所得，進 gross
  // 只取 status='settled'：未核銷的單不該進當期薪資（故核銷必須在本
  // 端點之前執行，見 expense-settlements 的說明）。
  //
  // ⚠️ **排除綁了預支（`advance_id`）的報銷單**（模組三第 2、3 條；2026-10-11 由
  // `trip_request_id` 改成 `advance_id`）。有預支的花費是「先撥預支、回程沖抵」：員工已經先拿到
  // amount，憑證只是用來算 actualTotal；若同時走這裡的加項，公司會付兩次——預支一次、報銷再一次。
  // 那一軌只結差額（balance），見下方 advances 區塊。**自行墊付**的出差憑證（只綁出差單、
  // 沒綁預支）沒有預支可沖抵，照常在這裡給付——舊的 trip_request_id 判準會讓它永遠不付。
  // 判準與加總在 services/payroll-claims.ts（純函式，有單元測試）；這裡把 advance_id 一起讀回來。
  const { data: expData, error: expErr } = await reads.exp
  if (expErr) throw new Error(`loadPayrollInputs (expense_claims): ${expErr.message}`)
  const { expensesByEmployee, allowancesByEmployee } = sumClaimsForPayroll(
    (expData ?? []) as unknown as PayrollClaimRow[],
  )

  // --- 本期要結算的預支差額（模組三第 2、3 條：出差與零用金共用）--------------------------
  // 只取 balance_handling='payroll' 且 recovery_period 指到本期的已核銷列，
  // 兩種預支（trip / petty_cash）走同一條路徑。
  //   • balance > 0 → 實支超過預支，**公司補給員工**。性質同代墊款
  //     （非所得），故併入 expenses 加項。
  //   • balance < 0 → 預支有餘，**員工應退**。併入 advance 扣項。
  //
  // 註：`advance` 不該是 salary_structures 的固定欄位——預支沖抵是逐期
  // 發生的事件，放在薪資結構上會變成人工改且無歷史。正確來源就是這裡，
  // 與 expenses / allowances 同一個模式。（修正帳本待辦 #3 的一半。）
  const { data: advData, error: advErr } = await reads.adv
  if (advErr) throw new Error(`loadPayrollInputs (advances): ${advErr.message}`)
  const advanceRecoveryByEmployee = new Map<string, number>()
  for (const row of (advData ?? []) as Array<{
    employee_id: string
    balance: string | number | null
  }>) {
    const balance = Number(row.balance ?? 0)
    if (balance > 0) {
      // 公司補給員工 → 加在實發（非所得，同代墊款）。
      expensesByEmployee.set(row.employee_id, (expensesByEmployee.get(row.employee_id) ?? 0) + balance)
    } else if (balance < 0) {
      // 員工應退 → 從薪資扣回（引擎的 advance 為正值扣項）。
      advanceRecoveryByEmployee.set(
        row.employee_id,
        (advanceRecoveryByEmployee.get(row.employee_id) ?? 0) + Math.abs(balance),
      )
    }
  }

  // --- 本期一次性加減項（前期更正）----------------------------------------
  // 放進哪一期由那一列的 period 決定（HR 在薪資作業頁逐人維護）；軟刪除的不算。見 services/payroll-adjustments.ts。
  const adjustmentsByEmployee = await reads.adjustments
  const featuresByEmployee = await reads.features
  // --- 本期有效的員工固定津貼（2026-11-08）：每月自動帶入；生效期間判斷見 @hr/rules activeFixedAllowancesForPeriod。
  const fixedAllowancesByEmployee = await reads.fixedAllowances
  const incomeTaxSettings = incomeTaxSettingsOf((await reads.tenantFeatures).data?.features)
  const incomeTaxDepCounts = await reads.incomeTaxDeps
  const incomeTaxByEmployee = new Map(
    scopeIds.map((id) => [id, { ...incomeTaxSettings, dependents: incomeTaxDepCounts.get(id) ?? 0 }]),
  )
  // --- 加退保日（到職日、離職日）：掛在薪資結構上，薪資執行、月表試算、報表、即時健保費都經 toSalaryStructure 帶進引擎。
  for (const [id, insuredPeriod] of await reads.insuredPeriods) {
    const row = salaryByEmployee.get(id)
    if (row) salaryByEmployee.set(id, { ...row, insured_period: insuredPeriod })
  }

  return {
    featuresByEmployee,
    fixedAllowancesByEmployee,
    incomeTaxByEmployee,
    rules,
    ruleConfigVersion: version,
    salaryByEmployee,
    deductRateByCode,
    leavePayByEmployee,
    maternityHireDateMissing,
    leaveNameByCode,
    customLeaveQuotaByCode: customQuotaP ? await customQuotaP : undefined,
    dependentsByEmployee,
    expensesByEmployee,
    allowancesByEmployee,
    advanceRecoveryByEmployee,
    adjustmentsByEmployee,
  }
}

/** 在保期間＋原始的在職狀態與日期（薪資執行的提醒用，services/employment-warnings.ts；引擎只看 from／to／ended）。 */
export interface EmploymentPeriod extends InsuredPeriod {
  active: boolean
  hireDate: string | null
  terminatedAt: string | null
}

/**
 * 員工的在保期間：預設以到職日當加保日、離職日（最後在職日，當天仍在職）當退保日。沒有日期＝整月在保。
 *   • 已停用但沒有離職日 → ended：不知道哪天退保，不扣（薪資執行 warnings 提醒補離職日）
 *   • 在職且離職日早於到職日 → 上一段任職留下的離職日，不採用
 * 欄位不存在（舊庫）→ 空 Map。
 */
export async function loadInsuredPeriods(tenantId: string, employeeIds: string[]): Promise<Map<string, EmploymentPeriod>> {
  const out = new Map<string, EmploymentPeriod>()
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, status, hire_date, terminated_at")
    .eq("tenant_id", tenantId)
    .in("id", employeeIds)
  if (error) {
    if (!isMissingColumnError(error)) throw new Error(`loadPayrollInputs (employment dates): ${error.message}`)
    warnSchemaGapOnce("employees.employment_dates", error)
    return out
  }
  for (const e of (data ?? []) as Array<{ id: string; status?: string | null; hire_date?: string | null; terminated_at?: string | null }>) {
    const from = e.hire_date?.slice(0, 10) || undefined
    let to = e.terminated_at?.slice(0, 10) || undefined
    const active = (e.status || "active") === "active"
    if (active && from && to && to < from) to = undefined
    const ended = !active && !to
    out.set(e.id, {
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(ended ? { ended } : {}),
      active,
      hireDate: from ?? null,
      terminatedAt: e.terminated_at?.slice(0, 10) || null,
    })
  }
  return out
}

/** One employee's engine-ready inputs (the attendance-sheet money preview). */
export interface EmployeePayrollInputs {
  /** 計算月份 'YYYY-MM'（引擎選勞退月提繳分級表的版本用）。 */
  period?: string
  rules: RuleConfig
  ruleConfigVersion: number
  /** null when the employee has no salary_structures row. */
  salaryRow: SalaryRow | null
  /** Engine SalaryStructure (眷口數、預支沖抵已併入); null without a salary row. */
  salary: SalaryStructure | null
  deductRateByCode: Map<string, number>
  /** 這位員工的請假扣薪比例；有就優先於 deductRateByCode。 */
  leavePay?: LeaveRates
  expenses: number
  allowances: number
  /** 本期一次性加減項（前期更正）；試算與薪資執行用同一份，月表上的數字才會等於薪資單。 */
  adjustments: PayrollAdjustment[]
  /** 員工個人功能開關（noNightPremium → 引擎入口 applyNightPolicy）。 */
  features: EmployeeFeatures | null
  /** 本期有效的固定津貼（試算與薪資執行用同一份）。 */
  fixedAllowances?: FixedAllowanceInput[]
  incomeTax?: { enabled: boolean; method: "table" | "flat5"; dependents: number }
  /** 假別 code → 中文名稱（明細顯示用）。 */
  leaveNameByCode?: Map<string, string>
}

export async function buildPayrollInputs(
  tenantId: string,
  employeeId: string,
  period: string,
): Promise<EmployeePayrollInputs> {
  const batch = await loadPayrollInputs(tenantId, period, [employeeId])
  const salaryRow = batch.salaryByEmployee.get(employeeId) ?? null
  return {
    period,
    rules: batch.rules,
    ruleConfigVersion: batch.ruleConfigVersion,
    salaryRow,
    salary: salaryRow
      ? toSalaryStructure(
          salaryRow,
          batch.dependentsByEmployee.get(employeeId) ?? 0,
          batch.advanceRecoveryByEmployee.get(employeeId) ?? 0,
        )
      : null,
    deductRateByCode: batch.deductRateByCode,
    leavePay: batch.leavePayByEmployee?.get(employeeId),
    expenses: batch.expensesByEmployee.get(employeeId) ?? 0,
    allowances: batch.allowancesByEmployee.get(employeeId) ?? 0,
    adjustments: batch.adjustmentsByEmployee.get(employeeId) ?? [],
    features: batch.featuresByEmployee?.get(employeeId) ?? null,
    fixedAllowances: batch.fixedAllowancesByEmployee?.get(employeeId) ?? [],
    incomeTax: batch.incomeTaxByEmployee?.get(employeeId),
    leaveNameByCode: batch.leaveNameByCode,
  }
}

/**
 * 薪資單明細的「請假扣款(code)」「給薪假工資(code)」改顯示假別中文名稱（2026-12-11 驗收）。就地改 lines 的 label；
 * 對不到名稱（特殊假日、已刪的假別）保留原字。
 */
export function relabelLeaveLines<
  T extends { lines: Array<{ label: string }>; leaveSummary?: Array<{ code: string; name?: string }> },
>(breakdown: T, nameByCode: Map<string, string> | undefined): T {
  if (!nameByCode || nameByCode.size === 0) return breakdown
  for (const line of breakdown.lines) {
    const m = /^(請假扣款|給薪假工資)\((.+)\)$/.exec(line.label)
    const name = m ? nameByCode.get(m[2]!) : undefined
    if (m && name) line.label = `${m[1]}(${name})`
  }
  // 逐假別彙總（2026-12-27）同樣補中文名稱，明細顯示「生日假 1 天」而不是代碼。
  for (const entry of breakdown.leaveSummary ?? []) {
    const name = nameByCode.get(entry.code)
    if (name) entry.name = name
  }
  return breakdown
}

/** Convenience: run the engine on one employee's inputs (throws like computePayslip). */
export function computeFromInputs(
  days: AttendanceDay[],
  inputs: EmployeePayrollInputs,
): ReturnType<typeof computePayslip> | null {
  if (!inputs.salary) return null
  const policy = applyNightPolicy(inputs.features, days, inputs.rules)
  return relabelLeaveLines(
    computePayslip(policy.days, applyEmployeeSalaryPolicy(inputs.features, inputs.salary), policy.rules, inputs.expenses, inputs.allowances, inputs.adjustments, {
      fixedAllowances: inputs.fixedAllowances ?? [],
      period: inputs.period,
      incomeTax: inputs.incomeTax,
    }),
    inputs.leaveNameByCode,
  )
}
