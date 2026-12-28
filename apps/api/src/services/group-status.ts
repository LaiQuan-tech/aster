import { breakdownCols, withBreakdown } from "../lib/payslip-breakdown.js"
import { logger } from "../lib/logger.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { selectAllPages } from "../lib/select-all-pages.js"
import { overdueBasisOf } from "./boss-summary.js"
import { buildRecentCashflow, loadOpenDisbursements, type CashflowRow } from "./cashflow.js"
import { companyEmployeeIds, inCompany, type CompanyScope } from "./company-scope.js"
import { buildGroupModel, companyResolver, loadGroupOverviewData, summarizeGroupOverview, UNASSIGNED_COMPANY_NAME, type GroupOverviewData } from "./group-overview.js"
import { netOf } from "./payslip-html.js"
import { ANNUAL_PROJECT_COLS, buildAnnualRows, buildReceivables, loadP3Settings, loadProjectMoneyRows, type AnnualProjectRow, type AnnualRow } from "./project-application-store.js"
import { loadTenantCompanies, type CompanyLite } from "./project-company.js"
import { disbursementGrossCents } from "./project-gross-profit.js"
import { overdueDays } from "./project-money.js"
import { buildPunchOverview, type OverviewDay, type PunchOverview } from "./punch-overview.js"

/**
 * 後台首頁「集團狀況」（2026-12-27 業主：首頁要方便了解各專案、人員、發薪、出缺勤與每筆款項）。分兩支：
 *   GET /dashboard/group-money ：money（跟著首頁選的年度／月份）＋ pendingOut（帶 pending=1 才查，首次載入用）；
 *   GET /dashboard/group-status：projects、attendance、payroll、recent——都與期間無關，換年月不必重查。
 * 唯讀；每一塊各自讀取、失敗只讓那一塊回 null（前端顯示「讀不到」），數字全部重用既有頁面的算法：
 *   • money       ＝集團總覽（group-overview.ts）同期間的集團合計；
 *   • pendingOut  ＝放款單「已核准」「待簽核」的代扣前毛額；
 *   • projects    ＝專案列表的「進行中」（未封存、非預留號）；金額與已收%＝專案列表（buildAnnualRows）；
 *                   逾期＝應收頁（buildReceivables＋overdueDays＋租戶起算日）。先列逾期最久的，再依未收比例由高到低補滿；
 *   • attendance  ＝打卡紀錄當日總覽（buildPunchOverview）；
 *   • payroll     ＝最近兩期薪資單合計（只有合計，不回個人金額）；
 *   • recent      ＝最近 10 筆收付（cashflow.ts）。
 * 待辦、未收款總額與在職人數沿用 /dashboard/boss-summary，不在這裡重算。
 * 帶 `scope`（後台公司切換，services/company-scope.ts）時每一塊只算那家公司；各公司加總（加上未歸屬）＝全集團。
 */

export const ATTENTION_LIMIT = 5
export const RECENT_LIMIT = 10

const cents = (v: number | string | null | undefined): number => {
  const n = typeof v === "string" ? parseFloat(v) : (v ?? 0)
  return Number.isFinite(n) ? Math.round(n * 100) : 0
}

export type AttentionProject = {
  id: string
  code: string | null
  name: string
  companyName: string
  /** 合約金額（未稅）；還沒有合約或報價 → null。 */
  contractAmount: number | null
  /** 已收÷合約金額，無條件捨去到整數（99.6% 還沒收完，不能顯示 100%）。 */
  receivedPct: number | null
  /** 最久的一筆逾期幾天；沒有逾期 → null。 */
  overdueDays: number | null
}

