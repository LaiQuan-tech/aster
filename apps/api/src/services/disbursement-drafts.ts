import { supabaseAdmin } from "../lib/supabase.js"
import { managedDeptIds, type SelfEmployee } from "../middleware/scope.js"
import { isBossOrPlatformAdmin } from "../lib/boss.js"
import { actorIsInactive } from "../lib/actor-status.js"
import { PROJECT_LEAD_ROLES, loadProjectBossEmpId } from "./project-scope.js"
import { writeAuditLog } from "./audit.js"
import { submitDisbursement, loadApprovalTrail } from "./disbursement-approval.js"
import {
  DisbursementError,
  appendNote,
  buildPayables,
  createDisbursement,
  disbursementCols,
  disbursementsHaveHandler,
  getDisbursement,
  loadDisbursement,
  paymentsHaveAcceptance,
  serializeMany,
  tenantToday,
  updateDisbursement,
  voidDisbursement,
  type Actor,
  type DisbursementRow,
  type PayableRow,
  type SerializedDisbursement,
} from "./disbursements.js"

/**
 * 承辦／經理建放款草稿並簽收（2026-12-27 I-13，0807 會議：「承辦、經理、會計簽完再給老闆簽，然後再到我這邊」）。
 *
 * 鏈：承辦（建單＋簽收）→ 經理（主管逐關）→ 會計 → 老闆 → 放款。後面幾關完全沿用 services/disbursement-approval.ts，
 * 這裡只多一個「不需要會計權限」的窄入口，因此刻意比後台建單嚴格：
 *   • 收款方只能是廠商名冊的登錄廠商，帳戶由系統照名冊帶（承辦看不到、也改不了帳號）；不能建「其他」收款、不能直接已匯款。
 *   • 副委託期款：只有該案負責人層（主辦／經理／部門主管／會計／老闆）能建；金額、代扣、廠商一律由期款算，不收前端的數字。
 *   • 一般支出（印刷、快遞…）：在職員工都能建，必填用途與金額。
 *   • 簽收＝確認收到貨／服務：一般支出記在放款單；期款同時寫驗收日（未驗收才寫，已驗收的不覆寫）。
 *   • 只看得到、只能改自己建的單。
 */

export type DraftInput = {
  payingCompanyId: string
  /** 期款請款：帶這個就忽略 vendorId／amount。 */
  subcontractPaymentId?: string | null
  vendorId?: string | null
  amount?: number | null
  purpose?: string | null
  hasInvoice?: boolean
  invoiceNo?: string | null
  confirmNonInstallment?: boolean
}

const actorFrom = (self: SelfEmployee): Actor => ({ empId: self.id, role: self.role, active: self.active })

/** 呼叫者負責（可請款）的專案 id；null＝全部（會計／HR／老闆）。 */
export async function manageableProjectIds(tenantId: string, self: SelfEmployee): Promise<Set<string> | null> {
  if (actorIsInactive(self)) return new Set()
  if (self.role === "accountant" || self.role === "hr_admin" || self.role === "platform_admin") return null
  if (isBossOrPlatformAdmin(await loadProjectBossEmpId(tenantId), self)) return null
  const depts = await managedDeptIds(tenantId, self)
  const [lead, member, dept] = await Promise.all([
    supabaseAdmin.from("projects").select("id").eq("tenant_id", tenantId).eq("lead_emp_id", self.id).is("deleted_at", null),
    supabaseAdmin
      .from("project_members")
      .select("project_id")
      .eq("tenant_id", tenantId)
      .eq("employee_id", self.id)
      .in("role_in_project", [...PROJECT_LEAD_ROLES]),
    depts.length > 0
      ? supabaseAdmin.from("projects").select("id").eq("tenant_id", tenantId).in("dept_id", depts).is("deleted_at", null)
      : Promise.resolve({ data: [], error: null }),
  ])
  for (const r of [lead, member, dept]) if (r.error) throw new Error(`manageableProjectIds: ${r.error.message}`)
  return new Set([
    ...(lead.data ?? []).map((r) => r.id as string),
    ...(member.data ?? []).map((r) => r.project_id as string),
    ...(dept.data ?? []).map((r) => r.id as string),
  ])
}

