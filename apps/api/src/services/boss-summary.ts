import { accountantTabAllowed, canPermission } from "@hr/rules"
import { countLeaveExpiry } from "./annual-leave-expiry.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { fetchAllPages, selectAllPages } from "../lib/select-all-pages.js"
import { isBossOrPlatformAdmin } from "../lib/boss.js"
import { isEmployedOn } from "./employment-status.js"
import { companyEmployeeIds, companyProjectIds, inCompany, type CompanyScope } from "./company-scope.js"
import { logger } from "../lib/logger.js"
import { isMissingTableError } from "../lib/schema-compat.js"
import { addDaysKey, monthRangeKeys } from "../lib/tz.js"
import { buildReceivables, loadP3Settings } from "./project-application-store.js"
import { overdueDays, type OverdueBasis } from "./project-money.js"
import { isVoidedBeyondCapDraft } from "./overtime-void.js"
import { lateReportLockedReason, loadLateReportLocks, type LateReportRow } from "./late-reports.js"

/**
 * 後台首頁（老闆看板）的彙總端點 GET /dashboard/boss-summary（2026-10-25 業主核准）。
 * 2026-10-25 簡化版首頁（頂部 4 個大數字＋「需要你處理」清單）要的數字一次回傳；「本年收入」沿用 GET /group-overview
 * （僅 HR），其餘都在這裡——首頁只打這 1–2 支。
 *
 * ── 角色裁切（bossSummaryScope）────────────────────────────────────────
 *   • hr_admin／platform_admin：全部（本月放款支出除外，見下）。
 *   • accountant：比照後台導覽（@hr/rules accountantNavScope，與 web 同一份：tenants.features.roles.accountant 覆蓋，
 *     沒設＝ACCOUNTANT_DEFAULT_SCOPE）——放款待簽核看「財務 → 放款」分頁、出勤異常／合規警示看「人資 → 出勤統計表」分頁。
 *     未收款看「財務 → 請款與未收款」分頁、專案示警看「財務 → 報表」分頁（示警是它的子分頁）、本月放款支出跟放款分頁走。
 *     假單待簽（HR 全租戶口徑）、加班超額另計（薪資級，API 本身 requireHrAdmin）、人事（/dashboard/headcount
 *     requireHrAdmin）一律不給。
 *   • HR 不需要「本月放款支出」（首頁那格給 HR 顯示本年收入）→ 不查。
 *   看不到的區塊回 null，`scope` 告訴前端哪些是「沒權限」、哪些是「查詢失敗」。
 *
 * ── 依身分分版（2026-10-26 業主：老闆與一般 HR 首頁分開）───────────────────
 *   • scope.groupFinancials：可不可以看集團總覽（本年收入／毛利率與首頁集團總覽區塊，GET /group-overview）。
 *     2026-10-27 業主「只有平台管理員才看得到」起，由路由用 financial-visibility.ts loadGroupOverviewAccess（在職
 *     platform_admin）判斷後帶進來——不再是 canSeeGroupFinancials（老闆／授權 HR 不算）；欄位名沿用以相容前端。
 *     前端據此決定第 1 格是「本年收入」還是 HR 日常數字，
 *     看不到的人前端**不打** /group-overview（避免 403 噪音）。boss-summary 本身不回任何收入／毛利數字；
 *     會計的「本月放款支出」維持現狀（是支出不是收入、跟放款分頁走，不受這個旗標影響）。
 *   • scope.isBoss：呼叫者是不是老闆（features.approval.fallbackApproverEmpId，與遲到說明、獎金批次核准同一個人）。
 *     2026-10-27 業主：「以後平台管理員就是老闆」→ platform_admin 一律 isBoss（lib/boss.ts isBossOrPlatformAdmin，
 *     沒設定老闆也算）。老闆才查 bossTodo（老闆專屬待辦）：
 *       – bonusRunsPendingApproval：bonus_runs status=pending_approval、未刪除的批次數（等老闆核准）；
 *       – lateReportsPending：呼叫者還能決定的遲到說明（late_reports 未決定、分頁讀完，排除 lockedReason 非 null
 *         與呼叫者自己的——與 ESS 簽核頁紅點 web lib/ess-badges.ts countPendingLateReports 同一套規則）。
 *     子查詢各自 settle，失敗只讓該數字 null。
 *
 * ── 失敗降級 ──────────────────────────────────────────────────────────
 *   每個子查詢各自 try/catch（settle）：失敗只讓該欄為 null 並寫 warn log，整支不回 500。
 *
 * ── 口徑 ──────────────────────────────────────────────────────────────
 *   • 期間＝租戶當地「本月」（period＝YYYY-MM）。
 *   • 假單待簽：leave_requests status=pending、未刪除（與 GET /requests?status=pending&countOnly=1 的 HR 口徑相同）。
 *   • 放款待簽：disbursements status=pending_approval（＝/disbursements/pending-approvals?scope=all 的母體），另回金額合計。
 *   • 出勤異常：本月出勤月表（attendance_sheets＋attendance_sheet_days.anomalies＋month_anomalies）的 error／warn 件數，
 *     **不含**下面五個合規碼（另列，不重複計）；anomalySheets＝有任何 error／warn 的月表張數（＝月表頁「只看異常」的筆數）。
 *     本月月表還沒產生時 sheetCount＝0，數字都是 0，前端顯示「本月月表尚未產生」。
 *   • 合規警示（10/17 月表異常碼）：seven_day_rule／regular_leave_work／daily_over_12h／monthly_ot_over_46h 逐件計數。
 *   • 加班超上限人數：本月月表有 overtime_beyond_cap(_unapproved) 異常的人數（M1 月加班上限，預設 40h）。
 *   • 待發加班另計：overtime_settlements status=draft 全部期別（分頁讀完）的筆數與金額合計（金額未填的另計 missingAmount 筆）；
 *     作廢草稿不算——月表退回／重開時會被清成 0 分 0 元並註記（判斷見 overtime-void.ts isVoidedBeyondCapDraft；
 *     手動補登的「0 分鐘固定金額」另計照算）。
 *     首頁連到另計頁「未付款＋所有月份」（?status=draft&all=1）。
 *   • 人事：在職＝到職日 ≤ 今天且（未離職或離職日 ≥ 今天）；本月新進／離職＝到職日／離職日落在本月
 *     （與 /dashboard/headcount 同一套欄位：沒填到職日視為一直在職）。
 *   • 未收款：與 GET /projects/receivables（status=open、不篩 state）同一份 buildReceivables＋租戶逾期起算基準——
 *     unreceivedTotal＝未收金額合計、overdueCount＝overdueDays > 0 的期別數（＝應收頁的 summary）。
 *   • 帶 company（後台公司切換）時：假單、出勤、人事、遲到說明看員工所屬公司，未收款看專案公司，放款看付款公司；
 *     加班另計草稿與獎金批次的目標頁不分公司 → 維持全集團（前端標示）。
 *   • 本月放款支出：disbursements status=paid、匯款日落在本月的 amount 合計與張數（＝GET /disbursements/summary 的 monthTotal）。
 */

