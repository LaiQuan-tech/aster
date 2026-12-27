import crypto from "node:crypto"
import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin, requireFinance } from "../middleware/role.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { isFinanceRole, resolveSelf } from "../middleware/scope.js"
import { writeAuditLog } from "../services/audit.js"
import { catalogCode } from "../services/catalog-code.js"
import { columnsExist } from "../lib/schema-compat.js"
import { tripNotApprovedHint } from "../services/expense-binding.js"
import { summariseClaimsForSettlement } from "../services/payroll-claims.js"
import { assertPeriodOpen } from "../services/period-lock.js"
import { claimSchema, createExpenseClaim, periodIsSettled } from "../services/expense-claims.js"
import { withAttachmentCounts } from "../services/expense-attachment-counts.js"
import { withClaimLinks, type ClaimLinkRow } from "../services/expense-claim-links.js"
import { isVehicleExpense, matchVehicleExpense, type VehicleBookingLite } from "../services/expense-vehicle-match.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { localDateKey } from "../lib/tz.js"

/** 公務車預約 → 比對用輕量列（日期轉租戶當地）。 */
async function loadVehicleBookings(tenantId: string, employeeIds: string[]): Promise<VehicleBookingLite[]> {
  if (employeeIds.length === 0) return []
  const tz = await getTenantTimezone(tenantId)
  const { data, error } = await supabaseAdmin
    .from("vehicle_bookings")
    .select("id, employee_id, start_at, end_at, purpose, destination, status")
    .eq("tenant_id", tenantId)
    .in("employee_id", employeeIds)
  if (error) return []
  const bookings = (data ?? []).map((b) => ({
    id: b.id as string,
    employeeId: b.employee_id as string,
    startDate: localDateKey(b.start_at as string, tz),
    endDate: localDateKey(b.end_at as string, tz),
    purpose: (b.purpose as string | null) ?? null,
    destination: (b.destination as string | null) ?? null,
    status: b.status as string,
    tripKm: null as number | null,
  }))
  if (bookings.length > 0) {
    const { data: trips } = await supabaseAdmin
      .from("vehicle_trips")
      .select("booking_id, start_odometer, end_odometer")
      .eq("tenant_id", tenantId)
      .in("booking_id", bookings.map((b) => b.id))
    const kmByBooking = new Map<string, number>()
    for (const t of trips ?? []) {
      const km = Number(t.end_odometer ?? NaN) - Number(t.start_odometer ?? NaN)
      if (Number.isFinite(km) && km >= 0) kmByBooking.set(t.booking_id as string, km)
    }
    for (const b of bookings) b.tripKm = kmByBooking.get(b.id) ?? null
  }
  return bookings
}

export const expensesRouter = Router()

/** 憑證的私有 bucket。⚠️ 需先在 Supabase 建立（同 request-attachments）。 */
const RECEIPT_BUCKET = "expense-receipts"
const MAX_RECEIPT_BYTES = 5 * 1024 * 1024

const NATURES = ["reimbursement", "allowance"] as const
const dateRe = /^\d{4}-\d{2}-\d{2}$/
const periodRe = /^\d{4}-\d{2}$/

const categorySchema = z.object({
  id: z.string().uuid().optional(),
  /** Legacy clients may still provide code; new admin forms only send a label. */
  code: z.string().trim().min(1).max(40).optional(),
  name: z.string().trim().min(1).max(100),
  nature: z.enum(NATURES).optional(),
  requiresReceipt: z.boolean().optional(),
  crossCheckAttendance: z.boolean().optional(),
  requiresTripApproval: z.boolean().optional(),
  monthlyCap: z.number().nonnegative().optional(),
  active: z.boolean().optional(),
})

const claimPatchSchema = z.object({
  amount: z.number().positive().optional(),
  incurredOn: z.string().regex(dateRe).optional(),
  note: z.string().trim().max(250).optional(),
  status: z.enum(["cancelled", "rejected"]).optional(),
  statusReason: z.string().trim().min(1).max(250).optional(),
  /** 僅 HR：覆寫稅務性質（會進 audit_logs）。 */
  nature: z.enum(NATURES).optional(),
})

const receiptSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  contentType: z.string().trim().min(1).max(120),
  dataBase64: z.string().min(1),
})

const CLAIM_COLS =
  "id, tenant_id, employee_id, category_id, nature, amount, incurred_on, period, note, " +
  "status, status_reason, settlement_id, trip_request_id, advance_id, created_at, updated_at"

/**
 * Expense routes — 常態日常支出報銷（模組三第 1 條）。
 *
 * 客戶要的是「同仁線上勾選填報、月結一次性核銷、**不需逐筆事前審核**」。
 * 故本模組刻意沒有簽核鏈：單子送出即 `submitted`，月結時一次轉 `settled`。
 *
 * **省掉的是事前審核，不是憑證。** 稅上要主張「非所得的代墊費用」需要憑證，
 * 營所稅列費用也需要憑證，沒有憑證的給付國稅局傾向認定為薪資。
 * 月結時管理者核的是「這批有沒有問題」——`GET /expense-settlements/:period/review`
 * 就是讓那一次審得有意義的清單。
 */

