import { breakdownCols, withBreakdown } from "../lib/payslip-breakdown.js"
import { chunk, fetchAllPages, selectAllPages } from "../lib/select-all-pages.js"
import { columnsExist, isMissingTableError, tablesExist } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { sentLatest } from "./payslip-mail.js"

/**
 * 發薪紀錄（2026-12-27，migration 0219）：哪天發、現金或匯款、發多少，以及年底每人全年加總（報稅用）。
 * 只讀已定案的薪資單，不改薪資計算。金額一律以「分」為整數比較，避免浮點誤差。
 */

export const PAYMENT_METHODS = ["transfer", "cash"] as const
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]

export const payrollPaymentsReady = () => tablesExist("payroll_payments")
export const PAYMENTS_MIGRATION_BODY = {
  error: "migration_required",
  migration: "0219",
  message: "發薪紀錄要先套用資料庫更新 0219",
}

export interface PaymentRow {
  id: string
  employee_id: string
  period: string
  payslip_id: string | null
  paid_on: string
  method: PaymentMethod
  amount: string | number
  note: string | null
  voided_at?: string | null
}
export const PAYMENT_COLS = "id, employee_id, period, payslip_id, paid_on, method, amount, note, voided_at"

type Numeric = string | number | null | undefined
export const amountOf = (v: Numeric): number => {
  const x = Number(v ?? 0)
  return Number.isFinite(x) ? x : 0
}
const cents = (v: Numeric) => Math.round(amountOf(v) * 100)
const sumAmounts = (values: Numeric[]) => values.reduce<number>((s, v) => s + cents(v), 0) / 100

/** 實發：breakdown.net；舊資料沒有就等於應發。 */
export function payslipNet(p: { breakdown: unknown; gross: Numeric }): number {
  const net = (p.breakdown as { net?: unknown } | null)?.net
  return typeof net === "number" && Number.isFinite(net) ? net : amountOf(p.gross)
}

export interface ConfirmEntry {
  employeeId: string
  method: PaymentMethod
  /** 省略＝這個人還沒付的全部。 */
  amount?: number
}
export type ConfirmSkipReason = "no_payslip" | "not_finalized" | "nothing_to_pay" | "already_paid" | "exceeds_net"
export interface ConfirmPlan {
  inserts: Array<{ employeeId: string; payslipId: string; method: PaymentMethod; amount: number }>
  skipped: Array<{ employeeId: string; reason: ConfirmSkipReason }>
}

/** 這次要記哪幾筆（純函式）：只收已定案的薪資單，同一人累計不超過實發。 */
export function planConfirm(
  entries: ConfirmEntry[],
  payslips: Array<{ id: string; employee_id: string; status: string; gross: Numeric; breakdown: unknown }>,
  existing: Array<Pick<PaymentRow, "employee_id" | "amount">>,
): ConfirmPlan {
  const slipOf = new Map(payslips.map((p) => [p.employee_id, p]))
  const paid = new Map<string, number>()
  for (const p of existing) paid.set(p.employee_id, (paid.get(p.employee_id) ?? 0) + cents(p.amount))
  const plan: ConfirmPlan = { inserts: [], skipped: [] }
  for (const e of entries) {
    const slip = slipOf.get(e.employeeId)
    const skip = (reason: ConfirmSkipReason) => plan.skipped.push({ employeeId: e.employeeId, reason })
    if (!slip) { skip("no_payslip"); continue }
    if (slip.status !== "finalized") { skip("not_finalized"); continue }
    const net = cents(payslipNet(slip))
    const already = paid.get(e.employeeId) ?? 0
    if (net <= 0) { skip("nothing_to_pay"); continue }
    if (already >= net) { skip("already_paid"); continue }
    const amount = e.amount === undefined ? net - already : cents(e.amount)
    if (already + amount > net) { skip("exceeds_net"); continue }
    paid.set(e.employeeId, already + amount)
    plan.inserts.push({ employeeId: e.employeeId, payslipId: slip.id, method: e.method, amount: amount / 100 })
  }
  return plan
}

interface PayslipLite {
  id: string
  employee_id: string
  period: string
  status: string
  gross: Numeric
  breakdown: Record<string, unknown> | null
  updated_at: string | null
  sent_at?: string | null
}
interface EmployeeLite {
  id: string
  name: string | null
  emp_no: string | null
}

