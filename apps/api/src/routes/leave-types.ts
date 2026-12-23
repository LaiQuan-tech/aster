import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { STATUTORY_LEAVES, deductRateText, statutoryLeaveKindOf, type StatutoryLeaveKind } from "@hr/rules"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { catalogCode } from "../services/catalog-code.js"
import { leaveTypeColsWithKind, leaveTypesHaveDisabledAt, leaveTypesHaveStatutoryKind, statutoryKindOf } from "../services/menstrual-leave.js"
import {
  auditDeductRates,
  effectiveRate,
  planStatutoryPresets,
  possibleStatutoryMatches,
  worseThanStatutory,
  type ExistingLeaveTypeLike,
} from "../services/statutory-leave-presets.js"
import { ensureStatutoryLeaveTypes, forgetStatutorySync, tenantToday } from "../services/statutory-leave-sync.js"

export const leaveTypesRouter = Router()

// deductRate 0–1（DB numeric(3,2)）：null = 依 paid 推算（見 packages/db 的
// leave_types schema 註解），故顯式允許 null（清空覆寫、退回用 paid 推算）。
const deductRateSchema = z.number().min(0).max(1).nullable()

// 對應的法定假別（migration 0102、0150）：null＝沒有指定。HR 指定後，額度、超額處理與計薪都照那一種法定假別。
const STATUTORY_KINDS = STATUTORY_LEAVES.map((d) => d.kind) as [StatutoryLeaveKind, ...StatutoryLeaveKind[]]
const statutoryKindSchema = z.enum(STATUTORY_KINDS).nullable()

const createSchema = z.object({
  /** Kept optional for older API clients; new admin UI lets the server create it. */
  code: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, "name is required"),
  paid: z.boolean().optional(),
  special: z.boolean().optional(),
  deductRate: deductRateSchema.optional(),
  // B7：該假別是否要求附件（例如病假須附診所收據）；requests.ts 核准時已在檢查
  // leave_types.requires_attachment，這裡補上讓 HR 能經 API 設定它。
  requiresAttachment: z.boolean().optional(),
  statutoryKind: statutoryKindSchema.optional(),
})

// PATCH allows any subset; at least one field must be present.
const updateSchema = z
  .object({
    code: z.string().trim().min(1).optional(),
    name: z.string().trim().min(1).optional(),
    paid: z.boolean().optional(),
    special: z.boolean().optional(),
    deductRate: deductRateSchema.optional(),
    requiresAttachment: z.boolean().optional(),
    statutoryKind: statutoryKindSchema.optional(),
    /** 停用／恢復使用（法定假別不刪除）。 */
    disabled: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: "no fields to update" })

// GET query — optional ?special=true|false narrows to 特殊假別 (or ordinary leave).
const listQuerySchema = z.object({
  special: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  /** 後台假別管理頁才帶：連停用的一起回（多帶 disabledAt）。 */
  includeDisabled: z.enum(["true"]).optional(),
})

const SELECT_COLS = "id, tenant_id, code, name, paid, special, deduct_rate, requires_attachment, created_at"

/**
 * Leave-type routes are HR-admin-only and tenant-scoped. The tenant boundary is
 * the load-bearing guard: every query is forced to res.locals.tenantId (from the
 * JWT) so an HR admin can only ever touch their own tenant's leave types, even
 * though supabaseAdmin bypasses RLS.
 */

// GET /leave-types — list this tenant's leave types. Readable by any
// authenticated member of the tenant (employees need it to file leave
// requests); create/update/delete remain HR-admin-only below.
leaveTypesRouter.get(
  "/leave-types",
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
      await ensureStatutoryLeaveTypes(tenantId)
      const [hasKind, hasDisabled] = await Promise.all([leaveTypesHaveStatutoryKind(), leaveTypesHaveDisabledAt()])
      let query = supabaseAdmin
        .from("leave_types")
        .select(`${await leaveTypeColsWithKind(SELECT_COLS)}${hasDisabled ? ", disabled_at" : ""}`)
        .eq("tenant_id", tenantId)
      if (parsed.data.special !== undefined) query = query.eq("special", parsed.data.special)

      const { data, error } = await query.order("created_at", { ascending: true })

      if (error) {
        next(new Error(`GET /leave-types: ${error.message}`))
        return
      }
      // requires_attachment (DB) → requiresAttachment (API)，其餘欄位維持原樣。
      // statutory_kind (DB) → statutoryKind (API)；欄位未套時病假、生理假用代碼／名稱判斷。
      const rows = (data ?? []) as unknown as Array<Record<string, unknown>>
      const leaveTypes = rows
        .filter((row) => parsed.data.includeDisabled || !row.disabled_at)
        .map((row) => {
          const { requires_attachment, statutory_kind, disabled_at, ...rest } = row
          const statutoryKind = hasKind ? (statutory_kind ?? null) : statutoryKindOf(rest as { code?: string; name?: string })
          return {
            ...rest,
            requiresAttachment: requires_attachment === true,
            statutoryKind,
            ...(parsed.data.includeDisabled ? { disabledAt: disabled_at ?? null } : {}),
          }
        })
      res.status(200).json({ leaveTypes })
    } catch (err) {
      next(err)
    }
  },
)

