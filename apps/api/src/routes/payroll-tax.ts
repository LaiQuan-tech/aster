import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import {
  bonusSupplementaryPremium,
  salaryWithholdingFixedRate,
  nhiEmployeePremium,
} from "@hr/rules"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { insertSalaryAdjustments, type SalaryAdjustmentInput } from "../services/imports/writers.js"
import { resolveSelf } from "../middleware/scope.js"
import { writeAuditLog } from "../services/audit.js"
import { columnsExist, isMissingColumnError } from "../lib/schema-compat.js"
import {
  NHI_DEPENDENTS_OVERRIDE_MAX,
  NHI_DEPENDENTS_OVERRIDE_MIN,
  countNhiDependentsForPeriod,
  loadNhiDependentsOverrides,
  loadNhiPeriodImpacts,
  nhiDependentsHaveEnrollmentDates,
  resolveNhiDependents,
} from "../services/nhi-dependents-count.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { manualAmount } from "../lib/money-schema.js"
import { assertPeriodOpen } from "../services/period-lock.js"
import {
  NEI_STATUTORY_WARNING,
  neiCols,
  neiHasOverride,
  resolveNeiAmounts,
  toNeiView,
  type NeiRow,
} from "../services/non-employee-income.js"
import { todayKey } from "../lib/tz.js"

export const payrollTaxRouter = Router()

const dateRe = /^\d{4}-\d{2}-\d{2}$/

/** Minimal HR-only, tenant-scoped CRUD registrar for a payroll-tax resource. */
function hrCrud<C extends z.ZodTypeAny, U extends z.ZodTypeAny>(opts: {
  segment: string
  table: string
  cols: string
  create: C
  update: U
  toRow: (d: z.infer<C>) => Record<string, unknown>
  toPatch: (d: z.infer<U>) => Record<string, unknown>
  listFilters?: Record<string, string>
  mapListRow?: (row: Record<string, unknown>) => Record<string, unknown>
}) {
  const { segment, table, cols, create, update, toRow, toPatch } = opts
  payrollTaxRouter.get(`/${segment}`, requireAuth, requireTenant, requireHrAdmin, async (req, res, next) => {
    const tenantId = res.locals.tenantId as string
    try {
      let q = supabaseAdmin.from(table).select(cols).eq("tenant_id", tenantId)
      for (const [param, col] of Object.entries(opts.listFilters ?? {})) {
        const v = req.query[param]
        if (typeof v === "string" && v.length > 0) q = q.eq(col, v)
      }
      const { data, error } = await q.order("created_at", { ascending: false })
      if (error) return next(new Error(`GET /${segment}: ${error.message}`))
      const rows = opts.mapListRow
        ? (data ?? []).map((row) => opts.mapListRow?.(row as unknown as Record<string, unknown>) ?? row)
        : (data ?? [])
      res.status(200).json({ [segment]: rows })
    } catch (err) {
      next(err)
    }
  })
  payrollTaxRouter.post(`/${segment}`, requireAuth, requireTenant, requireHrAdmin, async (req, res, next) => {
    const tenantId = res.locals.tenantId as string
    const parsed = create.safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    try {
      const { data, error } = await supabaseAdmin
        .from(table)
        .insert({ tenant_id: tenantId, ...toRow(parsed.data) })
        .select("id")
        .single()
      if (error || !data) return next(new Error(`POST /${segment}: ${error?.message}`))
      res.status(201).json({ id: data.id })
    } catch (err) {
      next(err)
    }
  })
  payrollTaxRouter.patch(`/${segment}/:id`, requireAuth, requireTenant, requireHrAdmin, async (req, res, next) => {
    const tenantId = res.locals.tenantId as string
    const parsed = update.safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    const patch = toPatch(parsed.data)
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "no_fields_to_update" })
    try {
      const { data, error } = await supabaseAdmin
        .from(table)
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("id", req.params.id)
        .select("id")
        .maybeSingle()
      if (error) return next(new Error(`PATCH /${segment}: ${error.message}`))
      if (!data) return res.status(404).json({ error: "not_found" })
      res.status(200).json({ id: data.id })
    } catch (err) {
      next(err)
    }
  })
  payrollTaxRouter.delete(`/${segment}/:id`, requireAuth, requireTenant, requireHrAdmin, async (req, res, next) => {
    const tenantId = res.locals.tenantId as string
    try {
      const { data, error } = await supabaseAdmin
        .from(table)
        .delete()
        .eq("tenant_id", tenantId)
        .eq("id", req.params.id)
        .select("id")
        .maybeSingle()
      if (error) return next(new Error(`DELETE /${segment}: ${error.message}`))
      if (!data) return res.status(404).json({ error: "not_found" })
      res.status(200).json({ id: data.id })
    } catch (err) {
      next(err)
    }
  })
}

const optStr = z.string().trim().nullish()

/* ---- 健保眷屬 nhi-dependents（HR）＋ /my/nhi-dependents（員工自助，2026-12-27）----
 * 明細逐筆帶關係／加保日 enrolledFrom／退保日 enrolledTo（sql/0210）；薪資結算
 * （loadPayrollInputs）依薪資月份逐月計費：加保當月起計、退保當月免計（月底最後
 * 一日退保照計），試算與正式執行同一條路 → 新增眷屬後下一次結算自動計入健保自付額。
 * 已定案薪資單不追溯；草稿需重跑——回應帶 impacts（本月／上月狀態）給前端提示。
 * 異動稽核：DB audit_all trigger（sql/0041）記整列，這裡另寫語意稽核（操作者＋來源端點）。
 * sql/0210 未套用：清單照常（日期回 null、enrollmentDatesAvailable=false）；
 * 帶日期的寫入回 503，不默默吞掉日期；不帶日期的舊寫入照常。
 * 員工自助只動自己（resolveSelf 綁 employee_id，不收 body 的 employeeId）；
 * 若 HR 有填直接輸入人數（override），明細不會影響結算——回應 overrideActive 明示，
 * 前端要提醒員工洽 HR 清除直接輸入，明細才會連動。 */
