import { actorIsInactive } from "../lib/actor-status.js"
import { resolveSelf } from "../middleware/scope.js"
import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { BEREAVEMENT_RELATION_OPTIONS, isBereavementKind, statutoryEventLabel, statutoryLeaveKindOf, type BereavementRelation } from "@hr/rules"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { mapLimit } from "../lib/map-limit.js"
import { early } from "../lib/parallel.js"
import { chunk, fetchAllPages } from "../lib/select-all-pages.js"
import { applyApprovalEffects, debitUncappedLeave, type ApprovalEffectWarning, type ApprovedRequest } from "../services/ledger.js"
import { validateLeaveRequestHours } from "../services/leave-hours-validate.js"
import {
  LEAVE_BALANCE_CHECK_FAILED,
  checkLeaveBalanceForApproval,
  checkLeaveBalanceForCreate,
  debitLeaveBalanceChecked,
  undoCompDebit,
  type LeaveBalanceInsufficient,
} from "../services/leave-balance-cap.js"
import {
  MENSTRUAL_EXCEEDS_SICK_BALANCE,
  MENSTRUAL_MONTHLY_CAP,
  applyMenstrualOnFinalApproval,
  checkMenstrualForApproval,
  checkMenstrualForCreate,
  leaveTypeColsWithKind,
  leaveTypesHaveDisabledAt,
  reverseMenstrualSickMerge,
  type MenstrualViolation,
} from "../services/menstrual-leave.js"
import { otOverlapMessage, otOverlapsNormalHours } from "../services/settlement.js"
import { checkCustomLeaveForCreate } from "../services/custom-leave.js"
import { checkOtRequestCaps, findOverlappingOtRequest, otRequestOverlapMessage, splitMinutesByLocalDay, validateOtRequestTimes, type OtCapExceeded } from "../services/overtime-approval.js"
import { findSheet, recomputeSheet } from "../services/attendance-sheets.js"
import { resolveApproverChain, type StepKind } from "../services/approval-chain.js"
import { withRequestExtras } from "../services/request-list-extras.js"
import {
  BOSS_STEP_KIND,
  CHANGE_APPROVER_DENIAL_MESSAGE,
  CHANGE_APPROVER_DENIAL_STATUS,
  changeApproverDenial,
  bossGateStep,
  chainHasBossStep,
  isBossStep,
  isStepCandidate,
  legacyBossGateBlocks,
  requestKindRequiresBoss,
  stepActorStanding,
  standingCanAct,
  canHrOverrideStep,
  stepCandidates,
  stepSelectCols,
  type BossGateCtx,
} from "../services/approval-steps.js"
import {
  actorReassignedRequest,
  bossSignerState,
  bossStepNotifyRecipients,
  isConfiguredBoss,
  isPlatformAdminRole,
  loadConfiguredBossEmpId,
} from "../lib/boss.js"
import { enqueue } from "../services/notify.js"
import { loadDailyRegularHours } from "../services/daily-regular-hours.js"
import {
  isWholeDayLeave,
  PARENTAL_LEAVE_WHOLE_DAYS,
  PARENTAL_LEAVE_WHOLE_DAYS_MESSAGE,
  statutoryCapKindOf,
} from "../services/statutory-leave-cap.js"
import { loadFullDayHours } from "../services/full-day-hours.js"
import {
  LEAVE_TYPE_NOT_EFFECTIVE,
  PERSONAL_OVER_LIMIT_CONSENT_REQUIRED,
  SPLIT_EMPLOYEE_CONFIRM_REQUIRED,
  STATUTORY_EVENT_REQUIRED,
  STATUTORY_REVIEW_CONSENT_REQUIRED,
  STATUTORY_SPLIT_CONFIRM_REQUIRED,
  applyStatutorySplit,
  confirmationOf,
  estimateLeaveHourly,
  markSplitAsked,
  needsApproverConsent,
  needsConfirm,
  notEffectiveMessage,
  planStatutoryLeave,
  readSplitMeta,
  reverseStatutorySplit,
  splitConfirmed,
  statutoryPlanMessage,
  updateSplitMeta,
  type SplitApplyResult,
  type StatutoryPlan,
} from "../services/statutory-leave-split.js"
import { leaveRequestsHaveStatutorySplit, parseSplitMeta, type SplitConfirmation } from "../services/statutory-split-record.js"
import { LeaveLockBusyError, withEmployeeLeaveLock } from "../services/leave-approval-lock.js"
import { writeAuditLog, writeAuditLogStrict } from "../services/audit.js"
import { tripClaimWithdrawalNote, withdrawClaimsOfTrip, type TripClaimWithdrawal } from "../services/trip-claim-withdrawal.js"
import { assertRequestOpen, closedPeriodsOfRequest, isRealDateKey } from "../services/period-lock.js"
import {
  approvedOtMinutesInPeriod,
  beyondCapCheck,
  overtimeFreeReason,
  capMinutesFor,
  otMinutesInPeriod,
  requestMinutesOf,
  type BeyondCapResult,
} from "../services/overtime-cap.js"
import { loadRuleConfigFor } from "../services/payroll-inputs.js"
import { fixPunchNote, loadFixPunchContext, prepareFixPunch, withLateReason, type FixPunchSegment } from "../services/fix-punch-policy.js"
import { LATE_REASON_MAX, normalizeLateReason } from "../services/late-reports.js"
import { loadEmployeeFeatures } from "../services/employee-features.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { formatLeaveDuration } from "../lib/leave-duration.js"
import { localDateKey } from "../lib/tz.js"
import { approvalStepsHaveCandidates, columnsExist, isMissingColumnError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { logger } from "../lib/logger.js"
import { isModuleEnabled } from "../middleware/module.js"
import { cancelSlot, linkBookingToRequest, reserveVehicleSlot } from "../services/vehicle-booking.js"

export const requestsRouter = Router()

// Request kinds the workflow supports. 'business_trip' (公出/出差) rides the same
// file → multi-step approval pipeline as the others; it carries no ledger effect
// (applyApprovalEffects only touches 'leave'/'ot'), so a final approval simply
// marks the trip authorised.
// 'petty_cash' 零用金預支（模組三第 3 條）走同一條簽核管線：與出差預支
// 是同一個機制，差別只在授權來源，沒有理由另建一套簽核。
// 'wfh' 在家工作／加做申報（M2，2026-09-23）：同樣走簽核管線，核准後由
// services/settlement.ts 把該日視為在家工作（無打卡即以班表淨工時計）。
// 'vehicle_booking' 公務車預約（2026-11-05）：同樣走簽核管線（預設直屬主管單關）；時段另存
// vehicle_bookings（exclusion constraint 防重疊），核准／駁回／撤回由 DB trigger 同步回預約。
const KINDS = ["leave", "ot", "fix_punch", "business_trip", "petty_cash", "wfh", "vehicle_booking"] as const

// 與 services/ledger.ts PUNCH_TYPES 及 punch_records.type 同一組值。
const PUNCH_SEGMENT_TYPES = ["in", "out", "break_in", "break_out", "outing_in", "outing_out"] as const

const RELATION_VALUES = BEREAVEMENT_RELATION_OPTIONS.map((o) => o.value) as [BereavementRelation, ...BereavementRelation[]]

const createSchema = z.object({
  kind: z.enum(KINDS),
  leaveTypeId: z.string().uuid().optional(),
  // 時間：公務車預約（2026-11-05）接受帶時區位移的 ISO（例 2026-11-06T09:00:00+08:00，Web 的 datetime-local 轉出來就是這樣）；
  // 其他 kind 維持原本只收 UTC（Z）——見下方 superRefine，避免改動既有種類的驗證行為。
  startAt: z.string().datetime({ offset: true }),
  endAt: z.string().datetime({ offset: true }),
  hours: z.number().optional(),
  reason: z.string().trim().min(1).max(250).optional(),
  // 代申請已移除（2026-10-11，業主要求員工端不再提供「代同仁申請」）。欄位留在 schema 只為了偵測：
  // 對象不是本人 → 400 filing_on_behalf_removed（見 POST /requests）；是本人或沒帶 → 照常。
  onBehalfOfEmployeeId: z.string().uuid().optional(),
  // 多段日期 (新增列): individual day segments; hours should be their sum.
  // 請假單位精細到小時（2026-10-11）：每一段可以只是當天的一部分（例：14:00–18:00 4 小時、09:00–12:00 3 小時），
  // 多日請假的首日可從中途開始、末日可請到中途。後端只信任 segments 與 hours、沒有「必須整天」的假設：
  // 核准扣假（services/ledger）以 hours 計、月結切片（settlement.sliceLeave）與年度請假表（leave-register）
  // 逐段以 segments[].hours 計。見 __tests__/leave-partial-days.test.ts。
  segments: z
    .array(
      z.object({
        // 要是真的存在的日期（2026-08-32 會被補卡的 Date.UTC 進位到 9/1，發薪鎖定的月份歸屬就錯了）。
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDateKey, "date must be a real calendar day"),
        // 時間也要在範圍內（25:00、23:99 會被補卡的 Date.UTC 進位到隔天／別的月份）；endTime 允許 24:00（當天結束）。
        startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "startTime must be HH:MM (00:00–23:59)"),
        endTime: z.string().regex(/^(?:([01]\d|2[0-3]):[0-5]\d|24:00)$/, "endTime must be HH:MM (00:00–24:00)"),
        hours: z.number().nonnegative(),
        // 補卡（fix_punch）指定補哪一種卡：'in' 上班／'out' 下班／休息與外出
        // 對。核准時 services/ledger.fixPunchCandidates 逐段依 type + date +
        // startTime 產生 punch_records；不帶 type 則退回 start_at→in／end_at→out
        // 的推斷。zod 預設會 strip 未宣告的鍵，所以這裡必須明列才會寫進 jsonb。
        type: z.enum(PUNCH_SEGMENT_TYPES).optional(),
      }),
    )
    .min(1)
    .max(31)
    .optional(),
  // 表單延伸欄位 (validated per kind below):
  agentName: z.string().trim().min(1).optional(),
  payout: z.enum(["pay", "comp_time"]).optional(),
  tripType: z.enum(["outing", "business_trip"]).optional(),
  location: z.string().trim().min(1).max(250).optional(),
  // ── 出差申請（模組三第 2 條），僅 kind='business_trip' 採用 ──────────
  /** 出差範圍。用下拉而非從 location 猜文字：縣市字串比對不可靠。 */
  tripScope: z.enum(["local", "domestic_intercity", "overseas"]).optional(),
  /** 預估此趟總花費，供簽核者判斷（零用金「自行墊付」時＝要核的金額）。 */
  estimatedCost: z.number().nonnegative().optional(),
  /**
   * 申請預支金額（費用方式＝先預支）。核准後由 applyApprovalEffects 開出 advances 一列。
   * 沒帶或 0＝費用方式是「自行墊付，回來報銷」：不開預支，憑證走月報銷（services/payroll-inputs）。
   * 出差、公出、零用金共用（kind='business_trip'／'petty_cash'）。
   */
  advanceRequested: z.number().nonnegative().optional(),
  /** 公司代刷車票註記（例「高鐵台北－左營」）：只給簽核人與核銷看，避免同一張票再報銷（migration 0223）。 */
  companyPaidTicket: z.string().trim().max(200).optional(),
  remark: z.string().trim().max(250).optional(),
  /** 請假事件日期（結婚登記、往生、預產／分娩）：同一天的婚／喪／產檢／陪產假算同一次額度（migration 0150）。 */
  statutoryEventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDateKey, "statutoryEventDate must be a real calendar day").optional(),
  /** 往生者與員工的關係（喪假必填；決定 8／6／3 日）。存在 statutory_split.relation。 */
  bereavementRelation: z.enum(RELATION_VALUES).optional(),
  /** 已看過「超過法定額度會拆成兩段／事假超過 14 日／期限已過」的說明、確認送出。 */
  acknowledgeStatutorySplit: z.boolean().optional(),
  /** 確認時畫面上顯示的拆分時數；跟現在算的不同 → 重新告知。 */
  acknowledgedSplitHours: z.number().nonnegative().optional(),
  // ── 公務車預約（2026-11-05），僅 kind='vehicle_booking' 採用 ──────────
  vehicleId: z.string().uuid().optional(),
  passengers: z.number().int().min(1).max(60).optional(),
  // ── 補卡（2026-12-10），僅 kind='fix_punch' 採用：上班補卡遲到時的理由（與 POST /punch 的 lateReason 同一套）──
  lateReason: z.string().max(5000).optional(),
}).superRefine((value, ctx) => {
  if (value.kind === "vehicle_booking") return
  const utcOnly = z.string().datetime()
  for (const key of ["startAt", "endAt"] as const) {
    if (!utcOnly.safeParse(value[key]).success) {
      ctx.addIssue({ code: z.ZodIssueCode.invalid_string, validation: "datetime", message: "Invalid datetime", path: [key] })
    }
  }
})

/** 員工確認待簽核的單怎麼拆（POST /requests/:id/confirm-statutory-split）。 */
const confirmSplitSchema = z.object({
  acknowledgeStatutorySplit: z.boolean().optional(),
  acknowledgedSplitHours: z.number().nonnegative().optional(),
})

/** HR 補事件日期與關係（PATCH /requests/:id/statutory-event）。 */
const statutoryEventSchema = z.object({
  eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDateKey, "eventDate must be a real calendar day"),
  relation: z.enum(RELATION_VALUES).optional(),
})

const decisionSchema = z.object({
  comment: z.string().trim().min(1).optional(),
  /** 事假超過一年 14 日、或法定假期限已過／資料不全時，簽核人明確同意（services/statutory-leave-split.ts）。 */
  overLimitConsent: z.boolean().optional(),
})

const querySchema = z.object({
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
  kind: z.enum(KINDS).optional(),
  employeeId: z.string().uuid().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  // scope=mine：任何角色（含 HR）都只回自己申請的單——ESS「我的申請」用。
  // 沒帶就是舊行為（HR 全租戶／非 HR 自己 ∪ 輪到我簽）。
  scope: z.enum(["mine"]).optional(),
  // countOnly=1（2026-09-30 效能）：權限與篩選條件完全相同，只回 { count }，不撈整批列、
  // 不跑 enrichRequestRows——後台首頁「待簽核假單」卡只要筆數，原本整批列約 24KB。
  countOnly: z.enum(["1"]).optional(),
})

const batchDecisionSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(100),
  action: z.enum(["approve", "reject"]),
  comment: z.string().trim().min(1).optional(),
  /** 事假一年超過 14 日的主管同意；只在 ids 只有一張時有效（HR 代理簽核），多張要逐張看過才能同意。 */
  overLimitConsent: z.boolean().optional(),
})

const changeApproverSchema = z.object({
  approverEmpId: z.string().uuid(),
  comment: z.string().trim().max(250).optional(),
})

/** 撤回自己的單；`reason` 選填（W10：有填就寫進稽核的 new_row.comment）。 */
const cancelSchema = z.object({
  reason: z.string().trim().min(1).max(250).optional(),
})

const REQUEST_COLS =
  "id, tenant_id, employee_id, kind, leave_type_id, start_at, end_at, hours, reason, agent_name, payout, trip_type, location, trip_scope, estimated_cost, advance_requested, trip_report, remark, segments, status, current_step, created_at"

/** 月加班上限標記欄位（migration 0050）；未套用時所有 select／insert 都不帶。 */
const BEYOND_CAP_COLS = "beyond_cap, beyond_cap_detail"

/** 兩份都寫成字面值常數：supabase-js 以 select 字串的**字面型別**推列型別，組出來的字串會被寬化成 string。 */
const REQUEST_COLS_WITH_BEYOND_CAP =
  "id, tenant_id, employee_id, kind, leave_type_id, start_at, end_at, hours, reason, agent_name, payout, trip_type, location, trip_scope, estimated_cost, advance_requested, trip_report, remark, segments, status, current_step, created_at, beyond_cap, beyond_cap_detail"

function leaveRequestsHaveBeyondCap(): Promise<boolean> {
  return columnsExist("leave_requests", BEYOND_CAP_COLS)
}

/**
 * 列表欄位：正式庫套完 0050 後自動帶上 `beyond_cap`／`beyond_cap_detail`
 * （schema-compat 探測，「沒有」只快取 60 秒，遷移套完不必重啟 API）。
 */
async function requestCols(): Promise<string> {
  const [beyondCap, split, ticket] = await Promise.all([leaveRequestsHaveBeyondCap(), leaveRequestsHaveStatutorySplit(), leaveRequestsHaveTicket()])
  return [
    beyondCap ? REQUEST_COLS_WITH_BEYOND_CAP : REQUEST_COLS,
    split ? "statutory_event_date, statutory_split" : null,
    ticket ? "company_paid_ticket" : null,
  ]
    .filter(Boolean)
    .join(", ")
}

/** 公司代刷車票註記欄（migration 0223）。 */
function leaveRequestsHaveTicket(): Promise<boolean> {
  return columnsExist("leave_requests", "company_paid_ticket")
}

/**
 * 列表列的最小形狀。select 字串是執行期決定的（欄位探測），supabase-js 只會從
 * **字面型別**推列型別，拿到變數就推不出來 → 沿用 `stepSelectCols` 的
 * `as unknown as` 慣例，在這裡集中轉一次。
 */
interface RequestListRow {
  id: string
  employee_id: string
  leave_type_id: string | null
  status: string
  current_step: number
  /** REQUEST_COLS 一定帶；剩餘假摘要（attachLeaveBalances）用。 */
  start_at: string
  end_at: string
  [key: string]: unknown
}

function asRequestRows(data: unknown): RequestListRow[] {
  return (data ?? []) as RequestListRow[]
}

const NIL_UUID = "00000000-0000-0000-0000-000000000000"

/** GET /requests 各分支共用的篩選（租戶、未刪除、?status／?kind／?from／?to）。 */
interface RequestListFilter {
  tenantId: string
  status?: string
  kind?: string
  from?: string
  to?: string
}

function leaveRequestsSelect(cols: string) {
  return supabaseAdmin.from("leave_requests").select(cols)
}
type LeaveRequestQuery = ReturnType<typeof leaveRequestsSelect>

/**
 * 分頁讀完 leave_requests（2026-12：以前 GET /requests 各分支都沒帶 range，超過 1000 筆被 PostgREST 靜默截斷）。
 * 每頁重建一次查詢：`cols` 欄位＋分支自己的條件（`narrow`），這裡補上共用篩選與穩定排序（新的在前、同時間依 id）。
 */
function readAllRequests(cols: string, narrow: (q: LeaveRequestQuery) => LeaveRequestQuery, filter: RequestListFilter, label: string) {
  return fetchAllPages<unknown>((f, t) => {
    let q = narrow(leaveRequestsSelect(cols)).eq("tenant_id", filter.tenantId).is("deleted_at", null)
    if (filter.status) q = q.eq("status", filter.status)
    if (filter.kind) q = q.eq("kind", filter.kind)
    if (filter.from) q = q.gte("start_at", `${filter.from}T00:00:00.000Z`)
    if (filter.to) q = q.lte("start_at", `${filter.to}T23:59:59.999Z`)
    return q.order("created_at", { ascending: false }).order("id", { ascending: false }).range(f, t)
  }, label)
}

/** 新的在前（created_at 由新到舊、同時間依 id 由大到小）——與 readAllRequests 的 DB 排序一致。 */
function sortNewestFirst<T extends { id: string; created_at?: string }>(rows: T[]): T[] {
  return rows.sort((a, b) => {
    const ta = a.created_at ? new Date(a.created_at).getTime() : 0
    const tb = b.created_at ? new Date(b.created_at).getTime() : 0
    return tb - ta || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  })
}

function isHrRole(role: string | undefined): boolean {
  return !!role && ["hr_admin", "platform_admin"].includes(role)
}

/** 簽核者姓名對照（POST /requests 回傳 steps[].approverName 用）；查不到給 null，不擋 201。 */
async function approverNamesById(tenantId: string, approverIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  const ids = Array.from(new Set(approverIds))
  if (ids.length === 0) return names
  const { data, error } = await supabaseAdmin.from("employees").select("id, name").eq("tenant_id", tenantId).in("id", ids)
  if (error) {
    logger.warn({ error: error.message }, "POST /requests: approver name lookup failed")
    return names
  }
  for (const e of data ?? []) names.set(e.id as string, e.name as string)
  return names
}

/**
 * 「我有份的關卡」：approver_emp_id 是我、或我在 candidate_emp_ids 內（多級簽核的
 * HR 覆核關）。欄位尚未套用（migration 0049）時退回只看 approver_emp_id。
 */
function myStepsQuery(
  tenantId: string,
  empId: string,
  opts: { pendingOnly?: boolean; requestIds?: string[]; range?: [number, number] } = {},
) {
  return approvalStepsHaveCandidates().then((multi) => {
    let q = supabaseAdmin.from("approval_steps").select("request_id, step_order").eq("tenant_id", tenantId)
    q = multi ? q.or(`approver_emp_id.eq.${empId},candidate_emp_ids.cs.{${empId}}`) : q.eq("approver_emp_id", empId)
    if (opts.pendingOnly) q = q.eq("decision", "pending")
    if (opts.requestIds) q = q.in("request_id", opts.requestIds)
    if (opts.range) q = q.order("request_id", { ascending: true }).order("step_order", { ascending: true }).range(opts.range[0], opts.range[1])
    return q
  })
}

/* ── 簽核通知（A2）─────────────────────────────────────────────────────
 * 三個出口都發站內通知（notifications，type='approval'）：
 *   submitted / advanced → 該關簽核者（內文含申請人／假別／期間，讓主管不用點進去就知道是什麼單）
 *   approved / rejected  → 申請人
 * 投遞交給既有每 5 分鐘 job；這裡只入列。
 */
