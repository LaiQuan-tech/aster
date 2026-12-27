import { supabaseAdmin } from "../lib/supabase.js"
import { chunk, selectAllPages } from "../lib/select-all-pages.js"
import { overdueBasisOf } from "./boss-summary.js"
import { companyProjectIds, type CompanyScope } from "./company-scope.js"
import {
  BILLING_COLS,
  companyResolver,
  DISBURSEMENT_COLS,
  fetchByIds,
  loadGroupOverviewData,
  loadLegacySubcontractPayments,
  monthOfDate,
  periodOf,
  UNASSIGNED_COMPANY_ID,
  UNASSIGNED_COMPANY_NAME,
  type BillingInputRow,
  type ClientInputRow,
  type DisbursementInputRow,
  type LegacySubcontractPaymentInputRow,
  type OverviewPeriod,
  type ProjectInputRow,
  type UndatedReceivedRow,
  type VendorInputRow,
} from "./group-overview.js"
import { buildReceivables, loadP3Settings, type ReceivableRow } from "./project-application-store.js"
import { loadTenantCompanies, type CompanyLite } from "./project-company.js"
import { disbursementGrossCents, subcontractPaymentGrossCents } from "./project-gross-profit.js"
import { overdueDays, receivableState, type OverdueBasis } from "./project-money.js"

/**
 * 款項往來（2026-12-27 業主：「集團專案每筆款項匯出＆收入的狀況」）：把每筆收入與匯出排成一張表。唯讀。
 *
 * 口徑一律沿用既有頁面，不另立規則：
 *   • 已收、已匯款＝集團總覽（services/group-overview.ts）的同一批資料：入帳金額（未稅，依入帳日）、
 *     放款代扣前毛額（依匯款日，另含沒走放款單的已付複委託款）。`counted` 的列加總＝集團總覽同期間的收入／支出。
 *   • 未收＝應收頁（buildReceivables open）的期別，狀態用 receivableState、逾期起算日用租戶設定；
 *     日期＝請款日，沒有就用開票日，再沒有就是「沒有日期」。
 *   • 還沒匯出的放款單（草稿／待簽核／已核准）沒有匯款日 → 「沒有日期」。作廢不列。
 *   • 關係企業往來照列但不計入合計（集團總覽的集團合計同樣剔除）。
 *   • 沒有日期的列不受年度／月份影響，一律列出、不計入合計。
 */

export type CashflowStatus = "received" | "unbilled" | "billed" | "invoiced" | "overdue" | "draft" | "pending_approval" | "approved" | "paid"

export type CashflowRow = {
  id: string
  direction: "in" | "out"
  /** 'YYYY-MM-DD'；null＝沒有日期。 */
  date: string | null
  status: CashflowStatus
  companyId: string
  companyName: string
  /** 一張放款單可能分攤到多個專案。 */
  projects: Array<{ id: string; code: string | null; name: string }>
  /** 期別或用途。 */
  item: string
  /** 客戶或收款方。 */
  party: string
  /** 收入＝未稅；匯出＝代扣前毛額；null＝這一期的金額還沒定（沒有合約金額）。 */
  amount: number | null
  /** 匯出的代扣金額（實際匯出＝amount − withheld）；收入為 0。 */
  withheld: number
  overdueDays: number | null
  affiliate: boolean
  /** 計入合計＝已收／已匯款、有日期、不是關係企業往來。 */
  counted: boolean
  ref: { type: "project" | "disbursement"; id: string }
}

export type CashflowInput = {
  companies: readonly CompanyLite[]
  /** 有入帳日的期別。 */
  received: readonly BillingInputRow[]
  /** 有入帳金額、沒有入帳日的期別。 */
  undatedReceived?: readonly UndatedReceivedRow[]
  /** 任何狀態的放款單（作廢會略過）。 */
  disbursements: readonly DisbursementInputRow[]
  legacy: readonly LegacySubcontractPaymentInputRow[]
  allocations: ReadonlyArray<{ disbursement_id: string; project_id: string }>
  projects: readonly ProjectInputRow[]
  clients: readonly ClientInputRow[]
  vendors: readonly VendorInputRow[]
  receivables?: readonly ReceivableRow[]
  basis?: OverdueBasis
  today: string
}