/**
 * 管理端視角（W4，2026-09-23）：HR／平台管理員**＋會計**。業主決策 3 明訂會計
 * 可用報銷與預支，所以這裡不再只看 HR——名稱保留 `isHr` 會誤導，改叫 isFinance。
 * 清單集中在 middleware/scope.ts 的 FINANCE_ROLES。
 */
function isFinance(role?: string): boolean {
  return isFinanceRole(role)
}

// ── 類別目錄 ─────────────────────────────────────────────────────────

/** GET /expense-categories — 供填報畫面下拉；所有員工可讀。 */
expensesRouter.get(
  "/expense-categories",
  requireAuth,
  requireTenant,
  async (_req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const { data, error } = await supabaseAdmin
        .from("expense_categories")
        .select("id, code, name, nature, requires_receipt, cross_check_attendance, requires_trip_approval, monthly_cap, active")
        .eq("tenant_id", tenantId)
        .order("code", { ascending: true })
      if (error) {
        next(new Error(`GET /expense-categories: ${error.message}`))
        return
      }
      res.status(200).json({ categories: data ?? [] })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * PUT /expense-categories — HR 建立或更新一個類別；新選項的內部鍵由系統產生。
 *
 * `nature` 是本模組最關鍵的欄位：'reimbursement' 實報實銷（非所得、
 * 不計投保薪資、不進 gross）vs 'allowance' 定額補貼（屬薪資所得、
 * 應計入投保薪資、進 gross）。設錯等於漏報薪資所得 ＋ 高薪低報，
 * 故變更一律進 audit_logs。
 */
expensesRouter.put(
  "/expense-categories",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = categorySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, req.auth?.userId)
      const { data: before } = await supabaseAdmin
        .from("expense_categories")
        .select("id, nature, code")
        .eq("tenant_id", tenantId)
        .match(parsed.data.id ? { id: parsed.data.id } : { code: parsed.data.code ?? catalogCode(parsed.data.name) })
        .maybeSingle()

      if (parsed.data.id && !before) {
        res.status(404).json({ error: "not_found" })
        return
      }

      const row: Record<string, unknown> = {
        tenant_id: tenantId,
        code: before?.code ?? parsed.data.code ?? catalogCode(parsed.data.name),
        name: parsed.data.name,
      }
      if (parsed.data.nature !== undefined) row.nature = parsed.data.nature
      if (parsed.data.requiresReceipt !== undefined) row.requires_receipt = parsed.data.requiresReceipt
      if (parsed.data.crossCheckAttendance !== undefined)
        row.cross_check_attendance = parsed.data.crossCheckAttendance
      if (parsed.data.requiresTripApproval !== undefined)
        row.requires_trip_approval = parsed.data.requiresTripApproval
      if (parsed.data.monthlyCap !== undefined) row.monthly_cap = parsed.data.monthlyCap
      if (parsed.data.active !== undefined) row.active = parsed.data.active

      const write = before
        ? supabaseAdmin.from("expense_categories").update(row).eq("tenant_id", tenantId).eq("id", before.id)
        : supabaseAdmin.from("expense_categories").upsert(row, { onConflict: "tenant_id,code" })
      const { data, error } = await write.select("id, code, nature").single()
      if (error || !data) {
        next(new Error(`PUT /expense-categories: ${error?.message}`))
        return
      }

      await writeAuditLog({
        tenantId,
        tableName: "expense_categories",
        recordId: data.id as string,
        action: before ? "UPDATE" : "INSERT",
        oldRow: before ? { nature: before.nature } : undefined,
        newRow: { code: data.code, nature: data.nature },
        actorEmpId: self?.id,
        context: "PUT /expense-categories",
      })

      res.status(200).json({ category: data })
    } catch (err) {
      next(err)
    }
  },
)

// ── 單筆填報 ─────────────────────────────────────────────────────────

/**
 * GET /expenses/vehicle-match?date=YYYY-MM-DD — 手機填油資/停車費時自動帶出該日公務車申請
 * （日期、目的、目的地、里程），員工一鍵綁定；無紀錄回空清單（不擋送出，審核標待確認）。
 */