/** 這個人能請款的未付期款（只列登錄廠商；非登錄廠商要先由會計建檔）。 */
export async function draftablePayments(tenantId: string, self: SelfEmployee): Promise<PayableRow[]> {
  const allowed = await manageableProjectIds(tenantId, self)
  if (allowed && allowed.size === 0) return []
  // 少量專案逐案查，避免為一位承辦掃全租戶。
  const rows =
    allowed && allowed.size <= 20
      ? (await Promise.all([...allowed].map((projectId) => buildPayables(tenantId, { projectId })))).flatMap((r) => r.payables)
      : (await buildPayables(tenantId, {})).payables
  return rows.filter((r) => !!r.vendorId && (!allowed || allowed.has(r.projectId)))
}

/** 已在別張未作廢放款單上的期款 id（避免重複請款）。 */
async function paymentsAlreadyRequested(tenantId: string, paymentIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (paymentIds.length === 0) return out
  const { data: allocs, error } = await supabaseAdmin
    .from("disbursement_allocations")
    .select("disbursement_id, subcontract_payment_id")
    .eq("tenant_id", tenantId)
    .in("subcontract_payment_id", paymentIds.slice(0, 500))
  if (error) throw new Error(`paymentsAlreadyRequested: ${error.message}`)
  const rows = (allocs ?? []) as Array<{ disbursement_id: string; subcontract_payment_id: string }>
  if (rows.length === 0) return out
  const { data: heads, error: headErr } = await supabaseAdmin
    .from("disbursements")
    .select("id, disbursement_no, status")
    .eq("tenant_id", tenantId)
    .in("id", [...new Set(rows.map((r) => r.disbursement_id))])
    .neq("status", "void")
  if (headErr) throw new Error(`paymentsAlreadyRequested (heads): ${headErr.message}`)
  const noOf = new Map((heads ?? []).map((h) => [h.id as string, h.disbursement_no as string]))
  for (const r of rows) {
    const no = noOf.get(r.disbursement_id)
    if (no) out.set(r.subcontract_payment_id, no)
  }
  return out
}

/** 表單選項：公司、可請款的期款（已在其他放款單上的不列）。 */
export async function draftOptions(tenantId: string, self: SelfEmployee) {
  const [payments, companies, vendors] = await Promise.all([
    draftablePayments(tenantId, self),
    supabaseAdmin.from("companies").select("id, name, is_active").eq("tenant_id", tenantId).order("name"),
    supabaseAdmin.from("vendors").select("id, name").eq("tenant_id", tenantId).is("deleted_at", null).order("name"),
  ])
  for (const r of [companies, vendors]) if (r.error) throw new Error(`draftOptions: ${r.error.message}`)
  const taken = await paymentsAlreadyRequested(tenantId, payments.map((p) => p.subcontractPaymentId))
  const list = payments
    .filter((p) => !taken.has(p.subcontractPaymentId))
    .map((p) => ({
      subcontractPaymentId: p.subcontractPaymentId,
      projectCode: p.projectCode,
      projectName: p.projectName,
      vendorName: p.vendorName,
      item: p.item ?? p.discipline,
      installmentNo: p.installmentNo,
      grossAmount: p.grossAmount,
      withheldAmount: p.withheldAmount,
      netAmount: p.netAmount,
      payingCompanyId: p.payingCompanyId ?? p.projectCompanyId,
      acceptedOn: p.acceptedOn,
    }))
  const named = (rows: unknown) => ((rows ?? []) as Array<{ id: string; name: string; is_active?: boolean }>).filter((r) => r.is_active !== false).map(({ id, name }) => ({ id, name }))
  return { payments: list, companies: named(companies.data), vendors: named(vendors.data) }
}

/** 期款簽收＝驗收：未驗收才寫（已驗收保留原驗收人與日期）。 */
async function acceptPayment(tenantId: string, self: SelfEmployee, payment: PayableRow): Promise<void> {
  if (payment.acceptedOn || !(await paymentsHaveAcceptance())) return
  const acceptedOn = await tenantToday(tenantId)
  const { error } = await supabaseAdmin
    .from("project_subcontract_payments")
    .update({ accepted_on: acceptedOn, accepted_by_emp_id: self.id, updated_at: new Date().toISOString() })
    .eq("tenant_id", tenantId)
    .eq("id", payment.subcontractPaymentId)
    .is("accepted_on", null)
  if (error) throw new Error(`acceptPayment: ${error.message}`)
  await writeAuditLog({
    tenantId,
    tableName: "project_subcontract_payments",
    recordId: payment.subcontractPaymentId,
    action: "UPDATE",
    oldRow: { accepted_on: null },
    newRow: { accepted_on: acceptedOn, accepted_by_emp_id: self.id },
    actorEmpId: self.id,
    context: "POST /my/disbursement-drafts（承辦簽收）",
  })
}