const uniq = (ids: ReadonlyArray<string | null | undefined>): string[] => [...new Set(ids.filter((v): v is string => !!v))]
const toCents = (v: number | string | null | undefined): number => {
  const n = typeof v === "string" ? parseFloat(v) : (v ?? 0)
  return Number.isFinite(n) ? Math.round(n * 100) : 0
}

const installmentItem = (no: number | null | undefined, milestone: string | null | undefined): string =>
  [no ? `第 ${no} 期` : "", milestone?.trim() ?? ""].filter(Boolean).join(" ") || "請款"

/** 日期新的在前、沒有日期的在最後；同一天金額大的在前。 */
function compareRows(a: CashflowRow, b: CashflowRow): number {
  if (a.date !== b.date) {
    if (a.date === null) return 1
    if (b.date === null) return -1
    return a.date < b.date ? 1 : -1
  }
  return (b.amount ?? 0) - (a.amount ?? 0) || (a.id < b.id ? -1 : 1)
}

/** 純函式：原始列 → 款項列（已排序）。不看期間，期間由呼叫端篩。 */
export function cashflowRows(input: CashflowInput): CashflowRow[] {
  const resolveCompany = companyResolver(input.companies)
  const companyName = new Map(input.companies.map((c) => [c.id, c.name]))
  const projectById = new Map(input.projects.map((p) => [p.id, p]))
  const clientById = new Map(input.clients.map((c) => [c.id, c]))
  const vendorById = new Map(input.vendors.map((v) => [v.id, v]))
  const allocated = new Map<string, string[]>()
  for (const a of input.allocations) {
    const list = allocated.get(a.disbursement_id) ?? []
    if (!list.includes(a.project_id)) list.push(a.project_id)
    allocated.set(a.disbursement_id, list)
  }
  const company = (stored: string | null | undefined) => {
    const id = resolveCompany(stored)
    return { companyId: id, companyName: companyName.get(id) ?? UNASSIGNED_COMPANY_NAME }
  }
  const projectRef = (id: string) => {
    const p = projectById.get(id)
    return { id, code: p?.code ?? null, name: p?.name ?? "（找不到專案）" }
  }
  const nameOf = (r: { name: string; short_name?: string | null } | undefined) => r?.short_name?.trim() || r?.name
  const rows: CashflowRow[] = []
  const push = (r: Omit<CashflowRow, "counted">) =>
    rows.push({ ...r, counted: (r.status === "received" || r.status === "paid") && r.date !== null && !r.affiliate })

  const income = (projectId: string) => {
    const project = projectById.get(projectId)
    const client = project?.client_id ? clientById.get(project.client_id) : undefined
    return {
      direction: "in" as const,
      ...company(project?.company_id),
      projects: [projectRef(projectId)],
      party: nameOf(client) ?? "未填客戶",
      withheld: 0,
      affiliate: client?.is_affiliate === true,
      ref: { type: "project" as const, id: projectId },
    }
  }
  for (const b of input.received) {
    push({
      id: `in:${b.id}`,
      ...income(b.project_id),
      date: b.received_on,
      status: "received",
      item: installmentItem(b.installment_no, b.milestone),
      amount: toCents(b.received_amount) / 100,
      overdueDays: null,
    })
  }
  for (const u of input.undatedReceived ?? []) {
    push({
      id: `in:${u.id}`,
      ...income(u.project_id),
      date: null,
      status: "received",
      item: installmentItem(u.installment_no, u.milestone),
      amount: toCents(u.received_amount) / 100,
      overdueDays: null,
    })
  }

  // 沒填入帳日但已填入帳金額的那部分已經列成「已收」，未收只列剩下的，才不會同一筆錢出現兩次。
  const undatedCents = new Map((input.undatedReceived ?? []).map((u) => [u.id, toCents(u.received_amount)]))
  for (const r of input.receivables ?? []) {
    if (r.billingId === null) continue // 還沒建付款階段的案不是一筆收款（這裡沒開 includeNoBillings，不會有）
    const cents = toCents(r.unreceived) - (undatedCents.get(r.billingId) ?? 0)
    if (undatedCents.has(r.billingId) && cents <= 0) continue
    const days = overdueDays(r.invoicedOn, r.receivedOn, input.today, input.basis ?? "billed", r.billedOn, r.unreceived)
    push({
      id: `due:${r.billingId}`,
      ...income(r.projectId),
      date: r.billedOn ?? r.invoicedOn,
      status: receivableState({ billedOn: r.billedOn, invoicedOn: r.invoicedOn, receivedOn: r.receivedOn, overdueDays: days, unreceived: r.unreceived }),
      item: installmentItem(r.installmentNo, r.milestone),
      amount: r.unreceived === null ? null : cents / 100,
      overdueDays: days,
    })
  }

  for (const d of input.disbursements) {
    if (d.status === "void") continue
    const vendor = d.vendor_id ? vendorById.get(d.vendor_id) : undefined
    push({
      id: `out:${d.id}`,
      direction: "out",
      date: d.status === "paid" ? d.paid_on : null,
      status: d.status as CashflowStatus,
      ...company(d.paying_company_id),
      projects: (allocated.get(d.id) ?? []).map(projectRef),
      item: d.purpose?.trim() || d.disbursement_no || "放款單",
      party: nameOf(vendor) ?? (d.payee_name?.trim() || "未填收款方"),
      amount: disbursementGrossCents(d) / 100,
      withheld: toCents(d.withheld_amount) / 100,
      overdueDays: null,
      affiliate: vendor?.is_affiliate === true,
      ref: { type: "disbursement", id: d.id },
    })
  }
  for (const p of input.legacy) {
    const vendor = p.vendor_id ? vendorById.get(p.vendor_id) : undefined
    const project = p.project_id ? projectById.get(p.project_id) : undefined
    push({
      id: `legacy:${p.id}`,
      direction: "out",
      date: p.paid_on,
      status: "paid",
      ...company(p.paying_company_id || project?.company_id),
      projects: p.project_id ? [projectRef(p.project_id)] : [],
      item: "複委託款（未走放款單）",
      party: nameOf(vendor) ?? (p.vendor_name?.trim() || "未填收款方"),
      amount: subcontractPaymentGrossCents(p) / 100,
      withheld: toCents(p.withheld_amount) / 100,
      overdueDays: null,
      affiliate: vendor?.is_affiliate === true,
      ref: { type: "project", id: p.project_id ?? "" },
    })
  }
  return rows.sort(compareRows)
}

