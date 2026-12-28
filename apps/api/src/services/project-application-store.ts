import { isDuplicateReplacedArchive } from "./bonus-run.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { columnsExist } from "../lib/schema-compat.js"
import { depositStatusOf, invoiceStatusOf } from "./billing-status.js"
import { isOurContract } from "../lib/contract-role.js"
import { isMissingColumnError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { selectAllPages } from "../lib/select-all-pages.js"
import { localDateKey, DEFAULT_TIMEZONE } from "../lib/tz.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { BILLING_COLS, num, type BillingRow } from "./billing-store.js"
import {
  computeMoney,
  computeSubcontractPayments,
  compareReceivables,
  effectiveBillingAmount,
  overdueDays,
  pct1,
  resolveAmountUntaxed,
  rocDate,
  rocMonthKey,
  summarizeContracts,
  DEFAULT_VAT_RATE,
  DEFAULT_WITHHOLDING_RATE,
  DEFAULT_WITHHOLDING_THRESHOLD,
  type ContractLite,
  type ProjectMoney,
} from "./project-money.js"
import { claimedTotalOf } from "./claimed-total.js"
import { isInvoicedBilling } from "./invoiced-guard.js"
import { isReplacedLocked } from "./project-lock.js"
import { toCodeFormat, type CodeFormat } from "./project-code.js"

/**
 * P3 專案申請單的 DB 存取（IO）。算術全在 project-money.ts（純函式）。
 *
 * 四個投影——`GET /projects/:id`、`/application`、年度總表、未收款清單——
 * 都從這裡拿資料，money 的算法只有一份。年度總表與未收款是**批次**查詢
 * （一次撈整年的合約／期程／下包再在記憶體裡分組），不逐案打 DB。
 */

// ⚠️ 單一字串常值，不可用 + 相接——supabase-js 從字串常值推列型別。
export const SUBCONTRACT_COLS =
  "id, project_id, kind, discipline, vendor_id, vendor_name, contact, item, amount, billing_basis, order_type, contract_id, withholding_rate, withholding_threshold, sort_order, note, created_at, updated_at, deleted_at, vendors(name)"

export const PAYMENT_COLS =
  "id, subcontract_id, installment_no, percentage, amount, override_amount, override_reason, due_when, paid_on, paid_amount, withheld_amount, paying_company_id, receipt_issuer_company_id, receipt_ref, disbursement_id, note, created_at, updated_at"

/** 正式庫尚未套 0041（`disbursement_id` 欄不存在）時的退路；套完就不會再走到。 */
export const PAYMENT_COLS_LEGACY =
  "id, subcontract_id, installment_no, percentage, amount, override_amount, override_reason, due_when, paid_on, paid_amount, withheld_amount, paying_company_id, receipt_issuer_company_id, receipt_ref, note, created_at, updated_at"

export const CONTRACT_LITE_COLS =
  "id, project_id, doc_type, our_role, title, amount, is_primary, signed_on, created_at, deleted_at"

export type SubcontractRow = {
  id: string
  project_id: string
  kind: string
  discipline: string | null
  vendor_id: string | null
  vendor_name: string | null
  contact: string | null
  item: string | null
  amount: string | number
  billing_basis: string | null
  order_type: string | null
  contract_id: string | null
  withholding_rate: string | number
  withholding_threshold: number
  sort_order: number
  note: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
  vendors?: { name: string } | { name: string }[] | null
}

export type PaymentRow = {
  id: string
  subcontract_id: string
  installment_no: number
  percentage: string | null
  amount: string | number
  override_amount: string | null
  override_reason: string | null
  due_when: string | null
  paid_on: string | null
  paid_amount: string | null
  withheld_amount: string | number
  paying_company_id: string | null
  receipt_issuer_company_id: string | null
  receipt_ref: string | null
  /** 放款專區連動寫入的匯款單；null＝未經放款專區（含舊路徑手動標記已付）。未套 0041 時欄位不存在。 */
  disbursement_id?: string | null
  /** 由 loadPayments 以 disbursement_id 批次補上的單號（非 DB 欄位）。 */
  disbursement_no?: string | null
  note: string | null
  created_at: string
  updated_at: string
}

export type ClientRow = {
  id: string
  name: string
  tax_id: string | null
  phone: string | null
  fax: string | null
  invoice_address: string | null
  contact_name: string | null
  contact_phone: string | null
  email: string | null
  invoice_type: string | null
  payment_method: string | null
  closing_day: string | null
  payment_day: string | null
  note: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export const CLIENT_COLS =
  "id, name, tax_id, phone, fax, invoice_address, contact_name, contact_phone, email, invoice_type, payment_method, closing_day, payment_day, note, created_by_emp_id, created_at, updated_at, deleted_at"

function rel1<T>(v: unknown): T | null {
  if (Array.isArray(v)) return (v[0] as T) ?? null
  return (v as T) ?? null
}

/**
 * 副委託的廠商「現在」叫什麼：登錄廠商用名冊現名（改名後跟著變），非登錄或查不到名冊才用當時存的名稱。
 * 只給還沒付款的顯示用；已付款的一律用 `vendor_name`（當時的名稱）。
 */
export function currentVendorName(s: Pick<SubcontractRow, "vendor_id" | "vendor_name" | "vendors"> | null | undefined): string | null {
  if (!s) return null
  const roster = rel1<{ name: string }>(s.vendors)?.name?.trim() || null
  return s.vendor_id ? (roster ?? s.vendor_name ?? null) : (s.vendor_name ?? roster)
}

/** 登錄廠商改過名（存的名稱與名冊現名不同）。 */
function vendorRenamed(s: SubcontractRow): boolean {
  return !!s.vendor_name && currentVendorName(s) !== s.vendor_name
}

/** 這些副委託裡「期款全部付清」的（總表備註用：付清的保留當時的廠商名稱）。 */
export async function loadSettledSubcontractIds(tenantId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const pays = await batch<{ subcontract_id: string; paid_on: string | null }>(
    "project_subcontract_payments", "subcontract_id, paid_on", tenantId, ids, "subcontract_id", false,
  )
  const by = groupBy(pays, (p) => p.subcontract_id)
  return new Set(ids.filter((id) => (by.get(id) ?? []).length > 0 && by.get(id)!.every((p) => p.paid_on !== null)))
}

/* ──────────────────────────────────────────────────────────────────
 * 租戶參數
 * ────────────────────────────────────────────────────────────────── */

export type P3Settings = {
  vatRate: number
  disciplines: string[]
  codeFormat: CodeFormat
}

export async function loadP3Settings(tenantId: string): Promise<P3Settings> {
  const { data, error } = await supabaseAdmin
    .from("project_settings")
    .select("vat_rate, disciplines, code_prefix, code_year_style, code_seq_digits")
    .eq("tenant_id", tenantId)
    .maybeSingle()
  if (error) throw new Error(`loadP3Settings: ${error.message}`)
  const vat = data ? num(data.vat_rate as string | null) : null
  const disciplines = Array.isArray(data?.disciplines)
    ? (data!.disciplines as unknown[]).filter((d): d is string => typeof d === "string")
    : ["電機", "空調", "消防", "汙水"]
  return {
    vatRate: vat ?? DEFAULT_VAT_RATE,
    disciplines,
    codeFormat: toCodeFormat(data as Parameters<typeof toCodeFormat>[0]),
  }
}

/* ──────────────────────────────────────────────────────────────────
 * 序列化
 * ────────────────────────────────────────────────────────────────── */

export function serializeClient(r: ClientRow) {
  return {
    id: r.id,
    name: r.name,
    taxId: r.tax_id,
    phone: r.phone,
    fax: r.fax,
    invoiceAddress: r.invoice_address,
    contactName: r.contact_name,
    contactPhone: r.contact_phone,
    email: r.email,
    invoiceType: r.invoice_type,
    paymentMethod: r.payment_method,
    closingDay: r.closing_day,
    paymentDay: r.payment_day,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function serializeBilling(row: BillingRow) {
  return {
    id: row.id,
    installmentNo: row.installment_no,
    kind: row.kind ?? "installment",
    percentage: num(row.percentage),
    milestone: row.milestone,
    plannedOn: row.planned_on,
    calculatedAmount: num(row.calculated_amount),
    residueApplied: num(row.residue_applied) ?? 0,
    overrideAmount: num(row.override_amount),
    overrideReason: row.override_reason,
    billedOn: row.billed_on,
    billedAmount: num(row.billed_amount),
    invoiceNo: row.invoice_no ?? null,
    invoicedOn: row.invoiced_on ?? null,
    receivedOn: row.received_on ?? null,
    receivedAmount: num(row.received_amount),
    invoiceStatus: invoiceStatusOf(row),
    depositStatus: depositStatusOf(row),
    note: row.note,
    /** 有效金額 = 已請款 ?? 人工覆寫 ?? 試算。UI 顯示這個。 */
    effectiveAmount: effectiveBillingAmount(row),
  }
}

export function serializePayment(row: PaymentRow, computed?: {
  calculatedAmount: number | null
  residueApplied: number
  effectiveAmount: number | null
  withheldAmount: number
  netAmount: number | null
}) {
  const effective = computed?.effectiveAmount ?? (num(row.override_amount) ?? num(row.amount))
  const withheld = computed?.withheldAmount ?? (num(row.withheld_amount) ?? 0)
  return {
    id: row.id,
    installmentNo: row.installment_no,
    percentage: num(row.percentage),
    amount: num(row.amount) ?? 0,
    residueApplied: computed?.residueApplied ?? 0,
    overrideAmount: num(row.override_amount),
    overrideReason: row.override_reason,
    effectiveAmount: effective,
    withheldAmount: withheld,
    /** 實付 = 有效毛額 − 代扣。 */
    netAmount: effective === null ? null : effective - withheld,
    dueWhen: row.due_when,
    paidOn: row.paid_on,
    paidAmount: num(row.paid_amount),
    payingCompanyId: row.paying_company_id,
    receiptIssuerCompanyId: row.receipt_issuer_company_id,
    receiptRef: row.receipt_ref,
    /** 放款專區連動的匯款單；兩者皆 null 而 paidOn 有值＝舊路徑「手動標記」。 */
    disbursementId: row.disbursement_id ?? null,
    disbursementNo: row.disbursement_no ?? null,
    note: row.note,
  }
}

/** 下包付款進度（毛額：實付＋代扣）。沒有發包金額就不算比例。超付時剩餘是負數，照實顯示。 */
export function subcontractProgress(amount: number, paidGross: number): { paidGross: number; remainingAmount: number; paidPercent: number | null; remainingPercent: number | null } {
  const paidPercent = amount > 0 ? Math.round((paidGross / amount) * 1000) / 10 : null
  return {
    paidGross,
    remainingAmount: amount - paidGross,
    paidPercent,
    remainingPercent: paidPercent === null ? null : Math.round((100 - paidPercent) * 10) / 10,
  }
}

export function serializeSubcontract(row: SubcontractRow, payments: PaymentRow[]) {
  const vendor = rel1<{ name: string }>(row.vendors)
  const amount = num(row.amount) ?? 0
  const rate = num(row.withholding_rate) ?? DEFAULT_WITHHOLDING_RATE
  const threshold = Number(row.withholding_threshold ?? DEFAULT_WITHHOLDING_THRESHOLD)
  const sorted = [...payments].sort((a, b) => a.installment_no - b.installment_no)
  const computed = computeSubcontractPayments(
    sorted.map((p) => ({
      installmentNo: p.installment_no,
      percentage: num(p.percentage),
      overrideAmount: num(p.override_amount),
      paid: p.paid_on !== null,
      paidGrossAmount: num(p.override_amount) ?? num(p.amount),
    })),
    amount,
    rate,
    threshold,
  )
  const byNo = new Map(computed.rows.map((r) => [r.installmentNo, r]))
  let paidTotal = 0
  let withheldPaid = 0
  for (const p of sorted) {
    if (p.paid_on) {
      paidTotal += num(p.paid_amount) ?? 0
      withheldPaid += num(p.withheld_amount) ?? 0
    }
  }
  return {
    id: row.id,
    kind: row.kind,
    discipline: row.discipline,
    vendorId: row.vendor_id,
    vendorName: row.vendor_name ?? vendor?.name ?? null,
    /**
     * 名冊現名：廠商改過名且還有期款沒付清時才有值，只給畫面加註。vendorName 維持存檔的名稱——
     * 前端整列原樣送回，換成現名會讓「沒改也存檔」把當時的名稱寫掉。
     */
    vendorCurrentName: vendorRenamed(row) && !(payments.length > 0 && payments.every((p) => p.paid_on)) ? currentVendorName(row) : null,
    contact: row.contact,
    item: row.item,
    amount,
    billingBasis: row.billing_basis,
    orderType: row.order_type,
    contractId: row.contract_id,
    withholdingRate: rate,
    withholdingThreshold: threshold,
    sortOrder: row.sort_order,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    payments: sorted.map((p) => serializePayment(p, byNo.get(p.installment_no))),
    summary: {
      percentageTotal: sorted.reduce((s, p) => s + (num(p.percentage) ?? 0), 0),
      effectiveTotal: computed.effectiveTotal,
      withheldTotal: computed.withheldTotal,
      unallocatedResidue: computed.unallocatedResidue,
      /** 已付實付合計（paid_amount）與其代扣。 */
      paidTotal,
      withheldPaidTotal: withheldPaid,
      ...subcontractProgress(amount, paidTotal + withheldPaid),
    },
  }
}

/* ──────────────────────────────────────────────────────────────────
 * 單一專案的載入
 * ────────────────────────────────────────────────────────────────── */

export async function loadSubcontracts(tenantId: string, projectId: string): Promise<SubcontractRow[]> {
  const { data, error } = await supabaseAdmin
    .from("project_subcontracts")
    .select(SUBCONTRACT_COLS)
    .eq("tenant_id", tenantId)
    .eq("project_id", projectId)
    .is("deleted_at", null)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true })
  if (error) throw new Error(`loadSubcontracts: ${error.message}`)
  return (data ?? []) as unknown as SubcontractRow[]
}

/** 一旦探到 `disbursement_id` 欄不存在（未套 0041）就記住，之後直接走退路，不每次多打一次。 */
let paymentDisbursementColMissing = false

export async function loadPayments(tenantId: string, subcontractIds: string[]): Promise<PaymentRow[]> {
  if (subcontractIds.length === 0) return []
  const select = (cols: string) =>
    supabaseAdmin
      .from("project_subcontract_payments")
      .select(cols)
      .eq("tenant_id", tenantId)
      .in("subcontract_id", subcontractIds)
      .order("installment_no", { ascending: true })
  let { data, error } = await select(paymentDisbursementColMissing ? PAYMENT_COLS_LEGACY : PAYMENT_COLS)
  if (error && !paymentDisbursementColMissing && isMissingColumnError(error)) {
    // 正式庫還沒套 0041：退回舊欄位集，行為與放款專區上線前一致。
    paymentDisbursementColMissing = true
    warnSchemaGapOnce("project_subcontract_payments.disbursement_id", error)
    ;({ data, error } = await select(PAYMENT_COLS_LEGACY))
  }
  if (error) throw new Error(`loadPayments: ${error.message}`)
  const rows = (data ?? []) as unknown as PaymentRow[]
  await attachDisbursementNos(tenantId, rows)
  return rows
}

/** 有 disbursement_id 的期款列補上單號（專案頁顯示「D-115-001」而不是 uuid）。 */
export async function attachDisbursementNos(tenantId: string, rows: PaymentRow[]): Promise<void> {
  const ids = uniq(rows.map((r) => r.disbursement_id))
  if (ids.length === 0) return
  const found = await batch<{ id: string; disbursement_no: string }>(
    "disbursements",
    "id, disbursement_no",
    tenantId,
    ids,
    "id",
    false,
  )
  const noById = new Map(found.map((d) => [d.id, d.disbursement_no]))
  for (const r of rows) {
    r.disbursement_no = r.disbursement_id ? (noById.get(r.disbursement_id) ?? null) : null
  }
}

export async function loadContractsLite(tenantId: string, projectId: string): Promise<ContractLite[]> {
  const { data, error } = await supabaseAdmin
    .from("contracts")
    .select(CONTRACT_LITE_COLS)
    .eq("tenant_id", tenantId)
    .eq("project_id", projectId)
    .is("deleted_at", null)
  if (error) throw new Error(`loadContractsLite: ${error.message}`)
  return (data ?? []) as ContractLite[]
}

export async function loadBillingRows(tenantId: string, projectId: string): Promise<BillingRow[]> {
  const { data, error } = await supabaseAdmin
    .from("project_billings")
    .select(BILLING_COLS)
    .eq("tenant_id", tenantId)
    .eq("project_id", projectId)
    .is("deleted_at", null)
    .order("installment_no", { ascending: true })
  if (error) throw new Error(`loadBillingRows: ${error.message}`)
  return (data ?? []) as BillingRow[]
}

export async function loadClient(tenantId: string, clientId: string | null): Promise<ClientRow | null> {
  if (!clientId) return null
  const { data, error } = await supabaseAdmin
    .from("clients")
    .select(CLIENT_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", clientId)
    .maybeSingle()
  if (error) throw new Error(`loadClient: ${error.message}`)
  return (data as ClientRow | null) ?? null
}

/** 把 billing 列轉成 money 的輸入（有效金額＋三個事件）。 */
export function toMoneyBilling(row: BillingRow) {
  return {
    kind: row.kind ?? "installment",
    effectiveAmount: effectiveBillingAmount(row),
    billedOn: row.billed_on,
    billedAmount: num(row.billed_amount),
    invoicedOn: row.invoiced_on ?? null,
    invoiceNo: row.invoice_no ?? null,
    receivedOn: row.received_on ?? null,
    receivedAmount: num(row.received_amount),
  }
}

export type ProjectFinanceBundle = {
  money: ProjectMoney
  contracts: ContractLite[]
  latestDocument: { id: string | null; docType: string; title: string | null; amount: number | null; signedOn: string | null } | null
  billings: BillingRow[]
  subcontracts: SubcontractRow[]
  payments: PaymentRow[]
}

/**
 * 一個專案的完整財務資料：分母（合約→報價單）、稅、期程、下包、損益。
 * finance 權限才呼叫；basic 使用者不該連算都算（算了再遮，等於多做一次查詢）。
 */
export async function loadProjectFinance(
  tenantId: string,
  projectId: string,
  otherExpenses: number,
  /** 只有最後試算才用到稅率；可給 promise，跟金流明細同時讀。 */
  settings: P3Settings | Promise<P3Settings>,
): Promise<ProjectFinanceBundle> {
  const [contracts, billings, subcontracts] = await Promise.all([
    loadContractsLite(tenantId, projectId),
    loadBillingRows(tenantId, projectId),
    loadSubcontracts(tenantId, projectId),
  ])
  const payments = await loadPayments(tenantId, subcontracts.map((s) => s.id))
  const { vatRate } = await settings
  const summary = summarizeContracts(contracts)
  const { amountUntaxed, amountSource } = resolveAmountUntaxed(summary.total, summary.latestQuotation, summary.quotationOnly)
  const money = computeMoney({
    amountUntaxed,
    amountSource,
    vatRate,
    billings: billings.map(toMoneyBilling),
    subcontracts: subcontracts.map((s) => ({ kind: s.kind, amount: num(s.amount) ?? 0 })),
    otherExpenses,
  })
  const latest = summary.latest
  return {
    money,
    contracts,
    latestDocument: latest
      ? {
          id: latest.id ?? null,
          docType: latest.doc_type,
          title: latest.title ?? null,
          amount: num(latest.amount as string | null),
          signedOn: latest.signed_on,
        }
      : null,
    billings,
    subcontracts,
    payments,
  }
}

export function serializeContractLite(c: ContractLite) {
  return {
    id: c.id ?? null,
    docType: c.doc_type,
    ourRole: c.our_role,
    title: c.title ?? null,
    amount: num(c.amount as string | null),
    isPrimary: c.is_primary ?? false,
    signedOn: c.signed_on,
    createdAt: c.created_at,
  }
}

/* ──────────────────────────────────────────────────────────────────
 * 年度總表（批次）
 * ────────────────────────────────────────────────────────────────── */

export type AnnualProjectRow = {
  id: string
  name: string
  code: string | null
  /** 合約編號（自由輸入，≠ code 專案序號；migration 0117）。舊資料／舊查詢沒有＝undefined。 */
  project_no?: string | null
  fiscal_year: number | null
  status: string
  kind: string
  reserved_at: string | null
  archived_at: string | null
  client_id: string | null
  lead_emp_id: string | null
  other_expenses: string | number | null
  created_at: string
  /** 開案日（A5）。可空：缺值時退回 created_at 的台北日期。 */
  opened_on: string | null
  /** 各科別協力技師，年度總表「簽證」欄使用。 */
  engineers: unknown
  /** 取代本案的新階段；與 archived_at 同時有值＝已鎖定的舊階段（project-lock.ts）。 */
  replaced_by_project_id?: string | null
}

export type AnnualRow = {
  seq: number
  projectId: string
  code: string | null
  /** 合約編號（自由輸入，≠ code 專案序號）；未設定＝null。總表／Excel 接在「專案單號」後面。 */
  projectNo: string | null
  /** 開案日（opened_on，缺值退回建立日的台北日期），民國寫法 'yyy.m.d'。 */
  dateRoc: string | null
  /** 開案日（opened_on ?? 建立日的台北日期），'YYYY-MM-DD'。也是月份分區塊的依據。 */
  createdOn: string
  clientName: string | null
  name: string
  kind: string
  reserved: boolean
  amountUntaxed: number | null
  amountSource: "contract" | "quotation" | null
  taxAmount: number | null
  amountTotal: number | null
  leadName: string | null
  note: string
  subcontractByDiscipline: Record<string, number>
  subcontractTotal: number
  technicianTotal: number
  billedTotal: number
  receivedTotal: number
  /** 有開票號碼或開票日的期款有效金額合計。 */
  invoicedTotal: number
  invoiceStatus: "未開票" | "部分開票" | "已全開票"
  contractStatus: "未簽約" | "已簽約"
  /** `科別：技師`，依租戶科別順序串接。 */
  engineerSignature: string
  billingProgressPct: number | null
  receiptProgressPct: number | null
  unreceived: number | null
  /** 未收比例（未收 ÷ 分母），排序用。 */
  unreceivedPct: number | null
  status: string
  archived: boolean
  installments: string
  installmentsBilled: number
  installmentsTotal: number
}

export type AnnualTotals = {
  count: number
  amountUntaxed: number
  taxAmount: number
  amountTotal: number
  billedTotal: number
  receivedTotal: number
  invoicedTotal: number
  unreceived: number
  subcontractTotal: number
  subcontractByDiscipline: Record<string, number>
}

export type AnnualBlock = {
  /** 'yyy.mm'（建立月份，民國） */
  month: string
  seqs: number[]
  subtotal: AnnualTotals
}

export type AnnualTable = {
  year: number
  rocYear: number
  sort: "code" | "unreceived_pct"
  disciplines: string[]
  rows: AnnualRow[]
  blocks: AnnualBlock[]
  totals: AnnualTotals
}

function emptyTotals(): AnnualTotals {
  return {
    count: 0,
    amountUntaxed: 0,
    taxAmount: 0,
    amountTotal: 0,
    billedTotal: 0,
    receivedTotal: 0,
    invoicedTotal: 0,
    unreceived: 0,
    subcontractTotal: 0,
    subcontractByDiscipline: {},
  }
}

function addTotals(t: AnnualTotals, r: AnnualRow): void {
  t.count += 1
  t.amountUntaxed += r.amountUntaxed ?? 0
  t.taxAmount += r.taxAmount ?? 0
  t.amountTotal += r.amountTotal ?? 0
  t.billedTotal += r.billedTotal
  t.receivedTotal += r.receivedTotal
  t.invoicedTotal += r.invoicedTotal
  t.unreceived += r.unreceived ?? 0
  t.subcontractTotal += r.subcontractTotal + r.technicianTotal
  for (const [k, v] of Object.entries(r.subcontractByDiscipline)) {
    t.subcontractByDiscipline[k] = (t.subcontractByDiscipline[k] ?? 0) + v
  }
}

function fmtMoney(n: number): string {
  return n.toLocaleString("en-US")
}

/** 舊階段列的備註：金額不是原合約，而是已請款的部分（其餘已移到新階段）。 */
export const ANNUAL_REPLACED_NOTE = "舊階段：金額以已請款計，其餘在新階段"

/** 沒有「顯示已封存」時的條件：未封存，或封存但已被新階段取代（舊階段的已請款與未收尾款仍要計入）。 */
export const VISIBLE_PROJECT_FILTER = "archived_at.is.null,replaced_by_project_id.not.is.null"

/**
 * I-4（2026-12-27；0807 L231、0914 L379）：年度總表預設要含**封存的結案／解約案**，否則年度總額少算。
 * 在 VISIBLE_PROJECT_FILTER 之外多列這兩種案情；其他封存（例如暫停中收起來的）仍要 includeArchived 才列。
 */
export const ANNUAL_PROJECT_FILTER = `${VISIBLE_PROJECT_FILTER},status.eq.closed,status.eq.terminated`

/**
 * 防重複採計：2026-11 以前的複製只在封存理由寫「已由 X 取代：…」、沒有 replaced_by_project_id，金額已整份移到新案。
 * 這種舊案不列進年度總表（有 replaced_by_project_id 的舊階段照列，金額只計已請款的部分）。
 */
export function isLegacyReplacedDuplicate(p: { archived_at: string | null; replaced_by_project_id?: string | null; archive_reason?: string | null }): boolean {
  return !!p.archived_at && !p.replaced_by_project_id && isDuplicateReplacedArchive(p.archive_reason)
}

/** 新階段的下包是從舊階段哪一列複製來的（migration 0128）。 */
export const SUBCONTRACT_SOURCE_COL = "copied_from_subcontract_id"

/** 沒有來源標記的下包列才用的比對鍵（廠商名稱可能改成名冊名稱，優先比廠商 id）。 */
function subcontractKey(s: Pick<SubcontractRow, "kind" | "discipline" | "vendor_id" | "vendor_name" | "item">): string {
  return [s.kind, (s.discipline ?? "").trim(), s.vendor_id?.toLowerCase() ?? (s.vendor_name ?? "").trim(), (s.item ?? "").trim()].join("|")
}

/** C2：母案追加減帳與子案同時存在時寫進年度總表備註的警告（前端／xlsx 都是原字串輸出）。 */
export const ANNUAL_DUPLICATE_COUNT_WARNING = "⚠ 母案追加減帳與子案可能重複採計，請擇一"

type AnnualInvoiceBilling = Pick<
  BillingRow,
  "billed_on" | "billed_amount" | "override_amount" | "calculated_amount" | "invoice_no" | "invoiced_on"
>

/** 年度總表的「已開發票」採金額口徑：只計有發票號碼或開票日的期款。 */
export function annualInvoicedTotal(billings: AnnualInvoiceBilling[]): number {
  return billings.reduce((total, billing) => {
    if (!billing.invoice_no && !billing.invoiced_on) return total
    return total + (effectiveBillingAmount(billing) ?? 0)
  }, 0)
}

type AnnualContract = Pick<ContractLite, "doc_type" | "our_role" | "signed_on">

/** 報價、我方定作或未簽日期都不算「已簽約」。 */
export function annualContractStatus(contracts: AnnualContract[]): "未簽約" | "已簽約" {
  return contracts.some((contract) => (
    contract.doc_type === "contract" && isOurContract(contract.our_role) && contract.signed_on !== null
  )) ? "已簽約" : "未簽約"
}

type AnnualEngineer = { name?: unknown } | null

/** 將 projects.engineers 轉成原總表單一「簽證」欄，設定內科別優先、額外科別隨後。 */
export function annualEngineerSignature(engineers: unknown, disciplines: string[]): string {
  if (!engineers || typeof engineers !== "object" || Array.isArray(engineers)) return ""
  const byDiscipline = engineers as Record<string, AnnualEngineer>
  const ordered = [...disciplines, ...Object.keys(byDiscipline).filter((key) => !disciplines.includes(key))]
  return ordered.flatMap((discipline) => {
    const rawName = byDiscipline[discipline]?.name
    const name = typeof rawName === "string" ? rawName.trim() : ""
    return name ? [`${discipline}：${name}`] : []
  }).join("、")
}

/**
 * 該歸屬年度的所有專案，一列一案，含 reserved 空列。封存的結案／解約案預設就列（I-4，否則年度總額少算）；
 * 其他封存案要 includeArchived；舊式複製留下、金額已整份移到新案的（isLegacyReplacedDuplicate）預設不列。
 * 被新階段取代的舊階段預設就列，金額以「已請款（含已開票未請款）」計，新舊階段相加＝原合約；
 * includeArchived 時同一套算法，不會重複計。
 * 分母／稅／進度全走 computeMoney，與單案頁一致。
 */
export async function buildAnnualTable(
  tenantId: string,
  year: number,
  opts: { sort: "code" | "unreceived_pct"; includeArchived: boolean; settings: P3Settings; /** 只列這些專案（後台公司切換）；省略＝全部。 */ projectIds?: ReadonlySet<string> },
): Promise<AnnualTable> {
  const tz = await getTenantTimezone(tenantId).catch(() => DEFAULT_TIMEZONE)
  const loaded = await readAll<AnnualProjectRow & { archive_reason: string | null }>(() => {
    const q = supabaseAdmin
      .from("projects")
      .select(`${ANNUAL_PROJECT_COLS}, archive_reason`, { count: "exact" })
      .eq("tenant_id", tenantId)
      .eq("fiscal_year", year)
      .is("deleted_at", null)
    return opts.includeArchived ? q : q.or(ANNUAL_PROJECT_FILTER)
  }, "buildAnnualTable (projects)")
  const projects = loaded.filter(
    (p) => (!opts.projectIds || opts.projectIds.has(p.id)) && (opts.includeArchived || !isLegacyReplacedDuplicate(p)),
  )
  const rows = await buildAnnualRows(tenantId, projects, opts.settings, tz)
  return assembleAnnualTable(year, rows, opts.sort, opts.settings)
}

/** 年度總表／專案列表共用的投影欄位（projects 表）。 */
export const ANNUAL_PROJECT_COLS =
  "id, name, code, project_no, fiscal_year, status, kind, reserved_at, archived_at, client_id, lead_emp_id, other_expenses, created_at, opened_on, engineers, replaced_by_project_id"

/**
 * 一案一列的總表欄位（未排序、seq 一律 0）。年度總表與「所有專案」列表（GET /projects?view=register）
 * 共用同一套算法，兩邊數字保證一致。不做權限遮罩——呼叫端自己決定誰看得到金額（見 maskRegisterRow）。
 */
export async function buildAnnualRows(
  tenantId: string,
  projects: AnnualProjectRow[],
  settings: P3Settings,
  tzIn?: string,
  /** 呼叫端已經讀過的合約／期款／客戶；省略＝自己讀。 */
  loaded?: ProjectMoneyRows,
): Promise<AnnualRow[]> {
  if (projects.length === 0) return []
  const tz = tzIn ?? (await getTenantTimezone(tenantId).catch(() => DEFAULT_TIMEZONE))
  const opts = { settings }
  const ids = projects.map((p) => p.id)

  const successorIds = uniq(projects.filter(isReplacedLocked).map((p) => p.replaced_by_project_id))
  const hasSource = successorIds.length > 0 && (await columnsExist("project_subcontracts", SUBCONTRACT_SOURCE_COL))
  const [{ contracts, billings, clients }, subcontracts, employees, children, successorSubs] = await Promise.all([
    loaded ?? loadProjectMoneyRows(tenantId, projects),
    batch<SubcontractRow>("project_subcontracts", SUBCONTRACT_COLS, tenantId, ids, "project_id", true),
    batch<{ id: string; name: string }>("employees", "id, name", tenantId, uniq(projects.map((p) => p.lead_emp_id)), "id", false),
    // C2 防呆用：哪些母案底下掛了子案（子案可能在別的歸屬年度或已封存，所以另查，不從本年的列推）。
    batch<{ parent_project_id: string }>("projects", "parent_project_id", tenantId, ids, "parent_project_id", true),
    // 舊階段的下包若已帶到新階段，只在新階段計一次。
    batch<SubcontractRow & { copied_from_subcontract_id?: string | null }>(
      "project_subcontracts", hasSource ? `${SUBCONTRACT_COLS}, ${SUBCONTRACT_SOURCE_COL}` : SUBCONTRACT_COLS, tenantId, successorIds, "project_id", true,
    ),
  ])
  const carriedSubs = groupBy(successorSubs, (s) => s.project_id)
  const clientName = new Map(clients.map((c) => [c.id, c.name]))
  const empName = new Map(employees.map((e) => [e.id, e.name]))
  const contractsBy = groupBy(contracts, (c) => c.project_id)
  const billingsBy = groupBy(billings, (b) => b.project_id)
  const subsBy = groupBy(subcontracts, (s) => s.project_id)
  const hasChildren = new Set(children.map((c) => c.parent_project_id))
  // 只有改過名的廠商才需要分「付清／未付清」，平常不多查。
  const settledSubs = await loadSettledSubcontractIds(
    tenantId, subcontracts.filter((s) => s.kind === "technician" && vendorRenamed(s)).map((s) => s.id),
  )

  const rows: AnnualRow[] = projects.map((p) => {
    const pc = contractsBy.get(p.id) ?? []
    const pb = billingsBy.get(p.id) ?? []
    const replaced = isReplacedLocked(p)
    const carried = replaced ? (carriedSubs.get(p.replaced_by_project_id as string) ?? []) : []
    const carriedIds = new Set(carried.map((s) => s.copied_from_subcontract_id).filter((id) => !!id))
    const carriedKeys = new Set(carried.filter((s) => !s.copied_from_subcontract_id).map(subcontractKey))
    const ps = (subsBy.get(p.id) ?? []).filter((s) => !carriedIds.has(s.id) && !carriedKeys.has(subcontractKey(s)))
    const summary = summarizeContracts(pc)
    const resolved = resolveAmountUntaxed(summary.total, summary.latestQuotation, summary.quotationOnly)
    const amountSource = resolved.amountSource
    const amountUntaxed = replaced ? claimedTotalOf(pb) : resolved.amountUntaxed
    const money = computeMoney({
      amountUntaxed,
      amountSource,
      vatRate: opts.settings.vatRate,
      billings: pb.map(toMoneyBilling),
      subcontracts: ps.map((s) => ({ kind: s.kind, amount: num(s.amount) ?? 0 })),
      otherExpenses: num(p.other_expenses) ?? 0,
    })
    const byDiscipline: Record<string, number> = {}
    const noteParts: string[] = replaced ? [ANNUAL_REPLACED_NOTE] : []
    if (money.billingProgressPct !== null) noteParts.push(`累計請款 ${money.billingProgressPct}%`)
    if (amountSource === "quotation") noteParts.push("金額為報價單")
    if (money.advanceBilledTotal > 0 || money.advanceReceivedTotal > 0) {
      noteParts.push(`公會代墊另計：已請款 ${fmtMoney(money.advanceBilledTotal)}、已收 ${fmtMoney(money.advanceReceivedTotal)}`)
    }
    // C2 防呆：合約變更的正路是「複製成子案＋封存母案」。母案自己掛著追加減帳
    // （change_order 已進母案分母）、底下又有子案（子案的合約另計）時，同一筆
    // 變更會在總表上被算兩次——不擋，但把警告寫進備註讓人擇一。
    if (
      !replaced &&
      (p.kind ?? "main") === "main" &&
      hasChildren.has(p.id) &&
      pc.some((c) => c.doc_type === "change_order" && isOurContract(c.our_role) && !c.deleted_at)
    ) {
      noteParts.push(ANNUAL_DUPLICATE_COUNT_WARNING)
    }
    for (const s of ps) {
      const amt = num(s.amount) ?? 0
      if (s.kind === "technician") {
        const vendor = (settledSubs.has(s.id) ? s.vendor_name : currentVendorName(s)) ?? s.discipline ?? "技師"
        noteParts.push(`應付${vendor} ${fmtMoney(amt)}`)
      } else {
        const key = s.discipline?.trim() || "未分類"
        byDiscipline[key] = (byDiscipline[key] ?? 0) + amt
      }
    }
    const installmentRows = pb.filter((b) => (b.kind ?? "installment") === "installment")
    const billedCount = installmentRows.filter((b) => b.billed_on).length
    // A5：客戶事後補 K 單，K 單／建立日那天不能當這欄的日期——優先用開案日
    // （opened_on），只有既有資料還沒補過才退回建立日的台北日期。
    const createdOn = p.opened_on ?? localDateKey(p.created_at, tz)
    const invoicedTotal = annualInvoicedTotal(pb.filter((b) => b.kind !== "guild_advance")) // 代墊款不算合約款的開票進度
    return {
      seq: 0,
      projectId: p.id,
      code: p.code,
      projectNo: p.project_no ?? null,
      dateRoc: rocDate(createdOn),
      createdOn,
      clientName: p.client_id ? (clientName.get(p.client_id) ?? null) : null,
      name: p.name,
      kind: p.kind ?? "main",
      reserved: p.reserved_at !== null,
      amountUntaxed: money.amountUntaxed,
      amountSource: money.amountSource,
      taxAmount: money.taxAmount,
      amountTotal: money.amountTotal,
      leadName: p.lead_emp_id ? (empName.get(p.lead_emp_id) ?? null) : null,
      note: noteParts.join("；"),
      subcontractByDiscipline: byDiscipline,
      subcontractTotal: money.subcontractTotal - money.technicianTotal,
      technicianTotal: money.technicianTotal,
      billedTotal: money.billedTotal,
      receivedTotal: money.receivedTotal,
      invoicedTotal,
      invoiceStatus: invoicedTotal <= 0
        ? "未開票"
        : money.amountUntaxed !== null && invoicedTotal >= money.amountUntaxed
          ? "已全開票"
          : "部分開票",
      contractStatus: annualContractStatus(pc),
      engineerSignature: annualEngineerSignature(p.engineers, opts.settings.disciplines),
      billingProgressPct: money.billingProgressPct,
      receiptProgressPct: money.receiptProgressPct,
      unreceived: money.unreceived,
      unreceivedPct: money.unreceived === null ? null : pct1(money.unreceived, money.amountUntaxed),
      status: p.status,
      archived: p.archived_at !== null,
      installments: `${billedCount}/${installmentRows.length}`,
      installmentsBilled: billedCount,
      installmentsTotal: installmentRows.length,
    }
  })
  return rows
}

/** 排序、編項次、依月份分區塊小計、算年度總計與科別欄順序。純函式。 */
export function assembleAnnualTable(
  year: number,
  rows: AnnualRow[],
  sort: "code" | "unreceived_pct",
  settings: Pick<P3Settings, "disciplines">,
): AnnualTable {
  const opts = { sort, settings }
  rows.sort((a, b) => {
    if (opts.sort === "unreceived_pct") {
      const pa = a.unreceivedPct
      const pb = b.unreceivedPct
      if (pa !== pb) {
        if (pa === null) return 1
        if (pb === null) return -1
        return pb - pa
      }
    }
    return compareCode(a.code, b.code) || a.createdOn.localeCompare(b.createdOn)
  })
  rows.forEach((r, i) => {
    r.seq = i + 1
  })

  // 區塊：依建立月份，月份升冪；同月內維持 rows 的順序。
  const blockMap = new Map<string, AnnualBlock>()
  const totals = emptyTotals()
  for (const r of rows) {
    const month = rocMonthKey(r.createdOn)
    let block = blockMap.get(month)
    if (!block) {
      block = { month, seqs: [], subtotal: emptyTotals() }
      blockMap.set(month, block)
    }
    block.seqs.push(r.seq)
    addTotals(block.subtotal, r)
    addTotals(totals, r)
  }
  const blocks = [...blockMap.values()].sort((a, b) => a.month.localeCompare(b.month))

  return {
    year,
    rocYear: year - 1911,
    sort: opts.sort,
    disciplines: annualDisciplines(opts.settings.disciplines, rows),
    rows,
    blocks,
    totals,
  }
}

/** 科別欄：租戶設定的順序在前，資料裡冒出來的其他科別接在後面。純函式。 */
export function annualDisciplines(configured: string[], rows: Pick<AnnualRow, "subcontractByDiscipline">[]): string[] {
  const seen = new Set<string>(configured)
  const extra: string[] = []
  for (const r of rows) {
    for (const k of Object.keys(r.subcontractByDiscipline)) {
      if (!seen.has(k)) {
        seen.add(k)
        extra.push(k)
      }
    }
  }
  return [...configured, ...extra]
}

/** 編號比較：同前綴／年度時按流水號的數值比，不然 `AT-115-10` 會排在 `AT-115-2` 前面。 */
export function compareCode(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  const pa = a.split("-")
  const pb = b.split("-")
  const n = Math.max(pa.length, pb.length)
  for (let i = 0; i < n; i++) {
    const x = pa[i] ?? ""
    const y = pb[i] ?? ""
    if (x === y) continue
    const nx = /^\d+$/.test(x) ? Number(x) : null
    const ny = /^\d+$/.test(y) ? Number(y) : null
    if (nx !== null && ny !== null) return nx - ny
    return x < y ? -1 : 1
  }
  return 0
}

export function uniq(ids: Array<string | null | undefined>): string[] {
  return [...new Set(ids.filter((v): v is string => !!v))]
}

export function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>()
  for (const r of rows) {
    const k = key(r)
    const arr = m.get(k)
    if (arr) arr.push(r)
    else m.set(k, [r])
  }
  return m
}

type ReadResult = { data: unknown; error: { message: string } | null; count?: number | null }
type ReadQuery = PromiseLike<ReadResult> & { order(column: string, opts: { ascending: boolean }): { range(from: number, to: number): PromiseLike<ReadResult> } }

/**
 * 讀完整個查詢，不受 PostgREST max-rows（1000）靜默截斷。`query()` 每次要回新的 builder，並帶 count: "exact"。
 *
 * 一次讀得完就照原本的查詢回傳，不加排序：同簽訂日、同建立時間的合約是取先讀到的那張（project-money.ts newer），
 * 硬改成依 id 排序可能讓分母換一張。讀不完才改用 selectAllPages 依 id 分頁重讀。
 */
async function readAll<T>(query: () => unknown, label: string): Promise<T[]> {
  const { data, error, count } = await (query() as ReadQuery)
  if (error) throw new Error(`${label}: ${error.message}`)
  const rows = (data ?? []) as T[]
  if (typeof count !== "number" || count <= rows.length) return rows
  return selectAllPages<T>((from, to) => (query() as ReadQuery).order("id", { ascending: true }).range(from, to), label)
}

/** `.in()` 有 URL 長度上限，分批撈；每批都讀完（一批 200 案的期別可能超過 1000 列）。放款專區（services/disbursements.ts）也用這三個 helper。 */
export async function batch<T>(
  table: string,
  cols: string,
  tenantId: string,
  ids: string[],
  column: string,
  softDeleted: boolean,
): Promise<T[]> {
  const out: T[] = []
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200)
    const rows = await readAll<T>(() => {
      const q = supabaseAdmin.from(table).select(cols, { count: "exact" }).eq("tenant_id", tenantId).in(column, chunk)
      return softDeleted ? q.is("deleted_at", null) : q
    }, `annual batch(${table})`)
    out.push(...rows)
  }
  return out
}