/** PostgREST max-rows＝1000：可能超過的查詢一律分頁（lib/select-all-pages：回傳不足一頁就停）。 */

/* ──────────────────────────────────────────────────────────────────
 * 角色裁切
 * ────────────────────────────────────────────────────────────────── */

export type BossScope = {
  leaveApprovals: boolean
  disbursementApprovals: boolean
  attendance: boolean
  overtime: boolean
  people: boolean
  receivables: boolean
  monthDisbursements: boolean
  /** 可看集團財務（本年收入／毛利率）；false → 前端不打 /group-overview、第 1 格改 HR 日常數字。 */
  groupFinancials: boolean
  /** 呼叫者是老闆（features.approval.fallbackApproverEmpId）或 platform_admin（2026-10-27 起視同老闆）→ 有 bossTodo。 */
  isBoss: boolean
}

/** bossSummaryScope 的角色部分（groupFinancials／isBoss 另由 buildBossSummary 依呼叫者補上）。 */
export type BossRoleScope = Omit<BossScope, "groupFinancials" | "isBoss">

/** 老闆的員工 id（features.approval.fallbackApproverEmpId，小寫）；沒設 → null。純函式，路由已讀好 features。 */
export function bossEmpIdOf(features: unknown): string | null {
  const approval = isRecord(features) ? features.approval : null
  const id = isRecord(approval) ? approval.fallbackApproverEmpId : null
  return typeof id === "string" && id.length > 0 ? id.toLowerCase() : null
}