const nhiDate = z.string().regex(dateRe).nullish()
const nhiDependentCreate = z.object({
  employeeId: z.string().uuid(),
  name: z.string().trim().min(1),
  relationship: optStr,
  idNumber: optStr,
  insured: z.boolean().optional(),
  enrolledFrom: nhiDate,
  enrolledTo: nhiDate,
  note: z.string().trim().max(200).nullish(),
})
const nhiDependentUpdate = z.object({
  name: z.string().trim().min(1).optional(),
  relationship: z.string().trim().nullable().optional(),
  idNumber: z.string().trim().nullable().optional(),
  insured: z.boolean().optional(),
  enrolledFrom: nhiDate,
  enrolledTo: nhiDate,
  note: z.string().trim().max(200).nullish(),
})
const nhiDependentSelfCreate = nhiDependentCreate.omit({ employeeId: true })

type NhiDependentRow = Record<string, unknown> & {
  id: string
  employee_id: string
  insured: boolean | null
  enrolled_from?: string | null
  enrolled_to?: string | null
}

const NHI_DEP_BASE_COLS = "id, tenant_id, employee_id, name, relationship, id_number, insured, created_at"
/** 眷屬備註欄（migration 0221）。 */
const nhiDependentsHaveNote = () => columnsExist("nhi_dependents", "note")
const nhiDepCols = async (withDates: boolean) =>
  [NHI_DEP_BASE_COLS, withDates ? "enrolled_from, enrolled_to" : null, (await nhiDependentsHaveNote()) ? "note" : null].filter(Boolean).join(", ")
const NHI_NOTE_UNAVAILABLE = {
  status: 503,
  body: { error: "nhi_note_unavailable", message: "眷屬備註欄位尚未套用（migration 0221），請先套用後再填備註" },
}
const withNullDates = (row: NhiDependentRow): NhiDependentRow => ({
  enrolled_from: null,
  enrolled_to: null,
  note: null,
  ...row,
})

/** 加保／退保日先後驗證；回錯誤字或 null。 */
function nhiEnrollmentError(from: string | null | undefined, to: string | null | undefined): string | null {
  if (from && to && to < from) return "退保日不可早於加保日"
  return null
}

async function nhiAudit(
  tenantId: string,
  actorEmpId: string | null,
  action: "INSERT" | "UPDATE" | "DELETE",
  recordId: string,
  oldRow: unknown,
  newRow: unknown,
  context: string,
) {
  await writeAuditLog({ tenantId, tableName: "nhi_dependents", recordId, action, oldRow, newRow, actorEmpId, context })
}

/** 存檔後提示＋目前計算採用口數（員工自助與 HR 共用回應形狀）。 */
async function nhiDependentView(tenantId: string, employeeId: string) {
  const currentPeriod = todayKey(await getTenantTimezone(tenantId)).slice(0, 7)
  const [impacts, overrides, withDates] = await Promise.all([
    loadNhiPeriodImpacts(tenantId, employeeId, currentPeriod),
    loadNhiDependentsOverrides(tenantId, [employeeId]),
    nhiDependentsHaveEnrollmentDates(),
  ])
  const { data } = await supabaseAdmin
    .from("nhi_dependents")
    .select(await nhiDepCols(withDates))
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .order("created_at", { ascending: false })
  const rows = ((data ?? []) as unknown as unknown as NhiDependentRow[]).map(withNullDates)
  const detailCount = countNhiDependentsForPeriod(rows, currentPeriod)
  const override = overrides.get(employeeId) ?? null
  const effective = resolveNhiDependents(override, detailCount)
  return {
    dependents: rows,
    currentPeriod,
    detailCount,
    override,
    overrideActive: override != null,
    effective,
    billable: Math.min(effective, 3),
    enrollmentDatesAvailable: withDates,
    noteAvailable: await nhiDependentsHaveNote(),
    impacts,
  }
}

async function createNhiDependent(
  tenantId: string,
  employeeId: string,
  d: z.infer<typeof nhiDependentSelfCreate>,
  actorEmpId: string | null,
  context: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const rangeError = nhiEnrollmentError(d.enrolledFrom, d.enrolledTo)
  if (rangeError) return { status: 400, body: { error: "invalid_enrollment_range", message: rangeError } }
  const withDates = await nhiDependentsHaveEnrollmentDates()
  if (!withDates && (d.enrolledFrom || d.enrolledTo)) {
    return {
      status: 503,
      body: { error: "nhi_enrollment_dates_unavailable", message: "加保／退保日欄位尚未套用（sql/0210），請先套用後再填日期" },
    }
  }
  const withNote = await nhiDependentsHaveNote()
  if (d.note && !withNote) return NHI_NOTE_UNAVAILABLE
  const row: Record<string, unknown> = {
    tenant_id: tenantId,
    employee_id: employeeId,
    name: d.name,
    relationship: d.relationship ?? null,
    id_number: d.idNumber ?? null,
    insured: d.insured ?? true,
    ...(withNote ? { note: d.note || null } : {}),
  }
  if (withDates) {
    row.enrolled_from = d.enrolledFrom ?? null
    row.enrolled_to = d.enrolledTo ?? null
  }
  const { data, error } = await supabaseAdmin.from("nhi_dependents").insert(row).select("id").single()
  if (error || !data) throw new Error(`POST nhi-dependents: ${error?.message}`)
  await nhiAudit(tenantId, actorEmpId, "INSERT", data.id, null, row, context)
  return { status: 201, body: { id: data.id, ...(await nhiDependentView(tenantId, employeeId)) } }
}