/** 純函式：逾期未收的在前（最久的先），其餘依未收比例由高到低；已收足、金額不明且沒逾期的不列。 */
export function pickAttention(
  rows: ReadonlyArray<Pick<AnnualRow, "projectId" | "code" | "name" | "amountUntaxed" | "receivedTotal" | "unreceivedPct">>,
  overdueByProject: ReadonlyMap<string, number>,
  companyNameOf: (projectId: string) => string,
  limit = ATTENTION_LIMIT,
): AttentionProject[] {
  return rows
    .filter((r) => overdueByProject.has(r.projectId) || (r.unreceivedPct ?? 0) > 0)
    .sort(
      (a, b) =>
        (overdueByProject.get(b.projectId) ?? 0) - (overdueByProject.get(a.projectId) ?? 0) ||
        (b.unreceivedPct ?? -1) - (a.unreceivedPct ?? -1) ||
        (a.code ?? "").localeCompare(b.code ?? ""),
    )
    .slice(0, limit)
    .map((r) => ({
      id: r.projectId,
      code: r.code,
      name: r.name,
      companyName: companyNameOf(r.projectId),
      contractAmount: r.amountUntaxed,
      receivedPct: r.amountUntaxed ? Math.floor((r.receivedTotal * 100) / r.amountUntaxed) : null,
      overdueDays: overdueByProject.get(r.projectId) ?? null,
    }))
}

const DAY_OFF_LABEL: Partial<Record<OverviewDay["dayType"], string>> = { rest_day: "休息日", regular_leave: "例假", fixed_holiday: "國定假日" }

export type AttendanceStatus = {
  /** 全公司今天都不是工作日。 */
  dayOff: string | null
  expected: number
  arrived: number
  onLeave: number
  late: number
  absent: number
  /** 還沒到上班時間。 */
  notYet: number
  /** 休假日出勤人數。 */
  holidayWork: number
}

/** 純函式：打卡紀錄當日總覽 → 首頁數字；沒有任何在職員工 → null 由呼叫端決定。 */
export function attendanceStatus(overview: Pick<PunchOverview, "employees" | "stats">, day: string): AttendanceStatus {
  const types = overview.employees.map((e) => e.days.find((d) => d.date === day)?.dayType).filter((t): t is OverviewDay["dayType"] => !!t)
  const s = overview.stats[day]
  const off = types.length > 0 && types.every((t) => t !== "workday")
  return {
    dayOff: off ? (types.map((t) => DAY_OFF_LABEL[t]).find(Boolean) ?? "休假日") : null,
    expected: s?.expected ?? 0,
    arrived: s?.arrived ?? 0,
    onLeave: s?.onLeave ?? 0,
    late: s?.late ?? 0,
    absent: s?.absent ?? 0,
    notYet: s?.notYet ?? 0,
    holidayWork: s?.holidayWork ?? 0,
  }
}

type SlipRow = { id: string; employee_id?: string; period: string; gross: string | number | null; status: string | null; breakdown: { net?: number } | null }

export type PayrollPeriod = { period: string; people: number; drafts: number; gross: number; net: number }

/** 純函式：一期薪資單的合計（實發的算法同薪資單：breakdown.net，舊資料沒有就等於應發）。 */
export function payrollPeriodOf(period: string, slips: readonly SlipRow[]): PayrollPeriod {
  return {
    period,
    people: slips.length,
    drafts: slips.filter((s) => s.status !== "finalized").length,
    gross: slips.reduce((t, s) => t + cents(s.gross), 0) / 100,
    net: slips.reduce((t, s) => t + cents(netOf({ period, gross: s.gross }, s.breakdown ?? {})), 0) / 100,
  }
}