/* ──────────────────────────────────────────────────────────────────
 * 未收款清單（批次）
 * ────────────────────────────────────────────────────────────────── */

export type ReceivableRow = {
  projectId: string
  code: string | null
  /** 合約編號（自由輸入，≠ code 專案序號）；應收關鍵字可搜。 */
  projectNo: string | null
  projectName: string
  clientName: string | null
  /** null＝這案還沒建付款階段（I-6，noBillings=true；整案一列，installmentNo=0）。 */
  billingId: string | null
  installmentNo: number
  kind: string
  milestone: string | null
  /** 付款階段的「預計日」；只供顯示，不影響逾期與排序。 */
  plannedOn: string | null
  percentage: number | null
  amount: number | null
  billedOn: string | null
  invoiceNo: string | null
  invoicedOn: string | null
  receivedOn: string | null
  receivedAmount: number | null
  unreceived: number | null
  overdueDays: number | null
  projectUnreceivedPct: number | null
  projectCode: string | null
  /**
   * 該案已封存（archived_at 非 null）。C2 複製案預設封存原案，但原案已請款未收的
   * 期別還是要追——封存是「列表要不要看到」，不是「錢不用收了」。未封存 ∪ 封存但
   * 仍有未收的專案都列，前端以灰標區分。
   */
  archived: boolean
  /** 歸屬年度（年度篩選用）。 */
  fiscalYear: number | null
  /** 開案日期（沒填退回建立日；依日期排序用）。 */
  projectOpenedOn: string | null
  /** 尚未建付款階段的案（includeNoBillings 才會有）：amount／unreceived＝整案未稅合約額（未知 null）。 */
  noBillings?: boolean
}