/** 這裡會用到的 breakdown 鍵：實發、全年加總的四項扣款。 */
const SLIP_KEYS = ["net", "incomeTax", "laborInsurance", "healthInsurance", "pensionVoluntary"] as const

/** 薪資單欄位（sent_at 要套過遷移才有）。 */
async function payslipLiteCols(): Promise<string> {
  return `id, employee_id, period, status, gross, updated_at${(await columnsExist("payslips", "sent_at")) ? ", sent_at" : ""}, ${breakdownCols(SLIP_KEYS)}`
}
const toLite = (rows: object[]): PayslipLite[] => rows.map((r) => withBreakdown(r, SLIP_KEYS) as unknown as PayslipLite)

export async function loadPeriodPayslips(tenantId: string, period: string): Promise<PayslipLite[]> {
  const cols = await payslipLiteCols()
  return toLite(
    await selectAllPages<object>(
      (from, to) => supabaseAdmin.from("payslips").select(cols).eq("tenant_id", tenantId).eq("period", period).order("id", { ascending: true }).range(from, to),
      "payroll-payments (payslips)",
    ),
  )
}

/** 某月有效（未作廢）的發薪紀錄。 */
export async function loadPeriodPayments(tenantId: string, period: string): Promise<PaymentRow[]> {
  return selectAllPages<PaymentRow>(
    (from, to) =>
      supabaseAdmin.from("payroll_payments").select(PAYMENT_COLS).eq("tenant_id", tenantId).eq("period", period)
        .is("voided_at", null).order("id", { ascending: true }).range(from, to),
    "payroll-payments (period)",
  )
}

async function loadEmployees(tenantId: string): Promise<Map<string, EmployeeLite>> {
  const rows = await selectAllPages<EmployeeLite>(
    (from, to) => supabaseAdmin.from("employees").select("id, name, emp_no").eq("tenant_id", tenantId).order("id", { ascending: true }).range(from, to),
    "payroll-payments (employees)",
  )
  return new Map(rows.map((e) => [e.id, e]))
}

const byEmployeeNo = <T extends { empNo: string | null; name: string }>(a: T, b: T) =>
  (a.empNo ?? "").localeCompare(b.empNo ?? "", "en", { numeric: true }) || a.name.localeCompare(b.name)

/** 發薪頁：該月每張薪資單的實發、已付、還沒付，與逐筆紀錄。 */
export async function periodPaymentView(tenantId: string, period: string) {
  const [slips, payments, employees, history] = await Promise.all([
    loadPeriodPayslips(tenantId, period),
    loadPeriodPayments(tenantId, period),
    loadEmployees(tenantId),
    // 上次用哪種方式付：帶成預設值，不必每月重選。
    supabaseAdmin.from("payroll_payments").select("employee_id, method, period").eq("tenant_id", tenantId)
      .is("voided_at", null).lt("period", period).order("period", { ascending: false }).limit(1000),
  ])
  if (history.error) throw new Error(`payroll-payments (history): ${history.error.message}`)
  const lastMethod = new Map<string, PaymentMethod>()
  for (const h of (history.data ?? []) as Array<{ employee_id: string; method: PaymentMethod }>) {
    if (!lastMethod.has(h.employee_id)) lastMethod.set(h.employee_id, h.method)
  }
  const slipOf = new Map(slips.map((s) => [s.employee_id, s]))
  const ids = [...new Set([...slips.map((s) => s.employee_id), ...payments.map((p) => p.employee_id)])]
  return ids
    .map((id) => {
      const slip = slipOf.get(id)
      const mine = payments.filter((p) => p.employee_id === id)
      const net = slip ? payslipNet(slip) : 0
      const paid = sumAmounts(mine.map((p) => p.amount))
      return {
        employeeId: id,
        name: employees.get(id)?.name ?? id.slice(0, 8),
        empNo: employees.get(id)?.emp_no ?? null,
        payslipId: slip?.id ?? null,
        finalized: slip?.status === "finalized",
        net,
        paid,
        /** 還沒付的；負數＝付得比實發多（薪資單付款後又改過）。 */
        remaining: (cents(net) - cents(paid)) / 100,
        emailed: slip ? sentLatest(slip) : false,
        defaultMethod: lastMethod.get(id) ?? "transfer",
        payments: mine.map((p) => ({ id: p.id, paidOn: p.paid_on, method: p.method, amount: amountOf(p.amount), note: p.note })),
      }
    })
    .sort(byEmployeeNo)
}