async function patchNhiDependent(
  tenantId: string,
  employeeId: string | null,
  id: string,
  d: z.infer<typeof nhiDependentUpdate>,
  actorEmpId: string | null,
  context: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const withDates = await nhiDependentsHaveEnrollmentDates()
  if (!withDates && (d.enrolledFrom !== undefined || d.enrolledTo !== undefined)) {
    return {
      status: 503,
      body: { error: "nhi_enrollment_dates_unavailable", message: "加保／退保日欄位尚未套用（sql/0210），請先套用後再填日期" },
    }
  }
  if (d.note !== undefined && !(await nhiDependentsHaveNote())) return NHI_NOTE_UNAVAILABLE
  let beforeQ = supabaseAdmin.from("nhi_dependents").select(await nhiDepCols(withDates)).eq("tenant_id", tenantId).eq("id", id)
  if (employeeId) beforeQ = beforeQ.eq("employee_id", employeeId)
  const { data: before, error: beforeErr } = await beforeQ.maybeSingle()
  if (beforeErr) throw new Error(`PATCH nhi-dependents (read): ${beforeErr.message}`)
  if (!before) return { status: 404, body: { error: "not_found" } }
  const beforeRow = withNullDates(before as unknown as NhiDependentRow)
  const nextFrom = d.enrolledFrom !== undefined ? d.enrolledFrom : (beforeRow.enrolled_from as string | null)
  const nextTo = d.enrolledTo !== undefined ? d.enrolledTo : (beforeRow.enrolled_to as string | null)
  const rangeError = nhiEnrollmentError(nextFrom, nextTo)
  if (rangeError) return { status: 400, body: { error: "invalid_enrollment_range", message: rangeError } }
  const patch: Record<string, unknown> = {}
  if (d.name !== undefined) patch.name = d.name
  if (d.relationship !== undefined) patch.relationship = d.relationship
  if (d.idNumber !== undefined) patch.id_number = d.idNumber
  if (d.insured !== undefined) patch.insured = d.insured
  if (withDates && d.enrolledFrom !== undefined) patch.enrolled_from = d.enrolledFrom
  if (withDates && d.enrolledTo !== undefined) patch.enrolled_to = d.enrolledTo
  if (d.note !== undefined) patch.note = d.note || null
  if (Object.keys(patch).length === 0) return { status: 400, body: { error: "no_fields_to_update" } }
  const { data, error } = await supabaseAdmin
    .from("nhi_dependents")
    .update(patch)
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .select("id")
    .maybeSingle()
  if (error) throw new Error(`PATCH nhi-dependents: ${error.message}`)
  if (!data) return { status: 404, body: { error: "not_found" } }
  await nhiAudit(tenantId, actorEmpId, "UPDATE", id, beforeRow, { ...beforeRow, ...patch }, context)
  return { status: 200, body: { id, ...(await nhiDependentView(tenantId, beforeRow.employee_id)) } }
}

async function deleteNhiDependent(
  tenantId: string,
  employeeId: string | null,
  id: string,
  actorEmpId: string | null,
  context: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const withDates = await nhiDependentsHaveEnrollmentDates()
  let beforeQ = supabaseAdmin.from("nhi_dependents").select(await nhiDepCols(withDates)).eq("tenant_id", tenantId).eq("id", id)
  if (employeeId) beforeQ = beforeQ.eq("employee_id", employeeId)
  const { data: before, error: beforeErr } = await beforeQ.maybeSingle()
  if (beforeErr) throw new Error(`DELETE nhi-dependents (read): ${beforeErr.message}`)
  if (!before) return { status: 404, body: { error: "not_found" } }
  const beforeRow = withNullDates(before as unknown as NhiDependentRow)
  const { data, error } = await supabaseAdmin
    .from("nhi_dependents")
    .delete()
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .select("id")
    .maybeSingle()
  if (error) throw new Error(`DELETE nhi-dependents: ${error.message}`)
  if (!data) return { status: 404, body: { error: "not_found" } }
  await nhiAudit(tenantId, actorEmpId, "DELETE", id, beforeRow, null, context)
  return { status: 200, body: { id, ...(await nhiDependentView(tenantId, beforeRow.employee_id)) } }
}

