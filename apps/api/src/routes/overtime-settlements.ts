import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { manualAmount } from "../lib/money-schema.js"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { resolveSelf } from "../middleware/scope.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { addDaysKey, monthRangeKeys, todayKey } from "../lib/tz.js"
import { loadRuleConfigFor } from "../services/payroll-inputs.js"
import { capMinutesFor, otMinutesInPeriod } from "../services/overtime-cap.js"
import { OT_OVERRIDE_COLS, overtimeSettlementsHaveOverride, systemAmountOf } from "../services/overtime-override.js"
import { isVoidedBeyondCapDraft } from "../services/overtime-void.js"
import { writeAuditLog } from "../services/audit.js"
import { resolveOvertimeMonthlyAlertHours } from "@hr/rules"
import {
  overtimeSettlementsFilename,
  overtimeSettlementsWorkbookBuffer,
} from "../lib/xlsx/overtime-settlements.js"

/**
 * 加班超額另計（overtime_settlements；M1，2026-09-22 業主決策 1）。
 *
 * 合法替代版 C 單：出勤月表與薪資單維持合規版——加班費只算到
 * `overtime.monthlyCapHours`（預設 40 小時）為止；超過的分鐘在月表核准時自動落成
 * 本表一列 `source='beyond_cap'`（services/attendance-sheets.ts
 * upsertBeyondCapSettlement），由老闆／HR 以現金、補休或併薪資另行給付。
 *
 *   GET  /my/overtime-cap?period=                  本人（ESS 首頁「本月加班累計」卡）
 *   GET  /overtime-settlements?period=&status=     HR → `{ settlements: [...], totals }`
 *   GET  /overtime-settlements/export.xlsx?period= HR（period 省略＝全部期別）
 *   POST /overtime-settlements                     HR（source='manual' 手動補一筆）
 *   PATCH /overtime-settlements/:id                HR（僅 draft 可改）
 *         金額（sql/0212 之後）：月表自動產生的列，系統金額與手改金額分開存——
 *         `amount: 數字` ＝手改（要附 `overrideReason`）；`amount: null` ＝還原成系統金額。
 *         之後月表重新核准：系統金額沒變 → 手改的保留；系統金額變了（超額時數或算法變了）或已無超額 → 手改不套用、
 *         清掉並提醒人資重新確認（services/overtime-override.ts）。
 *   鎖：只擋「已付款」（409 settlement_paid）與「月表重開作廢中」（409 settlement_voided；作廢中整列不能改、不能付）。
 *       **不擋已發薪鎖定的月份**——另計本來就是月結之後才付現，鎖定月份的草稿仍要能改金額、標記付款
 *       （特休折現與非員工所得則會擋鎖定月份）。
 *   POST /overtime-settlements/:id/pay             HR（draft → paid，之後整列凍結）
 *
 * 守門一律 `requireHrAdmin`：這是「另行給付」的帳，只有老闆與 HR 看得到，
 * **會計看不到**（W4 的 accountant 不在名單內，與薪資／獎金同級）。
 * 表尚未遷移（migration 0050 未套）時讀取端回 503 `overtime_settlements_not_migrated`。
 *
 * 回應形狀與 WP7 的後台頁（`/admin/overtime-settlements`，client 在
 * `apps/web/src/lib/cash-payouts-api.ts`）對齊：列一律是 DB 欄位的 snake_case，
 * 另帶 `employee_name`／`emp_no`；單筆端點回 `{ settlement }`。
 */

export const overtimeSettlementsRouter = Router()

const periodRe = /^\d{4}-(0[1-9]|1[0-2])$/
const dateRe = /^\d{4}-\d{2}-\d{2}$/
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const BASE_COLS =
  "id, tenant_id, employee_id, period, source, minutes, amount, channel, status, paid_on, sheet_id, note, created_by_emp_id, paid_by_emp_id, created_at, updated_at"
/** sql/0212 套用後多帶系統金額／手改金額欄位；還沒套用就只讀舊欄位。 */
const selectCols = async () => ((await overtimeSettlementsHaveOverride()) ? `${BASE_COLS}, ${OT_OVERRIDE_COLS}` : BASE_COLS)

const CHANNELS = ["cash", "comp_time", "payroll"] as const