const KIND_LABEL: Record<string, string> = {
  leave: "請假",
  ot: "加班",
  fix_punch: "補卡",
  business_trip: "公出/出差",
  petty_cash: "零用金預支",
  wfh: "在家工作",
  vehicle_booking: "公務車預約",
}

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind
}

/**
 * 簽核路由：這張單查哪一條 `approval_flows`、老闆是不是最後一關。
 *
 * 2026-10-11 業主拍板：零用金（`petty_cash`）與出差／公出（`business_trip`，不分
 * `trip_type`＝outing／business_trip、不分 `tripScope`）一律「主管＋老闆」兩層——
 * `requireBossFinal` 一律 true，主管鏈逐關簽完後，老闆（`features.approval.
 * fallbackApproverEmpId`）是最後一關（pickApproverChain：去重、跳過本人；沒有部門主管
 * 就只剩老闆一關）。之前只有跨縣市／海外出差（W2）走老闆關，市內公出與零用金是單關。
 *
 * flowKind 維持原本的對應：跨縣市／海外出差（tripScope 有帶且不是 'local'）查
 * `business_trip_intercity`；市內公出（'local' 或沒帶）查 `business_trip`；零用金查
 * `petty_cash`；其餘種類（請假／加班／補卡／在家工作）查自己的 kind、不加老闆關。
 * HR 在後台為某條流程設了固定名單（mode=list 且名單非空）時，名單照走、優先於預設鏈，但 requireBossFinal 的單據
 * **一定以老闆關收尾**（2026-10-27 安全驗收 H3 起：名單裡的老闆移到最後、沒列老闆也會補上；第二輪 M4 起老闆未設定或
 * 就是申請人時也補，名義簽核人寫在職 platform_admin，見 services/approval-chain.ts）。
 *
 * 只影響**新送出的單**：進行中的單，關卡在送單當下已寫進 approval_steps，不會回頭補老闆關。
 */
export function flowRouteFor(
  kind: string,
  tripScope: string | null | undefined,
): { flowKind: string; requireBossFinal: boolean } {
  if (kind === "petty_cash") return { flowKind: "petty_cash", requireBossFinal: true }
  if (kind === "business_trip") {
    const intercity = !!tripScope && tripScope !== "local"
    return { flowKind: intercity ? "business_trip_intercity" : "business_trip", requireBossFinal: true }
  }
  // 公務車預約（vehicle_booking）也落在這裡：查自己的 flow、不加老闆關＝預設直屬主管單關
  // （無主管 → 老闆 → hr_admin，services/approval-chain.ts）；HR 可在「假別與簽核流程」另設 list／manager_hr。
  return { flowKind: kind, requireBossFinal: false }
}

const TAIPEI_FMT = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

function fmtTaipei(iso: string | null | undefined): string {
  if (!iso) return "—"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return TAIPEI_FMT.format(d)
}

/** 'YYYY-MM-DD' 加一天（純日曆運算）。 */
function nextDateKey(date: string): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

/**
 * 多日請假自選日期（2026-10-12）：不連續（例 10/12、10/14 下午、10/20）或中間某天只請部分時段時，「起 ～ 迄」
 * 會看起來整段都整天請，改逐段列出「10/12 09:00–18:00、10/14 13:00–18:00、10/20 09:00–18:00」
 * （超過 4 段列前 3 段＋「等 N 個日期」）。不連續＝依日期排序後，相鄰兩段之間有週一到週五的日子
 * （只隔週末的週五＋週一不算）。
 * 連續、少於兩段、格式不對 → null（呼叫端維持「起 ～ 迄」）。
 */
function gapSegmentsText(segments: unknown): string | null {
  if (!Array.isArray(segments)) return null
  const segs = segments
    .filter(
      (s): s is { date: string; startTime: string; endTime: string } =>
        !!s &&
        typeof s === "object" &&
        typeof (s as Record<string, unknown>).date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test((s as Record<string, unknown>).date as string) &&
        typeof (s as Record<string, unknown>).startTime === "string" &&
        typeof (s as Record<string, unknown>).endTime === "string",
    )
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  if (segs.length < 2) return null
  // 連續但中間某天只請部分時段（或首日只請上午、末日只請下午）也逐段列：舊多日表單的形狀是「首日可晚到、
  // 末日可早退、其餘整天」——除了首日都從最早的開始時間起、除了末日都請到最晚的結束時間（同 web leave-gaps.needsDayList）。
  const minStart = segs.reduce((m, s) => (s.startTime < m ? s.startTime : m), segs[0].startTime)
  const maxEnd = segs.reduce((m, s) => (s.endTime > m ? s.endTime : m), segs[0].endTime)
  let gap = segs.some((s, i) => (i > 0 && s.startTime !== minStart) || (i < segs.length - 1 && s.endTime !== maxEnd))
  for (let i = 1; i < segs.length && !gap; i++) {
    let cursor = nextDateKey(segs[i - 1].date)
    for (let n = 0; cursor < segs[i].date && n < 400; n++) {
      const wd = new Date(`${cursor}T00:00:00Z`).getUTCDay()
      if (wd >= 1 && wd <= 5) {
        gap = true
        break
      }
      cursor = nextDateKey(cursor)
    }
  }
  if (!gap) return null
  const parts = segs.map((s) => `${s.date.slice(5, 7)}/${s.date.slice(8, 10)} ${s.startTime}–${s.endTime}`)
  return parts.length > 4 ? `${parts.slice(0, 3).join("、")}…等 ${parts.length} 個日期` : parts.join("、")
}

/**
 * 通知內文的「期間（時數）」。請假的時數寫成天＋時（2026-10-11 業主決定，例「（1 天 7 時）」，1 天 ＝
 * `opts.hoursPerDay` 小時，省略＝8）；其他類型（加班、在家工作…）維持「（N 小時）」。
 * 只是文字——`leave_requests.hours` 與通知 payload 的 hours 仍是小時。
 * 請假帶 `opts.segments` 且日期不連續（自選日期）→ 期間改逐段列出（見 gapSegmentsText），不寫「起 ～ 迄」。
 */
export function periodText(
  startAt: string | null | undefined,
  endAt: string | null | undefined,
  hours: unknown,
  opts: { leave?: boolean; hoursPerDay?: number; segments?: unknown } = {},
): string {
  const h = hours == null || hours === "" ? null : Number(hours)
  const amount = h == null || !Number.isFinite(h) ? null : opts.leave ? formatLeaveDuration(h, opts.hoursPerDay) : `${h} 小時`
  const hoursText = amount == null ? "" : `（${amount}）`
  const listed = opts.leave ? gapSegmentsText(opts.segments) : null
  return `${listed ?? `${fmtTaipei(startAt)} ～ ${fmtTaipei(endAt)}`}${hoursText}`
}

interface RequestContext {
  applicantName: string
  applicantEmpNo: string | null
  leaveTypeName: string | null
  /** leave_types.requires_attachment；欄位尚未套用時視為 false。 */
  requiresAttachment: boolean
  /** 請假單才載入：1 天 ＝ 幾小時（規則 payroll.dailyRegularHours），只給通知內文把時數寫成天＋時用。 */
  dailyRegularHours?: number
}

/**
 * 申請人姓名／工號＋假別名稱（通知內文與附件必要檢查都要用）。
 * `kind`＝這張單的類型：請假單才多讀「1 天幾小時」（通知內文寫天＋時用）；沒帶時以有沒有假別判斷。
 */
async function loadRequestContext(
  tenantId: string,
  employeeId: string,
  leaveTypeId: string | null,
  kind?: string,
): Promise<RequestContext> {
  // 三種讀取互不依賴 → 先一起發出，再照原順序 await（錯誤優先序不變，見 lib/parallel.ts）。
  const empP = early(() =>
    supabaseAdmin.from("employees").select("name, emp_no").eq("tenant_id", tenantId).eq("id", employeeId).maybeSingle(),
  )
  const typeCols = (cols: string) =>
    supabaseAdmin.from("leave_types").select(cols).eq("tenant_id", tenantId).eq("id", leaveTypeId as string).maybeSingle()
  // requires_attachment 是較晚的 migration 才加的欄位：欄位不存在就退回只讀名稱（schema-compat 慣例）。
  const typeP = leaveTypeId
    ? early(async () => {
        const res = await typeCols("name, requires_attachment")
        if (!res.error || !isMissingColumnError(res.error)) return res
        warnSchemaGapOnce("leave_types.requires_attachment", res.error)
        return typeCols("name")
      })
    : null
  // 只有請假單要換算天＋時（沒填假別的請假單也要，所以看 kind 不看 leaveTypeId）；
  // 讀不到時 loadDailyRegularHours 退回 8、不丟錯。
  const hoursP = (kind ? kind === "leave" : leaveTypeId != null) ? early(() => loadDailyRegularHours(tenantId)) : null

  const { data: emp, error: empErr } = await empP
  if (empErr) throw new Error(`request context (employee): ${empErr.message}`)

  let leaveTypeName: string | null = null
  let requiresAttachment = false
  if (typeP) {
    const { data, error: ltErr } = await typeP
    if (ltErr) throw new Error(`request context (leave type): ${ltErr.message}`)
    const lt = data as unknown as { name?: string | null; requires_attachment?: boolean } | null
    leaveTypeName = lt?.name ?? null
    requiresAttachment = lt?.requires_attachment ?? false
  }

  return {
    applicantName: (emp?.name as string | null) ?? "同仁",
    applicantEmpNo: (emp?.emp_no as string | null) ?? null,
    leaveTypeName,
    requiresAttachment,
    dailyRegularHours: hoursP ? await hoursP : undefined,
  }
}

interface ApprovalNoticeRequest {
  id: string
  kind: string
  employee_id: string
  leave_type_id: string | null
  start_at: string
  end_at: string
  hours: unknown
  reason: string | null
  /** 多段日期（jsonb）；請假日期不連續時通知內文逐段列出（periodText）。 */
  segments?: unknown
}

function applicantLabel(ctx: RequestContext): string {
  return ctx.applicantEmpNo ? `${ctx.applicantName}（${ctx.applicantEmpNo}）` : ctx.applicantName
}

function subjectLabel(lr: ApprovalNoticeRequest, ctx: RequestContext): string {
  return ctx.leaveTypeName ? `${kindLabel(lr.kind)}（${ctx.leaveTypeName}）` : kindLabel(lr.kind)
}

function basePayload(lr: ApprovalNoticeRequest, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    requestId: lr.id,
    requestKind: lr.kind,
    employeeId: lr.employee_id,
    leaveTypeId: lr.leave_type_id,
    startAt: lr.start_at,
    endAt: lr.end_at,
    hours: lr.hours ?? null,
    ...extra,
  }
}

/**
 * 通知某一關的簽核者：送出（第 1 關）或前一關核准後推進（下一關）。
 * 多級簽核：同一關的**全部候選**都收到（HR 覆核關＝全部 hr_admin，任一人簽即過）；
 * payload.approverEmpId 保留＝第一候選（相容），candidateEmpIds 帶整組。
 */
async function notifyStepApprover(params: {
  tenantId: string
  lr: ApprovalNoticeRequest
  ctx: RequestContext
  approverEmpIds: string[]
  stepKind?: string | null
  step: number
  totalSteps: number
  event: "submitted" | "advanced"
  actedByEmpId?: string
  /** M1：加班單超過月上限時附在內文最後的提醒（見 beyondCapNote）。 */
  extraNote?: string | null
  beyondCap?: BeyondCapResult | null
}): Promise<number> {
  const { tenantId, lr, ctx, approverEmpIds, step, totalSteps, event } = params
  const reason = lr.reason ? `，事由：${lr.reason}` : ""
  const stepText = totalSteps > 1 ? `（第 ${step} 關，共 ${totalSteps} 關）` : ""
  const hrText =
    params.stepKind === "hr"
      ? "本關為 HR 覆核，任一位 HR 簽核即可。"
      : params.stepKind === BOSS_STEP_KIND
        ? "本關為老闆簽核，任一位平台管理員（老闆）簽核即可。"
        : ""
  const extra = params.extraNote ? params.extraNote : ""
  const recipients = await stepRecipients(tenantId, approverEmpIds, params.stepKind ?? null, lr, step, params.actedByEmpId ? [params.actedByEmpId] : [])
  return enqueue({
    tenantId,
    employeeIds: recipients,
    type: "approval",
    title: `待簽核：${ctx.applicantName} 的${kindLabel(lr.kind)}申請`,
    body: `${applicantLabel(ctx)} 申請${subjectLabel(lr, ctx)}，期間 ${periodText(lr.start_at, lr.end_at, lr.hours, { leave: lr.kind === "leave", hoursPerDay: ctx.dailyRegularHours, segments: lr.segments })}${reason}。請至「待我簽核」處理${stepText}。${hrText}${extra}`,
    payload: basePayload(lr, {
      event,
      currentStep: step,
      totalSteps,
      approverEmpId: approverEmpIds[0] ?? null,
      candidateEmpIds: approverEmpIds,
      stepKind: params.stepKind ?? null,
      actedByEmpId: params.actedByEmpId ?? null,
      ...(params.beyondCap ? { beyondCap: params.beyondCap.beyondCap, beyondCapDetail: params.beyondCap } : {}),
    }),
  })
}

type ChainStepRow = { step_order: number; approver_emp_id: string; candidate_emp_ids?: unknown; step_kind?: string | null }

/** 這張單的全部關卡（step_order 升冪）；回錯誤訊息或列。 */
async function loadRequestSteps(tenantId: string, requestId: string): Promise<ChainStepRow[] | string> {
  const multi = await approvalStepsHaveCandidates()
  const { data, error } = await supabaseAdmin
    .from("approval_steps")
    .select(stepSelectCols("step_order, approver_emp_id", multi))
    .eq("tenant_id", tenantId)
    .eq("request_id", requestId)
    .order("step_order", { ascending: true })
  if (error) return error.message
  return (data ?? []) as unknown as ChainStepRow[]
}

/**
 * 某張單某一關的「老闆關判斷上下文」（bossGateStep 用）：需要老闆關的單種（零用金、出差）帶上設定的老闆，並看整條鏈有沒有
 * 老闆關、這關是不是最後一關（第三輪安全驗收 S2：舊單鏈裡完全沒有老闆 → 最後一關視為老闆關）。
 */
function bossGateCtxOf(kind: string | null | undefined, bossEmpId: string | null, allSteps: ChainStepRow[] | null, stepOrder: number): BossGateCtx {
  const requiresBoss = requestKindRequiresBoss(kind)
  const ctx: BossGateCtx = { requiresBoss, bossEmpId: requiresBoss ? bossEmpId : null }
  if (requiresBoss && allSteps && allSteps.length > 0) {
    ctx.chainHasBossStep = chainHasBossStep(allSteps, ctx)
    ctx.isLastStep = !allSteps.some((s) => s.step_order > stepOrder)
  }
  return ctx
}

/**
 * 輪到某一關時要通知的人：非老闆關＝該關候選；老闆關（step_kind='fallback'，或需要老闆關的單種裡視為老闆關的關卡，
 * 第三輪驗收 5）＝候選＋目前設定且在職的老闆＋所有在職 platform_admin；沒有任何可用老闆／平台管理員時另通知可 L3 代簽的
 * 非申請人在職 HR（第三輪驗收 4；lib/boss.ts bossStepNotifyRecipients）。不寄申請人本人。查詢失敗 → 只寄候選。
 */
async function stepRecipients(
  tenantId: string,
  candidateEmpIds: string[],
  stepKind: string | null,
  lr: { id: string; kind: string; employee_id: string },
  stepOrder: number,
  alsoSigned: string[] = [],
): Promise<string[]> {
  try {
    const step = { approver_emp_id: candidateEmpIds[0] ?? "", candidate_emp_ids: candidateEmpIds, step_kind: stepKind }
    const requiresBoss = requestKindRequiresBoss(lr.kind)
    const bossEmpId = requiresBoss ? await loadConfiguredBossEmpId(tenantId) : null
    const all = requiresBoss ? await loadRequestSteps(tenantId, lr.id) : null
    const gate = bossGateStep(step, bossGateCtxOf(lr.kind, bossEmpId, typeof all === "string" ? null : all, stepOrder))
    if (!isBossStep(gate)) return candidateEmpIds.filter((id) => id !== lr.employee_id)
    const earlier = await earlierSignersOf(tenantId, lr.id, stepOrder)
    return await bossStepNotifyRecipients(tenantId, {
      candidateEmpIds,
      requesters: [lr.employee_id],
      earlier: [...(typeof earlier === "string" ? [] : earlier), ...alsoSigned],
    })
  } catch {
    return candidateEmpIds
  }
}

/**
 * M1：加班單超過月上限時的通知附註（超額部分走 overtime_settlements「另行給付」）。
 * `phase`：送單時「將超過」（累計含待簽，還沒定案）；最終核准時「已超過」（以已核准重算過）。
 */
export function beyondCapNote(result: BeyondCapResult | null | undefined, phase: "filed" | "approved" = "filed"): string | null {
  if (!result || !result.beyondCap) return null
  const capHours = Math.round((result.capMinutes / 60) * 10) / 10
  const beyondHours = Math.round((result.beyondCapMinutes / 60) * 10) / 10
  const verb = phase === "approved" ? "已超過" : "將超過"
  return `本月累計${verb}上限（${capHours} 小時），超過的 ${beyondHours} 小時將另行給付。`
}

/** 通知申請人：最終核准或駁回。 */
async function notifyApplicant(params: {
  tenantId: string
  lr: ApprovalNoticeRequest
  ctx: RequestContext
  event: "approved" | "rejected"
  step: number
  actedByEmpId: string
  comment?: string | null
  /** M1：加班單最終核准時重算仍超過月上限 → 內文末尾加「超額部分將另行給付」（見 beyondCapNote）。 */
  extraNote?: string | null
  beyondCap?: BeyondCapResult | null
}): Promise<number> {
  const { tenantId, lr, ctx, event, step, actedByEmpId, comment } = params
  const verdict = event === "approved" ? "已核准" : "已駁回"
  const commentText = comment ? `${event === "approved" ? "簽核意見" : "駁回理由"}：${comment}` : ""
  const extra = params.extraNote ? `${commentText ? " " : ""}${params.extraNote}` : ""
  return enqueue({
    tenantId,
    employeeIds: [lr.employee_id],
    type: "approval",
    title: `你的${kindLabel(lr.kind)}申請${verdict}`,
    body: `${subjectLabel(lr, ctx)} 期間 ${periodText(lr.start_at, lr.end_at, lr.hours, { leave: lr.kind === "leave", hoursPerDay: ctx.dailyRegularHours, segments: lr.segments })} ${verdict}。${commentText}${extra}`.trim(),
    payload: basePayload(lr, {
      event,
      currentStep: step,
      actedByEmpId,
      comment: comment ?? null,
      ...(params.beyondCap ? { beyondCap: params.beyondCap.beyondCap, beyondCapDetail: params.beyondCap } : {}),
    }),
  })
}

/**
 * POST /requests — the authenticated employee files a request for THEMSELVES.
 *
 * The employee_id is always derived from the token (anti-spoofing); any
 * employeeId in the body is ignored.
 *
 * 代申請已移除（2026-10-11）：body 帶 `onBehalfOfEmployeeId` 且不是本人 → 400
 * `filing_on_behalf_removed`（不分角色，連 HR 也一樣）；是本人或沒帶 → 照常。刻意不是
 * 「忽略欄位」：手機上可能還開著舊版頁面，HR 在舊頁面選了同仁送出，若忽略欄位，
 * 這張單會默默記到 HR 自己名下，沒人知道。
 *
 * The approval chain is materialised by
 * services/approval-chain.ts（list 固定名單／manager 直屬主管單關／manager_hr
 * 主管逐級 → HR 覆核）: one approval_steps row per step; a step may carry
 * several candidates (candidate_emp_ids, any one of them may act) with
 * approver_emp_id = candidates[0]. The request starts status='pending',
 * current_step=1.
 */