/* HR：清單／新增／修改／刪除（回應形狀與舊 hrCrud 相容：清單 { "nhi-dependents": [...] }、寫入 { id, ... }） */
payrollTaxRouter.get("/nhi-dependents", requireAuth, requireTenant, requireHrAdmin, async (req, res, next) => {
  const tenantId = res.locals.tenantId as string
  try {
    const withDates = await nhiDependentsHaveEnrollmentDates()
    let q = supabaseAdmin.from("nhi_dependents").select(await nhiDepCols(withDates)).eq("tenant_id", tenantId)
    const employeeId = req.query.employeeId
    if (typeof employeeId === "string" && employeeId.length > 0) q = q.eq("employee_id", employeeId)
    const { data, error } = await q.order("created_at", { ascending: false })
    if (error) return next(new Error(`GET /nhi-dependents: ${error.message}`))
    const rows = ((data ?? []) as unknown as unknown as NhiDependentRow[]).map(withNullDates)
    res.status(200).json({ "nhi-dependents": rows, enrollmentDatesAvailable: withDates, noteAvailable: await nhiDependentsHaveNote() })
  } catch (err) {
    next(err)
  }
})
payrollTaxRouter.post("/nhi-dependents", requireAuth, requireTenant, requireHrAdmin, async (req, res, next) => {
  const tenantId = res.locals.tenantId as string
  const parsed = nhiDependentCreate.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
  try {
    const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
    const { employeeId, ...rest } = parsed.data
    const out = await createNhiDependent(tenantId, employeeId, rest, self?.id ?? null, "POST /nhi-dependents — HR 新增健保眷屬")
    res.status(out.status).json(out.body)
  } catch (err) {
    next(err)
  }
})
payrollTaxRouter.patch("/nhi-dependents/:id", requireAuth, requireTenant, requireHrAdmin, async (req, res, next) => {
  const tenantId = res.locals.tenantId as string
  const parsed = nhiDependentUpdate.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
  try {
    const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
    const out = await patchNhiDependent(tenantId, null, String(req.params.id), parsed.data, self?.id ?? null, "PATCH /nhi-dependents/:id — HR 修改健保眷屬")
    res.status(out.status).json(out.body)
  } catch (err) {
    next(err)
  }
})
payrollTaxRouter.delete("/nhi-dependents/:id", requireAuth, requireTenant, requireHrAdmin, async (req, res, next) => {
  const tenantId = res.locals.tenantId as string
  try {
    const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
    const out = await deleteNhiDependent(tenantId, null, String(req.params.id), self?.id ?? null, "DELETE /nhi-dependents/:id — HR 刪除健保眷屬")
    res.status(out.status).json(out.body)
  } catch (err) {
    next(err)
  }
})

/* 員工自助：只看／只改自己的眷屬（ESS「我的資料」）。 */
async function selfEmployeeId(req: Request, res: Response): Promise<string | null> {
  const tenantId = res.locals.tenantId as string
  const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
  if (!self) {
    res.status(403).json({ error: "no_employee_record", message: "找不到你的員工資料，請洽人資" })
    return null
  }
  return self.id
}
payrollTaxRouter.get("/my/nhi-dependents", requireAuth, requireTenant, async (req, res, next) => {
  const tenantId = res.locals.tenantId as string
  try {
    const employeeId = await selfEmployeeId(req, res)
    if (!employeeId) return
    res.status(200).json(await nhiDependentView(tenantId, employeeId))
  } catch (err) {
    next(err)
  }
})
payrollTaxRouter.post("/my/nhi-dependents", requireAuth, requireTenant, async (req, res, next) => {
  const tenantId = res.locals.tenantId as string
  const parsed = nhiDependentSelfCreate.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
  try {
    const employeeId = await selfEmployeeId(req, res)
    if (!employeeId) return
    const out = await createNhiDependent(tenantId, employeeId, parsed.data, employeeId, "POST /my/nhi-dependents — 員工自助新增健保眷屬")
    res.status(out.status).json(out.body)
  } catch (err) {
    next(err)
  }
})
payrollTaxRouter.patch("/my/nhi-dependents/:id", requireAuth, requireTenant, async (req, res, next) => {
  const tenantId = res.locals.tenantId as string
  const parsed = nhiDependentUpdate.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
  try {
    const employeeId = await selfEmployeeId(req, res)
    if (!employeeId) return
    const out = await patchNhiDependent(tenantId, employeeId, String(req.params.id), parsed.data, employeeId, "PATCH /my/nhi-dependents/:id — 員工自助修改健保眷屬")
    res.status(out.status).json(out.body)
  } catch (err) {
    next(err)
  }
})
payrollTaxRouter.delete("/my/nhi-dependents/:id", requireAuth, requireTenant, async (req, res, next) => {
  const tenantId = res.locals.tenantId as string
  try {
    const employeeId = await selfEmployeeId(req, res)
    if (!employeeId) return
    const out = await deleteNhiDependent(tenantId, employeeId, String(req.params.id), employeeId, "DELETE /my/nhi-dependents/:id — 員工自助刪除健保眷屬")
    res.status(out.status).json(out.body)
  } catch (err) {
    next(err)
  }
})

/* ---- 健保眷屬人數「直接輸入」nhi-dependents-count（2026-11-17，migration 0108）----
 * GET  /nhi-dependents-count/:employeeId → { override, detailCount, effective, billable, available }
 * PUT  /nhi-dependents-count/:employeeId { count: 0–10 | null } → 寫 employees.nhi_dependents_override（null＝清除，回到明細筆數）；
 *      回應另帶 impacts：本月與上月（租戶時區）的 payslipStatus／sheetStatus，前端據以提示要不要重跑薪資
 * 權限同眷屬明細（requireHrAdmin）；PUT 寫 audit_logs。計算採用規則見 services/nhi-dependents-count.ts。 */
const NHI_BILLABLE_MAX = 3
const nhiCountBody = z.object({
  count: z
    .number()
    .int()
    .min(NHI_DEPENDENTS_OVERRIDE_MIN)
    .max(NHI_DEPENDENTS_OVERRIDE_MAX)
    .nullable(),
})