const myCapQuery = z.object({ period: z.string().regex(periodRe, "period must be YYYY-MM").optional() })
const listQuery = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM").optional(),
  status: z.enum(["draft", "paid"]).optional(),
  employeeId: z.string().uuid().optional(),
})
const exportQuery = z.object({ period: z.string().regex(periodRe, "period must be YYYY-MM").optional() })

const createBody = z.object({
  employeeId: z.string().uuid(),
  period: z.string().regex(periodRe, "period must be YYYY-MM"),
  minutes: z.number().int().min(0),
  amount: manualAmount().nullish(),
  channel: z.enum(CHANNELS).optional(),
  note: z.string().trim().max(2000).nullish(),
})

const patchBody = z
  .object({
    minutes: z.number().int().min(0).optional(),
    amount: manualAmount().nullish(),
    /** 手改金額的原因（月表自動產生的列改金額時必填）。 */
    overrideReason: z.string().trim().max(300).nullish(),
    channel: z.enum(CHANNELS).optional(),
    note: z.string().trim().max(2000).nullish(),
  })
  .refine(
    (b) => b.minutes !== undefined || b.amount !== undefined || b.channel !== undefined || b.note !== undefined || b.overrideReason != null,
    "至少要有一個欄位",
  )

const payBody = z.object({
  paidOn: z.string().regex(dateRe, "paidOn must be YYYY-MM-DD").optional(),
  channel: z.enum(CHANNELS).optional(),
  amount: manualAmount().nullish(),
  overrideReason: z.string().trim().max(300).nullish(),
})

// ─────────────────────────────────────────────────────────────────────────────
// Row shape / serialisation
// ─────────────────────────────────────────────────────────────────────────────

interface SettlementRow {
  id: string
  tenant_id: string
  employee_id: string
  period: string
  source: string
  minutes: number
  amount: string | number | null
  channel: string
  status: string
  paid_on: string | null
  sheet_id: string | null
  note: string | null
  created_by_emp_id: string | null
  paid_by_emp_id: string | null
  created_at: string
  updated_at: string
  calculated_amount?: string | number | null
  override_amount?: string | number | null
  override_reason?: string | null
  overridden_by_emp_id?: string | null
  overridden_at?: string | null
}

/**
 * 回應形狀：**DB 欄位原樣 snake_case**，只把 numeric 轉成 number，另外補
 * `employee_name`／`emp_no`（與 WP7 的 `apps/web/src/lib/cash-payouts-api.ts`
 * ＋ `/admin/overtime-settlements` 頁面同一份契約；節慶獎金端點也是這個風格）。
 */
export interface SerializedSettlement {
  id: string
  employee_id: string
  period: string
  source: string
  minutes: number
  amount: number | null
  channel: string
  status: string
  paid_on: string | null
  sheet_id: string | null
  note: string | null
  created_at: string
  updated_at: string
  /** 系統算的金額（月表自動產生的列才有；舊資料沒分開存時＝現有金額）。 */
  calculated_amount: number | null
  /** 人資手改的金額；null＝沒改，照系統金額。 */
  override_amount: number | null
  override_reason: string | null
  overridden_at: string | null
  employee_name: string | null
  emp_no: string | null
}

const numOrNull = (v: unknown): number | null => (v == null || v === "" ? null : Number(v))

function serialize(row: SettlementRow, emp?: { name: string; empNo: string | null }): SerializedSettlement {
  return {
    id: row.id,
    employee_id: row.employee_id,
    period: row.period,
    source: row.source,
    minutes: Number(row.minutes) || 0,
    amount: row.amount == null || row.amount === "" ? null : Number(row.amount),
    channel: row.channel,
    status: row.status,
    paid_on: row.paid_on,
    sheet_id: row.sheet_id,
    note: row.note,
    created_at: row.created_at,
    updated_at: row.updated_at,
    calculated_amount: row.source === "beyond_cap" ? systemAmountOf(row) : null,
    override_amount: numOrNull(row.override_amount),
    override_reason: row.override_reason ?? null,
    overridden_at: row.overridden_at ?? null,
    employee_name: emp?.name ?? null,
    emp_no: emp?.empNo ?? null,
  }
}

