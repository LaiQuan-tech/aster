/**
 * D1 專案獎金季發放批次（bonus_runs）的 typed API 呼叫。
 * 後端見 apps/api/src/routes/bonus-runs.ts；回應形狀對過 services/bonus-run-store.ts
 * 的 SerializedRun／SerializedItem／BonusSummary。刻意獨立成新檔、不改 projects-api.ts。
 */
import { apiErrorMessage, apiFetch, apiDownload } from "./api-client"
import { formatMoney } from "@/lib/money"
import { TAIPEI_TZ, todayKey as essTodayKey } from "@/lib/ess-format"

/* ---------------------------------------------------------------- 基本型別 -- */
/** 2026-10-26 起：草稿 →（HR）送審 →（老闆）核准 → 發放。 */
export type BonusRunStatus = "draft" | "pending_approval" | "approved" | "paid"
/** 獎金池基礎：毛利制／舊制（手填獎金池）／固定金額。 */
/** tax_inclusive_receipts＝公司原 Excel（含稅入帳 × 比例，2026-10-27 起預設）；gross_profit＝毛利制（租戶設定可切換）。 */
export type BonusBasis = "tax_inclusive_receipts" | "gross_profit" | "legacy_pool" | "fixed_amount"

export interface BonusWarning {
  projectId: string
  /** replaced_unpaid＝舊階段被取代前沒發的獎金，待老闆確認。 */
  kind: "over_contract" | "replaced_unpaid"
  overContractPct?: number
  amount?: number
  message: string
  code?: string | null
  name?: string | null
}
export type BonusSkipReason = "no_contract" | "no_pool"

export interface BonusSkipped {
  projectId: string
  reason: BonusSkipReason
  code?: string | null
  name?: string | null
}

export interface BonusTotals {
  amount: number
  entitledCumulative: number
  paidBefore: number
  itemCount: number
  employeeCount: number
  projectCount: number
  overpaidCount: number
  skipped: BonusSkipped[]
  /** 入帳超過合約等提醒（舊批次沒有）。 */
  warnings?: BonusWarning[]
  /** 2026-11-19：本批帶入的每期款獎金（沒有帶入時沒有這些鍵）；amount 只是季獎金比例制。 */
  billingAmount?: number
  billingItemCount?: number
  billingEmployeeCount?: number
  billingProjectCount?: number
}

/** 2026-11-19：季獎金批次自動帶入的每期款獎金一列（API services/billing-bonus.ts SerializedRunBillingItem）。 */
export interface BonusRunBillingItem {
  id: string | null
  runId: string | null
  source: "billing"
  projectId: string
  projectCode: string | null
  projectName: string | null
  billingId: string
  installmentNo: number | null
  milestone: string | null
  employeeId: string
  employeeName: string | null
  empNo: string | null
  amount: number
  bonusPaidOn: string | null
  /** 看不到毛利的人為 null。 */
  formulaNote: string | null
  /** 發獎金日在本季以前、之前沒發到（逾期補發）。 */
  overdue: boolean
  /** 「每期款獎金：專案X第N期」。 */
  sourceLabel: string
}

/** 本批實發＝季獎金比例制＋每期款獎金。 */
export function runGrandAmount(totals: Pick<BonusTotals, "amount" | "billingAmount">): number {
  return Math.round(((totals.amount ?? 0) + (totals.billingAmount ?? 0)) * 100) / 100
}

export type BonusRunKind = "regular" | "reversal"

export interface BonusRun {
  id: string
  label: string
  asOf: string
  status: BonusRunStatus
  /** regular＝季批次；reversal＝紅字沖銷（金額為負） */
  kind: BonusRunKind
  reversesRunId: string | null
  /** 被哪個有效沖銷批次沖掉了（含草稿＝沖銷中） */
  reversedByRunId: string | null
  reversedByStatus: BonusRunStatus | null
  paidOn: string | null
  totals: BonusTotals
  note: string | null
  createdByEmpId: string | null
  paidByEmpId: string | null
  createdAt: string
  updatedAt: string
  // 核准（舊 API 沒有這些欄位）
  submittedAt?: string | null
  submittedByEmpId?: string | null
  approvedAt?: string | null
  approvedByEmpId?: string | null
  approvedAmount?: number | null
  returnedAt?: string | null
  returnedByEmpId?: string | null
  returnReason?: string | null
  /** 送審人與核准人相同（老闆兼 HR 自己送審自己核准）。 */
  selfApproved?: boolean
}