async function nhiCountView(tenantId: string, employeeId: string, override: number | null) {
  // 明細筆數＝本月（租戶時區）計費口數，與薪資結算同一判斷（加保／退保日，sql/0210）。
  const currentPeriod = todayKey(await getTenantTimezone(tenantId)).slice(0, 7)
  const withDates = await nhiDependentsHaveEnrollmentDates()
  const { data, error } = await supabaseAdmin
    .from("nhi_dependents")
    .select(withDates ? "insured, enrolled_from, enrolled_to" : "insured")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
  if (error) throw new Error(`nhi-dependents-count (detail): ${error.message}`)
  const detailCount = countNhiDependentsForPeriod(
    (data ?? []) as unknown as Array<{ insured: boolean | null; enrolled_from?: string | null; enrolled_to?: string | null }>,
    currentPeriod,
  )
  const effective = resolveNhiDependents(override, detailCount)
  return { override, detailCount, effective, billable: Math.min(effective, NHI_BILLABLE_MAX) }
}

payrollTaxRouter.get(
  "/nhi-dependents-count/:employeeId",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req, res, next) => {
    const tenantId = res.locals.tenantId as string
    const employeeId = String(req.params.employeeId)
    if (!z.string().uuid().safeParse(employeeId).success) return res.status(400).json({ error: "invalid_employee_id" })
    try {
      let available = true
      let override: number | null = null
      const { data, error } = await supabaseAdmin
        .from("employees")
        .select("id, nhi_dependents_override")
        .eq("tenant_id", tenantId)
        .eq("id", employeeId)
        .maybeSingle()
      if (error) {
        if (!isMissingColumnError(error)) return next(new Error(`GET /nhi-dependents-count: ${error.message}`))
        available = false
        const { data: emp, error: empErr } = await supabaseAdmin
          .from("employees")
          .select("id")
          .eq("tenant_id", tenantId)
          .eq("id", employeeId)
          .maybeSingle()
        if (empErr) return next(new Error(`GET /nhi-dependents-count: ${empErr.message}`))
        if (!emp) return res.status(404).json({ error: "not_found" })
      } else {
        if (!data) return res.status(404).json({ error: "not_found" })
        const raw = (data as { nhi_dependents_override: number | string | null }).nhi_dependents_override
        override = raw == null ? null : Number(raw)
      }
      res.status(200).json({ ...(await nhiCountView(tenantId, employeeId, override)), available })
    } catch (err) {
      next(err)
    }
  },
)

payrollTaxRouter.put(
  "/nhi-dependents-count/:employeeId",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req, res, next) => {
    const tenantId = res.locals.tenantId as string
    const employeeId = String(req.params.employeeId)
    if (!z.string().uuid().safeParse(employeeId).success) return res.status(400).json({ error: "invalid_employee_id" })
    const parsed = nhiCountBody.safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    const next_ = parsed.data.count
    try {
      const { data: before, error: beforeErr } = await supabaseAdmin
        .from("employees")
        .select("id, nhi_dependents_override")
        .eq("tenant_id", tenantId)
        .eq("id", employeeId)
        .maybeSingle()
      if (beforeErr) {
        if (isMissingColumnError(beforeErr)) {
          return res
            .status(503)
            .json({ error: "nhi_dependents_override_unavailable", message: "眷屬人數欄位尚未套用（migration 0108）" })
        }
        return next(new Error(`PUT /nhi-dependents-count (read): ${beforeErr.message}`))
      }
      if (!before) return res.status(404).json({ error: "not_found" })
      const rawBefore = (before as { nhi_dependents_override: number | string | null }).nhi_dependents_override
      const prev = rawBefore == null ? null : Number(rawBefore)

      const { data, error } = await supabaseAdmin
        .from("employees")
        .update({ nhi_dependents_override: next_ })
        .eq("tenant_id", tenantId)
        .eq("id", employeeId)
        .select("id")
        .maybeSingle()
      if (error) {
        if (isMissingColumnError(error)) {
          return res
            .status(503)
            .json({ error: "nhi_dependents_override_unavailable", message: "眷屬人數欄位尚未套用（migration 0108）" })
        }
        return next(new Error(`PUT /nhi-dependents-count: ${error.message}`))
      }
      if (!data) return res.status(404).json({ error: "not_found" })

      if (prev !== next_) {
        const userId = req.auth?.userId
        const self = userId ? await resolveSelf(tenantId, userId) : null
        await writeAuditLog({
          tenantId,
          tableName: "employees",
          recordId: employeeId,
          action: "UPDATE",
          oldRow: { nhi_dependents_override: prev },
          newRow: { nhi_dependents_override: next_ },
          actorEmpId: self?.id ?? null,
          context: "PUT /nhi-dependents-count/:employeeId — 健保眷屬人數直接輸入",
        })
      }
      // 存檔後提示：本月／上月已有薪資單（需重跑薪資才套用）或月表已核准（快照金額不變，跑薪資時套用）。
      const currentPeriod = todayKey(await getTenantTimezone(tenantId)).slice(0, 7)
      const impacts = await loadNhiPeriodImpacts(tenantId, employeeId, currentPeriod)
      res.status(200).json({ ...(await nhiCountView(tenantId, employeeId, next_)), available: true, impacts })
    } catch (err) {
      next(err)
    }
  },
)

