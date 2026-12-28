import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { canSeePayrollMoney } from "../middleware/capability.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin, requireFinance } from "../middleware/role.js"
import { mapLimit } from "../lib/map-limit.js"
import { isHrRole, isFinanceRole, managedDeptIds, resolveSelf, type SelfEmployee } from "../middleware/scope.js"
import { actorIsInactive } from "../lib/actor-status.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { todayKey, monthRangeKeys, dayWindowUtc } from "../lib/tz.js"
import {
  SheetError,
  approveSheet,
  findSheet,
  generateSheets,
  listSheets,
  loadSheet,
  patchSheetDay,
  patchedDayOvertime,
  recomputeSheet,
  reopenSheet,
  returnSheet,
  reviewSheet,
  sheetViewFromRow,
  submitSheet,
  type SheetRow,
} from "../services/attendance-sheets.js"
import type { SheetStatus } from "../services/attendance-sheet-types.js"
import { unsettledApprovedLeaveIdsOverlapping, tenantBlocksApproveOnUnsettledLeave } from "../services/leave-settlement.js"
import { PeriodCloseError, listPeriodCloses, listSheetSnapshots } from "../services/backup-snapshot.js"
import { assertPeriodOpen, isPeriodClosed } from "../services/period-lock.js"

export const attendanceSheetsRouter = Router()

/**
 * 出勤月表（亞斯特 P1）— 月結流程的 HTTP 面。
 *
 *   POST  /attendance-sheets/generate            HR：結算＋產生／重算整月月表
 *   GET   /attendance-sheets?period=&status=&deptId=&anomaly=1&scope=mine
 *                                                HR 全部；主管：所管部門的員工（＋自己）；員工：自己
 *                                                （scope=mine：任何角色都走主管／員工範圍、忽略 deptId）
 *   GET   /attendance-sheets/:id                 同上範圍；`money` 只給 HR
 *   GET   /my/attendance-sheet?period=           本人；不存在且 period ≤ 當月 → 即時產生
 *   PATCH /attendance-sheets/:id/days/:date      本人（draft/returned）；HR（locked 前；approved 只能改註記）
 *                                                dinnerTaken（晚餐）改的是結算輸入：重算當天加班；approved 起不能改
 *   POST  /attendance-sheets/:id/submit          本人或 HR
 *   POST  /attendance-sheets/:id/review          manager_emp_id 本人或 HR
 *   POST  /attendance-sheets/:id/approve         HR
 *   POST  /attendance-sheets/batch-approve       HR：一鍵核准無異常的待核准月表（逐張走 approveSheet，略過不符合的）
 *   POST  /attendance-sheets/:id/return          主管或 HR
 *   POST  /attendance-sheets/:id/reopen          HR（approved → draft）
 *   POST  /attendance-sheets/:id/recompute       HR（僅 draft/returned）
 *
 * 發薪鎖定（2026-10-11）：該月已結算（period_closes closed）時，上面所有會寫入的動作（產生／重算／逐日修改／
 * 送出／審核／核准／退回／重開）一律 409 `{ error: "period_closed", period }`——守門放在 services/attendance-sheets.ts
 * 的各個函式（services/period-lock.ts），所以 cron、內部 job 也一樣。月結本身（鎖定／重新開放）已搬到
 * routes/payroll-periods.ts（POST /payroll-periods/:period/close、/reopen），這裡不再有 close-period／reopen-period。
 *
 * 錯誤一律 `{ error: '<code>', ...details }`；service 層的 SheetError 由
 * `sendSheetError` 對應 HTTP 狀態（404 not_found、409 invalid_transition /
 * sheet_not_editable / locked / version_conflict、400 anomalies_unacknowledged、
 * 503 sheets_not_migrated）。
 */

const periodRe = /^\d{4}-(0[1-9]|1[0-2])$/
const dateRe = /^\d{4}-\d{2}-\d{2}$/
// `:id` 不是 uuid（例如 P2 的 /attendance-sheets/export.xlsx）→ 交給下一個 router，
// 不要拿去查 DB 變成 500。
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STATUSES = ["draft", "submitted", "manager_reviewed", "approved", "locked", "returned"] as const

const generateSchema = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM"),
  employeeId: z.string().uuid().optional(),
})

const listQuerySchema = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM"),
  status: z.enum(STATUSES).optional(),
  deptId: z.string().uuid().optional(),
  anomaly: z.enum(["1", "0", "true", "false"]).optional(),
  // scope=mine：不論角色（含 HR／會計）都當成非財務角色——只列本人＋所管部門的員工，
  // 並忽略 deptId；ESS「待我審核」用。沒帶就是舊行為（財務角色全租戶；後台靠這個）。
  scope: z.enum(["mine"]).optional(),
})

const myQuerySchema = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM").optional(),
})