async function signAsHandler(tenantId: string, self: SelfEmployee, id: string): Promise<void> {
  const { data: me, error: meErr } = await supabaseAdmin.from("employees").select("name").eq("tenant_id", tenantId).eq("id", self.id).maybeSingle()
  if (meErr) throw new Error(`signAsHandler (employee): ${meErr.message}`)
  const name = (me?.name as string | null | undefined)?.trim() || "承辦"
  const signedAt = new Date().toISOString()
  const patch: Record<string, unknown> = { updated_at: signedAt }
  if (await disbursementsHaveHandler()) Object.assign(patch, { handler_emp_id: self.id, handler_name: name, handler_signed_at: signedAt })
  else {
    const current = await loadDisbursement(tenantId, id)
    patch.note = appendNote(current?.note, `承辦簽收（${name} ${await tenantToday(tenantId)}）`)
  }
  const { error } = await supabaseAdmin.from("disbursements").update(patch).eq("tenant_id", tenantId).eq("id", id).eq("status", "draft")
  if (error) throw new Error(`signAsHandler: ${error.message}`)
  await writeAuditLog({
    tenantId,
    tableName: "disbursements",
    recordId: id,
    action: "UPDATE",
    newRow: { handlerSigned: true, handler_emp_id: self.id, handler_name: name, handler_signed_at: signedAt },
    actorEmpId: self.id,
    context: "POST /my/disbursement-drafts（承辦簽收）",
  })
}

export type DraftResult = {
  disbursement: SerializedDisbursement
  /** 單已建好但沒送簽成功（例如找不到簽核人、廠商帳戶待確認）：留在草稿，可修正後再送。 */
  submitError: { error: string; message?: string } | null
}

/** 建單＋簽收＋送簽。建單失敗丟 DisbursementError；送簽失敗不回滾（草稿留著），原因放 submitError。 */
export async function createHandlerDraft(tenantId: string, self: SelfEmployee, input: DraftInput): Promise<DraftResult> {
  const actor = actorFrom(self)
  let created: SerializedDisbursement
  if (input.subcontractPaymentId) {
    const payment = (await draftablePayments(tenantId, self)).find((p) => p.subcontractPaymentId === input.subcontractPaymentId)
    if (!payment) throw new DisbursementError(403, "payment_not_allowed", { message: "這一期不在你負責的專案、已付款，或廠商還沒建檔" })
    const taken = (await paymentsAlreadyRequested(tenantId, [payment.subcontractPaymentId])).get(payment.subcontractPaymentId)
    if (taken) throw new DisbursementError(409, "payment_already_requested", { message: `這一期已經在放款單 ${taken} 上，不用重複請款` })
    await acceptPayment(tenantId, self, payment)
    created = await createDisbursement(tenantId, actor, {
      payeeKind: "vendor",
      vendorId: payment.vendorId,
      payingCompanyId: input.payingCompanyId,
      method: "transfer",
      amount: payment.netAmount,
      withheldAmount: payment.withheldAmount,
      hasInvoice: input.hasInvoice,
      invoiceNo: input.invoiceNo,
      purpose: input.purpose?.trim() || `${payment.projectCode ?? payment.projectName} 第 ${payment.installmentNo} 期`,
      status: "draft",
      allocations: [
        {
          projectId: payment.projectId,
          subcontractId: payment.subcontractId,
          subcontractPaymentId: payment.subcontractPaymentId,
          amount: payment.grossAmount,
          withheldAmount: payment.withheldAmount,
        },
      ],
    })
  } else {
    if (!input.vendorId) throw new DisbursementError(400, "vendor_required", { message: "請選擇廠商" })
    if (!(typeof input.amount === "number" && input.amount > 0)) throw new DisbursementError(400, "amount_required", { message: "請填寫金額" })
    if (!input.purpose?.trim()) throw new DisbursementError(400, "purpose_required", { message: "請填寫用途" })
    created = await createDisbursement(tenantId, actor, {
      payeeKind: "vendor",
      vendorId: input.vendorId,
      payingCompanyId: input.payingCompanyId,
      method: "transfer",
      amount: input.amount,
      withheldAmount: 0,
      hasInvoice: input.hasInvoice,
      invoiceNo: input.invoiceNo,
      purpose: input.purpose,
      status: "draft",
      allocations: [],
      confirmNonInstallment: input.confirmNonInstallment,
    })
  }
  await signAsHandler(tenantId, self, created.id)
  const submitError = await trySubmit(tenantId, actor, created.id)
  return { disbursement: (await getDisbursement(tenantId, created.id))!, submitError }
}

