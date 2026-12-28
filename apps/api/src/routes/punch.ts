import { resolveSelf } from "../middleware/scope.js"
import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { clientIpOf } from "../lib/client-ip.js"
import { writeAuditLog } from "../services/audit.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { DEFAULT_TIMEZONE, dayWindowUtc, localDateKey, localParts, todayKey } from "../lib/tz.js"
import { logger } from "../lib/logger.js"
import { checkPunchCooldown, cooldownSeconds, statusFromRecords } from "../services/punch-guard.js"
import { findCarryOverIn } from "../services/punch-carry-over.js"
import { assertInstantsOpen } from "../services/period-lock.js"
import { SELF_MANUAL_PUNCH_FORBIDDEN, importManualPunches, sameId } from "../services/imports/writers.js"
import {
  dinnerPromptForOpenShift,
  lateMinutesForArrival,
  type ArrivalLateness,
  type DinnerPrompt,
} from "../services/settlement.js"
import { checkWfhPunch, loadEmployeeFeatures } from "../services/employee-features.js"
import { columnsExist, punchRecordsHaveWfh } from "../lib/schema-compat.js"
import {
  LATE_REASON_MAX,
  attachPunchToLateReport,
  normalizeLateReason,
  notifyLateReport,
  recordLateReport,
} from "../services/late-reports.js"
import { lateReportsRouter } from "./late-reports.js"
import { punchOvertimeNotice } from "../services/overtime-approval.js"
import { early } from "../lib/parallel.js"
import { selectAllPages } from "../lib/select-all-pages.js"
import { companyEmployeeIds, readCompanyScope } from "../services/company-scope.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { loadRuleConfigFor } from "../services/payroll-inputs.js"
import { worklogNotificationsEnabled, worklogOutWorkDate, worklogPromptsForPunch } from "../services/worklog-status.js"
import type { WorklogPrompt } from "@hr/rules"

export const punchRouter = Router()
// 遲到說明 API（GET /late-reports、POST /late-reports/:id/decision）由打卡產生，掛在打卡路由底下。
punchRouter.use(lateReportsRouter)

// "YYYY-MM-DD".
const dateRe = /^\d{4}-\d{2}-\d{2}$/

const punchSchema = z.object({
  // type is optional — when omitted we infer it from the employee's last punch
  // today (none / last 'out' → 'in'; last 'in' → 'out').
  // Work in/out plus 休息/外出 pairs. Inference (omitted type) only
  // applies to work in/out; break/outing must be explicit.
  type: z.enum(["in", "out", "break_in", "break_out", "outing_in", "outing_out"]).optional(),
  source: z.enum(["gps", "web", "line"]).optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  deviceId: z.string().trim().min(1).optional(),
  // 2026-09-30：沒拿到座標時，前端帶來的定位失敗原因（見 punch_records.geo_status
  // 的 CHECK，migrations/0051）。有 lat/lng 時就算帶了也會被忽略（見下方 insert）。
  geoStatus: z.enum(["denied", "unavailable", "timeout", "unsupported"]).optional(),
  // 2026-10-11 遲到理由：當天第一張上班卡遲到時必填（trim 後 1–500 字，見下方 POST /punch）。
  // 沒遲到時帶了也不理會。
  lateReason: z.string().max(5000).optional(),
  // 在家上班打卡：2026-12-27 起預設開放自主申報，employees.features.wfhPunch 被後台明確關掉的員工才不能帶 true（400
  // wfh_punch_not_enabled）；寫進 punch_records.wfh，月表該日標「在家工作」，工時照打卡算。
  wfh: z.boolean().optional(),
  // 2026-10-17 晚餐勾選：打「下班卡」時勾的「今天有用公司晚餐」（ESS 只在當天有延長工時才顯示勾選框，預設不勾）。
  // 只有這張卡最後是 type='out' 才寫進 punch_records.dinner_taken（migration 0070；未套 → 忽略）；上班卡帶了也不理會。
  // 結算：月表手動值優先，其次當天任一張下班卡 true（services/settlement.ts）。
  dinnerTaken: z.boolean().optional(),
  // 2026-10-26 打卡冪等：前端每次打卡產生一個 id（逾時重送沿用同一個）。同員工已有相同 id 的打卡 → 直接回原本那筆
  // （200、deduplicated:true，不新增）。存在 punch_records.client_request_id（migration 0074；未套 → 不去重、照常寫）。
  clientRequestId: z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9_-]+$/).optional(),
  // NOTE: we deliberately do NOT read employeeId from the body. The punch is
  // always recorded for the token owner (anti-proxy-punch). Any employeeId a
  // client sends is ignored — kept lax here so a stray field doesn't 400.
})

const querySchema = z.object({
  employeeId: z.string().uuid().optional(),
  deptId: z.string().uuid().optional(),
  /** 後台公司切換：只看這家公司的人（只有 HR 看全公司時有作用；mine／一般員工一律只看自己）。 */
  companyId: z.string().optional(),
  type: z.enum(["in", "out", "break_in", "break_out", "outing_in", "outing_out"]).optional(),
  source: z.enum(["gps", "web", "line", "manual"]).optional(),
  from: z.string().regex(dateRe).optional(),
  to: z.string().regex(dateRe).optional(),
  // punch_at 排序；預設 asc（員工端 /ess/punches 靠升冪建每日列，不可改預設）。
  order: z.enum(["asc", "desc"]).optional(),
  // 帶了就不論角色一律鎖回呼叫者自己（忽略 employeeId/deptId）。給 ESS 打卡紀錄頁用，
  // 修 hr_admin/platform_admin 在員工端反而看到全公司資料的 bug。
  mine: z.enum(["1", "true"]).optional(),
})

const SELECT_COLS_BASE = "id, tenant_id, employee_id, punch_at, type, source, lat, lng, device_id, geo_status"
/** 打卡列表欄位：0068 套了就多撈 wfh（在家上班打卡），員工端打卡紀錄／今日狀態據此標「在家」。 */
async function selectCols(withIp = false): Promise<string> {
  const base = (await punchRecordsHaveWfh()) ? `${SELECT_COLS_BASE}, wfh` : SELECT_COLS_BASE
  return withIp ? `${base}, ip_address` : base
}
// 打卡來源 IP（0060 punch_records.ip_address）只給 HR 的後台列表：GET /punch 在 HR 且非 mine 時才多撈
// （selectCols(true)），序列化成 ipAddress（見 withIpAddress）。員工端查詢（/punch/today、mine=1、一般員工）
// 一律 selectCols()，連欄位都不撈。

