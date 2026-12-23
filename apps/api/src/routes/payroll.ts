import { resolveSelf } from "../middleware/scope.js"
import { Router, type Request, type Response, type NextFunction } from "express"
import { applyEmployeeSalaryPolicy, applyNightPolicy } from "../services/employee-features.js"
import { z } from "zod"
import {
  computePayslip,
  insurableFixedAllowanceTotal,
  resolvePayrollGates,
  statutoryTwWarnings,
  undecidedLateWarning,
  type AttendanceDay,
} from "@hr/rules"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { writeAuditLog } from "../services/audit.js"
import { webUrl } from "../services/auth-invite.js"
import {
  columnsExist,
  isMissingColumnError,
  isMissingTableError,
  warnSchemaGapOnce,
} from "../lib/schema-compat.js"
import { resolveOvertimeExcludeUnapproved } from "@hr/rules"
import { applyUnapprovedOvertimePolicy } from "../services/unapproved-overtime-report.js"
import { logger } from "../lib/logger.js"
import { isMailConfigured, sendMail } from "../lib/resend.js"
import {
  payslipMailSubject,
  renderPayslipHtml,
  renderPayslipText,
  type PayslipBreakdownLike,
} from "../services/payslip-html.js"
import {
  loadAttendanceDays,
  loadPayrollInputs,
  relabelLeaveLines,
  toAttendanceDay,
  toSalaryStructure,
} from "../services/payroll-inputs.js"
import { ensureStatutoryLeaveTypes } from "../services/statutory-leave-sync.js"
import {
  SheetError,
  lockApprovedSheetFor,
  unacknowledgedErrorsForPeriod,
  type SheetSnapshot,
} from "../services/attendance-sheets.js"
import { exemptDatesOf, loadLateReportsForPeriod, undecidedCountOf } from "../services/late-reports.js"
import { PERIOD_RE, assertPeriodOpen } from "../services/period-lock.js"
import { adjustmentsStale, embeddedAdjustmentsOf, loadAdjustmentsByEmployee } from "../services/payroll-adjustments.js"
import {
  embeddedFixedAllowancesOf,
  fixedAllowancesStale,
  loadFixedAllowancesByEmployee,
  pensionSettingsStale,
  staleDraftPayslipsSafe,
  type PensionSettingsRow,
} from "../services/fixed-allowances.js"
import {
  approvedAmountDiffOf,
  approvedDiffText,
  payslipInputsRef,
  reviewDraft,
  sameApprovedDiff,
  type ApprovedAmountDiff,
} from "../services/payslip-finalize-checks.js"
import { employmentWarnings, loadReactivations, type EmploymentWarning, type Reactivation } from "../services/employment-warnings.js"
import { stableStringify } from "../services/mcp/crypto.js"
import { effectiveSalaryRowFor, salaryRaiseRefOf, salaryRaiseStale } from "../services/salary-raises.js"

/**
 * 定案檢查用：該員工「該月」計薪實際適用的薪資列（勞退兩欄＋調薪中參照）。沒有薪資資料／0086 未套 → null＝沒手填、適用新制。
 * 2026-11-17 驗收：要套用 salary_raises 區間（與 loadPayrollInputs 同一路徑）——調薪完成時改了勞退月提繳工資，
 * 調薪中月份的薪資單算的是舊值，比「目前」值會永遠 409。
 */
async function currentPensionSettings(
  tenantId: string,
  employeeId: string,
  period: string,
): Promise<(PensionSettingsRow & { salary_raise?: unknown }) | null> {
  try {
    return (await effectiveSalaryRowFor(tenantId, employeeId, period)) as (PensionSettingsRow & { salary_raise?: unknown }) | null
  } catch (err) {
    throw new Error(`finalize (salary_structures): ${err instanceof Error ? err.message : String(err)}`)
  }
}

export const payrollRouter = Router()

// "YYYY-MM" — a payroll period (calendar month).
const periodRe = /^\d{4}-\d{2}$/

const runSchema = z.object({
  employeeId: z.string().uuid().optional(),
  period: z.string().regex(PERIOD_RE, "period must be YYYY-MM"),
})

/**
 * 定案：confirmApprovedDiff＝HR 看過的那一筆差異（409 approved_amount_changed 的 differences[0] 原樣帶回）。
 * 和現在的差異不同（看過之後又重跑、金額變了）→ 再回 409，不能用舊的確認放行。
 */
const finalizeSchema = z.object({
  confirmApprovedDiff: z
    .object({
      employeeId: z.string(),
      approvedNet: z.number(),
      currentNet: z.number(),
      items: z.array(z.object({ label: z.string(), approved: z.number(), current: z.number() })).max(20),
    })
    .optional(),
})

const listQuerySchema = z.object({
  employeeId: z.string().uuid().optional(),
  period: z.string().regex(periodRe).optional(),
  // scope=mine：任何角色（含 HR）都只回自己的薪資單——ESS「我的薪資單」用。
  // 沒帶就是舊行為（HR 全租戶含草稿、可帶 employeeId；後台靠這個）。
  scope: z.enum(["mine"]).optional(),
})

const BASE_SELECT_COLS =
  "id, tenant_id, employee_id, period, base, overtime_pay, night_pay, attendance_bonus, gross, breakdown, status, version, created_at, updated_at"
/** M3（migration 0050）：薪資條寄送痕跡。正式庫套遷移前不存在 → 探測後才帶。 */
const SEND_COLS = "sent_at, sent_to"

/**
 * payslips 的 select 欄位：`sent_at/sent_to` 已套用就帶上，沒套用就退回舊欄位集
 * （部署順序是「遷移先、程式後」，但 API 可能先上；select 不存在的欄位 PostgREST
 * 直接 500，會把整個薪資單頁打掛——比照 loadAttendanceDays 的 0038 降級寫法）。
 */
async function payslipSelectCols(): Promise<string> {
  return (await columnsExist("payslips", SEND_COLS)) ? `${BASE_SELECT_COLS}, ${SEND_COLS}` : BASE_SELECT_COLS
}

/** Inclusive [first, lastExclusive) day bounds for a 'YYYY-MM' period, used to
 * filter attendance_days by work_date. lastExclusive is the 1st of next month so
 * the upper bound is a clean `< first-of-next-month` (no end-of-month math). */
function monthBounds(period: string): { first: string; nextFirst: string } {
  const [y, m] = period.split("-").map((s) => Number(s))
  const first = `${period}-01`
  const ny = m === 12 ? y + 1 : y
  const nm = m === 12 ? 1 : m + 1
  const nextFirst = `${String(ny).padStart(4, "0")}-${String(nm).padStart(2, "0")}-01`
  return { first, nextFirst }
}

function isHrRole(role: string | undefined): boolean {
  return !!role && ["hr_admin", "platform_admin"].includes(role)
}