/** employee_id → {name, empNo}（清單顯示用；查不到就留 null）。 */
async function loadEmployees(
  tenantId: string,
  ids: string[],
): Promise<Map<string, { name: string; empNo: string | null }>> {
  const map = new Map<string, { name: string; empNo: string | null }>()
  if (ids.length === 0) return map
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, name, emp_no")
    .eq("tenant_id", tenantId)
    .in("id", Array.from(new Set(ids)))
  if (error) throw new Error(`overtime-settlements (employees): ${error.message}`)
  for (const e of (data ?? []) as Array<{ id: string; name: string; emp_no: string | null }>) {
    map.set(e.id, { name: e.name, empNo: e.emp_no ?? null })
  }
  return map
}

/** 表未遷移 → 503；其餘丟給 express 的錯誤處理。 */
function notMigrated(err: { code?: string | null; message?: string | null }, res: Response): boolean {
  if (!isMissingTableError(err)) return false
  warnSchemaGapOnce("overtime_settlements", err)
  res.status(503).json({ error: "overtime_settlements_not_migrated" })
  return true
}

function sendXlsx(res: Response, buffer: Buffer, filename: string): void {
  res
    .status(200)
    .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    .setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
  res.send(buffer)
}

async function loadRow(tenantId: string, id: string): Promise<SettlementRow | null> {
  const { data, error } = await supabaseAdmin
    .from("overtime_settlements")
    .select(await selectCols())
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .maybeSingle()
  if (error) throw error
  return (data as unknown as SettlementRow | null) ?? null
}

const hrGuards = [requireAuth, requireTenant, requireHrAdmin] as const

const VOIDED_BODY = { error: "settlement_voided", message: "月表已重開，這筆暫時作廢；重新核准月表後才能修改或付款" }

type AmountChange =
  | { ok: true; patch: Record<string, unknown>; audit: string | null }
  | { ok: false; status: 400 | 409; body: { error: string; message: string } }

/**
 * 改金額要寫進哪些欄位（PATCH 與標記付款共用）。`amount`：undefined＝這次沒動金額；null＝清掉／還原成系統金額；數字＝改成這個數。
 *
 *   • sql/0212 還沒套用，或 source='manual'（人資自己補登的數字，沒有系統金額）→ 照舊直接寫 amount。
 *   • 月表自動產生的列（source='beyond_cap'）：
 *       數字且和系統金額不同 → 手改：寫 override_amount＋override_reason（必填）＋誰、何時；系統金額留在 calculated_amount
 *       null 或和系統金額相同 → 還原：清掉手改，amount 回到系統金額
 *       月表重開作廢中的列不能改金額（重新核准後才有東西可改，避免和薪資重複給付）
 *   • 只改原因（不動金額）：這一列本來就有手改才行。
 */
async function amountChange(row: SettlementRow, amount: number | null | undefined, reasonInput: string | null | undefined, actorEmpId: string | null): Promise<AmountChange> {
  const reason = reasonInput?.trim() || null
  const split = (await overtimeSettlementsHaveOverride()) && row.source === "beyond_cap"
  if (!split) return { ok: true, patch: amount === undefined ? {} : { amount: amount ?? null }, audit: null }
  const hasOverride = numOrNull(row.override_amount) !== null
  if (amount === undefined) {
    if (reason === null || !hasOverride) return { ok: true, patch: {}, audit: null }
    return { ok: true, patch: { override_reason: reason }, audit: "修改手改金額的原因" }
  }
  if (isVoidedBeyondCapDraft(row)) {
    return { ok: false, status: 409, body: VOIDED_BODY }
  }
  const system = systemAmountOf(row)
  const stamp = { overridden_by_emp_id: actorEmpId, overridden_at: new Date().toISOString() }
  if (amount === null || amount === system) {
    return {
      ok: true,
      patch: { amount: system, calculated_amount: system, override_amount: null, override_reason: null, ...(hasOverride ? stamp : {}) },
      audit: hasOverride ? "金額還原成系統算的數字" : null,
    }
  }
  const finalReason = reason ?? (hasOverride ? (row.override_reason?.trim() || null) : null)
  if (!finalReason) return { ok: false, status: 400, body: { error: "override_reason_required", message: "改了系統算的金額，請寫明原因" } }
  return {
    ok: true,
    patch: { amount, calculated_amount: system, override_amount: amount, override_reason: finalReason, ...stamp },
    audit: "人工修改加班另計金額",
  }
}