requestsRouter.post(
  "/requests",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }

    const parsed = createSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const {
      kind,
      leaveTypeId,
      hours: hoursInput,
      reason,
      agentName,
      payout,
      tripType,
      location,
      tripScope,
      estimatedCost,
      advanceRequested,
      remark,
      onBehalfOfEmployeeId,
      vehicleId,
      passengers,
    } = parsed.data
    // 公務車預約不吃請假／加班欄位（segments、假別、時數、出差欄位一律不寫）。
    const isVehicle = kind === "vehicle_booking"
    // 公務車預約可帶 +08:00 位移；一律正規化成 UTC ISO 再往下用（其他 kind 本來就只收 Z）。
    let startAt = isVehicle ? new Date(parsed.data.startAt).toISOString() : parsed.data.startAt
    let endAt = isVehicle ? new Date(parsed.data.endAt).toISOString() : parsed.data.endAt
    let segments: FixPunchSegment[] | undefined = isVehicle ? undefined : parsed.data.segments
    const statutoryEventDate = parsed.data.statutoryEventDate ?? null

    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }

      // 代申請已移除：對象不是本人 → 一律 400（不分角色、也不查對象存不存在）。不能只忽略
      // 欄位——舊版頁面的 HR 選了同仁送出，忽略就會把單默默記到 HR 自己名下。
      // 對象就是本人（uuid 不分大小寫）或沒帶 → 照常；申請人永遠是 token 的主人。
      if (onBehalfOfEmployeeId && onBehalfOfEmployeeId.toLowerCase() !== self.id.toLowerCase()) {
        res.status(400).json({
          error: "filing_on_behalf_removed",
          message: "代為申請功能已移除，申請單只能以本人身分送出",
        })
        return
      }

      // 公務車預約（2026-11-05）：模組沒開 → 403（API 也擋，不只前端）；必帶車與用途。
      if (isVehicle) {
        if (!(await isModuleEnabled(tenantId, "vehicles"))) {
          res.status(403).json({ error: "module_disabled", module: "vehicles" })
          return
        }
        if (!vehicleId) {
          res.status(400).json({ error: "vehicle_required" })
          return
        }
        if (!reason) {
          res.status(400).json({ error: "purpose_required" })
          return
        }
      }

      // 發薪鎖定（2026-10-11）：任何日期或 segment 落在已結算月就擋，跨月單只要碰到已結算月也擋
      // → 409 `{ error: "period_closed", period }`（services/period-lock.ts；全域錯誤處理轉成回應）。
      // 以下前置檢查彼此不依賴的讀取先發出，再照原本的順序 await：哪一個錯誤先回不變（lib/parallel.ts）。
      const { flowKind, requireBossFinal } = flowRouteFor(kind, kind === "business_trip" ? (tripScope ?? null) : null)
      const openP = early(() => assertRequestOpen(tenantId, { start_at: startAt, end_at: endAt, segments }))
      const chainP = early(() => resolveApproverChain(tenantId, kind, self.id, { flowKind, requireBossFinal }))
      const multiP = early(() => approvalStepsHaveCandidates())
      const beyondCapColsP = early(() => leaveRequestsHaveBeyondCap())
      await openP

      // 補卡（2026-12-10 會議，services/fix-punch-policy.ts）：當日的上班補卡以送出當下為上班時間（前端送的時間不採用）；
      // 隔日以後補的標「事後補卡」。晚於 10:00／班別上班時間 → 同正常打卡，沒帶理由 400 late_reason_required（不建單），
      // 除非員工開了「不提示遲到理由」。核准後由 ledger 寫 late_reports。
      if (kind === "fix_punch") {
        const prepared = await prepareFixPunch({ tenantId, employeeId: self.id, startAt, endAt, segments })
        if (!prepared.ok) {
          res.status(prepared.error === "fix_punch_duplicate_pending" ? 409 : 400).json({ error: prepared.error, message: prepared.message })
          return
        }
        ;({ startAt, endAt, segments } = prepared)
        if (prepared.lateness) {
          const lateReason = normalizeLateReason(parsed.data.lateReason)
          if (lateReason) segments = withLateReason(segments, lateReason)
          else if ((parsed.data.lateReason ?? "").trim().length > LATE_REASON_MAX) {
            res.status(400).json({
              error: "invalid_body",
              details: { formErrors: [], fieldErrors: { lateReason: [`遲到原因最多 ${LATE_REASON_MAX} 字`] } },
            })
            return
          } else if (!(await loadEmployeeFeatures(tenantId, self.id)).skipLateReason) {
            res.status(400).json({
              error: "late_reason_required",
              lateMinutes: prepared.lateness.lateMinutes,
              threshold: prepared.lateness.threshold,
              punchTime: prepared.lateness.punchTime,
              workDate: prepared.lateness.workDate,
            })
            return
          }
        }
      }

      // 加班單時數以伺服器算的起訖差為準（2026-11-01 驗收）：用戶端 hours 由員工自填，可送 0／負數繞過上限、
      // 又讓整段日期算成「已核准」。起訖顛倒 → 400 invalid_ot_range；跨度 > 24h → 400 ot_span_too_long；
      // 帶了 hours 但 ≤ 0 或與起訖差相差超過 1 分鐘 → 400 invalid_ot_hours（附 expectedHours）。
      // 通過後一律寫入伺服器算的時數（加班單沒有扣休息的既有邏輯，員工端表單本來就送起訖差）。
      let hours = isVehicle ? undefined : hoursInput
      if (kind === "ot") {
        const v = validateOtRequestTimes(startAt, endAt, hoursInput ?? null)
        if (!v.ok) {
          res.status(400).json({
            error: v.error,
            ...(v.expectedHours != null ? { expectedHours: v.expectedHours } : {}),
            ...(v.maxHours != null ? { maxHours: v.maxHours } : {}),
          })
          return
        }
        hours = v.hours
      }
      // 請假單時數的伺服器端驗證（2026-11-08，services/leave-hours-validate.ts）：hours 與每段 > 0、不超過起訖、
      // 等於各段加總；跨日必須帶 segments。不過 → 400（invalid_leave_range／invalid_leave_hours／invalid_leave_segments／
      // leave_segments_required），否則額度上限可以用負數／低報時數繞過。通過後寫入驗過的時數。
      if (kind === "leave") {
        const v = validateLeaveRequestHours({
          startAt,
          endAt,
          hours: hoursInput ?? null,
          segments: segments ?? null,
          tz: await getTenantTimezone(tenantId),
        })
        if (!v.ok) {
          res.status(400).json({
            error: v.error,
            message: v.message,
            ...(v.maxHours != null ? { maxHours: v.maxHours } : {}),
            ...(v.expectedHours != null ? { expectedHours: v.expectedHours } : {}),
          })
          return
        }
        hours = v.hours ?? undefined
      }

      // Resolve the approver chain for this kind (services/approval-chain.ts):
      // 固定名單／直屬主管／主管逐級＋HR 覆核 → 老闆（tenant features）→ 第一位 hr_admin → 409。
      // 零用金與出差／公出一律「主管逐關 → 老闆最後一關」（flowRouteFor，2026-10-11）；
      // 跨縣市／海外出差仍查 'business_trip_intercity' flow。
      const span = { tenantId, employeeId: self.id, startAt, endAt }
      const capP = kind === "ot" ? early(() => checkOtRequestCaps({ tenantId, employeeId: self.id, request: { start_at: span.startAt, end_at: span.endAt } })) : null
      const overlapP = kind === "ot" ? early(() => otOverlapsNormalHours(span)) : null
      const otherOtP = kind === "ot" ? early(() => findOverlappingOtRequest(span)) : null
      const beyondCapReadsP =
        kind === "ot"
          ? early(async () => {
              const period = localDateKey(span.startAt, await getTenantTimezone(tenantId)).slice(0, 7)
              const { rules } = await loadRuleConfigFor(tenantId, period)
              return { rules, before: await otMinutesInPeriod(tenantId, self.id, period, { statuses: ["approved", "pending"] }) }
            })
          : null
      const leaveSpan = kind === "leave" && leaveTypeId ? { ...span, leaveTypeId, hours, segments: segments ?? null } : null
      const balanceP = leaveSpan ? early(() => checkLeaveBalanceForCreate({ ...span, leaveTypeId: leaveSpan.leaveTypeId, hours: leaveSpan.hours })) : null
      const menstrualP = leaveSpan ? early(() => checkMenstrualForCreate(leaveSpan)) : null
      const customP = leaveSpan ? early(() => checkCustomLeaveForCreate({ ...leaveSpan, deptId: self.deptId, hours: leaveSpan.hours ?? null })) : null
      const planP = leaveSpan
        ? early(() =>
            planStatutoryLeave(
              { ...leaveSpan, hours: leaveSpan.hours ?? null, eventDate: statutoryEventDate, relation: parsed.data.bereavementRelation },
              { statuses: ["approved", "pending"] },
            ),
          )
        : null
      const chain = await chainP
      if (!chain.ok) {
        // No approver can be determined — refuse rather than create a request
        // nobody can ever action（含「老闆關沒有任何非申請人、在職的老闆／平台管理員／HR 能簽」，安全驗收 B）。
        res.status(409).json({ error: chain.error, message: "找不到可以簽核這張單的人（需要非申請人、在職的老闆、平台管理員或 HR），請聯絡管理員設定簽核人" })
        return
      }
      const chainSteps = chain.steps
      // candidate_emp_ids／step_kind 是 migration 0049 的欄位：未套用時只寫
      // approver_emp_id（＝第一候選），201 回應仍以記憶體中的鏈回完整候選。
      const multi = await multiP

      // 加班事前核准制（2026-11-01）：核准關卡上限——某月「已核准＋本張落在該月」> 月上限（規則 monthlyCapHours，
      // 預設 40h）或某天「正常＋已核准延長＋本張落在該天」> 12h → 409 overtime_cap_exceeded，不建單。只在該月規則
      // requirePreApproval=true 時檢查（services/overtime-approval.ts）。檢查本身失敗（規則／DB 讀不到）→ 503
      // overtime_cap_check_failed（可重試），不默默放行。打卡不受影響（出勤照實記、加班費照打卡算）。
      if (kind === "ot") {
        let capExceeded: OtCapExceeded | null = null
        try {
          capExceeded = await capP
        } catch (capErr) {
          logger.warn({ err: capErr, tenantId, employeeId: self.id }, "POST /requests: overtime cap check failed")
          res.status(503).json({ error: "overtime_cap_check_failed" })
          return
        }
        if (capExceeded) {
          res.status(409).json(capExceeded)
          return
        }
        // 加班時段不可蓋到正常上班時間（2026-12-16 驗收 X2；services/settlement.ts otOverlapsNormalHours，與結算同一個
        // 正常時段來源）→ 400 ot_overlaps_work_hours＋中文 message。例假日／國定假日／休息日沒有正常時段，不擋。
        // 檢查本身失敗（DB 讀不到）只記 log、不擋單（結算端另有防護：補休只算與加班段重疊的分鐘）。
        try {
          const overlap = await overlapP
          if (overlap) {
            res.status(400).json({ error: OT_OVERLAPS_WORK_HOURS, message: otOverlapMessage(overlap), ...overlap })
            return
          }
        } catch (overlapErr) {
          logger.warn({ err: overlapErr, tenantId, employeeId: self.id }, "POST /requests: OT normal-hours overlap check failed")
        }
        // 同一段時間只能一張加班單（2026-12-16 驗收 Y2）：與自己另一張簽核中／已核准的加班單重疊 → 400 ot_request_overlap。
        try {
          const other = await otherOtP
          if (other) {
            res.status(400).json({ error: OT_REQUEST_OVERLAP, message: otRequestOverlapMessage(other, await getTenantTimezone(tenantId)) })
            return
          }
        } catch (dupErr) {
          logger.warn({ err: dupErr, tenantId, employeeId: self.id }, "POST /requests: OT request overlap check failed")
        }
      }

      // M1 月加班上限：kind='ot' 才算。只**標記**不擋單——出勤紀錄照實、超額部分
      // 由月表核准時歸入 overtime_settlements「另行給付」（WP1）。算不出來（規則讀
      // 失敗、時區查不到…）只記 log，不讓一張加班單送不出去。
      // 累計基準＝本月「已核准＋待簽」加班單（2026-09-23 起；原本只算已核准，員工連送
      // 多張未核准的大單一張都不會被標）。最終核准時再以已核准重算一次（decideOneRequest）。
      let beyondCap: BeyondCapResult | null = null
      if (kind === "ot") {
        try {
          const { rules, before } = (await beyondCapReadsP)!
          beyondCap = beyondCapCheck({
            approvedBeforeMinutes: before.approvedMinutes,
            pendingBeforeMinutes: before.pendingMinutes,
            requestedMinutes: requestMinutesOf({ hours: hours ?? null, start_at: startAt, end_at: endAt }),
            capMinutes: capMinutesFor(rules),
          })
        } catch (capErr) {
          logger.warn({ err: capErr, tenantId, employeeId: self.id }, "POST /requests: beyond-cap check failed")
          beyondCap = null
        }
        // 超過月上限（預設 40 小時）一定要寫原因（2026-12-27 I-12，0807 會議）：只要求填寫，不擋單也不鎖打卡。
        // 上限算不出來（上面的 catch）就不要求，不讓一張加班單送不出去。
        if (beyondCap?.beyondCap && !overtimeFreeReason(reason)) {
          res.status(400).json({
            error: "overtime_cap_reason_required",
            message: `本月加班累計會超過 ${Math.round((beyondCap.capMinutes / 60) * 10) / 10} 小時，請填寫超過的原因`,
            capMinutes: beyondCap.capMinutes,
            beyondCapMinutes: beyondCap.beyondCapMinutes,
          })
          return
        }
      }
      const hasBeyondCapCols = await beyondCapColsP

      // 請假額度上限（2026-11-08，services/leave-balance-cap.ts）：有額度的假別（申請起日所屬餘額桶 entitled＋deferred > 0）
      // 本單＋同桶簽核中假單 > 剩餘 → 400 leave_balance_insufficient，不建單。沒有桶／entitled=0 的記帳桶（事假等）不擋。
      // 檢查本身失敗 → 503 leave_balance_check_failed（可重試），不默默放行。
      let confirmed: SplitConfirmation | null = null
      if (kind === "leave" && leaveTypeId) {
        // 育嬰假以日計（2026-12-08，services/statutory-leave-cap.ts）：非整日 → 400 parental_leave_whole_days。
        // 假別讀不到只記 warn、不擋（前端同樣會擋；這是單位檢查，不是額度）。
        let leaveType: CreateLeaveType | null = null
        try {
          const { data: lt, error: ltErr } = await supabaseAdmin
            .from("leave_types")
            .select(`${await leaveTypeColsWithKind("code, name")}${(await leaveTypesHaveDisabledAt()) ? ", disabled_at" : ""}`)
            .eq("tenant_id", tenantId)
            .eq("id", leaveTypeId)
            .maybeSingle()
          if (ltErr) throw new Error(ltErr.message)
          leaveType = lt as unknown as CreateLeaveType | null
          if (leaveType?.disabled_at) {
            res.status(400).json({ error: "leave_type_disabled", message: `「${leaveType.name ?? ""}」已停用，請改選其他假別` })
            return
          }
          const notYet = lt ? notEffectiveMessage(lt as { code?: string | null; name?: string | null }, localDateKey(startAt, await getTenantTimezone(tenantId))) : null
          if (notYet) {
            res.status(400).json({ error: LEAVE_TYPE_NOT_EFFECTIVE, message: notYet })
            return
          }
          if (lt && statutoryCapKindOf(lt as { code?: string | null; name?: string | null; statutory_kind?: string | null }) === "parental") {
            // 整天＝班別整天工時（與 ESS 表單同一來源），取不到班別才用每日工時（services/full-day-hours.ts）。
            const fullDay = await loadFullDayHours(tenantId)
            if (!isWholeDayLeave({ hours: hours ?? null, segments: segments ?? null }, fullDay)) {
              res.status(400).json({ error: PARENTAL_LEAVE_WHOLE_DAYS, message: PARENTAL_LEAVE_WHOLE_DAYS_MESSAGE })
              return
            }
          }
        } catch (ltErr) {
          logger.warn({ err: ltErr, tenantId, employeeId: self.id }, "POST /requests: parental whole-day check skipped")
        }
        // 喪假：往生日期與關係必填——沒有就無法判斷是不是同一次喪事、可請幾日（2026-12-24 驗收）。
        if (
          isBereavementKind(statutoryLeaveKindOf(leaveType)) &&
          (!statutoryEventDate || !parsed.data.bereavementRelation) &&
          (await leaveRequestsHaveStatutorySplit())
        ) {
          res.status(400).json({ error: STATUTORY_EVENT_REQUIRED, message: "請填往生日期與往生者跟你的關係，系統依此判斷可請日數（8／6／3 日）" })
          return
        }
        let insufficient: LeaveBalanceInsufficient | null = null
        try {
          insufficient = await balanceP
        } catch (capErr) {
          logger.warn({ err: capErr, tenantId, employeeId: self.id }, "POST /requests: leave balance check failed")
          res.status(503).json({ error: LEAVE_BALANCE_CHECK_FAILED })
          return
        }
        if (insufficient) {
          res.status(400).json(insufficient)
          return
        }
        // 生理假（2026-11-17，services/menstrual-leave.ts）：當月（已核准＋簽核中＋本單）> 1 日 → 400 menstrual_monthly_cap；
        // 一年內超過 3 日併入病假的部分 > 病假剩餘（病假有額度時）→ 400 menstrual_exceeds_sick_balance。不是生理假 → 不檢查。
        let menstrual: MenstrualViolation | null = null
        try {
          menstrual = await menstrualP
        } catch (capErr) {
          logger.warn({ err: capErr, tenantId, employeeId: self.id }, "POST /requests: menstrual leave check failed")
          res.status(503).json({ error: LEAVE_BALANCE_CHECK_FAILED })
          return
        }
        if (menstrual) {
          res.status(400).json(menstrual)
          return
        }
        // 公司自訂假別（2026-12-27，sql/0204）：適用對象不符、或超過公司額度（已核准＋簽核中＋本單）→ 400。
        // 法定假別不套用；欄位未套退回舊行為。檢查失敗同額度桶：503 可重試，不默默放行。
        try {
          const customProblem = await customP
          if (customProblem) {
            res.status(400).json(customProblem)
            return
          }
        } catch (capErr) {
          logger.warn({ err: capErr, tenantId, employeeId: self.id }, "POST /requests: custom leave check failed")
          res.status(503).json({ error: LEAVE_BALANCE_CHECK_FAILED })
          return
        }
        // 超過法定額度（2026-12-24，services/statutory-leave-split.ts）：家庭照顧、婚、喪、產檢、陪產超過的部分改以事假計，
        // 事假一年超過 14 日、請假期限已過要簽核人同意 → 先告訴員工怎麼拆、扣多少；確認後才建單，確認的內容存在單上。
        try {
          const plan = await planP
          if (needsConfirm(plan) && !acknowledges(plan, parsed.data)) {
            const hourly = await estimateLeaveHourly(tenantId, self.id, localDateKey(startAt, await getTenantTimezone(tenantId)).slice(0, 7))
            res.status(409).json(splitPromptBody(plan, hourly))
            return
          }
          confirmed = plan ? confirmationOf(plan, self.id) : null
        } catch (planErr) {
          logger.warn({ err: planErr, tenantId, employeeId: self.id }, "POST /requests: statutory split check failed")
          res.status(503).json({ error: LEAVE_BALANCE_CHECK_FAILED })
          return
        }
      }

      // 公務車預約：鏈解析成功之後、建申請單之前先佔時段（vehicle_bookings，exclusion constraint）。
      // 撞時段 → 409 vehicle_booking_conflict，**不建任何申請單**；後面任何一步失敗都要 cancelSlot 釋放。
      let slot: { bookingId: string; vehicle: { id: string; plateNo: string; model: string } } | null = null
      if (isVehicle) {
        const reserved = await reserveVehicleSlot({
          tenantId,
          employeeId: self.id,
          vehicleId: vehicleId as string,
          startAt,
          endAt,
          purpose: reason as string,
          destination: location ?? null,
          passengers: passengers ?? null,
        })
        if (!reserved.ok) {
          res.status(reserved.status).json(reserved.body)
          return
        }
        slot = { bookingId: reserved.bookingId, vehicle: reserved.vehicle }
      }

      // Create the request (pending, step 1).
      const { data: created, error: reqErr } = await supabaseAdmin
        .from("leave_requests")
        .insert({
          tenant_id: tenantId,
          employee_id: self.id,
          kind,
          leave_type_id: isVehicle ? null : (leaveTypeId ?? null),
          start_at: startAt,
          end_at: endAt,
          hours: hours ?? null,
          reason: reason ?? null,
          agent_name: isVehicle ? null : (agentName ?? null),
          payout: kind === "ot" ? (payout ?? null) : null,
          trip_type: kind === "business_trip" ? (tripType ?? null) : null,
          // 公務車預約：location＝目的地（2026-11-05）。
          location: kind === "business_trip" || isVehicle ? (location ?? null) : null,
          trip_scope: kind === "business_trip" ? (tripScope ?? null) : null,
          // 預估花費：出差給簽核者判斷；零用金「自行墊付」（不預支）時，這是簽核者要核的金額
          // （預支金額則是 advance_requested，沒預支＝null／0，核准時不開 advances，見 services/ledger.openAdvance）。
          estimated_cost: kind === "business_trip" || kind === "petty_cash" ? (estimatedCost ?? null) : null,
          advance_requested:
            kind === "business_trip" || kind === "petty_cash"
              ? (advanceRequested ?? null)
              : null,
          ...(kind === "business_trip" && parsed.data.companyPaidTicket && (await leaveRequestsHaveTicket())
            ? { company_paid_ticket: parsed.data.companyPaidTicket }
            : {}),
          remark: remark ?? null,
          segments: segments ?? null,
          ...(kind === "leave" && (await leaveRequestsHaveStatutorySplit())
            ? {
                ...(statutoryEventDate ? { statutory_event_date: statutoryEventDate } : {}),
                ...(confirmed || parsed.data.bereavementRelation
                  ? { statutory_split: { ...(parsed.data.bereavementRelation ? { relation: parsed.data.bereavementRelation } : {}), ...(confirmed ? { confirmed } : {}) } }
                  : {}),
              }
            : {}),
          status: "pending",
          current_step: 1,
          ...(hasBeyondCapCols && beyondCap
            ? { beyond_cap: beyondCap.beyondCap, beyond_cap_detail: beyondCap }
            : {}),
        })
        .select("id")
        .single()
      if (reqErr || !created) {
        if (slot) await cancelSlot(tenantId, slot.bookingId)
        next(new Error(`POST /requests (insert): ${reqErr?.message}`))
        return
      }
      const requestId = created.id as string

      // 公務車預約：時段連上申請單；失敗 → 申請單軟刪（同下方 steps 失敗的回滾寫法）＋釋放時段。
      if (slot) {
        try {
          await linkBookingToRequest(tenantId, slot.bookingId, requestId)
        } catch (linkErr) {
          await supabaseAdmin
            .from("leave_requests")
            .update({
              deleted_at: new Date().toISOString(),
              delete_reason: "建單失敗自動回滾：公務車預約連結失敗",
            })
            .eq("id", requestId)
          await cancelSlot(tenantId, slot.bookingId)
          next(linkErr)
          return
        }
      }

      // Materialise the ordered approval steps.
      const stepRows = chainSteps.map((step, i) => ({
        tenant_id: tenantId,
        request_id: requestId,
        step_order: i + 1,
        approver_emp_id: step.candidateEmpIds[0],
        decision: "pending",
        ...(multi ? { candidate_emp_ids: step.candidateEmpIds, step_kind: step.kind } : {}),
      }))
      const { data: steps, error: stepErr } = await supabaseAdmin
        .from("approval_steps")
        .insert(stepRows)
        .select("step_order, approver_emp_id")
        .order("step_order", { ascending: true })
      if (stepErr || !steps) {
        // 回滾：簽核鏈建不起來，這張單不該留在列表上。但 leave_requests 受
        // sql/0018 的 no_hard_delete trigger 保護，不能實體刪除，改標記註銷。
        // （此列剛建立、無簽核軌跡，不是證據，但仍走同一條軟刪除路徑。）
        await supabaseAdmin
          .from("leave_requests")
          .update({
            deleted_at: new Date().toISOString(),
            delete_reason: "建單失敗自動回滾：簽核鏈建立失敗",
          })
          .eq("id", requestId)
        // 公務車預約：DB trigger 會在軟刪時把預約設 cancelled；這裡再明確釋放一次（trigger 未套用的環境也安全）。
        if (slot) await cancelSlot(tenantId, slot.bookingId)
        next(new Error(`POST /requests (steps): ${stepErr?.message}`))
        return
      }

      // 通知第 1 關簽核者（best-effort：入列失敗只記 log，不影響 201）。
      let notified = 0
      try {
        const ctx = await loadRequestContext(tenantId, self.id, isVehicle ? null : (leaveTypeId ?? null), kind)
        notified = await notifyStepApprover({
          tenantId,
          lr: {
            id: requestId,
            kind,
            employee_id: self.id,
            leave_type_id: isVehicle ? null : (leaveTypeId ?? null),
            start_at: startAt,
            end_at: endAt,
            hours: hours ?? null,
            reason: reason ?? null,
            segments: segments ?? null,
          },
          ctx,
          approverEmpIds: chainSteps[0].candidateEmpIds,
          stepKind: chainSteps[0].kind,
          step: 1,
          totalSteps: chainSteps.length,
          event: "submitted",
          actedByEmpId: self.id,
          extraNote: slot
            ? `車輛：${slot.vehicle.plateNo}（${slot.vehicle.model}）；目的地：${location ?? "—"}`
            : (beyondCapNote(beyondCap) ?? fixPunchNote(kind === "fix_punch" ? segments : undefined)),
          beyondCap,
        })
      } catch (notifyErr) {
        logger.warn({ err: notifyErr, requestId }, "POST /requests: submit notification failed")
      }

      // 送出後前端要顯示「等待 ○○○ 簽核」：非 HR 拿不到 GET /employees，姓名由這裡帶。
      const approverNames = await approverNamesById(
        tenantId,
        chainSteps.flatMap((step) => step.candidateEmpIds),
      )

      res.status(201).json({
        requestId,
        approvalSource: chain.source,
        notified,
        // M1：非加班單一律 null；加班單回整份判定（前端可據此即時提示「將另行給付」）。
        beyondCap,
        // 公務車預約才有（2026-11-05）。
        ...(slot ? { vehicleBookingId: slot.bookingId } : {}),
        steps: steps.map((s) => {
          const chainStep = chainSteps[(s.step_order as number) - 1]
          const candidateEmpIds = chainStep?.candidateEmpIds ?? [s.approver_emp_id as string]
          return {
            stepOrder: s.step_order,
            approverEmpId: s.approver_emp_id,
            approverName: approverNames.get(s.approver_emp_id as string) ?? null,
            candidateEmpIds,
            candidateNames: candidateEmpIds.map((id) => approverNames.get(id)).filter((n): n is string => !!n),
            kind: (chainStep?.kind ?? null) as StepKind | null,
          }
        }),
      })
    } catch (err) {
      next(err)
    }
  },
)