async function loadPayroll(tenantId: string, scope: CompanyScope | null): Promise<{ latest: PayrollPeriod | null; previous: PayrollPeriod | null }> {
  const newest = async (before: string | null): Promise<string | null> => {
    let q = supabaseAdmin.from("payslips").select("period").eq("tenant_id", tenantId)
    if (before) q = q.lt("period", before)
    const { data, error } = await q.order("period", { ascending: false }).limit(1)
    if (error) throw new Error(`group-status payslips: ${error.message}`)
    return ((data ?? []) as Array<{ period: string }>)[0]?.period ?? null
  }
  const staff = scope ? await companyEmployeeIds(tenantId, scope.companyId) : null
  const load = async (period: string | null) => {
    if (period === null) return null
    const slipRows = await selectAllPages<object>(
      (from, to) =>
        supabaseAdmin.from("payslips").select(`id, employee_id, period, gross, status, ${breakdownCols(["net"])}`).eq("tenant_id", tenantId)
          .eq("period", period).order("id", { ascending: true }).range(from, to),
      "group-status payslips",
    )
    const slips = slipRows.map((r) => withBreakdown(r, ["net"]) as unknown as SlipRow)
    return payrollPeriodOf(period, staff ? slips.filter((s) => !!s.employee_id && staff.has(s.employee_id)) : slips)
  }
  // 期別一律取全集團最近的兩期：看單一公司時也是同一期，各公司才加得回全集團。
  const period = await newest(null)
  if (!period) return { latest: null, previous: null }
  const [latest, previous] = await Promise.all([load(period), newest(period).then(load)])
  return { latest, previous }
}

async function loadProjects(tenantId: string, today: string, features: unknown, companies: Promise<CompanyLite[]>, scope: CompanyScope | null) {
  const [settings, roster, allProjects] = await Promise.all([
    loadP3Settings(tenantId),
    companies,
    selectAllPages<AnnualProjectRow & { company_id: string | null }>(
      (from, to) =>
        supabaseAdmin.from("projects").select(`${ANNUAL_PROJECT_COLS}, company_id`).eq("tenant_id", tenantId)
          .is("deleted_at", null).is("archived_at", null).is("reserved_at", null).eq("status", "active")
          .order("id", { ascending: true }).range(from, to) as unknown as PromiseLike<{ data: unknown; error: { message: string } | null }>,
      "group-status projects",
    ),
  ])
  const mine = scope ? inCompany(scope) : null
  const projects = mine ? allProjects.filter((p) => mine(p.company_id)) : allProjects
  const ids = new Set(projects.map((p) => p.id))
  if (ids.size === 0) return { active: 0, attention: [] }
  const money = await loadProjectMoneyRows(tenantId, projects)
  const [rows, receivables] = await Promise.all([
    buildAnnualRows(tenantId, projects, settings, undefined, money),
    buildReceivables(tenantId, { projectIds: ids, status: "open", today, settings, loaded: { projects, rows: money } }),
  ])
  const basis = overdueBasisOf(features)
  const overdue = new Map<string, number>()
  for (const r of receivables) {
    const days = overdueDays(r.invoicedOn, r.receivedOn, today, basis, r.billedOn, r.unreceived) ?? 0
    if (days > 0) overdue.set(r.projectId, Math.max(days, overdue.get(r.projectId) ?? 0))
  }
  const resolve = companyResolver(roster)
  const names = new Map(roster.map((c) => [c.id, c.name]))
  const companyOf = new Map(projects.map((p) => [p.id, names.get(resolve(p.company_id)) ?? UNASSIGNED_COMPANY_NAME]))
  return { active: projects.length, attention: pickAttention(rows, overdue, (id) => companyOf.get(id) ?? UNASSIGNED_COMPANY_NAME) }
}

async function loadPendingOut(tenantId: string, scope: CompanyScope | null) {
  const mine = scope ? inCompany(scope) : () => true
  const rows = (await loadOpenDisbursements(tenantId)).filter((r) => mine(r.paying_company_id))
  const of = (status: string) => {
    const hit = rows.filter((r) => r.status === status)
    return { count: hit.length, amount: hit.reduce((s, r) => s + disbursementGrossCents(r), 0) / 100 }
  }
  return { approved: of("approved"), pendingApproval: of("pending_approval") }
}