async function auditAmount(tenantId: string, row: SettlementRow, patch: Record<string, unknown>, actorEmpId: string | null, context: string): Promise<void> {
  await writeAuditLog({
    tenantId,
    tableName: "overtime_settlements",
    recordId: row.id,
    action: "UPDATE",
    oldRow: { amount: row.amount, calculated_amount: row.calculated_amount ?? null, override_amount: row.override_amount ?? null, override_reason: row.override_reason ?? null },
    newRow: { amount: patch.amount, calculated_amount: patch.calculated_amount, override_amount: patch.override_amount, override_reason: patch.override_reason },
    actorEmpId,
    context: `加班超額另計（${row.period}）：${context}`,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /my/overtime-cap?period= — 本人本月加班累計 / 上限 / 超額
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ESS 首頁「本月加班累計 X／40 小時」卡的資料來源。
 *   settledMinutes        已結算的加班分鐘（attendance_days.overtime_minutes 當月合計）
 *   approvedRequestMinutes 已核准加班單分鐘（月上限的判準，與送單時的 beyondCapCheck 同源）
 *   pendingRequestMinutes 待簽加班單分鐘（送單時的超額判定會把它併入累計基準；卡片下方小字）
 *   beyondCapMinutes      settled／approved 取大者超過上限的部分（先看到警示，不必等月結；待簽不計）
 *   alertHours            法定警示門檻 [36, 40, 46]，前端決定顏色
 */
overtimeSettlementsRouter.get(
  "/my/overtime-cap",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = myCapQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }
      const tz = await getTenantTimezone(tenantId)
      const period = parsed.data.period ?? todayKey(tz).slice(0, 7)
      const { rules } = await loadRuleConfigFor(tenantId, period)
      const capMinutes = capMinutesFor(rules)
      const { from, to } = monthRangeKeys(period)

      const { data, error } = await supabaseAdmin
        .from("attendance_days")
        .select("overtime_minutes")
        .eq("tenant_id", tenantId)
        .eq("employee_id", self.id)
        .gte("work_date", from)
        .lt("work_date", addDaysKey(to, 1))
      if (error) throw new Error(`overtime-cap (attendance_days): ${error.message}`)
      let settledMinutes = 0
      for (const r of (data ?? []) as Array<{ overtime_minutes: number | null }>) {
        settledMinutes += Number(r.overtime_minutes) || 0
      }

      const otRequests = await otMinutesInPeriod(tenantId, self.id, period, { statuses: ["approved", "pending"] })
      const approvedRequestMinutes = otRequests.approvedMinutes
      const pendingRequestMinutes = otRequests.pendingMinutes
      const usedMinutes = Math.max(settledMinutes, approvedRequestMinutes)
      res.status(200).json({
        period,
        capMinutes,
        settledMinutes,
        approvedRequestMinutes,
        pendingRequestMinutes,
        beyondCapMinutes: Math.max(0, usedMinutes - capMinutes),
        alertHours: [...resolveOvertimeMonthlyAlertHours(rules)],
      })
    } catch (err) {
      next(err)
    }
  },
)

// ─────────────────────────────────────────────────────────────────────────────
// GET /overtime-settlements/export.xlsx?period= — 必須排在 /:id 之前
// ─────────────────────────────────────────────────────────────────────────────

overtimeSettlementsRouter.get(
  "/overtime-settlements/export.xlsx",
  ...hrGuards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = exportQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const period = parsed.data.period
    try {
      let query = supabaseAdmin
        .from("overtime_settlements")
        .select(await selectCols())
        .eq("tenant_id", tenantId)
        .order("period", { ascending: false })
        .order("created_at", { ascending: true })
      if (period) query = query.eq("period", period)
      const { data, error } = await query
      if (error) {
        if (notMigrated(error, res)) return
        throw new Error(`overtime-settlements (export): ${error.message}`)
      }
      const rows = (data ?? []) as unknown as SettlementRow[]
      const emps = await loadEmployees(tenantId, rows.map((r) => r.employee_id))
      const serialized = rows.map((r) => serialize(r, emps.get(r.employee_id)))
      const buffer = await overtimeSettlementsWorkbookBuffer(period, serialized)
      sendXlsx(res, buffer, overtimeSettlementsFilename(period))
    } catch (err) {
      next(err)
    }
  },
)

// ─────────────────────────────────────────────────────────────────────────────
// GET /overtime-settlements?period=&status=&employeeId=
// ─────────────────────────────────────────────────────────────────────────────