export interface BonusRunItem {
  id: string | null
  runId: string | null
  projectId: string
  projectCode: string | null
  projectName: string | null
  employeeId: string
  employeeName: string | null
  empNo: string | null
  roleInProject: string | null
  shareMode: "pool_pct" | "fixed_amount" | string
  sharePct: number | null
  shareAmount: number | null
  bonusPool: number | null
  /** 專案獎金比例（百分數，例如 2 代表 2%）；舊快照可能沒有。 */
  bonusRatePct?: number | null
  contractTotal: number | null
  receivedTotal: number
  /** 前次已累積收款、本次新增收款；舊快照由 UI 相容回退。 */
  previousReceived?: number
  previousReceivedPct?: number
  currentReceived?: number
  currentReceivedPct?: number
  unallocatedPct?: number
  projectNote?: string | null
  /** 0～1。 */
  receivedPct: number
  entitledCumulative: number
  paidBefore: number
  amount: number
  overpaid: boolean
  overpaidBy: number
  /** 2026-10-26 起：獎金池基礎與毛利明細；舊明細為 null／缺。 */
  basis?: BonusBasis | null
  revenue?: number
  cost?: number | null
  disbursementCost?: number | null
  subcontractCost?: number | null
  grossProfit?: number | null
  /** 累計含稅入帳（Excel 制的計算基礎）與營業稅率；舊明細沒有。 */
  taxInclusiveRevenue?: number | null
  vatRate?: number | null
  overContractPct?: number | null
}

export interface BonusRunSnapshotProject {
  projectId: string
  code: string | null
  name: string | null
  shareMode: string
  bonusPool: number | null
  contractTotal: number | null
  receivedTotal: number
  memberCount: number
  skipped: boolean
}

export interface BonusRunSnapshot {
  asOf?: string
  projects?: BonusRunSnapshotProject[]
  skipped?: BonusSkipped[]
  /** 封存而不列入的專案（複製取代的原案、封存後沒有新入帳／成本）。 */
  excludedArchived?: Array<{ projectId: string; reason: string; code: string | null; name: string | null }>
  warnings?: BonusWarning[]
  /** 舊階段被取代前沒發的獎金（decision null＝待老闆確認）。 */
  replacedUnpaid?: BonusReplacedUnpaid[]
  /** 已入帳、已分配，但沒填發獎金日的每期款獎金。 */
  undatedBillingItems?: BillingBonusAlertItem[]
  /** 已發放後又撤銷入帳的每期款獎金（超發）。 */
  overpaidBillingItems?: BillingBonusAlertItem[]
}

export interface BonusReplacedUnpaid {
  projectId: string
  code: string | null
  name: string | null
  replacedOn: string
  total: number
  decision: "include" | "exclude" | null
  /** 沒列入本批的原因；納入或舊快照沒有。 */
  reason?: string | null
  members: Array<{ employeeId: string; name: string | null; amount: number }>
}

export interface BillingBonusAlertItem {
  projectId: string
  billingId: string
  employeeId: string
  employeeName: string | null
  amount: number
  receivedOn: string | null
  sourceLabel: string
}