expensesRouter.get(
  "/expenses/vehicle-match",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const date = typeof req.query.date === "string" ? req.query.date : ""
    if (!dateRe.test(date)) {
      res.status(400).json({ error: "invalid_date" })
      return
    }
    try {
      const self = await resolveSelf(tenantId, req.auth?.userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }
      const bookings = await loadVehicleBookings(tenantId, [self.id])
      const matches = bookings.filter(
        (b) => b.status !== "cancelled" && b.status !== "rejected" && date >= b.startDate && date <= b.endDate,
      )
      res.status(200).json({ date, bookings: matches })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /expenses — 同仁填報一筆日常支出（無事前審核，送出即 submitted）。
 *
 * `nature` 由類別帶入並**凍結在單上**：類別的預設性質日後可能調整，
 * 但已送出的單必須保留當時的稅務認定，否則無從追溯。
 *
 * `period` 省略時由 `incurredOn` 推導。兩者刻意分開：上月的收據這月才交時，
 * 歸屬期是本月，但發生日仍是上月——發生日是「報銷 × 出勤交叉檢核」的比對鍵。
 * 該期已報銷月結鎖定 → 409 `period_settled`；該期已發薪鎖定（period_closes）→ 409 `period_closed`
 * （2026-10-11，兩道鎖並存；鎖的是**歸屬期** `period`，發生日在已結算月、歸屬期在本月的遲交單照常可以送）；
 * **例外：綁了預支（advanceId，含出差單自動綁定）的憑證**，
 * 它們走預支核銷、與歸屬期無關，改歸本月（本月也鎖了才 409）。
 *
 * 綁定（2026-10-11）：`advanceId`／`tripRequestId` 有帶就驗，見 claimSchema 的說明與
 * services/expense-binding.ts；定額補貼不能綁預支；回應附 `advanceId`（最後綁到哪筆預支，沒有＝null）。
 */
expensesRouter.post(
  "/expenses",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = claimSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, req.auth?.userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }
      // 主體搬到 services/expense-claims.ts（2026-11-05，公務車費用轉報銷共用），行為不變：
      // 代填偵測、類別、出差單／預支綁定、鎖期（PeriodClosedError 照舊 throw）、凍結 nature、insert。
      const result = await createExpenseClaim(tenantId, self, parsed.data)
      if (!result.ok) {
        res.status(result.status).json(result.body)
        return
      }
      // advanceId：這筆最後綁到哪筆預支（員工選的，或該趟出差的預支被自動綁上；沒有＝null）——
      // ESS 據此告訴員工「這筆隨預支核銷」還是「歸屬月結」。
      res.status(201).json({ id: result.id, period: result.period, nature: result.nature, advanceId: result.advanceId })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /expenses?period=&employeeId=&status=&scope= — 非財務角色一律鎖定本人。
 * `scope=mine`（ESS「我的報銷」用）：任何角色（含 HR／會計）都走「鎖定本人」那條路徑、
 * 忽略 employeeId；沒帶就是舊行為（財務角色全租戶、可帶 employeeId；後台靠這個）。
 */
expensesRouter.get(
  "/expenses",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const q = z
      .object({
        period: z.string().regex(periodRe).optional(),
        employeeId: z.string().uuid().optional(),
        status: z.string().trim().optional(),
        scope: z.enum(["mine"]).optional(),
      })
      .safeParse(req.query)
    if (!q.success) {
      res.status(400).json({ error: "invalid_query", details: q.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, req.auth?.userId)
      let query = supabaseAdmin.from("expense_claims").select(CLAIM_COLS).eq("tenant_id", tenantId)

      const financeView = isFinance(self?.role) && q.data.scope !== "mine"
      if (financeView) {
        if (q.data.employeeId) query = query.eq("employee_id", q.data.employeeId)
      } else {
        // 非 HR（或 scope=mine）：無論傳什麼 employeeId 都鎖定本人。
        query = query.eq("employee_id", self?.id ?? "00000000-0000-0000-0000-000000000000")
      }
      if (q.data.period) query = query.eq("period", q.data.period)
      if (q.data.status) query = query.eq("status", q.data.status)

      const { data, error } = await query.order("incurred_on", { ascending: false })
      if (error) {
        next(new Error(`GET /expenses: ${error.message}`))
        return
      }
      // 憑證數：對已過濾好的可見列做一次批次計數（services/expense-attachment-counts，無 N+1）。
      const claims = await withAttachmentCounts(tenantId, (data ?? []) as unknown as ClaimLinkRow[])
      // 後台明細才需要「綁哪張出差單、哪筆預支」的摘要；員工端照舊不帶。
      res.status(200).json({ claims: financeView ? await withClaimLinks(tenantId, claims) : claims })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * PATCH /expenses/:id — 修改或撤回自己尚未核銷的單；HR 可改任何人的，
 * 且只有 HR 能覆寫 `nature`（稅務性質，變更進 audit_logs）。
 * 已核銷（settled）的單一律不可改——那一期的錢已經結出去了；歸屬期已發薪鎖定 → 409 `period_closed`。
 * 綁的預支已核銷（settled）的單也一律不可改
 * （409 `advance_settled`）：核銷時的實支合計與差額已凍結，事後改金額或撤回會讓凍結的數字與憑證實況脫鉤。
 */
expensesRouter.patch(
  "/expenses/:id",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = req.params.id as string
    const parsed = claimPatchSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, req.auth?.userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }
      const { data: claim, error: loadErr } = await supabaseAdmin
        .from("expense_claims")
        .select("id, employee_id, status, nature, amount, advance_id, period")
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .maybeSingle()
      if (loadErr) {
        next(new Error(`PATCH /expenses/${id} (load): ${loadErr.message}`))
        return
      }
      if (!claim) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const hr = isFinance(self.role)
      if (!hr && claim.employee_id !== self.id) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      // 發薪鎖定：這筆的歸屬期已結算 → 409 period_closed（先於 already_settled：月份已鎖就以「已結算」回答）。
      await assertPeriodOpen(tenantId, claim.period as string)
      if (claim.status === "settled") {
        res.status(409).json({ error: "already_settled" })
        return
      }
      // 綁的預支已核銷 → 這筆也鎖了：核銷當下合計已凍結成 actual_total／balance（差額已結給員工或已從薪資扣），
      // 事後改金額或撤回，凍結的數字與憑證實況就脫鉤（改小＝公司多付了、改大＝員工吃虧），
      // 與月結後「已核銷的單一律不可改」同一個道理。
      if (claim.advance_id) {
        const { data: adv, error: advErr } = await supabaseAdmin
          .from("advances")
          .select("id, status")
          .eq("tenant_id", tenantId)
          .eq("id", claim.advance_id)
          .maybeSingle()
        if (advErr) {
          next(new Error(`PATCH /expenses/${id} (advance): ${advErr.message}`))
          return
        }
        if (adv?.status === "settled") {
          res.status(409).json({ error: "advance_settled" })
          return
        }
      }
      if (parsed.data.nature !== undefined && !hr) {
        res.status(403).json({ error: "hr_admin_required" })
        return
      }

      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
      if (parsed.data.amount !== undefined) patch.amount = parsed.data.amount
      if (parsed.data.incurredOn !== undefined) patch.incurred_on = parsed.data.incurredOn
      if (parsed.data.note !== undefined) patch.note = parsed.data.note
      if (parsed.data.status !== undefined) patch.status = parsed.data.status
      if (parsed.data.statusReason !== undefined) patch.status_reason = parsed.data.statusReason
      if (parsed.data.nature !== undefined) patch.nature = parsed.data.nature

      const { error } = await supabaseAdmin
        .from("expense_claims")
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("id", id)
      if (error) {
        next(new Error(`PATCH /expenses/${id}: ${error.message}`))
        return
      }

      if (parsed.data.nature !== undefined && parsed.data.nature !== claim.nature) {
        // 稅務性質被改＝這筆錢的課稅與投保歸屬改變，必須留痕。
        await writeAuditLog({
          tenantId,
          tableName: "expense_claims",
          recordId: id,
          action: "UPDATE",
          oldRow: { nature: claim.nature },
          newRow: { nature: parsed.data.nature },
          actorEmpId: self.id,
          context: "PATCH /expenses/:id (nature override)",
        })
      }

      res.status(200).json({ id })
    } catch (err) {
      next(err)
    }
  },
)

// ── 憑證 ─────────────────────────────────────────────────────────────

/**
 * POST /expenses/:id/attachments — 上傳憑證（發票／收據／悠遊卡明細）。
 * 本人或 HR 皆可；已核銷的單不可再加。
 */
expensesRouter.post(
  "/expenses/:id/attachments",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const claimId = req.params.id as string
    const parsed = receiptSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, req.auth?.userId)
      if (!self) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }
      const { data: claim, error: loadErr } = await supabaseAdmin
        .from("expense_claims")
        .select("id, employee_id, status")
        .eq("tenant_id", tenantId)
        .eq("id", claimId)
        .maybeSingle()
      if (loadErr) {
        next(new Error(`POST receipts (load): ${loadErr.message}`))
        return
      }
      if (!claim) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (!isFinance(self.role) && claim.employee_id !== self.id) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      if (claim.status === "settled") {
        res.status(409).json({ error: "already_settled" })
        return
      }

      let bytes: Buffer
      try {
        bytes = Buffer.from(parsed.data.dataBase64, "base64")
      } catch {
        res.status(400).json({ error: "invalid_base64" })
        return
      }
      if (bytes.length === 0 || bytes.length > MAX_RECEIPT_BYTES) {
        res.status(413).json({ error: "file_too_large", maxBytes: MAX_RECEIPT_BYTES })
        return
      }

      const ext = (parsed.data.fileName.match(/\.[A-Za-z0-9]{1,8}$/) ?? [""])[0]
      const path = `${tenantId}/${claimId}/${crypto.randomUUID()}${ext}`
      const { error: upErr } = await supabaseAdmin.storage
        .from(RECEIPT_BUCKET)
        .upload(path, bytes, { contentType: parsed.data.contentType })
      if (upErr) {
        next(new Error(`POST receipts (upload): ${upErr.message}`))
        return
      }

      const { data: row, error: insErr } = await supabaseAdmin
        .from("expense_claim_attachments")
        .insert({
          tenant_id: tenantId,
          claim_id: claimId,
          file_name: parsed.data.fileName,
          storage_path: path,
          size_bytes: bytes.length,
          content_type: parsed.data.contentType,
          content_hash: crypto.createHash("sha256").update(bytes).digest("hex"),
        })
        .select("id")
        .single()
      if (insErr || !row) {
        await supabaseAdmin.storage.from(RECEIPT_BUCKET).remove([path])
        next(new Error(`POST receipts (insert): ${insErr?.message}`))
        return
      }
      res.status(201).json({ id: row.id, sizeBytes: bytes.length })
    } catch (err) {
      next(err)
    }
  },
)

