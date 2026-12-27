import { logger } from "../lib/logger.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { writeAuditLog } from "./audit.js"
import { assertPeriodOpen } from "./period-lock.js"
import {
  ADJUSTMENT_COLS,
  employeeAdjustmentNotes,
  loadAdjustmentsByEmployee,
  payslipAdjustStates,
  toAdjustmentView,
  type AdjustmentRow,
  type AdjustmentView,
  type PayslipAdjustState,
} from "./payroll-adjustments.js"

/**
 * 新增一筆薪資加減項（含已發薪鎖定、已定稿、與定稿同時發生的防護；規則見 routes/payroll-adjustments.ts 檔頭）。
 * 手動新增與特休未休折現（services/annual-leave-expiry.ts）共用。
 */

/** 改動這筆加減項被擋的原因：薪資單已定稿。已發薪鎖定由 assertPeriodOpen 丟 PeriodClosedError（全域處理成 409 period_closed）。 */
export async function finalizedBlock(tenantId: string, employeeId: string, period: string): Promise<{ error: "payslip_finalized"; period: string; message: string } | null> {
  const { data, error } = await supabaseAdmin
    .from("payslips")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("period", period)
    .eq("status", "finalized")
    .maybeSingle()
  if (error) throw new Error(`payroll-adjustments (finalized check): ${error.message}`)
  return data
    ? { error: "payslip_finalized", period, message: `${period} 的薪資單已定稿，不能再改加減項；如需更正請加在下個月的薪資` }
    : null
}

/**
 * 「寫入之後發現剛好被定稿，要還原」這一步自己失敗了：不能回 409 假裝還原好了（資料其實還是改了、薪資單卻已定稿）。
 * 記 log（要人工確認這筆加減項與薪資單），回 500。
 */
export function restoreFailed(what: string, reason: string, ctx: Record<string, unknown>): Error {
  logger.error({ ...ctx, reason }, `payroll-adjustments: ${what} failed to revert after payslip got finalized — needs manual check`)
  return new Error(`${what}: 剛好被定稿，且無法自動還原（${reason}），請人工確認這筆加減項與薪資單`)
}

/** 異動後該員工該期的薪資單狀態（草稿是否已過期）。 */
export async function payslipStateAfter(tenantId: string, employeeId: string, period: string): Promise<PayslipAdjustState> {
  const current = await loadAdjustmentsByEmployee(tenantId, period, [employeeId])
  const states = await payslipAdjustStates(tenantId, period, [employeeId], current)
  return states.get(employeeId) ?? { status: null, stale: false }
}

export const auditShape = (row: AdjustmentView) => ({
  employee_id: row.employeeId,
  period: row.period,
  label: row.label,
  amount: row.amount,
  taxable: row.taxable,
  related_period: row.relatedPeriod,
  note: row.note,
})

export interface CreateAdjustmentInput {
  /** 指定 id（特休折現先記下 id 再建立，用來對應）；省略＝資料庫產生。 */
  id?: string
  tenantId: string
  employeeId: string
  period: string
  label: string
  amount: number
  taxable: boolean
  relatedPeriod: string | null
  note: string | null
  actorEmpId: string | null
  /** 稽核紀錄的來源說明。 */
  context: string
}

export type CreateAdjustmentResult =
  | { ok: true; view: AdjustmentView; payslip: PayslipAdjustState; warnings: string[] }
  | { ok: false; status: 400 | 409; body: { error: string; message?: string; [key: string]: unknown } }

/** 該月已發薪鎖定時丟 PeriodClosedError（全域處理成 409 period_closed）。 */
export async function createPayrollAdjustment(input: CreateAdjustmentInput): Promise<CreateAdjustmentResult> {
  const { tenantId, employeeId, period } = input
  const { data: emp, error: empErr } = await supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).eq("id", employeeId).maybeSingle()
  if (empErr) throw new Error(`payroll-adjustments create (employee): ${empErr.message}`)
  if (!emp) return { ok: false, status: 400, body: { error: "invalid_employee", employeeIds: [employeeId] } }
  await assertPeriodOpen(tenantId, period)
  const blocked = await finalizedBlock(tenantId, employeeId, period)
  if (blocked) return { ok: false, status: 409, body: blocked }

  const { data: created, error } = await supabaseAdmin
    .from("payroll_adjustments")
    .insert({
      ...(input.id ? { id: input.id } : {}),
      tenant_id: tenantId,
      employee_id: employeeId,
      period,
      label: input.label,
      amount: input.amount,
      taxable: input.taxable,
      related_period: input.relatedPeriod,
      note: input.note,
      created_by_emp_id: input.actorEmpId,
    })
    .select(ADJUSTMENT_COLS)
    .single()
  if (error || !created) throw new Error(`payroll-adjustments create: ${error?.message}`)
  const view = toAdjustmentView(created as unknown as AdjustmentRow)
  // 寫入之後再查一次：剛好在檢查與寫入之間被定稿 → 把這筆還原（軟刪除）並回 409。
  const lateBlock = await finalizedBlock(tenantId, view.employeeId, view.period)
  if (lateBlock) {
    const now = new Date().toISOString()
    const { error: undoErr } = await supabaseAdmin
      .from("payroll_adjustments")
      .update({ deleted_at: now, updated_at: now })
      .eq("tenant_id", tenantId)
      .eq("id", view.id)
    if (undoErr) throw restoreFailed(`payroll-adjustments create (undo insert ${view.id})`, undoErr.message, { tenantId, adjustmentId: view.id })
    return { ok: false, status: 409, body: lateBlock }
  }
  await writeAuditLog({
    tenantId,
    tableName: "payroll_adjustments",
    recordId: view.id,
    action: "INSERT",
    newRow: auditShape(view),
    actorEmpId: input.actorEmpId,
    context: input.context,
  })
  const warnings = (await employeeAdjustmentNotes(tenantId, [{ employeeId: view.employeeId, period: view.period }])).get(view.employeeId) ?? []
  return { ok: true, view, payslip: await payslipStateAfter(tenantId, view.employeeId, view.period), warnings }
}