export interface BonusRunDetail {
  run: BonusRun
  items: BonusRunItem[]
  /** 2026-11-19：本批帶入的每期款獎金；舊 API 沒有。 */
  billingItems?: BonusRunBillingItem[]
  /** 只差入帳的每期款獎金：顯示「未入帳，暫不列入」，不計入金額。 */
  pendingBillingItems?: BonusRunBillingItem[]
  snapshot: BonusRunSnapshot | null
  /** 呼叫者是不是老闆（能核准／退回）。 */
  canApprove?: boolean
  /** 呼叫者就是送審人（2026-10-27）：不能核准／退回自己送審的批次，畫面隱藏按鈕並說明（見 SELF_SUBMITTED_NOTE）。 */
  selfSubmitted?: boolean
  /** PATCH 重算後從送審中／已核准退回草稿。 */
  returnedToDraft?: boolean
  /**
   * 看得到毛利類欄位（老闆／platform_admin／授權 HR；2026-10-26）。false 時 grossProfit／cost／bonusRatePct／
   * bonusPool 等欄位是 null，畫面要整欄隱藏而不是顯示「—」。舊 API 沒有＝看得到。
   */
  canSeeProfit?: boolean
  /** I-1：看得到獎金趴數（老闆＋算獎金的人）。false 時 sharePct／unallocatedPct 是 null，畫面整欄隱藏。舊 API 沒有＝看得到。 */
  canSeeSharePct?: boolean
  /**
   * 本批獎金寫進哪個月薪資（2026-12-27 季獎金入薪資）：發放回應帶 period，
   * 已發放批次明細帶 periods；null／省略＝還沒發放或連動上線前的舊批次。
   */
  payroll?: {
    period?: string
    periods?: string[]
    rowCount: number
    total: number
    /** 發放回應才有：實際進哪個月薪資、為什麼順延。 */
    message?: string
    /** 該月不會有薪資單的人（2026-12-28）：這筆錢不會隨薪資發出去。舊 API 沒有。 */
    noPayslip?: BonusNoPayslip[]
  } | null
}

export interface BonusNoPayslip {
  employeeId: string
  name: string
  reason: "left" | "inactive" | "not_hired" | "no_salary"
}

const NO_PAYSLIP_REASON: Record<BonusNoPayslip["reason"], string> = {
  left: "已離職",
  inactive: "已停用",
  not_hired: "該月還沒到職",
  no_salary: "沒有薪資設定",
}

/** 「這幾位該月不會有薪資單」的提醒文字；沒有就 null。 */
export function noPayslipWarning(list: readonly BonusNoPayslip[] | undefined): string | null {
  if (!list || list.length === 0) return null
  return `這幾位在該月不會有薪資單，獎金不會隨薪資發出去，請另外處理：${list.map((e) => `${e.name}（${NO_PAYSLIP_REASON[e.reason] ?? e.reason}）`).join("、")}`
}

export interface BonusRunPreview {
  label: string
  asOf: string
  items: BonusRunItem[]
  /** 2026-11-19：自動帶入的每期款獎金；舊 API 沒有。 */
  billingItems?: BonusRunBillingItem[]
  /** 只差入帳的每期款獎金：顯示「未入帳，暫不列入」，不計入金額。 */
  pendingBillingItems?: BonusRunBillingItem[]
  totals: BonusTotals
  snapshot: BonusRunSnapshot
  /** 同 BonusRunDetail.canSeeProfit。 */
  canSeeProfit?: boolean
  /** I-1：看得到獎金趴數（老闆＋算獎金的人）。false 時 sharePct／unallocatedPct 是 null，畫面整欄隱藏。舊 API 沒有＝看得到。 */
  canSeeSharePct?: boolean
}

export interface BonusSummaryQuarter {
  runId: string
  label: string
  year: number
  quarter: number
  paidOn: string | null
  amount: number
  employeeCount: number
  projectCount: number
}

export interface BonusSummaryEmployee {
  employeeId: string
  employeeName: string | null
  empNo: string | null
  amountYear: number
  amountAllTime: number
  runCount: number
}

export interface BonusSummary {
  years: number[]
  year: number | null
  yearTotal: number
  allTimeTotal: number
  byQuarter: BonusSummaryQuarter[]
  byEmployee: BonusSummaryEmployee[]
  comparison: {
    latest: BonusSummaryQuarter | null
    previous: BonusSummaryQuarter | null
    delta: number | null
    deltaPct: number | null
    byEmployee: Array<{
      employeeId: string
      employeeName: string | null
      empNo: string | null
      latest: number
      previous: number
      delta: number
    }>
  }
}