/* ---- 所得稅扶養親屬 income-tax-dependents ---- */
hrCrud({
  segment: "income-tax-dependents",
  table: "income_tax_dependents",
  cols: "id, tenant_id, employee_id, name, relationship, id_number, birth_year, created_at",
  listFilters: { employeeId: "employee_id" },
  create: z.object({
    employeeId: z.string().uuid(),
    name: z.string().trim().min(1),
    relationship: optStr,
    idNumber: optStr,
    birthYear: z.number().int().optional(),
  }),
  update: z.object({
    name: z.string().trim().min(1).optional(),
    relationship: z.string().trim().nullable().optional(),
    birthYear: z.number().int().nullable().optional(),
  }),
  toRow: (d) => ({
    employee_id: d.employeeId,
    name: d.name,
    relationship: d.relationship ?? null,
    id_number: d.idNumber ?? null,
    birth_year: d.birthYear ?? null,
  }),
  toPatch: (d) => {
    const p: Record<string, unknown> = {}
    if (d.name !== undefined) p.name = d.name
    if (d.relationship !== undefined) p.relationship = d.relationship
    if (d.birthYear !== undefined) p.birth_year = d.birthYear
    return p
  },
  mapListRow: (row) => ({ ...row, support_status: "claimed" }),
})

/* ---- 批次調薪 salary-adjustments ---- */
hrCrud({
  segment: "salary-adjustments",
  table: "salary_adjustments",
  cols: "id, tenant_id, employee_id, effective_date, new_salary, reason, created_at",
  listFilters: { employeeId: "employee_id" },
  create: z.object({
    employeeId: z.string().uuid(),
    effectiveDate: z.string().regex(dateRe),
    newSalary: z.number().nonnegative(),
    reason: optStr,
  }),
  update: z.object({
    effectiveDate: z.string().regex(dateRe).optional(),
    newSalary: z.number().nonnegative().optional(),
    reason: z.string().trim().nullable().optional(),
  }),
  toRow: (d) => ({
    employee_id: d.employeeId,
    effective_date: d.effectiveDate,
    new_salary: d.newSalary,
    reason: d.reason ?? null,
  }),
  toPatch: (d) => {
    const p: Record<string, unknown> = {}
    if (d.effectiveDate !== undefined) p.effective_date = d.effectiveDate
    if (d.newSalary !== undefined) p.new_salary = d.newSalary
    if (d.reason !== undefined) p.reason = d.reason
    return p
  },
})

/**
 * POST /salary-adjustments/import — 批次調薪. Body { csv } with header
 * employeeId,effectiveDate,newSalary[,reason]. Per-line validated; valid rows
 * inserted, bad rows reported. HR-only.
 */
const importSchema = z.object({ csv: z.string().min(1) })
payrollTaxRouter.post(
  "/salary-adjustments/import",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = importSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const rowSchema = z.object({
      employeeId: z.string().uuid(),
      effectiveDate: z.string().regex(dateRe),
      newSalary: z.coerce.number().nonnegative(),
      reason: z.string().trim().optional(),
    })
    const lines = parsed.data.csv
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
    if (lines.length < 2) {
      res.status(400).json({ error: "no_valid_rows", errors: [{ line: 0, error: "need header + rows" }] })
      return
    }
    const headers = lines[0].split(",").map((h) => h.trim())
    const rows: SalaryAdjustmentInput[] = []
    const errors: { line: number; error: string }[] = []
    lines.slice(1).forEach((line, i) => {
      const cells = line.split(",")
      const raw: Record<string, string> = {}
      headers.forEach((h, col) => {
        const v = (cells[col] ?? "").trim()
        if (v) raw[h] = v
      })
      const r = rowSchema.safeParse(raw)
      if (!r.success) {
        errors.push({ line: i + 2, error: r.error.issues.map((x) => x.message).join("; ") })
        return
      }
      rows.push({
        employeeId: r.data.employeeId,
        effectiveDate: r.data.effectiveDate,
        newSalary: r.data.newSalary,
        reason: r.data.reason ?? null,
      })
    })
    if (rows.length === 0) {
      res.status(400).json({ error: "no_valid_rows", errors })
      return
    }
    try {
      // 寫入段在 services/imports/writers.ts（xlsx 匯入 POST /imports/salary-adjustments 共用）。
      const { ids } = await insertSalaryAdjustments(tenantId, rows, "POST /salary-adjustments/import")
      res.status(201).json({ count: ids.length, errors })
    } catch (err) {
      next(err)
    }
  },
)

/* ---- 非員工所得 non-employee-income ----
 * 扣繳稅額、補充保費由系統算，人資可以改（services/non-employee-income.ts；sql/0214）：
 *   GET   /non-employee-income        每列同時帶最終數字與系統數字（calculated_*）、扣繳率、手改原因
 *   POST  /non-employee-income        taxWithheld／supplementaryPremium 省略＝用系統算的；填了且不同＝手改（要附 overrideReason）
 *   PATCH /non-employee-income/:id    改內容與金額；taxWithheld／supplementaryPremium 傳 null＝還原成系統數字
 * 給付日所在月份已完成發薪（period-lock）就不能改。申報匯出讀最終數字。
 */
payrollTaxRouter.get(
  "/non-employee-income",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (_req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const { data, error } = await supabaseAdmin
        .from("non_employee_income")
        .select(await neiCols())
        .eq("tenant_id", tenantId)
        .order("created_at", { ascending: false })
      if (error) return next(new Error(`GET /non-employee-income: ${error.message}`))
      res.status(200).json({
        "non-employee-income": ((data ?? []) as unknown as NeiRow[]).map(toNeiView),
        /** 可以修改、可以手改扣繳與補充保費（sql/0214 已套用）。 */
        editable: await neiHasOverride(),
      })
    } catch (err) {
      next(err)
    }
  },
)