/** Exported for the unit test（override 非 null 必須帶 reason）。 */
export const dayPatchSchema = z
  .object({
    overtimeMinutesOverride: z.number().int().min(0).max(24 * 60).nullable().optional(),
    overrideReason: z.string().trim().max(250).nullable().optional(),
    content: z.string().trim().max(500).nullable().optional(),
    outingNote: z.string().trim().max(250).nullable().optional(),
    projectId: z.string().uuid().nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
    anomalyAck: z.string().trim().max(250).nullable().optional(),
    // 2026-10-17 晚餐勾選：true／false＝月表手動設定、null＝清掉回到下班卡勾選（寫完重算當天加班）。
    dinnerTaken: z.boolean().nullable().optional(),
  })
  .refine(
    (b) =>
      b.overtimeMinutesOverride == null ||
      (typeof b.overrideReason === "string" && b.overrideReason.trim().length > 0),
    { message: "override_reason_required", path: ["overrideReason"] },
  )

const reviewSchema = z.object({
  decision: z.enum(["approve", "return"]),
  comment: z.string().trim().max(500).optional(),
})

const reasonSchema = z.object({
  reason: z.string().trim().min(1).max(500),
})

function sendSheetError(res: Response, err: unknown, next: NextFunction): void {
  if (err instanceof SheetError) {
    res.status(err.httpStatus).json({ error: err.code, ...(err.details ?? {}) })
    return
  }
  next(err)
}

interface Caller {
  self: SelfEmployee
  /**
   * 月表的「HR 操作視角」：列全員、核准、退回、匯出。W4（業主決策 3 + §3.0 E）
   * 起**包含會計**——會計要做月底核對。
   */
  isHr: boolean
  /**
   * 月表 view 的 `money`（薪資試算）可見性。**只有真正的 HR**——會計看得到出勤
   * 數字但看不到薪資，這是決策 3 的分界線，不可以跟 isHr 合併。
   */
  canSeeMoney: boolean
}

/** 員工端回應拿掉 totals.columnNotes（2026-12-11 業主：ⓘ 計算說明只在後台）。 */
function withoutColumnNotes<T extends { totals: { columnNotes?: unknown } }>(view: T): T {
  if (view.totals.columnNotes === undefined) return view
  const { columnNotes: _omit, ...totals } = view.totals
  return { ...view, totals: totals as T["totals"] }
}

/** Resolve the caller's employee row; 403 not_an_employee when none. */
async function requireCaller(req: Request, res: Response): Promise<Caller | null> {
  const tenantId = res.locals.tenantId as string
  const userId = req.auth?.userId
  if (!userId) {
    res.status(401).json({ error: "unauthorized" })
    return null
  }
  const self = await resolveSelf(tenantId, userId)
  if (!self) {
    res.status(403).json({ error: "not_an_employee" })
    return null
  }
  return { self, isHr: isFinanceRole(self.role), canSeeMoney: await canSeePayrollMoney(tenantId, userId, self.role) }
}

/** Employee ids a non-HR caller may see: own + everyone in the departments they manage. */
async function visibleEmployeeIds(tenantId: string, self: SelfEmployee): Promise<string[]> {
  const deptIds = await managedDeptIds(tenantId, self)
  const ids = new Set<string>([self.id])
  if (deptIds.length > 0) {
    const { data, error } = await supabaseAdmin
      .from("employees")
      .select("id")
      .eq("tenant_id", tenantId)
      .in("dept_id", deptIds)
    if (error) throw new Error(`attendance-sheets (scope employees): ${error.message}`)
    for (const e of data ?? []) ids.add(e.id as string)
  }
  return Array.from(ids)
}

/**
 * 呼叫者是不是這張月表指定的主管（manager_emp_id）。非在職（停用／離職）的主管不算（2026-10-27 安全驗收 D）：
 * 不能再看、審核或退回部屬月表。
 */
function isAssignedManager(caller: Caller, sheet: Pick<SheetRow, "manager_emp_id">): boolean {
  return caller.self.active !== false && !actorIsInactive(caller.self) && !!sheet.manager_emp_id && sheet.manager_emp_id === caller.self.id
}

/** May the caller read this sheet? HR → yes; owner → yes; assigned manager → yes; dept manager → yes. */
async function canRead(tenantId: string, caller: Caller, sheet: SheetRow): Promise<boolean> {
  if (caller.isHr) return true
  if (sheet.employee_id === caller.self.id) return true
  if (isAssignedManager(caller, sheet)) return true
  const visible = await visibleEmployeeIds(tenantId, caller.self)
  return visible.includes(sheet.employee_id)
}