/** ESS 我的獎金歷史：精簡白名單（不含入帳／成本／毛利／獎金池／比例等可反推毛利的欄位）。 */
export interface MyBonusHistoryRow {
  id: string
  runId: string
  label: string
  asOf: string
  paidOn: string | null
  kind: BonusRunKind
  projectId: string
  projectCode: string | null
  projectName: string | null
  roleInProject: string | null
  shareMode: string
  sharePct: number | null
  shareAmount: number | null
  /** 本期金額。 */
  amount: number
  /** 該專案截至這一期本人累計已發。 */
  paidCumulative: number
  basis: BonusBasis | null
  /** 2026-11-19：'billing'＝每期款獎金（隨季獎金批次發放）；舊 API 沒有＝季獎金。 */
  source?: "quarterly" | "billing"
  sourceLabel?: string | null
}

/* -------------------------------------------------------------------- 呼叫 -- */
export function previewBonusRun(body: { asOf?: string; label?: string }) {
  return apiFetch<BonusRunPreview>("/bonus-runs/preview", { method: "POST", body: JSON.stringify(body) })
}

export function createBonusRun(body: { asOf: string; label: string; note?: string | null }) {
  return apiFetch<BonusRunDetail>("/bonus-runs", { method: "POST", body: JSON.stringify(body) })
}

export function listBonusRuns() {
  return apiFetch<{ runs: BonusRun[]; canApprove?: boolean }>("/bonus-runs")
}

/** HR 送審（草稿 → 送審中，通知老闆）。 */
export function submitBonusRun(id: string) {
  return apiFetch<BonusRunDetail>(`/bonus-runs/${id}/submit`, { method: "POST", body: "{}" })
}

/** 老闆核准（送審中 → 已核准）。 */
export function approveBonusRun(id: string) {
  return apiFetch<BonusRunDetail>(`/bonus-runs/${id}/approve`, { method: "POST", body: "{}" })
}

/** 老闆退回草稿（需原因）。 */
export function returnBonusRun(id: string, reason: string) {
  return apiFetch<BonusRunDetail>(`/bonus-runs/${id}/return`, { method: "POST", body: JSON.stringify({ reason }) })
}

/** HR 撤回送審（限送審中、需原因；通知老闆）。已核准後只能老闆退回。 */
export function withdrawBonusRun(id: string, reason: string) {
  return apiFetch<BonusRunDetail>(`/bonus-runs/${id}/withdraw`, { method: "POST", body: JSON.stringify({ reason }) })
}

/** ESS 簽核頁：老闆的待核准獎金批次（非老闆回 canApprove=false、空清單）。 */
export function getMyBonusApprovals() {
  return apiFetch<{ canApprove: boolean; runs: BonusRunDetail[] }>("/my/bonus-approvals")
}

export function getBonusRun(id: string) {
  return apiFetch<BonusRunDetail>(`/bonus-runs/${id}`)
}

export function patchBonusRun(id: string, body: { asOf?: string; label?: string; note?: string | null; recompute?: boolean }) {
  return apiFetch<BonusRunDetail>(`/bonus-runs/${id}`, { method: "PATCH", body: JSON.stringify(body) })
}

export function payBonusRun(id: string, body: { paidOn?: string } = {}) {
  return apiFetch<BonusRunDetail>(`/bonus-runs/${id}/pay`, { method: "POST", body: JSON.stringify(body) })
}

/** 對 paid 批次開紅字沖銷草稿；之後走 payBonusRun 才生效。 */
export function reverseBonusRun(id: string, reason: string) {
  return apiFetch<BonusRunDetail>(`/bonus-runs/${id}/reverse`, { method: "POST", body: JSON.stringify({ reason }) })
}

export function deleteBonusRun(id: string, reason: string) {
  return apiFetch<{ ok: true; id: string }>(`/bonus-runs/${id}`, { method: "DELETE", body: JSON.stringify({ reason }) })
}

export function getBonusSummary(params: { year?: number | null; empId?: string | null } = {}) {
  const qs = new URLSearchParams()
  if (params.year) qs.set("year", String(params.year))
  if (params.empId) qs.set("empId", params.empId)
  const q = qs.toString()
  return apiFetch<{ summary: BonusSummary }>(`/bonus-runs/summary${q ? `?${q}` : ""}`)
}

export function exportBonusRunXlsx(run: Pick<BonusRun, "id" | "label">) {
  return apiDownload(`/bonus-runs/${run.id}/export.xlsx`, `獎金季發放-${run.label}.xlsx`)
}