type ReceivableProject = { id: string; name: string; code: string | null; project_no?: string | null; client_id: string | null; archived_at: string | null; replaced_by_project_id?: string | null; fiscal_year?: number | null; opened_on?: string | null; created_at?: string; status?: string; reserved_at?: string | null }

/** 一批專案算錢要用的合約、期款、客戶名。 */
export type ProjectMoneyRows = {
  contracts: Array<ContractLite & { project_id: string }>
  billings: BillingRow[]
  clients: Array<{ id: string; name: string }>
}

export async function loadProjectMoneyRows(tenantId: string, projects: ReadonlyArray<{ id: string; client_id: string | null }>): Promise<ProjectMoneyRows> {
  const ids = projects.map((p) => p.id)
  const [contracts, billings, clients] = await Promise.all([
    batch<ContractLite & { project_id: string }>("contracts", CONTRACT_LITE_COLS, tenantId, ids, "project_id", true),
    batch<BillingRow>("project_billings", BILLING_COLS, tenantId, ids, "project_id", true),
    batch<{ id: string; name: string }>("clients", "id, name", tenantId, uniq(projects.map((p) => p.client_id)), "id", false),
  ])
  return { contracts, billings, clients }
}

export async function buildReceivables(
  tenantId: string,
  opts: {
    projectIds: Set<string> | null
    status: "open" | "all"
    today: string
    settings: P3Settings
    /**
     * I-6：連「還沒建付款階段」的案也列（一案一列、billingId=null），催款清單才不會漏掉整案沒請過款的。
     * 選用：只有催款清單要；現金流、看板、首頁卡片照舊只看期別。
     */
    includeNoBillings?: boolean
    /** 呼叫端已經讀過的專案與合約／期款／客戶（首頁專案卡與 buildAnnualRows 共用）；省略＝自己讀。 */
    loaded?: { projects: readonly ReceivableProject[]; rows: ProjectMoneyRows }
  },
): Promise<ReceivableRow[]> {
  const all =
    opts.loaded?.projects ??
    (await readAll<ReceivableProject>(
      () =>
        supabaseAdmin
          .from("projects")
          .select("id, name, code, project_no, client_id, archived_at, replaced_by_project_id, fiscal_year, opened_on, created_at, status, reserved_at", { count: "exact" })
          .eq("tenant_id", tenantId)
          .is("deleted_at", null),
      "buildReceivables (projects)",
    ))
  const projects = all
    .filter((p) => opts.projectIds === null || opts.projectIds.has(p.id))
  if (projects.length === 0) return []

  const { contracts, billings, clients } = opts.loaded?.rows ?? (await loadProjectMoneyRows(tenantId, projects))
  const clientName = new Map(clients.map((c) => [c.id, c.name]))
  const contractsBy = groupBy(contracts, (c) => c.project_id)
  const billingsBy = groupBy(billings, (b) => b.project_id)

  const rows: ReceivableRow[] = []
  for (const p of projects) {
    const replaced = isReplacedLocked(p)
    // 舊階段還沒請款、沒開票的期款已經移到新階段，不再是這一案的應收。
    const pb = (billingsBy.get(p.id) ?? []).filter((b) => !replaced || !!b.billed_on || isInvoicedBilling(b) || !!b.received_on)
    const projectCols = { fiscalYear: p.fiscal_year ?? null, projectOpenedOn: p.opened_on ?? p.created_at?.slice(0, 10) ?? null }
    if (pb.length === 0) {
      // 沒建期款：只列還在的案（封存、空號、解約的不追）；合約額是 0 的沒有錢可追。
      if (!opts.includeNoBillings || p.archived_at || p.reserved_at || p.status === "terminated") continue
      const s = summarizeContracts(contractsBy.get(p.id) ?? [])
      const amount = resolveAmountUntaxed(s.total, s.latestQuotation, s.quotationOnly).amountUntaxed
      if (amount !== null && amount <= 0) continue
      rows.push({
        projectId: p.id, code: p.code, projectNo: p.project_no ?? null, projectName: p.name,
        clientName: p.client_id ? (clientName.get(p.client_id) ?? null) : null,
        billingId: null, installmentNo: 0, kind: "installment", milestone: null, plannedOn: null, percentage: null,
        amount, billedOn: null, invoiceNo: null, invoicedOn: null, receivedOn: null, receivedAmount: null, unreceived: amount,
        overdueDays: null, projectUnreceivedPct: amount === null ? null : 100, projectCode: p.code, archived: false,
        noBillings: true, ...projectCols,
      })
      continue
    }
    const archived = p.archived_at !== null
    // 封存案只在「仍有未收」時列（open 期別＝未入帳或部分入帳）；已收完的封存案照舊不出現，
    // 不管 status=open|all——封存本來就是要它從清單消失，例外只給還沒收到的錢。
    if (archived) {
      const hasOpen = pb.some((b) => {
        const amount = effectiveBillingAmount(b)
        const received = b.received_on ? (num(b.received_amount) ?? 0) : 0
        const unreceived = amount === null ? null : Math.max(0, amount - received)
        return b.received_on === null || (unreceived !== null && unreceived > 0)
      })
      if (!hasOpen) continue
    }
    const summary = summarizeContracts(contractsBy.get(p.id) ?? [])
    const resolved = resolveAmountUntaxed(summary.total, summary.latestQuotation, summary.quotationOnly)
    const amountSource = resolved.amountSource
    const amountUntaxed = replaced ? claimedTotalOf(pb) : resolved.amountUntaxed
    const money = computeMoney({
      amountUntaxed,
      amountSource,
      vatRate: opts.settings.vatRate,
      billings: pb.map(toMoneyBilling),
      subcontracts: [],
      otherExpenses: 0,
    })
    const projectPct = money.unreceived === null ? null : pct1(money.unreceived, money.amountUntaxed)
    for (const b of pb) {
      const amount = effectiveBillingAmount(b)
      const received = b.received_on ? (num(b.received_amount) ?? 0) : 0
      const unreceived = amount === null ? null : Math.max(0, amount - received)
      const open = b.received_on === null || (unreceived !== null && unreceived > 0)
      if (opts.status === "open" && !open) continue
      rows.push({
        projectId: p.id,
        code: p.code,
        projectNo: p.project_no ?? null,
        projectName: p.name,
        clientName: p.client_id ? (clientName.get(p.client_id) ?? null) : null,
        billingId: b.id,
        installmentNo: b.installment_no,
        kind: b.kind ?? "installment",
        milestone: b.milestone,
        plannedOn: b.planned_on ?? null,
        percentage: num(b.percentage),
        amount,
        billedOn: b.billed_on,
        invoiceNo: b.invoice_no ?? null,
        invoicedOn: b.invoiced_on ?? null,
        receivedOn: b.received_on ?? null,
        receivedAmount: b.received_on ? num(b.received_amount) : null,
        unreceived,
        // 這裡的基準固定 'invoiced'（routes/projects-annual.ts 會依租戶設定再算一次覆蓋）；
        // unreceived 要帶：部分入帳的期別不算已收，逾期照算（B 批次問題 2）。
        overdueDays: overdueDays(b.invoiced_on ?? null, b.received_on ?? null, opts.today, "invoiced", null, unreceived),
        projectUnreceivedPct: projectPct,
        projectCode: p.code,
        archived,
        ...projectCols,
      })
    }
  }
  rows.sort(compareReceivables)
  return rows
}