/** 合計（分為單位相加）：只算 counted 的列；關係企業往來另計。 */
export function cashflowTotals(rows: readonly CashflowRow[]) {
  const sum = (pick: (r: CashflowRow) => boolean) => rows.filter(pick).reduce((s, r) => s + toCents(r.amount), 0)
  const income = sum((r) => r.counted && r.direction === "in")
  const expense = sum((r) => r.counted && r.direction === "out")
  const done = (r: CashflowRow) => r.affiliate && r.date !== null && (r.status === "received" || r.status === "paid")
  return {
    income: income / 100,
    expense: expense / 100,
    net: (income - expense) / 100,
    affiliateIncome: sum((r) => done(r) && r.direction === "in") / 100,
    affiliateExpense: sum((r) => done(r) && r.direction === "out") / 100,
  }
}

async function loadAllocationProjects(tenantId: string, disbursementIds: string[]) {
  const parts = await Promise.all(
    chunk(disbursementIds, 100).map((ids) =>
      selectAllPages<{ id: string; disbursement_id: string; project_id: string }>(
        (from, to) =>
          supabaseAdmin
            .from("disbursement_allocations")
            .select("id, disbursement_id, project_id")
            .eq("tenant_id", tenantId)
            .in("disbursement_id", ids)
            .order("id", { ascending: true })
            .range(from, to),
        "cashflow allocations",
      ),
    ),
  )
  return parts.flat()
}

/** 還沒匯出的放款單（草稿／待簽核／已核准）＋已匯款卻沒填匯款日的。 */
export async function loadOpenDisbursements(tenantId: string): Promise<DisbursementInputRow[]> {
  const page = (build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>) =>
    selectAllPages<DisbursementInputRow>(build, "cashflow open disbursements")
  const [open, undated] = await Promise.all([
    page((from, to) =>
      supabaseAdmin.from("disbursements").select(DISBURSEMENT_COLS).eq("tenant_id", tenantId)
        .in("status", ["draft", "pending_approval", "approved"]).order("id", { ascending: true }).range(from, to),
    ),
    page((from, to) =>
      supabaseAdmin.from("disbursements").select(DISBURSEMENT_COLS).eq("tenant_id", tenantId)
        .eq("status", "paid").is("paid_on", null).order("id", { ascending: true }).range(from, to),
    ),
  ])
  return [...open, ...undated]
}

const PROJECT_COLS = "id, code, name, company_id, client_id"
const PARTY_COLS = "id, name, short_name, is_affiliate"