/**
 * B8：approve 前的即時（非快取）檢查——tenants.features.attendance
 * .blockApproveOnUnsettledLeave 為 true 時，若該員工在月表期間內仍有已核准但
 * 未核銷的假單則擋下（409 unsettled_leave）。刻意不看 sheet.month_anomalies
 * （那是上次 recompute 的快照——manager_reviewed 之後就不能再 recompute，核銷
 * 卻可能發生在最後一次 recompute 之後，approve 前必須查當下真值）。與
 * services/attendance-sheets.ts 的 computeAnomalies／unsettled_leave_in_period
 * 月級異常是同一件事的兩處判斷；查詢邏輯共用 services/leave-settlement.ts。
 *
 * 調查結論（任務要求先確認再動手）：這個檔案／服務目前唯一的「error 級異常
 * 自動擋下」機制是 services/attendance-sheets.ts submitSheet 內的
 * `resolvePayrollGates(rules).requireAnomalyAck` 檢查，但那條路只在
 * draft/returned → submitted 的轉場觸發、且只看**日級**異常（月表沒有月級
 * ack 欄，其註解明講「月級 error 只提示不擋」）。approve（manager_reviewed →
 * approved）完全不會經過那段邏輯，且我們這個新異常是月級的，本來就不會被
 * 該機制擋下。因此這裡在 HTTP 層另外补一個 409 檢查，不去動
 * services/attendance-sheets.ts 的 approveSheet（避開該檔案受保護的區域）。
 */
/**
 * 回擋下 approve 的假單 id（空陣列＝不擋）。409 body 要帶 `unsettledIds`／`count`，
 * HR 才知道去核銷哪幾張——跨月假單現在在月表那個月的核銷清單也看得到（期間重疊，
 * 見 services/leave-settlement.ts 檔頭），不會再出現「被擋卻找不到那張假單」。
 */
async function unsettledLeaveBlockingApprove(tenantId: string, sheet: SheetRow): Promise<string[]> {
  if (!(await tenantBlocksApproveOnUnsettledLeave(tenantId))) return []
  const tz = await getTenantTimezone(tenantId)
  const { from, to } = monthRangeKeys(sheet.period)
  const rangeStart = dayWindowUtc(from, tz).startIso
  const rangeEnd = dayWindowUtc(to, tz).endIso
  return unsettledApprovedLeaveIdsOverlapping(tenantId, sheet.employee_id, rangeStart, rangeEnd)
}

// ─────────────────────────────────────────────────────────────────────────────

