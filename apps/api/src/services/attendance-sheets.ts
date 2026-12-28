import {
  overtimeDayPricingBasis,
  priceOvertimeDay,
  resolveOvertimeBasis,
  resolveOvertimeBeyondCap,
  resolveOvertimeExcludeUnapproved,
  resolveOvertimeDailyCapMinutes,
  resolveOvertimeMonthlyAlertHours,
  resolveOvertimeMonthlyCapHours,
  resolvePayrollGates,
  resolveOvertimeMealBreak,
  resolveOvertimeRule,
  overtimeWhenFor,
  overtimeMealDeductionMinutes,
  capCountableMinutes,
  monthlyOvertimeAlertMinutes,
  normalizeLateDecision,
  undecidedLateWarning,
  type AttendanceDay,
  type DayType,
  type LateDecision,
  type OvertimeBeyondCap,
  type OvertimeSegment,
  type RuleConfig,
  type SalaryStructure,
} from "@hr/rules"
import { computePayslip } from "./premium-override.js"
import { chunk, fetchAllPages, selectAllPages } from "../lib/select-all-pages.js"
import { mapLimit } from "../lib/map-limit.js"
import { early } from "../lib/parallel.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { formatLeaveDurationMinutes } from "../lib/leave-duration.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { loadDefaultCompanyTaxId } from "../lib/letterhead.js"
import {
  addDaysKey,
  dayWindowUtc,
  diffDaysKey,
  localDateKey,
  monthRangeKeys,
  todayKey,
  weekdayOfKey,
  type DateKey,
} from "../lib/tz.js"
import { columnsExist, isMissingColumnError, isMissingTableError, punchRecordsHaveWfh, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { managerOfEmployee } from "../middleware/scope.js"
import { settleAttendance } from "./settlement.js"
import { isPartTimeType, loadShiftResolver } from "./employee-shifts.js"
import { asDayTypeOrWorkday, buildDayTypeResolver, DEFAULT_WEEKEND_POLICY, loadDayTypeResolver, REGULAR_LEAVE, type DayTypeResolver } from "./day-type.js"
import { applyEmployeeSalaryPolicy, applyNightPolicy, loadEmployeeFeatures, loadEmployeeFeaturesMap, rulesForEmployee, type EmployeeFeatures } from "./employee-features.js"
import { coveredByRequests, loadApprovedAbsences } from "./absence-cover.js"
import { tenantBlocksApproveOnUnsettledLeave } from "./leave-settlement.js"
import { pairPunchesTz, wfhPunchDates } from "./punch-pairing.js"
import { capMinutesFor } from "./overtime-cap.js"
import { approvedOtDatesFor, excludeUnapprovedOvertime, preApprovalRequired, type ApprovedOtSpan } from "./overtime-approval.js"
import {
  attendedDay,
  consecutiveWorkRuns,
  dailyTotalWorkMinutes,
  DAILY_TOTAL_CAP_MINUTES,
  MONTHLY_OT_LEGAL_CAP_MINUTES,
  regularLeaveWorkMessage,
  SEVEN_DAY_MAX_CONSECUTIVE,
  sevenDayLookbackFrom,
} from "./compliance.js"
import { writeAuditLog } from "./audit.js"
import { loadUnapprovedOvertimeDates } from "./unapproved-overtime-report.js"
import { dayFlagsOf, specialDayLabelOf } from "./day-flags.js"
import { specialDayLabel } from "./special-leave-days.js"
import { overtimeSettlementsHaveOverride, reapprovedAmounts } from "./overtime-override.js"
import { BEYOND_CAP_VOID_NOTE } from "./overtime-void.js"
import { assertPeriodOpen } from "./period-lock.js"
import { exemptDatesOf, loadLateReportsForPeriod, undecidedCountOf, type LateReportRow } from "./late-reports.js"
import {
  buildPayrollInputs,
  loadPayrollInputs,
  loadRuleConfigFor,
  toAttendanceDay,
  oneRestOneOffFlags,
  type AttendanceDayInput,
  type AttendanceDayRow,
  type EmployeePayrollInputs,
} from "./payroll-inputs.js"
import { employeePayrollInputsOf } from "./payroll-inputs-batch.js"
import type { LeaveRates } from "./leave-pay-context.js"
import {
  SHEET_TRANSITIONS,
  type AnomalySeverity,
  type MoneyPreviewError,
  type SheetAnomaly,
  type SheetDayView,
  type SheetMoney,
  type SheetStatus,
  type SheetTotals,
  type SheetView,
} from "./attendance-sheet-types.js"
import { engineRejects } from "./salary-completeness.js"
import { partialInsuranceOf } from "../lib/insurance-days.js"
import { modernizeOtTierLabels, otTierLabelsFor, sheetColumnNotes } from "./attendance-sheet-notes.js"
import { hourlyLayoutOf } from "./hourly-sheet-layout.js"
import { loadStatementExpenses } from "./statement-expenses.js"

/**
 * Attendance sheets — 亞斯特 P1 出勤月表 的月結流程核心（DB ↔ SheetView）。
 *
 * 老闆每月靠 Excel「出勤統計表」審核出勤；這裡把同一件事做進系統：
 *   generateSheets  系統先結算（settleAttendance）再把逐日數字攤成一張月表
 *                   （attendance_sheets ＋ attendance_sheet_days，整月每天一列）
 *   computeAnomalies 依規則把日級／月級異常寫在表上（帶中文訊息），送出前
 *                   error 級要員工確認（anomaly_ack）
 *   getSheetView    組前端／匯出共用的 SheetView（services/attendance-sheet-types.ts）
 *   submit/review/approve/return/reopen/lock  狀態機（SHEET_TRANSITIONS），
 *                   approve 時寫入 snapshot 凍結（薪資結算讀快照，不再重算）
 *
 * 計算欄 vs 人工欄：每次重算只覆寫計算欄；`overtime_minutes_override /
 * override_reason / content / outing_note / project_id / note / anomaly_ack`
 * 是人（員工或 HR）填的，重算一律保留。
 *
 * 所有查詢走 supabaseAdmin（service_role，bypass RLS），每一句都自帶
 * `tenant_id` 過濾——這是唯一的租戶邊界。
 *
 * Schema 相容：packages/db migration 0039 未套用時兩張表不存在；讀取端以
 * `SheetTableMissingError`（HTTP 503 `sheets_not_migrated`）明確回報，
 * 薪資結算端則視為「沒有月表」降級（見 routes/payroll.ts）。
 */

// ─────────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────────

export type SheetErrorCode =
  | "not_found"
  | "day_not_found"
  | "invalid_transition"
  | "locked"
  | "sheet_not_editable"
  | "anomalies_unacknowledged"
  | "version_conflict"
  | "sheets_not_migrated"
  | "invalid_period"
  | "invalid_project"
  /** 2026-10-17 晚餐勾選：migration 0070（attendance_days.dinner_taken）未套。 */
  | "dinner_not_migrated"
  /** 2026-10-17 晚餐勾選：那天沒有出勤結算列（沒打卡）——沒有工時就沒有晚餐可扣。 */
  | "no_attendance_for_dinner"

/** Typed failure the route layer maps to HTTP (`{error: code, ...details}`). */
export class SheetError extends Error {
  readonly code: SheetErrorCode
  readonly httpStatus: number
  readonly details?: Record<string, unknown>
  constructor(code: SheetErrorCode, httpStatus: number, details?: Record<string, unknown>) {
    super(code)
    this.name = "SheetError"
    this.code = code
    this.httpStatus = httpStatus
    this.details = details
  }
}

function wrapDbError(scope: string, err: { code?: string | null; message?: string | null }): Error {
  if (isMissingTableError(err)) {
    warnSchemaGapOnce("attendance_sheets", err)
    return new SheetError("sheets_not_migrated", 503)
  }
  return new Error(`${scope}: ${err.message ?? "unknown error"}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// Row shapes (snake_case, as PostgREST returns them)
// ─────────────────────────────────────────────────────────────────────────────

export interface SheetRow {
  id: string
  tenant_id: string
  employee_id: string
  period: string
  status: SheetStatus
  manager_emp_id: string | null
  submitted_at: string | null
  submitted_by: string | null
  manager_reviewed_at: string | null
  manager_reviewed_by: string | null
  approved_at: string | null
  approved_by: string | null
  locked_at: string | null
  returned_at: string | null
  returned_by: string | null
  return_reason: string | null
  reopen_reason: string | null
  rule_config_version: number | null
  computed_at: string | null
  month_anomalies: SheetAnomaly[]
  snapshot: SheetSnapshot | null
  version: number
}

export interface SheetDayRow {
  id?: string
  sheet_id: string
  work_date: string
  weekday: number | null
  day_type: string | null
  first_in: string | null
  last_out: string | null
  worked_minutes: number
  late_minutes: number | null
  early_leave_minutes: number | null
  overtime_minutes_computed: number
  ot_tier1_minutes: number | null
  ot_tier2_minutes: number | null
  ot_tier3_minutes: number | null
  outing_minutes: number | null
  leave_minutes_computed: number | null
  leave_summary: string | null
  wfh: boolean
  anomalies: SheetAnomaly[]
  overtime_minutes_override: number | null
  override_reason: string | null
  content: string | null
  outing_note: string | null
  project_id: string | null
  note: string | null
  anomaly_ack: string | null
}

const SHEET_COLS =
  "id, tenant_id, employee_id, period, status, manager_emp_id, submitted_at, submitted_by, manager_reviewed_at, manager_reviewed_by, approved_at, approved_by, locked_at, returned_at, returned_by, return_reason, reopen_reason, rule_config_version, computed_at, month_anomalies, snapshot, version"

const DAY_COLS =
  "id, sheet_id, work_date, weekday, day_type, first_in, last_out, worked_minutes, late_minutes, early_leave_minutes, overtime_minutes_computed, ot_tier1_minutes, ot_tier2_minutes, ot_tier3_minutes, outing_minutes, leave_minutes_computed, leave_summary, wfh, anomalies, overtime_minutes_override, override_reason, content, outing_note, project_id, note, anomaly_ack"

/**
 * 月表清單的欄位：不撈整包核准快照（一張數十 KB），只取清單用到的兩個合計值（jsonb 路徑，保留數字／字串型別；
 * 沒有快照或沒有那個值＝null）。
 */
const SHEET_LIST_COLS =
  "id, employee_id, period, status, manager_emp_id, submitted_at, approved_at, computed_at, month_anomalies, snapshot_ot_total:snapshot->totals->otTotal, snapshot_alert:snapshot->totals->overtimeMonthlyAlert"

type SheetListRow = Pick<
  SheetRow,
  "id" | "employee_id" | "period" | "status" | "manager_emp_id" | "submitted_at" | "approved_at" | "computed_at" | "month_anomalies"
> & { snapshot_ot_total?: number | null; snapshot_alert?: SheetTotals["overtimeMonthlyAlert"] | null }

/** The seven columns a recompute never touches. */
export const MANUAL_DAY_FIELDS = [
  "overtime_minutes_override",
  "override_reason",
  "content",
  "outing_note",
  "project_id",
  "note",
  "anomaly_ack",
] as const

/**
 * What `approveSheet` freezes. A full SheetView (money included) plus what
 * payroll needs to re-run the engine *without* touching attendance_days:
 * `payrollDays` is the engine-ready AttendanceDay[] (effective overtime,
 * leaves with codes + deduct rates, night minutes) — SheetDayView alone has
 * no night minutes and only a text leave summary, so it cannot feed the
 * engine. `salaryStructure` is the structure used for the money preview.
 */
export interface SheetSnapshot extends SheetView {
  snapshotVersion: 1
  snapshotAt: string
  ruleConfigVersion: number | null
  salaryStructure: SalaryStructure | null
  payrollDays: AttendanceDayInput[]
}

const periodRe = /^\d{4}-(0[1-9]|1[0-2])$/

/** 法定月加班警示門檻（小時）——SheetTotals.overtimeMonthlyAlert 的三個字面值。 */
/** 規則讀不到時的月加班警示門檻（＝@hr/rules 預設 36／40／46）。 */
const FALLBACK_MONTHLY_ALERT_HOURS: readonly number[] = [36, 40, 46]

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers (exported for the unit tests)
// ─────────────────────────────────────────────────────────────────────────────

export function effectiveOvertime(day: Pick<SheetDayRow, "overtime_minutes_computed" | "overtime_minutes_override">): number {
  return day.overtime_minutes_override ?? day.overtime_minutes_computed ?? 0
}

/**
 * 把「有效加班分鐘」依該日型的規則 `tiers` 累進切成三級（Excel 的「2小時內／
 * 3-8小時／9-12小時」三欄）。`uptoHours` 是累計上限：120 分鐘走 tier1、之後
 * 到 480 分鐘走 tier2、再之後 tier3。規則沒有 tiers（單一倍率，如預設的
 * fixed_holiday ×1）→ 全部記在 tier1；超過三段的規則，第三段起併入 tier3。
 *
 * 只看該日的法定規則；例假／國定假日「取高者」要用 sheetOvertimeTiers（帶出勤列）。
 */
export function splitOvertimeTiers(
  effectiveMinutes: number,
  dayType: DayType,
  rules: RuleConfig,
  /** 特休日出勤：級距照國定假日規則（@hr/rules overtimeWhenFor）。 */
  ptoWork?: boolean,
): { tier1: number; tier2: number; tier3: number } {
  // resolveOvertimeRule：例假沒設定規則時採法定預設，不退回休息日（與引擎同一支）。
  return splitMinutesByRule(effectiveMinutes, resolveOvertimeRule(rules, overtimeWhenFor(dayType, ptoWork)))
}

/** 依一條加班規則的 tiers 累進切三欄（與引擎 priceOvertimeDay 的切段同一個算法：uptoHours 為累計上限）。 */
function splitMinutesByRule(
  effectiveMinutes: number,
  rule: { tiers?: { uptoHours?: number; multiplier: number }[] } | undefined,
): { tier1: number; tier2: number; tier3: number } {
  const out = { tier1: 0, tier2: 0, tier3: 0 }
  const minutes = Math.max(0, Math.round(effectiveMinutes))
  if (minutes === 0) return out
  if (!rule?.tiers || rule.tiers.length === 0) {
    out.tier1 = minutes
    return out
  }
  let remaining = minutes
  let consumed = 0
  rule.tiers.forEach((tier, idx) => {
    if (remaining <= 0) return
    const capMinutes = tier.uptoHours != null ? Math.round(tier.uptoHours * 60) : Infinity
    const seg = Math.min(remaining, capMinutes - consumed)
    if (seg <= 0) return
    const slot = idx === 0 ? "tier1" : idx === 1 ? "tier2" : "tier3"
    out[slot] += seg
    remaining -= seg
    consumed += seg
  })
  // 最後一段若有上限（設定沒留無上限段），超出的分鐘仍屬加班 → 併入最後一級。
  if (remaining > 0) {
    const slot = rule.tiers.length === 1 ? "tier1" : rule.tiers.length === 2 ? "tier2" : "tier3"
    out[slot] += remaining
  }
  return out
}

/** 月表一天的加班分欄＋計價基準說明（SheetDayView.overtime 的 tier1-3 與 pricing）。 */
export interface SheetOvertimeTiers {
  tier1: number
  tier2: number
  tier3: number
  pricing?: NonNullable<SheetDayView["overtime"]["pricing"]>
}

/**
 * 月表加班分欄（2026-12-10）：照薪資引擎「實際選中的計價段」切三欄。
 *
 * 例假（regularLeavePay='max_rest_day'，預設）／國定假日（fixedHolidayPay='max_weekday'）出勤，引擎會拿
 * 法定（8h×1）和休息日／平日分段比，取金額高者（@hr/rules overtimeDayPricingBasis，與 computePayslip 同一組
 * 函式）。選中休息日／平日分段時，分欄改用那條規則的 tiers 與實際分鐘數切（例：例假實做 5.5h → 2h／3.5h），
 * 並標「依休息日分段計價」；選中法定時維持原本切法，標「例假：給一日工資」。
 * 平日／休息日沒有「取高者」，與引擎一樣照該日規則逐日累進切段。只影響顯示，金額一律由引擎算。
 *
 * `attendance`：當天的 attendance_days 列（引擎吃的 workedMinutes／晚餐／特休出勤／補休旗標都從這裡來）。
 * 沒有出勤列 → 該日不進薪資引擎，退回只看法定規則。
 */
export function sheetOvertimeTiers(
  effectiveMinutes: number,
  dayType: DayType,
  rules: RuleConfig,
  attendance: AttendanceDayRow | undefined,
): SheetOvertimeTiers {
  const ptoWork = dayFlagsOf(attendance?.anomaly).ptoWork === true
  const minutes = Math.max(0, Math.round(effectiveMinutes))
  if (!attendance || minutes === 0) return splitOvertimeTiers(minutes, dayType, rules, ptoWork)
  const basis = overtimeDayPricingBasis(
    { ...toAttendanceDay(attendance, new Map()), dayType, overtimeMinutes: minutes },
    rules,
  )
  if (!basis) return splitOvertimeTiers(minutes, dayType, rules, ptoWork)
  const tiers = splitMinutesByRule(basis.minutes, basis.rule)
  if (!basis.compared) return tiers
  return { ...tiers, pricing: { basis: basis.basis, label: overtimePricingLabel(basis.basis, basis.pricedWhen, dayType, ptoWork) } }
}

function overtimePricingLabel(basis: "statutory" | "alternative", pricedWhen: string, dayType: DayType, ptoWork: boolean): string {
  if (basis === "alternative") return pricedWhen === "rest_day" ? "依休息日分段計價" : "依平日加班分段計價"
  if (ptoWork) return "特休出勤：給一日工資"
  return dayType === "regular_leave" ? "例假：給一日工資" : "國定假日：給一日工資"
}

/**
 * 有效加班合計（分）→ SheetTotals.overtimeMonthlyAlert：已達的最高門檻（小時字串），未達 "none"。
 * 2026-12-11 業主：門檻與月級提醒異常同一個來源＝規則 monthlyAlertHours（預設 36／40／46），不再寫死。
 */
export function overtimeMonthlyAlert(
  totalMinutes: number,
  thresholds: readonly number[] = FALLBACK_MONTHLY_ALERT_HOURS,
): SheetTotals["overtimeMonthlyAlert"] {
  const hours = totalMinutes / 60
  let level: SheetTotals["overtimeMonthlyAlert"] = "none"
  for (const t of [...thresholds].sort((a, b) => a - b)) {
    if (hours >= t) level = `${t}`
  }
  return level
}

/**
 * 三個加班欄的欄名（2026-12-11 業主統一）：依平日加班規則的段位產生「前N小時／超過N小時／超過M小時」，
 * 預設規則（2h／8h）＝「前2小時／超過2小時／超過8小時」。月表畫面、xlsx、出勤表列印共用。
 * 實作在 attendance-sheet-notes.ts（與表頭說明同一處）。
 */
export function otTierLabels(rules: RuleConfig): [string, string, string] {
  return otTierLabelsFor(rules)
}

/**
 * M1：把月加班上限之外的分鐘依「日期序」歸給最後那幾天（純函式）。
 * 逐日累計有效加班，累計一超過 `capMinutes`，超出的部分就算在當天頭上
 * （剛好等於上限不算超）；後面每一天則整天都是超額。
 * 例：上限 40h、日序 10/10/10/8/6 小時 → 只有第 5 天有 4 小時超額。
 * `capMinutes <= 0` 視為沒有上限（回空 Map）。
 * 累計的是「算進月上限的分鐘」（@hr/rules capCountableMinutes，2026-10-17 一例一休）：平日／休息日全計、
 * 國定假日與特休出勤只計 8h 以外、例假 0。沒帶 dayType 的舊呼叫端視同平日（全計）。
 */
export function allocateBeyondCap(
  days: Array<{ date: string; effective: number; dayType?: DayType; ptoWork?: boolean }>,
  capMinutes: number,
  regularMinutes = 480,
): Map<string, number> {
  const out = new Map<string, number>()
  if (!Number.isFinite(capMinutes) || capMinutes <= 0) return out
  let cumulative = 0
  for (const day of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
    const effective = capCountableMinutes(
      { dayType: day.dayType ?? "workday", overtimeMinutes: Math.max(0, Math.round(day.effective)), ptoWork: day.ptoWork },
      regularMinutes,
    )
    cumulative += effective
    const beyond = Math.min(Math.max(0, cumulative - capMinutes), effective)
    if (beyond > 0) out.set(day.date, beyond)
  }
  return out
}

/** 特殊假日名稱接在請假摘要前：`颱風假（無薪）；事假 2h`。純函式。 */
export function withSpecialDayLabel(label: string | null | undefined, summary: string | null): string | null {
  if (!label) return summary
  return summary ? `${label}；${summary}` : label
}

function specialLabelFromResolver(hit: { name: string; paid: boolean } | null | undefined): string | null {
  return hit ? specialDayLabel(hit) : null
}

/** `{sick: 90, annual: 480}` → `病假 1.5h；特休 8h`（code 找不到名稱就用 code）。 */
export function formatLeaveSummary(
  breakdown: Record<string, number> | null | undefined,
  nameByCode: Map<string, string>,
): string | null {
  if (!breakdown || typeof breakdown !== "object") return null
  const parts = Object.entries(breakdown)
    .filter(([, m]) => Number(m) > 0)
    .map(([code, m]) => `${nameByCode.get(code) ?? code} ${trimHours(Number(m) / 60)}h`)
  return parts.length > 0 ? parts.join("；") : null
}

function trimHours(h: number): string {
  return String(Math.round(h * 100) / 100)
}

/**
 * 「該日有沒有被引擎扣晚餐」——attendance_days 只存扣完的 overtime_minutes，
 * 但引擎的 raw 加班可由 worked_minutes 反推（平日 = worked − 正常工時；
 * 例假／固定假 = 全部工時），扣餐條件是 extended > mealBreak.afterMinutes。
 * 這裡照 worktime-engine.applyOvertimePipeline 的同一條式子重算判斷。
 * `regularMinutes` 省略 = 法定正常工時；W9 的 basis='shift' 由呼叫端帶班表淨工時，
 * 與 settlement.ts 當時算加班用的基準一致（否則「有沒有扣晚餐」會判錯）。
 */
export function mealDeducted(
  workedMinutes: number,
  dayType: DayType,
  rules: RuleConfig,
  regularMinutes?: number,
  /** 當天的晚餐勾選／特休出勤（與 settlement 帶給引擎的 DayContext 同值）。 */
  flags?: { dinnerTaken?: boolean; ptoWork?: boolean },
): boolean {
  const regular = regularMinutes != null && regularMinutes > 0
    ? Math.round(regularMinutes)
    : Math.round(rules.payroll.dailyRegularHours * 60)
  // raw 的定義與引擎一致：平日（非特休出勤）＝超過正常工時的部分；其餘＝整天工時。
  const weekdayLike = dayType === "workday" && !flags?.ptoWork
  const raw = weekdayLike ? Math.max(0, workedMinutes - regular) : workedMinutes
  return overtimeMealDeductionMinutes(raw, rules, dayType, regular, flags) > 0
}

/** attendance_days／月表列的 day_type → DayType（含例假 regular_leave；不認得＝workday）。services/day-type.ts。 */
function asDayType(v: string | null | undefined): DayType {
  return asDayTypeOrWorkday(v)
}

// ─────────────────────────────────────────────────────────────────────────────
// Anomalies (pure)
// ─────────────────────────────────────────────────────────────────────────────

/** Per-day facts the day row itself does not carry (punch/schedule/leave context). */
export interface AnomalyDayFacts {
  /** A schedules row exists for this employee/day. */
  scheduled: boolean
  /** Net minutes of the scheduled shift (span − break); null when no shift. */
  shiftNetMinutes: number | null
  /** 'in' punches on this day that found no 'out' (→ missing_out). */
  unpairedIn: number
  /** 'out' punches on this day that found no 'in' (→ missing_in). */
  unpairedOut: number
  /** attendance_days.anomaly.unpairedPunches. */
  unpairedPunches: number
  /** attendance_days.anomaly.unpairedOutings. */
  unpairedOutings: number
  /** Any punch that day with source='manual' (補打卡落地). */
  manualPunch: boolean
  /** 2026-10-11 遲到說明：員工打卡時填的遲到原因（沒有 → 省略）。 */
  lateReason?: string | null
  /** 老闆的決定（affects／exempt；沒決定 → null，視為影響全勤）。 */
  lateDecision?: LateDecision
  /** 特休日出勤（attendance_days.anomaly.flags.ptoWork，settleAttendance 寫入；2026-10-17）。 */
  ptoWork?: boolean
  /**
   * 當天晚餐的最終值（2026-10-17）：月表手動值（attendance_days.dinner_taken）優先，否則下班卡勾選
   * （settleAttendance 寫在 attendance_days.anomaly.flags.dinnerTaken）；都沒有／migration 0070 未套 → undefined（不扣）。
   */
  dinnerTaken?: boolean
  /** 例假出勤應補假日數（attendance_days.anomaly.flags.compDayOwed，settleAttendance 寫入；2026-10-17）。 */
  compDayOwed?: number
}

export interface AnomalyContext {
  tz: string
  rules: RuleConfig
  /** work_date → facts; a missing entry means "nothing known" (all zero/false). */
  dayFacts: Map<DateKey, AnomalyDayFacts>
  /** pending 假單（期間內）數量。 */
  pendingLeaveCount: number
  /**
   * B8：已核准但尚未核銷（settled_at IS NULL，期間內重疊）假單數量。Optional
   * （非 undefined 就參與判斷）是為了不破壞既有
   * __tests__/attendance-sheets-anomalies.test.ts 手工建構 AnomalyContext 的
   * fixture（那個檔案不在本次任務改動範圍內）——真正的生產路徑
   * （anomalyContextFor）一定會填這兩欄。
   */
  unsettledLeaveCount?: number
  /** B8：tenants.features.attendance.blockApproveOnUnsettledLeave——true 時上面那條異常升級為 error。 */
  blockApproveOnUnsettledLeave?: boolean
  hasSalaryStructure: boolean
  /**
   * M1 月加班上限（分）。省略 → 由 `overtime.monthlyCapHours` 推（預設 40h）。
   * 三個欄位都做成 optional 是為了不破壞既有手工建構 AnomalyContext 的測試
   * fixture；生產路徑（anomalyContextFor）一定會填。
   */
  capMinutes?: number
  /** M1 超過上限的處理方式（預設 settle_separately）；只影響訊息措辭，異常一律照發。 */
  beyondCap?: OvertimeBeyondCap
  /** M1：該月「有已核准加班單」的日期集合——超額日不在集合裡就升級成 error。 */
  approvedOtDates?: Set<DateKey>
  /** 2026-10-11：本月遲到說明還沒經老闆決定的筆數（視為影響全勤）；> 0 發月級提醒。 */
  undecidedLateCount?: number
  /**
   * 2026-10-17 七休一跨月：月初前 6 天內有出勤的日期（attendance_days.worked_minutes > 0）。
   * 省略＝不看上月尾（手工 fixture）；生產路徑（anomalyContextFor）一定會填。
   */
  priorWorkedDates?: DateKey[]
}

export interface AnomalyResult {
  /** work_date → that day's anomalies (only days with ≥1 anomaly are present). */
  days: Map<DateKey, SheetAnomaly[]>
  month: SheetAnomaly[]
}

const EMPTY_FACTS: AnomalyDayFacts = {
  scheduled: false,
  shiftNetMinutes: null,
  unpairedIn: 0,
  unpairedOut: 0,
  unpairedPunches: 0,
  unpairedOutings: 0,
  manualPunch: false,
}

export function fmtHm(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return h > 0 ? (m > 0 ? `${h} 小時 ${m} 分` : `${h} 小時`) : `${m} 分`
}

/**
 * computeAnomalies — 對一張月表的逐日列產出日級／月級異常。純函式（無 IO）：
 * 打卡／班表等上下文由呼叫端放進 `ctx.dayFacts`。
 *
 * 日級 error：missing_in / missing_out / unpaired_punch / absent_scheduled /
 *   leave_overlap_work；warn：late / early_leave / overtime_override /
 *   overtime_over_daily_cap / holiday_work / outing_unpaired / manual_punch /
 *   cross_midnight；info：meal_deducted、overtime_beyond_cap；
 *   error（M1）：overtime_beyond_cap_unapproved；error（2026-11-01 加班事前核准制）：overtime_unapproved
 *   （休息日／國定假日出勤或平日延長工時 > 0 而當天沒有已核准加班單；例假改在 regular_leave_work 訊息補述，
 *   當天已有 overtime_beyond_cap_unapproved 也不重複；只在規則 overtime.requirePreApproval=true 且 ctx.approvedOtDates
 *   有給時判）。
 * 一例一休合規（2026-10-17，services/compliance.ts，日級、可填說明，薪資執行前閘門會檢查 error）：
 *   error：seven_day_rule（依日曆連續出勤第 7 天起，含上月尾）、regular_leave_work（例假出勤，
 *   取代該日的 holiday_work）、daily_over_12h（正常＋延長 > 12h，休息日亦同）、monthly_ot_over_46h
 *   （monthlyOvertimeAlertMinutes 口徑累計跨過 46h 的那一天）；warn：pto_work（特休日出勤，HR 處理特休假單）。
 *   overtime_over_daily_cap（單日加班上限，預設 4h）只看平日：休息日／例假／國定假日／特休出勤整天都算
 *   加班，不適用平日 4h，改由 daily_over_12h 把關。
 * 月級：monthly_ot_threshold（規則門檻由小到大，第一階 warn、其後 error）、
 *   consecutive_late（連續 ≥3 個日曆日遲到，同 detection.ts）、
 *   pending_leave_in_period、no_salary_structure。
 *
 * 決定：
 *   • `unpaired_punch` 只在該日**沒有**同時判出 missing_in/missing_out 時才發
 *     （同一根因不重複計成兩條 error）。
 *   • `absent_scheduled` 需要 schedules 列：沒排班的員工不會被判曠職
 *     （與 detection.ts frequent_missing 相同立場——沒有「應到」就沒有「未到」）。
 *   • `leave_overlap_work` 只在當日有請假分鐘時檢查；沒有班表就以規則的
 *     每日正常工時當淨工時。
 *   • M1 超額（`overtime_beyond_cap`）依**日期序**歸屬：累計超過上限的那天起，
 *     超出的分鐘算在當天（見 allocateBeyondCap）。超額日若沒有已核准的加班單，
 *     另發一條 error（業主決策 1：超過門檻後要先送加班單經主管核准才計入）。
 */
export function computeAnomalies(
  sheet: { period: string },
  days: SheetDayRow[],
  ctx: AnomalyContext,
): AnomalyResult {
  const result: AnomalyResult = { days: new Map(), month: [] }
  const dailyCap = resolveOvertimeDailyCapMinutes(ctx.rules)
  const regularMinutes = Math.round(ctx.rules.payroll.dailyRegularHours * 60)
  // W9：basis='shift' 時「正常工時」逐日看班表淨工時（與 settlement.ts 同一條規則）。
  const shiftBasis = resolveOvertimeBasis(ctx.rules) === "shift"
  // M1：月加班上限與超額處理。
  const capMinutes = ctx.capMinutes ?? Math.round(resolveOvertimeMonthlyCapHours(ctx.rules) * 60)
  const capHours = Math.round((capMinutes / 60) * 100) / 100
  const beyondCapMode = ctx.beyondCap ?? resolveOvertimeBeyondCap(ctx.rules)
  const approvedOtDates = ctx.approvedOtDates ?? new Set<DateKey>()
  // 加班事前核准制（overtime_unapproved、例假補述）只在 (a) 該月選到的規則版本 overtime.requirePreApproval=true
  // （由版本生效日控制，歷史月份與沒存規則的租戶不判）且 (b) 呼叫端有給 approvedOtDates（生產路徑一定會給；
  // 手工 fixture 沒給＝不知道有沒有核准單）時判斷。
  const otApprovalChecked = preApprovalRequired(ctx.rules) && ctx.approvedOtDates !== undefined
  // 規則「未核准不計入」（2026-12-24，預設關）：沒有核准加班單、HR 也沒覆寫的日子不給付，
  // 不算進月上限超額（同 composeLiveView）；36／40／46 小時等合規警示不受這個開關影響。
  const excludeUnapproved = resolveOvertimeExcludeUnapproved(ctx.rules) && ctx.approvedOtDates !== undefined
  const sorted = [...days].sort((a, b) => a.work_date.localeCompare(b.work_date))
  // 七休一：「有出勤」＝有工時或有打卡（含上月尾，跨月連續也算）。
  // 判斷式與 detection 共用 compliance.attendedDay。
  const attended = (day: SheetDayRow): boolean => {
    const f = ctx.dayFacts.get(day.work_date) ?? EMPTY_FACTS
    return attendedDay({
      workedMinutes: day.worked_minutes,
      punched: !!day.first_in || !!day.last_out || f.unpairedIn > 0 || f.unpairedOut > 0,
      anomaly: { unpairedPunches: f.unpairedPunches },
    })
  }
  const runs = consecutiveWorkRuns([...(ctx.priorWorkedDates ?? []), ...sorted.filter(attended).map((d) => d.work_date)])

  let totalEffective = 0 // 合規警示用（monthlyOvertimeAlertMinutes）
  let capTotal = 0 // 月上限超額用（capCountableMinutes）
  for (const day of sorted) {
    const facts = ctx.dayFacts.get(day.work_date) ?? EMPTY_FACTS
    const list: SheetAnomaly[] = []
    const push = (a: SheetAnomaly) => list.push(a)
    const dayType = asDayType(day.day_type)
    const worked = day.worked_minutes ?? 0
    const late = day.late_minutes ?? 0
    const early = day.early_leave_minutes ?? 0
    const leave = day.leave_minutes_computed ?? 0
    const computed = day.overtime_minutes_computed ?? 0
    const override = day.overtime_minutes_override
    const effective = effectiveOvertime(day)
    const dayRegularMinutes = shiftBasis ? (facts.shiftNetMinutes ?? regularMinutes) : regularMinutes
    // 合規警示（36／40／46 小時）：一律用實際延長工時——「未核准不計入」只影響給付，工時事實不變。
    const alertMinutes = monthlyOvertimeAlertMinutes({ dayType, overtimeMinutes: effective, ptoWork: facts.ptoWork }, regularMinutes)
    const prevTotalEffective = totalEffective
    totalEffective += alertMinutes
    // 月上限超額（計薪拆分，同 allocateBeyondCap）：排除不給付的日子；依日期序，累計跨過上限的那天起，超出的分鐘算在當天。
    const counted = excludeUnapproved && override == null && !approvedOtDates.has(day.work_date) ? 0 : effective
    const countable = capCountableMinutes({ dayType, overtimeMinutes: counted, ptoWork: facts.ptoWork }, regularMinutes)
    capTotal += countable
    const beyondCapMinutes = capMinutes > 0 ? Math.min(Math.max(0, capTotal - capMinutes), countable) : 0

    // ── error ──
    if (facts.unpairedOut > 0) {
      push({ code: "missing_in", severity: "error", detail: { unpairedOut: facts.unpairedOut }, message: "有下班卡但找不到對應的上班卡" })
    }
    if (facts.unpairedIn > 0) {
      push({ code: "missing_out", severity: "error", detail: { unpairedIn: facts.unpairedIn }, message: "有上班卡但找不到對應的下班卡" })
    }
    if (facts.unpairedPunches > 0 && facts.unpairedIn === 0 && facts.unpairedOut === 0) {
      push({ code: "unpaired_punch", severity: "error", detail: { unpairedPunches: facts.unpairedPunches }, message: `有 ${facts.unpairedPunches} 筆打卡無法配對` })
    }
    const punched = !!day.first_in || !!day.last_out || facts.unpairedIn > 0 || facts.unpairedOut > 0
    if (facts.scheduled && !punched && worked === 0 && leave === 0 && !day.wfh) {
      push({ code: "absent_scheduled", severity: "error", message: "當日有排班但無打卡、無核准假別、非在家工作" })
    }
    if (leave > 0) {
      const net = facts.shiftNetMinutes ?? regularMinutes
      if (leave + worked > net + 30) {
        push({
          code: "leave_overlap_work",
          severity: "error",
          detail: { leaveMinutes: leave, workedMinutes: worked, shiftNetMinutes: net },
          // 請假時數寫成天＋時（2026-10-11 業主決定；1 天 ＝ 規則每日正常工時）；工時、淨工時不是請假，維持小時。
          message: `請假 ${formatLeaveDurationMinutes(leave, regularMinutes / 60)} 加上工時 ${fmtHm(worked)} 超過班表淨工時 ${fmtHm(net)}`,
        })
      }
    }

    // ── 一例一休合規（error）──
    const run = runs.get(day.work_date)
    if (run && run.length > SEVEN_DAY_MAX_CONSECUTIVE && attended(day)) {
      push({
        code: "seven_day_rule",
        severity: "error",
        detail: { consecutiveDays: run.length, from: run.from },
        message: `連續出勤第 ${run.length} 天（自 ${run.from} 起）：依勞基法第 36 條每七日至少應有一日例假`,
      })
    }
    if (dayType === REGULAR_LEAVE && (worked > 0 || punched)) {
      const compDayOwed = facts.compDayOwed ?? 0
      // 加班事前核准制（2026-11-01）：例假出勤沒有已核准加班單 → 不另發 overtime_unapproved，
      // 改在這條 error 的訊息補一句、detail 標 overtimeApproved=false（同一天不重複兩條同義 error）。
      const regularLeaveUnapproved = otApprovalChecked && !approvedOtDates.has(day.work_date)
      push({
        code: "regular_leave_work",
        severity: "error",
        detail: regularLeaveUnapproved ? { workedMinutes: worked, compDayOwed, overtimeApproved: false } : { workedMinutes: worked, compDayOwed },
        message:
          regularLeaveWorkMessage(fmtHm(worked), compDayOwed) +
          (regularLeaveUnapproved ? "；當日沒有已核准的加班單，請補送加班單經主管核准或填寫說明" : ""),
      })
    }
    const dayTotal = dailyTotalWorkMinutes({
      dayType,
      workedMinutes: worked,
      regularMinutes: dayRegularMinutes,
      rules: ctx.rules,
      overtimeOverride: override,
      ptoWork: facts.ptoWork,
      dinnerTaken: facts.dinnerTaken,
    })
    if (dayTotal > DAILY_TOTAL_CAP_MINUTES) {
      push({
        code: "daily_over_12h",
        severity: "error",
        detail: { totalMinutes: dayTotal, capMinutes: DAILY_TOTAL_CAP_MINUTES, dayType },
        message: `當日總工時 ${fmtHm(dayTotal)} 超過 12 小時（勞基法第 32 條：正常工時加延長工時一日不得超過 12 小時）`,
      })
    }
    if (prevTotalEffective <= MONTHLY_OT_LEGAL_CAP_MINUTES && totalEffective > MONTHLY_OT_LEGAL_CAP_MINUTES) {
      const totalHours = Math.round((totalEffective / 60) * 100) / 100
      push({
        code: "monthly_ot_over_46h",
        severity: "error",
        detail: { totalMinutes: totalEffective, capMinutes: MONTHLY_OT_LEGAL_CAP_MINUTES },
        message: `本月延長工時累計到這天為 ${totalHours} 小時，超過勞基法第 32 條單月 46 小時上限`,
      })
    }

    // ── warn ──
    if (facts.ptoWork) {
      push({
        code: "pto_work",
        severity: "warn",
        detail: { workedMinutes: worked },
        message: "特休日出勤：當天已核准整天特休又有出勤，工資依國定假日計；請 HR 處理該特休假單（撤銷或改期）",
      })
    }
    if (late > 0) {
      // 遲到說明（2026-10-11）：帶出員工填的原因與老闆的決定。
      const decision = facts.lateDecision ?? null
      const decisionText =
        facts.lateReason == null ? "" : decision === "exempt" ? "；老闆：不影響全勤" : decision === "affects" ? "；老闆：影響全勤" : "；老闆尚未決定"
      push({
        code: "late",
        severity: "warn",
        detail: facts.lateReason == null ? { minutes: late } : { minutes: late, reason: facts.lateReason, decision },
        message: facts.lateReason == null ? `遲到 ${late} 分` : `遲到 ${late} 分（原因：${facts.lateReason}${decisionText}）`,
      })
    }
    if (early > 0) push({ code: "early_leave", severity: "warn", detail: { minutes: early }, message: `早退 ${early} 分` })
    if (override != null && override !== computed) {
      push({
        code: "overtime_override",
        severity: "warn",
        detail: { computed, override, reason: day.override_reason },
        message: `加班以人工覆寫為 ${fmtHm(override)}（系統試算 ${fmtHm(computed)}）${day.override_reason ? `：${day.override_reason}` : ""}`,
      })
    }
    // 單日加班上限只適用平日：休息日／例假／國定假日／特休出勤整天都算加班，改由 daily_over_12h 把關。
    if (dayType === "workday" && !facts.ptoWork && effective > dailyCap) {
      push({ code: "overtime_over_daily_cap", severity: "warn", detail: { minutes: effective, capMinutes: dailyCap }, message: `當日加班 ${fmtHm(effective)} 超過單日上限 ${fmtHm(dailyCap)}` })
    }
    // 例假出勤已由 regular_leave_work（error）表示，不再重複發 holiday_work。
    if (dayType !== "workday" && dayType !== REGULAR_LEAVE && worked > 0) {
      const offLabel = dayType === "rest_day" ? "休息日" : "國定假日"
      push({ code: "holiday_work", severity: "warn", detail: { dayType, workedMinutes: worked }, message: `${offLabel}出勤 ${fmtHm(worked)}` })
    }
    if (facts.unpairedOutings > 0) {
      push({ code: "outing_unpaired", severity: "warn", detail: { unpairedOutings: facts.unpairedOutings }, message: "外出打卡未配對（有外出無返回或反之）" })
    }
    if (facts.manualPunch) push({ code: "manual_punch", severity: "warn", message: "當日含補打卡（人工來源）" })
    if (day.last_out && localDateKey(day.last_out, ctx.tz) !== day.work_date) {
      push({ code: "cross_midnight", severity: "warn", detail: { lastOut: day.last_out }, message: "下班時間跨越午夜（併入上班當日計算）" })
    }

    // ── info ──
    if (mealDeducted(worked, dayType, ctx.rules, dayRegularMinutes, { dinnerTaken: facts.dinnerTaken, ptoWork: facts.ptoWork })) {
      const meal = resolveOvertimeMealBreak(ctx.rules)
      push({ code: "meal_deducted", severity: "info", detail: { deductMinutes: meal?.deductMinutes ?? 0 }, message: `延長工時已扣除晚餐 ${meal?.deductMinutes ?? 0} 分` })
    }

    // ── M1 月加班上限超額 ──
    let beyondCapUnapproved = false
    if (beyondCapMinutes > 0) {
      push({
        code: "overtime_beyond_cap",
        severity: "info",
        detail: { beyondCapMinutes, capMinutes, mode: beyondCapMode },
        message:
          beyondCapMode === "settle_separately"
            ? `本月加班累計已超過 ${capHours} 小時上限，這天有 ${fmtHm(beyondCapMinutes)} 屬超額，不計加班費、改另行給付`
            : beyondCapMode === "pay_in_month"
              ? `本月加班累計已超過 ${capHours} 小時上限，這天有 ${fmtHm(beyondCapMinutes)} 屬超額，照付進當月薪資（僅提示）`
              : `本月加班累計已超過 ${capHours} 小時上限，這天有 ${fmtHm(beyondCapMinutes)} 屬超額`,
      })
      // pay_in_month（當月併發）：上限只警示、不擋核准 → 不要求超額日補加班單。
      if (beyondCapMode !== "pay_in_month" && !approvedOtDates.has(day.work_date)) {
        beyondCapUnapproved = true
        push({
          code: "overtime_beyond_cap_unapproved",
          severity: "error",
          detail: { beyondCapMinutes, capMinutes },
          message: `超額加班 ${fmtHm(beyondCapMinutes)} 當日沒有已核准的加班單，請先補送加班單經主管核准`,
        })
      }
    }

    // ── 加班事前核准制（2026-11-01）──
    // 休息日／國定假日有出勤、或平日（含特休日出勤）有延長工時，而當天沒有已核准的加班單 → error。
    // 例假已由 regular_leave_work 表示（訊息已補核准提醒）；當天已發 overtime_beyond_cap_unapproved
    // （同一根因：沒有核准單）也不再重複。只標異常、不動任何分鐘，加班費照打卡算。
    if (otApprovalChecked && dayType !== REGULAR_LEAVE && !beyondCapUnapproved && !approvedOtDates.has(day.work_date)) {
      const offDayWork = dayType !== "workday" && worked > 0
      if (offDayWork || effective > 0) {
        const offLabel = dayType === "rest_day" ? "休息日" : dayType === "fixed_holiday" ? "國定假日" : null
        push({
          code: "overtime_unapproved",
          severity: "error",
          detail: { dayType, workedMinutes: worked, overtimeMinutes: effective },
          message: offDayWork
            ? `${offLabel ?? "假日"}出勤未經主管核准，請補送加班單或填寫說明`
            : `延長工時 ${fmtHm(effective)} 未經主管核准，請補送加班單或填寫說明`,
        })
      }
    }

    if (list.length > 0) result.days.set(day.work_date, list)
  }

  // ── month: monthly OT thresholds (規則門檻由小到大；第一階 warn、其後 error) ──
  const thresholds = [...resolveOvertimeMonthlyAlertHours(ctx.rules)].sort((a, b) => a - b)
  const hours = Math.round((totalEffective / 60) * 100) / 100
  let hit: { threshold: number; severity: AnomalySeverity } | null = null
  for (let idx = 0; idx < thresholds.length; idx += 1) {
    const t = thresholds[idx]
    if (hours >= t) hit = { threshold: t, severity: idx === 0 ? "warn" : "error" }
  }
  if (hit) {
    result.month.push({
      code: "monthly_ot_threshold",
      severity: hit.severity,
      detail: { hours, threshold: hit.threshold },
      message: `本月加班累計 ${hours} 小時，已達 ${hit.threshold} 小時門檻${hit.threshold >= 46 ? "（勞基法單月上限 46 小時）" : ""}`,
    })
  }

  // ── month: consecutive late (calendar-adjacent run ≥ 3, same as detection.ts) ──
  let runStart: string | null = null
  let runLen = 0
  let prevLate: string | null = null
  let best: { days: number; from: string; to: string } | null = null
  for (const day of sorted) {
    if ((day.late_minutes ?? 0) > 0) {
      if (prevLate && diffDaysKey(prevLate, day.work_date) === 1) {
        runLen += 1
      } else {
        runLen = 1
        runStart = day.work_date
      }
      prevLate = day.work_date
      if (runLen >= 3 && (!best || runLen > best.days)) best = { days: runLen, from: runStart as string, to: day.work_date }
    } else {
      runLen = 0
      runStart = null
      prevLate = null
    }
  }
  if (best) {
    result.month.push({
      code: "consecutive_late",
      severity: "warn",
      detail: { days: best.days, from: best.from, to: best.to },
      message: `連續 ${best.days} 日遲到（${best.from} ～ ${best.to}）`,
    })
  }

  if (ctx.pendingLeaveCount > 0) {
    result.month.push({
      code: "pending_leave_in_period",
      severity: "warn",
      detail: { count: ctx.pendingLeaveCount, period: sheet.period },
      message: `本月仍有 ${ctx.pendingLeaveCount} 張假單待簽核，核准後請假時數才會計入`,
    })
  }
  // B8 假單月底核銷：期間內已核准但尚未核銷的假單。severity 由 tenants.features
  // .attendance.blockApproveOnUnsettledLeave 決定（預設 false → warn；true → error）。
  const unsettledLeaveCount = ctx.unsettledLeaveCount ?? 0
  if (unsettledLeaveCount > 0) {
    result.month.push({
      code: "unsettled_leave_in_period" as SheetAnomaly["code"],
      severity: ctx.blockApproveOnUnsettledLeave === true ? "error" : "warn",
      detail: { count: unsettledLeaveCount, period: sheet.period },
      message: `本月有 ${unsettledLeaveCount} 張假單已核准但人資尚未核銷`,
    })
  }
  // 2026-10-11 遲到說明：老闆還沒決定的筆數（沒決定＝影響全勤）。
  const undecidedLate = undecidedLateWarning(ctx.undecidedLateCount ?? 0)
  if (undecidedLate) {
    result.month.push({
      code: "late_reports_undecided",
      severity: "warn",
      detail: { count: ctx.undecidedLateCount },
      message: undecidedLate,
    })
  }
  if (!ctx.hasSalaryStructure) {
    result.month.push({ code: "no_salary_structure", severity: "warn", message: "尚未設定薪資結構，無法試算金額" })
  }

  return result
}

// ─────────────────────────────────────────────────────────────────────────────
// Month facts loading (IO)
// ─────────────────────────────────────────────────────────────────────────────

interface PunchRow {
  employee_id: string
  type: string
  punch_at: string
  source: string | null
  /** 在家上班打卡（migration 0068；未套 → undefined）。 */
  wfh?: boolean | null
}

interface PunchFacts {
  firstIn: string | null
  lastOut: string | null
  unpairedIn: number
  unpairedOut: number
  unpairedOutings: number
  manualPunch: boolean
}

/**
 * One employee's punches → per work_date display + pairing facts. Paired
 * segments follow pairPunchesTz (cross-midnight pair → the 'in' day); a lone
 * 'in'/'out' is counted on its own local day and, when the day has no paired
 * segment, still shown as first_in / last_out so the sheet reads like the
 * Excel (the anomaly codes tell the reviewer the other half is missing).
 */
export function derivePunchFacts(punches: PunchRow[], tz: string): Map<DateKey, PunchFacts> {
  const facts = new Map<DateKey, PunchFacts>()
  const get = (d: DateKey): PunchFacts => {
    let f = facts.get(d)
    if (!f) {
      f = { firstIn: null, lastOut: null, unpairedIn: 0, unpairedOut: 0, unpairedOutings: 0, manualPunch: false }
      facts.set(d, f)
    }
    return f
  }
  const paired = pairPunchesTz(punches, tz)
  const pairedIn = new Map<string, DateKey>() // inAt instant → work_date
  const pairedOut = new Map<string, DateKey>()
  for (const [date, day] of paired) {
    const f = get(date)
    for (const seg of day.segments) {
      pairedIn.set(new Date(seg.inAt).toISOString(), date)
      pairedOut.set(new Date(seg.outAt).toISOString(), date)
      if (!f.firstIn || new Date(seg.inAt) < new Date(f.firstIn)) f.firstIn = seg.inAt
      if (!f.lastOut || new Date(seg.outAt) > new Date(f.lastOut)) f.lastOut = seg.outAt
    }
    f.unpairedOutings = day.unpairedOutings
  }
  const loneIn = new Map<DateKey, string>()
  const loneOut = new Map<DateKey, string>()
  for (const p of punches) {
    const iso = new Date(p.punch_at).toISOString()
    const localDay = localDateKey(p.punch_at, tz)
    let attributedDay = localDay
    if (p.type === "in") {
      const d = pairedIn.get(iso)
      if (d) attributedDay = d
      else {
        get(localDay).unpairedIn += 1
        const prev = loneIn.get(localDay)
        if (!prev || new Date(iso) < new Date(prev)) loneIn.set(localDay, p.punch_at)
      }
    } else if (p.type === "out") {
      const d = pairedOut.get(iso)
      if (d) attributedDay = d
      else {
        get(localDay).unpairedOut += 1
        const prev = loneOut.get(localDay)
        if (!prev || new Date(iso) > new Date(prev)) loneOut.set(localDay, p.punch_at)
      }
    }
    if (p.source === "manual") get(attributedDay).manualPunch = true
  }
  for (const [d, at] of loneIn) {
    const f = get(d)
    if (!f.firstIn) f.firstIn = at
  }
  for (const [d, at] of loneOut) {
    const f = get(d)
    if (!f.lastOut) f.lastOut = at
  }
  return facts
}

interface AttendanceRowWithAnomaly extends AttendanceDayRow {
  anomaly?: {
    unpairedPunches?: number
    unpairedOutings?: number
    unpairedBreaks?: number
    /** 當日旗標（ptoWork／compDayOwed／compTimeMinutes／dinnerTaken／dinnerSource；舊列在頂層）——一律用 dayFlagsOf 讀。 */
    flags?: Record<string, unknown>
  } | null
  /** 月表手動設定的晚餐（migration 0070；未套 → undefined）。 */
  dinner_taken?: boolean | null
}

export interface MonthFacts {
  tz: string
  rules: RuleConfig
  ruleConfigVersion: number
  from: DateKey
  to: DateKey
  attendanceByKey: Map<string, AttendanceRowWithAnomaly>
  punchFactsByEmp: Map<string, Map<DateKey, PunchFacts>>
  scheduleByKey: Map<string, { shiftNetMinutes: number | null }>
  wfhByKey: Set<string>
  /** M1：已核准加班單覆蓋到的 `empId|date`（判「超額日有沒有加班單」用）。 */
  /** 已核准加班單（員工 → 時段）；「已核准日」在 anomalyContextFor 依當日出勤時段判（approvedOtDatesFor）。 */
  approvedOtSpansByEmp: Map<string, ApprovedOtSpan[]>
  /** 日別查詢器（services/day-type.ts：行事曆 → 例假／休息日星期，員工個人設定優先；與結算同一支）。 */
  dayTypes: DayTypeResolver
  leaveNameByCode: Map<string, string>
  pendingLeaveByEmp: Map<string, number>
  /** B8：已核准但尚未核銷（settled_at IS NULL，期間內重疊）假單數量。 */
  unsettledLeaveByEmp: Map<string, number>
  /** B8：tenants.features.attendance.blockApproveOnUnsettledLeave。整批（同一次 loadMonthFacts）共用同一個值。 */
  blockApproveOnUnsettledLeave: boolean
  salaryEmpIds: Set<string>
  /** 2026-10-11：本月遲到說明（依員工）。 */
  lateReportsByEmp: Map<string, LateReportRow[]>
  /** 2026-10-17 七休一跨月：月初前 6 天內有出勤（worked_minutes > 0）的日期，依員工。 */
  priorWorkedByEmp: Map<string, DateKey[]>
}

function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number)
  return h * 60 + m
}

/** Everything a rebuild of `employeeIds`' sheets for `period` needs, in one pass. */
export async function loadMonthFacts(tenantId: string, period: string, employeeIds: string[]): Promise<MonthFacts> {
  // 2026-12-16（稽核 H7）：讀取並行化。下面的讀取彼此沒有依賴（或只依賴 tz／班別查詢器），先一起發出（lib/parallel.ts early），
  // 再**照原本的順序** await、照原本的順序處理結果（facts 各 Map／Set 的插入順序不變）——同時失敗時丟出的仍是
  // 原順序裡第一個錯誤，計算與輸出逐位元不變。查詢內容（表、欄位、條件、排序、分頁）與序列版完全相同，只是發出的時間提早。
  const { from, to } = monthRangeKeys(period)
  const tzP = early(() => getTenantTimezone(tenantId))
  const rulesP = early(() => loadRuleConfigFor(tenantId, period))
  const reads = employeeIds.length === 0 ? null : startMonthFactReads(tenantId, period, employeeIds, from, to, tzP)
  const tz = await tzP
  const { rules, version } = await rulesP
  const facts: MonthFacts = {
    tz,
    rules,
    ruleConfigVersion: version,
    from,
    to,
    attendanceByKey: new Map(),
    punchFactsByEmp: new Map(),
    scheduleByKey: new Map(),
    wfhByKey: new Set(),
    approvedOtSpansByEmp: new Map(),
    dayTypes: buildDayTypeResolver({ calendar: new Map(), tenantPolicy: DEFAULT_WEEKEND_POLICY }),
    leaveNameByCode: new Map(),
    pendingLeaveByEmp: new Map(),
    unsettledLeaveByEmp: new Map(),
    blockApproveOnUnsettledLeave: false,
    salaryEmpIds: new Set(),
    lateReportsByEmp: new Map(),
    priorWorkedByEmp: new Map(),
  }
  if (employeeIds.length === 0 || !reads) return facts

  // attendance_days (+anomaly), P0 columns with fallback（查詢見 startMonthFactReads）
  const ad = await reads.ad
  if (ad.error) throw new Error(`attendance-sheets (attendance_days): ${ad.error.message}`)
  for (const row of ad.data ?? []) {
    facts.attendanceByKey.set(`${row.employee_id}|${row.work_date}`, row)
  }

  // 七休一跨月（2026-10-17）：月初前 6 天有出勤的日子（上月尾）。「有出勤」＝有工時或有打卡
  // （compliance.attendedDay，與 detection 同口徑）：attendance_days 的工時／未配對打卡，加上那幾天的打卡。
  const lookback = sevenDayLookbackFrom(from)
  const priorData = await reads.priorData
  const priorPunched = new Map<string, Set<DateKey>>()
  {
    const priorPunchData = await reads.priorPunchData
    const byEmp = new Map<string, Array<{ type: string; punch_at: string }>>()
    for (const p of priorPunchData) {
      const arr = byEmp.get(p.employee_id)
      if (arr) arr.push(p)
      else byEmp.set(p.employee_id, [p])
    }
    for (const [empId, list] of byEmp) {
      const dates = new Set<DateKey>()
      for (const d of pairPunchesTz(list, tz).keys()) if (d >= lookback && d < from) dates.add(d)
      priorPunched.set(empId, dates)
    }
  }
  const priorByEmp = new Map<string, Set<DateKey>>()
  const addPrior = (empId: string, date: DateKey) => {
    const set = priorByEmp.get(empId)
    if (set) set.add(date)
    else priorByEmp.set(empId, new Set([date]))
  }
  for (const r of priorData) {
    if (attendedDay({ workedMinutes: r.worked_minutes, anomaly: r.anomaly })) addPrior(r.employee_id, r.work_date)
  }
  for (const [empId, dates] of priorPunched) for (const d of dates) addPrior(empId, d)
  for (const [empId, dates] of priorByEmp) facts.priorWorkedByEmp.set(empId, [...dates].sort())

  // punches: local-day window widened by one day each side (cross-midnight pairs)（查詢見 startMonthFactReads）
  const punchData = await reads.punchData
  const punchesByEmp = new Map<string, PunchRow[]>()
  for (const p of punchData) {
    const arr = punchesByEmp.get(p.employee_id)
    if (arr) arr.push(p)
    else punchesByEmp.set(p.employee_id, [p])
  }
  for (const [empId, list] of punchesByEmp) {
    facts.punchFactsByEmp.set(empId, derivePunchFacts(list, tz))
    // 2026-10-13 在家上班打卡：當天有勾「在家上班」的打卡 → day.wfh（併入下面 wfh 申請單的同一個集合）。
    // 工時／遲到照打卡算（attendance_days 由 settleAttendance 照打卡結算，不像 wfh 申請單補工時）。
    for (const d of wfhPunchDates(list, tz)) {
      if (d >= from && d <= to) facts.wfhByKey.add(`${empId}|${d}`)
    }
  }

  // 日別（行事曆＋例假／休息日星期＋員工個人設定）
  facts.dayTypes = await reads.dayTypes

  // 當天班別 → 淨工時（services/employee-shifts.ts，與結算／打卡遲到判斷／缺卡掃描同一支）：
  // 排班列（班表功能 2026-10-11 已移除，只剩歷史資料）→ 員工個人預設班別（2026-10-13，只限工作日）。
  // 有班別的日子＝「有應到」：沒打卡、沒假、沒在家 → absent_scheduled。都沒有 → 淨工時退回規則的正常工時。
  // 個人預設班別只標到昨天（租戶時區）為止：今天還在進行中、之後的日子還沒到，都不該冒出曠職；
  // 在職期間（到職日～離職日）外的日子 resolver 不給班別（employee-shifts.ts withinEmployment）。
  const resolver = await reads.resolver
  const shiftNetOf = (shift: { start: string; end: string; breakMinutes: number } | null): number | null => {
    if (!shift) return null
    const start = hhmmToMinutes(shift.start)
    let end = hhmmToMinutes(shift.end)
    if (end < start) end += 24 * 60
    return Math.max(0, end - start - (shift.breakMinutes ?? 0))
  }
  // 舊排班列照舊：有列就算有應到；shift_id 空／班別已刪 → 淨工時 null（與改動前相同）。
  // 特殊假日（颱風假等，services/special-leave-days.ts）那天不算有應到（不判曠職）。
  for (const key of resolver.scheduledKeys()) {
    const [empId, d] = key.split("|")
    if (facts.dayTypes.specialFor(empId, d)) continue
    facts.scheduleByKey.set(key, { shiftNetMinutes: shiftNetOf(resolver.scheduleOf(empId, d) ?? null) })
  }
  // 出差／公出、在家工作單蓋滿班別的日子也不算有應到（月表本身只看得到請假分鐘與 wfh 申請單，看不到出差）。
  const today = todayKey(tz)
  const defaultEmpIds = resolver.employeesWithDefault()
  const offsiteRequests = (await reads.absences).filter((r) => r.kind !== "leave")
  for (const empId of defaultEmpIds) {
    for (let d = from; d <= to && d < today; d = addDaysKey(d, 1)) {
      const key = `${empId}|${d}`
      if (facts.scheduleByKey.has(key)) continue
      const dayType: DayType = facts.dayTypes.forDay(empId, d)
      const resolved = resolver.forDay(empId, d, dayType)
      if (!resolved.source || !resolved.shift) continue
      if (facts.dayTypes.specialFor(empId, d)) continue
      if (coveredByRequests(offsiteRequests, empId, d, resolved.shift, tz)) continue
      facts.scheduleByKey.set(key, { shiftNetMinutes: shiftNetOf(resolved.shift) })
    }
  }

  // leave type names (for the leave summary text)
  const { data: ltData, error: ltErr } = await reads.leaveTypes
  if (ltErr) throw new Error(`attendance-sheets (leave_types): ${ltErr.message}`)
  for (const lt of (ltData ?? []) as Array<{ code: string; name: string }>) facts.leaveNameByCode.set(lt.code, lt.name)

  // wfh: approved kind='wfh' requests sliced per local day.
  // NOTE: routes/requests.ts 目前的 KINDS 沒有 'wfh'，所以這個查詢恆為空 →
  // wfh 恆 false；等假單種類加了 'wfh' 這裡不用改就會生效。
  const wfhData = await reads.wfhData
  for (const r of wfhData) {
    const first = localDateKey(r.start_at, tz)
    // end_at is exclusive-ish: an end exactly at local midnight belongs to the previous day.
    const endMs = new Date(r.end_at).getTime() - 1
    const last = localDateKey(new Date(Math.max(endMs, new Date(r.start_at).getTime())), tz)
    for (let d = first; d <= last; d = addDaysKey(d, 1)) {
      if (d >= from && d <= to) facts.wfhByKey.add(`${r.employee_id}|${d}`)
    }
  }

  // M1：已核准的加班單（kind='ot'），切成覆蓋到的本地日——月表用它判斷「超過月上限
  // 的那幾天有沒有事先送加班單」。切法與上面的 wfh 相同（加班單幾乎都是單日）。
  const otData = await reads.otData
  for (const r of otData) {
    const list = facts.approvedOtSpansByEmp.get(r.employee_id) ?? []
    list.push(r)
    facts.approvedOtSpansByEmp.set(r.employee_id, list)
  }

  // pending leave requests overlapping the period
  const pendData = await reads.pendData
  for (const r of pendData) {
    facts.pendingLeaveByEmp.set(r.employee_id, (facts.pendingLeaveByEmp.get(r.employee_id) ?? 0) + 1)
  }

  // B8：已核准但尚未核銷（settled_at IS NULL）的假單，overlap 語意同上一段的 pending leave 查詢。
  const unsettledData = await reads.unsettledData
  for (const r of unsettledData) {
    facts.unsettledLeaveByEmp.set(r.employee_id, (facts.unsettledLeaveByEmp.get(r.employee_id) ?? 0) + 1)
  }
  facts.blockApproveOnUnsettledLeave = await reads.blockApprove

  // salary structures present?
  const { data: salData, error: salErr } = await reads.salary
  if (salErr) throw new Error(`attendance-sheets (salary_structures): ${salErr.message}`)
  for (const r of (salData ?? []) as Array<{ employee_id: string }>) facts.salaryEmpIds.add(r.employee_id)

  // 遲到說明（2026-10-11；表不存在 → 空）
  facts.lateReportsByEmp = await reads.lateReports

  return facts
}

/**
 * loadMonthFacts 的讀取（2026-12-16 稽核 H7）：全部立刻發出、回傳各自的 promise（lib/parallel.ts early），
 * 由 loadMonthFacts 照原本的順序 await／處理。只依賴 tz 的查詢在 tz 回來後自動接著發；出差／公出（loadApprovedAbsences）
 * 要班別查詢器的「有個人預設班別」名單，等 resolver 回來再發。全部是純讀取。
 */
function startMonthFactReads(
  tenantId: string,
  period: string,
  employeeIds: string[],
  from: DateKey,
  to: DateKey,
  tzP: Promise<string>,
) {
  const nextFirst = addDaysKey(to, 1)
  // 整租戶一個月＝員工數×天數，40 人就超過 PostgREST max-rows（1000）→ 分頁撈完（以主鍵 id 排序）。
  const loadAd = (cols: string) =>
    fetchAllPages<AttendanceRowWithAnomaly>(
      (rFrom, rTo) =>
        supabaseAdmin
          .from("attendance_days")
          .select(cols)
          .eq("tenant_id", tenantId)
          .in("employee_id", employeeIds)
          .gte("work_date", from)
          .lt("work_date", nextFirst)
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "attendance-sheets (attendance_days)",
    )
  const P0 = "employee_id, work_date, worked_minutes, late_minutes, overtime_minutes, night_minutes, day_type, anomaly, leave_minutes, leave_breakdown, outing_minutes, early_leave_minutes"
  const BASE = "employee_id, work_date, worked_minutes, late_minutes, overtime_minutes, night_minutes, day_type, anomaly"
  const ad = early(async () => {
    // 晚餐勾選（attendance_days.dinner_taken，晚餐功能另加；未加 → 不撈）。
    const dinnerCol = (await columnsExist("attendance_days", "dinner_taken")) ? ", dinner_taken" : ""
    let res = await loadAd(P0 + dinnerCol)
    if (res.error && isMissingColumnError(res.error)) {
      warnSchemaGapOnce("attendance_days.p0_columns", res.error)
      res = await loadAd(BASE)
    }
    return res
  })

  const lookback = sevenDayLookbackFrom(from)
  const priorData = early(() =>
    selectAllPages<{ employee_id: string; work_date: string; worked_minutes: number | null; anomaly: unknown }>(
      (rFrom, rTo) =>
        supabaseAdmin
          .from("attendance_days")
          .select("employee_id, work_date, worked_minutes, anomaly")
          .eq("tenant_id", tenantId)
          .in("employee_id", employeeIds)
          .gte("work_date", lookback)
          .lt("work_date", from)
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "attendance-sheets (prior attendance_days)",
    ),
  )
  // 月初前 7～8 天 × 全公司 × 每天 2～4 張卡，40 人就可能超過 1000 → 分頁。
  const priorPunchData = early(async () => {
    const tz = await tzP
    return selectAllPages<{ employee_id: string; type: string; punch_at: string }>(
      (rFrom, rTo) =>
        supabaseAdmin
          .from("punch_records")
          .select("employee_id, type, punch_at")
          .eq("tenant_id", tenantId)
          .in("employee_id", employeeIds)
          .gte("punch_at", dayWindowUtc(addDaysKey(lookback, -1), tz).startIso)
          .lt("punch_at", dayWindowUtc(from, tz).endIso)
          .order("punch_at", { ascending: true })
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "attendance-sheets (prior punch_records)",
    )
  })
  // wfh：在家上班打卡（migration 0068；未套 → 不撈，當天就只看 wfh 申請單）。
  // 全公司一個月的打卡遠超過 1000 張 → 分頁（與 settleAttendance 同排序：punch_at、id）。
  const punchData = early(async () => {
    const tz = await tzP
    const winStart = dayWindowUtc(addDaysKey(from, -1), tz).startIso
    const winEnd = dayWindowUtc(addDaysKey(to, 1), tz).endIso
    const punchCols = (await punchRecordsHaveWfh()) ? "employee_id, type, punch_at, source, wfh" : "employee_id, type, punch_at, source"
    return selectAllPages<PunchRow>(
      (rFrom, rTo) =>
        supabaseAdmin
          .from("punch_records")
          .select(punchCols)
          .eq("tenant_id", tenantId)
          .in("employee_id", employeeIds)
          .gte("punch_at", winStart)
          .lt("punch_at", winEnd)
          .order("punch_at", { ascending: true })
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "attendance-sheets (punches)",
    )
  })
  const dayTypes = early(() => loadDayTypeResolver({ tenantId, from, to, employeeIds }))
  const resolver = early(() => loadShiftResolver({ tenantId, from, to, employeeIds }))
  const absences = early(async () => {
    const tz = await tzP
    const defaultEmpIds = (await resolver).employeesWithDefault()
    return loadApprovedAbsences(tenantId, defaultEmpIds, from, to, tz)
  })
  const leaveTypes = early(() => supabaseAdmin.from("leave_types").select("code, name").eq("tenant_id", tenantId))
  const range = async () => {
    const tz = await tzP
    return { rangeStart: dayWindowUtc(from, tz).startIso, rangeEnd: dayWindowUtc(to, tz).endIso }
  }
  const wfhData = early(async () => {
    const { rangeStart, rangeEnd } = await range()
    return selectAllPages<{ employee_id: string; start_at: string; end_at: string }>(
      (rFrom, rTo) =>
        supabaseAdmin
          .from("leave_requests")
          .select("employee_id, start_at, end_at")
          .eq("tenant_id", tenantId)
          .eq("kind", "wfh")
          .eq("status", "approved")
          .is("deleted_at", null)
          .in("employee_id", employeeIds)
          .lt("start_at", rangeEnd)
          .gt("end_at", rangeStart)
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "attendance-sheets (wfh)",
    )
  })
  const otData = early(async () => {
    const { rangeStart, rangeEnd } = await range()
    return selectAllPages<{ employee_id: string; start_at: string; end_at: string }>(
      (rFrom, rTo) =>
        supabaseAdmin
          .from("leave_requests")
          .select("employee_id, start_at, end_at")
          .eq("tenant_id", tenantId)
          .eq("kind", "ot")
          .eq("status", "approved")
          .is("deleted_at", null)
          .in("employee_id", employeeIds)
          .lt("start_at", rangeEnd)
          .gt("end_at", rangeStart)
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "attendance-sheets (approved ot)",
    )
  })
  const pendData = early(async () => {
    const { rangeStart, rangeEnd } = await range()
    return selectAllPages<{ employee_id: string }>(
      (rFrom, rTo) =>
        supabaseAdmin
          .from("leave_requests")
          .select("employee_id")
          .eq("tenant_id", tenantId)
          .eq("kind", "leave")
          .eq("status", "pending")
          .is("deleted_at", null)
          .in("employee_id", employeeIds)
          .lt("start_at", rangeEnd)
          .gt("end_at", rangeStart)
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "attendance-sheets (pending leave)",
    )
  })
  const unsettledData = early(async () => {
    const { rangeStart, rangeEnd } = await range()
    return selectAllPages<{ employee_id: string }>(
      (rFrom, rTo) =>
        supabaseAdmin
          .from("leave_requests")
          .select("employee_id")
          .eq("tenant_id", tenantId)
          .eq("kind", "leave")
          .eq("status", "approved")
          .is("settled_at", null)
          .is("deleted_at", null)
          .in("employee_id", employeeIds)
          .lt("start_at", rangeEnd)
          .gt("end_at", rangeStart)
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "attendance-sheets (unsettled leave)",
    )
  })
  const blockApprove = early(() => tenantBlocksApproveOnUnsettledLeave(tenantId))
  const salary = early(() =>
    supabaseAdmin.from("salary_structures").select("employee_id").eq("tenant_id", tenantId).in("employee_id", employeeIds),
  )
  const lateReports = early(() => loadLateReportsForPeriod(tenantId, period, employeeIds))
  return {
    ad,
    priorData,
    priorPunchData,
    punchData,
    dayTypes,
    resolver,
    absences,
    leaveTypes,
    wfhData,
    otData,
    pendData,
    unsettledData,
    blockApprove,
    salary,
    lateReports,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Day-row building
// ─────────────────────────────────────────────────────────────────────────────

/** Build the computed columns of every day of the month for one employee (manual fields carried from `existing`). */
function buildDayRows(
  sheetId: string,
  employeeId: string,
  facts: MonthFacts,
  existing: Map<DateKey, SheetDayRow>,
): SheetDayRow[] {
  const rows: SheetDayRow[] = []
  const punchFacts = facts.punchFactsByEmp.get(employeeId)
  for (let d = facts.from; d <= facts.to; d = addDaysKey(d, 1)) {
    const key = `${employeeId}|${d}`
    const ad = facts.attendanceByKey.get(key)
    const pf = punchFacts?.get(d)
    const prev = existing.get(d)
    const fallbackType: DayType = facts.dayTypes.forDay(employeeId, d)
    const dayType: DayType = ad ? asDayType(ad.day_type) : fallbackType
    const computed = ad?.overtime_minutes ?? 0
    const override = prev?.overtime_minutes_override ?? null
    // 分欄照引擎實際選中的計價段（例假／國定假日取高者；sheetOvertimeTiers）。
    const tiers = sheetOvertimeTiers(override ?? computed, dayType, facts.rules, ad)
    rows.push({
      sheet_id: sheetId,
      work_date: d,
      weekday: weekdayOfKey(d),
      day_type: dayType,
      first_in: pf?.firstIn ?? null,
      last_out: pf?.lastOut ?? null,
      worked_minutes: ad?.worked_minutes ?? 0,
      late_minutes: ad?.late_minutes ?? 0,
      early_leave_minutes: ad?.early_leave_minutes ?? 0,
      overtime_minutes_computed: computed,
      ot_tier1_minutes: tiers.tier1,
      ot_tier2_minutes: tiers.tier2,
      ot_tier3_minutes: tiers.tier3,
      outing_minutes: ad?.outing_minutes ?? 0,
      leave_minutes_computed: ad?.leave_minutes ?? 0,
      // 特殊假日（2026-11-17）：「颱風假（無薪）」接在請假摘要前（月表與出勤統計表「內容」欄都讀這欄）。
      leave_summary: withSpecialDayLabel(
        specialDayLabelOf(ad?.anomaly) ?? specialLabelFromResolver(facts.dayTypes.specialFor(employeeId, d)),
        formatLeaveSummary(ad?.leave_breakdown ?? null, facts.leaveNameByCode),
      ),
      wfh: facts.wfhByKey.has(key),
      anomalies: [],
      overtime_minutes_override: override,
      override_reason: prev?.override_reason ?? null,
      content: prev?.content ?? null,
      outing_note: prev?.outing_note ?? null,
      project_id: prev?.project_id ?? null,
      note: prev?.note ?? null,
      anomaly_ack: prev?.anomaly_ack ?? null,
    })
  }
  return rows
}

/**
 * 一天的晚餐最終值與來源（2026-10-17）：月表手動值（attendance_days.dinner_taken）優先，否則
 * settleAttendance 記在 anomaly.flags.dinnerTaken 的值（下班卡勾選；舊列在頂層）。都沒有 → taken undefined。
 */
export function dinnerOf(
  row: { dinner_taken?: boolean | null; anomaly?: unknown } | undefined,
): { taken: boolean | undefined; source: "manual" | "punch" | null } {
  if (!row) return { taken: undefined, source: null }
  if (typeof row.dinner_taken === "boolean") return { taken: row.dinner_taken, source: "manual" }
  const f = dayFlagsOf(row.anomaly)
  if (f.dinnerTaken !== undefined) return { taken: f.dinnerTaken, source: f.dinnerSource ?? "punch" }
  return { taken: undefined, source: null }
}

function anomalyContextFor(employeeId: string, facts: MonthFacts): AnomalyContext {
  const dayFacts = new Map<DateKey, AnomalyDayFacts>()
  const punchFacts = facts.punchFactsByEmp.get(employeeId)
  const lateReports = facts.lateReportsByEmp.get(employeeId) ?? []
  const lateByDate = new Map(lateReports.map((r) => [r.work_date, r] as const))
  for (let d = facts.from; d <= facts.to; d = addDaysKey(d, 1)) {
    const key = `${employeeId}|${d}`
    const sched = facts.scheduleByKey.get(key)
    const pf = punchFacts?.get(d)
    const ad = facts.attendanceByKey.get(key)
    const late = lateByDate.get(d)
    const adFlags = dayFlagsOf(ad?.anomaly)
    const dinner = dinnerOf(ad)
    dayFacts.set(d, {
      scheduled: !!sched,
      shiftNetMinutes: sched?.shiftNetMinutes ?? null,
      unpairedIn: pf?.unpairedIn ?? 0,
      unpairedOut: pf?.unpairedOut ?? 0,
      unpairedPunches: ad?.anomaly?.unpairedPunches ?? 0,
      unpairedOutings: Math.max(ad?.anomaly?.unpairedOutings ?? 0, pf?.unpairedOutings ?? 0),
      manualPunch: pf?.manualPunch ?? false,
      ...(late ? { lateReason: late.reason, lateDecision: normalizeLateDecision(late.attendance_decision) } : {}),
      ...(adFlags.ptoWork ? { ptoWork: true } : {}),
      ...(dinner.taken !== undefined ? { dinnerTaken: dinner.taken } : {}),
      ...(adFlags.compDayOwed ? { compDayOwed: adFlags.compDayOwed } : {}),
    })
  }
  // 已核准日：加班單時段與當日出勤時段（first_in～last_out，跨午夜併入上班日）重疊才算；缺卡日退回覆蓋日。
  const approvedOtDates = approvedOtDatesFor(
    facts.approvedOtSpansByEmp.get(employeeId) ?? [],
    punchFacts ?? new Map(),
    facts.tz,
    facts.from,
    facts.to,
  )
  return {
    tz: facts.tz,
    rules: facts.rules,
    dayFacts,
    pendingLeaveCount: facts.pendingLeaveByEmp.get(employeeId) ?? 0,
    unsettledLeaveCount: facts.unsettledLeaveByEmp.get(employeeId) ?? 0,
    blockApproveOnUnsettledLeave: facts.blockApproveOnUnsettledLeave,
    hasSalaryStructure: facts.salaryEmpIds.has(employeeId),
    capMinutes: capMinutesFor(facts.rules),
    beyondCap: resolveOvertimeBeyondCap(facts.rules),
    approvedOtDates,
    priorWorkedDates: facts.priorWorkedByEmp.get(employeeId) ?? [],
    undecidedLateCount: undecidedCountOf(
      lateReports,
      new Set(
        lateReports
          .map((r) => r.work_date)
          .filter((d) => (facts.attendanceByKey.get(`${employeeId}|${d}`)?.late_minutes ?? 0) > 0),
      ),
    ),
  }
}

/** Only the computed columns (manual fields intentionally absent so an upsert never overwrites them). */
function computedColumns(tenantId: string, row: SheetDayRow): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    sheet_id: row.sheet_id,
    work_date: row.work_date,
    weekday: row.weekday,
    day_type: row.day_type,
    first_in: row.first_in,
    last_out: row.last_out,
    worked_minutes: row.worked_minutes,
    late_minutes: row.late_minutes,
    early_leave_minutes: row.early_leave_minutes,
    overtime_minutes_computed: row.overtime_minutes_computed,
    ot_tier1_minutes: row.ot_tier1_minutes,
    ot_tier2_minutes: row.ot_tier2_minutes,
    ot_tier3_minutes: row.ot_tier3_minutes,
    outing_minutes: row.outing_minutes,
    leave_minutes_computed: row.leave_minutes_computed,
    leave_summary: row.leave_summary,
    wfh: row.wfh,
    anomalies: row.anomalies,
  }
}

async function loadDays(tenantId: string, sheetId: string): Promise<SheetDayRow[]> {
  const { data, error } = await supabaseAdmin
    .from("attendance_sheet_days")
    .select(DAY_COLS)
    .eq("tenant_id", tenantId)
    .eq("sheet_id", sheetId)
    .order("work_date", { ascending: true })
  if (error) throw wrapDbError("attendance-sheets (days)", error)
  return (data ?? []) as unknown as SheetDayRow[]
}

/** 多張月表的每日列一次讀好（每張各自照日期排序，與 loadDays 相同；沒有列的月表＝空陣列）。 */
async function loadDaysOfSheets(tenantId: string, sheetIds: readonly string[]): Promise<Map<string, SheetDayRow[]>> {
  const out = new Map<string, SheetDayRow[]>(sheetIds.map((id) => [id, []]))
  for (const ids of chunk([...sheetIds], 100)) {
    const res = await fetchAllPages<SheetDayRow>(
      (from, to) =>
        supabaseAdmin
          .from("attendance_sheet_days")
          .select(DAY_COLS)
          .eq("tenant_id", tenantId)
          .in("sheet_id", ids)
          .order("work_date", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to),
      "attendance-sheets (days batch)",
    )
    if (res.error) throw wrapDbError("attendance-sheets (days)", res.error)
    for (const r of res.data) out.get(r.sheet_id)?.push(r)
  }
  return out
}

/** 可重算（rebuild）的月表狀態；其餘狀態（審核中／已核准／鎖定）數字不再移動。 */
const REBUILDABLE_STATUSES = ["draft", "returned"] as const

/** 重算只需要知道是哪一張、誰的、哪個月。 */
type RebuildTarget = Pick<SheetRow, "id" | "employee_id" | "period">

/**
 * Rebuild one sheet's day rows + month anomalies from `facts` (no settlement
 * here — the caller decides whether to settle first). Manual fields survive.
 *
 * 2026-11-09 狀態條件：先以「status in (draft, returned)」條件更新月表列（computed_at 等）——讀到月表之後
 * 才被送出／核准的月表不會被覆寫；被擋（0 列）回 false、不動逐日列（呼叫端當作審核中處理，不報錯）。
 */
export async function rebuildSheet(
  tenantId: string,
  sheet: RebuildTarget,
  facts: MonthFacts,
  /** 已先批次讀好的每日列（rebuildSheets）；沒帶就自己讀。 */
  preloadedDays?: SheetDayRow[],
): Promise<boolean> {
  const existingRows = preloadedDays ?? (await loadDays(tenantId, sheet.id))
  const existing = new Map<DateKey, SheetDayRow>()
  for (const r of existingRows) existing.set(r.work_date, r)
  const rows = buildDayRows(sheet.id, sheet.employee_id, facts, existing)
  const anomalies = computeAnomalies({ period: sheet.period }, rows, anomalyContextFor(sheet.employee_id, facts))
  for (const r of rows) r.anomalies = anomalies.days.get(r.work_date) ?? []

  const { data: claimed, error: shErr } = await supabaseAdmin
    .from("attendance_sheets")
    .update({
      month_anomalies: anomalies.month,
      rule_config_version: facts.ruleConfigVersion,
      computed_at: new Date().toISOString(),
    })
    .eq("tenant_id", tenantId)
    .eq("id", sheet.id)
    .in("status", [...REBUILDABLE_STATUSES])
    .select("id")
  if (shErr) throw wrapDbError("attendance-sheets (update sheet)", shErr)
  if (!claimed || (claimed as unknown[]).length === 0) return false

  const { error: upErr } = await supabaseAdmin
    .from("attendance_sheet_days")
    .upsert(rows.map((r) => computedColumns(tenantId, r)), { onConflict: "sheet_id,work_date" })
  if (upErr) throw wrapDbError("attendance-sheets (upsert days)", upErr)
  return true
}

/** 同時重算幾張月表；每一批先一次讀好這幾張的每日列（批次小，讀到寫之間的空窗才不會拉長）。 */
const REBUILD_CONCURRENCY = 5
const REBUILD_BATCH = 20

/**
 * 重算多張月表（每張各寫自己的月表列與每日列，彼此不相干）；回傳照輸入順序，false＝狀態已變、沒有覆寫。
 * 有一張丟錯：不再開新的，等進行中的寫完後丟出輸入順序最前面的錯誤（已重算的保留，與逐張重算相同）。
 */
export async function rebuildSheets(tenantId: string, sheets: readonly RebuildTarget[], facts: MonthFacts): Promise<boolean[]> {
  const out: boolean[] = []
  for (const batch of chunk([...sheets], REBUILD_BATCH)) {
    const days = await loadDaysOfSheets(tenantId, batch.map((s) => s.id))
    out.push(...(await mapLimit(batch, REBUILD_CONCURRENCY, (s) => rebuildSheet(tenantId, s, facts, days.get(s.id)))))
  }
  return out
}

// ─────────────────────────────────────────────────────────────────────────────
// generateSheets / recomputeSheet
// ─────────────────────────────────────────────────────────────────────────────

export interface GenerateInput {
  tenantId: string
  period: string
  employeeId?: string
}

export interface GenerateResult {
  generated: number
  rebuilt: number
  skipped: Array<{ employeeId: string; status: SheetStatus }>
  /** 結算時特休出勤日補休帳對帳的提醒（settleAttendance compTimeWarnings 的中文說明）；沒有就不帶。 */
  warnings?: string[]
}

/**
 * generateSheets — settle the month, then for every employee employed during
 * the period (active, or terminated on/after the 1st; hired on/before the
 * last day) upsert the sheet: none → new draft; draft/returned → recompute
 * the computed columns; any other status → left alone and reported.
 */
export async function generateSheets({ tenantId, period, employeeId }: GenerateInput): Promise<GenerateResult> {
  if (!periodRe.test(period)) throw new SheetError("invalid_period", 400)
  // 發薪鎖定：該月已結算 → 409 period_closed（services/period-lock.ts）。
  await assertPeriodOpen(tenantId, period)
  const { from, to } = monthRangeKeys(period)

  const settled = await settleAttendance({ tenantId, from, to, employeeId })
  const settleWarnings = settled.warnings ?? []

  // 期間內在職：在職中，或離職日 ≥ 月初；且到職日 ≤ 月底（或未填）。
  let empQuery = supabaseAdmin
    .from("employees")
    .select("id, status, hire_date, terminated_at")
    .eq("tenant_id", tenantId)
  if (employeeId) empQuery = empQuery.eq("id", employeeId)
  const { data: empData, error: empErr } = await empQuery
  if (empErr) throw new Error(`generateSheets (employees): ${empErr.message}`)
  const employees = ((empData ?? []) as Array<{ id: string; status: string; hire_date: string | null; terminated_at: string | null }>).filter((e) => {
    const employed = e.status === "active" || (e.terminated_at != null && e.terminated_at >= from)
    const hired = e.hire_date == null || e.hire_date <= to
    return employed && hired
  })
  const result: GenerateResult = { generated: 0, rebuilt: 0, skipped: [], ...(settleWarnings.length > 0 ? { warnings: settleWarnings } : {}) }
  if (employees.length === 0) return result
  const empIds = employees.map((e) => e.id)

  const { data: sheetData, error: sheetErr } = await supabaseAdmin
    .from("attendance_sheets")
    .select(SHEET_COLS)
    .eq("tenant_id", tenantId)
    .eq("period", period)
    .in("employee_id", empIds)
  if (sheetErr) throw wrapDbError("generateSheets (sheets)", sheetErr)
  const sheetByEmp = new Map<string, SheetRow>()
  for (const s of (sheetData ?? []) as unknown as SheetRow[]) sheetByEmp.set(s.employee_id, s)

  const toInsert = empIds.filter((id) => !sheetByEmp.has(id))
  if (toInsert.length > 0) {
    const { data: insData, error: insErr } = await supabaseAdmin
      .from("attendance_sheets")
      .insert(toInsert.map((id) => ({ tenant_id: tenantId, employee_id: id, period, status: "draft" })))
      .select(SHEET_COLS)
    let insertedRows = (insData ?? []) as unknown as SheetRow[]
    if (insErr) {
      // 兩人同時開（HR 同時看同一位、或員工端同時產生）撞唯一索引 (tenant, employee, period)：
      // 改讀現有月表，當作「已存在」處理（不重複建立、不報錯）。
      if (insErr.code !== "23505") throw wrapDbError("generateSheets (insert sheets)", insErr)
      const { data: again, error: againErr } = await supabaseAdmin
        .from("attendance_sheets")
        .select(SHEET_COLS)
        .eq("tenant_id", tenantId)
        .eq("period", period)
        .in("employee_id", toInsert)
      if (againErr) throw wrapDbError("generateSheets (reload sheets)", againErr)
      for (const s of (again ?? []) as unknown as SheetRow[]) sheetByEmp.set(s.employee_id, s)
      insertedRows = []
    }
    for (const s of insertedRows) {
      sheetByEmp.set(s.employee_id, s)
      result.generated += 1
    }
    toInsert.splice(0, toInsert.length, ...insertedRows.map((s) => s.employee_id))
  }

  const inserted = new Set(toInsert)
  const rebuildable: SheetRow[] = []
  for (const id of empIds) {
    const s = sheetByEmp.get(id)
    if (!s) continue
    if (inserted.has(id) || s.status === "draft" || s.status === "returned") {
      rebuildable.push(s)
      if (!inserted.has(id)) result.rebuilt += 1
    } else {
      result.skipped.push({ employeeId: id, status: s.status })
    }
  }
  if (rebuildable.length === 0) return result

  const facts = await loadMonthFacts(tenantId, period, rebuildable.map((s) => s.employee_id))
  const rebuilt = await rebuildSheets(tenantId, rebuildable, facts)
  for (const [i, s] of rebuildable.entries()) {
    if (rebuilt[i]) continue
    // 讀到之後狀態已變（送出／核准）：不覆寫，改列為略過。
    if (!inserted.has(s.employee_id)) result.rebuilt -= 1
    else result.generated -= 1
    const now = await loadSheet(tenantId, s.id).catch(() => null)
    result.skipped.push({ employeeId: s.employee_id, status: now?.status ?? s.status })
  }
  return result
}

/**
 * recomputeSheet — recompute one sheet's computed columns (draft/returned
 * only). `settle` (default true) re-runs settlement for the employee/month
 * first; false only refreshes tiers/anomalies from the current
 * attendance_days (used after an override PATCH, where nothing upstream moved).
 */
export async function recomputeSheet(
  tenantId: string,
  sheetId: string,
  opts: { settle?: boolean; /** 結算的特休出勤日補休帳對帳提醒（中文）寫進這裡，給 API 回應帶出。 */ warningsOut?: string[] } = {},
): Promise<SheetRow> {
  const sheet = await loadSheet(tenantId, sheetId)
  await assertPeriodOpen(tenantId, sheet.period)
  if (sheet.status !== "draft" && sheet.status !== "returned") {
    throw new SheetError("sheet_not_editable", 409, { status: sheet.status })
  }
  const { from, to } = monthRangeKeys(sheet.period)
  if (opts.settle ?? true) {
    const settled = await settleAttendance({ tenantId, from, to, employeeId: sheet.employee_id })
    if (opts.warningsOut && settled.warnings) opts.warningsOut.push(...settled.warnings)
  }
  const facts = await loadMonthFacts(tenantId, sheet.period, [sheet.employee_id])
  if (!(await rebuildSheet(tenantId, sheet, facts))) {
    const now = await loadSheet(tenantId, sheetId)
    throw new SheetError("sheet_not_editable", 409, { status: now.status })
  }
  return loadSheet(tenantId, sheetId)
}

/** Refresh tiers + anomalies from the stored day rows after a manual edit (no settlement). */
async function refreshDerived(tenantId: string, sheet: SheetRow): Promise<void> {
  const facts = await loadMonthFacts(tenantId, sheet.period, [sheet.employee_id])
  if (!(await rebuildSheet(tenantId, sheet, facts))) {
    const now = await loadSheet(tenantId, sheet.id)
    throw new SheetError("sheet_not_editable", 409, { status: now.status })
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Loading / views
// ─────────────────────────────────────────────────────────────────────────────

export async function loadSheet(tenantId: string, sheetId: string): Promise<SheetRow> {
  const { data, error } = await supabaseAdmin
    .from("attendance_sheets")
    .select(SHEET_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", sheetId)
    .maybeSingle()
  if (error) throw wrapDbError("attendance-sheets (sheet)", error)
  if (!data) throw new SheetError("not_found", 404)
  return data as unknown as SheetRow
}

export async function findSheet(tenantId: string, employeeId: string, period: string): Promise<SheetRow | null> {
  const { data, error } = await supabaseAdmin
    .from("attendance_sheets")
    .select(SHEET_COLS)
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("period", period)
    .maybeSingle()
  if (error) throw wrapDbError("attendance-sheets (find)", error)
  return (data as unknown as SheetRow | null) ?? null
}

interface EmployeeInfo {
  id: string
  name: string
  empNo: string | null
  hireDate: string | null
  deptId: string | null
  deptName: string | null
  title: string | null
}

async function loadEmployeeInfo(tenantId: string, employeeIds: string[]): Promise<Map<string, EmployeeInfo>> {
  const map = new Map<string, EmployeeInfo>()
  if (employeeIds.length === 0) return map
  // 職稱：employee_job_history 最新一筆（無則 null）；不依賴員工列，一起發出。
  const jobsP = early(() =>
    supabaseAdmin
      .from("employee_job_history")
      .select("employee_id, title, effective_date")
      .eq("tenant_id", tenantId)
      .in("employee_id", employeeIds)
      .not("title", "is", null)
      .order("effective_date", { ascending: false }),
  )
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, name, emp_no, hire_date, dept_id")
    .eq("tenant_id", tenantId)
    .in("id", employeeIds)
  if (error) throw new Error(`attendance-sheets (employees): ${error.message}`)
  const deptIds = new Set<string>()
  for (const e of (data ?? []) as Array<{ id: string; name: string; emp_no: string | null; hire_date: string | null; dept_id: string | null }>) {
    if (e.dept_id) deptIds.add(e.dept_id)
    map.set(e.id, { id: e.id, name: e.name, empNo: e.emp_no ?? null, hireDate: e.hire_date ?? null, deptId: e.dept_id ?? null, deptName: null, title: null })
  }
  if (deptIds.size > 0) {
    const { data: depts, error: dErr } = await supabaseAdmin
      .from("departments")
      .select("id, name")
      .eq("tenant_id", tenantId)
      .in("id", Array.from(deptIds))
    if (dErr) throw new Error(`attendance-sheets (departments): ${dErr.message}`)
    const nameById = new Map((depts ?? []).map((d) => [d.id as string, d.name as string]))
    for (const info of map.values()) if (info.deptId) info.deptName = nameById.get(info.deptId) ?? null
  }
  const { data: jobs, error: jErr } = await jobsP
  if (jErr) {
    if (!isMissingTableError(jErr)) throw new Error(`attendance-sheets (job history): ${jErr.message}`)
  } else {
    for (const j of (jobs ?? []) as Array<{ employee_id: string; title: string | null }>) {
      const info = map.get(j.employee_id)
      if (info && info.title == null && j.title) info.title = j.title
    }
  }
  return map
}

/** PostgREST returns timestamptz as '+00:00'; normalise to the ISO 'Z' form clients expect. */
function isoOrNull(value: string | null): string | null {
  if (!value) return null
  const t = new Date(value).getTime()
  return Number.isNaN(t) ? value : new Date(t).toISOString()
}

function toDayView(
  row: SheetDayRow,
  projectName: string | null,
  beyondCapMinutes = 0,
  dinner?: SheetDayView["dinner"],
  /** 即時重算的分欄（composeLiveView 帶入，與引擎選中的計價段一致）；沒帶 → 用存檔的 ot_tier*_minutes。 */
  liveTiers?: SheetOvertimeTiers,
  /** 當日結算旗標（attendance_days.anomaly）；凌晨分鐘從這裡帶。 */
  anomaly?: unknown,
  /** 規則「未核准不計入」排除的分鐘；0＝照常計。 */
  unapprovedExcluded = 0,
): SheetDayView {
  const f = anomaly === undefined ? {} : dayFlagsOf(anomaly)
  const computed = row.overtime_minutes_computed ?? 0
  const override = row.overtime_minutes_override ?? null
  return {
    date: row.work_date,
    weekday: row.weekday ?? weekdayOfKey(row.work_date),
    dayType: asDayType(row.day_type),
    firstIn: isoOrNull(row.first_in),
    lastOut: isoOrNull(row.last_out),
    workedMinutes: row.worked_minutes ?? 0,
    lateMinutes: row.late_minutes ?? 0,
    earlyLeaveMinutes: row.early_leave_minutes ?? 0,
    outingMinutes: row.outing_minutes ?? 0,
    leaveMinutes: row.leave_minutes_computed ?? 0,
    leaveSummary: row.leave_summary,
    wfh: !!row.wfh,
    overtime: {
      computed,
      override,
      overrideReason: row.override_reason,
      effective: unapprovedExcluded > 0 ? 0 : (override ?? computed),
      tier1: liveTiers ? liveTiers.tier1 : (row.ot_tier1_minutes ?? 0),
      tier2: liveTiers ? liveTiers.tier2 : (row.ot_tier2_minutes ?? 0),
      tier3: liveTiers ? liveTiers.tier3 : (row.ot_tier3_minutes ?? 0),
      beyondCap: beyondCapMinutes,
      ...(liveTiers?.pricing ? { pricing: liveTiers.pricing } : {}),
      ...(unapprovedExcluded > 0 ? { unapprovedExcluded } : {}),
    },
    ...(f.offDayBreakMinutes ? { offDayBreakMinutes: f.offDayBreakMinutes } : {}),
    content: row.content,
    outingNote: row.outing_note,
    projectId: row.project_id,
    projectName,
    note: row.note,
    anomalyAck: row.anomaly_ack,
    anomalies: Array.isArray(row.anomalies) ? row.anomalies : [],
    ...(dinner ? { dinner } : {}),
    ...(f.earlyMorningMinutes || f.earlyMorningWorkedMinutes
      ? {
          earlyMorning: {
            ...(f.earlyMorningMinutes ? { overtime: f.earlyMorningMinutes } : {}),
            ...(f.earlyMorningWorkedMinutes ? { worked: f.earlyMorningWorkedMinutes } : {}),
          },
        }
      : {}),
  }
}

/**
 * Month rollups. `leaveByType` is keyed by leave-type *name* (display; falls back to code).
 * `rules` 選填：有帶就產出 M24 的加班級距欄名（`otTierLabels`），沒帶就省略該欄
 * （讀取端退回預設字串）。
 */
export function buildTotals(
  days: SheetDayView[],
  leaveBreakdownByDate: Map<string, Record<string, number>>,
  leaveNameByCode: Map<string, string>,
  rules?: RuleConfig,
): SheetTotals {
  const totals: SheetTotals = {
    attendanceDays: 0,
    workedMinutes: 0,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    leaveMinutes: 0,
    leaveByType: {},
    otTier1: 0,
    otTier2: 0,
    otTier3: 0,
    otTotal: 0,
    overtimeBeyondCapMinutes: 0,
    overtimeMonthlyAlert: "none",
    ...(rules ? { otTierLabels: otTierLabels(rules), columnNotes: sheetColumnNotes(rules) } : {}),
  }
  // 月累計警示（36/40/46）用 monthlyOvertimeAlertMinutes 口徑（與月表異常 monthly_ot_threshold／
  // monthly_ot_over_46h 同口徑）：例假、國定假日、特休出勤只計 8h 以外；未核准不計入的日子照實際分鐘。
  // 特休出勤由日異常 pto_work 認。
  const regular = Math.round((rules?.payroll.dailyRegularHours ?? 8) * 60)
  let countableTotal = 0
  for (const d of days) {
    const actual = d.overtime.unapprovedExcluded ? d.overtime.computed : d.overtime.effective
    countableTotal += monthlyOvertimeAlertMinutes(
      { dayType: d.dayType, overtimeMinutes: Math.max(0, actual), ptoWork: d.anomalies.some((a) => a.code === "pto_work") },
      regular,
    )
    if (d.workedMinutes > 0 || d.wfh) totals.attendanceDays += 1
    totals.workedMinutes += d.workedMinutes
    totals.lateMinutes += d.lateMinutes
    totals.earlyLeaveMinutes += d.earlyLeaveMinutes
    totals.leaveMinutes += d.leaveMinutes
    totals.otTier1 += d.overtime.tier1
    totals.otTier2 += d.overtime.tier2
    totals.otTier3 += d.overtime.tier3
    totals.otTotal += d.overtime.effective
    totals.overtimeBeyondCapMinutes += d.overtime.beyondCap ?? 0
    const bd = leaveBreakdownByDate.get(d.date)
    if (bd) {
      for (const [code, m] of Object.entries(bd)) {
        const minutes = Number(m) || 0
        if (minutes <= 0) continue
        const key = leaveNameByCode.get(code) ?? code
        totals.leaveByType[key] = (totals.leaveByType[key] ?? 0) + minutes
      }
    }
  }
  totals.overtimeMonthlyAlert = overtimeMonthlyAlert(
    countableTotal,
    rules ? resolveOvertimeMonthlyAlertHours(rules) : FALLBACK_MONTHLY_ALERT_HOURS,
  )
  return totals
}

/** overtimeSegments（when × multiplier）→ 三級加班費：倍率對應該 when 規則的 tiers 序位。 */
export function otPayByTierFromSegments(segments: OvertimeSegment[], rules: RuleConfig): SheetMoney["otPayByTier"] {
  const out = { tier1: 0, tier2: 0, tier3: 0 }
  for (const seg of segments) {
    const rule = rules.overtime.rules.find((r) => r.when === seg.when)
    let idx = 0
    if (rule?.tiers && rule.tiers.length > 0) {
      const found = rule.tiers.findIndex((t) => t.multiplier === seg.multiplier)
      idx = found < 0 ? 0 : Math.min(found, 2)
    }
    const slot = idx === 0 ? "tier1" : idx === 1 ? "tier2" : "tier3"
    out[slot] += seg.amount
  }
  return { tier1: round2(out.tier1), tier2: round2(out.tier2), tier3: round2(out.tier3) }
}

/**
 * 三級加班費（2026-12-11）：逐日照引擎實際選中的計價基準（overtimeDayPricingBasis）與同一支
 * priceOvertimeDay 算出每段金額，依「時數段位」（該規則 tiers 的第 1／2／3 段）歸格——不用倍率反推
 * （例假選中休息日分段的 ×1.334 是前 2h，不是法定的 9–10h）。分欄口徑與 sheetOvertimeTiers 一致。
 * 三格四捨五入後的尾差（與 totalOtPay 的差）放進最後一格，保證三格加總 = 薪資單的加班費。
 * 只是顯示：金額總數取自 computePayslip，不重算薪資。
 */
export function otPayByTierFromDays(
  days: AttendanceDay[],
  rules: RuleConfig,
  overtimeHourly: number,
  totalOtPay: number,
): SheetMoney["otPayByTier"] {
  const raw = [0, 0, 0]
  const flatHourly = rules.payroll.overtimeFlatHourly
  for (const day of days) {
    const basis = overtimeDayPricingBasis(day, rules, overtimeHourly)
    if (!basis) continue
    const priced = priceOvertimeDay(basis.rule, basis.minutes, day.compTimeMinutes, overtimeHourly, flatHourly)
    const tiers = basis.rule.tiers ?? []
    if (tiers.length === 0) {
      raw[0] += priced.amount
      continue
    }
    if (flatHourly !== undefined) {
      // 固定時薪制：引擎一段計價（單價相同），金額照分欄時數比例分到三格。
      const split = splitMinutesByRule(basis.minutes, basis.rule)
      const total = split.tier1 + split.tier2 + split.tier3
      if (total <= 0) {
        raw[0] += priced.amount
        continue
      }
      raw[0] += (priced.amount * split.tier1) / total
      raw[1] += (priced.amount * split.tier2) / total
      raw[2] += (priced.amount * split.tier3) / total
      continue
    }
    // 補休前的切段（與 priceOvertimeDay 同一個算法）：記下每段的段位與倍率；priceOvertimeDay 的輸出保持
    // 段的順序（補休只扣時數、扣光的段拿掉），依序對回同倍率的段位。
    const slots: { idx: number; multiplier: number }[] = []
    let remaining = Math.max(0, basis.minutes) / 60
    let consumed = 0
    tiers.forEach((tier, idx) => {
      if (remaining <= 0) return
      const segHours = Math.min(remaining, (tier.uptoHours ?? Infinity) - consumed)
      if (segHours <= 0) return
      slots.push({ idx, multiplier: tier.multiplier })
      remaining -= segHours
      consumed += segHours
    })
    let cursor = 0
    for (const seg of priced.segs) {
      let k = cursor
      while (k < slots.length && Math.abs(slots[k].multiplier - seg.multiplier) > 1e-9) k += 1
      const idx = k < slots.length ? slots[k].idx : (slots[slots.length - 1]?.idx ?? 0)
      if (k < slots.length) cursor = k + 1
      raw[Math.min(idx, 2)] += seg.amount
    }
  }
  const out = { tier1: round2(raw[0]), tier2: round2(raw[1]), tier3: round2(raw[2]) }
  const diff = round2(totalOtPay - (out.tier1 + out.tier2 + out.tier3))
  if (diff !== 0) out.tier3 = round2(out.tier3 + diff)
  return out
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/**
 * 有效加班版的 AttendanceDay[]：以 attendance_days 為底（夜間分鐘、假別 code
 * 與扣薪比例都在那裡），加班分鐘換成月表的有效值（override ?? computed）。
 * 月表沒有對應 attendance_days 列的日子（無打卡無假）不需要進引擎。
 *
 * M1：`beyondCapByDate` 有帶（＝規則 `overtime.beyondCap='settle_separately'`）時，
 * 超過月上限的分鐘從當天的加班分鐘扣掉——薪資單的加班費只算到上限為止，超額改走
 * overtime_settlements 另行給付。`warn` 模式呼叫端不帶這個參數 → 一分不扣。
 */
export function buildPayrollDays(
  days: SheetDayRow[],
  attendanceRows: AttendanceDayRow[],
  leaveRates: LeaveRates,
  beyondCapByDate?: Map<string, number>,
  /** 2026-10-11：老闆決定「不影響全勤」的遲到日期 → AttendanceDay.lateExempt（全勤不累計）。 */
  lateExemptDates?: Set<string>,
  /** 2026-12-24 規則「未核准不計入」：沒有已核准加班單的日期（預設關＝不帶）。 */
  unapproved?: ReadonlyMap<string, number>,
): AttendanceDayInput[] {
  const byDate = new Map<string, SheetDayRow>()
  for (const d of days) byDate.set(d.work_date, d)
  const out: AttendanceDayInput[] = []
  for (const row of attendanceRows) {
    const base = toAttendanceDay(row, leaveRates)
    if (unapproved?.has(row.work_date)) {
      out.push({ ...excludeUnapprovedOvertime(base), ...(lateExemptDates?.has(row.work_date) ? { lateExempt: true } : {}) })
      continue
    }
    const sheetDay = byDate.get(row.work_date)
    const effective = sheetDay ? effectiveOvertime(sheetDay) : base.overtimeMinutes
    const beyond = beyondCapByDate?.get(row.work_date) ?? 0
    const kept = Math.max(0, effective - beyond)
    out.push({
      ...base,
      overtimeMinutes: kept,
      // 超額另計的分鐘：時薪制本俸不把它們以 1 倍算回去（另計表已依倍率付；驗收 2026-12-11 B #3）。
      ...(effective - kept > 0 ? { overtimeBeyondCapMinutes: effective - kept } : {}),
      overtimeMinutesComputed: base.overtimeMinutes,
      ...(lateExemptDates?.has(row.work_date) ? { lateExempt: true } : {}),
    })
  }
  return out
}

/** 另計表金額的計算結果：amount null ＝沒算（缺薪資資料或引擎拒算），reason 說明原因。 */
export interface BeyondCapAmount {
  amount: number | null
  reason?: "missing_salary" | "engine_error"
}

/** 缺薪資資料時回應／通知／另計表備註用的提示。 */
export const BEYOND_CAP_MISSING_SALARY_HINT = "缺薪資資料，金額未計"

/**
 * M1 另計表自動算金額（2026-10-17 驗收修正，純函式）：被移出薪資單的超額分鐘「若不移出」時薪資單應付的加班費
 * ＝ (加班費＋夜間加給)(不扣超額) − (加班費＋夜間加給)(扣超額)。兩次都走薪資執行同一條入口（applyNightPolicy → computePayslip），
 * 所以每一分鐘都照它在當日原本落入的倍率段計價（超額扣的是當日最後、倍率最高的那段），補休、例假／
 * 國定假日取高者等規則也一致。員工沒有薪資資料 → amount null、reason 'missing_salary'。
 */
export function beyondCapSettlementAmount(
  inputs: (Pick<EmployeePayrollInputs, "salary" | "rules" | "features"> & Partial<Pick<EmployeePayrollInputs, "fixedAllowances" | "period">>) | null,
  cappedDays: AttendanceDayInput[],
  uncappedDays: AttendanceDayInput[],
): BeyondCapAmount {
  if (!inputs?.salary) return { amount: null, reason: "missing_salary" }
  try {
    const otPay = (days: AttendanceDayInput[]) => {
      const policy = applyNightPolicy(inputs.features, days, inputs.rules)
      // 加班時薪基數含計入的固定津貼（2026-11-08）：另計金額與薪資單加班費用同一個基數。
      const p = computePayslip(policy.days, inputs.salary as SalaryStructure, policy.rules, 0, 0, [], {
        fixedAllowances: inputs.fixedAllowances ?? [],
        period: inputs.period,
      })
      // 加班費＋夜間加給（驗收 B1）：凌晨加班至少 2 倍的那段以「夜間加給」計價，只看 overtimePay 會把它漏掉。
      // 沒開凌晨 ×2 的人：扣不扣超額夜間分鐘都一樣，差額只會是加班費，與以前相同。
      return p.overtimePay + p.nightPay
    }
    return { amount: round2(Math.max(0, otPay(uncappedDays) - otPay(cappedDays))) }
  } catch {
    // 引擎拒絕猜時薪（無時薪且無本薪）→ 同缺薪資資料處理。
    return { amount: null, reason: "engine_error" }
  }
}

export function toMoney(
  breakdown: ReturnType<typeof computePayslip>,
  rules: RuleConfig,
  /** 2026-12-11：餵給 computePayslip 的同一份 days／rules → 三級加班費照逐日計價段位分格；沒帶 → 舊的倍率反推。 */
  priced?: { days: AttendanceDay[]; rules: RuleConfig },
): SheetMoney {
  return {
    base: breakdown.base,
    // 調薪中（2026-11-17）：base 已是新本薪，另帶調薪前本薪與差額（出勤統計表「薪資」欄顯示舊數字＋差額行）。
    ...(breakdown.salaryRaise ? { salaryRaise: breakdown.salaryRaise } : {}),
    hourlyWage: breakdown.hourlyWage,
    // 時薪制本俸逐日取整有開才帶（2026-12-11）：計薪正常工時分鐘合計（月表薪資卡顯示「計薪正常工時」）。
    ...(breakdown.hourlyRegularMinutes !== undefined ? { hourlyRegularMinutes: breakdown.hourlyRegularMinutes } : {}),
    // 加班類給付的時薪基數（月薪制含計入的固定津貼；2026-11-08）。沒有＝同 hourlyWage。
    ...(breakdown.overtimeHourlyBase !== undefined
      ? {
          overtimeHourlyBase: breakdown.overtimeHourlyBase,
          ...(breakdown.overtimeBaseIncludesAllowances !== undefined ? { overtimeBaseIncludesAllowances: breakdown.overtimeBaseIncludesAllowances } : {}),
          ...(breakdown.overtimeBaseIncludesAttendanceBonus !== undefined ? { overtimeBaseIncludesAttendanceBonus: breakdown.overtimeBaseIncludesAttendanceBonus } : {}),
        }
      : {}),
    otPay: breakdown.overtimePay,
    otPayByTier: priced
      ? otPayByTierFromDays(priced.days, priced.rules, breakdown.overtimeHourlyBase ?? breakdown.hourlyWage, breakdown.overtimePay)
      : otPayByTierFromSegments(breakdown.overtimeSegments, rules),
    nightPay: breakdown.nightPay,
    attendanceBonus: breakdown.attendanceBonus,
    // 補貼欄 = 定額補貼 ＋ 固定津貼的應稅部分（兩者都已在 gross 裡，月表「應發」才對得上）。
    allowances: round2(breakdown.allowances + (breakdown.fixedAllowancesTaxable ?? 0)),
    leaveDeduction: breakdown.leaveDeduction,
    // 時薪制給薪假工資（含特休日出勤補足；2026-12-15）：已在 gross，月表薪資卡另列才對得上應發合計。月薪／日薪沒有＝不帶。
    ...(breakdown.hourlyLeavePay ? { hourlyLeavePay: breakdown.hourlyLeavePay } : {}),
    // 課稅補發（前期更正）已在 gross：月表 xlsx 應發項目另列（2026-12-15 驗收 I）。沒有＝不帶。
    ...(breakdown.adjustmentEarnings ? { adjustmentEarnings: breakdown.adjustmentEarnings } : {}),
    ...(breakdown.ptoWorkTopUp ? { ptoWorkTopUp: breakdown.ptoWorkTopUp } : {}),
    lateEarlyDeduction: breakdown.lateEarlyDeduction,
    laborInsurance: breakdown.laborInsurance,
    ...partialInsuranceOf(breakdown.insuredSalary),
    healthInsurance: breakdown.healthInsurance,
    ...(breakdown.insuranceBorneByEmployer ? { insuranceBorneByEmployer: breakdown.insuranceBorneByEmployer } : {}),
    pensionVoluntary: breakdown.pensionVoluntary,
    advance: breakdown.advance,
    gross: breakdown.gross,
    totalDeductions: breakdown.totalDeductions,
    expenses: breakdown.expenses,
    // Excel 的「實發」不含代墊支出；引擎的 net 已加上 expenses，故拆回兩欄。
    // 固定津貼的免稅部分（伙食費 2,400 內）不在 gross 裡、但員工有領到 → 加回實發。沒有固定津貼時與以前完全相同。
    net: round2(breakdown.gross - breakdown.totalDeductions + (breakdown.fixedAllowancesTaxFree ?? 0)),
    fixedAllowancesTaxFree: breakdown.fixedAllowancesTaxFree ?? 0,
    netPlusExpenses: breakdown.net,
  }
}

async function loadProjectNames(tenantId: string, ids: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  if (ids.length === 0) return map
  const { data, error } = await supabaseAdmin.from("projects").select("id, name").eq("tenant_id", tenantId).in("id", ids)
  if (error) {
    logger.warn({ err: error.message }, "attendance-sheets: project names unavailable")
    return map
  }
  for (const p of (data ?? []) as Array<{ id: string; name: string }>) map.set(p.id, p.name)
  return map
}

async function loadAttendanceRowsForSheet(tenantId: string, sheet: SheetRow): Promise<AttendanceDayRow[]> {
  return (await loadAttendanceRowsOf(tenantId, [sheet.employee_id], sheet.period)).get(sheet.employee_id) ?? []
}

/** 這些員工某月的出勤列（分頁讀完），依員工分組；沒有列的人＝空陣列。 */
async function loadAttendanceRowsOf(tenantId: string, employeeIds: readonly string[], period: string): Promise<Map<string, AttendanceDayRow[]>> {
  const { from, to } = monthRangeKeys(period)
  const nextFirst = addDaysKey(to, 1)
  const P0 = "employee_id, work_date, worked_minutes, late_minutes, overtime_minutes, night_minutes, day_type, anomaly, leave_minutes, leave_breakdown, outing_minutes, early_leave_minutes"
  const BASE = "employee_id, work_date, worked_minutes, late_minutes, overtime_minutes, night_minutes, day_type, anomaly"
  // 月表手動晚餐（migration 0070）：套了才撈。
  const dinnerCol = (await columnsExist("attendance_days", "dinner_taken")) ? ", dinner_taken" : ""
  const out = new Map<string, AttendanceDayRow[]>(employeeIds.map((id) => [id, []]))
  for (const ids of chunk([...employeeIds], 100)) {
    const load = (cols: string) =>
      fetchAllPages<AttendanceDayRow>(
        (rFrom, rTo) =>
          supabaseAdmin
            .from("attendance_days")
            .select(cols)
            .eq("tenant_id", tenantId)
            .in("employee_id", ids)
            .gte("work_date", from)
            .lt("work_date", nextFirst)
            .order("work_date", { ascending: true })
            .order("id", { ascending: true })
            .range(rFrom, rTo),
        "attendance-sheets (attendance_days)",
      )
    let res = await load(P0 + dinnerCol)
    if (res.error && isMissingColumnError(res.error)) {
      warnSchemaGapOnce("attendance_days.p0_columns", res.error)
      res = await load(BASE)
    }
    if (res.error) throw new Error(`attendance-sheets (attendance_days): ${res.error.message}`)
    for (const r of res.data) out.get(r.employee_id)?.push(r)
  }
  return out
}

async function loadLeaveNames(tenantId: string): Promise<Map<string, string>> {
  const { data, error } = await supabaseAdmin.from("leave_types").select("code, name").eq("tenant_id", tenantId)
  if (error) throw new Error(`attendance-sheets (leave_types): ${error.message}`)
  return new Map((data ?? []).map((lt) => [lt.code as string, lt.name as string]))
}

function countAnomalies(days: SheetDayView[], month: SheetAnomaly[]): SheetView["anomalyCount"] {
  const count = { error: 0, warn: 0, info: 0 }
  for (const a of month) count[a.severity] += 1
  for (const d of days) for (const a of d.anomalies) count[a.severity] += 1
  return count
}

function isFrozenStatus(status: SheetStatus): boolean {
  return status === "approved" || status === "locked"
}

/** Live status/timestamp fields of the row (the snapshot's copy goes stale after lock). */
function liveHeader(sheet: SheetRow): Pick<
  SheetView,
  | "status"
  | "managerEmpId"
  | "submittedAt"
  | "managerReviewedAt"
  | "approvedAt"
  | "lockedAt"
  | "returnedAt"
  | "returnReason"
  | "computedAt"
  | "frozen"
  | "ruleConfigVersion"
> {
  return {
    status: sheet.status,
    managerEmpId: sheet.manager_emp_id,
    submittedAt: sheet.submitted_at,
    managerReviewedAt: sheet.manager_reviewed_at,
    approvedAt: sheet.approved_at,
    lockedAt: sheet.locked_at,
    returnedAt: sheet.returned_at,
    returnReason: sheet.return_reason,
    computedAt: sheet.computed_at,
    frozen: isFrozenStatus(sheet.status),
    // C4：兩處呼叫端（composeLiveView 的即時視圖、sheetViewFromRow 的凍結快照
    // 視圖）都靠這個共用 header 帶出去，直接讀 DB 欄位——不讀凍結快照裡的
    // snap.ruleConfigVersion，因為 rule_config_version 這個 row 欄位在 generate/
    // recompute 當下就已經寫定，凍結後也不會再變，兩處用同一個來源比較不會
    // 兩邊各自實作出不一致的結果。
    ruleConfigVersion: sheet.rule_config_version,
  }
}

/** 一張月表的個人資料：同一次組表會用到好幾處，各讀一次、一起發出。 */
interface SheetPersonal {
  /** 個人開關（加班最低門檻等）；讀不到＝null，照公司規則。 */
  features: Promise<EmployeeFeatures | null | undefined>
  /** 薪資結構的薪資制度（沒有薪資結構＝undefined）；看不到金額 → null＝完全不查。 */
  method: Promise<string | null | undefined> | null
  /** 身分類別（畫面過濾用）；不需要 → null。 */
  employmentType: Promise<string | null | undefined> | null
}

function startSheetPersonal(
  tenantId: string,
  sheet: SheetRow,
  opts: { includeMoney: boolean; sparse: boolean; layoutContext?: SheetLayoutContext },
): SheetPersonal {
  // 批次匯出已整批讀好個人開關與薪資制度；整批讀取失敗（undefined）才逐張讀。
  const batch = opts.layoutContext?.period === sheet.period ? opts.layoutContext : undefined
  return {
    features: batch?.features
      ? Promise.resolve(batch.features.get(sheet.employee_id))
      : early(() => loadEmployeeFeatures(tenantId, sheet.employee_id).catch(() => null)),
    method: opts.includeMoney && !batch ? early(() => loadPayMethodOf(tenantId, sheet.employee_id)) : null,
    employmentType: opts.sparse ? early(() => loadEmploymentType(tenantId, sheet.employee_id)) : null,
  }
}

async function loadEmploymentType(tenantId: string, employeeId: string): Promise<string | null | undefined> {
  const { data, error } = await supabaseAdmin.from("employees").select("employment_type").eq("tenant_id", tenantId).eq("id", employeeId).maybeSingle()
  if (error) throw new Error(`employment type: ${error.message}`)
  return (data as { employment_type?: string | null } | null)?.employment_type
}

async function loadPayMethodOf(tenantId: string, employeeId: string): Promise<string | null | undefined> {
  const { data, error } = await supabaseAdmin.from("salary_structures").select("method").eq("tenant_id", tenantId).eq("employee_id", employeeId).limit(1)
  if (error) throw new Error(`pay method: ${error.message}`)
  return ((data ?? []) as Array<{ method: string | null }>)[0]?.method
}

/** Internal: the live view plus the engine-ready material a snapshot needs. */
async function composeLiveView(
  tenantId: string,
  sheet: SheetRow,
  opts: { includeMoney: boolean },
  personal: SheetPersonal = startSheetPersonal(tenantId, sheet, { includeMoney: false, sparse: false }),
  layoutContext?: SheetLayoutContext,
): Promise<{
  view: SheetView
  payrollDays: AttendanceDayInput[]
  /** 不扣月加班超額的版本（另計表算金額用；warn 模式與 payrollDays 相同）。 */
  payrollDaysUncapped: AttendanceDayInput[]
  inputs: EmployeePayrollInputs | null
}> {
  const batch = layoutContext?.period === sheet.period ? layoutContext : undefined
  // 彼此不依賴的讀取一起發出，後面照原順序 await（錯誤優先序不變，見 lib/parallel.ts）。
  // 批次匯出已整批讀好的部分直接取用；這張不在批次裡（例：讀清單之後才被退回）就照舊逐張讀。
  const dayRowsP = early(async () => batch?.days?.get(sheet.id) ?? loadDays(tenantId, sheet.id))
  const ruleConfigP = early(() => loadRuleConfigFor(tenantId, sheet.period))
  const projectNamesP = early(async () =>
    loadProjectNames(tenantId, Array.from(new Set((await dayRowsP).map((d) => d.project_id).filter((id): id is string => !!id)))),
  )
  // 規則「未核准不計入」（2026-12-24，預設關；關著時不多查）。
  const unapprovedDatesP = early(async () =>
    resolveOvertimeExcludeUnapproved((await ruleConfigP).rules)
      ? (await loadUnapprovedOvertimeDates(tenantId, sheet.period, [sheet.employee_id])).get(sheet.employee_id)
      : undefined,
  )
  const inputsP = opts.includeMoney
    ? early(async () => batch?.payrollInputs?.get(sheet.employee_id) ?? buildPayrollInputs(tenantId, sheet.employee_id, sheet.period))
    : null
  const [dayRows, empInfo, attendanceRows, leaveNames, ruleConfig, lateReports] = await Promise.all([
    dayRowsP,
    loadEmployeeInfo(tenantId, [sheet.employee_id, ...(sheet.manager_emp_id ? [sheet.manager_emp_id] : [])]),
    batch?.attendanceRows?.get(sheet.employee_id) ?? loadAttendanceRowsForSheet(tenantId, sheet),
    batch?.leaveNames ?? loadLeaveNames(tenantId),
    // M1／M24 都要規則：月加班上限（超額歸屬）與加班級距欄名。依「這張表的
    // period」選版，與 generate/recompute 當時用的版本一致。
    ruleConfigP,
    // 2026-10-11 遲到說明：老闆決定不影響全勤的日子，薪資試算／核准快照的全勤不累計。
    loadLateReportsForPeriod(tenantId, sheet.period, [sheet.employee_id]),
  ])
  const projectNames = await projectNamesP
  const rules = ruleConfig.rules
  // M1：超額分鐘依日期序歸屬（畫面／匯出兩種模式都顯示；只有 settle_separately
  // 才從薪資的加班分鐘扣掉）。
  // HR 人工覆寫過加班的日子視為已確認，照計。
  const unapproved = new Map<string, number>()
  const overridden = new Set(dayRows.filter((r) => r.overtime_minutes_override != null).map((r) => r.work_date))
  for (const [date, minutes] of (await unapprovedDatesP) ?? []) if (!overridden.has(date)) unapproved.set(date, minutes)
  const ptoWorkDates = new Set(attendanceRows.filter((r) => oneRestOneOffFlags(r.anomaly).ptoWork).map((r) => r.work_date))
  const beyondCapByDate = allocateBeyondCap(
    dayRows.map((r) => ({
      date: r.work_date,
      effective: unapproved.has(r.work_date) ? 0 : effectiveOvertime(r),
      dayType: asDayType(r.day_type),
      ptoWork: ptoWorkDates.has(r.work_date),
    })),
    capMinutesFor(rules),
    Math.round(rules.payroll.dailyRegularHours * 60),
  )
  // 晚餐（2026-10-17）：規則「有勾才扣」（opt_in）時，有工時的日子給月表切換；auto 模式只帶 optIn=false。
  const dinnerOptIn = resolveOvertimeMealBreak(rules)?.mode === "opt_in"
  const attendanceByDate = new Map(attendanceRows.map((r) => [r.work_date, r] as const))
  const days = dayRows.map((r) => {
    const ad = attendanceByDate.get(r.work_date)
    const d = dinnerOf(ad as AttendanceRowWithAnomaly | undefined)
    return toDayView(
      r,
      r.project_id ? (projectNames.get(r.project_id) ?? null) : null,
      beyondCapByDate.get(r.work_date) ?? 0,
      { taken: d.taken ?? null, source: d.source, optIn: dinnerOptIn },
      // 即時照引擎選中的計價段分欄：本次修正前算好、尚未重算的草稿月表也會顯示正確分欄。
      unapproved.has(r.work_date) ? { tier1: 0, tier2: 0, tier3: 0 } : sheetOvertimeTiers(effectiveOvertime(r), asDayType(r.day_type), rules, ad),
      ad?.anomaly,
      unapproved.get(r.work_date) ?? 0,
    )
  })
  const breakdownByDate = new Map<string, Record<string, number>>()
  for (const r of attendanceRows) {
    if (r.leave_breakdown && typeof r.leave_breakdown === "object") breakdownByDate.set(r.work_date, r.leave_breakdown)
  }
  // 表頭說明（加班認定「未滿 N 分不計」）照個人加班最低門檻（2026-12-11 驗收 S5）；讀不到＝照公司規則。
  const personalRules = rulesForEmployee(await personal.features, rules)
  const totals = buildTotals(days, breakdownByDate, leaveNames, personalRules)
  const monthAnomalies = Array.isArray(sheet.month_anomalies) ? sheet.month_anomalies : []

  const inputs = inputsP ? await inputsP : null
  const settleSeparately = resolveOvertimeBeyondCap(rules) === "settle_separately"
  const payrollDays = buildPayrollDays(
    dayRows,
    attendanceRows,
    inputs?.leavePay ?? inputs?.deductRateByCode ?? new Map(),
    settleSeparately ? beyondCapByDate : undefined,
    exemptDatesOf(lateReports.get(sheet.employee_id)),
    unapproved,
  )
  const payrollDaysUncapped = settleSeparately
    ? buildPayrollDays(
        dayRows,
        attendanceRows,
        inputs?.leavePay ?? inputs?.deductRateByCode ?? new Map(),
        undefined,
        exemptDatesOf(lateReports.get(sheet.employee_id)),
        unapproved,
      )
    : payrollDays
  let money: SheetMoney | null = null
  // 2026-11-17：試算不出金額時把原因帶到畫面（原本一律吞掉，頁面只說「沒有薪資資料」誤導 HR）。
  let previewError: MoneyPreviewError | null = null
  if (inputs && !inputs.salary) previewError = "salary_structure_missing"
  else if (inputs?.salary && engineRejects(inputs.salary)) {
    // 缺本薪或時薪（時薪制缺時薪；其他制本薪與時薪都空／0）：引擎會丟錯，先判斷、不必丟錯再接。
    previewError = "salary_base_missing"
  } else if (inputs?.salary) {
    try {
      // 個人開關「不計夜間加給」：與薪資執行同一個入口（employee-features.applyNightPolicy）。
      const policy = applyNightPolicy(inputs.features, payrollDays, inputs.rules)
      money = toMoney(
        computePayslip(policy.days, applyEmployeeSalaryPolicy(inputs.features, inputs.salary), policy.rules, inputs.expenses, inputs.allowances, inputs.adjustments, {
          fixedAllowances: inputs.fixedAllowances ?? [],
          period: sheet.period,
          incomeTax: inputs.incomeTax,
        }),
        inputs.rules,
        { days: policy.days, rules: policy.rules },
      )
    } catch (err) {
      // 其他試算錯誤 → money 留 null，月表其餘照常；畫面顯示「試算失敗」。
      previewError = "preview_failed"
      logger.warn({ err, tenantId, sheetId: sheet.id }, "attendance-sheets: money preview unavailable")
    }
  }

  const emp = empInfo.get(sheet.employee_id)
  const manager = sheet.manager_emp_id ? empInfo.get(sheet.manager_emp_id) : undefined
  const view: SheetView = {
    id: sheet.id,
    employeeId: sheet.employee_id,
    employeeName: emp?.name ?? "",
    employeeNo: emp?.empNo ?? null,
    hireDate: emp?.hireDate ?? null,
    department: emp?.deptName ?? null,
    title: emp?.title ?? null,
    period: sheet.period,
    ...liveHeader(sheet),
    managerName: manager?.name ?? null,
    days,
    monthAnomalies,
    totals,
    money,
    ...(opts.includeMoney ? { previewError } : {}),
    anomalyCount: countAnomalies(days, monthAnomalies),
  }
  return { view, payrollDays, payrollDaysUncapped, inputs }
}

/**
 * getSheetView — the SheetView for one sheet. approved/locked (`frozen`) read
 * the approval snapshot (numbers never move after the boss signed), overlaid
 * with the row's live status fields; anything else is composed live.
 * `money` is only filled with `includeMoney` (the route passes isHr).
 */
export async function getSheetView(
  tenantId: string,
  sheetId: string,
  opts: { includeMoney: boolean; hourlyLayout?: boolean; layoutContext?: SheetLayoutContext; includeExpenses?: boolean },
): Promise<SheetView> {
  const sheet = await loadSheet(tenantId, sheetId)
  return sheetViewFromRow(tenantId, sheet, opts)
}

export async function sheetViewFromRow(
  tenantId: string,
  sheet: SheetRow,
  opts: { includeMoney: boolean; hourlyLayout?: boolean; layoutContext?: SheetLayoutContext; includeExpenses?: boolean },
): Promise<SheetView> {
  // 批次匯出（layoutContext）不需要畫面過濾，不多查。
  const personal = startSheetPersonal(tenantId, sheet, { ...opts, sparse: !opts.layoutContext })
  // 紙本下方「支出明細」：看得到金額的視圖一律帶；本人查自己的月表由路由指定（includeExpenses）。
  // 主管審核／會計（看不到金額）不帶。讀取失敗＝不帶（顯示「—」），不拖垮月表。
  const expensesP =
    (opts.includeExpenses ?? opts.includeMoney)
      ? early(() => loadStatementExpenses(tenantId, sheet.employee_id, sheet.period).catch(() => undefined))
      : null
  const view = await sheetViewFromRowBase(tenantId, sheet, opts, personal)
  // Excel 出勤統計表版型（SheetView.hourlyLayout）：2026-12-11 業主「時薪、月薪統一用時薪版」→ 不分薪資制度、不分角色一律帶
  //（後台、員工端、會計、匯出同一份，驗收 2026-12-11 B #4）。薪資制度只在看得到金額時查（費率區第一列「時薪」或「本薪」），
  // 看不到金額的視圖（會計／主管）不查、不帶任何跟薪資制度有關的訊號。opts.hourlyLayout 已無作用（保留相容）。
  const out = await withHourlyLayout(tenantId, sheet, view, opts.includeMoney, personal, opts.layoutContext)
  // 版型分流（2026-12-28 使用者：正職欄位照李瓊英紙本）：時薪／兼職用 1-8 欄位，正職月薪用紙本欄位。
  // 薪資制度只用來決定版型、不回傳 method 本身；查不到退回正職紙本版。
  // 看不到金額的角色（會計／主管／本人）不讀薪資結構：版型只看身分類別（兼職＝時薪版）。
  const method = !opts.includeMoney
    ? null
    : opts.layoutContext?.period === sheet.period
      ? (opts.layoutContext.methods?.get(sheet.employee_id) ?? null)
      : await (personal.method ?? early(() => loadPayMethodOf(tenantId, sheet.employee_id))).catch(() => null)
  const employmentType = personal.employmentType ? await personal.employmentType.catch(() => null) : null
  const layoutKind = isPartTimeType(employmentType) || method === "hourly" ? ("hourly" as const) : ("fulltime" as const)
  const companyTaxId = opts.includeMoney ? await loadDefaultCompanyTaxId(tenantId).catch(() => "") : null
  const expenseItems = expensesP ? await expensesP : undefined
  const withKind: SheetView = { ...out, layoutKind, companyTaxId: companyTaxId || null, ...(expenseItems ? { expenseItems } : {}) }
  if (!personal.employmentType) return withKind
  const sparse = await isSparseOf(personal.employmentType, personal.method).catch(() => false)
  return sparse ? { ...withKind, sparseDays: true } : withKind
}

/** 時薪／兼職人員（畫面預設只列有紀錄的日子）。byMethod=false → 只看身分類別、不查薪資制度。 */
export async function isSparseDaysEmployee(tenantId: string, employeeId: string, byMethod: boolean): Promise<boolean> {
  return isSparseOf(
    early(() => loadEmploymentType(tenantId, employeeId)),
    byMethod ? early(() => loadPayMethodOf(tenantId, employeeId)) : null,
  )
}

/** 兼職身分優先；不是兼職才看薪資制度（method=null＝不看）。 */
async function isSparseOf(employmentType: Promise<string | null | undefined>, method: SheetPersonal["method"]): Promise<boolean> {
  if (isPartTimeType(await employmentType)) return true
  return method ? (await method) === "hourly" : false
}

/**
 * 批次組多張月表（全員匯出）時一次讀好的版型資料，避免逐張查規則／時區／薪資制度（驗收 2026-12-11 nit：N+1）。
 * 只適用同一個月份；methods 只在看得到金額時才讀。
 */
export interface SheetLayoutContext {
  period: string
  rules: RuleConfig
  tz: string
  methods?: Map<string, string | null>
  /** 員工個人開關（個人加班最低門檻 → 備註的加班認定文字）；沒帶＝照公司規則。 */
  features?: Map<string, EmployeeFeatures>
  /** 以下由 loadSheetExportContext 整批讀好（只含還沒凍結的月表）；沒有的那張照舊逐張讀。 */
  /** 月表 id → 每日列。 */
  days?: Map<string, SheetDayRow[]>
  /** 員工 id → 當月出勤列。 */
  attendanceRows?: Map<string, AttendanceDayRow[]>
  leaveNames?: Map<string, string>
  /** 員工 id → 薪資輸入（看得到金額時才讀）。 */
  payrollInputs?: Map<string, EmployeePayrollInputs>
}

/** 薪資輸入一次讀幾個人：報銷、預支等查詢沒有分頁，人數要壓在 PostgREST 單次 1000 列以內。 */
const INPUTS_BATCH = 20

/**
 * 全員匯出：版型資料之外，再把每張「還沒凍結」的月表要用的每日列、出勤列、假別名稱、薪資輸入整批讀好。
 * 已核准／鎖定的月表讀快照，不需要這些。
 */
export async function loadSheetExportContext(
  tenantId: string,
  period: string,
  items: ReadonlyArray<Pick<SheetListItem, "id" | "employeeId" | "status">>,
  includeMoney: boolean,
): Promise<SheetLayoutContext> {
  const base = await loadSheetLayoutContext(tenantId, period, [...new Set(items.map((i) => i.employeeId))], includeMoney)
  const live = items.filter((i) => !isFrozenStatus(i.status))
  if (live.length === 0) return base
  const empIds = [...new Set(live.map((i) => i.employeeId))]
  const daysP = early(() => loadDaysOfSheets(tenantId, live.map((i) => i.id)))
  const attendanceP = early(() => loadAttendanceRowsOf(tenantId, empIds, period))
  const leaveNamesP = early(() => loadLeaveNames(tenantId))
  const payrollInputs = new Map<string, EmployeePayrollInputs>()
  if (includeMoney) {
    for (const ids of chunk(empIds, INPUTS_BATCH)) {
      const batch = await loadPayrollInputs(tenantId, period, ids)
      for (const id of ids) payrollInputs.set(id, employeePayrollInputsOf(batch, id, period))
    }
  }
  return {
    ...base,
    days: await daysP,
    attendanceRows: await attendanceP,
    leaveNames: await leaveNamesP,
    ...(includeMoney ? { payrollInputs } : {}),
  }
}

export async function loadSheetLayoutContext(
  tenantId: string,
  period: string,
  employeeIds: string[],
  includeMoney: boolean,
): Promise<SheetLayoutContext> {
  const rulesP = early(() => loadRuleConfigFor(tenantId, period))
  const tzP = early(() => getTenantTimezone(tenantId))
  const featuresP = employeeIds.length > 0 ? early(() => loadEmployeeFeaturesMap(tenantId, employeeIds).catch(() => undefined)) : undefined
  const methodsP =
    includeMoney && employeeIds.length > 0
      ? early(() => supabaseAdmin.from("salary_structures").select("employee_id, method").eq("tenant_id", tenantId).in("employee_id", employeeIds))
      : null
  const rules = (await rulesP).rules
  const tz = await tzP
  const features = await featuresP
  if (!methodsP) return { period, rules, tz, features }
  const { data, error } = await methodsP
  if (error) throw new Error(error.message)
  const methods = new Map<string, string | null>()
  for (const r of (data ?? []) as Array<{ employee_id: string; method: string | null }>) methods.set(r.employee_id, r.method)
  return { period, rules, tz, methods, features }
}

/** 時薪版型用：規則「未核准不計入」排除的分鐘不可落回「1-8」欄（同 excludeUnapprovedOvertime）。 */
function payableDaysOf(days: SheetDayView[]): SheetDayView[] {
  return days.map((d) =>
    d.overtime.unapprovedExcluded ? { ...d, workedMinutes: Math.max(0, d.workedMinutes - d.overtime.unapprovedExcluded) } : d,
  )
}

async function withHourlyLayout(
  tenantId: string,
  sheet: SheetRow,
  view: SheetView,
  includeMoney: boolean,
  personal: SheetPersonal,
  ctx?: SheetLayoutContext,
): Promise<SheetView> {
  try {
    if (ctx && ctx.period === sheet.period) {
      const method = includeMoney ? ((ctx.methods?.get(sheet.employee_id) ?? null) || ctx.rules.payroll.method) : undefined
      const features = ctx.features?.get(sheet.employee_id)
      return { ...view, hourlyLayout: hourlyLayoutOf(payableDaysOf(view.days), rulesForEmployee(features, ctx.rules), ctx.tz, method, features) }
    }
    const tzP = early(() => getTenantTimezone(tenantId))
    const rules = (await loadRuleConfigFor(tenantId, sheet.period)).rules
    // 沒有薪資結構 → rules.payroll.method（與 settlement loadHourlyEmployeeIds 同口徑）。
    const method = includeMoney ? ((await (personal.method ?? loadPayMethodOf(tenantId, sheet.employee_id))) ?? rules.payroll.method) : undefined
    const tz = await tzP
    // 個人加班最低門檻（備註文字）與凌晨加班至少 2 倍（凌晨移出 9-10／11-12）：讀不到＝照公司規則，不拖垮版型。
    const features = await personal.features
    return { ...view, hourlyLayout: hourlyLayoutOf(payableDaysOf(view.days), rulesForEmployee(features, rules), tz, method, features) }
  } catch (err) {
    logger.warn({ err, tenantId, sheetId: sheet.id }, "attendance-sheets: hourly layout unavailable")
    return view
  }
}

async function sheetViewFromRowBase(
  tenantId: string,
  sheet: SheetRow,
  opts: { includeMoney: boolean; layoutContext?: SheetLayoutContext },
  personal: SheetPersonal,
): Promise<SheetView> {
  if (isFrozenStatus(sheet.status) && sheet.snapshot && Array.isArray(sheet.snapshot.days)) {
    const snap = sheet.snapshot
    // 快照數字不動；只把舊欄名（≤2h／3-8h／9-12h）換成新格式，並補上表頭說明（依該月份的規則；讀不到就不帶）。
    let columnNotes = snap.totals.columnNotes
    if (!columnNotes) {
      try {
        columnNotes = sheetColumnNotes((await loadRuleConfigFor(tenantId, sheet.period)).rules)
      } catch (err) {
        logger.warn({ err, tenantId, sheetId: sheet.id }, "attendance-sheets: column notes for snapshot unavailable")
      }
    }
    const totals = {
      ...snap.totals,
      ...(snap.totals.otTierLabels ? { otTierLabels: modernizeOtTierLabels(snap.totals.otTierLabels) } : {}),
      ...(columnNotes ? { columnNotes } : {}),
    }
    return {
      id: sheet.id,
      employeeId: sheet.employee_id,
      employeeName: snap.employeeName,
      employeeNo: snap.employeeNo ?? null,
      hireDate: snap.hireDate ?? null,
      department: snap.department ?? null,
      title: snap.title ?? null,
      period: sheet.period,
      ...liveHeader(sheet),
      managerName: snap.managerName ?? null,
      days: snap.days,
      monthAnomalies: snap.monthAnomalies ?? [],
      totals,
      money: opts.includeMoney ? (snap.money ?? null) : null,
      anomalyCount: snap.anomalyCount ?? countAnomalies(snap.days, snap.monthAnomalies ?? []),
    }
  }
  const { view } = await composeLiveView(tenantId, sheet, opts, personal, opts.layoutContext)
  return view
}

// ─────────────────────────────────────────────────────────────────────────────
// listSheets
// ─────────────────────────────────────────────────────────────────────────────

export interface SheetListItem {
  id: string
  employeeId: string
  employeeName: string
  employeeNo: string | null
  department: string | null
  deptId: string | null
  period: string
  status: SheetStatus
  managerEmpId: string | null
  anomalyCount: { error: number; warn: number; info: number }
  otTotalMinutes: number
  overtimeMonthlyAlert: SheetTotals["overtimeMonthlyAlert"]
  submittedAt: string | null
  approvedAt: string | null
  computedAt: string | null
}

export interface ListFilter {
  period: string
  status?: SheetStatus
  deptId?: string
  /** true → only sheets with ≥1 anomaly (error or warn). */
  anomaly?: boolean
  /** Restrict to these employees (scope guard for non-HR callers). */
  employeeIds?: string[]
}

interface ListDayRow {
  sheet_id: string
  work_date: string
  day_type: string | null
  anomalies: SheetAnomaly[] | null
  overtime_minutes_computed: number | null
  overtime_minutes_override: number | null
}

/** 清單統計用的每日列：sheet_id 分批、每批分頁讀完。 */
async function loadListDays(tenantId: string, sheetIds: string[]): Promise<ListDayRow[]> {
  const pages = await Promise.all(
    chunk(sheetIds, 200).map(async (ids) => {
      const res = await fetchAllPages<ListDayRow>(
        (from, to) =>
          supabaseAdmin
            .from("attendance_sheet_days")
            .select("id, sheet_id, work_date, day_type, anomalies, overtime_minutes_computed, overtime_minutes_override")
            .eq("tenant_id", tenantId)
            .in("sheet_id", ids)
            .order("id", { ascending: true })
            .range(from, to),
        "listSheets (days)",
      )
      if (res.error) throw wrapDbError("listSheets (days)", res.error)
      return res.data
    }),
  )
  return pages.flat()
}

export async function listSheets(tenantId: string, filter: ListFilter): Promise<SheetListItem[]> {
  if (!periodRe.test(filter.period)) throw new SheetError("invalid_period", 400)
  if (filter.employeeIds && filter.employeeIds.length === 0) return []
  // 2026-12：月表與每日列都分頁讀完。以前每日列沒分頁：超過約 32 人（×31 天 > 1000 列）就被 PostgREST 靜默截斷，
  // 後面員工的異常數與加班時數少算；employee_id／sheet_id 清單也分批，免得 URL 過長。
  const sheetPages = await Promise.all(
    (filter.employeeIds ? chunk(filter.employeeIds, 200) : [null]).map(async (ids) => {
      const res = await fetchAllPages<SheetListRow>((from, to) => {
        let query = supabaseAdmin
          .from("attendance_sheets")
          .select(SHEET_LIST_COLS)
          .eq("tenant_id", tenantId)
          .eq("period", filter.period)
        if (filter.status) query = query.eq("status", filter.status)
        if (ids) query = query.in("employee_id", ids)
        return query.order("id", { ascending: true }).range(from, to)
      }, "listSheets")
      if (res.error) throw wrapDbError("listSheets", res.error)
      return res.data
    }),
  )
  let sheets = sheetPages.flat()
  if (sheets.length === 0) return []

  // 員工資料、每日列、規則互不依賴 → 一起發出，照原順序 await。篩部門時要先知道員工部門才知道讀哪些月表的每日列。
  const rulesP = early(() => loadRuleConfigFor(tenantId, filter.period))
  const daysOf = (rows: SheetListRow[]) => early(() => loadListDays(tenantId, rows.map((s) => s.id)))
  const allDaysP = filter.deptId ? null : daysOf(sheets)
  const empInfo = await loadEmployeeInfo(tenantId, Array.from(new Set(sheets.map((s) => s.employee_id))))
  if (filter.deptId) sheets = sheets.filter((s) => empInfo.get(s.employee_id)?.deptId === filter.deptId)
  if (sheets.length === 0) return []

  const dayRows = await (allDaysP ?? daysOf(sheets))
  // 月加班警示門檻與月表同一來源（該月份規則）；讀不到就用預設 36／40／46，列表不因此失敗。
  let rules: RuleConfig | null = null
  try {
    rules = (await rulesP).rules
  } catch (err) {
    logger.warn({ err, tenantId, period: filter.period }, "attendance-sheets: alert thresholds unavailable for list")
  }
  const alertHours = rules ? resolveOvertimeMonthlyAlertHours(rules) : FALLBACK_MONTHLY_ALERT_HOURS
  const regularMinutes = Math.round((rules?.payroll.dailyRegularHours ?? 8) * 60)
  // 規則「未核准不計入」（預設關；關著不多查）：合計照明細同一套排除；警示不排除（合規看實際工時）。
  const excludeUnapproved = rules !== null && resolveOvertimeExcludeUnapproved(rules)
  const sheetById = new Map(sheets.map((s) => [s.id, s] as const))
  const unapproved = excludeUnapproved
    ? await loadUnapprovedOvertimeDates(tenantId, filter.period, sheets.filter((s) => !isFrozenStatus(s.status)).map((s) => s.employee_id))
    : null
  // ot＝加班合計；countable＝算進 36／40／46 小時的分鐘（與 buildTotals 同口徑：例假、國定假日、特休出勤只計 8 小時以外）。
  const agg = new Map<string, { error: number; warn: number; info: number; ot: number; countable: number }>()
  for (const d of dayRows) {
    let a = agg.get(d.sheet_id)
    if (!a) {
      a = { error: 0, warn: 0, info: 0, ot: 0, countable: 0 }
      agg.set(d.sheet_id, a)
    }
    const anomalies = Array.isArray(d.anomalies) ? d.anomalies : []
    for (const an of anomalies) a[an.severity] += 1
    const excluded = d.overtime_minutes_override == null && unapproved?.get(sheetById.get(d.sheet_id)?.employee_id ?? "")?.has(d.work_date)
    const minutes = d.overtime_minutes_override ?? d.overtime_minutes_computed ?? 0
    if (!excluded) a.ot += minutes
    a.countable += monthlyOvertimeAlertMinutes(
      { dayType: asDayType(d.day_type), overtimeMinutes: minutes, ptoWork: anomalies.some((an) => an.code === "pto_work") },
      regularMinutes,
    )
  }
  const items: SheetListItem[] = sheets.map((s) => {
    const a = agg.get(s.id) ?? { error: 0, warn: 0, info: 0, ot: 0, countable: 0 }
    // 已核准／鎖定：明細看核准快照，列表也看同一份。
    const frozen = isFrozenStatus(s.status)
    const count = { error: a.error, warn: a.warn, info: a.info }
    for (const m of Array.isArray(s.month_anomalies) ? s.month_anomalies : []) count[m.severity] += 1
    const info = empInfo.get(s.employee_id)
    return {
      id: s.id,
      employeeId: s.employee_id,
      employeeName: info?.name ?? "",
      employeeNo: info?.empNo ?? null,
      department: info?.deptName ?? null,
      deptId: info?.deptId ?? null,
      period: s.period,
      status: s.status,
      managerEmpId: s.manager_emp_id,
      anomalyCount: count,
      otTotalMinutes: (frozen ? s.snapshot_ot_total : null) ?? a.ot,
      overtimeMonthlyAlert: (frozen ? s.snapshot_alert : null) ?? overtimeMonthlyAlert(a.countable, alertHours),
      submittedAt: s.submitted_at,
      approvedAt: s.approved_at,
      computedAt: s.computed_at,
    }
  })
  const filtered = filter.anomaly ? items.filter((i) => i.anomalyCount.error + i.anomalyCount.warn > 0) : items
  return filtered.sort((a, b) => a.employeeName.localeCompare(b.employeeName, "zh-Hant"))
}

// ─────────────────────────────────────────────────────────────────────────────
// Day PATCH
// ─────────────────────────────────────────────────────────────────────────────

export interface DayPatch {
  overtimeMinutesOverride?: number | null
  overrideReason?: string | null
  content?: string | null
  outingNote?: string | null
  projectId?: string | null
  note?: string | null
  anomalyAck?: string | null
  /**
   * 2026-10-17 晚餐勾選：月表手動設定當天「有用公司晚餐」（true／false），null＝清掉手動值、回到下班卡勾選。
   * 寫在 attendance_days.dinner_taken（不是月表列），寫完重新結算當天（加班分鐘會變）再重算月表。
   * 核准後（approved／locked）數字已凍結，不能改。
   */
  dinnerTaken?: boolean | null
}

/**
 * patchSheetDay — write the manual fields of one day. The caller has already
 * decided the actor may edit this sheet in its current status; here only the
 * frozen rule applies: on an approved sheet the override may not change
 * (numbers are signed), annotations may (and are mirrored into the snapshot).
 */
export async function patchSheetDay(tenantId: string, sheet: SheetRow, date: string, patch: DayPatch): Promise<SheetDayRow> {
  await assertPeriodOpen(tenantId, sheet.period)
  const { from, to } = monthRangeKeys(sheet.period)
  if (date < from || date > to) throw new SheetError("day_not_found", 404)
  const { data: existing, error: selErr } = await supabaseAdmin
    .from("attendance_sheet_days")
    .select(DAY_COLS)
    .eq("tenant_id", tenantId)
    .eq("sheet_id", sheet.id)
    .eq("work_date", date)
    .maybeSingle()
  if (selErr) throw wrapDbError("patchSheetDay (select)", selErr)
  if (!existing) throw new SheetError("day_not_found", 404)
  const row = existing as unknown as SheetDayRow

  // 晚餐勾選：改的是結算輸入（attendance_days.dinner_taken），不是月表人工欄。
  const dinnerTouched = patch.dinnerTaken !== undefined
  if (dinnerTouched) {
    if (isFrozenStatus(sheet.status)) {
      throw new SheetError("sheet_not_editable", 409, { status: sheet.status, field: "dinnerTaken" })
    }
    if (!(await columnsExist("attendance_days", "dinner_taken"))) throw new SheetError("dinner_not_migrated", 503)
    const { data: adRows, error: adErr } = await supabaseAdmin
      .from("attendance_days")
      .update({ dinner_taken: patch.dinnerTaken })
      .eq("tenant_id", tenantId)
      .eq("employee_id", sheet.employee_id)
      .eq("work_date", date)
      .select("id")
    if (adErr) throw wrapDbError("patchSheetDay (dinner)", adErr)
    if (!adRows || adRows.length === 0) throw new SheetError("no_attendance_for_dinner", 409, { date })
  }

  const update: Record<string, unknown> = {}
  const overrideTouched = patch.overtimeMinutesOverride !== undefined
  if (overrideTouched) {
    if (isFrozenStatus(sheet.status) && (patch.overtimeMinutesOverride ?? null) !== (row.overtime_minutes_override ?? null)) {
      throw new SheetError("sheet_not_editable", 409, { status: sheet.status, field: "overtimeMinutesOverride" })
    }
    update.overtime_minutes_override = patch.overtimeMinutesOverride
    // 覆寫清空時理由一併清空（CHECK 允許），否則帶入呼叫端的理由。
    update.override_reason = patch.overtimeMinutesOverride == null ? null : (patch.overrideReason ?? row.override_reason)
  } else if (patch.overrideReason !== undefined) {
    update.override_reason = patch.overrideReason
  }
  if (patch.content !== undefined) update.content = patch.content
  if (patch.outingNote !== undefined) update.outing_note = patch.outingNote
  if (patch.projectId !== undefined) {
    // FK 只保證存在，不保證同租戶 → 這裡把關，不讓月表指到別家的專案。
    if (patch.projectId) {
      const { data: proj, error: projErr } = await supabaseAdmin
        .from("projects")
        .select("id")
        .eq("tenant_id", tenantId)
        .eq("id", patch.projectId)
        .is("deleted_at", null)
        .maybeSingle()
      if (projErr) throw new Error(`patchSheetDay (project): ${projErr.message}`)
      if (!proj) throw new SheetError("invalid_project", 400, { projectId: patch.projectId })
    }
    update.project_id = patch.projectId
  }
  if (patch.note !== undefined) update.note = patch.note
  if (patch.anomalyAck !== undefined) update.anomaly_ack = patch.anomalyAck
  if (Object.keys(update).length === 0 && !dinnerTouched) return row
  if (Object.keys(update).length === 0) {
    // 只改晚餐：重新結算當天（同一支 settleAttendance，讀到新的手動值）→ 重算月表的計算欄與異常。
    await settleAttendance({ tenantId, from: date, to: date, employeeId: sheet.employee_id })
    await refreshDerived(tenantId, sheet)
    return reloadDay(tenantId, row.id as string)
  }

  const { data: updated, error: updErr } = await supabaseAdmin
    .from("attendance_sheet_days")
    .update(update)
    .eq("tenant_id", tenantId)
    .eq("id", row.id as string)
    .select(DAY_COLS)
    .single()
  if (updErr || !updated) throw wrapDbError("patchSheetDay (update)", updErr ?? { message: "no row" })

  if (isFrozenStatus(sheet.status)) {
    // 凍結中：只把註記鏡射進快照，數字不動。
    if (sheet.snapshot && Array.isArray(sheet.snapshot.days)) {
      const days = sheet.snapshot.days.map((d) =>
        d.date === date
          ? {
              ...d,
              content: patch.content !== undefined ? patch.content : d.content,
              outingNote: patch.outingNote !== undefined ? patch.outingNote : d.outingNote,
              projectId: patch.projectId !== undefined ? patch.projectId : d.projectId,
              note: patch.note !== undefined ? patch.note : d.note,
              anomalyAck: patch.anomalyAck !== undefined ? patch.anomalyAck : d.anomalyAck,
            }
          : d,
      )
      const { error: snapErr } = await supabaseAdmin
        .from("attendance_sheets")
        .update({ snapshot: { ...sheet.snapshot, days } })
        .eq("tenant_id", tenantId)
        .eq("id", sheet.id)
      if (snapErr) throw wrapDbError("patchSheetDay (snapshot)", snapErr)
    }
    return updated as unknown as SheetDayRow
  }

  // 晚餐變動 → 當天重新結算（加班分鐘會變）；覆寫變動 → 分級與異常（含月加班門檻）要跟著變；註記變動不影響計算欄。
  if (dinnerTouched) await settleAttendance({ tenantId, from: date, to: date, employeeId: sheet.employee_id })
  if (dinnerTouched || (overrideTouched && (patch.overtimeMinutesOverride ?? null) !== (row.overtime_minutes_override ?? null))) {
    await refreshDerived(tenantId, sheet)
    return reloadDay(tenantId, row.id as string)
  }
  return updated as unknown as SheetDayRow
}

/**
 * PATCH day 回應用的加班分欄（2026-12-11）：與月表畫面（composeLiveView）同一套 sheetOvertimeTiers，
 * 帶計價基準說明。存檔的 ot_tier*_minutes 可能是本次修正前算的（舊草稿例假 8h/0/0），直接回會把前端
 * 正確的即時分欄蓋掉。已核准／鎖定 → 用快照裡那天的分欄（數字凍結，不即時重算）。
 * 讀不到規則或出勤列 → 退回存檔欄位（不讓 PATCH 因顯示用的查詢失敗）。
 */
export async function patchedDayOvertime(
  tenantId: string,
  sheet: SheetRow,
  row: SheetDayRow,
): Promise<SheetOvertimeTiers & { fromStored?: true }> {
  // fromStored：退回存檔欄位（算不出即時值）→ 路由不回 otPricing，前端保留畫面上原本的計價說明。
  const stored: SheetOvertimeTiers & { fromStored: true } = {
    tier1: row.ot_tier1_minutes ?? 0,
    tier2: row.ot_tier2_minutes ?? 0,
    tier3: row.ot_tier3_minutes ?? 0,
    fromStored: true,
  }
  if (isFrozenStatus(sheet.status)) {
    const snapDay = Array.isArray(sheet.snapshot?.days) ? sheet.snapshot.days.find((d) => d.date === row.work_date) : undefined
    if (!snapDay) return stored
    const ot = snapDay.overtime
    return { tier1: ot.tier1, tier2: ot.tier2, tier3: ot.tier3, ...(ot.pricing ? { pricing: ot.pricing } : {}) }
  }
  try {
    const [ruleConfig, attendance] = await Promise.all([
      loadRuleConfigFor(tenantId, sheet.period),
      loadAttendanceRowForDay(tenantId, sheet.employee_id, row.work_date),
    ])
    return sheetOvertimeTiers(effectiveOvertime(row), asDayType(row.day_type), ruleConfig.rules, attendance)
  } catch (err) {
    logger.warn({ err, tenantId, sheetId: sheet.id, date: row.work_date }, "attendance-sheets: live tiers for PATCH unavailable")
    return stored
  }
}

async function loadAttendanceRowForDay(tenantId: string, employeeId: string, date: string): Promise<AttendanceDayRow | undefined> {
  const load = (cols: string) =>
    supabaseAdmin
      .from("attendance_days")
      .select(cols)
      .eq("tenant_id", tenantId)
      .eq("employee_id", employeeId)
      .eq("work_date", date)
      .maybeSingle()
  const P0 = "employee_id, work_date, worked_minutes, late_minutes, overtime_minutes, night_minutes, day_type, anomaly, leave_minutes, leave_breakdown, outing_minutes, early_leave_minutes"
  const BASE = "employee_id, work_date, worked_minutes, late_minutes, overtime_minutes, night_minutes, day_type, anomaly"
  let res = await load(P0)
  if (res.error && isMissingColumnError(res.error)) res = await load(BASE)
  if (res.error) throw new Error(`attendance-sheets (attendance_days day): ${res.error.message}`)
  return (res.data ?? undefined) as unknown as AttendanceDayRow | undefined
}

async function reloadDay(tenantId: string, dayId: string): Promise<SheetDayRow> {
  const { data: fresh, error: freshErr } = await supabaseAdmin
    .from("attendance_sheet_days")
    .select(DAY_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", dayId)
    .single()
  if (freshErr || !fresh) throw wrapDbError("patchSheetDay (reload)", freshErr ?? { message: "no row" })
  return fresh as unknown as SheetDayRow
}

// ─────────────────────────────────────────────────────────────────────────────
// Transitions
// ─────────────────────────────────────────────────────────────────────────────

export function canTransition(from: SheetStatus, to: SheetStatus): boolean {
  return (SHEET_TRANSITIONS[from] ?? []).includes(to)
}

function assertTransition(sheet: SheetRow, to: SheetStatus): void {
  if (sheet.status === "locked") throw new SheetError("locked", 409, { status: sheet.status })
  if (!canTransition(sheet.status, to)) {
    throw new SheetError("invalid_transition", 409, { from: sheet.status, to })
  }
}

/** Optimistic-lock update: fails with version_conflict when someone moved the sheet meanwhile. */
async function transition(tenantId: string, sheet: SheetRow, patch: Record<string, unknown>): Promise<SheetRow> {
  const { data, error } = await supabaseAdmin
    .from("attendance_sheets")
    .update({ ...patch, version: sheet.version + 1 })
    .eq("tenant_id", tenantId)
    .eq("id", sheet.id)
    .eq("version", sheet.version)
    .select(SHEET_COLS)
    .maybeSingle()
  if (error) throw wrapDbError("attendance-sheets (transition)", error)
  if (!data) throw new SheetError("version_conflict", 409)
  return data as unknown as SheetRow
}

async function hrAdminIds(tenantId: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("role", "hr_admin")
    .eq("status", "active")
  if (error) throw new Error(`attendance-sheets (hr admins): ${error.message}`)
  return (data ?? []).map((r) => r.id as string)
}

/**
 * 收件角色（寄信連結用，@hr/rules notificationLink）：送審給主管 → ESS 月表頁；主管審完／另行給付提醒給 HR → 後台月表；
 * 其餘（核准、退回、重新開放、鎖定）給本人 → ESS 月表頁。
 */
export function sheetRecipientRole(action: string): "manager" | "hr" | "employee" {
  if (action === "submitted") return "manager"
  if (action === "manager_reviewed" || action === "beyond_cap_settlement") return "hr"
  return "employee"
}

/** Enqueue an in-app 'attendance_sheet' notification per recipient; never fails the transition. */
async function notify(
  tenantId: string,
  recipients: string[],
  sheet: SheetRow,
  action: string,
  title: string,
  body: string,
): Promise<void> {
  const ids = Array.from(new Set(recipients.filter(Boolean)))
  if (ids.length === 0) return
  const rows = ids.map((employeeId) => ({
    tenant_id: tenantId,
    employee_id: employeeId,
    type: "attendance_sheet",
    title,
    body,
    channel: "inapp",
    status: "pending",
    payload: { sheetId: sheet.id, period: sheet.period, employeeId: sheet.employee_id, status: sheet.status, action, recipientRole: sheetRecipientRole(action) },
  }))
  const { error } = await supabaseAdmin.from("notifications").insert(rows)
  if (error) logger.warn({ err: error.message, sheetId: sheet.id, action }, "attendance-sheets: notification not queued")
}

async function employeeName(tenantId: string, employeeId: string): Promise<string> {
  const { data } = await supabaseAdmin.from("employees").select("name").eq("tenant_id", tenantId).eq("id", employeeId).maybeSingle()
  return (data?.name as string | undefined) ?? "同仁"
}

/**
 * submitSheet — draft/returned → submitted（有主管）或直接 manager_reviewed
 * （無主管）。送出前先重算（settle ＋ rebuild），然後依
 * `rules.payroll.requireAnomalyAck` 檢查：仍存在且 anomaly_ack 為空的 error
 * 級日異常 → 擋下（anomalies_unacknowledged，附清單）。月級 error 只提示
 * 不擋——月表上沒有月級 ack 欄，擋了就永遠送不出去。
 */
export async function submitSheet(tenantId: string, sheetId: string, actorEmpId: string): Promise<SheetRow> {
  let sheet = await loadSheet(tenantId, sheetId)
  await assertPeriodOpen(tenantId, sheet.period)
  assertTransition(sheet, "submitted")

  sheet = await recomputeSheet(tenantId, sheetId, { settle: true })
  // 用月表自己那個月的規則版本（C4 生效日），不是「今天」的：補送舊月份時，
  // 異常已讀關卡要看當月的設定。recomputeSheet 早就這樣做了，這裡是漏掉的呼叫點。
  const { rules } = await loadRuleConfigFor(tenantId, sheet.period)
  if (resolvePayrollGates(rules).requireAnomalyAck) {
    const days = await loadDays(tenantId, sheet.id)
    const unacked: Array<{ date: string; code: string; message: string }> = []
    for (const d of days) {
      const errors = (Array.isArray(d.anomalies) ? d.anomalies : []).filter((a) => a.severity === "error")
      if (errors.length === 0) continue
      if (d.anomaly_ack && d.anomaly_ack.trim().length > 0) continue
      for (const a of errors) unacked.push({ date: d.work_date, code: a.code, message: a.message })
    }
    if (unacked.length > 0) throw new SheetError("anomalies_unacknowledged", 400, { anomalies: unacked })
  }

  const managerEmpId = await managerOfEmployee(tenantId, sheet.employee_id)
  const now = new Date().toISOString()
  const name = await employeeName(tenantId, sheet.employee_id)
  // 人資（或會計）代送：通知寫明是誰代送，不可看起來像本人送出。
  const proxy = actorEmpId === sheet.employee_id ? null : await employeeName(tenantId, actorEmpId)
  if (managerEmpId) {
    const next = await transition(tenantId, sheet, {
      status: "submitted",
      manager_emp_id: managerEmpId,
      submitted_at: now,
      submitted_by: actorEmpId,
      returned_at: null,
      returned_by: null,
      return_reason: null,
    })
    await notify(tenantId, [managerEmpId], next, "submitted", `出勤月表待審（${sheet.period}）`, proxy ? `${name} 的 ${sheet.period} 出勤月表已由 ${proxy} 代送，請審核。` : `${name} 已送出 ${sheet.period} 出勤月表，請審核。`)
    return next
  }
  // 無主管：跳過主管關，直接進 HR 關。
  const next = await transition(tenantId, sheet, {
    status: "manager_reviewed",
    manager_emp_id: null,
    submitted_at: now,
    submitted_by: actorEmpId,
    manager_reviewed_at: now,
    manager_reviewed_by: null,
    returned_at: null,
    returned_by: null,
    return_reason: null,
  })
  await notify(tenantId, await hrAdminIds(tenantId), next, "manager_reviewed", `出勤月表待核准（${sheet.period}）`, `${name} 的 ${sheet.period} 出勤月表（無直屬主管）${proxy ? `已由 ${proxy} 代送` : "已送出"}，請 HR 核准。`)
  return next
}

export interface UnacknowledgedAnomaly {
  employeeId: string
  sheetId: string
  date: string
  code: string
  message: string
}

/**
 * 薪資執行前閘門（2026-10-17）：某期月表上「error 級、沒填說明（anomaly_ack）」的日級異常，與 submitSheet 的
 * requireAnomalyAck 是同一條規則（呼叫端先看 resolvePayrollGates(rules).requireAnomalyAck）。涵蓋所有日級
 * error，含一例一休合規碼（seven_day_rule、regular_leave_work、daily_over_12h、monthly_ot_over_46h）。
 * 月級 error 沒有說明欄，與送出關卡一樣不擋。讀 attendance_sheet_days 的現況（核准後的人工註記會鏡射回這裡）；
 * 沒有月表的員工查不到（requireApprovedSheet 才擋得住「沒月表」）。月表表未遷移 → 空陣列。
 */
export async function unacknowledgedErrorsForPeriod(
  tenantId: string,
  period: string,
  employeeIds: string[],
): Promise<UnacknowledgedAnomaly[]> {
  if (employeeIds.length === 0) return []
  const { data: sheets, error: sheetErr } = await supabaseAdmin
    .from("attendance_sheets")
    .select("id, employee_id")
    .eq("tenant_id", tenantId)
    .eq("period", period)
    .in("employee_id", employeeIds)
  if (sheetErr) {
    if (isMissingTableError(sheetErr)) return []
    throw wrapDbError("unacknowledgedErrorsForPeriod (sheets)", sheetErr)
  }
  const empBySheet = new Map(((sheets ?? []) as Array<{ id: string; employee_id: string }>).map((r) => [r.id, r.employee_id] as const))
  if (empBySheet.size === 0) return []
  // 2026-10-27：分頁讀全（45 人×31 天就超過 PostgREST 1000 列上限，截斷會讓薪資閘門漏擋未說明的異常）。
  const sheetIds = Array.from(empBySheet.keys())
  const days: unknown[] = []
  for (const ids of chunk(sheetIds)) {
    const res = await fetchAllPages(
      (from, to) =>
        supabaseAdmin
          .from("attendance_sheet_days")
          .select("id, sheet_id, work_date, anomalies, anomaly_ack")
          .eq("tenant_id", tenantId)
          .in("sheet_id", ids)
          .order("work_date", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to),
      "unacknowledgedErrorsForPeriod (days)",
    )
    if (res.error) throw wrapDbError("unacknowledgedErrorsForPeriod (days)", res.error)
    days.push(...res.data)
  }
  const out: UnacknowledgedAnomaly[] = []
  for (const d of (days ?? []) as Array<{ sheet_id: string; work_date: string; anomalies: SheetAnomaly[] | null; anomaly_ack: string | null }>) {
    if (d.anomaly_ack && d.anomaly_ack.trim().length > 0) continue
    for (const a of Array.isArray(d.anomalies) ? d.anomalies : []) {
      if (a.severity !== "error") continue
      out.push({ employeeId: empBySheet.get(d.sheet_id) as string, sheetId: d.sheet_id, date: d.work_date, code: a.code, message: a.message })
    }
  }
  return out
}

/** reviewSheet — submitted → manager_reviewed（approve）或 returned（return）。 */
export async function reviewSheet(
  tenantId: string,
  sheetId: string,
  actorEmpId: string,
  decision: "approve" | "return",
  comment?: string,
): Promise<SheetRow> {
  const sheet = await loadSheet(tenantId, sheetId)
  await assertPeriodOpen(tenantId, sheet.period)
  if (decision === "return") return returnSheet(tenantId, sheetId, actorEmpId, comment ?? "主管退回")
  assertTransition(sheet, "manager_reviewed")
  const next = await transition(tenantId, sheet, {
    status: "manager_reviewed",
    manager_reviewed_at: new Date().toISOString(),
    manager_reviewed_by: actorEmpId,
  })
  const name = await employeeName(tenantId, sheet.employee_id)
  await notify(tenantId, await hrAdminIds(tenantId), next, "manager_reviewed", `出勤月表待核准（${sheet.period}）`, `${name} 的 ${sheet.period} 出勤月表主管已審核，請 HR 核准。`)
  return next
}

/**
 * appendSheetSnapshot — 把本次核准凍結的 snapshot 追加進 attendance_sheet_snapshots
 * （C3 月表快照歷史；seq＝該表既有最大＋1，unique(tenant, sheet, seq)）。
 * `attendance_sheets.snapshot` 只留最新一份、return／reopen 會清掉；這裡是不可
 * 覆蓋也不可刪（sql/0033 no_hard_delete）的歷史序列，每次核准都多一列。
 *
 * 失敗不回滾核准：核准已經 commit，這時丟 500 只會讓 HR 看到「錯誤」卻發現
 * 表已核准、重按又 invalid_transition。改記 error log 讓人追；表未遷移的環境
 * （0044 未套）只警告一次。seq 撞 unique（同表同時核准，理論上被 version
 * 樂觀鎖擋掉）就重讀 max 再試，最多三次。
 */
async function appendSheetSnapshot(
  tenantId: string,
  sheet: SheetRow,
  snapshot: SheetSnapshot,
  actorEmpId: string,
  reason: string,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { data: last, error: seqErr } = await supabaseAdmin
      .from("attendance_sheet_snapshots")
      .select("seq")
      .eq("tenant_id", tenantId)
      .eq("sheet_id", sheet.id)
      .order("seq", { ascending: false })
      .limit(1)
      .maybeSingle()
    if (seqErr) {
      if (isMissingTableError(seqErr)) {
        warnSchemaGapOnce("attendance_sheet_snapshots", seqErr)
        return
      }
      logger.error({ err: seqErr.message, sheetId: sheet.id }, "attendance-sheets: snapshot history seq lookup failed")
      return
    }
    const seq = ((last?.seq as number | undefined) ?? 0) + 1
    const { error } = await supabaseAdmin.from("attendance_sheet_snapshots").insert({
      tenant_id: tenantId,
      sheet_id: sheet.id,
      employee_id: sheet.employee_id,
      period: sheet.period,
      seq,
      snapshot,
      rule_config_version: snapshot.ruleConfigVersion,
      taken_at: snapshot.snapshotAt,
      taken_by_emp_id: actorEmpId,
      reason,
    })
    if (!error) return
    if (error.code === "23505") continue
    logger.error({ err: error.message, sheetId: sheet.id, seq }, "attendance-sheets: snapshot history insert failed")
    return
  }
  logger.error({ sheetId: sheet.id }, "attendance-sheets: snapshot history seq kept colliding, gave up")
}

/**
 * M1：月表核准時把「超過月加班上限」的分鐘寫進 overtime_settlements（另行給付帳）。
 *
 *   規則 `overtime.beyondCap='warn'`  → 只警示，不建帳（既有列也不動）。
 *   無列          → insert 一列 draft（source='beyond_cap'，每人每月至多一列），amount 自動算（見
 *                   beyondCapSettlementAmount；缺薪資資料 → amount 留空、備註與回傳 warnings 提示）。
 *   已有 draft    → 分鐘變了才更新分鐘＋重算 amount（reopen 重算後再核准會走到這裡）；分鐘沒變就不動，
 *                   HR 手動改過的金額保留。
 *   已有 paid     → **不動**（DB trigger 也擋），只記 warn log ＋ audit，讓 HR 知道
 *                   重算後的分鐘與已付的不同，要自己開一列 manual 補差額。
 *
 * 永不讓核准失敗：表還沒遷移（overtime_settlements 不存在）或寫入出錯都只記錄。
 * 回傳要給呼叫端（核准回應）的提示。
 */
async function upsertBeyondCapSettlement(
  tenantId: string,
  sheet: SheetRow,
  totals: SheetTotals,
  actorEmpId: string,
  computed: BeyondCapAmount = { amount: null, reason: "missing_salary" },
): Promise<string[]> {
  const minutes = Math.max(0, Math.round(totals.overtimeBeyondCapMinutes ?? 0))
  const warnings: string[] = []
  const missingHint = () => {
    if (computed.amount === null) {
      warnings.push(`超過月加班上限另計 ${fmtHm(minutes)}：${BEYOND_CAP_MISSING_SALARY_HINT}，請到加班另行給付帳手動填金額`)
    }
  }
  const note =
    "月表核准自動產生（超過月加班上限，另行給付）" + (computed.amount === null ? `；${BEYOND_CAP_MISSING_SALARY_HINT}` : "")
  try {
    const { rules } = await loadRuleConfigFor(tenantId, sheet.period)
    if (resolveOvertimeBeyondCap(rules) !== "settle_separately") return warnings

    // sql/0213：系統金額寫 calculated_amount，人資手改的 override_amount 不動；欄位還沒套用就照舊只寫 amount。
    const split = await overtimeSettlementsHaveOverride()
    const { data: found, error: selErr } = await supabaseAdmin
      .from("overtime_settlements")
      .select((split ? "id, status, minutes, calculated_amount, override_amount" : "id, status, minutes") as "id, status, minutes")
      .eq("tenant_id", tenantId)
      .eq("employee_id", sheet.employee_id)
      .eq("period", sheet.period)
      .eq("source", "beyond_cap")
      .maybeSingle()
    if (selErr) {
      if (isMissingTableError(selErr)) {
        warnSchemaGapOnce("overtime_settlements", selErr)
        return warnings
      }
      throw new Error(selErr.message)
    }

    const existing = found as { id: string; status: string; minutes: number; calculated_amount?: unknown; override_amount?: unknown } | null
    if (!existing) {
      if (minutes <= 0) return warnings
      const { error } = await supabaseAdmin.from("overtime_settlements").insert({
        tenant_id: tenantId,
        employee_id: sheet.employee_id,
        period: sheet.period,
        source: "beyond_cap",
        minutes,
        amount: computed.amount,
        ...(split ? { calculated_amount: computed.amount } : {}),
        status: "draft",
        sheet_id: sheet.id,
        created_by_emp_id: actorEmpId,
        note,
      })
      if (error) throw new Error(error.message)
      missingHint()
      return warnings
    }

    if ((existing.status as string) === "paid") {
      if ((existing.minutes as number) !== minutes) {
        logger.warn(
          { sheetId: sheet.id, period: sheet.period, paidMinutes: existing.minutes, recomputedMinutes: minutes },
          "attendance-sheets: 超額另計已付款，重算後分鐘不同，未覆蓋",
        )
        await writeAuditLog({
          tenantId,
          tableName: "overtime_settlements",
          recordId: existing.id as string,
          action: "UPDATE",
          oldRow: { minutes: existing.minutes, status: "paid" },
          newRow: { recomputedMinutes: minutes, recomputedAmount: computed.amount, applied: false },
          actorEmpId,
          context: "月表重新核准：超額另計已付款，分鐘未覆蓋（請另開 manual 列補差額）",
        })
        warnings.push(`超過月加班上限另計已付款，重算後為 ${fmtHm(minutes)}（與已付不同），請另開一列補差額`)
      }
      return warnings
    }

    // 手改金額是針對「當時的系統金額」改的：重新核准後系統金額沒變才帶回；變了（超額時數或算法變了）或已無超額就不套用、清掉。
    const next = reapprovedAmounts(minutes, computed.amount, split ? existing : {})
    // 分鐘沒變就不動——除非還掛著一筆已經不適用的手改（例：重開後重新核准已無超額），那要清掉。
    if ((existing.minutes as number) === minutes && next.dropped === null) return warnings
    const { error } = await supabaseAdmin
      .from("overtime_settlements")
      .update(
        split
          ? {
              minutes,
              amount: next.amount,
              calculated_amount: next.calculated,
              ...(next.dropped !== null ? { override_amount: null, override_reason: null, overridden_by_emp_id: null, overridden_at: null } : {}),
              sheet_id: sheet.id,
              ...(minutes > 0 ? { note } : {}),
            }
          : { minutes, amount: next.calculated, sheet_id: sheet.id, note },
      )
      .eq("tenant_id", tenantId)
      .eq("id", existing.id as string)
    if (error) throw new Error(error.message)
    if (next.dropped !== null) {
      const amountText = next.dropped.toLocaleString("zh-TW", { maximumFractionDigits: 2 })
      warnings.push(
        next.reason === "no_beyond_cap"
          ? `超過月加班上限另計：原本手改的 ${amountText} 元沒有套用，因為重新核准後已經沒有超額時數，請重新確認`
          : `超過月加班上限另計：原本手改的 ${amountText} 元沒有套用，因為超額時數變了，請重新確認`,
      )
      await writeAuditLog({
        tenantId,
        tableName: "overtime_settlements",
        recordId: existing.id,
        action: "UPDATE",
        oldRow: { calculated_amount: existing.calculated_amount ?? null, override_amount: next.dropped },
        newRow: { minutes, amount: next.amount, calculated_amount: next.calculated, override_amount: null },
        actorEmpId,
        context: `月表重新核准（${sheet.period}）：系統金額與手改當時不同，手改金額未套用`,
      })
    } else if (next.keepOverride) warnings.push(`超過月加班上限另計：系統金額沒有變，人資手改的金額已保留，請到加班另行給付帳核對`)
    if (minutes > 0) missingHint()
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : err, sheetId: sheet.id, period: sheet.period },
      "attendance-sheets: 超額另計寫入失敗（核准不回滾）",
    )
  }
  return warnings
}

// 作廢註記常數與「作廢草稿」判斷搬到 overtime-void.ts 共用（boss-summary／group-overview 也要用）；這裡 re-export 維持舊匯入點。
export { BEYOND_CAP_VOID_NOTE }

/**
 * 月表從 approved 退回／重開時，該員該期 source='beyond_cap' 的另計表（2026-10-17 驗收修正 N1：避免重複給付）：
 *   • draft → minutes、amount 清成 0，note 註記 BEYOND_CAP_VOID_NOTE（不刪列：DB 禁硬刪、也留稽核軌跡）。
 *     月表重開後薪資會改讀 attendance_days 全額，另計表若還留著分鐘就是兩邊都付。重新核准時分鐘不同 → 重算。
 *   • paid → 不動（DB trigger 也擋），回傳警示：已另行付款的超額，重新核准前薪資若照全額算就會重複給付。
 * 永不讓退回／重開失敗：表不存在或寫入出錯只記 log。回傳要給 HR 的提示。
 * sql/0213 之後：作廢只把最終金額 amount 歸 0；calculated_amount（手改當時的系統金額）與 override_amount、override_reason
 * 都留著，重新核准時 upsertBeyondCapSettlement 拿來比：系統金額沒變才帶回手改，變了或已無超額就清掉並提醒。
 */
async function voidBeyondCapSettlement(tenantId: string, sheet: SheetRow, actorEmpId: string): Promise<string[]> {
  const warnings: string[] = []
  try {
    const { data, error } = await supabaseAdmin
      .from("overtime_settlements")
      .select("id, status, minutes, amount")
      .eq("tenant_id", tenantId)
      .eq("employee_id", sheet.employee_id)
      .eq("period", sheet.period)
      .eq("source", "beyond_cap")
    if (error) {
      if (isMissingTableError(error)) {
        warnSchemaGapOnce("overtime_settlements", error)
        return warnings
      }
      throw new Error(error.message)
    }
    for (const row of (data ?? []) as Array<{ id: string; status: string; minutes: number; amount: number | string | null }>) {
      if (row.status === "paid") {
        warnings.push(
          `本月超過加班上限的 ${fmtHm(row.minutes)} 已另行付款；重新核准前若照未核准月表跑薪資會重複給付（薪資執行會擋），請重新核准月表`,
        )
        continue
      }
      if (row.status !== "draft" || ((row.minutes ?? 0) === 0 && Number(row.amount ?? 0) === 0)) continue
      const { error: upErr } = await supabaseAdmin
        .from("overtime_settlements")
        .update({ minutes: 0, amount: 0, note: BEYOND_CAP_VOID_NOTE })
        .eq("tenant_id", tenantId)
        .eq("id", row.id)
      if (upErr) throw new Error(upErr.message)
      await writeAuditLog({
        tenantId,
        tableName: "overtime_settlements",
        recordId: row.id,
        action: "UPDATE",
        oldRow: { minutes: row.minutes, amount: row.amount, status: "draft" },
        newRow: { minutes: 0, amount: 0, status: "draft" },
        actorEmpId,
        context: `月表退回／重開（${sheet.period}）：超額另計草稿作廢，待重新核准後重算`,
      })
    }
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : err, sheetId: sheet.id, period: sheet.period },
      "attendance-sheets: 超額另計作廢失敗（退回／重開不回滾）",
    )
  }
  return warnings
}

/**
 * approveSheet — manager_reviewed → approved，並把完整 SheetView（含 money）＋
 * 規則版本＋薪資結構＋引擎用逐日資料寫進 snapshot。之後薪資結算讀快照。
 * 同時 append 一列 attendance_sheet_snapshots（reason 'approve'）留歷史。
 */
export async function approveSheet(
  tenantId: string,
  sheetId: string,
  actorEmpId: string,
): Promise<SheetRow & { warnings: string[] }> {
  const sheet = await loadSheet(tenantId, sheetId)
  await assertPeriodOpen(tenantId, sheet.period)
  assertTransition(sheet, "approved")
  const { view, payrollDays, payrollDaysUncapped, inputs } = await composeLiveView(tenantId, sheet, { includeMoney: true })
  const now = new Date().toISOString()
  const snapshot: SheetSnapshot = {
    ...view,
    status: "approved",
    approvedAt: now,
    frozen: true,
    snapshotVersion: 1,
    snapshotAt: now,
    ruleConfigVersion: sheet.rule_config_version ?? inputs?.ruleConfigVersion ?? null,
    salaryStructure: inputs?.salary ?? null,
    payrollDays,
  }
  const next = await transition(tenantId, sheet, {
    status: "approved",
    approved_at: now,
    approved_by: actorEmpId,
    snapshot,
  })
  await appendSheetSnapshot(tenantId, next, snapshot, actorEmpId, "approve")
  // M1：核准 = 數字定稿，超額分鐘這時才落成另行給付的帳。
  // 金額＝這些分鐘若留在薪資單上應付的加班費（beyondCapSettlementAmount）；缺薪資資料 → 留空並回傳提示。
  const amount: BeyondCapAmount =
    (view.totals.overtimeBeyondCapMinutes ?? 0) > 0
      ? beyondCapSettlementAmount(inputs, payrollDays, payrollDaysUncapped)
      : { amount: 0 }
  const warnings = await upsertBeyondCapSettlement(tenantId, next, view.totals, actorEmpId, amount)
  await notify(tenantId, [sheet.employee_id], next, "approved", `出勤月表已核准（${sheet.period}）`, `你的 ${sheet.period} 出勤月表已由 HR 核准。`)
  // 另計表的提示（缺薪資資料金額未計、已付款分鐘不同）通知核准的 HR 本人；核准回應也帶 warnings。
  if (warnings.length > 0) {
    const name = await employeeName(tenantId, sheet.employee_id)
    await notify(tenantId, [actorEmpId], next, "beyond_cap_settlement", `加班另行給付待處理（${name} ${sheet.period}）`, warnings.join("\n"))
  }
  return { ...next, warnings }
}

/**
 * returnSheet — submitted/manager_reviewed/approved → returned（清掉 sheets.snapshot；
 * attendance_sheet_snapshots 的歷史不動）；locked → 409 locked。
 */
export async function returnSheet(
  tenantId: string,
  sheetId: string,
  actorEmpId: string,
  reason: string,
): Promise<SheetRow & { warnings: string[] }> {
  const sheet = await loadSheet(tenantId, sheetId)
  await assertPeriodOpen(tenantId, sheet.period)
  assertTransition(sheet, "returned")
  const next = await transition(tenantId, sheet, {
    status: "returned",
    returned_at: new Date().toISOString(),
    returned_by: actorEmpId,
    return_reason: reason,
    snapshot: null,
    approved_at: null,
    approved_by: null,
  })
  await notify(tenantId, [sheet.employee_id], next, "returned", `出勤月表被退回（${sheet.period}）`, `你的 ${sheet.period} 出勤月表被退回：${reason}。請修正後重新送出。`)
  // 從 approved 退回 = 快照作廢、薪資改讀全額 → 超額另計草稿一併作廢（N1）。
  const warnings = sheet.status === "approved" ? await voidBeyondCapSettlement(tenantId, sheet, actorEmpId) : []
  if (warnings.length > 0) await notifyBeyondCapVoidWarnings(tenantId, actorEmpId, next, warnings)
  return { ...next, warnings }
}

/**
 * reopenSheet — approved → draft（HR 重新開放；清掉 sheets.snapshot，記 reopen_reason）。
 * attendance_sheet_snapshots 的歷史不動：再次核准會 append 下一個 seq。
 */
export async function reopenSheet(
  tenantId: string,
  sheetId: string,
  actorEmpId: string,
  reason: string,
): Promise<SheetRow & { warnings: string[] }> {
  const sheet = await loadSheet(tenantId, sheetId)
  await assertPeriodOpen(tenantId, sheet.period)
  assertTransition(sheet, "draft")
  const next = await transition(tenantId, sheet, {
    status: "draft",
    reopen_reason: reason,
    snapshot: null,
    approved_at: null,
    approved_by: null,
    manager_reviewed_at: null,
    manager_reviewed_by: null,
    submitted_at: null,
    submitted_by: null,
  })
  await notify(tenantId, [sheet.employee_id], next, "reopened", `出勤月表重新開放（${sheet.period}）`, `HR 已重新開放你的 ${sheet.period} 出勤月表（${reason}），請確認後重新送出。`)
  // 快照作廢、薪資改讀全額 → 超額另計草稿作廢（N1：避免薪資單與另計表兩邊都付）；已付款列警示 HR。
  const warnings = await voidBeyondCapSettlement(tenantId, sheet, actorEmpId)
  if (warnings.length > 0) await notifyBeyondCapVoidWarnings(tenantId, actorEmpId, next, warnings)
  return { ...next, warnings }
}

async function notifyBeyondCapVoidWarnings(tenantId: string, actorEmpId: string, sheet: SheetRow, warnings: string[]): Promise<void> {
  const name = await employeeName(tenantId, sheet.employee_id)
  await notify(tenantId, [actorEmpId], sheet, "beyond_cap_settlement", `加班另行給付需留意（${name} ${sheet.period}）`, warnings.join("\n"))
}

/** lockSheet — approved → locked（薪資定稿後呼叫）。 */
export async function lockSheet(tenantId: string, sheetId: string): Promise<SheetRow> {
  const sheet = await loadSheet(tenantId, sheetId)
  if (sheet.status === "locked") return sheet
  assertTransition(sheet, "locked")
  const next = await transition(tenantId, sheet, { status: "locked", locked_at: new Date().toISOString() })
  await notify(tenantId, [sheet.employee_id], next, "locked", `出勤月表已鎖定（${sheet.period}）`, `你的 ${sheet.period} 出勤月表已隨薪資定稿鎖定。`)
  return next
}

/** Convenience for payroll finalize: lock the approved sheet of (employee, period) if any. */
export async function lockApprovedSheetFor(tenantId: string, employeeId: string, period: string): Promise<SheetRow | null> {
  const sheet = await findSheet(tenantId, employeeId, period)
  if (!sheet || sheet.status !== "approved") return sheet
  return lockSheet(tenantId, sheet.id)
}

/**
 * unlockSheetsForPeriod — 重新開放已結算月份時，該月 locked 的月表全部轉回 approved（清掉 locked_at；
 * 核准當時凍結的 snapshot 與歷史原封不動），之後 HR 可依正常流程退回修改。冪等：沒有 locked 的就是 0。
 * 刻意**不**呼叫 assertPeriodOpen、也不通知員工（這是整月重新開放的連動，通知走 reopenPeriod 的老闆／HR 通知）。
 * 樂觀鎖衝突（有人同時動了那張月表）丟 version_conflict，呼叫端重打一次即可（已轉回的不會再動）。
 */
export async function unlockSheetsForPeriod(tenantId: string, period: string): Promise<number> {
  const { data, error } = await supabaseAdmin
    .from("attendance_sheets")
    .select(SHEET_COLS)
    .eq("tenant_id", tenantId)
    .eq("period", period)
    .eq("status", "locked")
  if (error) throw wrapDbError("unlockSheetsForPeriod (sheets)", error)
  const locked = (data ?? []) as unknown as SheetRow[]
  for (const sheet of locked) await transition(tenantId, sheet, { status: "approved", locked_at: null })
  return locked.length
}

/** 'YYYY-MM' of the month before `todayKey` (tenant clock). */
export function previousPeriod(today: DateKey): string {
  const [y, m] = today.split("-").map(Number)
  const py = m === 1 ? y - 1 : y
  const pm = m === 1 ? 12 : m - 1
  return `${py}-${String(pm).padStart(2, "0")}`
}

/** Exposed for unit tests. */
export const __internal = { buildDayRows, anomalyContextFor, upsertBeyondCapSettlement, loadMonthFacts }