/** 把 DB 的 ip_address 換成回應用的 ipAddress（沒有就 null），其餘欄位原樣。 */
function withIpAddress(row: Record<string, unknown>): Record<string, unknown> {
  const { ip_address: ipAddress, ...rest } = row
  return { ...rest, ipAddress: typeof ipAddress === "string" ? ipAddress : null }
}

// [start, end) UTC instants covering "today" on the TENANT's clock
// (tenants.timezone, default Asia/Taipei) — used to scope today's punches and
// to infer the next in/out. Deterministic regardless of the host timezone.
async function todayWindow(tenantId: string): Promise<{ start: string; end: string; today: string }> {
  const tz = await getTenantTimezone(tenantId)
  const today = todayKey(tz)
  const { startIso, endIso } = dayWindowUtc(today, tz)
  return { start: startIso, end: endIso, today }
}

function isHrRole(role: string | undefined): boolean {
  return !!role && ["hr_admin", "platform_admin"].includes(role)
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/**
 * 遲到理由（2026-10-11 業主拍板）：這張上班卡是不是**當天（租戶時區）第一張上班卡**、而且遲到。
 * 不是第一張、沒遲到、或沒有應上班時間（例假日沒排班）→ null。遲到分鐘與月結同一個引擎算
 * （settlement.lateMinutesForArrival：整分鐘比較、扣午休與已核准請假）。
 * 判斷本身出錯時記 warn 並放行（null）——不能讓打卡因為遲到檢查掛掉；月表照樣會記遲到。
 */
async function firstInLateness(tenantId: string, employeeId: string, now: Date): Promise<ArrivalLateness | null> {
  return settleFirstInLateness(early(() => firstInLatenessRaw(tenantId, employeeId, now)), tenantId, employeeId)
}

/**
 * firstInLateness 的本體（會丟錯；記 log／放行由 settleFirstInLateness 做）。2026-12-16（稽核 H6）：拆開是為了讓
 * POST /punch 在冷卻、發薪鎖定等檢查還沒判完時就先發出讀取（純讀取），真的走到遲到判斷才 settle——被前面的檢查擋下就不
 * settle，也就不會多記一筆 warn。「當天已有上班卡」的查詢與遲到計算的讀取一起發出；已有上班卡 → 照舊回 null、不用遲到結果。
 */
async function firstInLatenessRaw(tenantId: string, employeeId: string, now: Date): Promise<ArrivalLateness | null> {
  const latenessP = early(() => lateMinutesForArrival({ tenantId, employeeId, arrivalAt: now }))
  const { start, end } = await todayWindow(tenantId)
  const { data: prior, error: priorErr } = await supabaseAdmin
    .from("punch_records")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("type", "in")
    .gte("punch_at", start)
    .lt("punch_at", end)
    .limit(1)
    .maybeSingle()
  if (priorErr) throw new Error(`first in: ${priorErr.message}`)
  if (prior) return null
  const lateness = await latenessP
  return lateness.lateMinutes > 0 ? lateness : null
}

/** 判斷本身出錯時記 warn 並放行（null）——不能讓打卡因為遲到檢查掛掉；月表照樣會記遲到。 */
async function settleFirstInLateness(raw: Promise<ArrivalLateness | null>, tenantId: string, employeeId: string): Promise<ArrivalLateness | null> {
  try {
    return await raw
  } catch (err) {
    logger.warn({ err, tenantId, employeeId }, "POST /punch: late check failed — punch allowed without late reason")
    return null
  }
}

/**
 * 工作日誌提示（2026-12-07，services/worklog-status.ts）：回 `{ worklogPrompt, worklogPrompts }` 或 `{}`。
 * `worklogPrompts`＝這次該跳的全部提示（last_chance 在前）；`worklogPrompt`＝第一個（沒有＝null，相容舊前端）。
 * `workDate`＝這張卡所屬的工作日（下班卡＝配對上班卡那天；見 outPunchWorkDate／todayPromptBasis）。
 * 模組關閉、資料表不存在（migration 0123 未套）→ 不帶欄位。
 * 計算失敗只記 warn、不帶欄位——打卡已經寫進去了，絕不能因為日誌提示回 500。
 */
async function worklogPromptField(
  tenantId: string,
  employeeId: string,
  punchType: string | null | undefined,
  now: Date,
  workDate?: string,
): Promise<{ worklogPrompt?: WorklogPrompt | null; worklogPrompts?: WorklogPrompt[] }> {
  if (punchType !== "in" && punchType !== "out") return {}
  try {
    const prompts = await worklogPromptsForPunch({ tenantId, employeeId, punchType, now, ...(workDate ? { workDate } : {}) })
    return prompts === undefined ? {} : { worklogPrompt: prompts[0] ?? null, worklogPrompts: prompts }
  } catch (err) {
    logger.warn({ err, tenantId, employeeId }, "worklog prompt failed — punch unaffected")
    return {}
  }
}

/**
 * 下班卡所屬的工作日（2026-12-07 驗收：跨午夜下班）：日誌專用配對（services/worklog-status.ts
 * worklogOutWorkDate）——24 小時內最後一張還沒配到下班卡的上班卡那天；沒有 → 下班卡自己那天。
 * 不用 punch-carry-over 的 16 小時／06:00 規則（那是管打卡本身的）。查詢失敗記 warn、回 undefined
 * （＝提示計算自己取今天）；絕不丟出（打卡已寫入）。
 */
async function outPunchWorkDate(tenantId: string, employeeId: string, outAt: Date): Promise<string | undefined> {
  try {
    // 日誌通知暫停中（預設）→ worklogPromptsForPunch 一定不帶欄位，工作日用不到，不必查打卡配對。
    if (!(await worklogNotificationsEnabled(tenantId))) return undefined
    return await worklogOutWorkDate({ tenantId, employeeId, outAt })
  } catch (err) {
    logger.warn({ err, tenantId, employeeId }, "worklog: out-punch work date lookup failed — using today")
    return undefined
  }
}

/** 剛寫入那張卡的時間（DB 預設 now()，可能跟伺服器時鐘差幾毫秒）；取不到 → `fallback`。用它配對才不會配到自己。 */
function punchAtOf(row: unknown, fallback: Date): Date {
  const at = row && typeof row === "object" ? (row as { punch_at?: unknown }).punch_at : undefined
  const d = typeof at === "string" ? new Date(at) : null
  return d && !Number.isNaN(d.getTime()) ? d : fallback
}

/**
 * GET /punch/today 的提示依據：最後一張 in／out（含跨午夜帶過來、標 carry_over 的那張）。
 * 上班卡 → 它那天；下班卡 → 跟 POST 同一套配對（outPunchWorkDate，以那張下班卡的時間配）。
 * 沒有 in／out → null（不算提示）。
 */
async function todayPromptBasis(
  tenantId: string,
  employeeId: string,
  records: Array<Record<string, unknown>>,
  today: string,
): Promise<{ type: "in" | "out"; workDate: string | undefined } | null> {
  const work = records.filter((r) => r.type === "in" || r.type === "out")
  const last = work[work.length - 1]
  if (!last) return null
  const at = typeof last.punch_at === "string" ? new Date(last.punch_at) : null
  if (last.type === "in") {
    return { type: "in", workDate: at && !Number.isNaN(at.getTime()) ? localDateKey(last.punch_at as string, await getTenantTimezone(tenantId)) : today }
  }
  if (!at || Number.isNaN(at.getTime())) return { type: "out", workDate: today }
  return { type: "out", workDate: await outPunchWorkDate(tenantId, employeeId, at) }
}

/** 打卡冪等去重往回找多久（2026-10-26）：逾時重送通常在幾十秒內；唯一索引另外保證同一個 id 永遠只有一筆。 */
export const PUNCH_IDEMPOTENCY_WINDOW_MS = 10 * 60_000

/** sql/0232 擋下連點第二筆時的錯誤訊息，與它的時間窗（同一員工、同方向、相差不到 1 秒）。 */
const PUNCH_DOUBLE_TAP = "punch_double_tap"
const PUNCH_DOUBLE_TAP_WINDOW_MS = 1000

/** punch_records.client_request_id（migration 0074）是否已套；沒套 → POST /punch 不去重、照常寫入。 */
function punchRecordsHaveClientRequestId(): Promise<boolean> {
  return columnsExist("punch_records", "client_request_id")
}

/**
 * 同員工、同 clientRequestId 的打卡（`windowed`＝只找 PUNCH_IDEMPOTENCY_WINDOW_MS 內；唯一索引衝突後的補查不限）。
 * 查詢失敗記 warn 回 null（當作沒有，照常寫——唯一索引仍會擋重複）。
 */
async function findPunchByClientRequestId(
  tenantId: string,
  employeeId: string,
  clientRequestId: string,
  now: Date,
  windowed = true,
): Promise<Record<string, unknown> | null> {
  try {
    let q = supabaseAdmin
      .from("punch_records")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("employee_id", employeeId)
      .eq("client_request_id", clientRequestId)
    if (windowed) q = q.gte("punch_at", new Date(now.getTime() - PUNCH_IDEMPOTENCY_WINDOW_MS).toISOString())
    const { data, error } = await q.order("punch_at", { ascending: false }).limit(1).maybeSingle()
    if (error) throw new Error(error.message)
    return (data ?? null) as Record<string, unknown> | null
  } catch (err) {
    logger.warn({ err, tenantId, employeeId }, "POST /punch: idempotency lookup failed — writing normally")
    return null
  }
}

/** POST /punch 的回應（201 新寫入／200 冪等重送回原本那筆）。IP 只給 HR 看：record 剝掉 ip_address。 */
function punchResponseBody(data: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  const { ip_address: _ipAddress, ...record } = data
  return {
    id: data.id,
    type: data.type,
    punchAt: data.punch_at,
    source: data.source,
    lat: data.lat,
    lng: data.lng,
    deviceId: data.device_id,
    wfh: data.wfh === true,
    dinnerTaken: typeof data.dinner_taken === "boolean" ? data.dinner_taken : null,
    record,
    ...extra,
  }
}

/**
 * POST /punch — the authenticated employee clocks in/out for THEMSELVES.
 *
 * Anti-proxy-punch: the employee_id written is always derived from the token
 * (req.auth.userId → employees row in this tenant); any employeeId in the body
 * is ignored. A caller with no employee row in this tenant gets 403.
 *
 * If `type` is omitted it is inferred from the employee's last punch today:
 * no punch yet / last was 'out' → 'in'; last was 'in' → 'out'. Optional
 * source/lat/lng/deviceId are stored as given (source defaults to 'web').
 *
 * Cooldown（連按防呆）: before inferring or writing anything we load the
 * employee's most recent punch (any type, any day). If it is younger than
 * `PUNCH_COOLDOWN_SECONDS` (default 1; see services/punch-guard.ts) and the
 * request asks for the same type (or no type), it is a double tap: 200 with
 * that existing punch and `deduplicated: true`, nothing written（2026-12-28 起；
 * 以前回 409 punch_too_soon，員工會以為沒打到）. 方向不同照常寫入——打卡永遠不擋。
 * 兩個請求真的同時到時由 sql/0232 的 trigger 擋第二筆，回應相同。
 * HR back-fills (`/punch/manual`, `/punch/manual/import`) are NOT subject to it.
 *
 * 工作日誌（2026-12-07）：201 多帶 `worklogPrompts: WorklogPrompt[]`（全部該跳的提示，last_chance 在前）與
 * `worklogPrompt: WorklogPrompt | null`（＝第一個；@hr/rules；規則見 services/worklog-status.ts）。
 * 模組關閉、表不存在或計算失敗 → 不帶這個欄位，打卡照常 201。
 *
 * 加班事前核准制（2026-11-01）：上班卡落在休息日／國定假日且當天沒有已核准加班單 → 201 多帶
 * `overtimeNotice: { kind: "unapproved_overtime_day", dayType, message }`；落在例假 → `kind: "regular_leave_day"`。
 * 同時站內通知直屬主管（同人同日一次；只寫站內，不寄 Email／LINE）。打卡照常成功（services/overtime-approval.ts）。
 *
 * 201 body: `{ id, type, punchAt, source, lat, lng, deviceId, record }` —
 * the original three fields keep their names and types; `record` is the full
 * stored row (snake_case, as `GET /punch/today` lists it) so the client can
 * optimistically append it without a refetch.
 *
 * 打卡 IP（0060）：寫入時記下 `ip_address`（lib/client-ip.ts：x-forwarded-for 第一段 →
 * x-real-ip → req.ip，不合法存 null）。IP 只給 HR 在後台看，員工自己的 201 回應
 * 不帶——`record` 也剝掉 ip_address。HR 補登（/punch/manual、匯入）不記 IP。
 *
 * 遲到理由（2026-10-11，沒有人可以免）：當天第一張上班卡若遲到（沒排班的工作日＝晚於彈性時窗
 * 10:00；有排班＝晚於班別上班時間；整分鐘比較，10:00:59 不算），body 必須帶 `lateReason`
 * （trim 後 1–500 字），否則
 *   400 { error: "late_reason_required", lateMinutes, threshold, punchTime, workDate }
 * 而且**不寫打卡**。帶了就先寫 late_reports（一人一天一筆，老闆的決定欄位不動）、再寫打卡、
 * 把打卡 id 掛回去，第一次寫入時通知直屬主管與老闆；201 多帶 `lateReport: { id, lateMinutes }`。
 * 手動補登（/punch/manual）與匯入不要求理由。員工個人開關 `skipLateReason`（2026-12-10）開了就不擋、不寫說明。
 *
 * 發薪鎖定（2026-10-11）：當下所在的月份（租戶時區）已結算 → 409 `{ error: "period_closed", period }`，
 * 不寫打卡也不寫遲到說明（正常情況當月不會是已結算月，這是提早結算的特例）。
 *
 * 晚餐勾選（2026-10-17）：`dinnerTaken`（boolean）只在這張卡是下班卡時寫進 punch_records.dinner_taken；
 * 201 多帶 `dinnerTaken`（沒寫＝null）。
 *
 * 打卡冪等（2026-10-26）：body 帶 `clientRequestId`（前端每次打卡一個，逾時重送沿用）且 0074 已套時，同員工
 * 10 分鐘內已有同一個 id 的打卡 → 200 回原本那筆（同 201 的形狀，多帶 `deduplicated: true`），不新增、不跑冷卻／
 * 遲到檢查；兩個請求同時到時唯一索引（tenant_id, employee_id, client_request_id）擋下第二筆，同樣回第一筆。
 * 欄位沒套 → 不去重、照常寫入（部署順序不強制）。
 */
punchRouter.post(
  "/punch",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }

    const parsed = punchSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { type, source, lat, lng, deviceId, geoStatus, wfh, dinnerTaken, clientRequestId } = parsed.data
    const now = new Date()

    try {
      // 2026-12-16（稽核 H6）：租戶時區（lib/tenant-tz.ts 有 60 秒快取）與查員工身分同時先讀，後面每個檢查都要用；
      // 這裡只是暖快取、不 await，失敗時後面的呼叫端照原樣自己重查、自己處理錯誤。
      void early(() => getTenantTimezone(tenantId))
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        // No employee identity in this tenant → cannot punch (and definitely
        // cannot punch for anyone else).
        res.status(403).json({ error: "not_an_employee" })
        return
      }

      // 2026-12-16（稽核 H6）：寫入前的檢查全部是讀取、彼此不相依 → 一起發出（lib/parallel.ts early），下面再**照原本的順序**
      // await、照原本的順序判斷要回哪個狀態碼（200 冪等 → 400 wfh → 409 period_closed → 200 連點 → 推斷 → 遲到理由），
      // 回應與錯誤優先序都不變。被前面的檢查擋下時，後面提早發出的讀取結果直接丟掉（純讀取，沒有副作用）。
      // 遲到判斷要看這張是不是上班卡：body 帶 type='in' 就先發出（見 latenessRawP）。
      const idempotentP = clientRequestId ? early(() => punchRecordsHaveClientRequestId()) : null
      const priorByRequestIdP =
        clientRequestId && idempotentP
          ? early(async () => ((await idempotentP) ? findPunchByClientRequestId(tenantId, self.id, clientRequestId, now) : null))
          : null
      const wfhRequested = wfh === true
      const featuresP = wfhRequested ? early(() => loadEmployeeFeatures(tenantId, self.id)) : null
      const periodOpenP = early(() => assertInstantsOpen(tenantId, now.toISOString()))
      const seconds = cooldownSeconds()
      const recentP =
        seconds > 0
          ? early(() =>
              supabaseAdmin
                .from("punch_records")
                .select("*")
                .eq("tenant_id", tenantId)
                .eq("employee_id", self.id)
                .order("punch_at", { ascending: false })
                .limit(1)
                .maybeSingle(),
            )
          : null
      const inferP = !type
        ? early(async () => {
            const { start, end, today } = await todayWindow(tenantId)
            const lastRes = await supabaseAdmin
              .from("punch_records")
              .select("type")
              .eq("tenant_id", tenantId)
              .eq("employee_id", self.id)
              .in("type", ["in", "out"]) // break/outing punches don't flip work state
              .gte("punch_at", start)
              .lt("punch_at", end)
              .order("punch_at", { ascending: false })
              .limit(1)
              .maybeSingle()
            // 今天還沒有 in／out：前一天 16 小時內的上班卡還開著（跨午夜加班）→ 這張是下班卡。
            // 判斷規則（16 小時上限＋班別結束 6 小時／沒班別 06:00）見 services/punch-carry-over.ts；查詢失敗回 null。
            const carried =
              !lastRes.error && !lastRes.data
                ? await findCarryOverIn({
                    tenantId,
                    employeeId: self.id,
                    todayStartIso: start,
                    today,
                    now,
                    cols: "id, type, punch_at",
                  })
                : null
            return { lastRes, carried }
          })
        : null
      // 只在 body 明示 type='in' 時提早發（ESS 一律帶 type）；沒帶 type 的要等推斷完才知道是不是上班卡，照原順序在推斷之後才查。
      const latenessRawP = type === "in" ? early(() => firstInLatenessRaw(tenantId, self.id, now)) : null

      // 打卡冪等（2026-10-26）：逾時重送的同一次打卡 → 回原本那筆，不新增、也不跑冷卻／遲到檢查。
      const idempotent = idempotentP ? await idempotentP : false
      if (clientRequestId && idempotent) {
        const prior = await priorByRequestIdP
        if (prior) {
          res.status(200).json(punchResponseBody(prior, { deduplicated: true }))
          return
        }
      }

      // 在家上班打卡：沒開通卻帶 wfh=true → 400，不寫打卡（services/employee-features.ts）。
      if (wfhRequested && featuresP) {
        const guard = checkWfhPunch(wfh, await featuresP)
        if (!guard.ok) {
          res.status(400).json({ error: guard.error })
          return
        }
      }

      // 發薪鎖定：當下所在的月份（租戶時區）已結算 → 409 period_closed（提早結算的特例；services/period-lock.ts）。
      await periodOpenP

      // Cooldown check against the employee's most recent punch of ANY type on
      // ANY day (a double tap does not care about the tenant's day boundary).
      // Runs before inference so a double tap never reads as "out".
      // Skipped entirely when the window is 0 (disabled / test setup).
      if (seconds > 0 && recentP) {
        const { data: recent, error: recentErr } = await recentP
        if (recentErr) {
          next(new Error(`POST /punch (cooldown): ${recentErr.message}`))
          return
        }
        const guard = checkPunchCooldown(
          recent ? { punch_at: recent.punch_at as string } : null,
          now,
          seconds,
        )
        // 連點（同方向，或沒指定方向）：這次打卡已經成功了 → 回原本那筆，不新增、也不回錯誤。方向不同＝另一次打卡，照常寫。
        if (!guard.ok && recent && (!type || recent.type === type)) {
          res.status(200).json(punchResponseBody(recent, { deduplicated: true }))
          return
        }
      }

      // Infer in/out from today's last punch when the client didn't specify.
      let resolvedType = type
      if (!resolvedType && inferP) {
        const { lastRes, carried } = await inferP
        const { data: last, error: lastErr } = lastRes
        if (lastErr) {
          next(new Error(`POST /punch (infer): ${lastErr.message}`))
          return
        }
        if (last) resolvedType = last.type === "in" ? "out" : "in"
        else resolvedType = carried ? "out" : "in"
      }

      // 遲到理由：當天第一張上班卡遲到 → 沒帶理由就擋下（不寫打卡）。
      const lateness =
        resolvedType === "in"
          ? latenessRawP
            ? await settleFirstInLateness(latenessRawP, tenantId, self.id)
            : await firstInLateness(tenantId, self.id, now)
          : null
      let lateReason: string | null = null
      let punchTime = ""
      if (lateness) {
        const tz = await getTenantTimezone(tenantId)
        const parts = localParts(now, tz)
        punchTime = `${pad2(parts.hh)}:${pad2(parts.mm)}`
        lateReason = normalizeLateReason(parsed.data.lateReason)
        if (!lateReason) {
          if (typeof parsed.data.lateReason === "string" && parsed.data.lateReason.trim().length > LATE_REASON_MAX) {
            res.status(400).json({
              error: "invalid_body",
              details: { formErrors: [], fieldErrors: { lateReason: [`遲到原因最多 ${LATE_REASON_MAX} 字`] } },
            })
            return
          }
          // 個人開關「不提示遲到理由」（2026-12-10）：不擋、不寫遲到說明；遲到分鐘由結算照常算。
          // 開關讀不到 → 當作沒開（照舊要求理由，員工填了就能打卡）。
          const skip = await loadEmployeeFeatures(tenantId, self.id).then((f) => f.skipLateReason === true, () => false)
          if (!skip) {
            res.status(400).json({
              error: "late_reason_required",
              lateMinutes: lateness.lateMinutes,
              threshold: lateness.threshold,
              punchTime,
              workDate: lateness.workDate,
            })
            return
          }
        }
      }

      // 先存遲到說明再寫打卡：打卡寫進去就刪不掉（forbid_hard_delete），反過來才不會有
      // 「遲到卻沒有理由」的打卡。表不存在（舊庫）→ null，照常打卡。
      const lateReport =
        lateness && lateReason
          ? await recordLateReport({
              tenantId,
              employeeId: self.id,
              workDate: lateness.workDate,
              punchAt: now.toISOString(),
              lateMinutes: lateness.lateMinutes,
              reason: lateReason,
            })
          : null

      // 晚餐勾選只記在下班卡上，且欄位已套（0070）才帶，舊庫照常寫得進去。
      const writeDinner =
        resolvedType === "out" && typeof dinnerTaken === "boolean" && (await columnsExist("punch_records", "dinner_taken"))
      const { data, error } = await supabaseAdmin
        .from("punch_records")
        .insert({
          tenant_id: tenantId,
          employee_id: self.id,
          type: resolvedType,
          source: source ?? "web",
          lat: lat ?? null,
          lng: lng ?? null,
          device_id: deviceId ?? null,
          // 有座標就不需要原因（一律 null，蓋掉任何亂帶的值）；沒座標才寫 geoStatus。
          geo_status: lat != null && lng != null ? null : (geoStatus ?? null),
          // 來源 IP（只有員工自己打卡才記，見 lib/client-ip.ts；取不到或不合法 → null）。
          ip_address: clientIpOf(req),
          // 打卡時間＝這個請求檢查（冷卻、遲到）用的同一刻：秒數邊界（10:00:59.8 檢查不算遲到、
          // DB 晚一點寫成 10:01:00.1）才不會讓月結多出一筆沒有遲到說明的遲到。
          punch_at: now.toISOString(),
          // 只在勾了才帶欄位：沒勾＝DB 預設 false，舊庫（0068 未套）一般打卡照常寫得進去。
          ...(wfhRequested ? { wfh: true } : {}),
          ...(writeDinner ? { dinner_taken: dinnerTaken } : {}),
          ...(clientRequestId && idempotent ? { client_request_id: clientRequestId } : {}),
        })
        .select("*")
        .single()

      // 同一個 clientRequestId 兩個請求同時到（逾時那次其實還在路上）：唯一索引擋下第二筆 → 回第一筆。
      if (error && error.code === "23505" && clientRequestId && idempotent) {
        const prior = await findPunchByClientRequestId(tenantId, self.id, clientRequestId, now, false)
        if (prior) {
          res.status(200).json(punchResponseBody(prior, { deduplicated: true }))
          return
        }
      }

      // 連點的兩個請求同時到、兩邊都沒讀到對方：資料庫（sql/0232 punch_double_tap）只留第一筆 → 回那一筆。
      if (error && error.code === "23505" && error.message.includes(PUNCH_DOUBLE_TAP)) {
        const { data: first, error: firstErr } = await supabaseAdmin
          .from("punch_records")
          .select("*")
          .eq("tenant_id", tenantId)
          .eq("employee_id", self.id)
          .eq("type", resolvedType)
          .gte("punch_at", new Date(now.getTime() - PUNCH_DOUBLE_TAP_WINDOW_MS).toISOString())
          .lte("punch_at", new Date(now.getTime() + PUNCH_DOUBLE_TAP_WINDOW_MS).toISOString())
          .order("punch_at", { ascending: false })
          .limit(1)
          .maybeSingle()
        if (firstErr) logger.warn({ err: firstErr, tenantId, employeeId: self.id }, "POST /punch: double-tap lookup failed")
        if (first) {
          res.status(200).json(punchResponseBody(first, { deduplicated: true }))
          return
        }
      }

      if (error || !data) {
        next(new Error(`POST /punch: ${error?.message}`))
        return
      }

      // 工作日誌提示（2026-12-07）：上班卡→補寫提醒；下班卡→今日日誌／最後機會／每週計畫。失敗＝不帶欄位，照回 201。
      // 2026-12-16（稽核 H6）：純讀取、不會丟錯（worklogPromptField／outPunchWorkDate 都自己 catch），要讀到剛寫入的卡 →
      // 打卡寫入後立刻發出，與下面的遲到說明掛 id／通知、加班提醒同時跑；那些寫入彼此的先後順序不變。
      const worklogP = early(async () =>
        resolvedType === "out"
          ? worklogPromptField(tenantId, self.id, resolvedType, now, await outPunchWorkDate(tenantId, self.id, punchAtOf(data, now)))
          : worklogPromptField(tenantId, self.id, resolvedType, now),
      )

      // 打卡已經寫進去了：之後的掛 id／通知出錯只記 warn、照樣回 201（回 500 會讓員工重試、
      // 多出一張上班卡）。
      if (lateReport && lateness && lateReason) {
        try {
          // 姓名只是讀取 → 與掛 id 的寫入同時發出；寫入先完成才通知，順序不變。
          const nameP = lateReport.needsNotify
            ? early(() => supabaseAdmin.from("employees").select("name").eq("tenant_id", tenantId).eq("id", self.id).maybeSingle())
            : null
          await attachPunchToLateReport(tenantId, lateReport.id, data.id as string)
          if (nameP) {
            const { data: emp } = await nameP
            await notifyLateReport({
              tenantId,
              employeeId: self.id,
              employeeName: ((emp as { name?: string | null } | null)?.name ?? "").trim() || "同仁",
              reportId: lateReport.id,
              workDate: lateness.workDate,
              punchHm: punchTime,
              lateMinutes: lateness.lateMinutes,
              reason: lateReason,
            })
          }
        } catch (err) {
          logger.warn({ err, tenantId, lateReportId: lateReport.id }, "POST /punch: late report follow-up failed (punch already saved)")
        }
      }

      // 加班事前核准制（2026-11-01）：上班卡落在休息日／國定假日（無已核准加班單）或例假 → 201 多帶
      // overtimeNotice，並站內通知直屬主管（同人同日一次、不寄 Email／LINE）。打卡永遠不擋；檢查失敗＝不帶。
      // 只看上班卡：下班卡可能是跨午夜的前一天班，日別會判錯；平日不在打卡當下判斷。
      const overtimeNotice =
        resolvedType === "in"
          ? await punchOvertimeNotice({ tenantId, employeeId: self.id, now })
          : null

      const worklog = await worklogP

      res.status(201).json(
        punchResponseBody(data, {
          ...(lateReport && lateness ? { lateReport: { id: lateReport.id, lateMinutes: lateness.lateMinutes } } : {}),
          ...(overtimeNotice ? { overtimeNotice } : {}),
          ...worklog,
        }),
      )
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /punch/today — the caller's own punches for today (chronological) plus a
 * derived status: 'working' if the most recent work in/out punch today was
 * 'in', else 'off'. break_* / outing_* punches are ignored for the status
 * (see statusFromRecords) so a break never reads as "已下班" on the front
 * page. A caller with no employee row returns an empty list and status 'off'.
 *
 * 跨午夜（2026-10-15）：今天開始前最後一張 in／out 若是還開著的 in（16 小時內，且早於那天班別下班＋6 小時；
 * 沒班別＝今天 06:00 前，見 services/punch-carry-over.ts），那一列會放在
 * `records` 最前面並多帶 `carry_over: true`（status 因此是 working）。前端拿它判斷「下班打卡」，但不算進
 * 今天的上班時間／筆數。
 *
 * 晚餐勾選（2026-10-17）：多回 `dinnerPrompt: { optIn, fromAt, workDate } | null`（上班中才算，見
 * services/settlement.ts dinnerPromptForOpenShift）。`optIn && fromAt && 現在 ≥ fromAt` 時首頁顯示
 * 「今天有用公司晚餐」勾選框，下班打卡帶 `dinnerTaken`。
 */
punchRouter.get(
  "/punch/today",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }

    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(200).json({ records: [], status: "off" })
        return
      }

      // 2026-12-26 效能：彼此無關的讀取一起發出（lib/parallel.ts early），再照原順序 await。規則版本與租戶設定走請求內
      // memo，下面的晚餐提示／工作日誌提示直接共用；預讀失敗不留在 memo，用到的地方會照舊重查、照舊處理錯誤。
      early(() => readTenantFeatures(tenantId))
      early(() => loadRuleConfigFor(tenantId, todayKey(DEFAULT_TIMEZONE).slice(0, 7)))
      const [{ start, end, today }, cols] = await Promise.all([todayWindow(tenantId), selectCols()])
      // 跨午夜仍在上班中：前一天還開著的上班卡放在最前面（標 carry_over），首頁才會顯示「下班打卡」。
      // 規則見 services/punch-carry-over.ts；查詢失敗回 null（照舊），不讓這支 500。
      const carriedP = early(() =>
        findCarryOverIn({ tenantId, employeeId: self.id, todayStartIso: start, today, now: new Date(), cols }),
      )
      const todayP = early(() =>
        supabaseAdmin
          .from("punch_records")
          .select(cols)
          .eq("tenant_id", tenantId)
          .eq("employee_id", self.id)
          .gte("punch_at", start)
          .lt("punch_at", end)
          .order("punch_at", { ascending: true }),
      )
      const carried = await carriedP
      const { data, error } = await todayP

      if (error) {
        next(new Error(`GET /punch/today: ${error.message}`))
        return
      }
      const todayRows = (data ?? []) as unknown as Array<Record<string, unknown>>
      const records = carried ? [{ ...carried, carry_over: true }, ...todayRows] : todayRows
      const status = statusFromRecords(records as unknown as Array<{ type: string }>)
      // 工作日誌提示（2026-12-07）：依最後一張 in／out 卡（含跨午夜帶過來的那張；下班卡算配對上班卡那天），
      // 讓首頁重新整理後還找得到剛才關掉的提示。沒有 in／out → 不算。失敗＝不帶欄位。與晚餐提示無關 → 同時查。
      const worklogP = early(async () => {
        const basis = await todayPromptBasis(tenantId, self.id, records as Array<Record<string, unknown>>, today)
        return basis ? await worklogPromptField(tenantId, self.id, basis.type, new Date(), basis.workDate) : {}
      })
      // 晚餐勾選提示（2026-10-17）：上班中且規則是「有勾才扣」時，回「從幾點起下班＝有延長工時」，
      // 首頁到了那個時間才在下班打卡鈕旁顯示「今天有用公司晚餐」。判斷出錯只記 warn、回 null（不影響打卡）。
      let dinnerPrompt: DinnerPrompt | null = null
      if (status === "working") {
        try {
          dinnerPrompt = await dinnerPromptForOpenShift({
            tenantId,
            employeeId: self.id,
            punches: records as unknown as Array<{ type: string; punch_at: string }>,
          })
        } catch (err) {
          logger.warn({ err, tenantId, employeeId: self.id }, "GET /punch/today: dinner prompt failed")
        }
      }
      const worklog = await worklogP
      res.status(200).json({ records, status, dinnerPrompt, ...worklog })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /punch?employeeId=&from=&to=&mine=&order= — list punch records.
 *
 * Role-based scoping (on top of the always-on tenant filter):
 *   • `mine=1`/`mine=true` → forced to the CALLER's own employee row regardless
 *     of role, ignoring employeeId/deptId. Used by the ESS 打卡紀錄 page so an
 *     hr_admin/platform_admin looking at their OWN history doesn't fall through
 *     to the HR branch below and see the whole tenant's punches.
 *   • HR admin / platform admin (no `mine`) → may see the whole tenant; honours
 *     an optional employeeId filter and from/to (YYYY-MM-DD) date window.
 *   • Any other role → forced to their OWN employee row regardless of the
 *     employeeId param (passing someone else's id reveals nothing).
 *
 * `order` (default "asc", or "desc") sorts by punch_at server-side — Supabase
 * caps a single query at 1000 rows, so sorting client-side after the fact could
 * silently drop the newest rows once from/to spans a large range. The admin
 * 打卡紀錄 page always requests desc; ESS's daily-list building relies on the
 * asc default and must not change it.
 *
 * Uses supabaseAdmin (bypasses RLS); the explicit filters are the load-bearing
 * guard. from/to are inclusive calendar days on the tenant's clock (`to` is
 * expanded to the end of that local day).
 *
 * 打卡 IP：只有 HR／平台管理員且沒帶 `mine` 時（＝後台打卡紀錄列表）每列多一個
 * `ipAddress`（string｜null；補登／匯入／舊資料為 null）。`mine=1`（員工端「我的打卡」，
 * HR 看自己也算）與一般員工的回應完全沒有 IP 欄位——連 DB 欄位都不撈。
 */