type CreateLeaveType = { code?: string | null; name?: string | null; statutory_kind?: string | null; disabled_at?: string | null }

/** 員工看過並確認了「現在算出來的」拆法：帶確認旗標，且畫面上的時數（有帶的話）與現在相同。 */
function acknowledges(plan: StatutoryPlan, body: { acknowledgeStatutorySplit?: boolean; acknowledgedSplitHours?: number }): boolean {
  if (!body.acknowledgeStatutorySplit) return false
  return body.acknowledgedSplitHours === undefined || Math.abs(body.acknowledgedSplitHours - (plan.split?.hours ?? 0)) < 0.01
}

function splitPromptBody(plan: StatutoryPlan, hourly: number | null) {
  return {
    error: STATUTORY_SPLIT_CONFIRM_REQUIRED,
    message: statutoryPlanMessage(plan, hourly),
    split: plan.split,
    personalOver: plan.personalOver,
    notices: plan.notices,
  }
}

/**
 * POST /requests/:id/confirm-statutory-split — 申請人確認自己待簽核的單超過法定額度要怎麼拆（2026-12-24）。
 * 不帶 acknowledgeStatutorySplit → 409 回說明（含約扣多少）；帶了且內容沒變 → 記在單上，之後核准才會照這個拆。
 * 以「已核准的其他假單」計算，與核准時同一個基準。
 */
requestsRouter.post(
  "/requests/:id/confirm-statutory-split",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = confirmSplitSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, userId)
      const requestId = req.params.id as string
      if (!self) {
        res.status(404).json({ error: "not_found" })
        return
      }
      // 和核准用同一把鎖：確認到一半主管核准，會把核准寫上的拆段紀錄蓋掉。
      await withEmployeeLeaveLock(tenantId, self.id, async () => {
        const { data, error } = (await leaveRequestsHaveStatutorySplit())
          ? await supabaseAdmin
              .from("leave_requests")
              .select(`${DECIDE_COLS}, statutory_event_date, statutory_split`)
              .eq("tenant_id", tenantId)
              .eq("id", requestId)
              .is("deleted_at", null)
              .maybeSingle()
          : { data: null, error: null }
        if (error) throw new Error(`confirm statutory split (load): ${error.message}`)
        const lr = data as unknown as DecideRow | null
        // 不是本人的單 → 當作不存在（HR 也不能代為確認）。
        if (!lr || lr.employee_id !== self.id || lr.kind !== "leave" || !lr.leave_type_id) {
          res.status(404).json({ error: "not_found" })
          return
        }
        if (lr.status !== "pending") {
          res.status(409).json({ error: "not_pending" })
          return
        }
        const plan = await planStatutoryLeave(splitTargetOf(tenantId, lr), { statuses: ["approved"] })
        if (!plan?.split) {
          res.status(200).json({ confirmed: true, splitHours: 0 })
          return
        }
        if (!acknowledges(plan, parsed.data)) {
          const hourly = await estimateLeaveHourly(tenantId, self.id, localDateKey(lr.start_at, await getTenantTimezone(tenantId)).slice(0, 7))
          res.status(409).json(splitPromptBody(plan, hourly))
          return
        }
        await updateSplitMeta(tenantId, requestId, { confirmed: confirmationOf(plan, self.id)! })
        await writeAuditLog({
          tenantId,
          tableName: "leave_requests",
          recordId: requestId,
          action: "UPDATE",
          actorEmpId: self.id,
          context: `員工確認拆分：${plan.split.hours} 小時改以「${plan.split.personalName}」計`,
          oldRow: null,
          newRow: { splitHours: plan.split.hours, entries: plan.split.entries },
        })
        res.status(200).json({ confirmed: true, splitHours: plan.split.hours })
      })
    } catch (err) {
      if (err instanceof LeaveLockBusyError) {
        res.status(503).json({ error: "leave_lock_busy", message: "這張單正在處理中，請稍後再確認一次" })
        return
      }
      next(err)
    }
  },
)

/**
 * PATCH /requests/:id/statutory-event — HR 補上（或更正）婚／喪／產檢／陪產假的事件日期與往生者關係。
 * 給以前沒填的舊單用；只改這兩項資料、留稽核，不重算已核准的單，之後的單會依它判斷是不是同一次事件。
 */
requestsRouter.patch(
  "/requests/:id/statutory-event",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = statutoryEventSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self || !isHrRole(self.role)) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      if (!(await leaveRequestsHaveStatutorySplit())) {
        res.status(409).json({ error: "statutory_event_unavailable", message: "此功能尚未開通，暫時不能補事件日期" })
        return
      }
      const requestId = req.params.id as string
      const { data, error } = await supabaseAdmin
        .from("leave_requests")
        .select("id, employee_id, kind, leave_type_id, statutory_event_date, statutory_split")
        .eq("tenant_id", tenantId)
        .eq("id", requestId)
        .is("deleted_at", null)
        .maybeSingle()
      if (error) throw new Error(`statutory event (load): ${error.message}`)
      const lr = data as { employee_id: string; kind: string; leave_type_id: string | null; statutory_event_date: string | null; statutory_split: unknown } | null
      if (!lr || lr.kind !== "leave" || !lr.leave_type_id) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const { data: lt, error: ltErr } = await supabaseAdmin
        .from("leave_types")
        .select(await leaveTypeColsWithKind("id, code, name"))
        .eq("tenant_id", tenantId)
        .eq("id", lr.leave_type_id)
        .maybeSingle()
      if (ltErr) throw new Error(`statutory event (leave type): ${ltErr.message}`)
      const typeKind = statutoryLeaveKindOf(lt as unknown as CreateLeaveType | null)
      if (!statutoryEventLabel(typeKind)) {
        res.status(400).json({ error: "statutory_event_not_applicable", message: "這種假別不需要事件日期" })
        return
      }
      if (isBereavementKind(typeKind) && !parsed.data.relation) {
        res.status(400).json({ error: STATUTORY_EVENT_REQUIRED, message: "喪假請一併選擇往生者與員工的關係" })
        return
      }
      await withEmployeeLeaveLock(tenantId, lr.employee_id, async () => {
        const { error: upErr } = await supabaseAdmin
          .from("leave_requests")
          .update({ statutory_event_date: parsed.data.eventDate })
          .eq("tenant_id", tenantId)
          .eq("id", requestId)
        if (upErr) throw new Error(`statutory event (update): ${upErr.message}`)
        if (isBereavementKind(typeKind)) await updateSplitMeta(tenantId, requestId, { relation: parsed.data.relation })
      })
      await writeAuditLog({
        tenantId,
        tableName: "leave_requests",
        recordId: requestId,
        action: "UPDATE",
        actorEmpId: self.id,
        context: "HR 補登法定假事件資料（不重算已核准的假單）",
        oldRow: { statutory_event_date: lr.statutory_event_date, relation: parseSplitMeta(lr.statutory_split).relation ?? null },
        newRow: { statutory_event_date: parsed.data.eventDate, relation: parsed.data.relation ?? null },
      })
      res.status(200).json({ id: requestId })
    } catch (err) {
      if (err instanceof LeaveLockBusyError) {
        res.status(503).json({ error: "leave_lock_busy", message: "這張單正在處理中，請稍後再試一次" })
        return
      }
      next(err)
    }
  },
)

/**
 * GET /requests/fix-punch-context?date=YYYY-MM-DD — 補卡表單要的規則（2026-12-10，本人）：
 * `{ date, today, inTimeSource, outDefault, outDefaultSource }`（services/fix-punch-policy.ts）。
 */
requestsRouter.get(
  "/requests/fix-punch-context",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const date = typeof req.query.date === "string" ? req.query.date : ""
    if (!isRealDateKey(date)) {
      res.status(400).json({ error: "invalid_date" })
      return
    }
    try {
      const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }
      res.status(200).json(await loadFixPunchContext(tenantId, self.id, date))
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /requests?status= — list requests visible to the caller.
 *
 * Role-based scoping (on top of the always-on tenant filter):
 *   • ?scope=mine → any role, only the requests I filed (ESS「我的申請」；HR
 *     帳號在員工前台也只看自己，不再看到全公司)。
 *   • HR admin / platform admin → the whole tenant.
 *   • Any other role → the union of "requests I filed" and "requests where it is
 *     currently my turn to approve" (a pending request whose current_step's
 *     approver is me).
 * Optional ?status= / ?kind= / ?from= / ?to= narrow further. Every branch returns
 * rows through services/request-enrich (申請人／假別名／附件數／關卡進度／
 * 現行簽核者姓名／駁回理由)——a superset of the old shape, so admin callers
 * (/admin/form-records, /admin/approvals, leave-balances) are unaffected.
 */