export function getMyBonusHistory() {
  return apiFetch<{ rows: MyBonusHistoryRow[]; total: number; canSeeSharePct?: boolean }>("/my/bonus-history")
}

/* -------------------------------------------------------------------- 顯示 -- */
export const BONUS_RUN_STATUS_LABELS: Record<BonusRunStatus, string> = {
  draft: "草稿",
  pending_approval: "送審中",
  approved: "已核准",
  paid: "已發放",
}

export const BONUS_BASIS_LABELS: Record<BonusBasis, string> = {
  tax_inclusive_receipts: "含稅入帳制",
  gross_profit: "毛利制",
  legacy_pool: "舊制（手填獎金池）",
  fixed_amount: "固定金額",
}

export const BONUS_ARCHIVE_EXCLUDE_LABELS: Record<string, string> = {
  duplicate_replaced: "已複製成新案（封存後沒有新的尾款要發）",
  archived_settled: "已封存，所有成員的獎金都已結清",
}

export const BONUS_SKIP_REASON_LABELS: Record<BonusSkipReason, string> = {
  no_contract: "沒有我方承攬合約（無分母）",
  no_pool: "pool_pct 但沒填獎金池",
}

const BONUS_ERRORS: Record<string, string> = {
  // 2026-10-27 職責分離（放最前面：完整字串、不會被其他 code 包含）。
  self_approval_forbidden: "你是這批的送審人，不能核准或退回自己送審的批次，請由其他平台管理員（老闆）處理",
  no_other_approver: "除了你之外沒有人能核准（送審人不能核准自己送審的批次）——請改由其他 HR 送審，或先新增一位平台管理員",
  label_already_paid: "這個期別已經發放過，不能重跑；要更正請對已發放的批次做沖銷",
  label_exists: "這個期別已經有一筆批次（同期別只能一筆；先刪掉舊草稿再建）",
  not_draft: "這個狀態不能做這個動作（已發放的批次是凍結快照；送審中／已核准要先退回草稿才能刪除）",
  not_approved: "要先送審並經老闆核准才能發放",
  not_pending: "只有送審中的批次能核准",
  not_returnable: "只有送審中或已核准的批次能退回",
  not_withdrawable: "只有送審中（尚未核准）的批次能撤回；已核准請老闆退回",
  not_approver: "只有老闆（租戶設定的最終核准人）能核准或退回",
  boss_not_configured: "還沒設定老闆（最終核准人）——請先到「公司設定 → 簽核」設定老闆再送審",
  amount_changed: "送審後金額有變動：老闆請按「退回」；HR 請按「重算」（會自動退回草稿）後重新送審",
  status_changed: "狀態剛被別人改過，請重新整理",
  schema_not_ready: "資料庫尚未套用獎金核准（migration 0073），請先通知管理員套用",
  migration_required: "資料庫尚未套用季獎金入薪資（migration 0208），獎金還沒寫進薪資、批次也未發放，請先通知管理員套用後再發放",
  stale_paid_before: "這份草稿建立後又有別的批次發放了，累計已發已過期——請先「重算」再發放",
  stale_billing_items: "每期款獎金在核准後有變動或已在別批發放，請先重算",
  not_paid: "只有已發放的批次才能沖銷；草稿直接刪除即可",
  already_reversed: "這批已經有沖銷批次了（可能還是草稿，到批次列表找「-沖銷」那筆）",
  not_latest_paid: "只能沖銷最新一批已發放的批次——後面已經有別批發放了，要沖就從最新的往回沖",
  reversal_of_reversal: "沖銷批次不能再被沖銷",
  reversal_not_editable: "沖銷批次的內容是原批取負，不能重算或改期別；只能改備註",
  invalid_body: "欄位格式不正確",
  invalid_query: "查詢參數不正確",
  not_found: "找不到這筆批次（可能已刪除）",
}

/* ---------------------------------------------------------------- 待補清單 -- */
export type BonusGapKind =
  | "no_members" | "no_rate" | "no_contract" | "pct_under" | "pct_over" | "inactive_member"
  | "billing_no_people" | "billing_no_date" | "billing_not_set" | "dual_source" | "partial_receipt"