// ───────────────────────────── 全年加總 ─────────────────────────────

export interface AnnualPaymentLine {
  employeeId: string
  empNo: string | null
  name: string
  paidOn: string
  kind: "salary" | "festival" | "overtime"
  /** 薪資月份，或三節名稱等說明。 */
  label: string
  method: PaymentMethod
  amount: number
}
export interface AnnualPersonTotal {
  employeeId: string
  empNo: string | null
  name: string
  salaryTransfer: number
  salaryCash: number
  /** 薪資實付（匯款＋現金）。 */
  salaryPaid: number
  /** 這一年付的那些月份：薪資單應發合計、所得稅代扣、勞保自付、健保自付、勞退自提。 */
  gross: number
  incomeTax: number
  laborInsurance: number
  healthInsurance: number
  pensionVoluntary: number
  festivalCash: number
  overtimeCash: number
  /** 全年給付合計＝薪資實付＋三節獎金＋加班另計現金。 */
  totalPaid: number
}
export interface AnnualReport {
  year: number
  people: AnnualPersonTotal[]
  lines: AnnualPaymentLine[]
  /** 薪資月份在這一年、已定案但沒記（或沒記滿）發薪紀錄的，加總會少算這些人。 */
  missing: Array<{ employeeId: string; empNo: string | null; name: string; period: string; remaining: number }>
}

const FESTIVAL_NAMES: Record<string, string> = { lunar_new_year: "春節獎金", dragon_boat: "端午獎金", mid_autumn: "中秋獎金", other: "其他節金" }

/** 選用的現金給付表：環境沒有這張表就當沒有。 */
async function optionalRows<T>(label: string, build: Parameters<typeof fetchAllPages>[0]): Promise<T[]> {
  const { data, error } = await fetchAllPages<T>(build, label)
  if (!error) return data
  if (isMissingTableError(error)) return []
  throw new Error(`${label}: ${error.message}`)
}