attendanceSheetsRouter.post(
  "/attendance-sheets/generate",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = generateSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const result = await generateSheets({ tenantId, ...parsed.data })
      res.status(200).json(result)
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

attendanceSheetsRouter.get(
  "/attendance-sheets",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = listQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      const { period, status, deptId, anomaly, scope } = parsed.data
      const mine = scope === "mine"
      const employeeIds = caller.isHr && !mine ? undefined : await visibleEmployeeIds(tenantId, caller.self)
      const sheets = await listSheets(tenantId, {
        period,
        status: status as SheetStatus | undefined,
        deptId: mine ? undefined : deptId,
        anomaly: anomaly === "1" || anomaly === "true",
        employeeIds,
      })
      res.status(200).json({ sheets })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

/**
 * GET /my/attendance-sheet?period= — the caller's own sheet. Missing and the
 * period is not in the future → generate it on the spot (settle + build) so an
 * employee can always open the current month; a future period → 404.
 */
attendanceSheetsRouter.get(
  "/my/attendance-sheet",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = myQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      const tz = await getTenantTimezone(tenantId)
      const currentPeriod = todayKey(tz).slice(0, 7)
      const period = parsed.data.period ?? currentPeriod
      let sheet = await findSheet(tenantId, caller.self.id, period)
      if (!sheet) {
        if (period > currentPeriod) {
          res.status(404).json({ error: "not_found" })
          return
        }
        // 發薪鎖定：已結算的月份不再即時產生月表（結算前每位在職員工都有月表，沒有就是不在職）。
        if (await isPeriodClosed(tenantId, period)) {
          res.status(404).json({ error: "not_found" })
          return
        }
        await generateSheets({ tenantId, period, employeeId: caller.self.id })
        sheet = await findSheet(tenantId, caller.self.id, period)
        if (!sheet) {
          // 不在職於該月份（generate 會略過）→ 沒有月表可看。
          res.status(404).json({ error: "not_found" })
          return
        }
      }
      // 一律不回 money，HR 看自己的也一樣（薪資由薪資單呈現；草稿月份的試算金額不給本人看）。員工端也不回表頭計算說明。
      // 支出明細是本人自己的報銷（紙本下方「支出明細」），不是薪資試算 → 帶。
      const view = await sheetViewFromRow(tenantId, sheet, { includeMoney: false, hourlyLayout: true, includeExpenses: true })
      res.status(200).json({ sheet: withoutColumnNotes(view), timezone: tz })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

attendanceSheetsRouter.get(
  "/attendance-sheets/:id",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = String(req.params.id)
    if (!uuidRe.test(id)) {
      next()
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      const sheet = await loadSheet(tenantId, id)
      if (!(await canRead(tenantId, caller, sheet))) {
        res.status(404).json({ error: "not_found" })
        return
      }
      // 用剛才授權檢查過的那一列組表，不重讀。
      const view = await sheetViewFromRow(tenantId, sheet, { includeMoney: caller.canSeeMoney, hourlyLayout: true })
      // 表頭計算說明只給後台（HR／會計）；主管審核、本人查詢都是員工端，不回。
      res.status(200).json({ sheet: caller.isHr ? view : withoutColumnNotes(view) })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

/**
 * PATCH /attendance-sheets/:id/days/:date — manual fields of one day.
 *   • owner: draft / returned only（其他狀態 409 sheet_not_editable）
 *   • HR: any status before locked（approved 只能改註記，覆寫要先 reopen）
 *   • override 非 null 而無 reason → 400 override_reason_required
 */
attendanceSheetsRouter.patch(
  "/attendance-sheets/:id/days/:date",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = String(req.params.id)
    if (!uuidRe.test(id)) {
      next()
      return
    }
    const date = String(req.params.date)
    if (!dateRe.test(date)) {
      res.status(400).json({ error: "invalid_date" })
      return
    }
    const parsed = dayPatchSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      const reasonIssue = parsed.error.issues.find((i) => i.message === "override_reason_required")
      if (reasonIssue) {
        res.status(400).json({ error: "override_reason_required" })
        return
      }
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      const sheet = await loadSheet(tenantId, id)
      const isOwner = sheet.employee_id === caller.self.id
      if (!caller.isHr && !isOwner) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      // 加班分鐘覆寫＝人資確認（會直接計薪）；本人要報加班走加班單。
      if (!caller.isHr && parsed.data.overtimeMinutesOverride !== undefined) {
        res.status(403).json({ error: "overtime_override_hr_only", message: "加班時數只有人資可以調整，請改送加班申請單。" })
        return
      }
      // 發薪鎖定：已結算月的月表通常都是 locked，下面的 sheet_not_editable 會先答，所以這裡先擋、回
      // period_closed（patchSheetDay 在服務層也擋，其他呼叫端一樣）。
      await assertPeriodOpen(tenantId, sheet.period)
      if (sheet.status === "locked") {
        res.status(409).json({ error: "sheet_not_editable", status: sheet.status })
        return
      }
      if (!caller.isHr && sheet.status !== "draft" && sheet.status !== "returned") {
        res.status(409).json({ error: "sheet_not_editable", status: sheet.status })
        return
      }
      const day = await patchSheetDay(tenantId, sheet, date, parsed.data)
      // 分欄與計價說明照月表畫面同一套即時算法（存檔的 ot_tier* 可能是舊算法；2026-12-11）。
      const ot = await patchedDayOvertime(tenantId, sheet, day)
      res.status(200).json({
        day: {
          date: day.work_date,
          overtimeMinutesComputed: day.overtime_minutes_computed,
          overtimeMinutesOverride: day.overtime_minutes_override,
          overrideReason: day.override_reason,
          otTier1: ot.tier1,
          otTier2: ot.tier2,
          otTier3: ot.tier3,
          // 讀取失敗退回存檔欄位時不帶 otPricing（undefined＝前端保留原本的說明）；即時算出沒有說明才回 null。
          ...(ot.fromStored ? {} : { otPricing: ot.pricing ?? null }),
          content: day.content,
          outingNote: day.outing_note,
          projectId: day.project_id,
          note: day.note,
          anomalyAck: day.anomaly_ack,
          anomalies: day.anomalies,
        },
      })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

attendanceSheetsRouter.post(
  "/attendance-sheets/:id/submit",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = String(req.params.id)
    if (!uuidRe.test(id)) {
      next()
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      const sheet = await loadSheet(tenantId, id)
      if (!caller.isHr && sheet.employee_id !== caller.self.id) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const next_ = await submitSheet(tenantId, id, caller.self.id)
      res.status(200).json({ id: next_.id, status: next_.status, managerEmpId: next_.manager_emp_id })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

attendanceSheetsRouter.post(
  "/attendance-sheets/:id/review",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = String(req.params.id)
    if (!uuidRe.test(id)) {
      next()
      return
    }
    const parsed = reviewSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      const sheet = await loadSheet(tenantId, id)
      if (!caller.isHr && !isAssignedManager(caller, sheet)) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const next_ = await reviewSheet(tenantId, id, caller.self.id, parsed.data.decision, parsed.data.comment)
      res.status(200).json({ id: next_.id, status: next_.status })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

attendanceSheetsRouter.post(
  "/attendance-sheets/:id/approve",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = String(req.params.id)
    if (!uuidRe.test(id)) {
      next()
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      const sheet = await loadSheet(tenantId, id)
      // 發薪鎖定：已結算月先答 period_closed（approveSheet 在服務層也擋；這裡先擋，不讓下面的 unsettled_leave 搶先回答）。
      await assertPeriodOpen(tenantId, sheet.period)
      const unsettledIds = await unsettledLeaveBlockingApprove(tenantId, sheet)
      if (unsettledIds.length > 0) {
        res.status(409).json({ error: "unsettled_leave", unsettledIds, count: unsettledIds.length })
        return
      }
      const next_ = await approveSheet(tenantId, id, caller.self.id)
      // warnings：超過月加班上限另計的提示（例：缺薪資資料，金額未計）；沒有就是空陣列。
      res.status(200).json({ id: next_.id, status: next_.status, approvedAt: next_.approved_at, warnings: next_.warnings })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

const batchApproveSchema = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM"),
  sheetIds: z.array(z.string().uuid()).min(1).max(500),
})

/**
 * 批次核准的挑選（純函式，單元測試直接驗）：只挑「主管已審、完全無異常（error＋warn 皆 0）」，
 * 其餘逐張回略過原因。異常數與列表同一口徑（listSheets），不信任前端送來的判斷。
 */
export function planBatchApprove(
  items: readonly { id: string; status: SheetStatus; anomalyCount: { error: number; warn: number } }[],
  sheetIds: readonly string[],
): { readyIds: string[]; skipped: { id: string; reason: string; status?: SheetStatus }[] } {
  const byId = new Map(items.map((i) => [i.id, i]))
  const readyIds: string[] = []
  const skipped: { id: string; reason: string; status?: SheetStatus }[] = []
  for (const id of new Set(sheetIds)) {
    const item = byId.get(id)
    if (!item) skipped.push({ id, reason: "not_found" })
    else if (item.status !== "manager_reviewed") skipped.push({ id, reason: "not_ready", status: item.status })
    else if (item.anomalyCount.error + item.anomalyCount.warn > 0) skipped.push({ id, reason: "has_anomaly", status: item.status })
    else readyIds.push(id)
  }
  return { readyIds, skipped }
}

/**
 * 批次核准／代送同時處理幾張。每張是不同員工（同月每人只有一張）：快照序號依月表 id 編、超額另計列依員工＋月份、
 * 狀態以 version 樂觀鎖更新，彼此不相干。單張的錯誤在各張裡接住，不影響其他張。
 */
const BATCH_SHEET_CONCURRENCY = 4

type BatchSheetItem = { id: string; employeeId: string; employeeName: string; status: SheetStatus }
type ApprovedSheetItem = { id: string; employeeId: string; employeeName: string; warnings: string[] }
type SkippedSheetItem = { id: string; reason: string; status?: SheetStatus }

/** 批次裡核准一張；永不丟錯。 */
async function approveOneOfBatch(tenantId: string, item: BatchSheetItem, actorEmpId: string): Promise<{ approved: ApprovedSheetItem } | { skipped: SkippedSheetItem }> {
  const { id } = item
  try {
    // 與單張核准同一道未核銷假單檢查（租戶有開才擋），擋下就略過這張。
    const sheet = await loadSheet(tenantId, id)
    if ((await unsettledLeaveBlockingApprove(tenantId, sheet)).length > 0) return { skipped: { id, reason: "unsettled_leave", status: item.status } }
    const next_ = await approveSheet(tenantId, id, actorEmpId)
    return { approved: { id, employeeId: item.employeeId, employeeName: item.employeeName, warnings: next_.warnings } }
  } catch (err) {
    return { skipped: { id, reason: err instanceof SheetError ? err.code : "approve_failed", status: item.status } }
  }
}

/**
 * POST /attendance-sheets/batch-approve — 一鍵核准無異常的待核准月表（出勤統計表頁）。
 * 權限與單張核准相同（requireFinance）；已結算月整批 409 period_closed。
 * 逐張走 approveSheet（快照、超額另計、通知、audit trigger 全照單張），單張失敗只略過該張、
 * 回原因，不整批回滾——已核准的不會因後面一張出錯被假裝沒核准。
 */
attendanceSheetsRouter.post(
  "/attendance-sheets/batch-approve",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = batchApproveSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      await assertPeriodOpen(tenantId, parsed.data.period)
      const items = await listSheets(tenantId, { period: parsed.data.period })
      const itemById = new Map(items.map((i) => [i.id, i]))
      const { readyIds, skipped } = planBatchApprove(items, parsed.data.sheetIds)
      const approved: ApprovedSheetItem[] = []
      for (const r of await mapLimit(readyIds, BATCH_SHEET_CONCURRENCY, (id) => approveOneOfBatch(tenantId, itemById.get(id)!, caller.self.id))) {
        if ("approved" in r) approved.push(r.approved)
        else skipped.push(r.skipped)
      }
      res.status(200).json({ approved, skipped, approvedCount: approved.length, skippedCount: skipped.length })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)


// ─────────────────────────────────────────────────────────────────────────────
// 月結簡化（2026-12-27）：待確認同類批次填說明＋草稿批次代送（可連同無異常自動核准）。
// 原則：只省「逐人逐項點選」，不省判斷——
//   • 所有待確認類別都可勾選批次填說明（2026-12-28 使用者要求明細要有勾選框）；
//     非加班類前端預設不勾、說明必填，由管理員逐項勾選確認後才送。
//   • 已有說明的不覆寫；已鎖定的不動；逐日走 patchSheetDay（快照鏡射、audit trigger 同單筆）。
//   • 批次代送逐張走 submitSheet（重算、待確認閘門、代送通知寫明代送人同單張）；
//     自動核准只核「主管已審（或無主管直達）且完全無異常」的，逐張走 approveSheet。
// ─────────────────────────────────────────────────────────────────────────────

/** 預設全勾的待確認代碼：加班類（同一個「加班屬實」判斷）。其餘類別也可批次，
 *  但前端預設不勾、須管理員逐項勾選並填說明（batchable 一律 true，defaultChecked 區分）。 */
export const BATCH_ACK_CODES = new Set(["overtime_unapproved", "overtime_beyond_cap_unapproved", "monthly_ot_threshold"])

export interface UnackedItem {
  sheetId: string
  employeeId: string
  employeeName: string
  date: string
  code: string
  message: string
  status: SheetStatus
}

/** 批次填說明的挑選（純函式）：只挑目前仍未填說明、代碼相符、未鎖定的；其餘回略過原因。 */
export function planBatchAck(
  current: readonly UnackedItem[],
  code: string,
  requested: readonly { sheetId: string; date: string }[],
): { ready: UnackedItem[]; skipped: { sheetId: string; date: string; reason: string }[] } {
  const byKey = new Map(current.filter((i) => i.code === code).map((i) => [`${i.sheetId}|${i.date}`, i]))
  const ready: UnackedItem[] = []
  const skipped: { sheetId: string; date: string; reason: string }[] = []
  const seen = new Set<string>()
  for (const r of requested) {
    const key = `${r.sheetId}|${r.date}`
    if (seen.has(key)) continue
    seen.add(key)
    const item = byKey.get(key)
    if (!item) skipped.push({ ...r, reason: "already_done_or_not_found" })
    else if (item.status === "locked") skipped.push({ ...r, reason: "locked" })
    else ready.push(item)
  }
  return { ready, skipped }
}

/** 批次代送的挑選（純函式）：草稿／退回可代送；主管已審且無異常可直接核准（autoApprove 時）；其餘略過。 */
export function planBatchSubmit(
  items: readonly { id: string; status: SheetStatus; anomalyCount: { error: number; warn: number } }[],
  sheetIds: readonly string[],
  autoApprove: boolean,
): { submitIds: string[]; approveIds: string[]; skipped: { id: string; reason: string; status?: SheetStatus }[] } {
  const byId = new Map(items.map((i) => [i.id, i]))
  const submitIds: string[] = []
  const approveIds: string[] = []
  const skipped: { id: string; reason: string; status?: SheetStatus }[] = []
  for (const id of new Set(sheetIds)) {
    const item = byId.get(id)
    if (!item) skipped.push({ id, reason: "not_found" })
    else if (item.status === "draft" || item.status === "returned") submitIds.push(id)
    else if (autoApprove && item.status === "manager_reviewed" && item.anomalyCount.error + item.anomalyCount.warn === 0) approveIds.push(id)
    else skipped.push({ id, reason: item.status === "manager_reviewed" ? "has_anomaly" : "not_ready", status: item.status })
  }
  return { submitIds, approveIds, skipped }
}

/** 某月全部「error 級、未填說明」的日級待確認（與薪資閘門 unacknowledgedErrorsForPeriod 同口徑，另帶狀態與姓名）。 */
async function unackedItemsForPeriod(tenantId: string, period: string): Promise<UnackedItem[]> {
  const items = await listSheets(tenantId, { period })
  if (items.length === 0) return []
  const sheetById = new Map(items.map((i) => [i.id, i]))
  const out: UnackedItem[] = []
  const ids = items.map((i) => i.id)
  for (let c = 0; c < ids.length; c += 100) {
    const chunkIds = ids.slice(c, c + 100)
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabaseAdmin
        .from("attendance_sheet_days")
        .select("sheet_id, work_date, anomalies, anomaly_ack")
        .eq("tenant_id", tenantId)
        .in("sheet_id", chunkIds)
        .order("work_date", { ascending: true })
        .range(from, from + 999)
      if (error) throw new Error(`anomaly-groups (days): ${error.message}`)
      const rows = (data ?? []) as Array<{ sheet_id: string; work_date: string; anomalies: Array<{ code: string; severity: string; message: string }> | null; anomaly_ack: string | null }>
      for (const d of rows) {
        if (d.anomaly_ack && d.anomaly_ack.trim().length > 0) continue
        const sheet = sheetById.get(d.sheet_id)
        if (!sheet) continue
        for (const a of Array.isArray(d.anomalies) ? d.anomalies : []) {
          if (a.severity !== "error") continue
          out.push({ sheetId: d.sheet_id, employeeId: sheet.employeeId, employeeName: sheet.employeeName, date: d.work_date, code: a.code, message: a.message, status: sheet.status })
        }
      }
      if (rows.length < 1000) break
    }
  }
  return out
}

const anomalyGroupsQuerySchema = z.object({ period: z.string().regex(periodRe, "period must be YYYY-MM") })

/** GET /attendance-sheets/anomaly-groups?period= — 待確認依代碼分組（同類一次看清、一次處理）。財務角色。 */
attendanceSheetsRouter.get(
  "/attendance-sheets/anomaly-groups",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = anomalyGroupsQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    try {
      const items = await unackedItemsForPeriod(tenantId, parsed.data.period)
      const byCode = new Map<string, UnackedItem[]>()
      for (const i of items) byCode.set(i.code, [...(byCode.get(i.code) ?? []), i])
      const groups = [...byCode.entries()]
        .map(([code, list]) => ({
          code,
          message: list[0]?.message ?? code,
          count: list.length,
          people: new Set(list.map((i) => i.employeeId)).size,
          batchable: true,
          defaultChecked: BATCH_ACK_CODES.has(code),
          items: list.slice(0, 500),
          truncated: list.length > 500,
        }))
        .sort((a, b) => Number(b.defaultChecked) - Number(a.defaultChecked) || b.count - a.count)
      res.status(200).json({ period: parsed.data.period, total: items.length, groups })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

const batchAckSchema = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM"),
  code: z.string().min(1).max(64),
  ack: z.string().trim().min(1).max(250),
  items: z.array(z.object({ sheetId: z.string().uuid(), date: z.string().regex(dateRe) })).min(1).max(500),
})

/** POST /attendance-sheets/batch-ack — 同類待確認一次填同一句說明（所有類別、只送勾選項；逐日 patchSheetDay，不覆寫已有說明）。 */
attendanceSheetsRouter.post(
  "/attendance-sheets/batch-ack",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = batchAckSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      await assertPeriodOpen(tenantId, parsed.data.period)
      const current = await unackedItemsForPeriod(tenantId, parsed.data.period)
      const { ready, skipped } = planBatchAck(current, parsed.data.code, parsed.data.items)
      const sheetCache = new Map<string, SheetRow>()
      let acked = 0
      for (const item of ready) {
        try {
          let sheet = sheetCache.get(item.sheetId)
          if (!sheet) {
            sheet = await loadSheet(tenantId, item.sheetId)
            sheetCache.set(item.sheetId, sheet)
          }
          await patchSheetDay(tenantId, sheet, item.date, { anomalyAck: parsed.data.ack })
          acked += 1
        } catch (err) {
          skipped.push({ sheetId: item.sheetId, date: item.date, reason: err instanceof SheetError ? err.code : "ack_failed" })
        }
      }
      res.status(200).json({ acked, skipped, skippedCount: skipped.length })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

const batchSubmitSchema = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM"),
  sheetIds: z.array(z.string().uuid()).min(1).max(500),
  autoApprove: z.boolean().optional().default(false),
})

/**
 * POST /attendance-sheets/batch-submit — 管理員批次代送草稿／退回的月表；autoApprove 時，
 * 代送後直達「主管已審」（無主管）且完全無異常的、與原本就主管已審無異常的，一併核准。
 * 有主管的代送後等主管審（不跳關）；有待確認未填說明的，submitSheet 閘門擋下並逐張回原因。
 */
attendanceSheetsRouter.post(
  "/attendance-sheets/batch-submit",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = batchSubmitSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      await assertPeriodOpen(tenantId, parsed.data.period)
      const items = await listSheets(tenantId, { period: parsed.data.period })
      const itemById = new Map(items.map((i) => [i.id, i]))
      const plan = planBatchSubmit(items, parsed.data.sheetIds, parsed.data.autoApprove)
      const skipped = [...plan.skipped]
      const submitted: { id: string; employeeId: string; employeeName: string; status: SheetStatus }[] = []
      const approveCandidates = [...plan.approveIds]
      const submitResults = await mapLimit(plan.submitIds, BATCH_SHEET_CONCURRENCY, async (id) => {
        const item = itemById.get(id)!
        try {
          const next_ = await submitSheet(tenantId, id, caller.self.id)
          return { ok: { id, employeeId: item.employeeId, employeeName: item.employeeName, status: next_.status as SheetStatus } }
        } catch (err) {
          return {
            skipped: {
              id,
              reason: err instanceof SheetError ? err.code : "submit_failed",
              status: item.status,
              ...(err instanceof SheetError && err.details ? { details: err.details } : {}),
            } as (typeof skipped)[number],
          }
        }
      })
      for (const r of submitResults) {
        if (!r.ok) {
          skipped.push(r.skipped)
          continue
        }
        submitted.push(r.ok)
        if (parsed.data.autoApprove && r.ok.status === "manager_reviewed") approveCandidates.push(r.ok.id)
      }
      const approved: ApprovedSheetItem[] = []
      if (approveCandidates.length > 0) {
        // 代送會重算月表，異常數要重查當下真值才核准（與 batch-approve 同口徑：error＋warn 皆 0）。
        const fresh = new Map((await listSheets(tenantId, { period: parsed.data.period })).map((i) => [i.id, i]))
        const approveResults = await mapLimit(approveCandidates, BATCH_SHEET_CONCURRENCY, async (id) => {
          const item = fresh.get(id)
          if (!item || item.status !== "manager_reviewed" || item.anomalyCount.error + item.anomalyCount.warn > 0) {
            return { skipped: { id, reason: "has_anomaly", status: item?.status } }
          }
          return approveOneOfBatch(tenantId, item, caller.self.id)
        })
        for (const r of approveResults) {
          if ("approved" in r) approved.push(r.approved)
          else skipped.push(r.skipped)
        }
      }
      res.status(200).json({ submitted, approved, skipped, submittedCount: submitted.length, approvedCount: approved.length, skippedCount: skipped.length })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

attendanceSheetsRouter.post(
  "/attendance-sheets/:id/return",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = String(req.params.id)
    if (!uuidRe.test(id)) {
      next()
      return
    }
    const parsed = reasonSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      const sheet = await loadSheet(tenantId, id)
      if (!caller.isHr && !isAssignedManager(caller, sheet)) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const next_ = await returnSheet(tenantId, id, caller.self.id, parsed.data.reason)
      res.status(200).json({ id: next_.id, status: next_.status, returnReason: next_.return_reason, warnings: next_.warnings })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

attendanceSheetsRouter.post(
  "/attendance-sheets/:id/reopen",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = String(req.params.id)
    if (!uuidRe.test(id)) {
      next()
      return
    }
    const parsed = reasonSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const caller = await requireCaller(req, res)
      if (!caller) return
      const next_ = await reopenSheet(tenantId, id, caller.self.id, parsed.data.reason)
      // warnings：已另行付款的超額另計（重開前若照全額跑薪資會重複給付）。
      res.status(200).json({ id: next_.id, status: next_.status, warnings: next_.warnings })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

attendanceSheetsRouter.post(
  "/attendance-sheets/:id/recompute",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = String(req.params.id)
    if (!uuidRe.test(id)) {
      next()
      return
    }
    try {
      const warnings: string[] = []
      const next_ = await recomputeSheet(tenantId, id, { settle: true, warningsOut: warnings })
      res.status(200).json({ id: next_.id, status: next_.status, computedAt: next_.computed_at, ...(warnings.length > 0 ? { warnings } : {}) })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)

// ─────────────────────────────────────────────────────────────────────────────
// C3 月結紀錄 ＋ 月表快照歷史（services/backup-snapshot.ts [B][C]）
//   GET  /attendance-sheets/period-closes?period=            HR／會計：月結紀錄（含重新開放的誰、何時、理由）
//   GET  /attendance-sheets/:id/snapshots?full=1             HR：該表每次核准的快照歷史（seq 遞增）
// 月結本身（完成發薪並鎖定／重新開放）：routes/payroll-periods.ts。
// 這幾條掛在 /:id 之後也沒關係：/:id 對非 uuid 的 id 會 next() 讓路。
// ─────────────────────────────────────────────────────────────────────────────

const periodClosesQuerySchema = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM").optional(),
})

function sendPeriodCloseError(res: Response, err: unknown, next: NextFunction): void {
  if (err instanceof PeriodCloseError) {
    res.status(err.httpStatus).json({ error: err.code, ...(err.details ?? {}) })
    return
  }
  sendSheetError(res, err, next)
}

attendanceSheetsRouter.get(
  "/attendance-sheets/period-closes",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = periodClosesQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    try {
      const closes = await listPeriodCloses(tenantId, parsed.data.period)
      res.status(200).json({ closes })
    } catch (err) {
      sendPeriodCloseError(res, err, next)
    }
  },
)

attendanceSheetsRouter.get(
  "/attendance-sheets/:id/snapshots",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = String(req.params.id)
    if (!uuidRe.test(id)) {
      next()
      return
    }
    try {
      const sheet = await loadSheet(tenantId, id)
      const full = req.query.full === "1" || req.query.full === "true"
      const snapshots = await listSheetSnapshots(tenantId, sheet.id, { full })
      res.status(200).json({ sheetId: sheet.id, employeeId: sheet.employee_id, period: sheet.period, status: sheet.status, snapshots })
    } catch (err) {
      sendSheetError(res, err, next)
    }
  },
)