/**
 * POST /payroll/run — HR admin runs the monthly payroll for a tenant (or a
 * single employee). For each in-scope employee it gathers that period's
 * attendance_days (work_date in the month) + the employee's salary_structure +
 * the tenant's active rule_config, calls @hr/rules' computePayslip, and upserts
 * the result into payslips as a 'draft'.
 *
 * Scope: with employeeId → just that employee (must have a salary structure in
 * this tenant); without → every employee in this tenant that has a salary
 * structure. An already-FINALIZED payslip for the (employee, period) is left
 * untouched and reported in `skipped` (a finalized slip is locked).
 *
 * 發薪鎖定：該月已結算（period_closes closed）→ 409 period_closed，一張都不產生。
 *
 * 異常閘門（2026-10-17）：規則 payroll.requireAnomalyAck（預設 true）時，這期月表還有 error 級、沒填說明的
 * 日級異常 → 409 `{ error: "anomalies_unacknowledged", period, count, anomalies: [{ employeeId, sheetId, date,
 * code, message }] }`，一張都不產生（services/attendance-sheets.ts unacknowledgedErrorsForPeriod）。
 *
 * 超額另計防重複給付（2026-10-17）：月表未核准、卻有 source='beyond_cap' 的另計表草稿／已付款列 → 409
 * `{ error: "beyond_cap_sheet_not_approved", period, message, count, settlements: [{ employeeId, status, minutes }] }`。
 *
 * Returns { generated: N, skipped: string[], skippedDetails, missingInsuredSalary, warnings }
 * (skipped = employee ids skipped — payslip already finalized, or the engine
 * could not derive a wage (no hourly_wage and no base salary); skippedDetails
 * carries the reason per id; missingInsuredSalary = 有保費規則但未設投保薪資者，
 * 其保費會被算成 0；warnings = 遲到說明老闆尚未決定（視為影響全勤）的人與筆數）。
 */