punchRouter.get(
  "/punch",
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
    const { employeeId, deptId, companyId, type, source, from, to, order, mine } = parsed.data

    try {
      const self = await resolveSelf(tenantId, userId)
      const isHr = isHrRole(self?.role)

      // IP 只回給後台列表（HR 且非 mine）；其餘情境不撈欄位。
      const includeIp = isHr && !mine
      let query = supabaseAdmin
        .from("punch_records")
        .select(await selectCols(includeIp))
        .eq("tenant_id", tenantId)

      if (mine) {
        // Caller explicitly asked for "my own" — pin to self no matter the role,
        // and ignore employeeId/deptId entirely (an HR admin's own history page
        // must never fall through to the whole-tenant branch below).
        query = query.eq("employee_id", self?.id ?? "00000000-0000-0000-0000-000000000000")
      } else if (isHr) {
        if (employeeId) query = query.eq("employee_id", employeeId)
        if (deptId) {
          const { data: deptEmployees, error: deptErr } = await supabaseAdmin
            .from("employees")
            .select("id")
            .eq("tenant_id", tenantId)
            .eq("dept_id", deptId)
          if (deptErr) {
            next(new Error(`GET /punch (dept employees): ${deptErr.message}`))
            return
          }
          const ids = (deptEmployees ?? []).map((employee) => employee.id as string)
          query = ids.length > 0 ? query.in("employee_id", ids) : query.eq("employee_id", "00000000-0000-0000-0000-000000000000")
        }
        const company = await readCompanyScope(tenantId, companyId)
        if (!company.ok) {
          res.status(400).json({ error: "invalid_company" })
          return
        }
        if (company.scope) {
          const staff = await companyEmployeeIds(tenantId, company.scope.companyId)
          query = query.in("employee_id", staff.size > 0 ? [...staff] : ["00000000-0000-0000-0000-000000000000"])
        }
      } else {
        // Non-HR: always pinned to self. No employee row → impossible filter →
        // empty result (never another user's data).
        query = query.eq("employee_id", self?.id ?? "00000000-0000-0000-0000-000000000000")
      }

      if (type) query = query.eq("type", type)
      if (source) query = query.eq("source", source)
      if (from || to) {
        const tz = await getTenantTimezone(tenantId)
        if (from) query = query.gte("punch_at", dayWindowUtc(from, tz).startIso)
        if (to) query = query.lt("punch_at", dayWindowUtc(to, tz).endIso)
      }

      // 超過 1000 筆 PostgREST 會靜默截斷 → 分頁讀完；同一刻的打卡以 id 排，頁間才穩定。
      // 同一個 query 逐頁重設 range 即可（篩選條件不變）。
      const ordered = query.order("punch_at", { ascending: order !== "desc" }).order("id", { ascending: true })
      const rows = await selectAllPages<Record<string, unknown>>((pageFrom, pageTo) => ordered.range(pageFrom, pageTo), "GET /punch")
      res.status(200).json({ records: includeIp ? rows.map(withIpAddress) : rows })
    } catch (err) {
      next(err)
    }
  },
)