/** 舊行為（R1 helper 接上前／路由沒帶時）：HR／平台管理員看得到集團財務。 */
export function legacyGroupFinancials(role: string | null | undefined): boolean {
  return role === "hr_admin" || role === "platform_admin"
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

export function bossSummaryScope(role: string | null | undefined, features: unknown): BossRoleScope {
  if (role === "hr_admin" || role === "platform_admin") {
    return {
      leaveApprovals: true,
      disbursementApprovals: true,
      attendance: true,
      overtime: true,
      people: true,
      receivables: true,
      monthDisbursements: false,
    }
  }
  if (role === "accountant") {
    const disbursementsTab = accountantTabAllowed(features, "finance", "disbursements")
    return {
      leaveApprovals: false,
      disbursementApprovals: disbursementsTab,
      attendance: accountantTabAllowed(features, "hr", "statements"),
      overtime: false,
      people: false,
      // 未收款在「請款與放款」頁（2026-10-27 合併），可見性跟著該分頁走。
      receivables: disbursementsTab,
      monthDisbursements: disbursementsTab,
    }
  }
  return {
    leaveApprovals: false,
    disbursementApprovals: false,
    attendance: false,
    overtime: false,
    people: false,
    receivables: false,
    monthDisbursements: false,
  }
}

/* ──────────────────────────────────────────────────────────────────
 * 純函式：金額與彙總
 * ────────────────────────────────────────────────────────────────── */

function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null
  const n = typeof v === "number" ? v : parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}

/** 金額加總：以「分」整數累加再除回元（避免浮點誤差）；null／非數字略過。 */
export function sumMoney(values: Iterable<unknown>): number {
  let cents = 0
  for (const v of values) {
    const n = toNum(v)
    if (n !== null) cents += Math.round(n * 100)
  }
  return cents / 100
}

export const COMPLIANCE_CODES = ["seven_day_rule", "regular_leave_work", "daily_over_12h", "monthly_ot_over_46h"] as const
export type ComplianceCode = (typeof COMPLIANCE_CODES)[number]
/** 合規類（含 pto_work）不算進一般「出勤異常」件數，避免重複計。 */
const COMPLIANCE_FAMILY: ReadonlySet<string> = new Set<string>([...COMPLIANCE_CODES, "pto_work"])
const BEYOND_CAP_CODES: ReadonlySet<string> = new Set(["overtime_beyond_cap", "overtime_beyond_cap_unapproved"])

type AnomalyLite = { code?: unknown; severity?: unknown }
export type SheetLite = { id: string; employee_id: string; month_anomalies?: unknown }
export type SheetDayLite = { sheet_id: string; anomalies?: unknown }

export type SheetAnomalyFacts = {
  sheetCount: number
  /** error／warn、非合規碼的件數。 */
  anomalies: number
  /** 有任何 error／warn（含合規碼）的月表張數。 */
  anomalySheets: number
  compliance: {
    total: number
    sevenDayRule: number
    regularLeaveWork: number
    dailyOver12h: number
    monthlyOtOver46h: number
  }
  /** 本月有超過月加班上限分鐘的人數。 */
  overCapPeople: number
}

function anomalyList(v: unknown): AnomalyLite[] {
  return Array.isArray(v) ? (v.filter(isRecord) as AnomalyLite[]) : []
}

export function aggregateSheetAnomalies(sheets: readonly SheetLite[], days: readonly SheetDayLite[]): SheetAnomalyFacts {
  const bySheet = new Map<string, AnomalyLite[]>()
  for (const s of sheets) bySheet.set(s.id, [...anomalyList(s.month_anomalies)])
  for (const d of days) bySheet.get(d.sheet_id)?.push(...anomalyList(d.anomalies))

  const compliance = { total: 0, sevenDayRule: 0, regularLeaveWork: 0, dailyOver12h: 0, monthlyOtOver46h: 0 }
  let anomalies = 0
  let anomalySheets = 0
  const overCap = new Set<string>()
  for (const s of sheets) {
    let flagged = false
    for (const a of bySheet.get(s.id) ?? []) {
      const code = typeof a.code === "string" ? a.code : ""
      const serious = a.severity === "error" || a.severity === "warn"
      if (serious) flagged = true
      if (BEYOND_CAP_CODES.has(code)) overCap.add(s.employee_id)
      switch (code) {
        case "seven_day_rule":
          compliance.sevenDayRule += 1
          break
        case "regular_leave_work":
          compliance.regularLeaveWork += 1
          break
        case "daily_over_12h":
          compliance.dailyOver12h += 1
          break
        case "monthly_ot_over_46h":
          compliance.monthlyOtOver46h += 1
          break
        default:
          if (serious && !COMPLIANCE_FAMILY.has(code)) anomalies += 1
      }
    }
    if (flagged) anomalySheets += 1
  }
  compliance.total = compliance.sevenDayRule + compliance.regularLeaveWork + compliance.dailyOver12h + compliance.monthlyOtOver46h
  return { sheetCount: sheets.length, anomalies, anomalySheets, compliance, overCapPeople: overCap.size }
}