async function trySubmit(tenantId: string, actor: Actor, id: string): Promise<DraftResult["submitError"]> {
  try {
    await submitDisbursement(tenantId, actor, id)
    return null
  } catch (err) {
    if (!(err instanceof DisbursementError)) throw err
    const d = (err.details ?? {}) as { message?: string; hint?: string }
    return { error: err.code, message: d.message ?? d.hint }
  }
}

/** 自己建的單；不是自己的一律當作不存在。 */
async function loadOwn(tenantId: string, self: SelfEmployee, id: string): Promise<DisbursementRow> {
  const row = await loadDisbursement(tenantId, id)
  if (!row || row.created_by_emp_id !== self.id) throw new DisbursementError(404, "not_found")
  return row
}

async function loadOwnDraft(tenantId: string, self: SelfEmployee, id: string): Promise<DisbursementRow> {
  const row = await loadOwn(tenantId, self, id)
  if (row.status !== "draft") throw new DisbursementError(409, "not_draft", { status: row.status, message: "這張單已送簽，不能再改" })
  return row
}

export type DraftPatch = { amount?: number; purpose?: string; hasInvoice?: boolean; invoiceNo?: string | null }

/** 被退回後修改並重新送簽。期款單的金額由期款決定，不能改。 */
export async function resubmitHandlerDraft(tenantId: string, self: SelfEmployee, id: string, patch: DraftPatch): Promise<DraftResult> {
  await loadOwnDraft(tenantId, self, id)
  const actor = actorFrom(self)
  const current = (await getDisbursement(tenantId, id))!
  if (patch.amount !== undefined && current.allocations.length > 0 && patch.amount !== current.amount) {
    throw new DisbursementError(400, "amount_locked", { message: "期款的金額由專案期款決定，請到專案調整" })
  }
  const { amount, ...rest } = patch
  const general = current.allocations.length === 0
  const body = {
    ...rest,
    ...(amount !== undefined && general ? { amount } : {}),
    // 建單時已確認過「不是期款」的一般支出：改金額重送不用再確認一次。
    ...(general && current.nonInstallmentConfirmed ? { confirmNonInstallment: true } : {}),
  }
  if (Object.keys(patch).length > 0) await updateDisbursement(tenantId, actor, id, body)
  await signAsHandler(tenantId, self, id)
  const submitError = await trySubmit(tenantId, actor, id)
  return { disbursement: (await getDisbursement(tenantId, id))!, submitError }
}

export async function cancelHandlerDraft(tenantId: string, self: SelfEmployee, id: string): Promise<SerializedDisbursement | null> {
  await loadOwnDraft(tenantId, self, id)
  return voidDisbursement(tenantId, actorFrom(self), id, "承辦取消")
}

/** 我建的放款單（新→舊，最多 50 張）＋簽核進度。 */
export async function listHandlerDrafts(tenantId: string, self: SelfEmployee) {
  const { data, error } = await supabaseAdmin
    .from("disbursements")
    .select(await disbursementCols())
    .eq("tenant_id", tenantId)
    .eq("created_by_emp_id", self.id)
    .neq("status", "void")
    .order("created_at", { ascending: false })
    .limit(50)
  if (error) throw new Error(`listHandlerDrafts: ${error.message}`)
  const list = await serializeMany(tenantId, (data ?? []) as unknown as DisbursementRow[])
  return Promise.all(
    list.map(async (d) => ({ ...d, approvalSteps: d.status === "pending_approval" || (d.status === "draft" && (d.approvalRound ?? 0) > 0) ? await loadApprovalTrail(tenantId, d.id) : [] })),
  )
}