// 補登 body — HR back-fills a punch for an employee (打卡紀錄維護的
// 批次打卡補登/忘打卡補登). Explicit employeeId + timestamp + type.
const manualSchema = z.object({
  employeeId: z.string().uuid().transform((v) => v.toLowerCase()),
  punchAt: z.string().datetime(),
  type: z.enum(["in", "out", "break_in", "break_out", "outing_in", "outing_out"]),
})

const manualImportSchema = z.object({
  csv: z.string().min(1, "csv is required"),
})

type ManualPunchInput = z.infer<typeof manualSchema>

function canonicalManualHeader(h: string): keyof ManualPunchInput | null {
  switch (h.trim().toLowerCase()) {
    case "employeeid":
    case "employee_id":
      return "employeeId"
    case "punchat":
    case "punch_at":
      return "punchAt"
    case "type":
      return "type"
    default:
      return null
  }
}

function parseManualPunchCsv(csv: string): {
  records: ManualPunchInput[]
  errors: { line: number; error: string }[]
} {
  const lines = csv.split(/\r?\n/).map((line) => line.trim())
  const nonEmpty = lines.filter((line) => line.length > 0)
  const result: { records: ManualPunchInput[]; errors: { line: number; error: string }[] } = {
    records: [],
    errors: [],
  }
  if (nonEmpty.length < 2) {
    result.errors.push({ line: 0, error: "csv needs a header row and at least one data row" })
    return result
  }

  const headers = nonEmpty[0].split(",").map(canonicalManualHeader)
  nonEmpty.slice(1).forEach((line, i) => {
    const lineNo = i + 2
    const cells = line.split(",")
    const raw: Record<string, string> = {}
    headers.forEach((key, col) => {
      if (!key) return
      const val = (cells[col] ?? "").trim()
      if (val.length > 0) raw[key] = val
    })
    const parsed = manualSchema.safeParse(raw)
    if (!parsed.success) {
      result.errors.push({
        line: lineNo,
        error: parsed.error.issues.map((issue) => issue.message).join("; "),
      })
      return
    }
    result.records.push(parsed.data)
  })
  return result
}