overtimeSettlementsRouter.get(
  "/overtime-settlements",
  ...hrGuards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = listQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const { period, status, employeeId } = parsed.data
    try {
      let query = supabaseAdmin
        .from("overtime_settlements")
        .select(await selectCols())
        .eq("tenant_id", tenantId)
        .order("period", { ascending: false })
        .order("created_at", { ascending: true })
      if (period) query = query.eq("period", period)
      if (status) query = query.eq("status", status)
      if (employeeId) query = query.eq("employee_id", employeeId)
      const { data, error } = await query
      if (error) {
        if (notMigrated(error, res)) return
        throw new Error(`overtime-settlements (list): ${error.message}`)
      }
      const rows = (data ?? []) as unknown as SettlementRow[]
      const emps = await loadEmployees(tenantId, rows.map((r) => r.employee_id))
      const settlements = rows.map((r) => serialize(r, emps.get(r.employee_id)))
      // `settlements` 是 WP7 頁面唯一會讀的鍵；`totals` 是附加的彙總（可忽略）。
      res.status(200).json({
        settlements,
        /** 系統金額與手改金額已分開存（sql/0212 已套用）；false＝畫面照舊只有一個金額。 */
        overrideEnabled: await overtimeSettlementsHaveOverride(),
        totals: {
          count: settlements.length,
          minutes: settlements.reduce((acc, r) => acc + r.minutes, 0),
          amount: settlements.reduce((acc, r) => acc + (r.amount ?? 0), 0),
          draftCount: settlements.filter((r) => r.status === "draft").length,
        },
      })
    } catch (err) {
      next(err)
    }
  },
)

// ─────────────────────────────────────────────────────────────────────────────
// POST /overtime-settlements — HR 手動補一筆（source='manual'）
// ─────────────────────────────────────────────────────────────────────────────

overtimeSettlementsRouter.post(
  "/overtime-settlements",
  ...hrGuards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    const parsed = createBody.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const body = parsed.data
    try {
      const self = userId ? await resolveSelf(tenantId, userId) : null
      // 員工必須是同租戶的（FK 只保證存在，不保證同家公司）。
      const { data: emp, error: empErr } = await supabaseAdmin
        .from("employees")
        .select("id")
        .eq("tenant_id", tenantId)
        .eq("id", body.employeeId)
        .maybeSingle()
      if (empErr) throw new Error(`overtime-settlements (employee): ${empErr.message}`)
      if (!emp) {
        res.status(400).json({ error: "invalid_employee" })
        return
      }
      const { data, error } = await supabaseAdmin
        .from("overtime_settlements")
        .insert({
          tenant_id: tenantId,
          employee_id: body.employeeId,
          period: body.period,
          source: "manual",
          minutes: body.minutes,
          amount: body.amount ?? null,
          channel: body.channel ?? "cash",
          status: "draft",
          note: body.note ?? null,
          created_by_emp_id: self?.id ?? null,
        })
        .select(await selectCols())
        .single()
      if (error) {
        if (notMigrated(error, res)) return
        throw new Error(`overtime-settlements (create): ${error.message}`)
      }
      const emps = await loadEmployees(tenantId, [body.employeeId])
      res.status(201).json({ settlement: serialize(data as unknown as SettlementRow, emps.get(body.employeeId)) })
    } catch (err) {
      next(err)
    }
  },
)

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /overtime-settlements/:id — 只有 draft 可改
// ─────────────────────────────────────────────────────────────────────────────