/** 某年（以**給付日**歸年）每人加總與逐筆明細。 */
export async function buildAnnualReport(tenantId: string, year: number): Promise<AnnualReport> {
  const [start, end] = [`${year}-01-01`, `${year}-12-31`]
  const slipCols = await payslipLiteCols()
  const [payments, employees, festivals, overtime, yearSlips] = await Promise.all([
    selectAllPages<PaymentRow>(
      (from, to) => supabaseAdmin.from("payroll_payments").select(PAYMENT_COLS).eq("tenant_id", tenantId).is("voided_at", null)
        .gte("paid_on", start).lte("paid_on", end).order("id", { ascending: true }).range(from, to),
      "annual payments",
    ),
    loadEmployees(tenantId),
    optionalRows<{ employee_id: string; festival: string; year: number; final_amount: Numeric; paid_on: string }>("annual festival", (from, to) =>
      supabaseAdmin.from("festival_bonuses").select("employee_id, festival, year, final_amount, paid_on").eq("tenant_id", tenantId).eq("status", "paid")
        .gte("paid_on", start).lte("paid_on", end).order("id", { ascending: true }).range(from, to)),
    optionalRows<{ employee_id: string; period: string; amount: Numeric; paid_on: string }>("annual overtime", (from, to) =>
      supabaseAdmin.from("overtime_settlements").select("employee_id, period, amount, paid_on").eq("tenant_id", tenantId).eq("status", "paid").eq("channel", "cash")
        .gte("paid_on", start).lte("paid_on", end).order("id", { ascending: true }).range(from, to)),
    selectAllPages<object>(
      (from, to) => supabaseAdmin.from("payslips").select(slipCols).eq("tenant_id", tenantId).eq("status", "finalized")
        .gte("period", `${year}-01`).lte("period", `${year}-12`).order("id", { ascending: true }).range(from, to),
      "annual payslips",
    ).then(toLite),
  ])

  // 今年付、但薪資月份不在今年的（例：1 月付去年 12 月）：薪資單另外撈。
  const slips = new Map(yearSlips.map((s) => [s.id, s]))
  const extraIds = [...new Set(payments.map((p) => p.payslip_id).filter((id): id is string => !!id && !slips.has(id)))]
  for (const ids of chunk(extraIds)) {
    const { data, error } = await supabaseAdmin.from("payslips").select(slipCols).eq("tenant_id", tenantId).in("id", ids)
    if (error) throw new Error(`annual payslips (extra): ${error.message}`)
    for (const s of toLite((data ?? []) as unknown as object[])) slips.set(s.id, s)
  }
  // 今年薪資月份的全部付款（含明年才付的）與這些薪資單最早的給付日：判斷漏記、把應發只算進第一次給付那一年。
  const slipIds = [...slips.keys()]
  const allPayments: PaymentRow[] = []
  for (const ids of chunk(slipIds)) {
    const { data, error } = await supabaseAdmin.from("payroll_payments").select(PAYMENT_COLS).eq("tenant_id", tenantId).is("voided_at", null).in("payslip_id", ids)
    if (error) throw new Error(`annual payments (by payslip): ${error.message}`)
    allPayments.push(...((data ?? []) as unknown as PaymentRow[]))
  }

  const nameOf = (id: string) => ({ empNo: employees.get(id)?.emp_no ?? null, name: employees.get(id)?.name ?? id.slice(0, 8) })
  const lines: AnnualPaymentLine[] = [
    ...payments.map((p) => ({ employeeId: p.employee_id, ...nameOf(p.employee_id), paidOn: p.paid_on, kind: "salary" as const, label: `${p.period} 薪資`, method: p.method, amount: amountOf(p.amount) })),
    ...festivals.map((f) => ({ employeeId: f.employee_id, ...nameOf(f.employee_id), paidOn: f.paid_on, kind: "festival" as const, label: `${f.year} ${FESTIVAL_NAMES[f.festival] ?? f.festival}`, method: "cash" as const, amount: amountOf(f.final_amount) })),
    ...overtime.map((o) => ({ employeeId: o.employee_id, ...nameOf(o.employee_id), paidOn: o.paid_on, kind: "overtime" as const, label: `${o.period} 加班另計`, method: "cash" as const, amount: amountOf(o.amount) })),
  ].filter((l) => l.amount !== 0)
  lines.sort((a, b) => byEmployeeNo(a, b) || a.paidOn.localeCompare(b.paidOn))

  const firstPaid = new Map<string, string>()
  const paidBySlip = new Map<string, number>()
  for (const p of allPayments) {
    if (!p.payslip_id) continue
    paidBySlip.set(p.payslip_id, (paidBySlip.get(p.payslip_id) ?? 0) + cents(p.amount))
    const prev = firstPaid.get(p.payslip_id)
    if (!prev || p.paid_on < prev) firstPaid.set(p.payslip_id, p.paid_on)
  }
  const slipsOf = new Map<string, PayslipLite[]>()
  for (const [id, first] of firstPaid) {
    const slip = slips.get(id)
    if (!slip || !first.startsWith(`${year}-`)) continue
    slipsOf.set(slip.employee_id, [...(slipsOf.get(slip.employee_id) ?? []), slip])
  }

  const people = [...new Set(lines.map((l) => l.employeeId))].map((id): AnnualPersonTotal => {
    const mine = lines.filter((l) => l.employeeId === id)
    const pick = (kind: AnnualPaymentLine["kind"], method?: PaymentMethod) =>
      sumAmounts(mine.filter((l) => l.kind === kind && (!method || l.method === method)).map((l) => l.amount))
    const own = slipsOf.get(id) ?? []
    const fromBreakdown = (key: string) => sumAmounts(own.map((s) => s.breakdown?.[key] as Numeric))
    return {
      employeeId: id,
      ...nameOf(id),
      salaryTransfer: pick("salary", "transfer"),
      salaryCash: pick("salary", "cash"),
      salaryPaid: pick("salary"),
      gross: sumAmounts(own.map((s) => s.gross)),
      incomeTax: fromBreakdown("incomeTax"),
      laborInsurance: fromBreakdown("laborInsurance"),
      healthInsurance: fromBreakdown("healthInsurance"),
      pensionVoluntary: fromBreakdown("pensionVoluntary"),
      festivalCash: pick("festival"),
      overtimeCash: pick("overtime"),
      totalPaid: sumAmounts(mine.map((l) => l.amount)),
    }
  }).sort(byEmployeeNo)

  const missing = yearSlips
    .map((s) => ({ employeeId: s.employee_id, ...nameOf(s.employee_id), period: s.period, remaining: (cents(payslipNet(s)) - (paidBySlip.get(s.id) ?? 0)) / 100 }))
    .filter((m) => m.remaining > 0)
    .sort((a, b) => a.period.localeCompare(b.period) || byEmployeeNo(a, b))

  return { year, people, lines, missing }
}