/** 補齊列上要顯示的專案、客戶、廠商；`have` 是已經撈過的，不重撈。 */
async function loadNames(
  tenantId: string,
  need: { projectIds: Array<string | null | undefined>; vendorIds: Array<string | null | undefined> },
  have: { projects: ProjectInputRow[]; clients: ClientInputRow[]; vendors: VendorInputRow[] } = { projects: [], clients: [], vendors: [] },
) {
  const missing = (ids: Array<string | null | undefined>, rows: Array<{ id: string }>) => {
    const got = new Set(rows.map((r) => r.id))
    return uniq(ids).filter((id) => !got.has(id))
  }
  const [projects, vendors] = await Promise.all([
    fetchByIds<ProjectInputRow>("projects", PROJECT_COLS, tenantId, missing(need.projectIds, have.projects)),
    fetchByIds<VendorInputRow>("vendors", PARTY_COLS, tenantId, missing(need.vendorIds, have.vendors)),
  ])
  const clients = await fetchByIds<ClientInputRow>("clients", PARTY_COLS, tenantId, missing(projects.map((p) => p.client_id), have.clients))
  return {
    projects: [...have.projects, ...projects],
    vendors: [...have.vendors, ...vendors],
    clients: [...have.clients, ...clients],
  }
}

export type Cashflow = {
  period: OverviewPeriod
  today: string
  companies: Array<{ id: string; name: string }>
  totals: ReturnType<typeof cashflowTotals>
  rows: CashflowRow[]
  /** 請款日不在這個期間、但還沒收到的款項（清單沒列，頁面要提醒）。 */
  outsideOpen: { count: number; amount: number }
}

/** GET /dashboard/cashflow：一個年度（或單月）的全部款項＋所有沒有日期的款項。 */
export async function buildCashflow(input: {
  tenantId: string
  year: number
  month: number | null
  today: string
  features: unknown
  /** 後台公司切換：只列這家公司的款項（公司口徑同 cashflowRows）。 */
  scope?: CompanyScope | null
}): Promise<Cashflow> {
  const { tenantId, year, month, today } = input
  const [data, open, receivables] = await Promise.all([
    loadGroupOverviewData(tenantId, year, today, { people: false }),
    loadOpenDisbursements(tenantId),
    loadP3Settings(tenantId).then((settings) => buildReceivables(tenantId, { projectIds: null, status: "open", today, settings })),
  ])
  const disbursements = [...data.disbursements, ...open]
  const allocations = await loadAllocationProjects(tenantId, disbursements.map((d) => d.id))
  const legacy = data.legacySubcontractPayments ?? []
  const names = await loadNames(
    tenantId,
    { projectIds: [...allocations.map((a) => a.project_id), ...receivables.map((r) => r.projectId)], vendorIds: open.map((d) => d.vendor_id) },
    data,
  )
  const everything = cashflowRows({
    companies: data.companies,
    received: data.billings.filter((b) => monthOfDate(b.received_on, year) !== null),
    undatedReceived: data.undatedReceived,
    disbursements,
    legacy,
    allocations,
    ...names,
    receivables,
    basis: overdueBasisOf(input.features),
    today,
  })
  const scopeId = input.scope?.companyId
  const all = scopeId ? everything.filter((r) => r.companyId === scopeId) : everything
  const inPeriod = (r: CashflowRow) => {
    if (r.date === null) return true
    const m = monthOfDate(r.date, year)
    return m !== null && (month === null || m === month)
  }
  const rows = all.filter(inPeriod)
  const outside = all.filter((r) => !inPeriod(r) && r.direction === "in" && r.status !== "received")
  const used = new Set(rows.map((r) => r.companyId))
  return {
    period: periodOf(year, month),
    today,
    companies: [
      ...data.companies.filter((c) => c.isActive || used.has(c.id)).map((c) => ({ id: c.id, name: c.name })),
      ...(used.has(UNASSIGNED_COMPANY_ID) ? [{ id: UNASSIGNED_COMPANY_ID, name: UNASSIGNED_COMPANY_NAME }] : []),
    ],
    totals: cashflowTotals(rows),
    rows,
    outsideOpen: { count: outside.length, amount: outside.reduce((s, r) => s + toCents(r.amount), 0) / 100 },
  }
}

