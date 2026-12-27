import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { isMailConfigured } from "../lib/resend.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { annualPayrollWorkbookBuffer } from "../lib/xlsx/payroll-annual.js"
import { requireAuth } from "../middleware/auth.js"
import { requireHrAdmin } from "../middleware/role.js"
import { resolveSelf } from "../middleware/scope.js"
import { requireTenant } from "../middleware/tenant.js"
import { writeAuditLog } from "../services/audit.js"
import {
  PAYMENTS_MIGRATION_BODY,
  PAYMENT_COLS,
  PAYMENT_METHODS,
  amountOf,
  buildAnnualReport,
  loadPeriodPayments,
  loadPeriodPayslips,
  payrollPaymentsReady,
  periodPaymentView,
  planConfirm,
  type PaymentRow,
} from "../services/payroll-payments.js"
import { autoEmailEnabled, autoEmailPayslips } from "../services/payslip-mail.js"

/**
 * 發薪紀錄（I-9／I-10，2026-12-27；migration 0219）。全部限 HR／平台管理員，與薪資執行同一條線。
 *   GET   /payroll-payments?period=YYYY-MM      該月每人實發／已付／未付與逐筆紀錄
 *   POST  /payroll-payments/confirm             發放確認：批次記錄 → 依設定自動寄薪資條（寄送失敗不影響紀錄）
 *   PATCH /payroll-payments/:id                 改發薪日／方式／備註（金額錯了請作廢重記）
 *   POST  /payroll-payments/:id/void            作廢（保留紀錄與原因）
 *   GET   /payroll-payments/annual?year=        全年加總（畫面）；/payroll-payments/annual.xlsx 匯出
 * 不動薪資單與月結鎖定：只讀已定案的薪資單。
 */
export const payrollPaymentsRouter = Router()

const periodSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "period must be YYYY-MM")
const dateSchema = z.string().refine((s) => {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null
  return d !== null && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}, "須為 YYYY-MM-DD 的有效日期")
const methodSchema = z.enum(PAYMENT_METHODS)
const noteSchema = z.string().trim().max(500)

const confirmSchema = z.object({
  period: periodSchema,
  paidOn: dateSchema,
  entries: z.array(z.object({ employeeId: z.string().uuid(), method: methodSchema, amount: z.number().positive().max(1e9).optional() })).min(1).max(1000),
  note: noteSchema.optional(),
  /** 省略＝照租戶設定（預設寄）；補登以前月份時前端會帶 false。 */
  sendEmail: z.boolean().optional(),
}).refine((b) => new Set(b.entries.map((e) => `${e.employeeId}|${e.method}`)).size === b.entries.length, "同一人同一種方式只能有一筆")
const patchSchema = z.object({ paidOn: dateSchema.optional(), method: methodSchema.optional(), note: noteSchema.nullable().optional() })
  .refine((b) => Object.values(b).some((v) => v !== undefined), "至少要有一個欄位")
const voidSchema = z.object({ reason: z.string().trim().min(1).max(250) })
const yearSchema = z.coerce.number().int().min(2000).max(2999)

const guards = [requireAuth, requireTenant, requireHrAdmin] as const
type Handler = (req: Request, res: Response, tenantId: string) => Promise<void>
const handle = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res, res.locals.tenantId as string).catch(next)
}
const badRequest = (res: Response, error: z.ZodError) => { res.status(400).json({ error: "invalid_body", details: error.flatten() }) }

async function selfId(tenantId: string, req: Request): Promise<string | null> {
  return req.auth?.userId ? ((await resolveSelf(tenantId, req.auth.userId))?.id ?? null) : null
}

payrollPaymentsRouter.get("/payroll-payments", ...guards, handle(async (req, res, tenantId) => {
  const period = periodSchema.safeParse(req.query.period)
  if (!period.success) return badRequest(res, period.error)
  const { data: features, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`GET /payroll-payments (features): ${error.message}`)
  const settings = { autoEmail: autoEmailEnabled(features?.features), mailConfigured: isMailConfigured() }
  if (!(await payrollPaymentsReady())) {
    res.status(200).json({ available: false, period: period.data, ...settings, employees: [] })
    return
  }
  res.status(200).json({ available: true, period: period.data, ...settings, employees: await periodPaymentView(tenantId, period.data) })
}))