export type SettlementLite = {
  period: string | null
  amount: unknown
  status?: string | null
  source?: string | null
  minutes?: unknown
  note?: string | null
}
export type DraftSettlementFacts = { count: number; amount: number; missingAmount: number; latestPeriod: string | null }

/** rows 都是 status=draft 的列；月表重開作廢的草稿（isVoidedBeyondCapDraft）不是待發的錢，不計。 */
export function summarizeDraftSettlements(rows: readonly SettlementLite[]): DraftSettlementFacts {
  const live = rows.filter((r) => !isVoidedBeyondCapDraft({ ...r, status: r.status ?? "draft" }))
  let missingAmount = 0
  let latestPeriod: string | null = null
  for (const r of live) {
    if (toNum(r.amount) === null) missingAmount += 1
    if (r.period && (latestPeriod === null || r.period > latestPeriod)) latestPeriod = r.period
  }
  return { count: live.length, amount: sumMoney(live.map((r) => r.amount)), missingAmount, latestPeriod }
}

export type EmployeeLite = { hire_date: string | null; terminated_at: string | null }
export type HeadcountFacts = { active: number; hires: number; exits: number }

/** 今天在職、本月新進、本月離職（period＝YYYY-MM、today＝YYYY-MM-DD，皆租戶當地）。 */
export function headcountSnapshot(rows: readonly EmployeeLite[], period: string, today: string): HeadcountFacts {
  const { from, to } = monthRangeKeys(period)
  let active = 0
  let hires = 0
  let exits = 0
  for (const e of rows) {
    const hired = e.hire_date ?? "0000-01-01"
    const term = e.terminated_at ? e.terminated_at.slice(0, 10) : null
    if (isEmployedOn(e, today)) active += 1
    if (e.hire_date && hired >= from && hired <= to) hires += 1
    if (term && term >= from && term <= to) exits += 1
  }
  return { active, hires, exits }
}

export type ReceivableLite = { unreceived: number | null; overdueDays: number | null }
export type ReceivableFacts = { unreceivedTotal: number; overdueCount: number }

/** 未收款總額＋逾期筆數（＝GET /projects/receivables 的 summary：unreceived 加總、overdueDays > 0 的列數）。 */
export function summarizeReceivables(rows: readonly ReceivableLite[]): ReceivableFacts {
  return {
    unreceivedTotal: sumMoney(rows.map((r) => r.unreceived)),
    overdueCount: rows.filter((r) => (r.overdueDays ?? 0) > 0).length,
  }
}

export type MonthDisbursementFacts = { count: number; amount: number }

export type LateReportLite = { employeeId: string; decision?: string | null; lockedReason?: string | null }

/**
 * 決定者還能決定的遲到說明筆數（未決定、未鎖定、不是決定者自己的）——鏡像 web lib/ess-badges.ts countPendingLateReports。
 * 第二個參數＝決定者（呼叫者）的員工 id；老闆看首頁時就是老闆本人。
 */
export function countBossDecidableLateReports(rows: readonly LateReportLite[], bossEmpId: string | null): number {
  const boss = bossEmpId?.toLowerCase() ?? null
  return rows.filter(
    (r) => (r.decision ?? null) === null && (r.lockedReason ?? null) === null && !(boss && r.employeeId.toLowerCase() === boss),
  ).length
}

/* ──────────────────────────────────────────────────────────────────
 * 讀取（每支獨立，失敗由 settle 降級）
 * ────────────────────────────────────────────────────────────────── */