payrollRouter.post(
  "/payroll/run",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = runSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { employeeId, period } = parsed.data
    const { first, nextFirst } = monthBounds(period)

    try {
      // 發薪鎖定（2026-10-11）：該月已結算 → 409 `{ error: "period_closed", period }`，不重算任何人的薪資單
      // （services/period-lock.ts）。要重算先由老闆（或老闆指定的人）重新開放該月。
      await assertPeriodOpen(tenantId, period)

      // --- rule config / salary structures / 眷屬 / 報銷 / 預支 ----------------
      // 全部由 services/payroll-inputs.ts 組裝（與出勤月表的試算共用同一套輸入）。
      // 先補齊缺的法定假別（冪等；失敗不擋薪資）。
      await ensureStatutoryLeaveTypes(tenantId)
      const inputs = await loadPayrollInputs(tenantId, period, employeeId ? [employeeId] : undefined)
      const {
        rules,
        deductRateByCode,
        dependentsByEmployee,
        expensesByEmployee,
        allowancesByEmployee,
        advanceRecoveryByEmployee,
        adjustmentsByEmployee,
      } = inputs
      const salaries = Array.from(inputs.salaryByEmployee.values())
      const employeeIds = salaries.map((s) => s.employee_id)

      if (employeeIds.length === 0) {
        res.status(200).json({ generated: 0, skipped: [] })
        return
      }

      // --- 已核准的出勤月表快照（P1）----------------------------------------
      // approved/locked 且有 snapshot 的員工，本期出勤以快照的 payrollDays 為準
      // （有效加班＝人工覆寫 ?? 系統試算、請假、早退、外出都凍結在核准當下），
      // 不再讀 attendance_days；沒有核准月表的人照舊讀 attendance_days，並在
      // 回應列出 unapprovedSheets；規則 requireApprovedSheet=true 時改列 skipped。
      const snapshotDaysByEmployee = new Map<string, AttendanceDay[]>()
      const approvedMoneyByEmployee = new Map<string, unknown>()
      {
        const { data: sheetData, error: sheetErr } = await supabaseAdmin
          .from("attendance_sheets")
          .select("employee_id, status, snapshot")
          .eq("tenant_id", tenantId)
          .eq("period", period)
          .in("employee_id", employeeIds)
          .in("status", ["approved", "locked"])
        if (sheetErr) {
          if (!isMissingTableError(sheetErr)) {
            next(new Error(`POST /payroll/run (attendance_sheets): ${sheetErr.message}`))
            return
          }
          warnSchemaGapOnce("attendance_sheets", sheetErr)
        } else {
          for (const row of (sheetData ?? []) as Array<{ employee_id: string; status: string; snapshot: SheetSnapshot | null }>) {
            approvedMoneyByEmployee.set(row.employee_id, row.snapshot?.money ?? null)
            const days = row.snapshot?.payrollDays
            if (Array.isArray(days)) snapshotDaysByEmployee.set(row.employee_id, days as AttendanceDay[])
          }
        }
      }
      const unapprovedSheets = employeeIds.filter((id) => !snapshotDaysByEmployee.has(id))
      const requireApprovedSheet = resolvePayrollGates(rules).requireApprovedSheet

      // --- this period's attendance_days for employees without a snapshot ------
      // (P0 columns first; fall back to the pre-0038 column set on a live DB
      // that has not been migrated yet — leave/early-leave deductions are then 0.)
      const adData = await loadAttendanceDays(tenantId, unapprovedSheets, first, nextFirst)

      const daysByEmployee = new Map<string, AttendanceDay[]>()
      for (const row of adData) {
        const arr = daysByEmployee.get(row.employee_id)
        // 請假扣薪依請假日套用當時法規（年資、病假 30 日額度等逐人不同；services/leave-pay-context.ts）。
        const day = toAttendanceDay(row, inputs.leavePayByEmployee?.get(row.employee_id) ?? deductRateByCode)
        if (arr) arr.push(day)
        else daysByEmployee.set(row.employee_id, [day])
      }
      // 規則「未核准不計入」（2026-12-24，預設關）：沒有核准月表的人在這裡排除（HR 在月表覆寫過的日子照覆寫計，與月表試算相同）；有快照的人核准當下已排除。
      if (resolveOvertimeExcludeUnapproved(rules)) {
        await applyUnapprovedOvertimePolicy(tenantId, period, unapprovedSheets, daysByEmployee)
      }
      for (const [id, days] of snapshotDaysByEmployee) daysByEmployee.set(id, days)

      // --- 遲到說明（2026-10-11）：老闆決定「不影響全勤」的日子全勤不累計（lateExempt）；
      //     沒決定視為影響，並在回應 warnings 提醒 HR。快照的 payrollDays 在核准當下已凍結
      //     lateExempt（services/attendance-sheets.ts buildPayrollDays），這裡不再改。
      const lateReportsByEmployee = await loadLateReportsForPeriod(tenantId, period, employeeIds)
      for (const [id, days] of daysByEmployee) {
        if (snapshotDaysByEmployee.has(id)) continue
        const exempt = exemptDatesOf(lateReportsByEmployee.get(id))
        if (exempt.size > 0) daysByEmployee.set(id, days.map((d) => (exempt.has(d.date) ? { ...d, lateExempt: true } : d)))
      }
      const lateWarningFor = (id: string) => {
        const stillLate = new Set((daysByEmployee.get(id) ?? []).filter((d) => d.lateMinutes > 0).map((d) => d.date))
        const count = undecidedCountOf(lateReportsByEmployee.get(id), stillLate)
        const message = undecidedLateWarning(count)
        return message ? [{ employeeId: id, code: "late_reports_undecided" as const, count, message }] : []
      }

      // --- already-finalized payslips for this period (locked, skip) ----------
      const { data: finData, error: finErr } = await supabaseAdmin
        .from("payslips")
        .select("employee_id, status")
        .eq("tenant_id", tenantId)
        .in("employee_id", employeeIds)
        .eq("period", period)
        .eq("status", "finalized")
      if (finErr) {
        next(new Error(`POST /payroll/run (finalized check): ${finErr.message}`))
        return
      }
      const finalized = new Set((finData ?? []).map((r) => r.employee_id as string))

      // --- 薪資執行前閘門（2026-10-17）：與月表送出同一條 requireAnomalyAck 規則 ----------------
      // 這期月表上還有 error 級、沒填說明的日級異常（缺卡、七休一、例假出勤、單日超過 12 小時、月延長工時
      // 超過 46 小時…）→ 409，一張都不產生，列出待處理清單（已定案的人不擋）。HR 在月表該日填說明後再執行。
      if (resolvePayrollGates(rules).requireAnomalyAck) {
        const pending = await unacknowledgedErrorsForPeriod(
          tenantId,
          period,
          employeeIds.filter((id) => !finalized.has(id)),
        )
        if (pending.length > 0) {
          res.status(409).json({ error: "anomalies_unacknowledged", period, count: pending.length, anomalies: pending })
          return
        }
      }

      // --- 超額另計防重複給付（2026-10-17 驗收修正 N1）------------------------------------------
      // 月表沒核准（不是 approved/locked、沒有快照）的人，薪資改讀 attendance_days 的**全額**加班；
      // 此時若該期還有 source='beyond_cap' 的另計表草稿或已付款列，超額那段就會兩邊都付 → 409，一張都不產生。
      // 處理：重新核准月表（薪資改讀扣掉超額的快照，另計表依新分鐘重算）。已定稿的人不擋。
      {
        const pendingIds = unapprovedSheets.filter((id) => !finalized.has(id))
        if (pendingIds.length > 0) {
          const { data: bcData, error: bcErr } = await supabaseAdmin
            .from("overtime_settlements")
            .select("employee_id, status, minutes")
            .eq("tenant_id", tenantId)
            .eq("period", period)
            .eq("source", "beyond_cap")
            .in("employee_id", pendingIds)
            .in("status", ["draft", "paid"])
          if (bcErr) {
            if (!isMissingTableError(bcErr)) {
              next(new Error(`POST /payroll/run (overtime_settlements): ${bcErr.message}`))
              return
            }
            warnSchemaGapOnce("overtime_settlements", bcErr)
          } else if ((bcData ?? []).length > 0) {
            const settlements = (bcData ?? []).map((r) => ({
              employeeId: r.employee_id as string,
              status: r.status as string,
              minutes: Number(r.minutes) || 0,
            }))
            res.status(409).json({
              error: "beyond_cap_sheet_not_approved",
              period,
              message:
                "這些員工本期有「超過月加班上限另行給付」的紀錄，但出勤月表尚未核准——薪資會改用全額加班計算，與另計表重複給付。請先重新核准出勤月表再執行薪資。",
              count: settlements.length,
              settlements,
            })
            return
          }
        }
      }

      // --- compute + upsert each employee's payslip ---------------------------
      // `skipped` keeps its historical shape (employee ids) for existing
      // clients; `skippedDetails` says why (finalized | hourly_wage_missing).
      const skipped: string[] = []
      const skippedDetails: Array<{
        employeeId: string
        reason: "finalized" | "hourly_wage_missing" | "sheet_not_approved"
      }> = []
      // 設有保費規則卻沒填投保薪資的員工。引擎遇此情況會把保費算成 0
      // 而不會報錯，薪資單看起來正常但實發被高估——必須回報給呼叫端，
      // 否則錯誤會一路靜默到員工的存摺。
      const missingInsuredSalary: string[] = []
      // 適用勞退新制卻算不出月提繳工資的人（沒手填、時薪／日薪制當月本俸 0…）：雇主提撥與自提都 0，要列出來，不可靜默。
      const missingPensionWage: string[] = []
      const rows: Array<Record<string, unknown>> = []
      let adjustmentCount = 0 // 這次併進薪資單的一次性加減項（前期更正）筆數，回給畫面核對
      const negativeNetWarnings: Array<{
        employeeId: string
        code: "negative_net" | "unknown_leave_type" | "maternity_hire_date_missing" | "daily_wage_leave" | "insurance_not_covered" | "approved_amount_changed" | EmploymentWarning["code"]
        message: string
      }> = []
      // 和月表核准快照金額不同的人（誰、核准時、現在）；定案時要 HR 確認。
      const approvedDiffs: ApprovedAmountDiff[] = []
      // 投保薪資沒填、由系統自動對級距而扣勞健保的人與金額：HR 看得到誰是自動開始扣的。
      const autoInsuredSalary: Array<{
        employeeId: string
        /** 自動對到的投保薪資；null＝這一項不是自動（HR 有申報、不投保或本月不計費）。 */
        laborInsuredSalary: number | null
        healthInsuredSalary: number | null
        /** 從實發扣的自付額（由公司負擔＝0）。 */
        laborInsurance: number
        healthInsurance: number
      }> = []
      // 產假年資（2026-12-11 驗收）：本期有產假單但沒有到職日 → 無法判斷是否未滿 6 個月，照給並提醒 HR 補到職日。
      for (const id of inputs.maternityHireDateMissing ?? []) {
        negativeNetWarnings.push({
          employeeId: id,
          code: "maternity_hire_date_missing",
          message: "本期有產假／流產假，但員工資料沒有到職日：無法判斷是否到職未滿 6 個月（未滿應減半），已先照全薪計，請補到職日後重算",
        })
      }
      const now = new Date().toISOString()
      const reactivations = rules.insurance?.statutory ? await loadReactivations(tenantId, salaries.map((s) => s.employee_id)) : new Map<string, Reactivation[]>()
      for (const sal of salaries) {
        if (finalized.has(sal.employee_id)) {
          skipped.push(sal.employee_id)
          skippedDetails.push({ employeeId: sal.employee_id, reason: "finalized" })
          continue
        }
        if (requireApprovedSheet && !snapshotDaysByEmployee.has(sal.employee_id)) {
          skipped.push(sal.employee_id)
          skippedDetails.push({ employeeId: sal.employee_id, reason: "sheet_not_approved" })
          continue
        }
        if (
          rules.insurance &&
          !rules.insurance.statutory && // 法定規則：沒填＝自動對級距，算完才知道有沒有缺（下面 insuredSalaryMissing）
          (sal.labor_insured_salary == null || sal.health_insured_salary == null)
        ) {
          missingInsuredSalary.push(sal.employee_id)
        }
        // 個人開關「不計夜間加給」（employees.features.noNightPremium）：夜間分鐘歸 0、倍率 0——連已核准月表快照
        // 裡殘留的夜間分鐘也不計（services/employee-features.ts applyNightPolicy，月表試算用同一支）。
        const policy = applyNightPolicy(
          inputs.featuresByEmployee?.get(sal.employee_id),
          daysByEmployee.get(sal.employee_id) ?? [],
          rules,
        )
        const salaryInput = applyEmployeeSalaryPolicy(
          inputs.featuresByEmployee?.get(sal.employee_id),
          toSalaryStructure(
            sal,
            dependentsByEmployee.get(sal.employee_id) ?? 0,
            advanceRecoveryByEmployee.get(sal.employee_id) ?? 0,
          ),
        )
        let breakdown: ReturnType<typeof computePayslip>
        try {
          breakdown = computePayslip(
            policy.days,
            salaryInput,
            policy.rules,
            expensesByEmployee.get(sal.employee_id) ?? 0,
            allowancesByEmployee.get(sal.employee_id) ?? 0,
            // 一次性加減項（前期更正）：課稅補發進 gross、扣回進應扣、不課稅補發只加實發（引擎檔頭）。
            adjustmentsByEmployee.get(sal.employee_id) ?? [],
            // 員工固定津貼（2026-11-08）：當月有效的自動帶入；應稅進 gross、伙食費 2,400 內免稅只加實發（引擎檔頭）。
            { fixedAllowances: inputs.fixedAllowancesByEmployee?.get(sal.employee_id) ?? [], period },
          )
        } catch (err) {
          // The engine refuses to guess a wage (no hourly_wage AND no base
          // salary). Skip this employee, keep the batch going.
          logger.warn({ err, tenantId, employeeId: sal.employee_id, period }, "payroll run: employee skipped")
          skipped.push(sal.employee_id)
          skippedDetails.push({ employeeId: sal.employee_id, reason: "hourly_wage_missing" })
          continue
        }
        // 明細「請假扣款(code)」「給薪假工資(code)」改顯示假別中文名稱（2026-12-11 驗收）。
        relabelLeaveLines(breakdown, inputs.leaveNameByCode)
        adjustmentCount += breakdown.adjustments?.length ?? 0
        // 法定勞健保：投保薪資沒填、又算不出投保基數（時薪制缺每週時數…）或填了負數 → 勞保或健保沒扣，列出來給 HR 補。
        if (breakdown.insuredSalaryMissing) missingInsuredSalary.push(sal.employee_id)
        const insured = breakdown.insuredSalary
        let notCovered = false
        if (insured) {
          const laborAuto = insured.laborSource === "auto" && insured.laborDays > 0
          const healthAuto = insured.healthSource === "auto" && insured.healthCharged
          if (laborAuto || healthAuto) {
            autoInsuredSalary.push({
              employeeId: sal.employee_id,
              laborInsuredSalary: laborAuto ? insured.labor : null,
              healthInsuredSalary: healthAuto ? insured.health : null,
              laborInsurance: laborAuto ? breakdown.laborInsurance : 0,
              healthInsurance: healthAuto ? breakdown.healthInsurance : 0,
            })
          }
          // 本月不在保（已離職、尚未到職）卻有薪資單：沒扣勞健保，提醒 HR 核對到職日與離職日。
          const insuredHere = insured.laborSource !== "not_insured" || insured.healthSource !== "not_insured"
          if (insured.laborDays === 0 && insuredHere) {
            const p = sal.insured_period
            notCovered = true
            const reason = p?.ended ? "員工已停用但沒有離職日" : p?.from && p.from >= nextFirst ? `到職日 ${p.from} 晚於本月` : `${p?.active ? "狀態是在職，但" : ""}離職日 ${p?.to ?? ""} 早於本月`
            negativeNetWarnings.push({
              employeeId: sal.employee_id,
              code: "insurance_not_covered",
              message: `${reason}，本月沒扣勞健保；日期不對請到員工資料更正後重算`,
            })
          }
        }
        // 2026-01 起勞健保、勞退按在職日數計：到離職日缺漏或前後矛盾的人提醒 HR 核對（上面的整月沒扣已寫出離職日的不重複列）。
        if (rules.insurance?.statutory) {
          for (const w of employmentWarnings(sal.insured_period, period, reactivations.get(sal.employee_id)))
            if (!(notCovered && w.code === "active_with_end_date")) negativeNetWarnings.push({ employeeId: sal.employee_id, ...w })
        }
        if (breakdown.pensionWageMissing) missingPensionWage.push(sal.employee_id)
        const diff = approvedAmountDiffOf(sal.employee_id, approvedMoneyByEmployee.get(sal.employee_id), breakdown)
        if (diff) {
          approvedDiffs.push(diff)
          negativeNetWarnings.push({
            employeeId: sal.employee_id,
            code: "approved_amount_changed",
            message: `和出勤月表核准時的金額不同：${approvedDiffText(diff)}`,
          })
        }
        // 實發為負（例如扣回比當月薪資還大）：薪資單照算，但提醒 HR 確認金額。
        if (breakdown.net < 0) {
          negativeNetWarnings.push({
            employeeId: sal.employee_id,
            code: "negative_net",
            message: `實發為負數（${breakdown.net.toLocaleString("zh-TW")}）：請確認扣回等加減項的金額是否合理`,
          })
        }
        // 時薪制有假別代碼查不到的請假（2026-12-11）：當不給薪，提醒 HR 確認假別。
        if (breakdown.unknownLeaveCodes && breakdown.unknownLeaveCodes.length > 0) {
          negativeNetWarnings.push({
            employeeId: sal.employee_id,
            code: "unknown_leave_type",
            message: `假別不明（${breakdown.unknownLeaveCodes.join("、")}）：時薪制以不給薪計，請確認假單的假別`,
          })
        }
        // 日薪制的本俸只算有出勤的天數，有薪假、半薪假目前不會另外補回（既有算法未改）→ 請 HR 人工核對（2026-12-24）。
        const leaveMinutes = policy.days.reduce((sum, d) => sum + (d.leaves ?? []).reduce((x, l) => x + l.minutes, 0), 0)
        if ((sal.method ?? rules.payroll.method) === "by_attendance_days" && leaveMinutes > 0) {
          negativeNetWarnings.push({
            employeeId: sal.employee_id,
            code: "daily_wage_leave",
            message: `日薪制員工本期有請假 ${Math.round(leaveMinutes / 6) / 10} 小時：系統只依出勤天數計本俸，有薪假或半薪假應補的工資請人工核對`,
          })
        }
        rows.push({
          tenant_id: tenantId,
          employee_id: sal.employee_id,
          period,
          base: breakdown.base,
          overtime_pay: breakdown.overtimePay,
          night_pay: breakdown.nightPay,
          attendance_bonus: breakdown.attendanceBonus,
          gross: breakdown.gross,
          // 定稿時比對用：計算輸入的摘要（2026-12-24）、調薪中參照（2026-11-17；該月應適用的調薪中有沒有變）。
          breakdown: (() => {
            const ref = salaryRaiseRefOf(sal)
            return {
              ...breakdown,
              inputsRef: payslipInputsRef({
                period,
                rules: policy.rules,
                salary: salaryInput,
                fixedAllowances: inputs.fixedAllowancesByEmployee?.get(sal.employee_id) ?? [],
                allowances: allowancesByEmployee.get(sal.employee_id) ?? 0,
                expenses: expensesByEmployee.get(sal.employee_id) ?? 0,
              }),
              ...(ref ? { salaryRaiseRef: ref } : {}),
            }
          })(),
          status: "draft",
          updated_at: now,
        })
      }

      if (rows.length > 0) {
        const { error: upErr } = await supabaseAdmin
          .from("payslips")
          .upsert(rows, { onConflict: "tenant_id,employee_id,period" })
        if (upErr) {
          next(new Error(`POST /payroll/run (upsert): ${upErr.message}`))
          return
        }
      }

      // 定額補貼屬薪資所得，可能使該員需重新申報勞健保投保薪資。引擎不會
      // 自動調整保費（投保薪資是另行申報的級距，非從當月 gross 推算），
      // 故把本期有補貼的人列出來供 HR 覆核。
      // ⚠️ 自動判斷是否跨級距需要投保級距表，該表尚未匯入（見帳本待辦）。
      const allowanceReview = Array.from(allowancesByEmployee.entries())
        .filter(([, amount]) => amount > 0)
        .map(([employeeId, amount]) => ({ employeeId, allowanceTotal: amount }))

      // 固定津貼「計入投保」的人：底薪 ＋ 計入投保的固定津貼 > 目前勞保投保薪資 → 列出來供 HR 核對級距。
      // 投保薪資是 HR 申報的級距（salary_structures.labor_insured_salary），系統**不會**自動改，只提示。
      const insuredSalaryReview: Array<{
        employeeId: string
        baseSalary: number
        insurableAllowances: number
        total: number
        laborInsuredSalary: number | null
      }> = []
      for (const row of rows) {
        const id = row.employee_id as string
        const insurable = insurableFixedAllowanceTotal(inputs.fixedAllowancesByEmployee?.get(id) ?? [])
        if (insurable <= 0) continue
        const sal = inputs.salaryByEmployee.get(id)
        const baseSalary = Math.round(Number(sal?.base_salary ?? 0)) || 0
        const labor = sal?.labor_insured_salary != null ? Number(sal.labor_insured_salary) : null
        // 法定規則：沒填＝系統依薪資自動對級距、0＝不在本公司投保，都不需要核對。
        if (rules.insurance?.statutory && !labor) continue
        const total = baseSalary + insurable
        if (labor === null || total > labor) {
          insuredSalaryReview.push({ employeeId: id, baseSalary, insurableAllowances: insurable, total, laborInsuredSalary: labor })
        }
      }

      res.status(201).json({
        generated: rows.length,
        skipped,
        skippedDetails,
        missingInsuredSalary,
        autoInsuredSalary,
        approvedDiffs,
        missingPensionWage,
        allowanceReview,
        insuredSalaryReview,
        // 勞健保法定數值的提醒（尚待公告、該年度尚未內建）；沒有＝[]。
        statutoryWarnings: statutoryTwWarnings(period),
        adjustmentCount,
        unapprovedSheets,
        // 只提醒這次有產生薪資單的人（已定案／略過的不列）。
        warnings: [...employeeIds.filter((id) => !skipped.includes(id)).flatMap(lateWarningFor), ...negativeNetWarnings],
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /payslips?employeeId=&period=&scope= — list payslips.
 *
 * Role-based scoping on top of the always-on tenant filter:
 *   • ?scope=mine → any role, only the caller's OWN payslips（走下面「其他角色」
 *     同一條路徑、忽略 employeeId；HR 帳號在員工前台不再看到全公司的薪資單）。
 *   • HR admin / platform admin → whole tenant; honours an optional employeeId.
 *   • Any other role → forced to their OWN employee row regardless of the
 *     employeeId param (passing someone else's id reveals nothing).
 *
 * Uses supabaseAdmin (bypasses RLS); the explicit filters are the load-bearing
 * guard. Optional period filters to a single 'YYYY-MM'.
 */
payrollRouter.get(
  "/payslips",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }

    const parsed = listQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const { employeeId, period, scope } = parsed.data

    try {
      const self = await resolveSelf(tenantId, userId)
      const isHr = isHrRole(self?.role)

      let query = supabaseAdmin.from("payslips").select(await payslipSelectCols()).eq("tenant_id", tenantId)

      if (isHr && scope !== "mine") {
        if (employeeId) query = query.eq("employee_id", employeeId)
      } else {
        // Non-HR (or scope=mine): always pinned to self. No employee row →
        // impossible filter → empty result (never another user's data).
        query = query.eq("employee_id", self?.id ?? "00000000-0000-0000-0000-000000000000")
      }

      if (period) query = query.eq("period", period)

      const { data, error } = await query.order("period", { ascending: false })
      if (error) {
        next(new Error(`GET /payslips: ${error.message}`))
        return
      }
      // 固定津貼／勞退設定（2026-11-08）：HR 看的草稿薪資單，內嵌的津貼或勞退設定跟現在不一致 → 標
      // fixed_allowances_stale／pension_settings_stale（要重新執行）。只看本次查詢的期別；查不到就不標、記 log，列表照常回。
      let rows = (data ?? []) as unknown as Array<Record<string, unknown>>
      if (isHr && scope !== "mine" && rows.some((r) => r.status === "draft")) {
        const drafts = rows.filter((r) => r.status === "draft")
        const ids = [...new Set(drafts.map((r) => String(r.employee_id)))]
        const periods = period ? [period] : [...new Set(drafts.map((r) => String(r.period)))]
        const stale = new Map((await staleDraftPayslipsSafe(tenantId, ids, periods)).map((x) => [x.payslipId, x.reasons]))
        rows = rows.map((r) => {
          const reasons = stale.get(String(r.id))
          if (!reasons) return r
          return {
            ...r,
            ...(reasons.includes("fixed_allowances") ? { fixed_allowances_stale: true } : {}),
            ...(reasons.includes("pension_settings") ? { pension_settings_stale: true } : {}),
          }
        })
      }
      res.status(200).json({ payslips: rows })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /payslips/:id — a single payslip with its full breakdown.
 *
 * Visible to the owning employee or any HR admin in the tenant; anyone else (or
 * a cross-tenant id) gets 404 (not 403 — we don't reveal existence). The tenant
 * + ownership filter is the load-bearing guard (supabaseAdmin bypasses RLS).
 */
payrollRouter.get(
  "/payslips/:id",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const { id } = req.params

    try {
      const self = await resolveSelf(tenantId, userId)
      const isHr = isHrRole(self?.role)

      const { data, error } = await supabaseAdmin
        .from("payslips")
        .select(await payslipSelectCols())
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .maybeSingle()
      if (error) {
        next(new Error(`GET /payslips/${id}: ${error.message}`))
        return
      }

      // Not found, or found but not the caller's and caller isn't HR → 404.
      // （select 欄位是執行期字串，PostgREST 的型別推不出來 → 轉成已知形狀。）
      const payslip = data as unknown as { employee_id: string } | null
      if (!payslip || (!isHr && payslip.employee_id !== self?.id)) {
        res.status(404).json({ error: "not_found" })
        return
      }
      res.status(200).json({ payslip })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /payslips/:id/finalize-check — 定案前要給人看的內容（HR；MCP 確認頁用，services/mcp/pending-target.ts）：
 * `{ period, status, employeeName, net, outdated, differences }`。只讀不寫。
 */
payrollRouter.get(
  "/payslips/:id/finalize-check",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const { data, error } = await supabaseAdmin
        .from("payslips")
        .select("id, status, period, employee_id, breakdown")
        .eq("tenant_id", tenantId)
        .eq("id", req.params.id)
        .maybeSingle()
      if (error) throw new Error(`GET /payslips/${req.params.id}/finalize-check: ${error.message}`)
      if (!data) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const employeeId = data.employee_id as string
      const { data: emp, error: empErr } = await supabaseAdmin.from("employees").select("name").eq("tenant_id", tenantId).eq("id", employeeId).maybeSingle()
      if (empErr) throw new Error(`GET /payslips/${req.params.id}/finalize-check (employee): ${empErr.message}`)
      const review = data.status === "finalized" ? null : await reviewDraft(tenantId, employeeId, data.period as string, data.breakdown)
      res.json({
        period: data.period,
        status: data.status,
        employeeName: (emp?.name as string | undefined) ?? null,
        net: (data.breakdown as { net?: number } | null)?.net ?? null,
        outdated: review?.outdated ?? null,
        differences: review?.approvedDiff ? [review.approvedDiff] : [],
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /payslips/:id/finalize — HR admin locks a draft payslip
 * (status draft → finalized). A finalized payslip is excluded from future
 * payroll runs (they skip it). Already-finalized → 409; missing/cross-tenant →
 * 404. Tenant-scoped via res.locals.tenantId. 該月已發薪鎖定 → 409 period_closed。
 * 一次性加減項（前期更正）有異動而草稿沒重新執行薪資作業 → 409 adjustments_stale（見 routes/payroll-adjustments.ts）。
 * 草稿算完之後規則、薪資、投保、津貼、公司負擔、到離職日任一有變（或草稿沒有輸入摘要）→ 409 payslip_outdated（一定要重跑薪資）。
 * 金額和月表核准時不同 → 409 `{ error: "approved_amount_changed", message, differences: [ApprovedAmountDiff] }`；
 * 看過後把那一筆差異原樣放進 `{ confirmApprovedDiff }` 再送才定案；金額又變了就再回 409（services/payslip-finalize-checks.ts）。
 */
payrollRouter.post(
  "/payslips/:id/finalize",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const { id } = req.params
    const parsed = finalizeSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    try {
      const { data: existing, error: selErr } = await supabaseAdmin
        .from("payslips")
        .select("id, status, period, employee_id, breakdown")
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .maybeSingle()
      if (selErr) {
        next(new Error(`POST /payslips/${id}/finalize (select): ${selErr.message}`))
        return
      }
      if (!existing) {
        res.status(404).json({ error: "not_found" })
        return
      }
      // 發薪鎖定：該月已結算 → 409 period_closed（結算時在職且有薪資結構的人薪資單都已定稿；
      // 這裡擋的是不在職者的草稿之類的殘列，不讓已結算月份的薪資單狀態再被改動）。
      await assertPeriodOpen(tenantId, existing.period as string)
      if (existing.status === "finalized") {
        res.status(409).json({ error: "already_finalized" })
        return
      }
      // 一次性加減項（前期更正）有異動、草稿還沒跟上 → 擋下來請先重新執行薪資作業。不擋的話，定稿之後這個月就不能再改，
      // 那筆補發／扣回會永遠沒進薪資單（services/payroll-adjustments.ts 的 adjustmentsStale）。
      // 固定津貼（2026-11-08）比照加減項：執行薪資之後改了津貼、草稿還沒跟上 → 擋下來請先重新執行。
      if (typeof existing.employee_id === "string") {
        const currentFixed = await loadFixedAllowancesByEmployee(tenantId, existing.period as string, [existing.employee_id])
        if (fixedAllowancesStale(embeddedFixedAllowancesOf(existing.breakdown), currentFixed.get(existing.employee_id))) {
          res.status(409).json({
            error: "fixed_allowances_stale",
            period: existing.period,
            message: `${existing.period as string} 的固定津貼有異動，薪資單還沒跟上，請先回薪資作業重新執行 ${existing.period as string} 的薪資再定稿`,
          })
          return
        }
        // 勞退設定（手填提繳工資、適用新制）在執行薪資之後改過 → 同樣擋（雇主提撥率是規則參數，不比）。
        const effective = await currentPensionSettings(tenantId, existing.employee_id, existing.period as string)
        // 調薪中（2026-11-17）：草稿之後才開始／取消／完成調薪 → 擋下來請重跑。
        if (salaryRaiseStale(existing.breakdown, salaryRaiseRefOf(effective as never))) {
          res.status(409).json({
            error: "salary_raise_stale",
            period: existing.period,
            message: `${existing.period as string} 之後員工的「調薪中」狀態有異動（開始／取消／完成），薪資單還沒跟上，請先重新執行 ${existing.period as string} 的薪資再定稿`,
          })
          return
        }
        if (pensionSettingsStale(existing.breakdown, effective)) {
          res.status(409).json({
            error: "pension_settings_stale",
            period: existing.period,
            message: `${existing.period as string} 之後員工的勞退月提繳工資或「適用勞退新制」有異動，薪資單還沒跟上，請先重新執行 ${existing.period as string} 的薪資再定稿`,
          })
          return
        }
      }
      if (typeof existing.employee_id === "string") {
        const current = await loadAdjustmentsByEmployee(tenantId, existing.period as string, [existing.employee_id])
        if (adjustmentsStale(embeddedAdjustmentsOf(existing.breakdown), current.get(existing.employee_id))) {
          res.status(409).json({
            error: "adjustments_stale",
            period: existing.period,
            message: `${existing.period as string} 的加減項（前期更正）有異動，薪資單還沒跟上，請先回薪資作業重新執行 ${existing.period as string} 的薪資再定稿`,
          })
          return
        }
      }

      let approvedDiff: ApprovedAmountDiff | null = null
      if (typeof existing.employee_id === "string") {
        const period = existing.period as string
        const review = await reviewDraft(tenantId, existing.employee_id, period, existing.breakdown)
        const { outdated } = review
        if (outdated) {
          res.status(409).json({
            error: "payslip_outdated",
            period,
            message: `${outdated}，這張草稿是舊的計算結果，請先重新執行 ${period} 的薪資再定稿`,
          })
          return
        }
        approvedDiff = review.approvedDiff
        const seen = parsed.data.confirmApprovedDiff
        if (approvedDiff && !(seen && sameApprovedDiff(seen, approvedDiff))) {
          res.status(409).json({
            error: "approved_amount_changed",
            period,
            message: `${seen ? "你確認之後金額又有變動。" : ""}和出勤月表核准時的金額不同：${approvedDiffText(approvedDiff)}。請確認後再定稿`,
            differences: [approvedDiff],
          })
          return
        }
      }

      const { data: updated, error: updErr } = await supabaseAdmin
        .from("payslips")
        .update({ status: "finalized", updated_at: new Date().toISOString() })
        .eq("tenant_id", tenantId)
        .eq("id", id)
        // 冪等（2026-12-17）：只有草稿能定稿。上面讀到草稿之後、這裡更新之前被別人先定稿 → 0 列 → 409，不重寫稽核紀錄。
        .eq("status", "draft")
        .select("id, status, employee_id, period, breakdown")
        .maybeSingle()
      if (updErr) {
        next(new Error(`POST /payslips/${id}/finalize (update): ${updErr.message}`))
        return
      }
      if (!updated) {
        res.status(409).json({ error: "already_finalized" })
        return
      }
      // 更新之後再比對一次加減項：上面「檢查」與這裡「更新」之間剛好有人新增／修改／刪除的話，退回草稿並回 409
      // （另一邊的加減項端點也會在寫入後查一次是否已定稿並還原——兩邊至少有一邊會發現，不會有補發漏進已定稿的薪資單）。
      if (typeof updated.employee_id === "string") {
        const empId = updated.employee_id as string
        const revertToDraft = async () =>
          supabaseAdmin
            .from("payslips")
            .update({ status: "draft", updated_at: new Date().toISOString() })
            .eq("tenant_id", tenantId)
            .eq("id", id)
            .eq("status", "finalized")
        // 二次檢查本身失敗（讀不到加減項／固定津貼／勞退設定）：不能確定沒有異動 → 先退回草稿再回 500，不留下沒驗過的定稿。
        let stale: "adjustments_stale" | "fixed_allowances_stale" | "pension_settings_stale" | "salary_raise_stale" | "payslip_outdated" | null = null
        try {
          const after = await loadAdjustmentsByEmployee(tenantId, updated.period as string, [empId])
          const afterFixed = await loadFixedAllowancesByEmployee(tenantId, updated.period as string, [empId])
          const afterPension = await currentPensionSettings(tenantId, empId, updated.period as string)
          if (adjustmentsStale(embeddedAdjustmentsOf(existing.breakdown), after.get(empId))) stale = "adjustments_stale"
          else if (fixedAllowancesStale(embeddedFixedAllowancesOf(existing.breakdown), afterFixed.get(empId))) stale = "fixed_allowances_stale"
          else if (pensionSettingsStale(existing.breakdown, afterPension)) stale = "pension_settings_stale"
          else if (salaryRaiseStale(existing.breakdown, salaryRaiseRefOf(afterPension as never))) stale = "salary_raise_stale"
          // 檢查與更新之間剛好被重新執行（金額可能和 HR 看過的不同），或輸入又變了。
          else if (stableStringify(updated.breakdown) !== stableStringify(existing.breakdown)) stale = "payslip_outdated"
          else if ((await reviewDraft(tenantId, empId, updated.period as string, updated.breakdown)).outdated) stale = "payslip_outdated"
        } catch (checkErr) {
          const { error: revertErr } = await revertToDraft()
          logger.error(
            { err: checkErr, tenantId, payslipId: id, reverted: !revertErr, revertError: revertErr?.message },
            "finalize: post-update re-check failed — reverted to draft",
          )
          next(
            new Error(
              revertErr
                ? `POST /payslips/${id}/finalize (re-check): 定稿後複查失敗，且薪資單無法自動退回草稿，請人工確認`
                : `POST /payslips/${id}/finalize (re-check): 定稿後複查失敗，薪資單已退回草稿，請稍後再試`,
            ),
          )
          return
        }
        if (stale) {
          const { error: revertErr } = await revertToDraft()
          if (revertErr) {
            // 退不回草稿：不能回 409 假裝沒定稿（薪資單其實是 finalized、加減項卻沒跟上）。記 log、回 500，請人工處理。
            logger.error({ tenantId, payslipId: id, reason: revertErr.message, stale }, "finalize: inputs changed during finalize and revert to draft FAILED — needs manual check")
            next(new Error(`POST /payslips/${id}/finalize (revert): 薪資輸入在定稿時有異動，但薪資單無法自動退回草稿，請人工確認`))
            return
          }
          logger.warn({ tenantId, payslipId: id, stale }, "finalize: inputs changed during finalize, reverted to draft")
          const what =
            stale === "adjustments_stale"
              ? "加減項（前期更正）"
              : stale === "fixed_allowances_stale"
                ? "固定津貼"
                : stale === "salary_raise_stale"
                  ? "「調薪中」狀態"
                  : stale === "payslip_outdated"
                    ? "薪資計算資料"
                    : "勞退月提繳工資或「適用勞退新制」"
          res.status(409).json({
            error: stale,
            period: updated.period,
            message: `${updated.period as string} 的${what}剛好有異動，薪資單已退回草稿，請重新執行薪資再定稿`,
          })
          return
        }
      }
      // 薪資定稿 → 同員同月 approved 的出勤月表轉 locked（P1）。表未遷移或
      // 沒有核准月表就略過；鎖定失敗不影響已定稿的薪資單，只記 log。
      let sheetLocked = false
      try {
        const locked = await lockApprovedSheetFor(tenantId, updated.employee_id as string, updated.period as string)
        sheetLocked = locked?.status === "locked"
      } catch (err) {
        if (!(err instanceof SheetError && err.code === "sheets_not_migrated")) {
          logger.warn({ err, tenantId, payslipId: id }, "finalize: attendance sheet not locked")
        }
      }
      await writeAuditLog({
        tenantId,
        tableName: "payslips",
        recordId: updated.id as string,
        action: "UPDATE",
        oldRow: { status: existing.status },
        newRow: { status: "finalized", employee_id: updated.employee_id, period: updated.period, sheet_locked: sheetLocked, ...(approvedDiff ? { confirmed_approved_diff: { seen: parsed.data.confirmApprovedDiff, finalNet: approvedDiff.currentNet } } : {}) },
        context: "POST /payslips/:id/finalize — 薪資單定稿",
      })
      res.status(200).json({ id: updated.id, status: updated.status, sheetLocked })
    } catch (err) {
      next(err)
    }
  },
)

/* ──────────────────────────────────────────────────────────────────────
 * M3 薪資條 Email 一鍵寄送（2026-09-23）
 *
 * 只寄**已定稿**的薪資單（draft 還會被重算，寄出去就收不回來）；Resend 未設定
 * （`RESEND_API_KEY` 沒給）→ 409 `mail_not_configured`，不要假裝寄成功。
 * 收件地址解析與通知投遞同一條：`employee_profiles.company_email ??
 * personal_email ?? auth email`（services/notification-delivery.ts:189-193）；
 * 三者皆無 → 這張跳過（單張 409 `no_recipient`、批次列在 skipped）。
 * 寄出後寫 `sent_at`／`sent_to`（migration 0050），ESS 端顯示「已寄至 …」。
 * ────────────────────────────────────────────────────────────────────── */

const sendBatchSchema = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM"),
})

interface PayslipRow {
  id: string
  employee_id: string
  period: string
  base: string | number | null
  overtime_pay: string | number | null
  night_pay: string | number | null
  attendance_bonus: string | number | null
  gross: string | number | null
  status: string
  breakdown: PayslipBreakdownLike | null
}

interface RecipientInfo {
  to: string | null
  name: string
  empNo: string | null
}

/**
 * 一次解出多位員工的收件資訊（姓名／工號／email）。auth email 要逐人查
 * （`auth.admin.getUserById` 沒有批次版），只有在 profile 兩個信箱都沒有時才查。
 */
async function resolveRecipients(
  tenantId: string,
  employeeIds: string[],
): Promise<Map<string, RecipientInfo>> {
  const out = new Map<string, RecipientInfo>()
  if (employeeIds.length === 0) return out

  const { data: empData, error: empErr } = await supabaseAdmin
    .from("employees")
    .select("id, name, emp_no, user_id")
    .eq("tenant_id", tenantId)
    .in("id", employeeIds)
  if (empErr) throw new Error(`resolveRecipients (employees): ${empErr.message}`)
  const employees = (empData ?? []) as Array<{ id: string; name: string | null; emp_no: string | null; user_id: string | null }>

  const { data: profData, error: profErr } = await supabaseAdmin
    .from("employee_profiles")
    .select("employee_id, company_email, personal_email")
    .eq("tenant_id", tenantId)
    .in("employee_id", employeeIds)
  if (profErr && !isMissingTableError(profErr)) {
    throw new Error(`resolveRecipients (profiles): ${profErr.message}`)
  }
  const profiles = new Map<string, { company_email: string | null; personal_email: string | null }>()
  for (const p of (profData ?? []) as Array<{ employee_id: string; company_email: string | null; personal_email: string | null }>) {
    profiles.set(p.employee_id, { company_email: p.company_email, personal_email: p.personal_email })
  }

  for (const e of employees) {
    const p = profiles.get(e.id)
    let to = p?.company_email ?? p?.personal_email ?? null
    if (!to && e.user_id) {
      const { data, error } = await supabaseAdmin.auth.admin.getUserById(e.user_id)
      if (!error) to = data.user?.email ?? null
    }
    out.set(e.id, { to, name: e.name ?? e.id.slice(0, 8), empNo: e.emp_no })
  }
  return out
}

/** 寄一張並回寫 sent_at／sent_to；回傳實際收件地址。 */
async function sendOnePayslip(
  tenantId: string,
  row: PayslipRow,
  recipient: RecipientInfo,
  tenantName: string | null,
): Promise<{ sentAt: string; sentTo: string }> {
  const input = {
    payslip: row,
    employeeName: recipient.name,
    empNo: recipient.empNo,
    breakdown: row.breakdown ?? {},
    appName: tenantName,
    onlineUrl: `${webUrl()}/ess/payslips`,
  }
  await sendMail({
    to: recipient.to as string,
    subject: payslipMailSubject(row.period),
    text: renderPayslipText(input),
    html: renderPayslipHtml(input),
  })
  const sentAt = new Date().toISOString()
  const { error } = await supabaseAdmin
    .from("payslips")
    .update({ sent_at: sentAt, sent_to: recipient.to, updated_at: sentAt })
    .eq("tenant_id", tenantId)
    .eq("id", row.id)
  // 欄位還沒套遷移：信已經寄出去了，不要因此回 500；記一次 log 就好。
  if (error && !isMissingColumnError(error)) throw new Error(`payslip send (mark sent): ${error.message}`)
  if (error) warnSchemaGapOnce("payslips.sent_at", error)
  return { sentAt, sentTo: recipient.to as string }
}

/** 租戶名稱（信尾署名）；查不到就不署名。 */
async function tenantNameOf(tenantId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin.from("tenants").select("name").eq("id", tenantId).maybeSingle()
  if (error) return null
  return (data?.name as string | undefined) ?? null
}

const payslipSendCols =
  "id, employee_id, period, base, overtime_pay, night_pay, attendance_bonus, gross, status, breakdown"

/**
 * POST /payslips/:id/send — 把一張已定稿的薪資單寄給本人。
 * 404 查無／跨租戶；409 `not_finalized`（草稿）；409 `mail_not_configured`
 * （Resend 未設）；409 `no_recipient`（三種信箱都沒有）。
 */
payrollRouter.post(
  "/payslips/:id/send",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const { id } = req.params
    try {
      const { data, error } = await supabaseAdmin
        .from("payslips")
        .select(payslipSendCols)
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .maybeSingle()
      if (error) {
        next(new Error(`POST /payslips/${id}/send (select): ${error.message}`))
        return
      }
      if (!data) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const row = data as unknown as PayslipRow
      if (row.status !== "finalized") {
        res.status(409).json({ error: "not_finalized", message: "只有已定案的薪資單可以寄送" })
        return
      }
      if (!isMailConfigured()) {
        res.status(409).json({ error: "mail_not_configured", message: "尚未設定 RESEND_API_KEY" })
        return
      }
      const recipients = await resolveRecipients(tenantId, [row.employee_id])
      const recipient = recipients.get(row.employee_id)
      if (!recipient?.to) {
        res.status(409).json({ error: "no_recipient", message: "這位同仁沒有可用的 email（公司／個人／登入帳號皆無）" })
        return
      }
      const sent = await sendOnePayslip(tenantId, row, recipient, await tenantNameOf(tenantId))
      await writeAuditLog({
        tenantId,
        tableName: "payslips",
        recordId: row.id,
        action: "UPDATE",
        oldRow: { sent_at: null },
        newRow: { sent_at: sent.sentAt, sent_to: sent.sentTo, period: row.period, employee_id: row.employee_id },
        context: "POST /payslips/:id/send — 薪資條 Email 寄送",
      })
      res.status(200).json({ id: row.id, sentAt: sent.sentAt, sentTo: sent.sentTo })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /payslips/send-batch {period} — 該期別所有已定稿薪資單逐張寄送。
 * 回 `{ sent, skipped:[{id, employeeId, reason}] }`；reason：`not_finalized`
 * （草稿）、`no_recipient`（沒有信箱）、`send_failed`（Resend 回錯，含訊息）。
 * 一張失敗不影響其他張——HR 拿 skipped 清單補寄。
 */
payrollRouter.post(
  "/payslips/send-batch",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = sendBatchSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { period } = parsed.data
    if (!isMailConfigured()) {
      res.status(409).json({ error: "mail_not_configured", message: "尚未設定 RESEND_API_KEY" })
      return
    }
    try {
      const { data, error } = await supabaseAdmin
        .from("payslips")
        .select(payslipSendCols)
        .eq("tenant_id", tenantId)
        .eq("period", period)
      if (error) {
        next(new Error(`POST /payslips/send-batch (select): ${error.message}`))
        return
      }
      const rows = (data ?? []) as unknown as PayslipRow[]
      const skipped: Array<{ id: string; employeeId: string; reason: string; message?: string }> = []
      const finalized = rows.filter((r) => {
        if (r.status === "finalized") return true
        skipped.push({ id: r.id, employeeId: r.employee_id, reason: "not_finalized" })
        return false
      })

      const recipients = await resolveRecipients(tenantId, finalized.map((r) => r.employee_id))
      const tenantName = await tenantNameOf(tenantId)
      const sentIds: string[] = []
      for (const row of finalized) {
        const recipient = recipients.get(row.employee_id)
        if (!recipient?.to) {
          skipped.push({ id: row.id, employeeId: row.employee_id, reason: "no_recipient" })
          continue
        }
        try {
          await sendOnePayslip(tenantId, row, recipient, tenantName)
          sentIds.push(row.id)
        } catch (err) {
          logger.warn({ err, tenantId, payslipId: row.id, period }, "payslip send-batch: 一張寄送失敗")
          skipped.push({
            id: row.id,
            employeeId: row.employee_id,
            reason: "send_failed",
            message: err instanceof Error ? err.message.slice(0, 200) : String(err),
          })
        }
      }

      await writeAuditLog({
        tenantId,
        tableName: "payslips",
        action: "UPDATE",
        newRow: { period, sent: sentIds.length, skipped: skipped.length },
        context: "POST /payslips/send-batch — 薪資條批次 Email 寄送",
      })
      res.status(200).json({ period, sent: sentIds.length, sentIds, skipped })
    } catch (err) {
      next(err)
    }
  },
)