requestsRouter.get(
  "/requests",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }

    const parsed = querySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const { status, kind, employeeId, from, to, scope, countOnly } = parsed.data
    const listFilter: RequestListFilter = { tenantId, status, kind, from, to }

    try {
      const self = await resolveSelf(tenantId, userId)
      const isHr = isHrRole(self?.role)

      if (scope === "mine") {
        if (countOnly) {
          // 任何角色都釘在自己；沒有員工列 → 不可能的 id → 空陣列（不外洩）。
          let cq = supabaseAdmin
            .from("leave_requests")
            .select("id", { count: "exact", head: true })
            .eq("tenant_id", tenantId)
            .is("deleted_at", null)
            .eq("employee_id", self?.id ?? NIL_UUID)
          if (status) cq = cq.eq("status", status)
          if (kind) cq = cq.eq("kind", kind)
          if (from) cq = cq.gte("start_at", `${from}T00:00:00.000Z`)
          if (to) cq = cq.lte("start_at", `${to}T23:59:59.999Z`)
          const { count, error } = await cq
          if (error) {
            next(new Error(`GET /requests (mine count): ${error.message}`))
            return
          }
          res.status(200).json({ count: count ?? 0 })
          return
        }
        // 任何角色都釘在自己；沒有員工列 → 不可能的 id → 空陣列（不外洩）。
        const cols = await requestCols()
        const { data, error } = await readAllRequests(
          cols,
          (q) => q.eq("employee_id", self?.id ?? NIL_UUID),
          listFilter,
          "GET /requests (mine)",
        )
        if (error) {
          next(new Error(`GET /requests (mine): ${error.message}`))
          return
        }
        res.status(200).json({ requests: await withRequestExtras(tenantId, asRequestRows(data)) })
        return
      }

      if (isHr) {
        if (countOnly) {
          let cq = supabaseAdmin
            .from("leave_requests")
            .select("id", { count: "exact", head: true })
            .eq("tenant_id", tenantId)
            .is("deleted_at", null)
          if (status) cq = cq.eq("status", status)
          if (kind) cq = cq.eq("kind", kind)
          if (employeeId) cq = cq.eq("employee_id", employeeId)
          if (from) cq = cq.gte("start_at", `${from}T00:00:00.000Z`)
          if (to) cq = cq.lte("start_at", `${to}T23:59:59.999Z`)
          const { count, error } = await cq
          if (error) {
            next(new Error(`GET /requests (hr count): ${error.message}`))
            return
          }
          res.status(200).json({ count: count ?? 0 })
          return
        }
        const cols = await requestCols()
        const { data, error } = await readAllRequests(
          cols,
          (q) => (employeeId ? q.eq("employee_id", employeeId) : q),
          listFilter,
          "GET /requests (hr)",
        )
        if (error) {
          next(new Error(`GET /requests (hr): ${error.message}`))
          return
        }
        // 簽核中的請假單附剩餘假摘要（leaveBalance；後台簽核表格用，批次查詢）。
        res.status(200).json({ requests: await withRequestExtras(tenantId, asRequestRows(data), { hr: true }) })
        return
      }

      // Non-HR: own requests ∪ requests currently awaiting my approval.
      const selfId = self?.id ?? NIL_UUID

      // (a) 只有「pending 且現行關卡是我」的別人的單會可見（isVisible），所以只需要 pending 單上我的關卡。
      // 2026-12：以前撈我參與過的**所有歷史**關卡、把 id 全塞進 `id.in.(…)`，主管越資深網址越長；現在先在 DB 端
      // 篩出 pending 單，再只查這些單上我的關卡（分批、分頁讀完）。可見性判斷（isVisible）完全不變。
      const stepByRequest = new Map<string, Set<number>>()
      if (!status || status === "pending") {
        const { data: pendRows, error: pendErr } = await readAllRequests(
          "id, created_at",
          (q) => q.eq("status", "pending"),
          listFilter,
          "GET /requests (pending ids)",
        )
        if (pendErr) {
          next(new Error(`GET /requests (steps): ${pendErr.message}`))
          return
        }
        const pendingIds = (pendRows as Array<{ id: string }>).map((r) => r.id)
        const stepPages = await Promise.all(
          chunk(pendingIds, 200).map((ids) =>
            fetchAllPages<{ request_id: string; step_order: number }>(
              (f, t) => myStepsQuery(tenantId, selfId, { requestIds: ids, range: [f, t] }),
              "GET /requests (steps)",
            ),
          ),
        )
        for (const page of stepPages) {
          if (page.error) {
            next(new Error(`GET /requests (steps): ${page.error.message}`))
            return
          }
          for (const s of page.data) {
            const set = stepByRequest.get(s.request_id) ?? new Set<number>()
            set.add(s.step_order as number)
            stepByRequest.set(s.request_id, set)
          }
        }
      }
      const candidateIds = Array.from(stepByRequest.keys())

      // Keep: my own requests, OR a pending request where my step == current_step.
      // 這個判斷跨了兩份資料（DB 篩不出「current_step 剛好等於我的關卡」），countOnly
      // 也一樣要照這個邏輯過濾才會跟不帶時的 requests.length 一致——差別只在只
      // 選 4 個最小欄位、不跑 enrichRequestRows（多支查詢的補齊，是 24KB 的主因）。
      function isVisible(r: { id: string; employee_id: string; status: string; current_step: number }): boolean {
        if (r.employee_id === selfId) return true
        if (r.status !== "pending") return false
        const myStepOrders = stepByRequest.get(r.id)
        return !!myStepOrders && myStepOrders.has(r.current_step)
      }

      // (b) 我自己的單 ∪ 我有關卡的 pending 單（各自分頁讀完、以 id 去重，新的在前）。
      const loadOwnAndCandidates = async (cols: string): Promise<{ data: unknown[]; error: null } | { data: null; error: { message: string } }> => {
        const parts = await Promise.all([
          readAllRequests(cols, (q) => q.eq("employee_id", selfId), listFilter, "GET /requests (self)"),
          ...chunk(candidateIds, 200).map((ids) =>
            readAllRequests(cols, (q) => q.in("id", ids), listFilter, "GET /requests (self)"),
          ),
        ])
        const byId = new Map<string, { id: string; created_at?: string }>()
        for (const part of parts) {
          if (part.error) return { data: null, error: part.error }
          for (const r of part.data as Array<{ id: string; created_at?: string }>) byId.set(r.id, r)
        }
        return { data: sortNewestFirst([...byId.values()]), error: null }
      }

      if (countOnly) {
        const { data: rows, error } = await loadOwnAndCandidates("id, employee_id, status, current_step, created_at")
        if (error) {
          next(new Error(`GET /requests (self count): ${error.message}`))
          return
        }
        const minimalRows = rows as unknown as Array<{ id: string; employee_id: string; status: string; current_step: number }>
        res.status(200).json({ count: minimalRows.filter(isVisible).length })
        return
      }

      const { data, error } = await loadOwnAndCandidates(await requestCols())
      if (error) {
        next(new Error(`GET /requests (self): ${error.message}`))
        return
      }

      const visible = asRequestRows(data).filter(isVisible)

      // 輪到我簽的請假單附剩餘假摘要（自己的單不附：自己的餘額走 GET /leave-balances 與 ESS 分頁守門）。
      res.status(200).json({
        requests: await withRequestExtras(tenantId, visible, { only: (r) => r.employee_id !== selfId, hr: false }),
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * 老闆關：platform_admin 與目前設定的老闆也是簽核人（2026-10-27 業主：平台管理員就是老闆；第三輪驗收 2）——全租戶待簽、
 * 現行關卡是老闆關的單都列進來，但不含自己的單。老闆關的判斷套 bossGateStep（第三輪驗收 5：舊單候選含老闆的關卡、
 * S2：鏈裡完全沒有老闆的舊單最後一關）。step_kind 是 migration 0049 的欄位，未套用時只認候選。
 * 不是老闆／平台管理員 → 空。
 */
async function loadBossPendingSteps(tenantId: string, self: { id: string; role: string }): Promise<Map<string, Set<number>>> {
  const out = new Map<string, Set<number>>()
  const bossEmpId = await loadConfiguredBossEmpId(tenantId)
  if (!isPlatformAdminRole(self.role) && !isConfiguredBoss(bossEmpId, self.id)) return out
  if (!(await approvalStepsHaveCandidates())) return out
  const { data: pendReqs, error: pendErr } = await supabaseAdmin
    .from("leave_requests")
    .select("id, kind, current_step, employee_id")
    .eq("tenant_id", tenantId)
    .is("deleted_at", null)
    .eq("status", "pending")
  if (pendErr) throw new Error(`GET /requests/pending-approvals (boss requests): ${pendErr.message}`)
  const reqs = ((pendReqs ?? []) as Array<{ id: string; kind: string; current_step: number; employee_id: string }>).filter(
    (r) => r.employee_id !== self.id,
  )
  if (reqs.length === 0) return out
  const { data: allSteps, error: bossErr } = await supabaseAdmin
    .from("approval_steps")
    .select("request_id, step_order, approver_emp_id, candidate_emp_ids, step_kind")
    .eq("tenant_id", tenantId)
    .in("request_id", reqs.map((r) => r.id))
  if (bossErr) throw new Error(`GET /requests/pending-approvals (boss steps): ${bossErr.message}`)
  const byReq = new Map<string, Array<ChainStepRow & { request_id: string }>>()
  for (const st of (allSteps ?? []) as Array<ChainStepRow & { request_id: string }>) {
    const arr = byReq.get(st.request_id) ?? []
    arr.push(st)
    byReq.set(st.request_id, arr)
  }
  for (const r of reqs) {
    const steps = byReq.get(r.id) ?? []
    const cur = steps.find((st) => st.step_order === r.current_step)
    if (!cur) continue
    if (!isBossStep(bossGateStep(cur, bossGateCtxOf(r.kind, bossEmpId, steps, r.current_step)))) continue
    out.set(r.id, new Set([r.current_step]))
  }
  return out
}

/**
 * GET /requests/pending-approvals — 「輪到我簽」的單，任何角色都可呼叫，只回
 * 自己是**現行關卡**簽核者的 pending 單（HR 也只拿自己被指派的，整租戶清單走
 * GET /requests）。主管端 ESS 簽核頁（/ess/approvals）與 EssHeader 的「待我簽核」
 * 徽章用。每列附申請人姓名／工號／部門、假別名稱、附件數與關卡進度——非 HR
 * 拿不到 GET /employees，這些名稱必須由這裡一併帶出。
 *
 * `?countOnly=1` → `{ requests: [], count }`：同一套可見性過濾，只算張數、不補齊顯示欄位（選單徽章用）。
 */
requestsRouter.get(
  "/requests/pending-approvals",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const countOnly = req.query.countOnly === "1"
    const none = countOnly ? { requests: [], count: 0 } : { requests: [] }
    try {
      const self = await resolveSelf(tenantId, userId)
      // 非在職（停用／離職）帳號不是任何關的簽核人（2026-10-27 業主追加 A）。
      if (!self || !self.active) {
        res.status(200).json(none)
        return
      }

      // 「我有份的關卡」與「老闆關」兩條讀取互不依賴 → 一起發出，照原順序處理結果。
      const myStepsP = early(() => myStepsQuery(tenantId, self.id, { pendingOnly: true }))
      const bossStepsP = early(() => loadBossPendingSteps(tenantId, self))
      const { data: mySteps, error: stepErr } = await myStepsP
      if (stepErr) {
        next(new Error(`GET /requests/pending-approvals (steps): ${stepErr.message}`))
        return
      }
      const stepByRequest = new Map<string, Set<number>>()
      for (const s of mySteps ?? []) {
        const set = stepByRequest.get(s.request_id as string) ?? new Set<number>()
        set.add(s.step_order as number)
        stepByRequest.set(s.request_id as string, set)
      }
      const bossStepByRequest = await bossStepsP
      const candidateIds = Array.from(new Set([...stepByRequest.keys(), ...bossStepByRequest.keys()]))
      if (candidateIds.length === 0) {
        res.status(200).json(none)
        return
      }

      const cols: string = countOnly ? "id, employee_id, current_step" : await requestCols()
      const { data: rows, error: rowErr } = await supabaseAdmin
        .from("leave_requests")
        .select(cols)
        .eq("tenant_id", tenantId)
        .is("deleted_at", null)
        .eq("status", "pending")
        .in("id", candidateIds)
        .order("created_at", { ascending: true })
      if (rowErr) {
        next(new Error(`GET /requests/pending-approvals (requests): ${rowErr.message}`))
        return
      }
      // 自己的單一律不列（不能簽自己的單，所有關卡；2026-10-27 業主追加 B）。
      const mine = asRequestRows(rows).filter(
        (r) =>
          r.employee_id !== self.id &&
          (!!stepByRequest.get(r.id)?.has(r.current_step) || !!bossStepByRequest.get(r.id)?.has(r.current_step)),
      )
      if (countOnly) {
        res.status(200).json({ requests: [], count: mine.length })
        return
      }
      if (mine.length === 0) {
        res.status(200).json(none)
        return
      }

      // 與 GET /requests 同一套補齊（申請人姓名／工號／部門、假別名、附件數、關卡進度、
      // 現行關卡候選與姓名）；current_approver_emp_id＝該關 approver_emp_id（第一候選），
      // 「輪到我」請看 current_candidate_emp_ids 是否含自己。
      // 請假單附剩餘假摘要 leaveBalance（看得到這列＝簽核人，不另開餘額權限；批次查詢，不隨列數 N+1）。
      res.status(200).json({
        requests: await withRequestExtras(tenantId, mine, { hr: isHrRole(self.role) }),
      })
    } catch (err) {
      next(err)
    }
  },
)

// Shared decision handler for the single approve/reject endpoints. Delegates to
// decideOneRequest — the same engine the batch endpoint uses — so the three exits
// (reject / advance / final approve) post the same notifications and write the
// same acted_by_emp_id audit column regardless of entry point. HR/platform
// admins may act in place of the current approver (代簽); approval_steps.
// acted_by_emp_id then records the HR, not the nominal approver.
/** 加班時段蓋到正常上班時間（2026-12-16 驗收 X2）。 */
const OT_OVERLAPS_WORK_HOURS = "ot_overlaps_work_hours"
/** 加班單時段與同一位員工另一張有效加班單重疊（2026-12-16 驗收 Y2）。 */
const OT_REQUEST_OVERLAP = "ot_request_overlap"

const DECISION_ERROR_STATUS: Record<string, number> = {
  not_found: 404,
  not_pending: 409,
  current_step_not_found: 409,
  not_current_approver: 403,
  // 自己的單不能簽（stepActorStanding）。
  own_request: 403,
  // 同一張單同一人不能簽兩關（含代簽；L1）。
  already_signed_step: 403,
  // 舊單鏈裡沒有老闆關：最後一關要由老闆／平台管理員（老闆）核准（第三輪安全驗收 S2）。
  boss_step_required: 409,
  attachment_required: 409,
  // 發薪鎖定：這張單碰到已結算月（回應多帶 period）。
  period_closed: 409,
  // 加班事前核准制：核准後會超過月上限（40h）或單日 12h（回應帶 limit／capHours／currentHours／requestedHours）。
  overtime_cap_exceeded: 409,
  // 加班時段蓋到正常上班時間（2026-12-16 驗收 X2；回應帶中文 message）。
  [OT_OVERLAPS_WORK_HOURS]: 400,
  [OT_REQUEST_OVERLAP]: 400,
  // 上限檢查本身失敗（規則／DB 讀不到）：可重試。
  overtime_cap_check_failed: 503,
  // 請假額度上限（2026-11-08）：有額度的假別核准後會超過剩餘（回應帶 leaveTypeId／requestedHours／availableHours）。
  leave_balance_insufficient: 409,
  // 額度檢查／扣款本身失敗：可重試，核准未成立。
  leave_balance_check_failed: 503,
  // 額度不足要退回 pending 卻失敗：單子仍是 approved（未扣額度），需人工處理（回應帶中文 message）。
  leave_balance_revert_failed: 500,
  // 生理假（2026-11-17）：每月 1 日上限、超過全年 3 日併入病假而病假剩餘不足（回應帶 message 與數字）。
  [MENSTRUAL_MONTHLY_CAP]: 409,
  [MENSTRUAL_EXCEEDS_SICK_BALANCE]: 409,
  // 事假（含家庭照顧假）一年超過 14 日：主管要明確同意（overLimitConsent）才能核准（2026-12-24）。
  [PERSONAL_OVER_LIMIT_CONSENT_REQUIRED]: 409,
  // 法定假期限已過、或事件資料不全：簽核人看過再決定（同樣帶 overLimitConsent）。
  [STATUTORY_REVIEW_CONSENT_REQUIRED]: 409,
  // 要拆成事假的部分員工還沒確認、或與確認的不同：請員工到「我的申請」確認後再核准。
  [SPLIT_EMPLOYEE_CONFIRM_REQUIRED]: 409,
}

/** 決策錯誤的中文說明（回應的 message；前端也有同一句對照）。 */
const DECISION_ERROR_MESSAGE: Record<string, string> = {
  leave_balance_revert_failed: "假別額度不足，但退回待簽核失敗：這張單目前仍是「已核准」（尚未扣額度），請聯絡管理員處理",
}

async function decide(
  action: "approve" | "reject",
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const tenantId = res.locals.tenantId as string
  const userId = req.auth?.userId
  if (!userId) {
    res.status(401).json({ error: "unauthorized" })
    return
  }
  const requestId = req.params.id as string
  const parsed = decisionSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    return
  }

  try {
    const self = await resolveSelf(tenantId, userId)
    if (!self) {
      res.status(403).json({ error: "not_an_employee" })
      return
    }

    const outcome = await decideOneRequest({
      action,
      tenantId,
      requestId,
      actor: self,
      comment: parsed.data.comment,
      allowHrOverride: true,
      overLimitConsent: parsed.data.overLimitConsent === true,
    })
    if (!outcome.ok) {
      const status = DECISION_ERROR_STATUS[outcome.error]
      if (status) {
        res
          .status(status)
          .json(
            outcome.cap
              ? outcome.cap
              : outcome.menstrual
                ? outcome.menstrual
              : outcome.balance
                ? outcome.balance
                : outcome.period
                ? { error: outcome.error, period: outcome.period }
                : outcome.message
                  ? { error: outcome.error, message: outcome.message }
                : DECISION_ERROR_MESSAGE[outcome.error]
                  ? { error: outcome.error, message: DECISION_ERROR_MESSAGE[outcome.error] }
                  : { error: outcome.error },
          )
        return
      }
      next(new Error(`POST /requests/${requestId}/${action}: ${outcome.error}`))
      return
    }
    res.status(200).json({
      status: outcome.status,
      currentStep: outcome.currentStep,
      notified: outcome.notified ?? 0,
      ...(outcome.expenseClaims ? { expenseClaims: outcome.expenseClaims } : {}),
      ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
    })
  } catch (err) {
    next(err)
  }
}

type DecisionActor = { id: string; role: string; active?: boolean }

/** 回應帶出的報銷撤回數（沒跑＝空物件）。 */
function expenseClaimsField(w: TripClaimWithdrawal | null): {
  expenseClaims?: { withdrawn: number; kept: number; failed: boolean }
} {
  return w ? { expenseClaims: { withdrawn: w.withdrawn, kept: w.kept, failed: w.failed } } : {}
}

type DecisionOutcome =
  | {
      ok: true
      id: string
      status: "pending" | "approved" | "rejected"
      currentStep: number
      notified?: number
      /** 公出／出差單駁回時自動撤回綁定報銷的結果（2026-10-17）；其他情況缺席。 */
      expenseClaims?: { withdrawn: number; kept: number; failed: boolean }
      /** 已核准，但入帳（補休、補打卡、預支）沒有完成（2026-12-28）；沒有＝缺席。 */
      warnings?: ApprovalEffectWarning[]
    }
  | { ok: false; id: string; error: string; period?: string; cap?: OtCapExceeded; balance?: LeaveBalanceInsufficient; menstrual?: MenstrualViolation; message?: string }

/** markStep／transitionRequest 搶輸（列已不在預期的前一狀態）時回的哨兵值，對應 HTTP 409 not_pending。 */
const NOT_PENDING = "not_pending"

/** 寫簽核關卡結果；acted_by_emp_id 記「實際按下核准／駁回的人」（HR 代簽時是 HR）。
 *  候選之一簽核時（多級簽核）同時把 approver_emp_id 改寫成實際簽的人；HR 代簽
 *  不改寫（approver_emp_id 仍是名義簽核者，代簽者只記在 acted_by_emp_id）。
 *  acted_by_emp_id 欄位尚未套用（migration 0042）時退回不寫該欄，不擋簽核。回錯誤訊息或 null。
 *
 *  **並發防護（2026-10-27 驗收）**：只更新「仍是 decision='pending'（或舊資料的 null）」的那一列，並以 .select() 確認實際
 *  更新列數；兩人幾乎同時按核准／駁回時只有一人寫得進去，另一人拿到 NOT_PENDING（→ 409），
 *  呼叫端不得再做任何後續動作（推進下一關、最終核准副作用、通知）。 */
async function markStep(
  stepId: string,
  patch: Record<string, unknown>,
  actedByEmpId: string,
  opts: { takeOver?: boolean } = {},
): Promise<string | null> {
  const base = opts.takeOver ? { ...patch, approver_emp_id: actedByEmpId } : patch
  const { data, error } = await supabaseAdmin
    .from("approval_steps")
    .update({ ...base, acted_by_emp_id: actedByEmpId })
    .eq("id", stepId)
    .or("decision.eq.pending,decision.is.null")
    .select("id")
  if (!error) return (data ?? []).length > 0 ? null : NOT_PENDING
  if (!isMissingColumnError(error)) return error.message
  warnSchemaGapOnce("approval_steps.acted_by_emp_id", error)
  const retry = await supabaseAdmin
    .from("approval_steps")
    .update(base)
    .eq("id", stepId)
    .or("decision.eq.pending,decision.is.null")
    .select("id")
  if (retry.error) return retry.error.message
  return (retry.data ?? []).length > 0 ? null : NOT_PENDING
}

/** 關卡已寫入、但申請單狀態轉移搶輸（單子同時被撤回／註銷…）時，把剛寫的關卡還原成 pending（best-effort）。
 *  只還原「仍是本人剛寫的結果」那一列，不會蓋掉別人的決定。 */
async function revertStep(
  step: { id: string; approver_emp_id: string },
  decision: "approved" | "rejected",
  actedByEmpId: string,
): Promise<void> {
  const patch = { decision: "pending", comment: null, acted_at: null, approver_emp_id: step.approver_emp_id }
  let { error } = await supabaseAdmin
    .from("approval_steps")
    .update({ ...patch, acted_by_emp_id: null })
    .eq("id", step.id)
    .eq("decision", decision)
    .eq("acted_by_emp_id", actedByEmpId)
  if (error && isMissingColumnError(error)) {
    ;({ error } = await supabaseAdmin.from("approval_steps").update(patch).eq("id", step.id).eq("decision", decision))
  }
  if (error) logger.warn({ err: error, stepId: step.id }, "decision: revert step after lost request transition failed")
}

/** 申請單狀態轉移（駁回／推進下一關／最終核准）：只在「仍是 pending、仍停在 expectedStep」時才寫，
 *  並以 .select() 確認實際更新列數；0 列回 NOT_PENDING。回錯誤訊息或 null。 */
async function transitionRequest(
  tenantId: string,
  requestId: string,
  expectedStep: number,
  patch: Record<string, unknown>,
): Promise<string | null> {
  const { data, error } = await supabaseAdmin
    .from("leave_requests")
    .update(patch)
    .eq("tenant_id", tenantId)
    .eq("id", requestId)
    .eq("status", "pending")
    .eq("current_step", expectedStep)
    .select("id")
  if (error) return error.message
  return (data ?? []).length > 0 ? null : NOT_PENDING
}

/* ── W10：申請單狀態異動的**應用層**稽核（「為什麼」）─────────────────
 * DB trigger（sql/0019 audit_all）已經會記下 leave_requests 整列前後值與操作者，
 * 但記不到簽核意見／駁回理由／是第幾關／是不是 HR 代簽、撤回與註銷的理由——那些
 * 只存在於這些端點的參數裡。以下六個出口（核准推進／最終核准／駁回／撤回／
 * 變更簽核人／註銷）各寫一列 `writeAuditLog`；它永不 throw，所以一律擺在業務
 * 寫入成功之後、回應之前。查核時以 (table_name, record_id) 與 trigger 的列拼起來看。
 */

/** decideOneRequest 讀單的欄位（beyond_cap 兩欄只在 migration 0050 已套時帶）。 */
const DECIDE_COLS =
  "id, status, current_step, employee_id, kind, leave_type_id, hours, start_at, end_at, payout, advance_requested, segments, reason"
const DECIDE_COLS_WITH_BEYOND_CAP = `${DECIDE_COLS}, ${BEYOND_CAP_COLS}`

/** decideOneRequest 讀回的列（對應 DECIDE_COLS；beyond_cap 兩欄可能缺席）。 */
interface DecideRow {
  id: string
  status: string
  current_step: number
  employee_id: string
  kind: string
  leave_type_id: string | null
  hours: unknown
  start_at: string
  end_at: string
  payout: string | null
  advance_requested: string | number | null
  segments: unknown
  reason: string | null
  beyond_cap?: boolean | null
  beyond_cap_detail?: unknown
  statutory_event_date?: string | null
  statutory_split?: unknown
}

/**
 * M1：加班單走到**最終核准**那一刻，用「本月已核准（排除本單）＋本單」重算 beyond_cap。
 * 送單時的判定把待簽也算進去（可能之後被駁回／撤回），核准時才是定案：flag 依重算結果改寫，
 * detail 保留送單時的數字、另加 `atApproval: { …BeyondCapResult, at }`。算不出來（規則讀失敗…）
 * 只記 log 回 null——核准已經成立，標記不該把它變 500。欄位未遷移（0050）時只算不寫。
 */
async function recomputeBeyondCapAtApproval(
  tenantId: string,
  lr: { id: string; employee_id: string; start_at: string; end_at: string; hours: unknown; beyond_cap?: unknown; beyond_cap_detail?: unknown },
  opts: { hasBeyondCapCols: boolean; at: string },
): Promise<BeyondCapResult | null> {
  try {
    const tz = await getTenantTimezone(tenantId)
    const period = localDateKey(lr.start_at, tz).slice(0, 7)
    const { rules } = await loadRuleConfigFor(tenantId, period)
    const result = beyondCapCheck({
      approvedBeforeMinutes: await approvedOtMinutesInPeriod(tenantId, lr.employee_id, period, { excludeRequestId: lr.id }),
      pendingBeforeMinutes: 0,
      requestedMinutes: requestMinutesOf({ hours: lr.hours ?? null, start_at: lr.start_at, end_at: lr.end_at }),
      capMinutes: capMinutesFor(rules),
    })
    if (opts.hasBeyondCapCols) {
      const prevDetail =
        lr.beyond_cap_detail && typeof lr.beyond_cap_detail === "object" && !Array.isArray(lr.beyond_cap_detail)
          ? (lr.beyond_cap_detail as Record<string, unknown>)
          : {}
      const { error } = await supabaseAdmin
        .from("leave_requests")
        .update({
          beyond_cap: result.beyondCap,
          beyond_cap_detail: { ...prevDetail, atApproval: { ...result, at: opts.at } },
        })
        .eq("tenant_id", tenantId)
        .eq("id", lr.id)
      if (error) throw new Error(error.message)
      if ((lr.beyond_cap === true) !== result.beyondCap) {
        logger.info({ tenantId, requestId: lr.id, was: lr.beyond_cap === true, now: result.beyondCap }, "beyond_cap re-evaluated at final approval")
      }
    }
    return result
  } catch (err) {
    logger.warn({ err, tenantId, requestId: lr.id }, "final approval: beyond-cap recheck failed")
    return null
  }
}

/**
 * 這張單本關之前已經簽過（核准）的人（小寫 id）：acted_by_emp_id（實際按的人，含代簽）；舊列沒有 acted_by_emp_id
 * 時看 approver_emp_id。acted_by_emp_id 欄位未套用（migration 0042）→ 只看 approver_emp_id。回錯誤訊息或集合。
 */
async function earlierSignersOf(tenantId: string, requestId: string, stepOrder: number): Promise<Set<string> | string> {
  const query = (cols: string) =>
    supabaseAdmin
      .from("approval_steps")
      .select(cols)
      .eq("tenant_id", tenantId)
      .eq("request_id", requestId)
      .lt("step_order", stepOrder)
  let { data, error } = await query("step_order, approver_emp_id, decision, acted_by_emp_id")
  if (error && isMissingColumnError(error)) ({ data, error } = await query("step_order, approver_emp_id, decision"))
  if (error) return error.message
  return signersOf((data ?? []) as unknown as SignedStepRow[])
}

type SignedStepRow = { approver_emp_id: string; decision: string | null; acted_by_emp_id?: string | null }

/** 已核准的關卡是誰簽的（小寫 id）。純函式。 */
function signersOf(rows: readonly SignedStepRow[]): Set<string> {
  const out = new Set<string>()
  for (const r of rows) {
    if (r.decision !== "approved") continue
    const signer = r.acted_by_emp_id ?? r.approver_emp_id
    if (signer) out.add(signer.toLowerCase())
  }
  return out
}

type DecisionStepRow = ChainStepRow & SignedStepRow & { id: string }

/** 簽核判斷要用的整條鏈（step_order 升冪），一次讀完；回錯誤訊息或列。acted_by_emp_id 未套用時不帶。 */
async function loadDecisionSteps(tenantId: string, requestId: string): Promise<DecisionStepRow[] | string> {
  const multi = await approvalStepsHaveCandidates()
  const query = (cols: string) =>
    supabaseAdmin
      .from("approval_steps")
      .select(stepSelectCols(cols, multi))
      .eq("tenant_id", tenantId)
      .eq("request_id", requestId)
      .order("step_order", { ascending: true })
  let { data, error } = await query("id, step_order, approver_emp_id, decision, acted_by_emp_id")
  if (error && isMissingColumnError(error)) ({ data, error } = await query("id, step_order, approver_emp_id, decision"))
  if (error) return error.message
  return (data ?? []) as unknown as DecisionStepRow[]
}

/** 假單 → 法定額度檢查的輸入。 */
function splitTargetOf(tenantId: string, lr: DecideRow) {
  return {
    tenantId,
    employeeId: lr.employee_id,
    leaveTypeId: lr.leave_type_id as string,
    startAt: lr.start_at,
    endAt: lr.end_at,
    hours: lr.hours,
    segments: lr.segments,
    eventDate: lr.statutory_event_date?.slice(0, 10) ?? null,
    relation: parseSplitMeta(lr.statutory_split).relation ?? null,
    requestId: lr.id,
  }
}

interface DecideParams {
  action: "approve" | "reject"
  tenantId: string
  requestId: string
  actor: DecisionActor
  comment?: string
  allowHrOverride?: boolean
  /** 事假超過 14 日、法定假期限已過等，簽核人明確同意。批次簽核不帶 → 這種單逐張回錯誤。 */
  overLimitConsent?: boolean
}

/** 核准請假單：同一位員工一次只處理一張（14 日同意、拆段、扣額度都在鎖內判斷，同時核准繞不過）。其他情況直接執行。 */
async function decideOneRequest(params: DecideParams): Promise<DecisionOutcome> {
  const { action, tenantId, requestId } = params
  if (action !== "approve") return decideUnlocked(params)
  const { data, error } = await supabaseAdmin
    .from("leave_requests")
    .select("id, employee_id, kind, status")
    .eq("tenant_id", tenantId)
    .is("deleted_at", null)
    .eq("id", requestId)
    .maybeSingle()
  if (error) return { ok: false, id: requestId, error: error.message }
  const row = data as { employee_id: string; kind: string; status: string } | null
  if (row?.kind !== "leave" || row.status !== "pending") return decideUnlocked(params)
  try {
    return await withEmployeeLeaveLock(tenantId, row.employee_id, () => decideUnlocked(params))
  } catch (err) {
    if (!(err instanceof LeaveLockBusyError)) throw err
    logger.warn({ tenantId, requestId }, "decideOneRequest: another leave of the same employee is being approved")
    return { ok: false, id: requestId, error: LEAVE_BALANCE_CHECK_FAILED }
  }
}

/** 簽核前與最終核准寫入後共用：員工確認過拆法了嗎、簽核人同意了嗎。可以核准 → null。 */
function statutoryGate(plan: StatutoryPlan | null, confirmedByEmployee: boolean, consent: boolean, requestId: string): Extract<DecisionOutcome, { ok: false }> | null {
  if (!plan) return null
  if (!confirmedByEmployee) {
    return {
      ok: false,
      id: requestId,
      error: SPLIT_EMPLOYEE_CONFIRM_REQUIRED,
      message: `${statutoryPlanMessage({ ...plan, personalOver: null, notices: [] })}員工還沒確認這個拆法（或跟之前確認的不同），已通知員工到「我的申請」確認，確認後再核准。`,
    }
  }
  if (needsApproverConsent(plan) && !consent) {
    return { ok: false, id: requestId, error: plan.personalOver ? PERSONAL_OVER_LIMIT_CONSENT_REQUIRED : STATUTORY_REVIEW_CONSENT_REQUIRED, message: statutoryPlanMessage(plan) }
  }
  return null
}

/** 請員工確認拆法（只發站內；同樣內容只發一次）。失敗只記 log。 */
async function askEmployeeToConfirm(tenantId: string, lr: DecideRow, plan: StatutoryPlan): Promise<void> {
  try {
    if (!(await markSplitAsked(tenantId, lr.id, plan))) return
    await enqueue({
      tenantId,
      employeeIds: [lr.employee_id],
      type: "approval",
      title: "請確認請假單的拆分",
      body: `${statutoryPlanMessage({ ...plan, personalOver: null, notices: [] })}請到「我的申請」確認，確認後主管才能核准。`,
      payload: { requestId: lr.id, kind: "leave", event: "split_confirm", channels: [] },
    })
  } catch (err) {
    logger.warn({ err, tenantId, requestId: lr.id }, "ask employee to confirm split failed")
  }
}

async function decideUnlocked(params: DecideParams): Promise<DecisionOutcome> {
  const { action, tenantId, requestId, actor, comment, allowHrOverride = false, overLimitConsent = false } = params

  // beyond_cap／beyond_cap_detail（migration 0050）只在欄位存在時一起讀：最終核准時要拿舊值重算。
  // select 字串是動態的（supabase-js 只會從字面值推列型別）→ 讀回來自己標成 DecideRow。
  const hasBeyondCapCols = await leaveRequestsHaveBeyondCap()
  const hasSplitCols = await leaveRequestsHaveStatutorySplit()
  const decideCols: string = `${hasBeyondCapCols ? DECIDE_COLS_WITH_BEYOND_CAP : DECIDE_COLS}${hasSplitCols ? ", statutory_event_date, statutory_split" : ""}`
  const { data: lrRow, error: lrErr } = await supabaseAdmin
    .from("leave_requests")
    .select(decideCols)
    .eq("tenant_id", tenantId)
    .is("deleted_at", null)
    .eq("id", requestId)
    .maybeSingle()
  if (lrErr) return { ok: false, id: requestId, error: lrErr.message }
  const lr = lrRow as unknown as DecideRow | null
  if (!lr) return { ok: false, id: requestId, error: "not_found" }
  if (lr.status !== "pending") return { ok: false, id: requestId, error: "not_pending" }

  // 以下都是純讀取、都依這張單的內容 → 一起發出，之後照原本的順序 await，錯誤優先序不變（lib/parallel.ts）。
  // ⚠️ 關卡一定要在讀到 lr **之後**才讀：current_step 已推進時前一關的簽核人必定讀得到，「同一人不能簽兩關」才擋得住同時按。
  // 寫入後的重查（後續關卡、加班上限、額度扣款、拆段）不在這裡，仍在原位置重新讀。
  const approveLeave = action === "approve" && lr.kind === "leave" && !!lr.leave_type_id
  const approveOt = action === "approve" && lr.kind === "ot"
  const stepsP = early(() => loadDecisionSteps(tenantId, requestId))
  const bossEmpP = early(() => loadConfiguredBossEmpId(tenantId))
  const closedP = early(() => closedPeriodsOfRequest(tenantId, lr))
  const otSpan = { tenantId, employeeId: lr.employee_id, startAt: lr.start_at, endAt: lr.end_at }
  const otCapP = approveOt ? early(() => otCapOutcome(tenantId, lr, requestId)) : null
  const otOverlapP = approveOt ? early(() => otOverlapsNormalHours(otSpan)) : null
  const otOtherP = approveOt ? early(() => findOverlappingOtRequest({ ...otSpan, excludeRequestId: requestId })) : null
  const balanceP = approveLeave ? early(() => leaveBalanceOutcome(tenantId, lr, requestId)) : null
  const menstrualP = approveLeave ? early(() => menstrualLeaveOutcome(tenantId, lr, requestId)) : null
  const planP = approveLeave ? early(() => planStatutoryLeave(splitTargetOf(tenantId, lr), { statuses: ["approved"] })) : null
  const ctxP = early(() => loadRequestContext(tenantId, lr.employee_id, lr.leave_type_id ?? null, lr.kind))
  // 附件數只有該假別要求附件時才查（駁回不查）。
  const attachmentsP =
    action === "approve" && lr.kind === "leave"
      ? early(async () =>
          (await ctxP).requiresAttachment
            ? await supabaseAdmin
                .from("request_attachments")
                .select("id", { count: "exact", head: true })
                .eq("tenant_id", tenantId)
                .eq("request_id", requestId)
            : null,
        )
      : null

  const chain = await stepsP
  if (typeof chain === "string") return { ok: false, id: requestId, error: chain }
  const currentRows = chain.filter((s) => s.step_order === lr.current_step)
  // 同一關有兩列（資料異常）：跟 maybeSingle() 一樣當錯誤，不挑其中一列。
  if (currentRows.length > 1) return { ok: false, id: requestId, error: "JSON object requested, multiple (or no) rows returned" }
  const step = currentRows[0]
  if (!step) return { ok: false, id: requestId, error: "current_step_not_found" }

  // 輪到我：是該關 approver_emp_id 或候選之一（多級簽核的 HR 覆核關任一 HR 皆可）；老闆關另外
  // 任一在職 platform_admin 也算（2026-10-27 業主：平台管理員就是老闆；動態判斷，進行中的單也適用）。
  // 自己的單一律不能簽（所有關卡、HR 代簽、批次都一樣；2026-10-27 業主追加 B）；非在職帳號不能簽（追加 A）。
  // 需要老闆關的單據（零用金、出差）：候選含老闆的關卡一律視為老闆關（第二輪安全驗收 H1；舊單老闆那關是 kind='manager'）。
  // 第三輪驗收 2：老闆關也放行「目前設定、在職、非申請人、本輪未簽過」的老闆（送簽後才設定／換人的新老闆），與
  // lib/boss.ts bossSignerChecker 的可簽判準一致。S2：鏈裡完全沒有老闆的舊單，最後一關視為老闆關。
  const bossEmpId = await bossEmpP
  const gateCtx = bossGateCtxOf(lr.kind, bossEmpId, chain, step.step_order)
  const gate = bossGateStep(step, gateCtx)
  const standing = stepActorStanding(gate, actor, lr.employee_id, { bossEmpId })
  if (standing === "own_request") return { ok: false, id: requestId, error: "own_request" }
  const bossByPlatformAdmin = standing === "platform_admin"
  const bossByCurrentBoss = standing === "boss"
  const isCandidate = standingCanAct(standing)
  // 同一張單同一人不能簽兩關（含代簽；2026-10-27 安全驗收 L1，與放款單一致）。
  const earlier = signersOf(chain.filter((s) => s.step_order < step.step_order))
  let signedBefore = earlier.has(actor.id.toLowerCase())
  // 老闆關可簽者狀態（第三輪 S1）：fresh＝扣掉簽過前面關卡的人仍有老闆／平台管理員可簽；any＝只扣申請人仍有。
  const bossState = isBossStep(gate)
    ? await bossSignerState(tenantId, { requesters: [lr.employee_id], earlier: [...earlier], stepCandidateEmpIds: stepCandidates(step) })
    : null
  // S1 防禦性例外：唯一可簽的老闆／平台管理員已簽過前面關卡（!fresh && any）→ 不開放 HR 代簽，改允許他簽老闆關。
  const actorBossish =
    isPlatformAdminRole(actor.role) || isConfiguredBoss(bossEmpId, actor.id) || (isBossStep(step) && isStepCandidate(step, actor.id))
  const bossSignedEarlierWaiver = signedBefore && isCandidate && !!bossState && !bossState.fresh && bossState.any && actorBossish
  if (bossSignedEarlierWaiver) signedBefore = false
  // HR 代簽：老闆關原則上不准（追加 C：老闆關只限老闆本人或在職 platform_admin），其他關照舊。
  // L3：這張單的老闆關找不到任何「非申請人、在職」的老闆／平台管理員（不論是否簽過前面關卡，S1）→ 允許在職、非申請人、
  // 本輪沒簽過的 HR 代簽。第二輪 M2：曾對這張單做過「變更簽核人」的 HR 不能用 L3 退路代簽。
  let bossStepHrFallback = false
  if (allowHrOverride && !isCandidate && !signedBefore && isBossStep(gate) && isHrRole(actor.role) && !actorIsInactive(actor) && bossState && !bossState.any) {
    bossStepHrFallback = !(await actorReassignedRequest(tenantId, "leave_requests", requestId, actor.id))
  }
  const canOverride = allowHrOverride && canHrOverrideStep(gate, actor, { bossStepHrFallback })
  if (!isCandidate && !canOverride) {
    return { ok: false, id: requestId, error: "not_current_approver" }
  }
  if (signedBefore) return { ok: false, id: requestId, error: "already_signed_step" }
  // S2：舊單鏈裡沒有任何老闆關 → 最終核准必須是老闆／平台管理員（沒有任何可用老闆／平台管理員時照 L3 放行）。
  if (action === "approve" && legacyBossGateBlocks({ ctx: gateCtx, actor, noEligibleBossSigner: !!bossState && !bossState.any })) {
    return { ok: false, id: requestId, error: "boss_step_required" }
  }
  // 發薪鎖定：這張單碰到已結算月（日期、segments、跨月區間）→ 不能核准也不能駁回。逐張回結果（批次簽核
  // 其他張照常），不丟例外——批次那層會把例外吞成 internal_error。
  const closedPeriods = await closedP
  if (closedPeriods.length > 0) return { ok: false, id: requestId, error: "period_closed", period: closedPeriods[0] }
  // 加班事前核准制（2026-11-01）：每一關核准前都重算上限（某月已核准〔排除本張〕＋本張落在該月 > 月上限，或某天
  // 正常＋已核准延長＋本張落在該天 > 12h；時數用起訖差）→ 409 overtime_cap_exceeded，關卡不寫入。駁回不受限。
  // 檢查失敗 → 503 overtime_cap_check_failed（可重試），不默默放行。最終核准寫入後另有併發重查（見下）。
  if (otCapP) {
    const capOutcome = await otCapP
    if (capOutcome) return capOutcome
    // 加班時段蓋到正常上班時間（2026-12-16 驗收 X2）：每一關核准前都檢查（送出後才改班表／舊單）→ 400，關卡不寫入。
    // 檢查失敗只記 log、不擋（結算端另有防護）。
    try {
      const overlap = await otOverlapP
      if (overlap) return { ok: false, id: requestId, error: OT_OVERLAPS_WORK_HOURS, message: otOverlapMessage(overlap) }
    } catch (err) {
      logger.warn({ err, tenantId, requestId }, "decideOneRequest: OT normal-hours overlap check failed")
    }
    // 同一段時間只能一張加班單（Y2）：與同一位員工另一張簽核中／已核准的加班單重疊 → 400。
    try {
      const other = await otOtherP
      if (other) return { ok: false, id: requestId, error: OT_REQUEST_OVERLAP, message: otRequestOverlapMessage(other, await getTenantTimezone(tenantId)) }
    } catch (err) {
      logger.warn({ err, tenantId, requestId }, "decideOneRequest: OT request overlap check failed")
    }
  }
  // 請假額度上限（2026-11-08）：有額度的假別每一關核准前都檢查「本單 > 剩餘」→ 409 leave_balance_insufficient，關卡不寫入。
  // 駁回不受限。最終核准另在寫入 approved 後以樂觀鎖「檢查＋扣」（見下），擋住併發核准。
  let overLimitNote: string | null = null
  if (planP) {
    const balOutcome = await balanceP
    if (balOutcome) return balOutcome
    const menstrualOutcome = await menstrualP
    if (menstrualOutcome) return menstrualOutcome
    // 拆段要員工確認過；事假超過 14 日、期限已過、資料不全要簽核人明確同意（2026-12-24）。最終核准寫入後另有重查。
    try {
      const plan = await planP
      const blocked = statutoryGate(plan, splitConfirmed(plan, parseSplitMeta(lr.statutory_split)), overLimitConsent, requestId)
      if (blocked) {
        if (blocked.error === SPLIT_EMPLOYEE_CONFIRM_REQUIRED) await askEmployeeToConfirm(tenantId, lr, plan!)
        return blocked
      }
      if (plan && needsApproverConsent(plan)) {
        const what = [plan.personalOver ? `事假超過 14 日（${plan.personalOver.hours} 小時）` : null, ...plan.notices].filter(Boolean).join("；")
        overLimitNote = !isCandidate && canOverride ? `${what}——由 HR 代主管同意` : `${what}——簽核人明確同意`
      }
    } catch (err) {
      logger.warn({ err, tenantId, requestId }, "decideOneRequest: statutory leave check failed")
      return { ok: false, id: requestId, error: LEAVE_BALANCE_CHECK_FAILED }
    }
  }
  // 候選之一（含 platform_admin 簽老闆關）簽核 → approver_emp_id 改寫成實際簽的人（HR 代簽不改寫，見 markStep）。
  const takeOver = isCandidate && step.approver_emp_id !== actor.id
  // 稽核 context 的加註：platform_admin 簽老闆關／候選代簽／HR 代簽。
  const actedNote = bossSignedEarlierWaiver
    ? "，唯一可簽的老闆／平台管理員已簽前面關卡，例外簽老闆關"
    : bossByPlatformAdmin
    ? "，平台管理員簽老闆關"
    : bossByCurrentBoss
    ? "，目前設定的老闆簽老闆關"
    : bossStepHrFallback && !isCandidate
      ? "，無可用老闆／平台管理員，HR 代簽"
      : `${takeOver ? "，候選代簽" : ""}${!isCandidate && canOverride ? "，HR 代簽" : ""}`
  const consentNote = overLimitNote ? `；${overLimitNote}` : ""

  // 通知內文（申請人／假別）與「附件必要」檢查共用的上下文。
  let ctx: RequestContext
  try {
    ctx = await ctxP
  } catch (err) {
    return { ok: false, id: requestId, error: err instanceof Error ? err.message : "request_context_failed" }
  }

  // 該假別要求附件（leave_types.requires_attachment）而這張單一個附件都沒有 →
  // 不准核准（駁回不受此限）。欄位尚未套用時 requiresAttachment 恆為 false。
  const attachments = attachmentsP ? await attachmentsP : null
  if (attachments) {
    const { count, error: attErr } = attachments
    if (attErr) return { ok: false, id: requestId, error: attErr.message }
    if ((count ?? 0) === 0) return { ok: false, id: requestId, error: "attachment_required" }
  }

  const notice: ApprovalNoticeRequest = {
    id: lr.id as string,
    kind: lr.kind as string,
    employee_id: lr.employee_id as string,
    leave_type_id: (lr.leave_type_id as string | null) ?? null,
    start_at: lr.start_at as string,
    end_at: lr.end_at as string,
    hours: lr.hours ?? null,
    reason: (lr.reason as string | null) ?? null,
    segments: lr.segments ?? null,
  }
  const currentStep = lr.current_step as number
  const actedAt = new Date().toISOString()

  if (action === "reject") {
    const stepFail = await markStep(step.id, { decision: "rejected", comment: comment ?? null, acted_at: actedAt }, actor.id, { takeOver })
    if (stepFail) return { ok: false, id: requestId, error: stepFail }

    const reqFail = await transitionRequest(tenantId, requestId, currentStep, { status: "rejected" })
    if (reqFail) {
      await revertStep(step, "rejected", actor.id)
      return { ok: false, id: requestId, error: reqFail }
    }
    await releaseMenstrualMergeOnExit(tenantId, requestId, lr.kind, "reject")

    await writeAuditLog({
      tenantId,
      tableName: "leave_requests",
      recordId: requestId,
      action: "UPDATE",
      actorEmpId: actor.id,
      context: `駁回申請單（第 ${currentStep} 關${actedNote}）`,
      oldRow: { status: "pending", current_step: currentStep },
      newRow: {
        status: "rejected",
        current_step: currentStep,
        decision: "rejected",
        comment: comment ?? null,
        step_kind: step.step_kind ?? null,
        acted_by: actor.id,
        takeOver,
        hrOverride: !isCandidate && canOverride,
        bossByPlatformAdmin,
        ...(bossByCurrentBoss ? { bossByCurrentBoss: true } : {}),
        ...(bossSignedEarlierWaiver ? { bossSignedEarlierWaiver: true } : {}),
        ...(bossStepHrFallback && !isCandidate ? { bossStepHrFallback: true, note: "無可用老闆／平台管理員，HR 代簽" } : {}),
      },
    })

    // 公出／出差單駁回 → 綁在它上面、還能撤回的報銷一併撤回（best-effort，不擋駁回），通知裡說明幾筆。
    const withdrawal =
      lr.kind === "business_trip"
        ? await withdrawClaimsOfTrip({
            tenantId,
            tripRequestId: requestId,
            employeeId: lr.employee_id as string,
            actorEmpId: actor.id,
            cause: "rejected",
          })
        : null
    const notified = await notifyApplicant({
      tenantId,
      lr: notice,
      ctx,
      event: "rejected",
      step: currentStep,
      actedByEmpId: actor.id,
      comment,
      extraNote: tripClaimWithdrawalNote(withdrawal),
    })
    return { ok: true, id: requestId, status: "rejected", currentStep, notified, ...expenseClaimsField(withdrawal) }
  }

  const stepFail = await markStep(step.id, { decision: "approved", comment: comment ?? null, acted_at: actedAt }, actor.id, { takeOver })
  if (stepFail) return { ok: false, id: requestId, error: stepFail }

  const { data: laterRows, error: cntErr } = await supabaseAdmin
    .from("approval_steps")
    .select(stepSelectCols("step_order, approver_emp_id", await approvalStepsHaveCandidates()))
    .eq("tenant_id", tenantId)
    .eq("request_id", requestId)
    .gt("step_order", currentStep)
    .order("step_order", { ascending: true })
  if (cntErr) return { ok: false, id: requestId, error: cntErr.message }
  const laterSteps = (laterRows ?? []) as unknown as Array<{ step_order: number; approver_emp_id: string; candidate_emp_ids?: unknown; step_kind?: string | null }>

  if (laterSteps.length > 0) {
    // 推進到下一關；單子仍是 pending。通知下一關**全部候選**（內文與送出時相同）。
    const nextStep = currentStep + 1
    const reqFail = await transitionRequest(tenantId, requestId, currentStep, { current_step: nextStep })
    if (reqFail) {
      await revertStep(step, "approved", actor.id)
      return { ok: false, id: requestId, error: reqFail }
    }

    await writeAuditLog({
      tenantId,
      tableName: "leave_requests",
      recordId: requestId,
      action: "UPDATE",
      actorEmpId: actor.id,
      context: `核准並推進到第 ${nextStep} 關（共 ${currentStep + laterSteps.length} 關${actedNote}）${consentNote}`,
      oldRow: { status: "pending", current_step: currentStep },
      newRow: {
        status: "pending",
        current_step: nextStep,
        decision: "approved",
        comment: comment ?? null,
        step_kind: step.step_kind ?? null,
        acted_by: actor.id,
        takeOver,
        hrOverride: !isCandidate && canOverride,
        bossByPlatformAdmin,
        ...(bossByCurrentBoss ? { bossByCurrentBoss: true } : {}),
        ...(bossSignedEarlierWaiver ? { bossSignedEarlierWaiver: true } : {}),
        ...(bossStepHrFallback && !isCandidate ? { bossStepHrFallback: true, note: "無可用老闆／平台管理員，HR 代簽" } : {}),
      },
    })

    const nextApprover = laterSteps.find((s) => s.step_order === nextStep)
    const totalSteps = currentStep + laterSteps.length
    const notified = nextApprover
      ? await notifyStepApprover({
          tenantId,
          lr: notice,
          ctx,
          approverEmpIds: stepCandidates(nextApprover),
          stepKind: nextApprover.step_kind ?? null,
          step: nextStep,
          totalSteps,
          event: "advanced",
          actedByEmpId: actor.id,
        })
      : 0
    return { ok: true, id: requestId, status: "pending", currentStep: nextStep, notified }
  }

  const reqFail = await transitionRequest(tenantId, requestId, currentStep, { status: "approved" })
  if (reqFail) {
    await revertStep(step, "approved", actor.id)
    return { ok: false, id: requestId, error: reqFail }
  }

  // 併發防護（2026-11-01 驗收）：同員工兩張加班單同時最終核准，各自的前置檢查都看不到對方。寫成 approved 之後
  // 以「其他已核准單（含剛被併發核准的）＋本張」再查一次；超過 → 本張退回 pending／本關回 pending，回 409
  // （或查詢失敗回 503），不做任何核准副作用。兩張同時退回時各自重送一次即可（保守，寧可多退不可超額）。
  if (lr.kind === "ot") {
    const after = await otCapOutcome(tenantId, lr, requestId)
    if (after) {
      const { error: revertErr } = await supabaseAdmin
        .from("leave_requests")
        .update({ status: "pending" })
        .eq("tenant_id", tenantId)
        .eq("id", requestId)
        .eq("status", "approved")
        .select("id")
      if (revertErr) {
        // 退不回去＝這張單仍是 approved 而且超過上限：不能回 409 假裝已退回。記 error、寫稽核、回 500 讓人處理。
        logger.error({ err: revertErr, tenantId, requestId }, "decideOneRequest: overtime cap recheck failed to revert approval")
        await writeAuditLog({
          tenantId,
          tableName: "leave_requests",
          recordId: requestId,
          action: "UPDATE",
          actorEmpId: actor.id,
          context: "overtime cap recheck revert FAILED：最終核准後重查超過上限，退回 pending 失敗，單子仍為 approved",
          oldRow: { status: "approved" },
          newRow: { status: "approved", revertError: revertErr.message, recheck: after.cap ?? after.error },
        })
        return { ok: false, id: requestId, error: "overtime_cap_recheck_revert_failed" }
      }
      await revertStep(step, "approved", actor.id)
      await writeAuditLog({
        tenantId,
        tableName: "leave_requests",
        recordId: requestId,
        action: "UPDATE",
        actorEmpId: actor.id,
        context: "overtime cap recheck reverted approval：最終核准寫入後重查超過加班上限（併發核准），退回 pending、本關回 pending",
        oldRow: { status: "approved", current_step: currentStep },
        newRow: { status: "pending", current_step: currentStep, recheck: after.cap ?? after.error },
      })
      return after
    }
  }

  // 請假額度上限（2026-11-08）：有額度的假別在這裡「檢查＋扣」一次完成（樂觀鎖 CAS，services/leave-balance-cap.ts）。
  // 兩張同時最終核准只會有一張扣得到；不足（或檢查失敗）→ 本張退回 pending、本關回 pending，回 409（503），不做任何核准副作用。
  let leaveAlreadyDebited = false
  let splitApplied: Extract<SplitApplyResult, { status: "ok" }> | null = null
  if (lr.kind === "leave" && lr.leave_type_id) {
    let failure: Extract<DecisionOutcome, { ok: false }> | null = null
    // 生理假（2026-11-17）：月上限重查（已核准＋簽核中＋本單）＋超過全年 3 日的部分記到病假桶（病假有額度時樂觀鎖檢查＋扣）。
    // 不足 → 本張退回 pending（同下面額度不足的處理）；之後的額度扣款失敗也要把這裡併入的沖回（reverseMenstrualSickMerge，冪等）。
    let menstrualMerged = false
    try {
      const m = await applyMenstrualOnFinalApproval({
        tenantId,
        employeeId: lr.employee_id,
        leaveTypeId: lr.leave_type_id,
        startAt: lr.start_at,
        endAt: lr.end_at,
        hours: lr.hours,
        segments: lr.segments,
        requestId,
      })
      if (m.status === "blocked") failure = { ok: false, id: requestId, error: m.violation.error, menstrual: m.violation }
      else if (m.status === "ok" && m.mergedHours > 0) menstrualMerged = true
    } catch (err) {
      logger.warn({ err, tenantId, requestId }, "decideOneRequest: menstrual leave final check failed")
      failure = { ok: false, id: requestId, error: LEAVE_BALANCE_CHECK_FAILED }
    }
    // 超過法定額度的部分改以事假計（2026-12-24，services/statutory-leave-split.ts）：以已核准的其他假單重算、寫在單上、事假桶記帳。
    if (!failure) {
      try {
        const split = await applyStatutorySplit(splitTargetOf(tenantId, lr))
        if (split.status === "ok") splitApplied = split
        if (split.status === "insufficient") failure = { ok: false, id: requestId, error: split.info.error, balance: split.info }
        else {
          // 寫入後重查：剛好有別張同時核准（鎖的表還沒套用時）→ 沒確認或沒同意的一樣退回。
          failure = statutoryGate(split.plan, split.status !== "unconfirmed", overLimitConsent, requestId)
          if (split.status === "unconfirmed") await askEmployeeToConfirm(tenantId, lr, split.plan)
        }
      } catch (err) {
        logger.warn({ err, tenantId, requestId }, "decideOneRequest: statutory split failed")
        failure = { ok: false, id: requestId, error: LEAVE_BALANCE_CHECK_FAILED }
      }
    }
    if (!failure) {
      try {
        const debit = await debitLeaveBalanceChecked({
          tenantId,
          employeeId: lr.employee_id,
          leaveTypeId: lr.leave_type_id,
          startAt: lr.start_at,
          endAt: lr.end_at,
          hours: lr.hours,
          requestId,
        })
        // 補休帳扣的是另一本帳：leave_balances 的記帳桶照舊累加（畫面的「已請」）。
        if (debit.status === "insufficient") failure = { ok: false, id: requestId, error: debit.info.error, balance: debit.info }
        else if (!(debit.status === "debited" && debit.ledger === "balance")) {
          // 不限額假別（與補休的「已請」）：寫不進去就不算核准成功，跟額度不足一樣退回。
          try {
            await debitUncappedLeave(supabaseAdmin, tenantId, lr as unknown as ApprovedRequest, splitApplied?.record.entries)
          } catch (err) {
            if (debit.status === "debited" && debit.ledger === "comp" && debit.compRowId) {
              const target = { tenantId, employeeId: lr.employee_id, leaveTypeId: lr.leave_type_id, startAt: lr.start_at, requestId }
              await undoCompDebit(target, debit.compRowId, debit.hours)
            }
            throw err
          }
        }
        if (!failure) leaveAlreadyDebited = true
      } catch (err) {
        logger.warn({ err, tenantId, requestId }, "decideOneRequest: leave balance checked debit failed")
        failure = { ok: false, id: requestId, error: LEAVE_BALANCE_CHECK_FAILED }
      }
    }
    if (failure) {
      if (splitApplied) {
        try {
          await reverseStatutorySplit(tenantId, requestId)
        } catch (err) {
          logger.error({ err, tenantId, requestId }, "decideOneRequest: statutory split reverse failed — 紀錄保留在單上，再核准時會先沖回")
        }
      }
      // 生理假這次併入病假的時數**先沖回、再退回待簽核**（2026-11-17 複驗）：沖回期間本單仍是 approved，
      // 別的簽核人不可能趁空窗再核准（核准要求 pending）→ 紀錄與病假桶不會不一致。
      // 沖回失敗不擋退回：紀錄已寫回單上（已沖回的標 reversed），再核准時只補回那幾筆。
      if (menstrualMerged) {
        try {
          await reverseMenstrualSickMerge(tenantId, requestId)
        } catch (err) {
          logger.error({ err, tenantId, requestId }, "decideOneRequest: menstrual sick merge reverse failed — 紀錄保留在單上，未沖回的病假時數需人工處理")
        }
      }
      const { error: revertErr } = await supabaseAdmin
        .from("leave_requests")
        .update({ status: "pending" })
        .eq("tenant_id", tenantId)
        .eq("id", requestId)
        .eq("status", "approved")
        .select("id")
      if (revertErr) {
        logger.error({ err: revertErr, tenantId, requestId }, "decideOneRequest: leave balance check failed to revert approval")
        // 單子仍是 approved：剛才沖回的生理假併入補回去，維持「已核准＝已併入」（best-effort）。
        if (menstrualMerged) {
          try {
            await applyMenstrualOnFinalApproval({
              tenantId,
              employeeId: lr.employee_id,
              leaveTypeId: lr.leave_type_id,
              startAt: lr.start_at,
              endAt: lr.end_at,
              hours: lr.hours,
              segments: lr.segments,
              requestId,
            })
          } catch (err) {
            logger.error({ err, tenantId, requestId }, "decideOneRequest: menstrual merge restore failed after revert failure — 病假桶需人工補記")
          }
        }
        if (splitApplied) {
          try {
            await applyStatutorySplit(splitTargetOf(tenantId, lr))
          } catch (err) {
            logger.error({ err, tenantId, requestId }, "decideOneRequest: statutory split restore failed after revert failure — 事假桶需人工補記")
          }
        }
        await writeAuditLog({
          tenantId,
          tableName: "leave_requests",
          recordId: requestId,
          action: "UPDATE",
          actorEmpId: actor.id,
          context: "leave balance revert FAILED：最終核准後額度不足／檢查失敗，退回 pending 失敗，單子仍為 approved（未扣餘額）",
          oldRow: { status: "approved" },
          newRow: { status: "approved", revertError: revertErr.message, recheck: failure.balance ?? failure.error },
        })
        return { ok: false, id: requestId, error: "leave_balance_revert_failed" }
      }
      await revertStep(step, "approved", actor.id)
      await writeAuditLog({
        tenantId,
        tableName: "leave_requests",
        recordId: requestId,
        action: "UPDATE",
        actorEmpId: actor.id,
        context: "leave balance check reverted approval：最終核准時假別額度不足（或檢查失敗），退回 pending、本關回 pending",
        oldRow: { status: "approved", current_step: currentStep },
        newRow: { status: "pending", current_step: currentStep, recheck: failure.balance ?? failure.error },
      })
      return failure
    }
  }

  await writeAuditLog({
    tenantId,
    tableName: "leave_requests",
    recordId: requestId,
    action: "UPDATE",
    actorEmpId: actor.id,
    context: `最終核准（第 ${currentStep} 關${actedNote}）${consentNote}`,
    oldRow: { status: "pending", current_step: currentStep },
    newRow: {
      status: "approved",
      current_step: currentStep,
      decision: "approved",
      comment: comment ?? null,
      step_kind: step.step_kind ?? null,
      acted_by: actor.id,
      takeOver,
      hrOverride: !isCandidate && canOverride,
      bossByPlatformAdmin,
      ...(splitApplied ? { statutorySplit: splitApplied.record } : {}),
      ...(overLimitNote ? { overLimitConsent: true, consentByHrForManager: !isCandidate && canOverride } : {}),
    },
  })

  // Final approval side-effects: debit leave balance / credit comp-time.
  // Best-effort — applyApprovalEffects never throws, so a ledger hiccup can
  // never undo the approval the caller just succeeded at. 失敗時已通知人資，並回傳警告帶到核准回應。
  const effectWarning = await applyApprovalEffects(supabaseAdmin, tenantId, {
    id: lr.id as string,
    employee_id: lr.employee_id as string,
    kind: lr.kind as string,
    leave_type_id: (lr.leave_type_id as string | null) ?? null,
    hours: lr.hours as string | number | null,
    start_at: lr.start_at as string,
    end_at: lr.end_at as string,
    payout: (lr.payout as string | null) ?? null,
    // 出差／零用金的預支金額：漏傳這個欄位 ledger.openAdvance 會讀到 0 而不建 advances 列
    // （2026-09-22 seed 正式站實測抓到：三張核准單都沒開預支）。
    advance_requested: (lr.advance_requested as string | number | null) ?? null,
    segments: (lr.segments as Array<Record<string, unknown>> | null) ?? null,
    reason: (lr.reason as string | null) ?? null,
  }, { leaveAlreadyDebited })

  // 加班事前核准制（2026-11-01）：加班單最終核准 → 該月月表若仍可編輯（draft／returned），立即重算
  // 異常（不重跑結算），overtime_unapproved／overtime_beyond_cap_unapproved 當場消失。best-effort。
  if (lr.kind === "ot") await refreshOtSheetAfterApproval(tenantId, lr.employee_id as string, lr.start_at as string, lr.end_at as string)

  // M1：加班單最終核准 → 以已核准重算月上限標記；仍超額就在核准通知加一句「另行給付」。
  const approvalBeyondCap =
    lr.kind === "ot"
      ? await recomputeBeyondCapAtApproval(
          tenantId,
          {
            id: lr.id as string,
            employee_id: lr.employee_id as string,
            start_at: lr.start_at as string,
            end_at: lr.end_at as string,
            hours: lr.hours,
            beyond_cap: lr.beyond_cap,
            beyond_cap_detail: lr.beyond_cap_detail,
          },
          { hasBeyondCapCols, at: actedAt },
        )
      : null

  const notified = await notifyApplicant({
    tenantId,
    lr: notice,
    ctx,
    event: "approved",
    step: currentStep,
    actedByEmpId: actor.id,
    comment,
    extraNote: splitApplied ? statutoryPlanMessage({ ...splitApplied.plan, personalOver: null, notices: [] }) : beyondCapNote(approvalBeyondCap, "approved"),
    beyondCap: approvalBeyondCap,
  })
  return { ok: true, id: requestId, status: "approved", currentStep, notified, ...(effectWarning ? { warnings: [effectWarning] } : {}) }
}

/**
 * 加班單上限檢查 → DecisionOutcome（null＝通過）。超限 → overtime_cap_exceeded（409，帶 cap）；
 * 檢查失敗 → overtime_cap_check_failed（503）。
 */
async function otCapOutcome(
  tenantId: string,
  lr: { employee_id: unknown; start_at: unknown; end_at: unknown },
  requestId: string,
): Promise<Extract<DecisionOutcome, { ok: false }> | null> {
  try {
    const cap = await checkOtRequestCaps({
      tenantId,
      employeeId: lr.employee_id as string,
      request: { start_at: lr.start_at as string, end_at: lr.end_at as string },
      excludeRequestId: requestId,
    })
    return cap ? { ok: false, id: requestId, error: "overtime_cap_exceeded", cap } : null
  } catch (err) {
    logger.warn({ err, tenantId, requestId }, "decideOneRequest: overtime cap check failed")
    return { ok: false, id: requestId, error: "overtime_cap_check_failed" }
  }
}

/**
 * 請假額度檢查（核准前，每一關）→ DecisionOutcome（null＝通過或不限額）。不足 → leave_balance_insufficient（409，帶 balance）；
 * 檢查失敗 → leave_balance_check_failed（503）。
 */
async function leaveBalanceOutcome(
  tenantId: string,
  lr: { employee_id: string; leave_type_id: string | null; start_at: string; end_at: string; hours: unknown },
  requestId: string,
): Promise<Extract<DecisionOutcome, { ok: false }> | null> {
  if (!lr.leave_type_id) return null
  try {
    const info = await checkLeaveBalanceForApproval({
      tenantId,
      employeeId: lr.employee_id,
      leaveTypeId: lr.leave_type_id,
      startAt: lr.start_at,
      endAt: lr.end_at,
      hours: lr.hours,
    })
    return info ? { ok: false, id: requestId, error: info.error, balance: info } : null
  } catch (err) {
    logger.warn({ err, tenantId, requestId }, "decideOneRequest: leave balance check failed")
    return { ok: false, id: requestId, error: LEAVE_BALANCE_CHECK_FAILED }
  }
}

/**
 * 請假單離開 pending（駁回、申請人撤回、HR 註銷）時，把單上還記著的生理假併入病假時數沖回
 * （2026-11-17 複驗：部分沖回失敗後退回待簽核的單，紀錄上仍有未沖回項目，取消後那些時數會永久留在病假 used）。
 * 紀錄是 null（絕大多數單）→ reverseMenstrualSickMerge 只讀一次就回 0。失敗只記 log、不擋操作；
 * 紀錄保留在單上（已沖回的標 reversed），供人工處理。
 */
async function releaseMenstrualMergeOnExit(tenantId: string, requestId: string, kind: unknown, via: string): Promise<void> {
  if (kind !== "leave") return
  try {
    await reverseMenstrualSickMerge(tenantId, requestId)
    await reverseStatutorySplit(tenantId, requestId)
  } catch (err) {
    logger.error({ err, tenantId, requestId, via }, "menstrual merge reverse on exit failed — 紀錄保留在單上，未沖回的病假時數需人工處理")
  }
}

/**
 * 生理假檢查（核准前，每一關；services/menstrual-leave.ts）→ DecisionOutcome（null＝通過或不是生理假）。
 * 月上限／病假剩餘不足 → 409（帶 menstrual）；檢查失敗 → leave_balance_check_failed（503）。
 */
async function menstrualLeaveOutcome(
  tenantId: string,
  lr: { employee_id: string; leave_type_id: string | null; start_at: string; end_at: string; hours: unknown; segments?: unknown },
  requestId: string,
): Promise<Extract<DecisionOutcome, { ok: false }> | null> {
  if (!lr.leave_type_id) return null
  try {
    const v = await checkMenstrualForApproval({
      tenantId,
      employeeId: lr.employee_id,
      leaveTypeId: lr.leave_type_id,
      startAt: lr.start_at,
      endAt: lr.end_at,
      hours: lr.hours,
      segments: lr.segments,
      requestId,
    })
    return v ? { ok: false, id: requestId, error: v.error, menstrual: v } : null
  } catch (err) {
    logger.warn({ err, tenantId, requestId }, "decideOneRequest: menstrual leave check failed")
    return { ok: false, id: requestId, error: LEAVE_BALANCE_CHECK_FAILED }
  }
}

/**
 * 加班單最終核准後刷新該員工月表異常：起訖涉及的**每個月**（租戶時區）都重算，只動 draft／returned
 * （已送出／核准／鎖定的月表不碰）。失敗只記 log：核准已成立，下次重算／送出時也會更新。
 */
async function refreshOtSheetAfterApproval(tenantId: string, employeeId: string, startAt: string, endAt: string): Promise<void> {
  try {
    const tz = await getTenantTimezone(tenantId)
    const periods = new Set([localDateKey(startAt, tz).slice(0, 7)])
    for (const d of splitMinutesByLocalDay(startAt, endAt, tz).keys()) periods.add(d.slice(0, 7))
    for (const period of periods) {
      const sheet = await findSheet(tenantId, employeeId, period)
      if (!sheet || (sheet.status !== "draft" && sheet.status !== "returned")) continue
      await recomputeSheet(tenantId, sheet.id, { settle: false })
    }
  } catch (err) {
    logger.warn({ err, tenantId, employeeId }, "decideOneRequest: refresh attendance sheet after ot approval failed")
  }
}

/**
 * POST /requests/:id/approve — the current step's approver approves. Advances to
 * the next step (still pending) or, if it was the last step, marks the request
 * approved. 403 unless the caller is the current step's approver; 409 unless the
 * request is pending.
 */
requestsRouter.post(
  "/requests/:id/approve",
  requireAuth,
  requireTenant,
  (req: Request, res: Response, next: NextFunction) => decide("approve", req, res, next),
)

/**
 * POST /requests/:id/reject — the current step's approver rejects, immediately
 * ending the request (status='rejected'). Same 403/409 guards as approve.
 */
requestsRouter.post(
  "/requests/:id/reject",
  requireAuth,
  requireTenant,
  (req: Request, res: Response, next: NextFunction) => decide("reject", req, res, next),
)

/** 批次簽核同時處理幾位申請人。 */
const BATCH_APPLICANT_CONCURRENCY = 3

/**
 * 批次簽核依申請人分組（組內保留原順序）。查不到申請人的 id 自成一組（之後 decideOneRequest 會回 not_found）；
 * 分組查詢失敗 → 全部一組，等於照原順序逐張處理。
 */
async function groupByApplicant(tenantId: string, ids: string[]): Promise<string[][]> {
  if (ids.length <= 1) return ids.length === 0 ? [] : [ids]
  const { data, error } = await supabaseAdmin.from("leave_requests").select("id, employee_id").eq("tenant_id", tenantId).in("id", ids)
  if (error) {
    logger.warn({ err: error, tenantId }, "batch-decision: applicant lookup failed — falling back to one by one")
    return [ids]
  }
  const applicantOf = new Map(((data ?? []) as Array<{ id: string; employee_id: string }>).map((r) => [r.id.toLowerCase(), r.employee_id]))
  const groups = new Map<string, string[]>()
  for (const id of ids) {
    const key = applicantOf.get(id.toLowerCase()) ?? "unknown"
    groups.set(key, [...(groups.get(key) ?? []), id])
  }
  return [...groups.values()]
}

/**
 * POST /requests/batch-decision — 一次核准／駁回多張單（上限 100 張）。
 *
 * 任何登入的員工都能呼叫，不限 HR：ESS「待我簽核」的主管多選批次簽核與後台批次列走同一支。
 * 授權**逐張**判斷（decideOneRequest 與單筆 approve／reject 同一套）：只有該張單**目前關卡**的
 * 候選簽核人（approver_emp_id 或 candidate_emp_ids 內）能決定；不是 → 該張回
 * `{ ok:false, error:'not_current_approver' }`，其他張照常處理，整批 HTTP 仍是 200。
 * 只有 HR／平台管理員可「代簽」不是自己關卡的單（allowHrOverride）。一般員工丟任意 id 進來，
 * 每張都會因為不是候選人被拒，什麼都不會寫。
 *
 * 每張的結果各自獨立回傳（`results`，依去重後的 ids 順序）：某一張失敗、甚至丟例外，
 * 只會讓那一張回 `internal_error`，不會讓整批 500，也不會回滾已處理好的其他張。
 * 同一張單在 ids 裡出現多次只處理第一次（否則同一人若是兩關的候選，會被連簽兩關）。
 */
requestsRouter.post(
  "/requests/batch-decision",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }

    const parsed = batchDecisionSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }

      // uuid 大小寫不同仍是同一張（Postgres uuid 比對不分大小寫）：用小寫去重，保留第一次出現的寫法與順序。
      const seen = new Set<string>()
      const ids = parsed.data.ids.filter((id) => {
        const key = id.toLowerCase()
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })

      const decideOne = async (requestId: string): Promise<DecisionOutcome> => {
        try {
          return await decideOneRequest({
            action: parsed.data.action,
            tenantId,
            requestId,
            actor: self,
            comment: parsed.data.comment,
            allowHrOverride: true,
            overLimitConsent: ids.length === 1 && parsed.data.overLimitConsent === true,
          })
        } catch (err) {
          // 單張丟例外（連線中斷…）只讓這張失敗；已經決定好的張不會因此被當成沒處理、整批也不 500。
          logger.error({ err, tenantId, requestId, actorEmpId: self.id }, "batch-decision: one request threw")
          return { ok: false, id: requestId, error: "internal_error" }
        }
      }
      // 同一位申請人的單照送來的順序一張一張做（額度、加班上限要看前一張的結果）；不同申請人互不影響，同時處理。
      const outcomes = new Map<string, DecisionOutcome>()
      await mapLimit(await groupByApplicant(tenantId, ids), BATCH_APPLICANT_CONCURRENCY, async (group) => {
        for (const requestId of group) outcomes.set(requestId, await decideOne(requestId))
      })
      const results = ids.map((id) => outcomes.get(id)!)

      res.status(200).json({
        ok: results.filter((result) => result.ok).length,
        failed: results.filter((result) => !result.ok).length,
        results,
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /requests/:id/change-approver — HR changes the approver of the current
 * pending step. This does not rewrite completed steps or global approval flows;
 * it only reassigns the live step for this one form record. 多級簽核：候選清單
 * 一併改成只剩新簽核者（candidate_emp_ids = [new]，舊候選不再能簽）。
 */
requestsRouter.post(
  "/requests/:id/change-approver",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const requestId = req.params.id as string
    const parsed = changeApproverSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    try {
      const self = await resolveSelf(tenantId, userId)
      if (!isHrRole(self?.role)) {
        res.status(403).json({ error: "hr_admin_required" })
        return
      }

      const { data: lr, error: lrErr } = await supabaseAdmin
        .from("leave_requests")
        .select("id, kind, status, current_step, start_at, end_at, segments, employee_id")
        .eq("tenant_id", tenantId)
        .is("deleted_at", null)
        .eq("id", requestId)
        .maybeSingle()
      if (lrErr) {
        next(new Error(`POST /requests/${requestId}/change-approver (request): ${lrErr.message}`))
        return
      }
      if (!lr) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (lr.status !== "pending") {
        res.status(409).json({ error: "not_pending" })
        return
      }
      // 自己的單不能改派任何關卡（2026-10-27 安全驗收 M1）：需由其他 HR／平台管理員處理。
      if (self && (lr.employee_id as string | null)?.toLowerCase() === self.id.toLowerCase()) {
        res.status(403).json({ error: "own_request", message: CHANGE_APPROVER_DENIAL_MESSAGE.own_request })
        return
      }
      // 發薪鎖定：這張單碰到已結算月 → 409 period_closed。
      await assertRequestOpen(tenantId, lr)

      const { data: target, error: targetErr } = await supabaseAdmin
        .from("employees")
        .select("id, status, role")
        .eq("tenant_id", tenantId)
        .eq("id", parsed.data.approverEmpId)
        .maybeSingle()
      if (targetErr) {
        next(new Error(`POST /requests/${requestId}/change-approver (target): ${targetErr.message}`))
        return
      }
      if (!target || target.status !== "active") {
        res.status(404).json({ error: "approver_not_found_or_inactive" })
        return
      }

      const multi = await approvalStepsHaveCandidates()
      const { data: stepRow, error: stepErr } = await supabaseAdmin
        .from("approval_steps")
        .select(stepSelectCols("id, approver_emp_id, step_order", multi))
        .eq("tenant_id", tenantId)
        .eq("request_id", requestId)
        .eq("step_order", lr.current_step)
        .maybeSingle()
      if (stepErr) {
        next(new Error(`POST /requests/${requestId}/change-approver (step): ${stepErr.message}`))
        return
      }
      if (!stepRow) {
        res.status(409).json({ error: "current_step_not_found" })
        return
      }
      const step = stepRow as unknown as { id: string; approver_emp_id: string; step_order: number; candidate_emp_ids?: unknown; step_kind?: string | null }
      const previousCandidateEmpIds = stepCandidates(step)
      // 老闆 id 一律要帶（非老闆關也要擋「改派給老闆」，第二輪 M2）；需要老闆關的單據候選含老闆 → 視為老闆關（第二輪 H1）。
      const bossEmpId = await loadConfiguredBossEmpId(tenantId)
      const allSteps = requestKindRequiresBoss(lr.kind as string) ? await loadRequestSteps(tenantId, requestId) : null
      if (typeof allSteps === "string") {
        next(new Error(`POST /requests/${requestId}/change-approver (steps): ${allSteps}`))
        return
      }
      const gate = bossGateStep(step, bossGateCtxOf(lr.kind as string, bossEmpId, allSteps, step.step_order))

      // 改派授權（2026-10-27 安全驗收 H1／M1）：老闆關只有老闆本人或在職 platform_admin 能改派、且只能改派給老闆或
      // 在職 platform_admin（hr_admin 不能把老闆關改派給自己再以候選身分核准）；任何關卡都不能改派給申請人本人或操作者自己。
      const denial = changeApproverDenial({
        step: gate,
        actor: self!,
        requester: lr.employee_id as string,
        target: { id: target.id as string, role: (target as { role?: string | null }).role ?? null },
        bossEmpId,
        // 第三輪驗收 6：「非老闆關不能改派給老闆／平台管理員」只限需要老闆關的單種（請假等照常可改派）。
        requiresBoss: requestKindRequiresBoss(lr.kind as string),
      })
      if (denial) {
        res.status(CHANGE_APPROVER_DENIAL_STATUS[denial]).json({ error: denial, message: CHANGE_APPROVER_DENIAL_MESSAGE[denial] })
        return
      }

      // 第三輪安全驗收 S3：改派紀錄是之後「改派過的 HR 不能 L3 代簽」的依據——先寫稽核（失敗就丟例外 → 500、不改派），再改關卡。
      await writeAuditLogStrict({
        tenantId,
        tableName: "leave_requests",
        recordId: requestId,
        action: "UPDATE",
        actorEmpId: self?.id ?? null,
        context: `HR 變更第 ${lr.current_step} 關簽核人`,
        oldRow: {
          status: "pending",
          current_step: lr.current_step,
          approver_emp_id: step.approver_emp_id,
          candidate_emp_ids: previousCandidateEmpIds,
        },
        newRow: {
          status: "pending",
          current_step: lr.current_step,
          decision: "change_approver",
          approver_emp_id: parsed.data.approverEmpId,
          candidate_emp_ids: [parsed.data.approverEmpId],
          comment: parsed.data.comment ?? null,
          acted_by: self?.id ?? null,
        },
      })

      const { error: updateErr } = await supabaseAdmin
        .from("approval_steps")
        .update({
          approver_emp_id: parsed.data.approverEmpId,
          comment: parsed.data.comment ?? null,
          ...(multi ? { candidate_emp_ids: [parsed.data.approverEmpId] } : {}),
        })
        .eq("tenant_id", tenantId)
        .eq("id", step.id)
      if (updateErr) {
        next(new Error(`POST /requests/${requestId}/change-approver (update): ${updateErr.message}`))
        return
      }

      await supabaseAdmin.from("notifications").insert({
        tenant_id: tenantId,
        employee_id: parsed.data.approverEmpId,
        type: "approval",
        title: "表單簽核人已變更",
        body: `有一張${kindLabel(lr.kind as string)}單已指派給你進行第 ${lr.current_step} 關簽核。`,
        channel: "inapp",
        status: "pending",
        payload: {
          // event：寄信時決定「前往處理」連結（@hr/rules notificationLink → /ess/approvals?id=）。
          event: "reassigned",
          requestId,
          requestKind: lr.kind,
          currentStep: lr.current_step,
          changedBy: self?.id,
          previousApproverEmpId: step.approver_emp_id,
          previousCandidateEmpIds,
        },
      })

      res.status(200).json({
        id: requestId,
        currentStep: lr.current_step,
        previousApproverEmpId: step.approver_emp_id,
        previousCandidateEmpIds,
        approverEmpId: parsed.data.approverEmpId,
        candidateEmpIds: [parsed.data.approverEmpId],
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /requests/:id/remind — enqueue an in-app approval reminder to the
 * current approver（多級簽核：該關**全部候選**都收到）. HR/platform admins may
 * remind any tenant request; the filer may remind their own pending request.
 */
requestsRouter.post(
  "/requests/:id/remind",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const requestId = req.params.id as string

    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }

      const { data: lr, error: lrErr } = await supabaseAdmin
        .from("leave_requests")
        .select("id, employee_id, kind, status, current_step")
        .eq("tenant_id", tenantId)
        .is("deleted_at", null)
        .eq("id", requestId)
        .maybeSingle()
      if (lrErr) {
        next(new Error(`POST /requests/${requestId}/remind (load): ${lrErr.message}`))
        return
      }
      if (!lr) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (lr.status !== "pending") {
        res.status(409).json({ error: "not_pending" })
        return
      }
      if (!isHrRole(self.role) && lr.employee_id !== self.id) {
        res.status(403).json({ error: "not_authorized_to_remind" })
        return
      }

      const multi = await approvalStepsHaveCandidates()
      const { data: stepRow, error: stepErr } = await supabaseAdmin
        .from("approval_steps")
        .select(stepSelectCols("approver_emp_id", multi))
        .eq("tenant_id", tenantId)
        .eq("request_id", requestId)
        .eq("step_order", lr.current_step)
        .maybeSingle()
      if (stepErr) {
        next(new Error(`POST /requests/${requestId}/remind (step): ${stepErr.message}`))
        return
      }
      if (!stepRow) {
        res.status(409).json({ error: "current_step_not_found" })
        return
      }
      const step = stepRow as unknown as { approver_emp_id: string; candidate_emp_ids?: unknown; step_kind?: string | null }
      // 老闆關另提醒老闆與所有在職 platform_admin（沒有時提醒可 L3 代簽的 HR；不含申請人本人）。
      const recipients = await stepRecipients(
        tenantId,
        stepCandidates(step),
        step.step_kind ?? null,
        { id: requestId, kind: lr.kind as string, employee_id: lr.employee_id as string },
        lr.current_step as number,
      )

      const { error: insertErr } = await supabaseAdmin.from("notifications").insert(
        recipients.map((employeeId) => ({
          tenant_id: tenantId,
          employee_id: employeeId,
          type: "approval",
          title: "待簽核提醒",
          body: `有一張${kindLabel(lr.kind as string)}單正在等待第 ${lr.current_step} 關簽核。`,
          channel: "inapp",
          status: "pending",
          payload: {
            // event／stepKind：寄信連結用（HR 覆核關 → 後台簽核頁，其餘 → /ess/approvals?id=）。
            event: "reminded",
            stepKind: step.step_kind ?? null,
            requestId,
            requestKind: lr.kind,
            currentStep: lr.current_step,
            remindedBy: self.id,
            candidateEmpIds: recipients,
          },
        })),
      )
      if (insertErr) {
        next(new Error(`POST /requests/${requestId}/remind (notification): ${insertErr.message}`))
        return
      }

      // employeeId 保留＝第一候選（相容）；employeeIds 是這次通知到的全部候選。
      res.status(200).json({ notified: recipients.length, employeeId: step.approver_emp_id, employeeIds: recipients })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /requests/:id/cancel — the filer cancels their own still-pending request
 * (status='cancelled'). 403 if the caller is not the filer; 409 if not pending.
 */
requestsRouter.post(
  "/requests/:id/cancel",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const requestId = req.params.id as string
    // 撤回理由選填：空 body／沒帶 reason 都合法（舊前端不帶 body）。
    const parsed = cancelSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }

      const { data: lr, error: lrErr } = await supabaseAdmin
        .from("leave_requests")
        .select("id, employee_id, status, current_step, kind, start_at, end_at, segments")
        .eq("tenant_id", tenantId)
        .is("deleted_at", null)
        .eq("id", requestId)
        .maybeSingle()
      if (lrErr) {
        next(new Error(`POST /requests/${requestId}/cancel (load): ${lrErr.message}`))
        return
      }
      if (!lr) {
        res.status(404).json({ error: "not_found" })
        return
      }
      // Only the filer may cancel.
      if (lr.employee_id !== self.id) {
        res.status(403).json({ error: "not_the_filer" })
        return
      }
      if (lr.status !== "pending") {
        res.status(409).json({ error: "not_pending" })
        return
      }
      // 發薪鎖定：這張單碰到已結算月 → 撤回不得（409 period_closed）。
      await assertRequestOpen(tenantId, lr)

      // 狀態條件寫在 UPDATE 上（CAS）：讀到 pending 之後、更新之前若已被核准
      // （額度已扣），不能把 approved 蓋成 cancelled 讓帳與單不一致。
      const { data: cancelledRows, error: upErr } = await supabaseAdmin
        .from("leave_requests")
        .update({ status: "cancelled" })
        .eq("tenant_id", tenantId)
        .eq("id", requestId)
        .eq("status", "pending")
        .is("deleted_at", null)
        .select("id")
      if (upErr) {
        next(new Error(`POST /requests/${requestId}/cancel (update): ${upErr.message}`))
        return
      }
      if (!cancelledRows || cancelledRows.length === 0) {
        res.status(409).json({ error: "not_pending" })
        return
      }
      await releaseMenstrualMergeOnExit(tenantId, requestId, lr.kind, "cancel")

      await writeAuditLog({
        tenantId,
        tableName: "leave_requests",
        recordId: requestId,
        action: "UPDATE",
        actorEmpId: self.id,
        context: "申請人撤回",
        oldRow: { status: "pending", current_step: lr.current_step ?? null },
        newRow: {
          status: "cancelled",
          current_step: lr.current_step ?? null,
          decision: "cancelled",
          comment: parsed.data.reason ?? null,
          acted_by: self.id,
        },
      })

      // 公出／出差單撤回 → 綁定的報銷一併撤回（best-effort）。
      const withdrawal =
        lr.kind === "business_trip"
          ? await withdrawClaimsOfTrip({
              tenantId,
              tripRequestId: requestId,
              employeeId: lr.employee_id as string,
              actorEmpId: self.id,
              cause: "cancelled",
            })
          : null
      res.status(200).json({ status: "cancelled", ...expenseClaimsField(withdrawal) })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * PATCH /requests/:id/trip-report — 回程填寫出差報告（本人或 HR）。
 *
 * 營所稅查核準則 §74 要求出差旅費須有**出差報告單**。申請單已有
 * location / start_at / end_at / reason，補上回程報告即同時滿足該憑證要求。
 * 客戶未要求，但幾乎不用多做。
 *
 * 僅限已核准的出差單；報告可重複更新（趟程結束後補寫是常態）。
 */
const tripReportSchema = z.object({
  tripReport: z.string().trim().min(1).max(4000),
})

requestsRouter.patch(
  "/requests/:id/trip-report",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const requestId = req.params.id as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = tripReportSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }
      const { data: trip, error: loadErr } = await supabaseAdmin
        .from("leave_requests")
        .select("id, kind, status, employee_id")
        .eq("tenant_id", tenantId)
        .eq("id", requestId)
        .is("deleted_at", null)
        .maybeSingle()
      if (loadErr) {
        next(new Error(`PATCH /requests/${requestId}/trip-report (load): ${loadErr.message}`))
        return
      }
      if (!trip || trip.kind !== "business_trip") {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (!isHrRole(self.role) && trip.employee_id !== self.id) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      if (trip.status !== "approved") {
        res.status(409).json({ error: "trip_not_approved", status: trip.status })
        return
      }

      const { error } = await supabaseAdmin
        .from("leave_requests")
        .update({ trip_report: parsed.data.tripReport })
        .eq("tenant_id", tenantId)
        .eq("id", requestId)
      if (error) {
        next(new Error(`PATCH /requests/${requestId}/trip-report: ${error.message}`))
        return
      }
      res.status(200).json({ id: requestId })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * DELETE /requests/:id — HR admin 註銷一筆非核准的表單紀錄（**軟刪除**）。
 *
 * 不做實體刪除。出勤與請假單據是勞資爭議的證據，其中**被駁回的申請**尤其
 * 關鍵——員工日後主張「我有申請、公司不准」時，該筆紀錄是雇主唯一的反證。
 * 舊版以 `status === 'approved'` 為界實體刪除 pending/rejected/cancelled，
 * 並連帶刪掉 request_attachments 與 approval_steps，判準是「會不會影響帳」
 * 而非「會不會有爭議」。
 *
 * 現行行為：寫入 deleted_at / deleted_by_emp_id / delete_reason，列表與各動作
 * 端點以 `deleted_at IS NULL` 過濾，**附件與簽核軌跡一併保留**。
 * `reason` 必填——無理由的註銷正是本機制要防的事。
 * 已核准者仍回 409（其 ledger 效果已發生，註銷會讓餘額與單據不一致）；
 * 已註銷者回 409，不重複寫入。
 *
 * 註：應用層擋不住持有 service_role key 者直接下 DELETE（service_role 繞過
 * RLS）。真正的防線是 DB 層的 BEFORE DELETE trigger，待測試清理策略確定後補。
 */
const deleteRequestSchema = z.object({
  reason: z.string().trim().min(1).max(250),
})

requestsRouter.delete(
  "/requests/:id",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const requestId = req.params.id as string

    const parsed = deleteRequestSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "reason_required", details: parsed.error.flatten() })
      return
    }

    try {
      const self = await resolveSelf(tenantId, userId)
      if (!isHrRole(self?.role)) {
        res.status(403).json({ error: "hr_admin_required" })
        return
      }

      const { data: lr, error: lrErr } = await supabaseAdmin
        .from("leave_requests")
        .select("id, employee_id, status, deleted_at, current_step, kind, start_at, end_at, segments")
        .eq("tenant_id", tenantId)
        .eq("id", requestId)
        .maybeSingle()
      if (lrErr) {
        next(new Error(`DELETE /requests/${requestId} (load): ${lrErr.message}`))
        return
      }
      if (!lr) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (lr.deleted_at) {
        res.status(409).json({ error: "already_deleted" })
        return
      }
      if (lr.status === "approved") {
        res.status(409).json({ error: "approved_request_cannot_be_deleted" })
        return
      }
      // 發薪鎖定：這張單碰到已結算月 → 註銷不得（409 period_closed）。
      await assertRequestOpen(tenantId, lr)

      // 同 cancel：條件寫在 UPDATE 上，讀取後被核准／已註銷的單不能被蓋掉。
      const { data: deletedRows, error: delErr } = await supabaseAdmin
        .from("leave_requests")
        .update({
          deleted_at: new Date().toISOString(),
          deleted_by_emp_id: self?.id ?? null,
          delete_reason: parsed.data.reason,
        })
        .eq("tenant_id", tenantId)
        .eq("id", requestId)
        .neq("status", "approved")
        .is("deleted_at", null)
        .select("id")
      if (delErr) {
        next(new Error(`DELETE /requests/${requestId}: ${delErr.message}`))
        return
      }
      if (!deletedRows || deletedRows.length === 0) {
        res.status(409).json({ error: "approved_request_cannot_be_deleted" })
        return
      }
      await releaseMenstrualMergeOnExit(tenantId, requestId, lr.kind, "delete")

      await writeAuditLog({
        tenantId,
        tableName: "leave_requests",
        recordId: requestId,
        action: "UPDATE",
        actorEmpId: self?.id ?? null,
        context: "HR 註銷申請單（軟刪除）",
        oldRow: { status: lr.status, current_step: lr.current_step ?? null, deleted_at: null },
        newRow: {
          status: lr.status,
          current_step: lr.current_step ?? null,
          decision: "deleted",
          comment: parsed.data.reason,
          acted_by: self?.id ?? null,
        },
      })

      // 公出／出差單註銷 → 綁定的報銷一併撤回（best-effort；駁回／撤回時已撤過的不會重來）。
      const withdrawal =
        lr.kind === "business_trip"
          ? await withdrawClaimsOfTrip({
              tenantId,
              tripRequestId: requestId,
              employeeId: lr.employee_id as string,
              actorEmpId: self?.id ?? null,
              cause: "deleted",
            })
          : null
      res.status(200).json({ id: requestId, ...expenseClaimsField(withdrawal) })
    } catch (err) {
      next(err)
    }
  },
)