/**
 * POST /punch/manual/import — HR-admin bulk back-fills manual punch records from
 * CSV. Header row: employeeId,punchAt,type. Invalid lines are skipped and
 * returned in errors so HR can fix only the failed rows.
 * 發薪鎖定：任何一列的打卡時間落在已結算月 → 整批 409 period_closed（寫入段在
 * services/imports/writers.ts importManualPunches，xlsx 匯入共用）。
 */
punchRouter.post(
  "/punch/manual/import",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = manualImportSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    const { records, errors } = parseManualPunchCsv(parsed.data.csv)
    if (records.length === 0) {
      res.status(400).json({ error: "no_valid_rows", errors })
      return
    }

    try {
      // 寫入段抽到 services/imports/writers.ts（xlsx 匯入 POST /imports/punches 共用）：
      // 先驗同租戶員工、逐筆 employee_not_found、source='manual'。行號沿用原本的
      // 「有效紀錄序 + 2」（parser 已把壞行剔掉，這是既有行為）。
      // 2026-11-10：呼叫者本人的列逐筆 self_manual_punch_forbidden（含 platform_admin），其餘照常。
      const self = await resolveSelf(tenantId, req.auth!.userId)
      const { ids, errors: writeErrors } = await importManualPunches(
        tenantId,
        records.map((record, index) => ({ ...record, line: index + 2 })),
        "POST /punch/manual/import",
        { selfEmployeeId: self?.id ?? null },
      )
      errors.push(...writeErrors)
      if (ids.length === 0) {
        res.status(400).json({ error: "no_valid_rows", errors })
        return
      }
      res.status(201).json({ imported: ids, count: ids.length, errors })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /punch/manual — HR-admin creates a punch record on someone's behalf
 * (source='manual' so audits can tell back-fills from real punches). The target
 * employee must belong to this tenant → otherwise 404. 打卡時間（租戶時區）落在已結算月
 * → 409 period_closed。目標＝呼叫者本人 → 403 self_manual_punch_forbidden（2026-11-10，不分角色）。
 */
punchRouter.post(
  "/punch/manual",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = manualSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { employeeId, punchAt, type } = parsed.data
    try {
      // 2026-11-10 業主：HR 不能補登自己的打卡——任何角色（含 platform_admin、老闆）自己的卡一律走員工端補卡申請（簽核）。
      const self = await resolveSelf(tenantId, req.auth!.userId)
      if (self && sameId(self.id, employeeId)) {
        res.status(403).json({ error: SELF_MANUAL_PUNCH_FORBIDDEN, message: "不能補登自己的打卡；自己的打卡請到員工端送補卡申請" })
        return
      }
      const { data: emp, error: empErr } = await supabaseAdmin
        .from("employees")
        .select("id")
        .eq("tenant_id", tenantId)
        .eq("id", employeeId)
        .maybeSingle()
      if (empErr) {
        next(new Error(`POST /punch/manual (employee): ${empErr.message}`))
        return
      }
      if (!emp) {
        res.status(404).json({ error: "employee_not_found" })
        return
      }
      // 發薪鎖定：補登的打卡時間落在已結算月 → 409 period_closed（services/period-lock.ts）。
      await assertInstantsOpen(tenantId, punchAt)
      const { data, error } = await supabaseAdmin
        .from("punch_records")
        .insert({
          tenant_id: tenantId,
          employee_id: employeeId,
          punch_at: punchAt,
          type,
          source: "manual",
          // 不記 IP（ip_address 留 NULL）：IP 代表「本人打卡當下的來源」，HR 代填的沒有意義。
        })
        .select("id")
        .single()
      if (error || !data) {
        next(new Error(`POST /punch/manual: ${error?.message}`))
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "punch_records",
        recordId: data.id as string,
        action: "INSERT",
        newRow: { employee_id: employeeId, punch_at: punchAt, type, source: "manual" },
        context: "POST /punch/manual — HR 補登打卡",
      })
      res.status(201).json({ id: data.id })
    } catch (err) {
      next(err)
    }
  },
)