// POST /leave-types — create a leave type under this tenant.
leaveTypesRouter.post(
  "/leave-types",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = createSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const row: Record<string, unknown> = {
        tenant_id: tenantId,
        code: parsed.data.code ?? catalogCode(parsed.data.name),
        name: parsed.data.name,
        paid: parsed.data.paid ?? true,
        special: parsed.data.special ?? false,
        deduct_rate: parsed.data.deductRate ?? null,
        requires_attachment: parsed.data.requiresAttachment ?? false,
      }
      // 欄位未套（migration 0102）時不寫，避免整筆新增失敗。
      if (parsed.data.statutoryKind !== undefined && (await leaveTypesHaveStatutoryKind())) row.statutory_kind = parsed.data.statutoryKind
      const problem = await statutoryRateProblem(tenantId, row)
      if (problem) {
        res.status(400).json(problem)
        return
      }
      const { data, error } = await supabaseAdmin
        .from("leave_types")
        .insert(row)
        .select("id")
        .single()

      if (error || !data) {
        // Unique (tenant_id, code) violation → 409.
        if (error?.code === "23505") {
          res.status(409).json({ error: "code_already_exists" })
          return
        }
        next(new Error(`POST /leave-types: ${error?.message}`))
        return
      }
      res.status(201).json({ id: data.id })
    } catch (err) {
      next(err)
    }
  },
)

// ─── 法定假別清單（唯讀；2026-12-24）──────────────────────────────────────────────
// 系統自動建立缺的法定假別（services/statutory-leave-sync.ts），這裡只回報每一項的法規內容、對應到公司哪個假別、
// 接下來的法規變更，以及公司設定比法定不利的項目（薪資已自動改用法定）。
leaveTypesRouter.get(
  "/leave-types/statutory-presets",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (_req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      await ensureStatutoryLeaveTypes(tenantId)
      const asOf = await tenantToday(tenantId)
      const cols = `${await leaveTypeColsWithKind("id, code, name, paid, deduct_rate")}${(await leaveTypesHaveDisabledAt()) ? ", disabled_at" : ""}`
      const { data, error } = await supabaseAdmin.from("leave_types").select(cols).eq("tenant_id", tenantId)
      if (error) throw new Error(`leave-types statutory presets (load): ${error.message}`)
      const existing = (data ?? []) as unknown as ExistingLeaveTypeLike[]
      res.status(200).json({
        asOf,
        items: planStatutoryPresets(existing, asOf),
        deductRateIssues: auditDeductRates(existing, asOf),
        possibleMatches: possibleStatutoryMatches(existing),
      })
    } catch (err) {
      next(err)
    }
  },
)

const DEDUCT_RATE_BELOW_STATUTORY = "deduct_rate_below_statutory"

/** 扣薪比例比法定不利 → 400 回應內容；沒有問題 → null。 */
async function statutoryRateProblem(
  tenantId: string,
  row: { code?: string | null; name?: string | null; statutory_kind?: string | null; paid?: boolean | null; deduct_rate?: string | number | null },
): Promise<Record<string, unknown> | null> {
  const worse = worseThanStatutory(row, await tenantToday(tenantId))
  if (!worse) return null
  return {
    error: DEDUCT_RATE_BELOW_STATUTORY,
    expected: worse.expected,
    law: worse.law,
    message: `「${row.name ?? ""}」依${worse.law}最多只能設「${deductRateText(worse.expected)}」（扣薪比例 ${worse.expected}），不能設得比法規不利；可以設得更優。`,
  }
}