/** 首頁「最近款項」：不分年度，最近 `limit` 筆實際收到／匯出的錢（日期不晚於今天）。 */
export async function buildRecentCashflow(tenantId: string, today: string, limit: number, roster: Promise<CompanyLite[]> = loadTenantCompanies(tenantId), scope: CompanyScope | null = null): Promise<CashflowRow[]> {
  if (scope) return recentOfCompany(tenantId, today, limit, scope)
  const [companies, billingRes, disbursementRes] = await Promise.all([
    roster,
    supabaseAdmin.from("project_billings").select(BILLING_COLS).eq("tenant_id", tenantId).is("deleted_at", null)
      .not("received_on", "is", null).lte("received_on", today)
      .order("received_on", { ascending: false }).order("id", { ascending: true }).limit(limit),
    supabaseAdmin.from("disbursements").select(DISBURSEMENT_COLS).eq("tenant_id", tenantId).eq("status", "paid")
      .not("paid_on", "is", null).lte("paid_on", today)
      .order("paid_on", { ascending: false }).order("id", { ascending: true }).limit(limit),
  ])
  if (billingRes.error) throw new Error(`recent cashflow billings: ${billingRes.error.message}`)
  if (disbursementRes.error) throw new Error(`recent cashflow disbursements: ${disbursementRes.error.message}`)
  return recentRows(tenantId, today, limit, companies, (billingRes.data ?? []) as unknown as BillingInputRow[], (disbursementRes.data ?? []) as unknown as DisbursementInputRow[])
}

/** 單一公司的最近款項：收入要看專案的公司才知道是誰的，所以由新到舊一頁一頁讀，湊滿 `limit` 筆才停。 */
async function recentOfCompany(tenantId: string, today: string, limit: number, scope: CompanyScope): Promise<CashflowRow[]> {
  const projectIds = await companyProjectIds(tenantId, scope)
  const PAGE = 200
  const newestReceived = async () => {
    const hit: BillingInputRow[] = []
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabaseAdmin.from("project_billings").select(BILLING_COLS).eq("tenant_id", tenantId).is("deleted_at", null)
        .not("received_on", "is", null).lte("received_on", today)
        .order("received_on", { ascending: false }).order("id", { ascending: true }).range(from, from + PAGE - 1)
      if (error) throw new Error(`recent cashflow billings: ${error.message}`)
      const page = (data ?? []) as unknown as BillingInputRow[]
      hit.push(...page.filter((b) => projectIds.has(b.project_id)))
      if (hit.length >= limit || page.length < PAGE) return hit.slice(0, limit)
    }
  }
  const [received, disbursementRes] = await Promise.all([
    newestReceived(),
    supabaseAdmin.from("disbursements").select(DISBURSEMENT_COLS).eq("tenant_id", tenantId).eq("status", "paid")
      .eq("paying_company_id", scope.companyId).not("paid_on", "is", null).lte("paid_on", today)
      .order("paid_on", { ascending: false }).order("id", { ascending: true }).limit(limit),
  ])
  if (disbursementRes.error) throw new Error(`recent cashflow disbursements: ${disbursementRes.error.message}`)
  return recentRows(tenantId, today, limit, scope.companies, received, (disbursementRes.data ?? []) as unknown as DisbursementInputRow[], scope.companyId)
}

async function recentRows(
  tenantId: string,
  today: string,
  limit: number,
  companies: CompanyLite[],
  received: BillingInputRow[],
  disbursements: DisbursementInputRow[],
  companyId?: string,
): Promise<CashflowRow[]> {
  // 已經湊滿時，舊路徑只需要看比最後一筆更新的。
  const dates = [...received.map((b) => b.received_on), ...disbursements.map((d) => d.paid_on)].filter((d): d is string => !!d).sort().reverse()
  const [legacy, allocations] = await Promise.all([
    loadLegacySubcontractPayments(tenantId, dates[limit - 1] ?? "1900-01-01", today),
    loadAllocationProjects(tenantId, disbursements.map((d) => d.id)),
  ])
  const names = await loadNames(tenantId, {
    projectIds: [...received.map((b) => b.project_id), ...allocations.map((a) => a.project_id), ...legacy.map((p) => p.project_id)],
    vendorIds: [...disbursements.map((d) => d.vendor_id), ...legacy.map((p) => p.vendor_id)],
  })
  const rows = cashflowRows({ companies, received, disbursements, legacy, allocations, ...names, today })
  return (companyId ? rows.filter((r) => r.companyId === companyId) : rows).slice(0, limit)
}