/** GET /expenses/:id/attachments — 憑證清單（含短效期 signed URL）。 */
expensesRouter.get(
  "/expenses/:id/attachments",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const claimId = req.params.id as string
    try {
      const self = await resolveSelf(tenantId, req.auth?.userId)
      const { data: claim } = await supabaseAdmin
        .from("expense_claims")
        .select("id, employee_id")
        .eq("tenant_id", tenantId)
        .eq("id", claimId)
        .maybeSingle()
      if (!claim) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (!isFinance(self?.role) && claim.employee_id !== self?.id) {
        res.status(403).json({ error: "forbidden" })
        return
      }

      const { data, error } = await supabaseAdmin
        .from("expense_claim_attachments")
        .select("id, file_name, storage_path, size_bytes, content_type, content_hash, created_at")
        .eq("tenant_id", tenantId)
        .eq("claim_id", claimId)
        .order("created_at", { ascending: true })
      if (error) {
        next(new Error(`GET receipts: ${error.message}`))
        return
      }
      const attachments = await Promise.all(
        (data ?? []).map(async (r) => {
          const { data: signed } = await supabaseAdmin.storage
            .from(RECEIPT_BUCKET)
            .createSignedUrl(r.storage_path as string, 3600)
          return {
            id: r.id,
            fileName: r.file_name,
            sizeBytes: r.size_bytes,
            contentType: r.content_type,
            contentHash: r.content_hash,
            url: signed?.signedUrl ?? null,
          }
        }),
      )
      res.status(200).json({ attachments })
    } catch (err) {
      next(err)
    }
  },
)