payrollPaymentsRouter.post("/payroll-payments/confirm", ...guards, handle(async (req, res, tenantId) => {
  const parsed = confirmSchema.safeParse(req.body ?? {})
  if (!parsed.success) return badRequest(res, parsed.error)
  if (!(await payrollPaymentsReady())) {
    res.status(409).json(PAYMENTS_MIGRATION_BODY)
    return
  }
  const { period, paidOn, entries, note, sendEmail } = parsed.data
  const [payslips, existing, actor, features] = await Promise.all([
    loadPeriodPayslips(tenantId, period),
    loadPeriodPayments(tenantId, period),
    selfId(tenantId, req),
    readTenantFeatures(tenantId),
  ])
  const plan = planConfirm(entries, payslips, existing)
  if (plan.inserts.length > 0) {
    // 一次寫入：要嘛全部成立、要嘛全部不成立，不會只記到一半。
    const { error } = await supabaseAdmin.from("payroll_payments").insert(plan.inserts.map((p) => ({
      tenant_id: tenantId,
      employee_id: p.employeeId,
      period,
      payslip_id: p.payslipId,
      paid_on: paidOn,
      method: p.method,
      amount: p.amount,
      note: note || null,
      created_by_emp_id: actor,
    })))
    if (error?.code === "23505") {
      res.status(409).json({ error: "duplicate_payment", message: "同一天已有相同方式的發薪紀錄，這次沒有寫入；請重新整理後再確認" })
      return
    }
    if (error) throw new Error(`POST /payroll-payments/confirm: ${error.message}`)
  }

  // 付款紀錄已成立，之後的寄送只回報結果、不丟錯。
  const recorded = [...new Set(plan.inserts.map((p) => p.employeeId))]
  const email = await autoEmailPayslips(tenantId, period, recorded, sendEmail ?? autoEmailEnabled(features.data?.features))
  await writeAuditLog({
    tenantId,
    tableName: "payroll_payments",
    action: "INSERT",
    newRow: { period, paidOn, recorded: plan.inserts.length, skipped: plan.skipped.length, email: { status: email.status, sent: email.sent, failed: email.skipped.length } },
    actorEmpId: actor,
    context: "POST /payroll-payments/confirm — 發放確認",
  })
  res.status(200).json({ period, paidOn, recorded: plan.inserts.length, skipped: plan.skipped, email })
}))

/** 還有效的一筆；查無或已作廢回 null。 */
async function loadPayment(tenantId: string, id: string): Promise<PaymentRow | null> {
  if (!z.string().uuid().safeParse(id).success) return null
  const { data, error } = await supabaseAdmin.from("payroll_payments").select(PAYMENT_COLS).eq("tenant_id", tenantId).eq("id", id).is("voided_at", null).maybeSingle()
  if (error) throw new Error(`payroll-payments load: ${error.message}`)
  return data as unknown as PaymentRow | null
}

/** 改一筆有效紀錄；回 false＝已回應過錯誤。 */
async function updatePayment(res: Response, tenantId: string, id: string, patch: Record<string, unknown>): Promise<boolean> {
  if (!(await payrollPaymentsReady())) {
    res.status(409).json(PAYMENTS_MIGRATION_BODY)
    return false
  }
  if (!(await loadPayment(tenantId, id))) {
    res.status(404).json({ error: "not_found" })
    return false
  }
  const { error } = await supabaseAdmin.from("payroll_payments")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("tenant_id", tenantId).eq("id", id).is("voided_at", null)
  if (error?.code === "23505") {
    res.status(409).json({ error: "duplicate_payment", message: "同一天已有相同方式的發薪紀錄" })
    return false
  }
  if (error) throw new Error(`payroll-payments update: ${error.message}`)
  return true
}

payrollPaymentsRouter.patch("/payroll-payments/:id", ...guards, handle(async (req, res, tenantId) => {
  const parsed = patchSchema.safeParse(req.body ?? {})
  if (!parsed.success) return badRequest(res, parsed.error)
  const { paidOn, method, note } = parsed.data
  const id = req.params.id as string
  const ok = await updatePayment(res, tenantId, id, {
    ...(paidOn !== undefined ? { paid_on: paidOn } : {}),
    ...(method !== undefined ? { method } : {}),
    ...(note !== undefined ? { note: note || null } : {}),
  })
  if (!ok) return
  const row = await loadPayment(tenantId, id)
  res.status(200).json({ payment: row && { id: row.id, paidOn: row.paid_on, method: row.method, amount: amountOf(row.amount), note: row.note } })
}))

payrollPaymentsRouter.post("/payroll-payments/:id/void", ...guards, handle(async (req, res, tenantId) => {
  const parsed = voidSchema.safeParse(req.body ?? {})
  if (!parsed.success) return badRequest(res, parsed.error)
  const id = req.params.id as string
  const patch = { voided_at: new Date().toISOString(), voided_by_emp_id: await selfId(tenantId, req), void_reason: parsed.data.reason }
  if (await updatePayment(res, tenantId, id, patch)) res.status(200).json({ id })
}))

payrollPaymentsRouter.get("/payroll-payments/annual", ...guards, handle(async (req, res, tenantId) => {
  const year = yearSchema.safeParse(req.query.year)
  if (!year.success) return badRequest(res, year.error)
  if (!(await payrollPaymentsReady())) {
    res.status(409).json(PAYMENTS_MIGRATION_BODY)
    return
  }
  const { people, missing } = await buildAnnualReport(tenantId, year.data)
  res.status(200).json({ year: year.data, people, missing })
}))

payrollPaymentsRouter.get("/payroll-payments/annual.xlsx", ...guards, handle(async (req, res, tenantId) => {
  const year = yearSchema.safeParse(req.query.year)
  if (!year.success) return badRequest(res, year.error)
  if (!(await payrollPaymentsReady())) {
    res.status(409).json(PAYMENTS_MIGRATION_BODY)
    return
  }
  const report = await buildAnnualReport(tenantId, year.data)
  const buffer = await annualPayrollWorkbookBuffer(report)
  await writeAuditLog({
    tenantId,
    tableName: "payroll_payments",
    action: "UPDATE",
    newRow: { exported: "annual", year: year.data, people: report.people.length },
    actorEmpId: await selfId(tenantId, req),
    context: "GET /payroll-payments/annual.xlsx — 匯出全年薪資給付",
  })
  res.status(200)
    .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    .setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(`全年薪資給付-${year.data}.xlsx`)}`)
  res.send(buffer)
}))