const neiMoney = manualAmount()
/** 扣繳稅額、補充保費：整數元。 */
const neiWholeMoney = manualAmount({ integer: true })
const neiSchema = z.object({
  payeeName: z.string().trim().min(1),
  idNumber: optStr,
  incomeType: optStr,
  amount: neiMoney,
  withholdRate: z.number().min(0).max(1).optional(),
  taxWithheld: neiWholeMoney.nullish(),
  supplementaryPremium: neiWholeMoney.nullish(),
  overrideReason: z.string().trim().max(300).nullish(),
  payDate: z.string().regex(dateRe).nullish(),
  note: optStr,
})
const neiPatchSchema = neiSchema.partial().refine((b) => Object.values(b).some((v) => v !== undefined), "至少要有一個欄位")
const NEI_MIGRATION_MESSAGE = "修改非員工所得、手動改扣繳稅額與補充保費尚未啟用（資料庫更新 0214 未套用）"

payrollTaxRouter.post(
  "/non-employee-income",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = neiSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const d = parsed.data
    try {
      // 系統算：扣繳＝金額 × 扣繳率（預設 0）；補充保費＝單筆達門檻（NT$20,000）才計。人資填的數字不同＝手改。
      const amounts = resolveNeiAmounts(null, { ...d, withholdRate: d.withholdRate ?? 0, taxWithheld: d.taxWithheld ?? undefined, supplementaryPremium: d.supplementaryPremium ?? undefined })
      if (!amounts.ok) {
        res.status(400).json({ error: amounts.error, message: amounts.message })
        return
      }
      const split = await neiHasOverride()
      if (amounts.overridden && !split) {
        res.status(409).json({ error: "migration_required", message: NEI_MIGRATION_MESSAGE })
        return
      }
      const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
      const { data, error } = await supabaseAdmin
        .from("non_employee_income")
        .insert({
          tenant_id: tenantId,
          payee_name: d.payeeName,
          id_number: d.idNumber ?? null,
          income_type: d.incomeType ?? null,
          amount: d.amount,
          tax_withheld: amounts.tax,
          supplementary_premium: amounts.premium,
          pay_date: d.payDate ?? null,
          note: d.note ?? null,
          ...(split
            ? {
                calculated_tax_withheld: amounts.calcTax,
                calculated_supplementary_premium: amounts.calcPremium,
                withhold_rate: amounts.rate,
                override_reason: amounts.reason,
                ...(amounts.overridden ? { overridden_by_emp_id: self?.id ?? null, overridden_at: new Date().toISOString() } : {}),
              }
            : {}),
        })
        .select("id")
        .single()
      if (error || !data) {
        next(new Error(`POST /non-employee-income: ${error?.message}`))
        return
      }
      res.status(201).json({
        id: data.id,
        taxWithheld: amounts.tax,
        supplementaryPremium: amounts.premium,
        calculatedTaxWithheld: amounts.calcTax,
        calculatedSupplementaryPremium: amounts.calcPremium,
        warnings: amounts.overridden ? [NEI_STATUTORY_WARNING] : [],
      })
    } catch (err) {
      next(err)
    }
  },
)

payrollTaxRouter.patch(
  "/non-employee-income/:id",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = z.string().uuid().safeParse(req.params.id)
    const parsed = neiPatchSchema.safeParse(req.body)
    if (!id.success || !parsed.success) {
      res.status(400).json({ error: "invalid_body", ...(parsed.success ? {} : { details: parsed.error.flatten() }) })
      return
    }
    const d = parsed.data
    try {
      if (!(await neiHasOverride())) {
        res.status(409).json({ error: "migration_required", message: NEI_MIGRATION_MESSAGE })
        return
      }
      const { data: found, error: readErr } = await supabaseAdmin
        .from("non_employee_income")
        .select(await neiCols())
        .eq("tenant_id", tenantId)
        .eq("id", id.data)
        .maybeSingle()
      if (readErr) throw new Error(`PATCH /non-employee-income (read): ${readErr.message}`)
      const row = found as unknown as NeiRow | null
      if (!row) {
        res.status(404).json({ error: "not_found", message: "找不到這筆非員工所得，請重新整理" })
        return
      }
      const amounts = resolveNeiAmounts(row, d)
      if (!amounts.ok) {
        res.status(400).json({ error: amounts.error, message: amounts.message })
        return
      }
      // 給付日所在月份已完成發薪就鎖住：原本的月份、改到的月份都要是開放的。
      const payDate = d.payDate === undefined ? row.pay_date : d.payDate
      const months = [row.pay_date, payDate].filter((v): v is string => !!v)
      if (months.length > 0) await assertPeriodOpen(tenantId, months)

      const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
      const now = new Date().toISOString()
      const wasOverridden = !!row.override_reason
      const patch: Record<string, unknown> = {
        ...(d.payeeName !== undefined ? { payee_name: d.payeeName } : {}),
        ...(d.idNumber !== undefined ? { id_number: d.idNumber ?? null } : {}),
        ...(d.incomeType !== undefined ? { income_type: d.incomeType ?? null } : {}),
        ...(d.payDate !== undefined ? { pay_date: d.payDate ?? null } : {}),
        ...(d.note !== undefined ? { note: d.note ?? null } : {}),
        amount: amounts.amount,
        tax_withheld: amounts.tax,
        supplementary_premium: amounts.premium,
        calculated_tax_withheld: amounts.calcTax,
        calculated_supplementary_premium: amounts.calcPremium,
        withhold_rate: amounts.rate,
        override_reason: amounts.reason,
        ...(amounts.overridden || wasOverridden ? { overridden_by_emp_id: self?.id ?? null, overridden_at: now } : {}),
        updated_at: now,
      }
      const { data: saved, error } = await supabaseAdmin
        .from("non_employee_income")
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("id", id.data)
        .select(await neiCols())
        .maybeSingle()
      if (error) throw new Error(`PATCH /non-employee-income: ${error.message}`)
      if (!saved) {
        res.status(404).json({ error: "not_found", message: "找不到這筆非員工所得，請重新整理" })
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "non_employee_income",
        recordId: id.data,
        action: "UPDATE",
        oldRow: { amount: row.amount, tax_withheld: row.tax_withheld, supplementary_premium: row.supplementary_premium, pay_date: row.pay_date, override_reason: row.override_reason ?? null },
        newRow: { amount: amounts.amount, tax_withheld: amounts.tax, supplementary_premium: amounts.premium, calculated_tax_withheld: amounts.calcTax, calculated_supplementary_premium: amounts.calcPremium, pay_date: payDate, override_reason: amounts.reason },
        actorEmpId: self?.id ?? null,
        context: amounts.overridden ? "PATCH /non-employee-income — 人工修改扣繳稅額／補充保費" : wasOverridden ? "PATCH /non-employee-income — 還原成系統算的數字" : "PATCH /non-employee-income — 修改非員工所得",
      })
      res.status(200).json({ "non-employee-income": toNeiView(saved as unknown as NeiRow), warnings: amounts.overridden ? [NEI_STATUTORY_WARNING] : [] })
    } catch (err) {
      next(err)
    }
  },
)