// ── 月結核銷 ─────────────────────────────────────────────────────────

/**
 * GET /expense-settlements/:period/review — **月結前的審視清單**（HR）。
 *
 * 客戶要「不需逐筆事前審核」——那一次月結審核才有意義的前提，是系統先把
 * 該看的挑出來。三類異常：
 *
 *   1. `missingReceipt` — 類別要求憑證卻沒附。沒有憑證的給付，
 *      國稅局傾向認定為薪資，這批不處理掉，核銷等於埋雷。
 *   2. `overCap` — 該員該類別本期合計超過月限額。不擋填報，只標示。
 *   3. `attendanceMismatch` — **報銷 × 出勤交叉檢核**。類別設了
 *      `cross_check_attendance`（夜間計程車這類）而報銷當日該員無加班紀錄。
 *      報銷單據在勞檢與訴訟中會被用來證明實際工時：出勤顯示 18:00 下班、
 *      同日卻有 23:30 的車資，兩份紀錄互相矛盾，而矛盾比單純漏記更難解釋。
 *      標出來讓 HR 決定是補工時還是退件。
 */
expensesRouter.get(
  "/expense-settlements/:period/review",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const period = req.params.period as string
    if (!periodRe.test(period)) {
      res.status(400).json({ error: "invalid_period" })
      return
    }
    try {
      const claimsQuery = (cols: string) =>
        supabaseAdmin.from("expense_claims").select(cols as "*").eq("tenant_id", tenantId).eq("period", period).eq("status", "submitted")
      let { data: claims, error } = await claimsQuery(
        "id, employee_id, category_id, nature, amount, incurred_on, status, advance_id, trip_request_id, note, project_id, vehicle_booking_id",
      )
      // migration 0215 未套用 → 降級舊欄位（專案/公務車比對自動略過綁定資訊）。
      if (error && /project_id|vehicle_booking_id/.test(error.message))
        ({ data: claims, error } = await claimsQuery(
          "id, employee_id, category_id, nature, amount, incurred_on, status, advance_id, trip_request_id, note",
        ))
      if (error) {
        next(new Error(`GET review (claims): ${error.message}`))
        return
      }
      const rows = claims ?? []
      if (rows.length === 0) {
        res.status(200).json({
          period,
          claimCount: 0,
          reimbursementTotal: 0,
          allowanceTotal: 0,
          advanceBoundCount: 0,
          advanceBoundTotal: 0,
          issues: { missingReceipt: [], overCap: [], attendanceMismatch: [], tripNotApproved: [], companyPaidTicket: [], vehicleMismatch: [] },
        })
        return
      }

      const { data: cats } = await supabaseAdmin
        .from("expense_categories")
        .select("id, code, name, requires_receipt, cross_check_attendance, monthly_cap")
        .eq("tenant_id", tenantId)
      const catById = new Map((cats ?? []).map((c) => [c.id as string, c]))

      // 1) 缺憑證
      const claimIds = rows.map((r) => r.id as string)
      const { data: atts } = await supabaseAdmin
        .from("expense_claim_attachments")
        .select("claim_id")
        .eq("tenant_id", tenantId)
        .in("claim_id", claimIds)
      const withReceipt = new Set((atts ?? []).map((a) => a.claim_id as string))
      const missingReceipt = rows
        .filter((r) => catById.get(r.category_id as string)?.requires_receipt !== false)
        .filter((r) => !withReceipt.has(r.id as string))
        .map((r) => ({ claimId: r.id, employeeId: r.employee_id, amount: Number(r.amount) }))

      // 2) 超月限額（以 員工 × 類別 合計）
      const totalsByEmpCat = new Map<string, number>()
      for (const r of rows) {
        const key = `${r.employee_id}|${r.category_id}`
        totalsByEmpCat.set(key, (totalsByEmpCat.get(key) ?? 0) + Number(r.amount))
      }
      const overCap: Array<Record<string, unknown>> = []
      for (const [key, total] of totalsByEmpCat) {
        const [employeeId, categoryId] = key.split("|")
        const cap = catById.get(categoryId)?.monthly_cap
        if (cap !== null && cap !== undefined && total > Number(cap)) {
          overCap.push({ employeeId, categoryId, total, cap: Number(cap) })
        }
      }

      // 3) 報銷 × 出勤交叉檢核（見端點說明）
      const crossRows = rows.filter(
        (r) => catById.get(r.category_id as string)?.cross_check_attendance === true,
      )
      const attendanceMismatch: Array<Record<string, unknown>> = []
      if (crossRows.length > 0) {
        const dates = Array.from(new Set(crossRows.map((r) => r.incurred_on as string)))
        const empIds = Array.from(new Set(crossRows.map((r) => r.employee_id as string)))
        const { data: days } = await supabaseAdmin
          .from("attendance_days")
          .select("employee_id, work_date, overtime_minutes")
          .eq("tenant_id", tenantId)
          .in("employee_id", empIds)
          .in("work_date", dates)
        const otByKey = new Map(
          (days ?? []).map((d) => [
            `${d.employee_id}|${d.work_date}`,
            Number(d.overtime_minutes ?? 0),
          ]),
        )
        for (const r of crossRows) {
          const key = `${r.employee_id}|${r.incurred_on}`
          const ot = otByKey.get(key)
          if (ot === undefined || ot <= 0) {
            attendanceMismatch.push({
              claimId: r.id,
              employeeId: r.employee_id,
              incurredOn: r.incurred_on,
              amount: Number(r.amount),
              overtimeMinutes: ot ?? null,
              hint:
                ot === undefined
                  ? "該日無出勤結算紀錄"
                  : "該日結算的加班時數為 0",
            })
          }
        }
      }

      // 4) 綁的出差單沒有核准（2026-10-16）：公出表單「自行墊付」當場填的報銷會綁上還在簽核的出差單，
      //    之後那張單若被駁回、撤回或仍在簽核，這裡標出來讓 HR 決定照付（費用本身不需事前審核）還是退件。
      const tripIds = Array.from(
        new Set(rows.map((r) => r.trip_request_id as string | null).filter((v): v is string => !!v)),
      )
      const tripNotApproved: Array<Record<string, unknown>> = []
      // 這趟的車票公司已代刷（migration 0223 的註記）→ 提醒核銷的人看一下是不是同一張票又報了一次。
      const companyPaidTicket: Array<Record<string, unknown>> = []
      if (tripIds.length > 0) {
        const { data: trips, error: tripErr } = await supabaseAdmin
          .from("leave_requests")
          .select((await columnsExist("leave_requests", "company_paid_ticket")) ? "id, status, deleted_at, company_paid_ticket" : "id, status, deleted_at")
          .eq("tenant_id", tenantId)
          .in("id", tripIds)
        if (tripErr) {
          next(new Error(`GET review (trips): ${tripErr.message}`))
          return
        }
        const tripById = new Map(
          ((trips ?? []) as unknown as Array<{ id: string; status: string; deleted_at?: string | null; company_paid_ticket?: string | null }>).map((t) => [t.id, t]),
        )
        for (const r of rows) {
          const tripId = r.trip_request_id as string | null
          if (!tripId) continue
          const ticket = tripById.get(tripId)?.company_paid_ticket
          if (ticket) companyPaidTicket.push({ claimId: r.id, employeeId: r.employee_id, incurredOn: r.incurred_on, amount: Number(r.amount), tripRequestId: tripId, ticket })
          const hint = tripNotApprovedHint(tripById.get(tripId))
          if (!hint) continue
          tripNotApproved.push({
            claimId: r.id,
            employeeId: r.employee_id,
            incurredOn: r.incurred_on,
            amount: Number(r.amount),
            tripRequestId: tripId,
            hint,
          })
        }
      }

      // 合計只算「真的會隨月薪給付」的憑證；綁了預支的走預支核銷，另列 advanceBound*
      // （claimCount 仍是這批全部憑證——它們同樣要在這次月結審視）。見 services/payroll-claims.ts。
      const { reimbursementTotal, allowanceTotal, advanceBoundCount, advanceBoundTotal } = summariseClaimsForSettlement(
        rows as unknown as Array<{ nature: string; amount: string | number; advance_id: string | null }>,
      )

      // 5) 油資/停車費 × 公務車申請比對（2026-12-27）：無對應紀錄、金額異常、專案未確認 → 待確認清單。
      const vehicleRows = rows.filter((r) =>
        isVehicleExpense(catById.get(r.category_id as string)?.name as string | undefined, r.note as string | null),
      )
      const vehicleMismatch: Array<Record<string, unknown>> = []
      if (vehicleRows.length > 0) {
        const bookings = await loadVehicleBookings(tenantId, [...new Set(vehicleRows.map((r) => r.employee_id as string))])
        const projIds = [...new Set(vehicleRows.map((r) => r.project_id as string | null).filter((v): v is string => !!v))]
        const projName = new Map<string, string>()
        if (projIds.length > 0) {
          const { data: projs } = await supabaseAdmin.from("projects").select("id, name").eq("tenant_id", tenantId).in("id", projIds)
          for (const pr of projs ?? []) projName.set(pr.id as string, pr.name as string)
        }
        for (const r of vehicleRows) {
          const m = matchVehicleExpense(
            {
              employeeId: r.employee_id as string,
              incurredOn: r.incurred_on as string,
              amount: Number(r.amount),
              categoryName: catById.get(r.category_id as string)?.name as string | undefined,
              note: r.note as string | null,
              projectName: r.project_id ? (projName.get(r.project_id as string) ?? null) : null,
              vehicleBookingId: (r.vehicle_booking_id as string | null) ?? null,
            },
            bookings,
          )
          if (m.status !== "matched" && m.status !== "not_vehicle")
            vehicleMismatch.push({
              claimId: r.id,
              employeeId: r.employee_id,
              incurredOn: r.incurred_on,
              amount: Number(r.amount),
              status: m.status,
              bookingId: m.booking?.id ?? null,
              tripKm: m.booking?.tripKm ?? null,
              hints: m.hints,
            })
        }
      }

      res.status(200).json({
        period,
        claimCount: rows.length,
        reimbursementTotal,
        allowanceTotal,
        advanceBoundCount,
        advanceBoundTotal,
        issues: { missingReceipt, overCap, attendanceMismatch, tripNotApproved, companyPaidTicket, vehicleMismatch },
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /expense-settlements/:period/settle — 管理者一次性核銷（HR）。
 *
 * 把該期所有 `submitted` 的單轉 `settled` 並掛上批次，該期即鎖定
 * （之後不得再增減，比照 payslips 的 finalized）。
 *
 * ⚠️ **順序**：報銷若隨薪資發放，本動作必須在 `POST /payroll/run` **之前**
 * 執行——核銷後才補的單不會進當期薪資。
 *
 * 兩個合計分開存，因為在薪資引擎走不同路徑：
 * reimbursement → `expenses`（不進 gross）；allowance → `allowances`（進 gross）。
 */
expensesRouter.post(
  "/expense-settlements/:period/settle",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const period = req.params.period as string
    if (!periodRe.test(period)) {
      res.status(400).json({ error: "invalid_period" })
      return
    }
    const note = typeof req.body?.note === "string" ? req.body.note.trim() : null

    try {
      // 發薪已鎖定的月份不能再核銷：核銷了也進不了已結算的薪資，錢會卡在 settled 出不來。
      await assertPeriodOpen(tenantId, period)
      if (await periodIsSettled(tenantId, period)) {
        res.status(409).json({ error: "already_settled", period })
        return
      }
      const self = await resolveSelf(tenantId, req.auth?.userId)

      const { data: claims, error } = await supabaseAdmin
        .from("expense_claims")
        .select("id, nature, amount, advance_id")
        .eq("tenant_id", tenantId)
        .eq("period", period)
        .eq("status", "submitted")
      if (error) {
        next(new Error(`POST settle (claims): ${error.message}`))
        return
      }
      const rows = claims ?? []
      // 存下來的兩個合計＝真的會隨月薪給付的部分（loadPayrollInputs 用同一個判準）；
      // 綁了預支的憑證走預支核銷，另記在稽核與回應的 advanceBound*，不混進這兩個合計。
      const { reimbursementTotal, allowanceTotal, advanceBoundCount, advanceBoundTotal } = summariseClaimsForSettlement(
        rows as unknown as Array<{ nature: string; amount: string | number; advance_id: string | null }>,
      )

      const { data: settlement, error: setErr } = await supabaseAdmin
        .from("expense_settlements")
        .upsert(
          {
            tenant_id: tenantId,
            period,
            status: "settled",
            reimbursement_total: reimbursementTotal,
            allowance_total: allowanceTotal,
            claim_count: rows.length,
            note,
            settled_by_emp_id: self?.id ?? null,
            settled_at: new Date().toISOString(),
          },
          { onConflict: "tenant_id,period" },
        )
        .select("id")
        .single()
      if (setErr || !settlement) {
        next(new Error(`POST settle (settlement): ${setErr?.message}`))
        return
      }

      if (rows.length > 0) {
        // 只核銷上面讀到、已計入合計的那批 id：讀取後新送出的單不能被順便核銷
        // （合計沒算它、批次 claim_count 也對不起來），留到下次處理／改歸屬期。
        const { error: upErr } = await supabaseAdmin
          .from("expense_claims")
          .update({
            status: "settled",
            settlement_id: settlement.id,
            updated_at: new Date().toISOString(),
          })
          .eq("tenant_id", tenantId)
          .in("id", rows.map((r) => r.id as string))
          .eq("status", "submitted")
        if (upErr) {
          next(new Error(`POST settle (claims update): ${upErr.message}`))
          return
        }
      }

      await writeAuditLog({
        tenantId,
        tableName: "expense_settlements",
        recordId: settlement.id as string,
        action: "UPDATE",
        newRow: {
          period,
          reimbursementTotal,
          allowanceTotal,
          claimCount: rows.length,
          advanceBoundCount,
          advanceBoundTotal,
        },
        actorEmpId: self?.id,
        context: "POST /expense-settlements/:period/settle",
      })

      res.status(200).json({
        period,
        settlementId: settlement.id,
        claimCount: rows.length,
        reimbursementTotal,
        allowanceTotal,
        advanceBoundCount,
        advanceBoundTotal,
      })
    } catch (err) {
      next(err)
    }
  },
)

/** GET /expense-settlements?period= — 核銷批次狀態。 */
expensesRouter.get(
  "/expense-settlements",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      let query = supabaseAdmin
        .from("expense_settlements")
        .select("id, period, status, reimbursement_total, allowance_total, claim_count, note, settled_at")
        .eq("tenant_id", tenantId)
      const period = typeof req.query.period === "string" ? req.query.period : null
      if (period) query = query.eq("period", period)
      const { data, error } = await query.order("period", { ascending: false })
      if (error) {
        next(new Error(`GET /expense-settlements: ${error.message}`))
        return
      }
      res.status(200).json({ settlements: data ?? [] })
    } catch (err) {
      next(err)
    }
  },
)

// ── 模組設定 ─────────────────────────────────────────────────────────

const settingsSchema = z.object({
  advanceThreshold: z.number().nonnegative().optional(),
  advanceOverdueDays: z.number().int().positive().optional(),
})

const DEFAULT_SETTINGS = { advanceThreshold: 5000, advanceOverdueDays: 30 }

/**
 * GET /expense-settings — 報銷模組的租戶級參數。
 *
 * 開放給所有員工讀取：ESS 端要用 `advanceThreshold` 顯示提示
 * （「此金額低於建議門檻，仍可申請」）。沒有設定列時回預設值，
 * 讓租戶不必先設定就能用。
 */
expensesRouter.get(
  "/expense-settings",
  requireAuth,
  requireTenant,
  async (_req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const { data, error } = await supabaseAdmin
        .from("expense_settings")
        .select("advance_threshold, advance_overdue_days")
        .eq("tenant_id", tenantId)
        .maybeSingle()
      if (error) {
        next(new Error(`GET /expense-settings: ${error.message}`))
        return
      }
      res.status(200).json({
        settings: {
          advanceThreshold: data
            ? Number(data.advance_threshold)
            : DEFAULT_SETTINGS.advanceThreshold,
          advanceOverdueDays: data
            ? Number(data.advance_overdue_days)
            : DEFAULT_SETTINGS.advanceOverdueDays,
        },
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * PUT /expense-settings — HR 調整門檻。
 *
 * **門檻是提示，不是閘門**（使用者裁示）：低於門檻的預支申請會被標示，
 * 但不擋——有人可能正當需要低於門檻的預支，由簽核者判斷。
 */
expensesRouter.put(
  "/expense-settings",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = settingsSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const self = await resolveSelf(tenantId, req.auth?.userId)
      const row: Record<string, unknown> = {
        tenant_id: tenantId,
        updated_at: new Date().toISOString(),
      }
      if (parsed.data.advanceThreshold !== undefined)
        row.advance_threshold = parsed.data.advanceThreshold
      if (parsed.data.advanceOverdueDays !== undefined)
        row.advance_overdue_days = parsed.data.advanceOverdueDays

      const { data, error } = await supabaseAdmin
        .from("expense_settings")
        .upsert(row, { onConflict: "tenant_id" })
        .select("advance_threshold, advance_overdue_days")
        .single()
      if (error || !data) {
        next(new Error(`PUT /expense-settings: ${error?.message}`))
        return
      }

      await writeAuditLog({
        tenantId,
        tableName: "expense_settings",
        action: "UPDATE",
        newRow: parsed.data,
        actorEmpId: self?.id,
        context: "PUT /expense-settings",
      })

      res.status(200).json({
        settings: {
          advanceThreshold: Number(data.advance_threshold),
          advanceOverdueDays: Number(data.advance_overdue_days),
        },
      })
    } catch (err) {
      next(err)
    }
  },
)