export type BossSummaryCtx = {
  tenantId: string
  period: string
  today: string
  features: unknown
  bossEmpId: string | null
  /** 呼叫者的員工 id（小寫；遲到說明待決定排除自己的）；沒帶 → 退回 bossEmpId。 */
  selfEmpId?: string | null
  /** 只看這家公司；沒帶＝全集團。 */
  company?: CompanyScope | null
}

/** 依員工所屬公司篩；全集團 → 原樣。 */
async function onlyStaff<T>(ctx: BossSummaryCtx, rows: T[], employeeOf: (row: T) => string | null | undefined): Promise<T[]> {
  if (!ctx.company) return rows
  const staff = await companyEmployeeIds(ctx.tenantId, ctx.company.companyId)
  return rows.filter((r) => staff.has(employeeOf(r) ?? ""))
}

/** 依付款公司篩放款單。 */
function onlyPaidBy<T extends { paying_company_id?: string | null }>(ctx: BossSummaryCtx, rows: T[]): T[] {
  if (!ctx.company) return rows
  const mine = inCompany(ctx.company)
  return rows.filter((r) => mine(r.paying_company_id))
}

/** 待簽核申請單總數（所有 kind）。刻意**含**公務車預約（vehicle_booking，2026-11-05）：這是「待簽核」總數，不只假單。 */
async function loadPendingLeave(ctx: BossSummaryCtx): Promise<number> {
  const rows = await selectAllPages<{ id: string; employee_id: string }>(
    (from, to) =>
      supabaseAdmin
        .from("leave_requests")
        .select("id, employee_id")
        .eq("tenant_id", ctx.tenantId)
        .eq("status", "pending")
        .is("deleted_at", null)
        .order("id", { ascending: true })
        .range(from, to),
    "boss-summary (leave_requests)",
  )
  return (await onlyStaff(ctx, rows, (r) => r.employee_id)).length
}

async function loadPendingDisbursements(ctx: BossSummaryCtx): Promise<{ count: number; amount: number }> {
  const rows = onlyPaidBy(ctx, await selectAllPages<{ id: string; amount: unknown; paying_company_id?: string | null }>(
    (from, to) =>
      supabaseAdmin
        .from("disbursements")
        .select("id, amount, paying_company_id")
        .eq("tenant_id", ctx.tenantId)
        .eq("status", "pending_approval")
        .order("id", { ascending: true })
        .range(from, to),
    "boss-summary (disbursements)",
  ))
  return { count: rows.length, amount: sumMoney(rows.map((r) => r.amount)) }
}

async function loadSheetFacts(ctx: BossSummaryCtx): Promise<SheetAnomalyFacts> {
  const allSheets = await selectAllPages<SheetLite>(
    (from, to) =>
      supabaseAdmin
        .from("attendance_sheets")
        .select("id, employee_id, month_anomalies")
        .eq("tenant_id", ctx.tenantId)
        .eq("period", ctx.period)
        .order("id", { ascending: true })
        .range(from, to),
    "boss-summary (attendance_sheets)",
  )
  const sheets = await onlyStaff(ctx, allSheets, (s) => s.employee_id)
  if (sheets.length === 0) return aggregateSheetAnomalies([], [])
  const { from: monthFrom, to: monthTo } = monthRangeKeys(ctx.period)
  const days = await selectAllPages<SheetDayLite>(
    (from, to) =>
      supabaseAdmin
        .from("attendance_sheet_days")
        .select("sheet_id, anomalies")
        .eq("tenant_id", ctx.tenantId)
        .gte("work_date", monthFrom)
        .lt("work_date", addDaysKey(monthTo, 1))
        .order("id", { ascending: true })
        .range(from, to),
    "boss-summary (attendance_sheet_days)",
  )
  return aggregateSheetAnomalies(sheets, days)
}

async function loadDraftSettlements(ctx: BossSummaryCtx): Promise<DraftSettlementFacts | null> {
  // 草稿不限期別、可能超過 PostgREST max-rows → 分頁讀完；表尚未遷移（0050 未套）→ null。
  const res = await fetchAllPages<SettlementLite>(
    (from, to) =>
      supabaseAdmin
        .from("overtime_settlements")
        .select("id, period, amount, status, source, minutes, note")
        .eq("tenant_id", ctx.tenantId)
        .eq("status", "draft")
        .order("id", { ascending: true })
        .range(from, to),
    "boss-summary (overtime_settlements)",
  )
  if (res.error) {
    if (isMissingTableError(res.error)) return null
    throw new Error(`boss-summary (overtime_settlements): ${res.error.message}`)
  }
  const rows = res.data
  return summarizeDraftSettlements(rows)
}

