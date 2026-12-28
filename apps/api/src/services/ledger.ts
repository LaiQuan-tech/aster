import type { SupabaseClient } from "@supabase/supabase-js"
import { type RuleConfig } from "@hr/rules"
import { logger } from "../lib/logger.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { createHash } from "node:crypto"
import { addDaysKey, localDateKey, todayKey, zonedTimeToUtc } from "../lib/tz.js"
import { chunk, fetchAllPages, selectAllPages } from "../lib/select-all-pages.js"
import { allocateOtToWorkDates, compDayOf, compUsableByDate, loadWorkSpans, type CompDay, type WorkSpan } from "./ot-workdate.js"
import { isMissingColumnError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { isPeriodClosed } from "./period-lock.js"
import { enqueue } from "./notify.js"
import { writeAuditLogStrict } from "./audit.js"
import { attachPunchToLateReport, notifyLateReport, recordLateReport } from "./late-reports.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { loadRuleConfigFor } from "./payroll-inputs.js"
import { leaveBalancesHavePeriod } from "./annual-leave.js"
import { leaveYearForType } from "./leave-year.js"

/**
 * The fields of a leave_requests row the ledger effects need. Numerics arrive
 * from PostgREST as strings; `hours` may be null (estimate from the period).
 */
export interface ApprovedRequest {
  id: string
  employee_id: string
  kind: string
  leave_type_id: string | null
  hours: string | number | null
  start_at: string
  end_at: string
  /** OT 給付方式 the filer chose ('pay' | 'comp_time'); null/absent → rule config decides. */
  payout?: string | null
  /** 申請的預支金額（模組三第 2、3 條）；核准時據此建立 advances 一列。 */
  advance_requested?: string | number | null
  /** 多段日期（新增列）；fix_punch 若某段帶 `type` 則直接指定補卡種類。 */
  segments?: Array<Record<string, unknown>> | null
  reason?: string | null
}

/** Whole hours between two ISO timestamps (>= 0), used when a request omits an
 * explicit `hours`. Rounded to 2dp so a 90-minute span reads 1.5, not 1.49999. */
function hoursBetween(startAt: string, endAt: string): number {
  const ms = new Date(endAt).getTime() - new Date(startAt).getTime()
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.round((ms / 3_600_000) * 100) / 100
}

/** Resolve the effective hours for a request: explicit `hours` wins, else derive
 * from start/end, else 0. */
export function resolveHours(req: Pick<ApprovedRequest, "hours" | "start_at" | "end_at">): number {
  if (req.hours != null) {
    const n = Number(req.hours)
    if (Number.isFinite(n)) return n
  }
  return hoursBetween(req.start_at, req.end_at)
}

/**
 * Does this tenant convert the given overtime to comp-time? P2 simplifies the
 * OT request to weekday overtime: prefer the explicit 'weekday_ot' rule, but if
 * it is absent treat ANY compTime:true rule as the signal (so a tenant that only
 * configured comp-time on rest_day/holiday still accrues).
 */
function overtimeIsCompTime(rules: RuleConfig): boolean {
  const weekday = rules.overtime.rules.find((r) => r.when === "weekday_ot")
  if (weekday) return weekday.compTime === true
  return rules.overtime.rules.some((r) => r.compTime === true)
}

/** 特休出勤日不入補休時，核准當下寫的 0 小時標記列（讓結算對帳知道這張單歸它管，特休取消後補入）。 */
export const PTO_COMP_MARKER_NOTE = "特休出勤日加班：付現金、不轉補休（結算依特休狀態對帳）"
/** 已結算、但加班單時段沒有對到實際加班（2026-12-16 X1）時核准寫的 0 小時標記列（之後結算對帳依實際加班補入）。 */
export const NO_OT_COMP_MARKER_NOTE = "加班單時段沒有對到實際打卡加班：補休 0（結算依實際加班對帳）"

/**
 * 補休目標時數（核准入帳、結算對帳共用）：引擎實際能用掉的補休分鐘 ÷ 60（ot-workdate.compUsableByDate，與結算
 * flags.compTimeMinutes 同一支）。全部都還沒結算＝申請時數（不四捨五入）。
 */
function compTargetFrom(hours: number, usable: ReadonlyArray<[string, number]>, minutes: number): number {
  const sum = usable.reduce((acc, [, m]) => acc + m, 0)
  if (sum >= minutes) return Math.max(0, hours)
  return Math.round((sum / 60) * 100) / 100
}

/**
 * 核准當下這張加班單該入的補休時數（2026-12-15 驗收 N2、2026-12-16 X1）：與結算對帳同一口徑——
 *   • 依出勤日歸屬（ot-workdate.allocateOtToWorkDates：落在哪個出勤日的打卡段就歸哪天；跨夜段歸上班那天），
 *   • 已結算的出勤日：特休出勤日那段 0（付現：勞基法 §39，§32-1 補休不適用）；其他＝與當天加班段重疊的分鐘（不超過實際加班）；
 *   • 還沒結算的出勤日（沒打卡、或事前核准）→ 照申請時數先全額入帳，之後結算時 reconcilePtoWorkCompTime 修正。
 * 讀 attendance_days 失敗 → 照常全額入帳（不讓補休漏掉），之後結算對帳修正。
 * 回 { hours, ptoDay }：ptoDay＝有落在特休出勤日的部分（0 小時時標記列的說明用）。
 */
export async function otCompTargetHours(
  supabase: SupabaseClient,
  tenantId: string,
  req: Pick<ApprovedRequest, "employee_id" | "start_at" | "end_at"> & { id?: string },
  hours: number,
): Promise<{ hours: number; ptoDay: boolean }> {
  const tz = await getTenantTimezone(tenantId)
  const spans = await loadWorkSpans(supabase, tenantId, req.employee_id, req.start_at, req.end_at, tz)
  const minutes = Math.max(1, Math.round(hours * 60))
  const dates = allocateOtToWorkDates(req, minutes, spans, tz).map(([d]) => d)
  // W2：碰到今天（含）以後的出勤日＝還沒結算 → 先全額入帳，等那天結算後對帳（與 reconcilePtoWorkCompTime 同口徑）。
  const today = todayKey(tz)
  if (dates.some((d) => d >= today)) return { hours, ptoDay: false }
  const { data, error } = await fetchAllPages<{ work_date: string; overtime_minutes?: unknown; anomaly?: unknown }>(
    (rFrom, rTo) =>
      supabase
        .from("attendance_days")
        .select("work_date, overtime_minutes, anomaly")
        .eq("tenant_id", tenantId)
        .eq("employee_id", req.employee_id)
        .in("work_date", dates)
        .order("work_date", { ascending: true })
        .range(rFrom, rTo),
    "ledger otCompTargetHours (attendance_days)",
  ).catch((err: unknown) => ({ data: null, error: { message: String(err) } }))
  if (error || !data) {
    logger.warn({ err: error, tenantId, dates }, "ledger otCompTargetHours: attendance_days read failed, crediting as usual")
    return { hours, ptoDay: false }
  }
  const stored = new Map<string, CompDay>()
  for (const r of data) stored.set(r.work_date, compDayOf(r))
  if (stored.size === 0) return { hours, ptoDay: false } // 都還沒結算 → 先全額，結算對帳再修正
  // 已結算的日子（2026-12-16 Y3）：當場用打卡重算（與結算同一支 computeAttendanceRows，不寫入）——加班段、ptoWork、
  // 同一天多張單的分配（applyCompTimeFlags）都與之後的結算一致，不退回「整天加班分鐘」。這張單核准時已是 approved。
  try {
    const sorted = [...dates].sort()
    const { computeAttendanceRows } = await import("./settlement.js")
    const computed = await computeAttendanceRows({ tenantId, from: sorted[0]!, to: sorted[sorted.length - 1]!, employeeId: req.employee_id })
    const rowByDate = new Map<string, CompDay>()
    for (const r of computed.rows) {
      const key = `${String(r.employee_id)}|${String(r.work_date)}`
      const day = compDayOf(r)
      const w = computed.otWindowsByKey.get(key)
      rowByDate.set(String(r.work_date), w ? { ...day, otWindows: w.map(([a, b]): [number, number] => [new Date(a).getTime(), new Date(b).getTime()]) } : day)
    }
    const empty: CompDay = { ptoWork: false, overtimeMinutes: 0, otWindows: [] }
    const usable = compUsableByDate(req, minutes, computed.workSpansByEmp.get(req.employee_id) ?? spans, tz, (d) =>
      stored.has(d) ? (rowByDate.get(d) ?? empty) : undefined,
    )
    const takes = req.id ? computed.compTakesByRequest.get(req.id) : undefined
    if (takes) for (const entry of usable) if (stored.has(entry[0])) entry[1] = takes.get(entry[0]) ?? 0
    return { hours: compTargetFrom(hours, usable, minutes), ptoDay: [...rowByDate.values()].some((d) => d.ptoWork) }
  } catch (err) {
    logger.warn({ err, tenantId }, "ledger otCompTargetHours: recompute failed, using stored attendance")
    const usable = compUsableByDate(req, minutes, spans, tz, (d) => stored.get(d))
    return { hours: compTargetFrom(hours, usable, minutes), ptoDay: [...stored.values()].some((d) => d.ptoWork) }
  }
}

export interface CompReconcileWarning {
  employeeId: string
  date: string
  requestId: string
  /**
   * period_closed：該月已鎖定；payslip_finalized：該員工該月薪資單已定案（已發薪）；sheet_frozen：該員工該月月表已核准／鎖定
   * （薪資讀快照）——這三種都沒動帳。balance_negative：沖回後補休餘額為負（已動帳，requestId 空、deltaHours＝餘額）。
   * failed：對帳失敗（沒動帳）。
   */
  reason: "period_closed" | "payslip_finalized" | "sheet_frozen" | "balance_negative" | "failed" | "today_pending"
  /** 應調整的補休時數（正＝該補入、負＝該沖回）；balance_negative 時是沖回後的餘額。 */
  deltaHours: number
}

const WARNING_TEXT: Record<CompReconcileWarning["reason"], string> = {
  period_closed: "該月已鎖定",
  payslip_finalized: "該月薪資單已定案",
  sheet_frozen: "該月月表已核准／鎖定（薪資讀快照）",
  balance_negative: "沖回後補休餘額為負",
  failed: "補休帳對帳失敗",
  today_pending: "今日加班單尚未對帳",
}

/** 結算區間含今天、今天有選補休的加班單被跳過時的提示（2026-12-16；不發站內通知，只走 API 回應／畫面提示）。 */
export const TODAY_PENDING_TEXT = "今日加班單尚未對帳，請於次日後再定案薪資"

/** 給 HR 看的一句話（API 回應 warnings、通知內文共用）。 */
export function compTimeWarningText(w: CompReconcileWarning, nameOf?: (employeeId: string) => string): string {
  const who = w.employeeId ? (nameOf?.(w.employeeId) ?? "員工") : ""
  if (w.reason === "today_pending") return TODAY_PENDING_TEXT
  if (w.reason === "failed") return "特休出勤日補休帳對帳失敗，下次結算會再對帳；如持續發生請洽系統管理者"
  if (w.reason === "balance_negative") return `${who}特休出勤日補休沖回後，補休餘額為 ${w.deltaHours} 小時（負數），請確認是否已休掉、需另行處理`
  const verb = w.deltaHours < 0 ? `應沖回 ${-w.deltaHours}` : `應補入 ${w.deltaHours}`
  return `${who} ${w.date} 加班單特休出勤日補休${verb} 小時，但${WARNING_TEXT[w.reason]}，系統沒有動帳，請人工處理`
}

/** 這張加班單的「對帳列」固定 id（每張單只有一列，upsert 寫目標值；並發重算也只會覆寫同一列，不會重複沖回）。 */
export function reconcileRowId(tenantId: string, requestId: string): string {
  const h = createHash("sha256").update(`pto-comp-reconcile|${tenantId}|${requestId}`).digest("hex")
  // 排成 UUID 形狀（version 5、variant 10xx），PK 是 uuid 欄位。
  const v = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/**
 * 結算對帳：特休出勤日（ptoWork）的加班單補休帳以結算判定為準（2026-12-15）。
 *   • 加班單依出勤日歸屬（ot-workdate.allocateOtToWorkDates，與 attendance_days／結算 compTimeMinutes 同口徑：跨夜段歸上班那天，
 *     只有真的落在兩個出勤日才拆），每個出勤日各看是否 ptoWork；目標補休＝申請時數 × 非特休出勤日分鐘 ÷ 總分鐘
 *     （該轉補休的單才有：選補休，或沒選而加班當月規則轉補休）。
 *   • 每張單只有一列「對帳列」（固定 id，reconcileRowId），upsert 寫「目標 − 其他列加總」。重算、並發重算都只覆寫這一列
 *     → 冪等，不會重複沖回；不需要新索引／DDL（PK 就是唯一性）。
 *   • 只管「補休帳已有這張單的列」的單（核准時入帳的、特休日或入帳失敗時寫的標記列），以及入帳失敗時在 audit_logs
 *     留了待補紀錄的單；其他沒有任何列的舊單不動（分不出是漏記、還是補休帳上線前就已用別的方式結清）。
 *   • 涉及月份已鎖定／該員工該月薪資單已定案／該月月表已核准或鎖定（薪資讀快照）→ 不動帳，回 warning。
 *   • 沖回後補休餘額為負 → 回 warning（balance_negative）。
 * `days`：這次結算寫出的 (員工, 日期, ptoWork)；加班單碰到的其他日子讀 attendance_days 已存的 ptoWork。
 */
export async function reconcilePtoWorkCompTime(
  supabase: SupabaseClient,
  tenantId: string,
  days: ReadonlyArray<{ employeeId: string; date: string; ptoWork: boolean; day?: CompDay }>,
  tz: string,
  /** 結算已配好的打卡段（每位員工）；沒給就逐張單讀 punch_records。 */
  workSpansByEmp?: Map<string, WorkSpan[]>,
  /** 這次結算的範圍：範圍內沒有出勤列的日子＝當天沒有出勤（補休 0）；employeeId＝只結算這位。 */
  range?: { from: string; to: string; employeeId?: string },
  /**
   * 結算對選補休加班單的分配結果（單號 → 出勤日 → 實際轉補休的分鐘；settlement.applyCompTimeFlags，與 flags.compTimeMinutes
   * 同一份）。範圍內的出勤日直接用它，同一天多張單不會加總超過當天加班（2026-12-16 Y2）。
   */
  compTakesByRequest?: Map<string, Map<string, number>>,
): Promise<{ adjusted: number; warnings: CompReconcileWarning[] }> {
  const warnings: CompReconcileWarning[] = []
  if (days.length === 0 && !range) return { adjusted: 0, warnings }
  const dayByKey = new Map<string, CompDay>()
  const employees = new Set<string>()
  let minDate = range?.from ?? days[0]!.date
  let maxDate = range?.to ?? days[0]!.date
  if (range?.employeeId) employees.add(range.employeeId)
  for (const d of days) {
    dayByKey.set(`${d.employeeId}|${d.date}`, d.day ?? { ptoWork: d.ptoWork, overtimeMinutes: 0, otWindows: null })
    employees.add(d.employeeId)
    if (d.date < minDate) minDate = d.date
    if (d.date > maxDate) maxDate = d.date
  }
  // Z1：有範圍又不限員工（全租戶結算）→ 範圍內所有員工的加班單都對帳（沒有出勤列的員工也要沖回）。
  const allEmployees = !!range && !range.employeeId
  if (employees.size === 0 && !allEmployees) return { adjusted: 0, warnings }
  const settledEmpty = (employeeId: string, date: string) =>
    !!range && date >= range.from && date <= range.to && (!range.employeeId || range.employeeId === employeeId)
  const knownDay = (employeeId: string, date: string) => dayByKey.has(`${employeeId}|${date}`) || settledEmpty(employeeId, date)
  const reqStart = zonedTimeToUtc(minDate, 0, 0, tz).toISOString()
  const reqEnd = zonedTimeToUtc(addDaysKey(maxDate, 1), 0, 0, tz).toISOString()
  const employeeList = [...employees]
  type OtRow = { id: string; employee_id: string; start_at: string; end_at: string; hours: string | number | null; payout: string | null }
  // W1（2026-12-16）：分頁讀完（PostgREST max-rows 會靜默截斷）；付現單在 DB 端排除（payout 為 null＝沒選，照規則判斷）。
  const reqs = await selectAllPages<OtRow>((rFrom, rTo) => {
    let q = supabase
      .from("leave_requests")
      .select("id, employee_id, start_at, end_at, hours, payout")
      .eq("tenant_id", tenantId)
      .eq("kind", "ot")
      .eq("status", "approved")
      .is("deleted_at", null)
      .or("payout.is.null,payout.neq.pay")
      .lt("start_at", reqEnd)
      .gt("end_at", reqStart)
    if (!allEmployees) q = q.in("employee_id", employeeList)
    return q.order("id", { ascending: true }).range(rFrom, rTo)
  }, "ledger reconcilePtoWorkCompTime (ot)")
  // W2（2026-12-16）：租戶時區「今天（含）以後」的出勤日一律視為還沒結算——碰到這種日子的單整張不對帳
  // （不沖回、不補入、不發通知），等那天實際結算（每日排程隔天結算前一天）後才照規則對帳。
  // 月結涵蓋還沒到的日子時，事先核准的補休就不會先被沖回。
  const today = todayKey(tz)
  let todayPending = false
  const candidates: Array<{ r: OtRow; split: Array<[string, number]>; spans: WorkSpan[]; minutes: number }> = []
  for (const r of reqs) {
    if (r.payout === "pay") continue
    const spans = workSpansByEmp?.get(r.employee_id) ?? (await loadWorkSpans(supabase, tenantId, r.employee_id, r.start_at, r.end_at, tz))
    const minutes = Math.max(1, Math.round(resolveHours(r) * 60))
    const split = allocateOtToWorkDates(r, minutes, spans, tz)
    if (split.some(([d]) => d >= today)) {
      // 區間含今天、今天有選補休的單被跳過 → 提示一次（月結別在當天定案薪資）。
      if (
        !todayPending &&
        r.payout === "comp_time" &&
        split.some(([d]) => d === today) &&
        (!range || (range.from <= today && today <= range.to))
      ) {
        todayPending = true
        warnings.push({ employeeId: "", date: today, requestId: "", reason: "today_pending", deltaHours: 0 })
      }
      continue
    }
    if (split.some(([d]) => knownDay(r.employee_id, d))) candidates.push({ r, split, spans, minutes })
  }
  if (candidates.length === 0) return { adjusted: 0, warnings }

  type LedgerRow = { id: string; source_request_id: string; hours_earned: string | number; hours_used: string | number }
  const candidateIds = candidates.map(({ r }) => r.id)
  const rows = await selectAllPages<LedgerRow>(
    (rFrom, rTo) =>
      supabase
        .from("comp_time_ledger")
        .select("id, source_request_id, hours_earned, hours_used")
        .eq("tenant_id", tenantId)
        .in("source_request_id", candidateIds)
        .order("id", { ascending: true })
        .range(rFrom, rTo),
    "ledger reconcilePtoWorkCompTime (ledger)",
  )
  const others = new Map<string, number>()
  const current = new Map<string, number>()
  for (const x of rows) {
    const amount = Number(x.hours_earned) - Number(x.hours_used)
    if (x.id === reconcileRowId(tenantId, x.source_request_id)) current.set(x.source_request_id, amount)
    else others.set(x.source_request_id, (others.get(x.source_request_id) ?? 0) + amount)
  }
  // 帳上沒有任何列的單：只有「核准當下入帳失敗」留了待補紀錄的才補；其他舊單分不出是漏記還是早已結清，不動。
  const unlisted = candidates.filter(({ r }) => !others.has(r.id) && !current.has(r.id)).map(({ r }) => r.id)
  const pending = unlisted.length > 0 ? await pendingCompCreditIds(supabase, tenantId, unlisted) : new Set<string>()
  const managed = candidates.filter(({ r }) => others.has(r.id) || current.has(r.id) || pending.has(r.id))
  if (managed.length === 0) return { adjusted: 0, warnings }

  // 加班單碰到、但這次沒結算的日子 → 讀已存的 attendance_days（ptoWork／加班分鐘／加班段）；沒有列＝還沒結算（照分配的分鐘）。
  const missing = new Set<string>()
  for (const { r, split } of managed) for (const [d] of split) if (!knownDay(r.employee_id, d)) missing.add(d)
  if (missing.size > 0) {
    const managedEmployees = [...new Set(managed.map(({ r }) => r.employee_id))]
    const missingDates = [...missing]
    const stored = await selectAllPages<{ employee_id: string; work_date: string; overtime_minutes?: unknown; anomaly?: unknown }>(
      (rFrom, rTo) =>
        supabase
          .from("attendance_days")
          .select("employee_id, work_date, overtime_minutes, anomaly")
          .eq("tenant_id", tenantId)
          .in("employee_id", managedEmployees)
          .in("work_date", missingDates)
          .order("employee_id", { ascending: true })
          .order("work_date", { ascending: true })
          .range(rFrom, rTo),
      "ledger reconcilePtoWorkCompTime (attendance_days)",
    )
    for (const x of stored) {
      const key = `${x.employee_id}|${x.work_date}`
      if (!dayByKey.has(key)) dayByKey.set(key, compDayOf(x))
    }
  }

  const rulesByPeriod = new Map<string, RuleConfig>()
  const frozenCache = new Map<string, CompReconcileWarning["reason"] | null>()
  const frozenReason = async (employeeId: string, period: string): Promise<CompReconcileWarning["reason"] | null> => {
    const key = `${employeeId}|${period}`
    if (frozenCache.has(key)) return frozenCache.get(key)!
    let reason: CompReconcileWarning["reason"] | null = null
    if (await isPeriodClosed(tenantId, period)) reason = "period_closed"
    if (!reason) {
      const { data: slips, error } = await supabase
        .from("payslips")
        .select("id")
        .eq("tenant_id", tenantId)
        .eq("employee_id", employeeId)
        .eq("period", period)
        .eq("status", "finalized")
      if (error) throw new Error(`ledger reconcilePtoWorkCompTime (payslips): ${error.message}`)
      if (((slips ?? []) as unknown[]).length > 0) reason = "payslip_finalized"
    }
    if (!reason) {
      const { data: sheets, error } = await supabase
        .from("attendance_sheets")
        .select("status")
        .eq("tenant_id", tenantId)
        .eq("employee_id", employeeId)
        .eq("period", period)
        .in("status", ["approved", "locked"])
      if (error) throw new Error(`ledger reconcilePtoWorkCompTime (attendance_sheets): ${error.message}`)
      if (((sheets ?? []) as unknown[]).length > 0) reason = "sheet_frozen"
    }
    frozenCache.set(key, reason)
    return reason
  }

  let adjusted = 0
  const reversedFor = new Set<string>()
  const dayOf = (employeeId: string, date: string): CompDay | undefined =>
    dayByKey.get(`${employeeId}|${date}`) ?? (settledEmpty(employeeId, date) ? { ptoWork: false, overtimeMinutes: 0, otWindows: [] } : undefined)
  for (const { r, split, spans, minutes } of managed) {
    // 規則月份以租戶時區歸月（start_at 是 UTC，月初凌晨的加班切字串會拿到上個月規則）。
    const rulePeriod = localDateKey(r.start_at, tz).slice(0, 7)
    let rules = rulesByPeriod.get(rulePeriod)
    if (!rules) {
      rules = (await loadRuleConfigFor(tenantId, rulePeriod)).rules
      rulesByPeriod.set(rulePeriod, rules)
    }
    // 是否該轉補休：與 applyApprovalEffects 同判斷（選補休，或沒選時看「加班發生那個月」的規則）。
    const wantsComp = r.payout === "comp_time" || overtimeIsCompTime(rules)
    // 目標＝引擎實際能用掉的補休（2026-12-16 X1）：特休出勤日 0、其他＝min(分配的分鐘, 與當天加班段重疊的分鐘)。
    const usable = compUsableByDate(r, minutes, spans, tz, (d) => dayOf(r.employee_id, d))
    // 範圍內的出勤日：用結算的分配結果（同一份當日已用量封頂，Y2）；範圍外照 compUsableByDate。
    const takes = compTakesByRequest?.get(r.id)
    if (takes) {
      for (const entry of usable) if (settledEmpty(r.employee_id, entry[0])) entry[1] = takes.get(entry[0]) ?? 0
    }
    const target = wantsComp ? compTargetFrom(resolveHours(r), usable, minutes) : 0
    const othersSum = others.get(r.id) ?? 0
    const nextValue = Math.round((target - othersSum) * 100) / 100
    const now = current.get(r.id) ?? 0
    const delta = Math.round((nextValue - now) * 100) / 100
    if (Math.abs(delta) < 0.005) continue

    // 涉及的月份（加班單切到的每一天）任一凍結 → 不動帳。
    const firstDate = split[0]![0]
    let reason: CompReconcileWarning["reason"] | null = null
    for (const period of new Set(split.map(([d]) => d.slice(0, 7)))) {
      reason = await frozenReason(r.employee_id, period)
      if (reason) break
    }
    if (reason) {
      warnings.push({ employeeId: r.employee_id, date: firstDate, requestId: r.id, reason, deltaHours: delta })
      logger.warn({ tenantId, requestId: r.id, delta, reason }, "ledger: PTO-day comp-time reconcile skipped (frozen) — 需人工處理")
      continue
    }
    const { error: upErr } = await supabase.from("comp_time_ledger").upsert(
      {
        id: reconcileRowId(tenantId, r.id),
        tenant_id: tenantId,
        employee_id: r.employee_id,
        source_request_id: r.id,
        hours_earned: nextValue,
        hours_used: 0,
        note: "特休出勤日補休對帳（結算依特休出勤日調整；本列為這張加班單的調整合計）",
      },
      { onConflict: "id" },
    )
    if (upErr) throw new Error(`ledger reconcilePtoWorkCompTime (upsert): ${upErr.message}`)
    adjusted += 1
    if (delta < 0) reversedFor.add(r.employee_id)
  }

  // 沖回後補休餘額為負 → warning（已動帳）。
  for (const employeeId of reversedFor) {
    const all = await selectAllPages<{ id: string; hours_earned: string | number; hours_used: string | number }>(
      (rFrom, rTo) =>
        supabase
          .from("comp_time_ledger")
          .select("id, hours_earned, hours_used")
          .eq("tenant_id", tenantId)
          .eq("employee_id", employeeId)
          .order("id", { ascending: true })
          .range(rFrom, rTo),
      "ledger reconcilePtoWorkCompTime (balance)",
    )
    const balance = Math.round(all.reduce((acc, x) => acc + Number(x.hours_earned) - Number(x.hours_used), 0) * 100) / 100
    if (balance < -0.005) warnings.push({ employeeId, date: "", requestId: "", reason: "balance_negative", deltaHours: balance })
  }
  return { adjusted, warnings }
}

/**
 * 對帳 warning 通知 HR（站內通知，走既有 notifications 投遞；每日排程等背景結算也看得到）。
 * 去重：同一位 HR、同一個 key（原因｜單號｜時數，或餘額為負的員工｜餘額）62 天內只發一次。失敗只記 log。
 */
export async function notifyHrOfCompWarnings(tenantId: string, allWarnings: readonly CompReconcileWarning[]): Promise<number> {
  // today_pending 只走 API 回應／畫面提示：每日排程等背景結算不發站內通知（不然每天洗版）。
  const warnings = allWarnings.filter((w) => w.reason !== "today_pending")
  if (warnings.length === 0) return 0
  try {
    const { data: hr, error: hrErr } = await supabaseAdmin
      .from("employees")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("status", "active")
      .in("role", ["hr_admin", "platform_admin"])
    if (hrErr) throw new Error(hrErr.message)
    const hrIds = ((hr ?? []) as Array<{ id: string }>).map((e) => e.id)
    if (hrIds.length === 0) return 0
    const empIds = [...new Set(warnings.map((w) => w.employeeId).filter(Boolean))]
    const names = new Map<string, string>()
    if (empIds.length > 0) {
      const { data: emps } = await supabaseAdmin.from("employees").select("id, name").eq("tenant_id", tenantId).in("id", empIds)
      for (const e of (emps ?? []) as Array<{ id: string; name?: string | null }>) if (e.name) names.set(e.id, e.name)
    }
    const since = new Date(Date.now() - 62 * 24 * 60 * 60 * 1000).toISOString()
    const { data: existing } = await supabaseAdmin
      .from("notifications")
      .select("employee_id, payload")
      .eq("tenant_id", tenantId)
      .eq("type", "comp_time_reconcile")
      .gte("created_at", since)
    const seen = new Set(
      ((existing ?? []) as Array<{ employee_id: string; payload?: { key?: unknown } | null }>).map((n) => `${n.employee_id}|${String(n.payload?.key)}`),
    )
    let sent = 0
    for (const w of warnings) {
      const key = w.reason === "balance_negative" ? `balance_negative|${w.employeeId}|${w.deltaHours}` : `${w.reason}|${w.requestId}|${w.deltaHours}`
      const recipients = hrIds.filter((id) => !seen.has(`${id}|${key}`))
      if (recipients.length === 0) continue
      for (const id of recipients) seen.add(`${id}|${key}`)
      sent += await enqueue({
        tenantId,
        employeeIds: recipients,
        type: "comp_time_reconcile",
        title: w.reason === "balance_negative" ? "補休餘額為負，請確認" : "特休出勤日補休帳需人工處理",
        body: compTimeWarningText(w, (id) => names.get(id) ?? "員工"),
        payload: { key, ...w },
      })
    }
    return sent
  } catch (err) {
    logger.warn({ err, tenantId }, "ledger notifyHrOfCompWarnings failed")
    return 0
  }
}

/** Credit a comp-time block (hours_earned) sourced from the approved OT request. */
async function creditCompTime(
  supabase: SupabaseClient,
  tenantId: string,
  req: ApprovedRequest,
  hours: number,
): Promise<void> {
  const { error } = await supabase.from("comp_time_ledger").insert({
    tenant_id: tenantId,
    employee_id: req.employee_id,
    source_request_id: req.id,
    hours_earned: hours,
    hours_used: 0,
    note: "approved overtime → comp-time",
  })
  if (error) throw new Error(`ledger creditCompTime: ${error.message}`)
}

/**
 * 找這張假單該扣的餘額桶（W1 週年制，2026-09-23）。
 *
 * 舊制一個人一個假別一年一個桶（`year` ＝假單起日的西曆年）；週年制改成看期間：
 * 起日（**租戶時區**的日曆日，不是 UTC）落在哪一列的 `period_start`..`period_end`
 * 就扣哪一列。找不到期間桶（還沒發放、或欄位還沒套）→ 退回曆年桶，行為與舊制相同。
 *
 * 同一個 `year` 底下可能同時存在曆年列與週年列（唯一鍵已改成 period_start），
 * 所以退回曆年桶那一段用 limit(1) 取最早建立的一列，不用 maybeSingle（會因多列報錯）。
 */
export interface BalanceBucket {
  id: string
  /** used 的數值。 */
  used: number
  /** used 讀回的原值（PostgREST 可能回字串 "8.00"）；樂觀鎖 `.eq("used", usedRaw)` 用。 */
  usedRaw: string | number | null
  entitled: number
  deferred: number
  /** 期間（期間欄未套、或走曆年退回時可能缺）。 */
  periodStart: string | null
  periodEnd: string | null
  year: number | null
}

const numOr0 = (v: unknown) => {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? n : 0
}

/** 只記帳（沒有額度）、期間又不含這一天的桶＝別的年度的紀錄，不能拿來當這一天的桶。 */
const outOfPeriodTracking = (r: Record<string, unknown>) => !!r.period_start && numOr0(r.entitled) + numOr0(r.deferred) === 0

function toBucket(row: Record<string, unknown>): BalanceBucket {
  return {
    id: row.id as string,
    used: numOr0(row.used),
    usedRaw: (row.used as string | number | null | undefined) ?? null,
    entitled: numOr0(row.entitled),
    deferred: numOr0(row.deferred),
    periodStart: (row.period_start as string | null | undefined) ?? null,
    periodEnd: (row.period_end as string | null | undefined) ?? null,
    year: row.year == null ? null : Number(row.year),
  }
}

export async function resolveBalanceBucket(
  supabase: SupabaseClient,
  tenantId: string,
  employeeId: string,
  leaveTypeId: string,
  startAtLocalDate: string,
): Promise<BalanceBucket | null> {
  const havePeriod = await leaveBalancesHavePeriod()
  if (havePeriod) {
    const { data, error } = await supabase
      .from("leave_balances")
      .select("id, used, entitled, deferred, year, period_start, period_end")
      .eq("tenant_id", tenantId)
      .eq("employee_id", employeeId)
      .eq("leave_type_id", leaveTypeId)
      .lte("period_start", startAtLocalDate)
      .gte("period_end", startAtLocalDate)
      .order("period_start", { ascending: false })
    if (error) throw new Error(`ledger resolveBalanceBucket (period): ${error.message}`)
    // 同一天有兩個桶（人資設的額度桶＋系統記帳桶）→ 有額度的優先，額度才擋得住。
    const covering = (data ?? []) as Array<Record<string, unknown>>
    const row = covering.find((r) => numOr0(r.entitled) + numOr0(r.deferred) > 0) ?? covering[0]
    if (row) return toBucket(row)
  }

  const year = Number(startAtLocalDate.slice(0, 4))
  const { data, error } = await supabase
    .from("leave_balances")
    .select(havePeriod ? "id, used, entitled, deferred, year, period_start" : "id, used, entitled, deferred, year")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("leave_type_id", leaveTypeId)
    .eq("year", year)
    .order("created_at", { ascending: true })
  if (error) throw new Error(`ledger resolveBalanceBucket (year): ${error.message}`)
  const row = ((data ?? []) as unknown as Array<Record<string, unknown>>).find((r) => !outOfPeriodTracking(r))
  // 曆年退回：這一列的範圍就是該年 1/1～12/31（計算簽核中假單是否落在同一桶用）。
  return row ? { ...toBucket(row), periodStart: null, periodEnd: null, year } : null
}

/** debitLeaveBalance 樂觀鎖重試上限（與 menstrual-leave.adjustBucketUsed 相同）。 */
const DEBIT_CAS_ATTEMPTS = 5

/**
 * Debit a leave balance: add `hours` to leave_balances.used for the bucket the
 * request's start day falls in (see resolveBalanceBucket), creating a 曆年 row at
 * used=hours / entitled=0 when the employee has no bucket at all.
 *
 * 更新用樂觀鎖（2026-11-17 驗收）：`update … set used = 讀到的值 + hours where id = 桶 and used = 讀到的值`，
 * 沒更新到（同一桶被別人改過，例如生理假併入病假 adjustBucketUsed、另一張單同時核准）→ 重讀 used 再試，
 * 最多 5 次仍搶不到 → 丟錯（同既有 update 失敗的處理）。以前是讀後直接寫，兩個寫入者同時改同一桶會互蓋。
 * 桶在重讀時已不見 → 丟錯（不靜默少扣）。
 */
async function debitLeaveBalance(
  supabase: SupabaseClient,
  tenantId: string,
  req: ApprovedRequest,
  leaveTypeId: string,
  hours: number,
  startDate: string,
): Promise<string> {
  const bucket = await resolveBalanceBucket(supabase, tenantId, req.employee_id, leaveTypeId, startDate)
  if (bucket) {
    await addUsedWithCas(supabase, tenantId, req, bucket, hours)
    return bucket.id
  }

  // 一個桶都沒有 → 建記帳桶：事假、病假類照這個人的假別年度，其他假別照曆年。
  const period = (await leaveYearForType(tenantId, req.employee_id, leaveTypeId, supabase))(startDate)
  const row: Record<string, unknown> = {
    tenant_id: tenantId,
    employee_id: req.employee_id,
    leave_type_id: leaveTypeId,
    year: Number(period.start.slice(0, 4)),
    entitled: 0,
    used: hours,
    deferred: 0,
  }
  if (await leaveBalancesHavePeriod()) {
    row.period_start = period.start
    row.period_end = period.end
  }
  const { data: inserted, error: insErr } = await supabase.from("leave_balances").insert(row).select("id").single()
  if (!insErr && inserted) return (inserted as { id: string }).id
  // 建桶並發（2026-11-17 複驗）：另一個寫入者（另一張單核准、生理假併入）剛好先建了同一桶 →
  // 唯一索引 leave_balances_tenant_emp_type_period_uq 擋下（23505）→ 重讀那個桶，改走樂觀鎖累加，不丟掉本單時數。
  if ((insErr as { code?: string } | null)?.code === "23505") {
    const existing = await resolveBalanceBucket(supabase, tenantId, req.employee_id, leaveTypeId, startDate)
    if (existing) {
      await addUsedWithCas(supabase, tenantId, req, existing, hours)
      return existing.id
    }
  }
  throw new Error(`ledger debitLeaveBalance (insert): ${insErr?.message}`)
}

/**
 * 不限額假別最終核准時記「已請」：依實際請假日分年度各記各的桶（跨年度的單不會整張記在起日那一年），
 * 扣掉已改記到事假的時數（splitByDate）。任何一筆寫入失敗 → 已寫的沖回後丟例外，呼叫端退回核准。
 */
export async function debitUncappedLeave(
  supabase: SupabaseClient,
  tenantId: string,
  req: ApprovedRequest,
  splitByDate: ReadonlyArray<{ date: string; hours: number }> = [],
): Promise<void> {
  if (!req.leave_type_id) return
  const tz = await getTenantTimezone(tenantId)
  const { spreadLeaveHours } = await import("./leave-hours-by-date.js")
  const { loadDailyRegularHours } = await import("./daily-regular-hours.js")
  const yearOf = await leaveYearForType(tenantId, req.employee_id, req.leave_type_id, supabase)
  const byYear = new Map<string, { date: string; hours: number }>()
  const add = (date: string, h: number) => {
    const key = yearOf(date).start
    const y = byYear.get(key)
    byYear.set(key, { date: y && y.date < date ? y.date : date, hours: Math.round(((y?.hours ?? 0) + h) * 100) / 100 })
  }
  for (const [date, h] of spreadLeaveHours(req, tz, await loadDailyRegularHours(tenantId))) add(date, h)
  for (const e of splitByDate) add(e.date, -e.hours)
  const done: Array<{ bucketId: string; hours: number }> = []
  try {
    for (const { date, hours } of byYear.values()) {
      if (hours > 0) done.push({ bucketId: await debitLeaveBalance(supabase, tenantId, req, req.leave_type_id, hours, date), hours })
    }
  } catch (err) {
    const { adjustBucketUsed } = await import("./menstrual-leave.js")
    for (const d of done) {
      await adjustBucketUsed(supabase, d.bucketId, -d.hours).catch((undoErr: unknown) =>
        logger.error({ err: undoErr, tenantId, requestId: req.id, ...d }, "debitUncappedLeave undo FAILED — 已請時數多記，需人工處理"),
      )
    }
    throw err
  }
}

/**
 * 樂觀鎖把 hours 加到某桶 used（見 debitLeaveBalance）。5 次都搶不到 → 結構化 error log（tenant、申請單、
 * 員工、假別、桶、時數，方便人工補記）後丟錯。
 */
async function addUsedWithCas(
  supabase: SupabaseClient,
  tenantId: string,
  req: ApprovedRequest,
  bucket: BalanceBucket,
  hours: number,
): Promise<void> {
  let cur: { used: number; usedRaw: string | number | null } = { used: bucket.used, usedRaw: bucket.usedRaw }
  for (let attempt = 0; attempt < DEBIT_CAS_ATTEMPTS; attempt += 1) {
    let q = supabase
      .from("leave_balances")
      .update({ used: Math.round((cur.used + hours) * 100) / 100, updated_at: new Date().toISOString() })
      .eq("id", bucket.id)
    q = cur.usedRaw === null ? q.is("used", null) : q.eq("used", cur.usedRaw)
    const { data, error: upErr } = await q.select("id")
    if (upErr) throw new Error(`ledger debitLeaveBalance (update): ${upErr.message}`)
    if ((data ?? []).length > 0) return
    const { data: row, error: readErr } = await supabase.from("leave_balances").select("id, used").eq("id", bucket.id).maybeSingle()
    if (readErr) throw new Error(`ledger debitLeaveBalance (reread): ${readErr.message}`)
    if (!row) throw new Error("ledger debitLeaveBalance: bucket vanished")
    const raw = ((row as { used?: string | number | null }).used ?? null) as string | number | null
    cur = { used: numOr0(raw), usedRaw: raw }
  }
  logger.error(
    {
      tenantId,
      requestId: req.id,
      employeeId: req.employee_id,
      leaveTypeId: req.leave_type_id,
      bucketId: bucket.id,
      hours,
      lastSeenUsed: cur.used,
      attempts: DEBIT_CAS_ATTEMPTS,
    },
    "ledger debitLeaveBalance CAS exhausted — 假別餘額桶未扣，需人工補記（leave_balances.used += hours）",
  )
  throw new Error("ledger debitLeaveBalance: too many concurrent updates")
}

/**
 * 申請單最終核准 → 開一筆預支（模組三第 2、3 條）。
 *
 * 兩種來源共用同一張 `advances` 表：
 *   • `business_trip` → `kind='trip'`（出差預支）
 *   • `petty_cash`    → `kind='petty_cash'`（零用金預支）
 *
 * 客戶確認「放款」是**核准後先撥一筆錢給同仁帶著去**，故核准即是金流起點。
 * 但本函式只把預支開成 `requested`（**尚未撥款**）——真正的撥款是另一個動作，
 * 要記時間、經手人與管道（現金／匯款）。核准與撥款分開，才看得出
 * 「已核准但還沒拿到錢」與「已撥款但還沒核銷」這兩種不同的狀態。
 *
 * 未填或填 0 的預支金額不建列：不是每趟出差都要預支——員工送單時可選「費用方式」
 * （2026-10-11）：先預支（`advance_requested` > 0，這裡才開預支列）或自行墊付、回來報銷
 * （`advance_requested` 沒帶或 0，不開預支；憑證之後走月報銷，見 services/payroll-inputs）。
 * 重複核准由 (request_id) 的既有列擋下，不重複開；同時插入時由唯一索引 advances_request_id_uq
 * （migration 0079）擋下第二筆，23505 視為已開過（冪等）。
 */
async function openAdvance(
  supabase: SupabaseClient,
  tenantId: string,
  req: ApprovedRequest,
  kind: "trip" | "petty_cash",
): Promise<void> {
  const amount = Number(req.advance_requested ?? 0)
  if (!Number.isFinite(amount) || amount <= 0) return

  const { data: existing, error: selErr } = await supabase
    .from("advances")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("request_id", req.id)
    .maybeSingle()
  if (selErr) throw new Error(`ledger openAdvance (select): ${selErr.message}`)
  if (existing) return

  const { error } = await supabase.from("advances").insert({
    tenant_id: tenantId,
    kind,
    request_id: req.id,
    employee_id: req.employee_id,
    amount,
    status: "requested",
  })
  if (error) {
    // 同一張單被兩個請求同時最終核准（簽核端已加 pending 條件防護，這裡是最後一道）：
    // advances(request_id) 的唯一索引（migration 0079）擋下第二筆 → 視為已開過，冪等、不 500。
    // 索引尚未套用時不會有 23505，行為同舊版（先查再插）。
    if ((error as { code?: string }).code === "23505") return
    throw new Error(`ledger openAdvance: ${error.message}`)
  }
}

const PUNCH_TYPES = new Set(["in", "out", "break_in", "break_out", "outing_in", "outing_out"])

/**
 * Decide which punches an approved 補卡 (fix_punch) request materialises.
 *
 * The request form (ESS 新增申請) has no explicit punch-type field today — a
 * fix_punch row carries the same start_at/end_at as every other kind — so the
 * type is INFERRED, in this order:
 *   1. `segments[]` items that carry a `type` ('in' | 'out' | break/outing
 *      pairs) plus `date` + `startTime` (tenant-local) → one punch each. This
 *      is forward-compatible: nothing writes such segments yet, but a client
 *      that knows what was forgotten can say so precisely.
 *   2. otherwise `start_at` → 'in' and, when `end_at` is strictly later than
 *      `start_at`, `end_at` → 'out'. A request whose end equals its start is
 *      read as "I only forgot to punch in".
 * A duplicate of an existing punch (same employee, same type, same minute) is
 * skipped, so "I forgot the out but filled in both times" does not create a
 * second 'in'.
 */
export function fixPunchCandidates(
  req: ApprovedRequest,
  tz: string,
): Array<{ type: string; punchAt: string }> {
  const out: Array<{ type: string; punchAt: string }> = []
  const segs = Array.isArray(req.segments) ? req.segments : []
  const typed = segs.filter(
    (s) =>
      s &&
      typeof s.type === "string" &&
      PUNCH_TYPES.has(s.type) &&
      typeof s.date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(s.date) &&
      typeof s.startTime === "string" &&
      /^\d{2}:\d{2}$/.test(s.startTime),
  )
  if (typed.length > 0) {
    for (const s of typed) {
      const [hh, mm] = (s.startTime as string).split(":").map(Number)
      out.push({ type: s.type as string, punchAt: zonedTimeToUtc(s.date as string, hh, mm, tz).toISOString() })
    }
    return out
  }
  const start = new Date(req.start_at)
  const end = new Date(req.end_at)
  if (Number.isNaN(start.getTime())) return out
  out.push({ type: "in", punchAt: start.toISOString() })
  if (!Number.isNaN(end.getTime()) && end.getTime() > start.getTime()) {
    out.push({ type: "out", punchAt: end.toISOString() })
  }
  return out
}

/**
 * kind='fix_punch' final approval → punch_records rows (source 'manual',
 * request_id = the request) so settlement / the missing-punch scan see the
 * corrected punches. Idempotent on request_id; per-punch same-minute dedupe
 * (see fixPunchCandidates). Until migration 0038 adds punch_records.request_id
 * the rows are written without it (same-minute dedupe still guards re-runs).
 */
async function materializeFixPunch(
  supabase: SupabaseClient,
  tenantId: string,
  req: ApprovedRequest,
): Promise<void> {
  const { data: existing, error: selErr } = await supabase
    .from("punch_records")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("request_id", req.id)
    .limit(1)
  if (selErr && !isMissingColumnError(selErr)) {
    throw new Error(`ledger materializeFixPunch (select): ${selErr.message}`)
  }
  const hasRequestIdColumn = !selErr
  if (!hasRequestIdColumn) warnSchemaGapOnce("punch_records.request_id", selErr)
  if (existing && existing.length > 0) return

  const tz = await getTenantTimezone(tenantId)
  const rows: Array<Record<string, unknown>> = []
  for (const c of fixPunchCandidates(req, tz)) {
    const minuteStart = new Date(c.punchAt)
    minuteStart.setUTCSeconds(0, 0)
    const minuteEnd = new Date(minuteStart.getTime() + 60_000)
    const { data: dup, error: dupErr } = await supabase
      .from("punch_records")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("employee_id", req.employee_id)
      .eq("type", c.type)
      .gte("punch_at", minuteStart.toISOString())
      .lt("punch_at", minuteEnd.toISOString())
      .limit(1)
    if (dupErr) throw new Error(`ledger materializeFixPunch (dedupe): ${dupErr.message}`)
    if (dup && dup.length > 0) continue
    const row: Record<string, unknown> = {
      tenant_id: tenantId,
      employee_id: req.employee_id,
      punch_at: c.punchAt,
      type: c.type,
      source: "manual",
    }
    if (hasRequestIdColumn) row.request_id = req.id
    rows.push(row)
  }
  if (rows.length === 0) return
  const { error: insErr } = await supabase.from("punch_records").insert(rows)
  if (insErr) throw new Error(`ledger materializeFixPunch (insert): ${insErr.message}`)
  await recordFixPunchLateReport(supabase, tenantId, req, tz)
}

/**
 * 補卡單帶遲到理由（2026-12-10，fix-punch-policy.ts 送出時算好）→ 核准後寫 late_reports，與正常打卡同一套
 * （一人一天一筆、掛打卡 id、第一次通知主管與老闆）。補卡已寫入 → 這裡出錯只記 log。
 */
async function recordFixPunchLateReport(supabase: SupabaseClient, tenantId: string, req: ApprovedRequest, tz: string): Promise<void> {
  const seg = (Array.isArray(req.segments) ? req.segments : []).find(
    (s) => s?.type === "in" && typeof s.lateReason === "string" && Number(s.lateMinutes) > 0,
  )
  if (!seg) return
  try {
    const workDate = String(seg.date)
    const punchHm = String(seg.startTime)
    const punchAt = zonedTimeToUtc(workDate, Number(punchHm.slice(0, 2)), Number(punchHm.slice(3, 5)), tz).toISOString()
    const reason = String(seg.lateReason)
    const lateMinutes = Number(seg.lateMinutes)
    const report = await recordLateReport({ tenantId, employeeId: req.employee_id, workDate, punchAt, lateMinutes, reason })
    if (!report) return
    const { data: punch } = await supabase
      .from("punch_records")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("employee_id", req.employee_id)
      .eq("type", "in")
      .eq("punch_at", punchAt)
      .limit(1)
    const punchId = (punch as Array<{ id: string }> | null)?.[0]?.id
    if (punchId) await attachPunchToLateReport(tenantId, report.id, punchId)
    if (!report.needsNotify) return
    const { data: emp } = await supabase.from("employees").select("name").eq("tenant_id", tenantId).eq("id", req.employee_id).maybeSingle()
    await notifyLateReport({
      tenantId,
      employeeId: req.employee_id,
      employeeName: ((emp as { name?: string | null } | null)?.name ?? "").trim() || "同仁",
      reportId: report.id,
      workDate,
      punchHm,
      lateMinutes,
      reason,
      fromFixPunch: true,
    })
  } catch (err) {
    logger.warn({ err, tenantId, requestId: req.id }, "ledger: fix-punch late report failed (punch already saved)")
  }
}

/**
 * Apply the ledger side-effects of FINAL approval of a request.
 *
 *   • kind='leave' with a leave_type_id → debit that leave balance by the
 *     request's hours（扣起日落在的那一段週年期間；沒有桶就自動建曆年桶）。
 *     Settlement reads the approved request itself for per-day leave minutes.
 *   • kind='ot' whose tenant rule converts overtime to comp-time → credit a
 *     comp_time_ledger block of the request's hours.
 *   • kind='fix_punch' → insert the corrected punch_records (see
 *     materializeFixPunch).
 *   • kind='business_trip' / 'petty_cash' with advance_requested > 0 → open an
 *     `advances` row（模組三第 2、3 條的「放款」起點）。
 *   • anything else → no-op.
 *
 * MUST be best-effort: a ledger failure never throws, so it can never turn a
 * successful approval into a 500. Reject/cancel never call this.
 * 失敗不再只記 log（2026-12-28）：通知人資、加班補休留待補紀錄，並回傳警告給核准回應；成功回 null。
 *
 * `opts.leaveAlreadyDebited`：最終核准時已經扣過（有額度的「檢查＋扣」、不限額的 debitUncappedLeave；失敗會退回核准），
 * 呼叫端傳 true，這裡就不再扣。
 */
export async function applyApprovalEffects(
  supabase: SupabaseClient,
  tenantId: string,
  req: ApprovedRequest,
  opts: { leaveAlreadyDebited?: boolean } = {},
): Promise<ApprovalEffectWarning | null> {
  try {
    await runApprovalEffects(supabase, tenantId, req, opts)
    return null
  } catch (err) {
    // Never propagate — the approval itself already succeeded.
    logger.error({ err, requestId: req.id, tenantId, kind: req.kind }, "applyApprovalEffects failed")
    return await reportApprovalEffectFailure(supabase, tenantId, req).catch((reportErr: unknown) => {
      logger.error({ err: reportErr, requestId: req.id, tenantId }, "applyApprovalEffects: failure report FAILED")
      return { code: "approval_effect_failed" as const, kind: req.kind, autoRetry: false, message: effectFailureText(req.kind, false) }
    })
  }
}

/** 核准已生效、但後續入帳失敗（2026-12-28）：核准回應的 warnings 帶這個。 */
export interface ApprovalEffectWarning {
  code: "approval_effect_failed"
  kind: string
  /** true＝已留下待補紀錄，之後結算這幾天時會自動補入，不必手動補。 */
  autoRetry: boolean
  message: string
}

/** 核准入帳失敗、等結算對帳補入的 0 小時補休標記列。 */
export const FAILED_COMP_MARKER_NOTE = "核准時補休入帳失敗：等結算對帳自動補入"
/** 連標記列都寫不進去時，改記在 audit_logs 的待補紀錄（context 前綴，對帳時據此認單）。 */
export const COMP_PENDING_CONTEXT = "comp_time_credit_pending"

const EFFECT_KIND_LABEL: Record<string, string> = { ot: "加班單", fix_punch: "補打卡單", business_trip: "出差單", petty_cash: "零用金單", leave: "請假單" }

function effectFailureText(kind: string, autoRetry: boolean): string {
  if (kind === "ot") {
    return autoRetry
      ? "單子已核准，但補休時數沒有入帳；系統會在下次結算該月出勤時自動補入，請勿手動加補休"
      : "單子已核准，但補休時數沒有入帳，請人資到補休帳手動補入"
  }
  if (kind === "fix_punch") return "單子已核准，但補打卡沒有寫入出勤紀錄，請人資到打卡紀錄手動補登"
  if (kind === "business_trip" || kind === "petty_cash") return "單子已核准，但預支款沒有建立，請人資處理預支"
  if (kind === "leave") return "單子已核准，但假別時數沒有扣到，請人資到假別時數手動調整"
  return "單子已核准，但後續處理沒有完成，請人資確認"
}

/**
 * 入帳失敗的善後：①加班單留「待補」紀錄（先試補休帳 0 小時標記列；寫不進去再記 audit_logs），結算對帳
 * reconcilePtoWorkCompTime 看得到就會補到目標值；②通知人資（既有 enqueue 機制）。
 * 只有失敗當下寫了紀錄的單會被自動補；沒有紀錄的舊單（系統上線前、已用其他方式結清）一律不動。
 */
async function reportApprovalEffectFailure(supabase: SupabaseClient, tenantId: string, req: ApprovedRequest): Promise<ApprovalEffectWarning> {
  let autoRetry = false
  if (req.kind === "ot") {
    const { error } = await supabase.from("comp_time_ledger").insert({
      tenant_id: tenantId,
      employee_id: req.employee_id,
      source_request_id: req.id,
      hours_earned: 0,
      hours_used: 0,
      note: FAILED_COMP_MARKER_NOTE,
    })
    autoRetry = !error
    if (error) {
      autoRetry = await writeAuditLogStrict({
        tenantId,
        tableName: "leave_requests",
        recordId: req.id,
        action: "UPDATE",
        newRow: { compTimeCreditPending: true, employee_id: req.employee_id },
        context: `${COMP_PENDING_CONTEXT}：${FAILED_COMP_MARKER_NOTE}`,
      }).then(
        () => true,
        (err: unknown) => {
          logger.error({ err, tenantId, requestId: req.id }, "ledger: comp-time pending record FAILED — 需人工補入補休")
          return false
        },
      )
    }
  }
  const message = effectFailureText(req.kind, autoRetry)
  const { data: hr, error: hrErr } = await supabaseAdmin
    .from("employees")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("status", "active")
    .in("role", ["hr_admin", "platform_admin"])
  if (hrErr) logger.error({ err: hrErr, tenantId, requestId: req.id }, "ledger: approval effect failure — HR lookup failed")
  const { data: emp } = await supabaseAdmin.from("employees").select("name").eq("tenant_id", tenantId).eq("id", req.employee_id).maybeSingle()
  const who = ((emp as { name?: string | null } | null)?.name ?? "").trim() || "員工"
  await enqueue({
    tenantId,
    employeeIds: ((hr ?? []) as Array<{ id: string }>).map((e) => e.id),
    type: "approval_effect_failed",
    title: "核准後入帳失敗，請確認",
    body: `${who} ${localDateKey(req.start_at, await getTenantTimezone(tenantId))} 的${EFFECT_KIND_LABEL[req.kind] ?? "申請單"}：${message}`,
    payload: { requestId: req.id, employeeId: req.employee_id, kind: req.kind, autoRetry },
  })
  return { code: "approval_effect_failed", kind: req.kind, autoRetry, message }
}

/** 這些加班單裡，哪些有「入帳失敗待補」的 audit_logs 紀錄。 */
async function pendingCompCreditIds(supabase: SupabaseClient, tenantId: string, requestIds: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  for (const ids of chunk(requestIds)) {
    const rows = await selectAllPages<{ record_id: string }>(
      (from, to) =>
        supabase
          .from("audit_logs")
          .select("id, record_id")
          .eq("tenant_id", tenantId)
          .eq("table_name", "leave_requests")
          .in("record_id", ids)
          .like("context", `${COMP_PENDING_CONTEXT}%`)
          .order("id", { ascending: true })
          .range(from, to),
      "ledger pendingCompCreditIds",
    )
    for (const r of rows) out.add(r.record_id)
  }
  return out
}

/** applyApprovalEffects 的本體（會丟錯）。 */
async function runApprovalEffects(
  supabase: SupabaseClient,
  tenantId: string,
  req: ApprovedRequest,
  opts: { leaveAlreadyDebited?: boolean },
): Promise<void> {
  const hours = resolveHours(req)

  if (req.kind === "leave" && req.leave_type_id) {
    // 有額度假別：核准時已由 services/leave-balance-cap.ts 以樂觀鎖「檢查＋扣」一起做掉，這裡不能再扣一次。
    if (opts.leaveAlreadyDebited) return
    await debitUncappedLeave(supabase, tenantId, req)
    return
  }

  if (req.kind === "ot") {
    if (hours <= 0) return
    if (req.payout === "pay") return
    // C4：現金 vs 補休的判斷要用「這筆加班發生的那個月」當時生效的規則，不是
    // 「今天」的規則——否則 HR 調整 compTime 設定（即使排了下個月才生效）會讓
    // 這個月已經用舊規則發過現金的加班，核准時又被新規則判定要再記一次補休，
    // 造成雙重給付。period 以租戶時區歸月（start_at 是 UTC，月初凌晨切字串會拿到上個月）。
    const period = localDateKey(req.start_at, await getTenantTimezone(tenantId)).slice(0, 7)
    const { rules } = await loadRuleConfigFor(tenantId, period)
    // Explicit 給付方式 on the request wins (加班費/補休 choice);
    // only when the filer didn't choose do we fall back to the rule config.
    const wantsComp = req.payout === "comp_time" || overtimeIsCompTime(rules)
    if (!wantsComp) return
    // 特休出勤日一律付現金、不入補休帳（2026-12-15）。依出勤日歸屬算目標值（otCompTargetHours，與結算對帳同口徑）：
    // 全落在特休出勤日 → 寫一列 0 小時標記（之後特休被取消時由 reconcilePtoWorkCompTime 補入）；部分 → 只入非特休那段。
    const { hours: target, ptoDay } = await otCompTargetHours(supabase, tenantId, req, hours)
    if (target <= 0) {
      const { error: markErr } = await supabase.from("comp_time_ledger").insert({
        tenant_id: tenantId,
        employee_id: req.employee_id,
        source_request_id: req.id,
        hours_earned: 0,
        hours_used: 0,
        note: ptoDay ? PTO_COMP_MARKER_NOTE : NO_OT_COMP_MARKER_NOTE,
      })
      if (markErr) throw new Error(`ledger PTO-day marker: ${markErr.message}`)
      logger.info({ requestId: req.id, tenantId }, "ledger: OT on PTO day → paid in cash, comp-time not credited")
      return
    }
    await creditCompTime(supabase, tenantId, req, target)
    return
  }

  if (req.kind === "fix_punch") {
    await materializeFixPunch(supabase, tenantId, req)
    return
  }

  if (req.kind === "business_trip") {
    await openAdvance(supabase, tenantId, req, "trip")
    return
  }

  if (req.kind === "petty_cash") {
    await openAdvance(supabase, tenantId, req, "petty_cash")
    return
  }
}