/* ---- 計算端點（薄包裝 @hr/rules，HR-only）---- */
payrollTaxRouter.post(
  "/payroll/tax/compute",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  (req: Request, res: Response) => {
    const schema = z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("bonus_premium"),
        monthlyInsuredSalary: z.number().nonnegative(),
        cumulativeBonusBefore: z.number().nonnegative().default(0),
        thisBonus: z.number(),
        rate: z.number().optional(),
      }),
      z.object({
        kind: z.literal("nhi_premium"),
        insuredSalary: z.number().nonnegative(),
        dependents: z.number().int().nonnegative().default(0),
        rate: z.number(),
        employeeShareRatio: z.number(),
      }),
      z.object({
        kind: z.literal("withholding"),
        monthlyPayment: z.number().nonnegative(),
        rate: z.number().optional(),
        threshold: z.number().optional(),
      }),
    ])
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const d = parsed.data
    if (d.kind === "bonus_premium") {
      res.status(200).json({
        premium: bonusSupplementaryPremium(d.monthlyInsuredSalary, d.cumulativeBonusBefore, d.thisBonus, d.rate),
      })
      return
    }
    if (d.kind === "nhi_premium") {
      res.status(200).json({
        premium: nhiEmployeePremium(d.insuredSalary, d.dependents, d.rate, d.employeeShareRatio),
      })
      return
    }
    res.status(200).json({
      withholding: salaryWithholdingFixedRate(d.monthlyPayment, { rate: d.rate, threshold: d.threshold }),
    })
  },
)

/**
 * GET /tax-filing/export?type=withholding|supplementary — 申報作業 CSV 匯出.
 * withholding: 非員工所得扣繳明細 (payee/id/type/amount/tax_withheld/pay_date).
 * supplementary: 補充保費明細 (payee/type/amount/supplementary_premium/pay_date).
 * HR-only; returns text/csv with a BOM so Excel opens UTF-8 correctly.
 */
payrollTaxRouter.get(
  "/tax-filing/export",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const type = req.query.type
    if (type !== "withholding" && type !== "supplementary") {
      res.status(400).json({ error: "type must be withholding|supplementary" })
      return
    }
    try {
      const { data, error } = await supabaseAdmin
        .from("non_employee_income")
        .select("payee_name, id_number, income_type, amount, tax_withheld, supplementary_premium, pay_date")
        .eq("tenant_id", tenantId)
        .order("pay_date", { ascending: true })
      if (error) {
        next(new Error(`GET /tax-filing/export: ${error.message}`))
        return
      }
      const rows = data ?? []
      const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`
      let csv: string
      if (type === "withholding") {
        csv =
          "受款人,身分證字號,所得類別,給付金額,扣繳稅額,給付日期\n" +
          rows
            .map((r) =>
              [r.payee_name, r.id_number, r.income_type, r.amount, r.tax_withheld, r.pay_date].map(esc).join(","),
            )
            .join("\n")
      } else {
        csv =
          "受款人,所得類別,給付金額,補充保費,給付日期\n" +
          rows
            .filter((r) => Number(r.supplementary_premium) > 0)
            .map((r) =>
              [r.payee_name, r.income_type, r.amount, r.supplementary_premium, r.pay_date].map(esc).join(","),
            )
            .join("\n")
      }
      res
        .status(200)
        .type("text/csv; charset=utf-8")
        .attachment(`tax-filing-${type}.csv`)
        .send("﻿" + csv)
    } catch (err) {
      next(err)
    }
  },
)