async function loadHeadcount(ctx: BossSummaryCtx): Promise<HeadcountFacts> {
  const rows = await selectAllPages<EmployeeLite & { id: string }>(
    (from, to) =>
      supabaseAdmin
        .from("employees")
        .select("id, hire_date, terminated_at")
        .eq("tenant_id", ctx.tenantId)
        .order("id", { ascending: true })
        .range(from, to),
    "boss-summary (employees)",
  )
  return headcountSnapshot(await onlyStaff(ctx, rows, (r) => r.id), ctx.period, ctx.today)
}

export function overdueBasisOf(features: unknown): OverdueBasis {
  const receivable = isRecord(features) ? features.receivable : null
  return isRecord(receivable) && receivable.overdueBasis === "invoiced" ? "invoiced" : "billed"
}

async function loadReceivables(ctx: BossSummaryCtx): Promise<ReceivableFacts> {
  const basis = overdueBasisOf(ctx.features)
  const settings = await loadP3Settings(ctx.tenantId)
  const projectIds = ctx.company ? await companyProjectIds(ctx.tenantId, ctx.company) : null
  const rows = await buildReceivables(ctx.tenantId, { projectIds, status: "open", today: ctx.today, settings })
  return summarizeReceivables(
    rows.map((r) => ({
      unreceived: r.unreceived,
      overdueDays: overdueDays(r.invoicedOn, r.receivedOn, ctx.today, basis, r.billedOn, r.unreceived),
    })),
  )
}

async function loadMonthDisbursements(ctx: BossSummaryCtx): Promise<MonthDisbursementFacts> {
  const { from: monthFrom, to: monthTo } = monthRangeKeys(ctx.period)
  const rows = onlyPaidBy(ctx, await selectAllPages<{ id: string; amount: unknown; paying_company_id?: string | null }>(
    (from, to) =>
      supabaseAdmin
        .from("disbursements")
        .select("id, amount, paying_company_id")
        .eq("tenant_id", ctx.tenantId)
        .eq("status", "paid")
        .gte("paid_on", monthFrom)
        .lte("paid_on", monthTo)
        .order("id", { ascending: true })
        .range(from, to),
    "boss-summary (disbursements paid)",
  ))
  return { count: rows.length, amount: sumMoney(rows.map((r) => r.amount)) }
}

async function loadBonusRunsPendingApproval(ctx: BossSummaryCtx): Promise<number> {
  const rows = await selectAllPages<{ id: string }>(
    (from, to) =>
      supabaseAdmin
        .from("bonus_runs")
        .select("id")
        .eq("tenant_id", ctx.tenantId)
        .eq("status", "pending_approval")
        .is("deleted_at", null)
        .order("id", { ascending: true })
        .range(from, to),
    "boss-summary (bonus_runs)",
  )
  return rows.length
}

async function loadLateReportsPending(ctx: BossSummaryCtx): Promise<number> {
  // 條件同 GET /late-reports?decision=undecided（老闆看全公司），但分頁讀完（listLateReports 單次查詢會被
  // PostgREST 1000 筆上限截斷）、只取算數需要的欄位、不查姓名。鎖定判斷共用 loadLateReportLocks／lateReportLockedReason。
  type Lite = Pick<LateReportRow, "id" | "employee_id" | "work_date">
  const res = await fetchAllPages<Lite>(
    (from, to) =>
      supabaseAdmin
        .from("late_reports")
        .select("id, employee_id, work_date")
        .eq("tenant_id", ctx.tenantId)
        .is("attendance_decision", null)
        .order("id", { ascending: true })
        .range(from, to),
    "boss-summary (late_reports)",
  )
  if (res.error) {
    if (isMissingTableError(res.error)) return 0 // 表未遷移：同 listLateReports 回 []
    throw new Error(`boss-summary (late_reports): ${res.error.message}`)
  }
  const rows = await onlyStaff(ctx, res.data, (r) => r.employee_id)
  const locks = await loadLateReportLocks(ctx.tenantId, rows as unknown as LateReportRow[])
  return countBossDecidableLateReports(
    rows.map((r) => ({
      employeeId: r.employee_id,
      decision: null,
      lockedReason: lateReportLockedReason(r, locks.closedPeriods, locks.sheetStatuses),
    })),
    ctx.selfEmpId ?? ctx.bossEmpId,
  )
}

