import { logger } from "../lib/logger.js"
import { mapLimit } from "../lib/map-limit.js"
import { isMailConfigured, sendMail } from "../lib/resend.js"
import { columnsExist, isMissingColumnError, isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { chunk } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { webUrl } from "./auth-invite.js"
import { payslipMailSubject, renderPayslipHtml, renderPayslipText, type PayslipBreakdownLike } from "./payslip-html.js"

/**
 * 薪資條 Email 寄送（M3；2026-12-27 從 routes/payroll.ts 搬出，讓「發放確認後自動寄送」共用同一條路）。
 * 只寄已定稿的薪資單；一張失敗不影響其他張。
 */

/** 查收件信箱、寄信同時幾張。 */
const MAIL_CONCURRENCY = 3

export interface PayslipRow {
  id: string
  employee_id: string
  period: string
  base: string | number | null
  overtime_pay: string | number | null
  night_pay: string | number | null
  attendance_bonus: string | number | null
  gross: string | number | null
  status: string
  breakdown: PayslipBreakdownLike | null
  sent_at?: string | null
  updated_at?: string | null
}

export interface RecipientInfo {
  to: string | null
  name: string
  empNo: string | null
}

/**
 * 一次解出多位員工的收件資訊（姓名／工號／email）。auth email 要逐人查
 * （`auth.admin.getUserById` 沒有批次版），只有在 profile 兩個信箱都沒有時才查。
 */
export async function resolveRecipients(
  tenantId: string,
  employeeIds: string[],
): Promise<Map<string, RecipientInfo>> {
  const out = new Map<string, RecipientInfo>()
  if (employeeIds.length === 0) return out

  const { data: empData, error: empErr } = await supabaseAdmin
    .from("employees")
    .select("id, name, emp_no, user_id")
    .eq("tenant_id", tenantId)
    .in("id", employeeIds)
  if (empErr) throw new Error(`resolveRecipients (employees): ${empErr.message}`)
  const employees = (empData ?? []) as Array<{ id: string; name: string | null; emp_no: string | null; user_id: string | null }>

  const { data: profData, error: profErr } = await supabaseAdmin
    .from("employee_profiles")
    .select("employee_id, company_email, personal_email")
    .eq("tenant_id", tenantId)
    .in("employee_id", employeeIds)
  if (profErr && !isMissingTableError(profErr)) {
    throw new Error(`resolveRecipients (profiles): ${profErr.message}`)
  }
  const profiles = new Map<string, { company_email: string | null; personal_email: string | null }>()
  for (const p of (profData ?? []) as Array<{ employee_id: string; company_email: string | null; personal_email: string | null }>) {
    profiles.set(p.employee_id, { company_email: p.company_email, personal_email: p.personal_email })
  }

  const addresses = await mapLimit(employees, MAIL_CONCURRENCY, async (e) => {
    const p = profiles.get(e.id)
    const to = p?.company_email ?? p?.personal_email ?? null
    if (to || !e.user_id) return to
    const { data, error } = await supabaseAdmin.auth.admin.getUserById(e.user_id)
    return error ? null : (data.user?.email ?? null)
  })
  for (const [i, e] of employees.entries()) out.set(e.id, { to: addresses[i] ?? null, name: e.name ?? e.id.slice(0, 8), empNo: e.emp_no })
  return out
}

/** 寄一張並回寫 sent_at／sent_to；回傳實際收件地址。 */
export async function sendOnePayslip(
  tenantId: string,
  row: PayslipRow,
  recipient: RecipientInfo,
  tenantName: string | null,
): Promise<{ sentAt: string; sentTo: string }> {
  const input = {
    payslip: row,
    employeeName: recipient.name,
    empNo: recipient.empNo,
    breakdown: row.breakdown ?? {},
    appName: tenantName,
    onlineUrl: `${webUrl()}/ess/payslips`,
  }
  await sendMail({
    to: recipient.to as string,
    subject: payslipMailSubject(row.period),
    text: renderPayslipText(input),
    html: renderPayslipHtml(input),
  })
  const sentAt = new Date().toISOString()
  const { error } = await supabaseAdmin
    .from("payslips")
    .update({ sent_at: sentAt, sent_to: recipient.to, updated_at: sentAt })
    .eq("tenant_id", tenantId)
    .eq("id", row.id)
  // 欄位還沒套遷移：信已經寄出去了，不要因此回 500；記一次 log 就好。
  if (error && !isMissingColumnError(error)) throw new Error(`payslip send (mark sent): ${error.message}`)
  if (error) warnSchemaGapOnce("payslips.sent_at", error)
  return { sentAt, sentTo: recipient.to as string }
}

/** 租戶名稱（信尾署名）；查不到就不署名。 */
export async function tenantNameOf(tenantId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin.from("tenants").select("name").eq("id", tenantId).maybeSingle()
  if (error) return null
  return (data?.name as string | undefined) ?? null
}

export const payslipSendCols =
  "id, employee_id, period, base, overtime_pay, night_pay, attendance_bonus, gross, status, breakdown, updated_at"

export type SkipReason = "not_finalized" | "no_recipient" | "send_failed" | "already_sent"
export interface SkippedPayslip {
  id: string
  employeeId: string
  reason: SkipReason
  message?: string
}

/** 已經寄過「最新內容」：寄送會把 sent_at 與 updated_at 寫成同一刻，之後薪資單再改過 updated_at 就會比較晚。 */
export function sentLatest(row: { sent_at?: string | null; updated_at?: string | null }): boolean {
  if (!row.sent_at) return false
  return !row.updated_at || Date.parse(row.sent_at) >= Date.parse(row.updated_at)
}

/** 某月薪資單逐張寄送；employeeIds 省略＝整月。呼叫端要先確認 isMailConfigured()。 */
export async function sendPayslipBatch(
  tenantId: string,
  opts: { period: string; employeeIds?: string[]; onlyUnsent?: boolean },
): Promise<{ sentIds: string[]; skipped: SkippedPayslip[] }> {
  const hasSentAt = await columnsExist("payslips", "sent_at, sent_to")
  const cols = hasSentAt ? `${payslipSendCols}, sent_at` : payslipSendCols
  const rows: PayslipRow[] = []
  for (const ids of opts.employeeIds ? chunk(opts.employeeIds) : [null]) {
    let query = supabaseAdmin.from("payslips").select(cols).eq("tenant_id", tenantId).eq("period", opts.period)
    if (ids) query = query.in("employee_id", ids)
    const { data, error } = await query
    if (error) throw new Error(`payslip send batch (select): ${error.message}`)
    rows.push(...((data ?? []) as unknown as PayslipRow[]))
  }

  const skipped: SkippedPayslip[] = []
  const targets = rows.filter((r) => {
    const reason: SkipReason | null = r.status !== "finalized" ? "not_finalized" : opts.onlyUnsent && sentLatest(r) ? "already_sent" : null
    if (reason) skipped.push({ id: r.id, employeeId: r.employee_id, reason })
    return reason === null
  })
  const recipients = await resolveRecipients(tenantId, targets.map((r) => r.employee_id))
  const tenantName = await tenantNameOf(tenantId)
  const sentIds: string[] = []
  // 每張只寄一次：一張一個工作，失敗不重試，錯誤在各張裡接住。
  const outcomes = await mapLimit(targets, MAIL_CONCURRENCY, async (row): Promise<SkippedPayslip | null> => {
    const recipient = recipients.get(row.employee_id)
    if (!recipient?.to) return { id: row.id, employeeId: row.employee_id, reason: "no_recipient" }
    try {
      await sendOnePayslip(tenantId, row, recipient, tenantName)
      return null
    } catch (err) {
      logger.warn({ err, tenantId, payslipId: row.id, period: opts.period }, "payslip send-batch: 一張寄送失敗")
      return {
        id: row.id,
        employeeId: row.employee_id,
        reason: "send_failed",
        message: err instanceof Error ? err.message.slice(0, 200) : String(err),
      }
    }
  })
  for (const [i, row] of targets.entries()) {
    const skip = outcomes[i]
    if (skip) skipped.push(skip)
    else sentIds.push(row.id)
  }
  return { sentIds, skipped }
}

/** 租戶有沒有開「發放確認後自動寄薪資條」（features.payroll.autoEmailPayslips）；沒設＝開。 */
export function autoEmailEnabled(features: unknown): boolean {
  const payroll = (features as { payroll?: { autoEmailPayslips?: unknown } } | null | undefined)?.payroll
  return payroll?.autoEmailPayslips !== false
}

export interface AutoEmailResult {
  /** sent＝已嘗試寄送；off＝這次不寄；not_configured＝系統沒設定寄信；failed＝整批寄送出錯（可用「補寄」重試）。 */
  status: "sent" | "off" | "not_configured" | "failed"
  sent: number
  skipped: SkippedPayslip[]
}

/** 發放確認後自動寄送：任何失敗都只反映在回傳值，**永不丟例外**——付款紀錄與定稿已經成立，不能被寄信拖垮。 */
export async function autoEmailPayslips(tenantId: string, period: string, employeeIds: string[], wanted: boolean): Promise<AutoEmailResult> {
  const none = { sent: 0, skipped: [] }
  if (!wanted || employeeIds.length === 0) return { status: "off", ...none }
  if (!isMailConfigured()) return { status: "not_configured", ...none }
  try {
    const { sentIds, skipped } = await sendPayslipBatch(tenantId, { period, employeeIds, onlyUnsent: true })
    return { status: "sent", sent: sentIds.length, skipped }
  } catch (err) {
    logger.warn({ err, tenantId, period }, "payslip auto email: 整批寄送失敗")
    return { status: "failed", ...none }
  }
}