overtimeSettlementsRouter.patch(
  "/overtime-settlements/:id",
  ...hrGuards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = req.params.id as string
    if (!uuidRe.test(id)) {
      res.status(404).json({ error: "not_found" })
      return
    }
    const parsed = patchBody.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const row = await loadRow(tenantId, id)
      if (!row) {
        res.status(404).json({ error: "not_found" })
        return
      }
      // 已付款＝凍結（DB trigger forbid_paid_row_mutation 也會擋，這裡先給乾淨的 409）。
      if (row.status === "paid") {
        res.status(409).json({ error: "settlement_paid" })
        return
      }
      // 月表重開作廢中：整列不能改（含備註、分鐘、給付方式）。「作廢中」是靠 0 分 0 元＋作廢註記判斷的，
      // 讓人改備註或分鐘就等於把作廢標記拿掉，接著就能改金額、付款，和薪資重複給付。
      if (isVoidedBeyondCapDraft(row)) {
        res.status(409).json(VOIDED_BODY)
        return
      }
      const patch: Record<string, unknown> = {}
      if (parsed.data.minutes !== undefined) patch.minutes = parsed.data.minutes
      if (parsed.data.channel !== undefined) patch.channel = parsed.data.channel
      if (parsed.data.note !== undefined) patch.note = parsed.data.note ?? null
      const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
      const amountPatch = await amountChange(row, parsed.data.amount, parsed.data.overrideReason, self?.id ?? null)
      if (!amountPatch.ok) {
        res.status(amountPatch.status).json(amountPatch.body)
        return
      }
      Object.assign(patch, amountPatch.patch)
      if (Object.keys(patch).length === 0) {
        res.status(400).json({ error: "invalid_body", message: "沒有要修改的內容" })
        return
      }

      const { data, error } = await supabaseAdmin
        .from("overtime_settlements")
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .eq("status", "draft")
        .select(await selectCols())
        .maybeSingle()
      if (error) throw new Error(`overtime-settlements (patch): ${error.message}`)
      if (!data) {
        res.status(409).json({ error: "settlement_paid" })
        return
      }
      if (amountPatch.audit) await auditAmount(tenantId, row, patch, self?.id ?? null, amountPatch.audit)
      const emps = await loadEmployees(tenantId, [row.employee_id])
      res.status(200).json({ settlement: serialize(data as unknown as SettlementRow, emps.get(row.employee_id)) })
    } catch (err) {
      if (err && typeof err === "object" && notMigrated(err as { code?: string }, res)) return
      next(err)
    }
  },
)

// ─────────────────────────────────────────────────────────────────────────────
// POST /overtime-settlements/:id/pay {paidOn?, channel?, amount?}
// ─────────────────────────────────────────────────────────────────────────────

overtimeSettlementsRouter.post(
  "/overtime-settlements/:id/pay",
  ...hrGuards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    const id = req.params.id as string
    if (!uuidRe.test(id)) {
      res.status(404).json({ error: "not_found" })
      return
    }
    const parsed = payBody.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const row = await loadRow(tenantId, id)
      if (!row) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (row.status === "paid") {
        res.status(409).json({ error: "settlement_paid" })
        return
      }
      // 作廢中的列不能付款：月表重開後這筆錢會照全額進薪資，付了就是重複給付。
      if (isVoidedBeyondCapDraft(row)) {
        res.status(409).json(VOIDED_BODY)
        return
      }
      const self = userId ? await resolveSelf(tenantId, userId) : null
      const tz = await getTenantTimezone(tenantId)
      const patch: Record<string, unknown> = {
        status: "paid",
        paid_on: parsed.data.paidOn ?? todayKey(tz),
        paid_by_emp_id: self?.id ?? null,
      }
      if (parsed.data.channel !== undefined) patch.channel = parsed.data.channel
      // 付款時順手帶的金額：和現在的一樣就不動；不一樣＝改金額，規則同 PATCH（月表自動產生的列要寫原因）。
      const current = row.amount == null || row.amount === "" ? null : Number(row.amount)
      const payAmount = parsed.data.amount === undefined || (parsed.data.amount ?? null) === current ? undefined : parsed.data.amount
      const amountPatch = await amountChange(row, payAmount, parsed.data.overrideReason, self?.id ?? null)
      if (!amountPatch.ok) {
        res.status(amountPatch.status).json(amountPatch.body)
        return
      }
      Object.assign(patch, amountPatch.patch)

      const { data, error } = await supabaseAdmin
        .from("overtime_settlements")
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .eq("status", "draft")
        .select(await selectCols())
        .maybeSingle()
      if (error) throw new Error(`overtime-settlements (pay): ${error.message}`)
      if (!data) {
        res.status(409).json({ error: "settlement_paid" })
        return
      }
      if (amountPatch.audit) await auditAmount(tenantId, row, patch, self?.id ?? null, amountPatch.audit)
      const emps = await loadEmployees(tenantId, [row.employee_id])
      res.status(200).json({ settlement: serialize(data as unknown as SettlementRow, emps.get(row.employee_id)) })
    } catch (err) {
      if (err && typeof err === "object" && notMigrated(err as { code?: string }, res)) return
      next(err)
    }
  },
)