export type BossSummaryLoaders = {
  pendingLeave: (ctx: BossSummaryCtx) => Promise<number>
  pendingDisbursements: (ctx: BossSummaryCtx) => Promise<{ count: number; amount: number }>
  sheetFacts: (ctx: BossSummaryCtx) => Promise<SheetAnomalyFacts>
  draftSettlements: (ctx: BossSummaryCtx) => Promise<DraftSettlementFacts | null>
  headcount: (ctx: BossSummaryCtx) => Promise<HeadcountFacts>
  receivables: (ctx: BossSummaryCtx) => Promise<ReceivableFacts>
  monthDisbursements: (ctx: BossSummaryCtx) => Promise<MonthDisbursementFacts>
  bonusRunsPendingApproval: (ctx: BossSummaryCtx) => Promise<number>
  lateReportsPending: (ctx: BossSummaryCtx) => Promise<number>
  leaveExpiry: (ctx: BossSummaryCtx) => Promise<{ expired: number; upcoming: number }>
}

export const defaultBossSummaryLoaders: BossSummaryLoaders = {
  pendingLeave: loadPendingLeave,
  pendingDisbursements: loadPendingDisbursements,
  sheetFacts: loadSheetFacts,
  draftSettlements: loadDraftSettlements,
  headcount: loadHeadcount,
  receivables: loadReceivables,
  monthDisbursements: loadMonthDisbursements,
  bonusRunsPendingApproval: loadBonusRunsPendingApproval,
  lateReportsPending: loadLateReportsPending,
  leaveExpiry: async (ctx) => countLeaveExpiry(ctx.tenantId, ctx.company ? await companyEmployeeIds(ctx.tenantId, ctx.company.companyId) : null),
}

/* ──────────────────────────────────────────────────────────────────
 * 組裝
 * ────────────────────────────────────────────────────────────────── */

export type BossSummary = {
  period: string
  today: string
  scope: BossScope
  approvals: {
    /** 待簽假單（HR 才有；其他角色 null）。 */
    leave: number | null
    /** 送簽中的放款單張數。 */
    disbursements: number | null
    disbursementAmount: number | null
    /** 可見且查得到的兩者合計；兩者都 null → null。 */
    total: number | null
  }
  attendance: {
    sheetCount: number
    anomalies: number
    anomalySheets: number
    compliance: SheetAnomalyFacts["compliance"]
  } | null
  overtime: {
    overCapPeople: number | null
    draftCount: number | null
    draftAmount: number | null
    draftMissingAmount: number | null
    latestDraftPeriod: string | null
  } | null
  people: HeadcountFacts | null
  /** 未收款總額＋逾期筆數。 */
  receivables: ReceivableFacts | null
  /** 本月已匯款的放款（會計首頁那格；HR 不查＝null）。 */
  monthDisbursements: MonthDisbursementFacts | null
  /** 老闆專屬待辦（scope.isBoss＝老闆或 platform_admin 才有，否則 null）；各數字查詢失敗 → 該數字 null。 */
  bossTodo: {
    /** 等老闆核准的獎金批次數。 */
    bonusRunsPendingApproval: number | null
    /** 老闆還能決定的遲到說明筆數。 */
    lateReportsPending: number | null
  } | null
  /** 特休到期未處理／30 天內到期的筆數（只給 HR／平台管理員）；其他角色或查詢失敗 → null。 */
  leaveExpiry: { expired: number; upcoming: number } | null
}

async function settle<T>(label: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run()
  } catch (err) {
    logger.warn({ err, part: label }, "boss-summary 子查詢失敗（該欄回 null）")
    return null
  }
}

const skip = Promise.resolve(null)