// PATCH /leave-types/:id — update code/name/paid (this tenant only).
leaveTypesRouter.patch(
  "/leave-types/:id",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const { id } = req.params
    const parsed = updateSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    const patch: Record<string, unknown> = {}
    if (parsed.data.code !== undefined) patch.code = parsed.data.code
    if (parsed.data.name !== undefined) patch.name = parsed.data.name
    if (parsed.data.paid !== undefined) patch.paid = parsed.data.paid
    if (parsed.data.special !== undefined) patch.special = parsed.data.special
    if (parsed.data.deductRate !== undefined) patch.deduct_rate = parsed.data.deductRate
    if (parsed.data.requiresAttachment !== undefined) patch.requires_attachment = parsed.data.requiresAttachment

    try {
      if (parsed.data.statutoryKind !== undefined && (await leaveTypesHaveStatutoryKind())) patch.statutory_kind = parsed.data.statutoryKind
      if (parsed.data.disabled !== undefined) {
        if (!(await leaveTypesHaveDisabledAt())) {
          res.status(409).json(DISABLE_UNAVAILABLE)
          return
        }
        patch.disabled_at = parsed.data.disabled ? new Date().toISOString() : null
      }
    } catch (err) {
      next(err)
      return
    }
    if (Object.keys(patch).length === 0) {
      // 只帶 statutoryKind 而欄位尚未套用：沒有東西可寫。
      res.status(409).json({ error: "statutory_kind_unavailable" })
      return
    }

    try {
      // 改到給薪或「它是哪一種假」時，用改完的樣子比對法規。
      if (["paid", "deduct_rate", "code", "name", "statutory_kind"].some((k) => k in patch)) {
        const { data: cur, error: curErr } = await supabaseAdmin
          .from("leave_types")
          .select(await leaveTypeColsWithKind("code, name, paid, deduct_rate"))
          .eq("tenant_id", tenantId)
          .eq("id", id)
          .maybeSingle()
        if (curErr) throw new Error(`PATCH /leave-types/${id} (load): ${curErr.message}`)
        const current = cur as unknown as { code: string; name: string; paid: boolean | null; deduct_rate: string | number | null } | null
        const problem = current ? await statutoryRateProblem(tenantId, { ...current, ...patch }) : null
        // 只改名稱、代碼而給薪原封不動的舊資料不擋（薪資本來就會改用法定）。
        const rateTouched = current != null && effectiveRate({ ...current, ...patch }) !== effectiveRate(current)
        if (problem && rateTouched) {
          res.status(400).json(problem)
          return
        }
      }
      const { data, error } = await supabaseAdmin
        .from("leave_types")
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .select("id")
        .maybeSingle()

      if (error) {
        if (error.code === "23505") {
          res.status(409).json({ error: "code_already_exists" })
          return
        }
        // 0150 還沒套用：DB 只收 sick／menstrual。
        if (error.code === "23514") {
          res.status(409).json({ error: "statutory_kind_unavailable", message: "資料庫尚未更新，暫時不能指定這種法定假別" })
          return
        }
        next(new Error(`PATCH /leave-types/${id}: ${error.message}`))
        return
      }
      if (!data) {
        res.status(404).json({ error: "not_found" })
        return
      }
      forgetStatutorySync(tenantId)
      res.status(200).json({ id: data.id })
    } catch (err) {
      next(err)
    }
  },
)

const DISABLE_UNAVAILABLE = { error: "disable_unavailable", message: "資料庫尚未更新，暫時不能停用假別" }

// DELETE /leave-types/:id — 公司自訂假別直接刪除；法定假別改為停用（保留列，系統不會再自動建回來，可用 PATCH disabled=false 恢復）。
leaveTypesRouter.delete(
  "/leave-types/:id",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const { id } = req.params
    try {
      const { data: cur, error: curErr } = await supabaseAdmin
        .from("leave_types")
        .select(await leaveTypeColsWithKind("id, code, name"))
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .maybeSingle()
      if (curErr) throw new Error(`DELETE /leave-types/${id} (load): ${curErr.message}`)
      if (cur && statutoryLeaveKindOf(cur as unknown as { code: string; name: string })) {
        if (!(await leaveTypesHaveDisabledAt())) {
          res.status(409).json(DISABLE_UNAVAILABLE)
          return
        }
        const { error: disErr } = await supabaseAdmin
          .from("leave_types")
          .update({ disabled_at: new Date().toISOString() })
          .eq("tenant_id", tenantId)
          .eq("id", id)
        if (disErr) throw new Error(`DELETE /leave-types/${id} (disable): ${disErr.message}`)
        res.status(200).json({ id, disabled: true })
        return
      }
      const { data, error } = await supabaseAdmin
        .from("leave_types")
        .delete()
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .select("id")
        .maybeSingle()

      if (error) {
        next(new Error(`DELETE /leave-types/${id}: ${error.message}`))
        return
      }
      if (!data) {
        res.status(404).json({ error: "not_found" })
        return
      }
      forgetStatutorySync(tenantId)
      res.status(200).json({ id: data.id })
    } catch (err) {
      next(err)
    }
  },
)