/** 只留這家公司的收付：收入看專案的公司，放款看付款公司，舊路徑付款沒填付款公司才看專案（同 buildGroupModel）。 */
function onlyCompany(data: GroupOverviewData, scope: CompanyScope): GroupOverviewData {
  const mine = inCompany(scope)
  const projectCompany = new Map(data.projects.map((p) => [p.id, p.company_id]))
  const ofProject = (id: string | null) => mine(id ? projectCompany.get(id) : null)
  return {
    ...data,
    billings: data.billings.filter((b) => ofProject(b.project_id)),
    undatedReceived: data.undatedReceived.filter((u) => ofProject(u.project_id)),
    disbursements: data.disbursements.filter((d) => mine(d.paying_company_id)),
    legacySubcontractPayments: data.legacySubcontractPayments?.filter((p) => (p.paying_company_id ? mine(p.paying_company_id) : ofProject(p.project_id))),
  }
}

async function loadMoney(tenantId: string, year: number, month: number | null, today: string, scope: CompanyScope | null) {
  const all = await loadGroupOverviewData(tenantId, year, today, { people: false })
  const data = scope ? onlyCompany(all, scope) : all
  const { group, dataQuality } = summarizeGroupOverview(buildGroupModel(data), { month, excluded: new Set() })
  return {
    received: group.revenue,
    paidOut: group.expense,
    /** 同期間付給關係企業的金額，不在 paidOut 裡。 */
    affiliatePaidOut: group.eliminated.expense,
    qualityIssues: dataQuality.undatedReceived.count + dataQuality.receivedOverEffective.count,
  }
}

async function loadAttendance(tenantId: string, today: string, scope: CompanyScope | null): Promise<AttendanceStatus> {
  const overview = await buildPunchOverview({ tenantId, from: today, to: today, employeeIds: null, includeIp: false, ...(scope ? { companyId: scope.companyId } : {}) })
  return attendanceStatus(overview, today)
}

async function settle<T>(part: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run()
  } catch (err) {
    logger.warn({ err, part }, "group-status 子查詢失敗（該塊回 null）")
    return null
  }
}

export type GroupMoney = {
  period: { year: number; month: number | null }
  money: Awaited<ReturnType<typeof loadMoney>> | null
  /** 沒有要求（換年月時）就不帶這個欄位；null＝讀不到。 */
  pendingOut?: Awaited<ReturnType<typeof loadPendingOut>> | null
}

export async function buildGroupMoney(input: { tenantId: string; year: number; month: number | null; today: string; pending: boolean; scope?: CompanyScope | null }): Promise<GroupMoney> {
  const { tenantId, year, month, today, scope = null } = input
  const [money, pendingOut] = await Promise.all([
    settle("money", () => loadMoney(tenantId, year, month, today, scope)),
    input.pending ? settle("pendingOut", () => loadPendingOut(tenantId, scope)) : undefined,
  ])
  return { period: { year, month }, money, ...(pendingOut === undefined ? {} : { pendingOut }) }
}

export type GroupStatus = {
  today: string
  /** 啟用中的公司不只一家（首頁要不要顯示公司名）。 */
  multiCompany: boolean
  projects: Awaited<ReturnType<typeof loadProjects>> | null
  attendance: AttendanceStatus | null
  payroll: Awaited<ReturnType<typeof loadPayroll>> | null
  recent: CashflowRow[] | null
}

export async function buildGroupStatus(input: { tenantId: string; today: string; features: unknown; scope?: CompanyScope | null }): Promise<GroupStatus> {
  const { tenantId, today, features, scope = null } = input
  // 公司名冊只讀一次，三個地方共用。
  const companies = scope ? Promise.resolve(scope.companies) : loadTenantCompanies(tenantId)
  const [roster, projects, attendance, payroll, recent] = await Promise.all([
    settle("companies", () => companies),
    settle("projects", () => loadProjects(tenantId, today, features, companies, scope)),
    settle("attendance", () => loadAttendance(tenantId, today, scope)),
    settle("payroll", () => loadPayroll(tenantId, scope)),
    settle("recent", () => buildRecentCashflow(tenantId, today, RECENT_LIMIT, companies, scope)),
  ])
  return { today, multiCompany: (roster ?? []).filter((c) => c.isActive).length > 1, projects, attendance, payroll, recent }
}