export async function buildBossSummary(
  input: {
    tenantId: string
    role: string | null | undefined
    features: unknown
    period: string
    today: string
    /** 呼叫者的員工 id（判斷是不是老闆）；沒帶＝不是老闆。 */
    selfEmpId?: string | null
    /** 可看集團總覽（路由用 loadGroupOverviewAccess 判斷＝在職 platform_admin）；沒帶＝舊行為（HR／平台管理員）。 */
    groupFinancials?: boolean
    /** 後台公司切換；沒帶＝全集團。 */
    company?: CompanyScope | null
  },
  loaders: BossSummaryLoaders = defaultBossSummaryLoaders,
): Promise<BossSummary> {
  const bossEmpId = bossEmpIdOf(input.features)
  // 2026-10-27：platform_admin 視同老闆（lib/boss.ts）。
  const isBoss = isBossOrPlatformAdmin(bossEmpId, { id: input.selfEmpId, role: input.role })
  const roleScope = bossSummaryScope(input.role, input.features)
  // 權限總覽收緊過的角色，首頁也不能再看到那一塊的數字（老闆不受限）。
  const can = (capability: string) => isBoss || canPermission(input.features, input.role, capability, "view")
  const scope: BossScope = {
    ...roleScope,
    attendance: roleScope.attendance && can("hr.attendance"),
    overtime: roleScope.overtime && can("hr.attendance"),
    people: roleScope.people && can("hr.employees"),
    receivables: roleScope.receivables && can("finance.disbursements"),
    monthDisbursements: roleScope.monthDisbursements && can("finance.disbursements"),
    groupFinancials: input.groupFinancials ?? legacyGroupFinancials(input.role),
    isBoss,
  }
  const ctx: BossSummaryCtx = {
    tenantId: input.tenantId,
    period: input.period,
    today: input.today,
    features: input.features,
    bossEmpId,
    selfEmpId: input.selfEmpId ? input.selfEmpId.toLowerCase() : null,
    ...(input.company ? { company: input.company } : {}),
  }

  const [leave, disb, sheets, drafts, people, receivables, monthDisb, bonusPending, latePending, leaveExpiry] = await Promise.all([
    scope.leaveApprovals ? settle("pendingLeave", () => loaders.pendingLeave(ctx)) : skip,
    scope.disbursementApprovals ? settle("pendingDisbursements", () => loaders.pendingDisbursements(ctx)) : skip,
    scope.attendance || scope.overtime ? settle("sheetFacts", () => loaders.sheetFacts(ctx)) : skip,
    scope.overtime ? settle("draftSettlements", () => loaders.draftSettlements(ctx)) : skip,
    scope.people ? settle("headcount", () => loaders.headcount(ctx)) : skip,
    scope.receivables ? settle("receivables", () => loaders.receivables(ctx)) : skip,
    scope.monthDisbursements ? settle("monthDisbursements", () => loaders.monthDisbursements(ctx)) : skip,
    isBoss ? settle("bonusRunsPendingApproval", () => loaders.bonusRunsPendingApproval(ctx)) : skip,
    isBoss ? settle("lateReportsPending", () => loaders.lateReportsPending(ctx)) : skip,
    scope.leaveApprovals ? settle("leaveExpiry", () => loaders.leaveExpiry(ctx)) : skip,
  ])

  const visibleCounts = [leave, disb?.count ?? null].filter((n): n is number => n !== null)
  return {
    period: input.period,
    today: input.today,
    scope,
    approvals: {
      leave,
      disbursements: disb?.count ?? null,
      disbursementAmount: disb?.amount ?? null,
      total: visibleCounts.length > 0 ? visibleCounts.reduce((s, n) => s + n, 0) : null,
    },
    attendance:
      scope.attendance && sheets
        ? { sheetCount: sheets.sheetCount, anomalies: sheets.anomalies, anomalySheets: sheets.anomalySheets, compliance: sheets.compliance }
        : null,
    overtime: scope.overtime
      ? {
          overCapPeople: sheets?.overCapPeople ?? null,
          draftCount: drafts?.count ?? null,
          draftAmount: drafts?.amount ?? null,
          draftMissingAmount: drafts?.missingAmount ?? null,
          latestDraftPeriod: drafts?.latestPeriod ?? null,
        }
      : null,
    people: scope.people ? people : null,
    receivables: scope.receivables ? receivables : null,
    monthDisbursements: scope.monthDisbursements ? monthDisb : null,
    bossTodo: isBoss ? { bonusRunsPendingApproval: bonusPending, lateReportsPending: latePending } : null,
    leaveExpiry,
  }
}