export interface BonusGap {
  kind: BonusGapKind
  projectId: string
  code: string | null
  name: string | null
  target: "members" | "rate" | "contract" | "stages"
  text: string
}

export interface BonusGaps {
  quarter: { label: string; start: string; end: string }
  gaps: BonusGap[]
  unsettled: Array<{ label: string; asOf: string; receiptCount: number }>
  afterAsOf: Array<{ runId: string; label: string; asOf: string; count: number }>
}

export const BONUS_GAP_LABELS: Record<BonusGapKind, string> = {
  no_members: "沒有成員",
  no_rate: "沒設獎金比例",
  no_contract: "沒有合約金額",
  pct_under: "分潤未滿 100%",
  pct_over: "分潤超過 100%",
  inactive_member: "成員已離職或停用",
  billing_no_people: "每期款沒設人",
  billing_no_date: "沒填發獎金日",
  billing_not_set: "每期款沒設獎金",
  dual_source: "可能重複發",
  partial_receipt: "只收到部分款項",
}

/** 專案頁的錨點（app/admin/projects/[id]/page.tsx）。 */
const GAP_ANCHORS: Record<BonusGap["target"], string> = {
  members: "project-bonus",
  rate: "project-bonus",
  contract: "project-contracts",
  stages: "project-stages",
}

export function bonusGapHref(g: Pick<BonusGap, "projectId" | "target">): string {
  return `/admin/projects/${g.projectId}#${GAP_ANCHORS[g.target]}`
}

/** 本季獎金待補清單（唯讀）。runId＝看那一批的季；null＝今天所在季。 */
export function getBonusGaps(runId: string | null = null) {
  return apiFetch<BonusGaps>(`/bonus-runs/gaps${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`)
}

/** 送審／核准用的一句摘要：「還有 3 筆待補：沒有成員 2、可能重複發 1」；沒有回空字串。 */
export function bonusGapsSummary(g: Pick<BonusGaps, "gaps" | "afterAsOf">): string {
  const counts = new Map<string, number>()
  for (const x of g.gaps) {
    const label = BONUS_GAP_LABELS[x.kind] ?? "待確認"
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const parts: string[] = []
  if (g.gaps.length > 0) parts.push(`還有 ${g.gaps.length} 筆待補：${[...counts].map(([label, n]) => `${label} ${n}`).join("、")}。`)
  for (const a of g.afterAsOf) parts.push(`基準日 ${a.asOf} 之後還有 ${a.count} 筆入帳不會列入比例制。`)
  return parts.join("")
}

/** 送審人看到的說明（隱藏核准／退回按鈕時顯示）。 */
export const SELF_SUBMITTED_NOTE = "你是這批的送審人，不能核准或退回自己送審的批次，請由其他平台管理員（老闆）處理。"

/** 這個人能不能對這批按核准／退回：老闆或平台管理員，且不是送審人。純函式。 */
export function canDecideBonusRun(detail: Pick<BonusRunDetail, "canApprove" | "selfSubmitted"> | null | undefined): boolean {
  return detail?.canApprove === true && detail.selfSubmitted !== true
}

export function humanizeBonusError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : fallback
  // 薪資端的錯誤要點出月份與人名，用伺服器的說明原文。
  const server = (err as { serverMessage?: string } | null)?.serverMessage
  if (server && /payroll_(locked|cleanup_failed)/.test(msg)) return server
  for (const [code, text] of Object.entries(BONUS_ERRORS)) {
    if (msg.includes(code)) return text
  }
  return apiErrorMessage(err, fallback)
}

/** 今天（台北）'YYYY-MM-DD'。 */
export const todayKey = (): string => essTodayKey(TAIPEI_TZ)

/** 預設期別標籤：基準日所在年-季，如 2026-08-15 → "2026-Q3"。 */
export function defaultBonusLabel(dateKey: string): string {
  const month = Number(dateKey.slice(5, 7))
  const q = Math.min(4, Math.max(1, Math.ceil(month / 3)))
  return `${dateKey.slice(0, 4)}-Q${q}`
}

export function fmtMoney(n: number | null | undefined): string {
  return formatMoney(n)
}

export function fmtPct(p: number | null | undefined): string {
  return p == null ? "—" : `${Math.round(p * 1000) / 10}%`
}
