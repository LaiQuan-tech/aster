import { supabaseAdmin } from "../lib/supabase.js"
import { selectAllPages } from "../lib/select-all-pages.js"
import { OUR_CONTRACT_ROLES } from "../lib/contract-role.js"
import { localDateKey, todayKey } from "../lib/tz.js"
import { loadGrossProfitInput, summarizeProjectGrossProfit } from "./project-gross-profit.js"
import { DEFAULT_VAT_RATE, summarizeContracts } from "./project-money.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { isUniqueViolation } from "./project-code.js"
import { writeAuditLog } from "./audit.js"
import { enqueue } from "./notify.js"
import { loadBossEmpId } from "./late-reports.js"
import { bossNotificationRecipients, isBossOrPlatformAdmin, isPlatformAdminRole, loadPlatformAdminEmpIds } from "../lib/boss.js"
import { actorIsInactive } from "../lib/actor-status.js"
import { bonusRunsHaveApproval, columnsExist } from "../lib/schema-compat.js"
import { logger } from "../lib/logger.js"
import {
  BILLING_BONUS_PAID_ERRCODE,
  billingFingerprintEntries,
  billingNetKey,
  compareBillingItems,
  loadBillingBonusAlerts,
  loadBillingNetPaid,
  loadRunBillingCandidates,
  loadRunBillingItemRows,
  replaceRunBillingItems,
  runQuarterOf,
  serializeCandidate,
  serializeRunBillingItem,
  sourceLabelOf,
  type RunBillingItemCalc,
  type RunBillingItemRow,
  type SerializedRunBillingItem,
} from "./billing-bonus.js"
import {
  AMOUNT_CHANGED_RETURN_REASON,
  amountFingerprint,
  archiveStageOf,
  isDuplicateReplacedArchive,
  receiptBaseAmount,
  type ReceiptAudit,
  type UnpaidDecisionInput,
  statusAfterRecompute,
  transitionOf,
  BONUS_BASIS_LABEL,
  parseBonusPoolBasis,
  type BonusPoolBasis,
  buildBonusSummary,
  computeBonusRun,
  defaultRunLabel,
  projectBonusBasisOf,
  type ArchiveStage,
  type BonusBasis,
  paidBeforeKey,
  reversalItemsOf,
  reversalTotalsOf,
  type BonusRunKind,
  type BonusItemCalc,
  type BonusProjectInput,
  type BonusRunStatus,
  type BonusSummary,
  type BonusTotals,
  type SummaryItemInput,
  type SummaryRunInput,
} from "./bonus-run.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { runAfterResponse } from "../lib/wait-until.js"
import {
  BonusPayrollCleanupError,
  BonusPayrollLockedError,
  BonusPayrollSchemaError,
  bonusRunPayrollSummary,
  postBonusRunToPayroll,
  removeBonusRunFromPayroll,
  type BonusPayrollItemInput,
  type BonusPayrollResult,
  type BonusPayrollSummary,
} from "./bonus-payroll.js"

/**
 * 獎金季發放批次的 IO（bonus_runs／bonus_run_items）。算法在 bonus-run.ts（純函式），
 * 這裡負責：把專案／成員／合約／入帳從 DB 讀成純函式的輸入、把結果寫成快照、
 * 狀態機（draft → paid）、軟刪、列表／明細／歷年彙總／ESS 個人紀錄。
 *
 * ── 狀態機 ────────────────────────────────────────────────────────
 *   draft ──pay──▶ paid（凍結：DB trigger forbid_paid_bonus_mutation 擋 UPDATE/DELETE）
 *   draft ──delete──▶ 軟刪（deleted_at；no_hard_delete 不允許實體刪）
 *   paid 不能改、不能刪、也**不做 void**：發錯了就再開一批（v1 尚未提供負數
 *   調整批次，見 routes/bonus-runs.ts 檔頭）。
 *
 * ── draft 重算與「stale」明細列 ─────────────────────────────────────
 * PATCH draft 會重算 items。bonus_run_items 對正式租戶掛了 no_hard_delete，
 * 重算時「這個人已經不在該案成員名單」的舊列**刪不掉**，只能就地歸零並在
 * snapshot 標 `stale: true`；所有讀取端（明細／xlsx／summary／ESS）一律過濾
 * stale 列，paid_before 加總也不受影響（金額已是 0）。同一人日後再被加回成員，
 * upsert 會把同一列救回來（unique(run, project, employee)）。
 *
 * ── pay 前的一致性檢查 ───────────────────────────────────────────────
 * 兩個 draft 同時存在、先 pay 了其中一個，另一個 draft 存的 paid_before 就過期了
 * （沒扣到剛發出去的那筆）——直接 pay 會重複發放。所以 pay 時逐列重抓 paid_before
 * 比對，任何一列不一致就 409 stale_paid_before，要求先重算（PATCH）再 pay。
 */

export class BonusRunError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(code)
    this.name = "BonusRunError"
  }
}

/**
 * 呼叫者。role＝employees.role（核准／退回判斷 platform_admin 用；沒帶＝不是 platform_admin）。
 */
export type Actor = { empId: string | null; role?: string | null; active?: boolean }

/* ──────────────────────────────────────────────────────────────────
 * DB 列型別（snake_case）與序列化
 * ────────────────────────────────────────────────────────────────── */

const BASE_RUN_COLS =
  "id, tenant_id, label, as_of, status, kind, reverses_run_id, paid_on, totals, snapshot, note, created_by_emp_id, paid_by_emp_id, created_at, updated_at, deleted_at, deleted_by_emp_id, delete_reason"
const APPROVAL_RUN_COLS =
  "submitted_at, submitted_by_emp_id, approved_at, approved_by_emp_id, approved_amount, approved_fingerprint, returned_at, returned_by_emp_id, return_reason"

/** migration 0073 未套時不 select 核准欄位（讀取照常；送審／核准／發放回 409 schema_not_ready）。 */
async function runCols(): Promise<string> {
  return (await bonusRunsHaveApproval()) ? `${BASE_RUN_COLS}, ${APPROVAL_RUN_COLS}` : BASE_RUN_COLS
}

async function requireApprovalSchema(): Promise<void> {
  if (!(await bonusRunsHaveApproval())) throw new BonusRunError(409, "schema_not_ready", { migration: "0073" })
}

type RunRow = {
  id: string
  tenant_id: string
  label: string
  as_of: string
  status: string
  kind: string
  reverses_run_id: string | null
  paid_on: string | null
  totals: BonusTotals | Record<string, never> | null
  snapshot: Record<string, unknown> | null
  note: string | null
  created_by_emp_id: string | null
  paid_by_emp_id: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
  deleted_by_emp_id: string | null
  delete_reason: string | null
  // 0073 起（未套時不存在）
  submitted_at?: string | null
  submitted_by_emp_id?: string | null
  approved_at?: string | null
  approved_by_emp_id?: string | null
  approved_amount?: string | number | null
  approved_fingerprint?: string | null
  returned_at?: string | null
  returned_by_emp_id?: string | null
  return_reason?: string | null
}

const ITEM_COLS =
  "id, tenant_id, run_id, project_id, employee_id, share_mode, share_pct, share_amount, bonus_pool, contract_total, received_total, received_pct, entitled_cumulative, paid_before, amount, overpaid, snapshot, created_at"

type ItemRow = {
  id: string
  tenant_id: string
  run_id: string
  project_id: string
  employee_id: string
  share_mode: string
  share_pct: string | number | null
  share_amount: string | number | null
  bonus_pool: string | number | null
  contract_total: string | number | null
  received_total: string | number
  received_pct: string | number
  entitled_cumulative: string | number
  paid_before: string | number
  amount: string | number
  overpaid: boolean
  snapshot: ItemSnapshot | null
  created_at: string
}

/** 明細列的快照：試算當下的顯示資訊（人名／案名日後改了也不影響已發放批次的可讀性）。 */
export type ItemSnapshot = {
  projectCode?: string | null
  projectName?: string | null
  employeeName?: string | null
  empNo?: string | null
  roleInProject?: string | null
  bonusRatePct?: number | null
  previousReceived?: number
  previousReceivedPct?: number
  currentReceived?: number
  currentReceivedPct?: number
  unallocatedPct?: number
  projectNote?: string | null
  overpaidBy?: number
  stale?: boolean
  /** 2026-10-26 起：獎金池基礎與毛利明細（舊批次沒有這些鍵）。 */
  basis?: BonusBasis
  cost?: number
  disbursementCost?: number
  subcontractCost?: number
  grossProfit?: number
  overContractPct?: number | null
  /** 2026-10-27 起（Excel 含稅入帳制）：營業稅率與累計含稅入帳。 */
  vatRate?: number
  taxInclusiveRevenue?: number
  /** 被新階段取代的舊階段尾款：第一次被取代的日期。 */
  replacedStageArchivedOn?: string
  /** 本列含的「取代前未發、老闆決定納入」金額。 */
  replacedStageBasePaid?: number
}

export type SerializedRun = {
  id: string
  label: string
  asOf: string
  status: BonusRunStatus
  /** regular＝季批次；reversal＝紅字沖銷批次（金額為負）。 */
  kind: BonusRunKind
  /** kind=reversal 時：被沖銷的批次。 */
  reversesRunId: string | null
  /** 這一批被哪個（有效的）沖銷批次沖掉了；含草稿——草稿代表「沖銷中」。 */
  reversedByRunId: string | null
  reversedByStatus: BonusRunStatus | null
  paidOn: string | null
  totals: BonusTotals
  note: string | null
  createdByEmpId: string | null
  paidByEmpId: string | null
  createdAt: string
  updatedAt: string
  // ── 核准（#7）──
  submittedAt: string | null
  submittedByEmpId: string | null
  approvedAt: string | null
  approvedByEmpId: string | null
  /** 核准（送審）當下的本批合計。 */
  approvedAmount: number | null
  /** 最近一次退回草稿（老闆退回或金額變動自動退回）。 */
  returnedAt: string | null
  returnedByEmpId: string | null
  returnReason: string | null
  /** 送審人與核准人是同一人（老闆兼 HR 自己送審自己核准）。 */
  selfApproved: boolean
}

export type SerializedItem = {
  id: string | null
  runId: string | null
  projectId: string
  projectCode: string | null
  projectName: string | null
  employeeId: string
  employeeName: string | null
  empNo: string | null
  roleInProject: string | null
  shareMode: string
  sharePct: number | null
  shareAmount: number | null
  bonusPool: number | null
  bonusRatePct: number | null
  contractTotal: number | null
  receivedTotal: number
  receivedPct: number
  previousReceived: number
  previousReceivedPct: number
  currentReceived: number
  currentReceivedPct: number
  unallocatedPct: number
  projectNote: string | null
  entitledCumulative: number
  paidBefore: number
  amount: number
  overpaid: boolean
  overpaidBy: number
  /** 獎金池基礎；2026-10-26 前建立的明細為 null。 */
  basis: BonusBasis | null
  /** 累計入帳（＝receivedTotal，未稅）。 */
  revenue: number
  /** 累計已發生專案成本（毛額）；舊明細 null。 */
  cost: number | null
  disbursementCost: number | null
  subcontractCost: number | null
  /** 累計已實現毛利；舊明細 null。 */
  grossProfit: number | null
  /** 入帳超過合約幾 %；沒超過 null。 */
  overContractPct: number | null
  /** 累計含稅入帳（Excel 制的計算基礎）與營業稅率；舊明細 null（選填：舊呼叫端建構的明細可省略）。 */
  taxInclusiveRevenue?: number | null
  vatRate?: number | null
  /** 有值＝被新階段取代的舊階段，本列只發封存日（這個日期）之後入帳的尾款。 */
  replacedStageArchivedOn?: string
}

export function num(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null
  const n = typeof v === "number" ? v : parseFloat(v)
  return Number.isFinite(n) ? n : null
}

/**
 * 共用分頁 fetcher：正式庫 PostgREST 設定 max-rows=1000，單次 `.select()` 超過
 * 這個數字會被「靜默」截斷（不是 error，`data` 就是只剩 1000 列）。任何筆數
 * 會隨資料量長大的查詢（跨專案／跨批次彙總，不是單一 run 的明細）都要繞過這
 * 個上限——樣板同 routes/disbursement-reports.ts 的 loadYearPaidDisbursements：
 * 委派 lib/select-all-pages.ts 的 selectAllPages（回傳不足一頁就停）。
 *
 * `build` 必須自己下穩定的 `.order()`（沒有明確排序，跨頁 `.range()` 不保證
 * 涵蓋所有列）＋`.range(from, to)`；這裡只負責分頁迴圈與錯誤訊息前綴
 * （context，方便看是哪個呼叫端出錯）。
 */
async function fetchAll<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  context: string,
): Promise<T[]> {
  // 委派共用 helper：回傳不足一頁就停（lib/select-all-pages.ts）。
  return selectAllPages<T>(build, context)
}

/**
 * 併發時的 DB 層防線：forbid_paid_bonus_mutation（sql/0034）用 ERRCODE restrict_violation
 * （23001）擋住對已 paid 批次的寫入。updateRun 的「查狀態 → 寫 items → 寫 run」之間若被
 * 另一個 payRun 搶先，items 的寫入會撞到這個 trigger——那不是 500，是「已經不是 draft」。
 */
function isPaidFrozen(err: { code?: string; message?: string } | null | undefined): boolean {
  return err?.code === "23001" || /已發放（paid）/.test(err?.message ?? "")
}

const EMPTY_TOTALS: BonusTotals = {
  amount: 0,
  entitledCumulative: 0,
  paidBefore: 0,
  itemCount: 0,
  employeeCount: 0,
  projectCount: 0,
  overpaidCount: 0,
  skipped: [],
  warnings: [],
}

function serializeRun(row: RunRow, reversedBy?: { id: string; status: string } | null): SerializedRun {
  const t = (row.totals ?? {}) as Partial<BonusTotals>
  return {
    id: row.id,
    label: row.label,
    asOf: row.as_of,
    status: row.status as BonusRunStatus,
    kind: (row.kind === "reversal" ? "reversal" : "regular") as BonusRunKind,
    reversesRunId: row.reverses_run_id,
    reversedByRunId: reversedBy?.id ?? null,
    reversedByStatus: (reversedBy?.status as BonusRunStatus | undefined) ?? null,
    paidOn: row.paid_on,
    totals: { ...EMPTY_TOTALS, ...t, skipped: Array.isArray(t.skipped) ? t.skipped : [], warnings: Array.isArray(t.warnings) ? t.warnings : [] },
    note: row.note,
    createdByEmpId: row.created_by_emp_id,
    paidByEmpId: row.paid_by_emp_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    submittedAt: row.submitted_at ?? null,
    submittedByEmpId: row.submitted_by_emp_id ?? null,
    approvedAt: row.approved_at ?? null,
    approvedByEmpId: row.approved_by_emp_id ?? null,
    approvedAmount: num(row.approved_amount),
    returnedAt: row.returned_at ?? null,
    returnedByEmpId: row.returned_by_emp_id ?? null,
    returnReason: row.return_reason ?? null,
    selfApproved: !!row.approved_by_emp_id && row.approved_by_emp_id === row.submitted_by_emp_id,
  }
}

function isStale(row: ItemRow): boolean {
  return row.snapshot?.stale === true
}

function serializeItem(row: ItemRow): SerializedItem {
  const s = row.snapshot ?? {}
  return {
    id: row.id,
    runId: row.run_id,
    projectId: row.project_id,
    projectCode: s.projectCode ?? null,
    projectName: s.projectName ?? null,
    employeeId: row.employee_id,
    employeeName: s.employeeName ?? null,
    empNo: s.empNo ?? null,
    roleInProject: s.roleInProject ?? null,
    shareMode: row.share_mode,
    sharePct: num(row.share_pct),
    shareAmount: num(row.share_amount),
    bonusPool: num(row.bonus_pool),
    bonusRatePct: typeof s.bonusRatePct === "number" ? s.bonusRatePct : null,
    contractTotal: num(row.contract_total),
    receivedTotal: num(row.received_total) ?? 0,
    receivedPct: num(row.received_pct) ?? 0,
    previousReceived: typeof s.previousReceived === "number" ? s.previousReceived : 0,
    previousReceivedPct: typeof s.previousReceivedPct === "number" ? s.previousReceivedPct : 0,
    currentReceived: typeof s.currentReceived === "number" ? s.currentReceived : (num(row.received_total) ?? 0),
    currentReceivedPct: typeof s.currentReceivedPct === "number" ? s.currentReceivedPct : (num(row.received_pct) ?? 0),
    unallocatedPct: typeof s.unallocatedPct === "number" ? s.unallocatedPct : 0,
    projectNote: typeof s.projectNote === "string" ? s.projectNote : null,
    entitledCumulative: num(row.entitled_cumulative) ?? 0,
    paidBefore: num(row.paid_before) ?? 0,
    amount: num(row.amount) ?? 0,
    overpaid: row.overpaid,
    overpaidBy: typeof s.overpaidBy === "number" ? s.overpaidBy : 0,
    basis: s.basis ?? null,
    revenue: num(row.received_total) ?? 0,
    cost: typeof s.cost === "number" ? s.cost : null,
    disbursementCost: typeof s.disbursementCost === "number" ? s.disbursementCost : null,
    subcontractCost: typeof s.subcontractCost === "number" ? s.subcontractCost : null,
    grossProfit: typeof s.grossProfit === "number" ? s.grossProfit : null,
    overContractPct: typeof s.overContractPct === "number" ? s.overContractPct : null,
    taxInclusiveRevenue: typeof s.taxInclusiveRevenue === "number" ? s.taxInclusiveRevenue : null,
    vatRate: typeof s.vatRate === "number" ? s.vatRate : null,
    ...(typeof s.replacedStageArchivedOn === "string" ? { replacedStageArchivedOn: s.replacedStageArchivedOn } : {}),
  }
}

/* ──────────────────────────────────────────────────────────────────
 * 輸入：專案／成員／合約／入帳 → 純函式輸入
 * ────────────────────────────────────────────────────────────────── */

type ProjectMeta = { id: string; code: string | null; name: string }
type EmployeeMeta = { id: string; name: string; emp_no: string | null }

type LoadedInputs = {
  projects: BonusProjectInput[]
  projectMeta: Map<string, ProjectMeta>
  employeeMeta: Map<string, EmployeeMeta>
  /** 每個候選專案的封存階段（active／duplicate_replaced／archived）。 */
  archiveStage: Map<string, ArchiveStage>
  /** 租戶獎金池口徑與營業稅率（沒有任何專案時可能缺）。 */
  poolBasis?: BonusPoolBasis
  vatRate?: number
}

/** 租戶獎金池口徑：tenants.features.bonus.poolBasis；沒設／讀不到 → tax_inclusive_receipts（Excel 制）。 */
export async function loadBonusPoolBasis(tenantId: string): Promise<BonusPoolBasis> {
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`bonus-run loadBonusPoolBasis: ${error.message}`)
  const bonus = ((data?.features as Record<string, unknown> | null)?.bonus ?? null) as { poolBasis?: unknown } | null
  return parseBonusPoolBasis(bonus?.poolBasis)
}

/** 營業稅率：project_settings.vat_rate（專案設定，租戶層）；沒設 → 5%。 */
async function loadVatRate(tenantId: string): Promise<number> {
  const { data, error } = await supabaseAdmin.from("project_settings").select("vat_rate").eq("tenant_id", tenantId).maybeSingle()
  if (error) throw new Error(`bonus-run loadVatRate: ${error.message}`)
  const v = num((data?.vat_rate as string | number | null | undefined) ?? null)
  return v !== null && v >= 0 && v < 1 ? v : DEFAULT_VAT_RATE
}

export async function tenantToday(tenantId: string): Promise<string> {
  const tz = await getTenantTimezone(tenantId)
  return todayKey(tz)
}

type ProjectRow = {
  id: string
  code: string | null
  name: string
  description: string | null
  share_mode: string
  bonus_pool: string | null
  bonus_rate_pct: string | null
  archived_at: string | null
  archive_reason: string | null
  replaced_by_project_id: string | null
}

export type LoadInputsOptions = {
  /** 只算這幾個專案（估算服務用）；省略＝租戶全部。 */
  projectIds?: readonly string[]
  /**
   * 'bonus_run'（預設）：套封存規則（bonus-run.ts archiveStageOf——複製取代的原案排除；其他封存案
   * 標 archived，由 computeBonusRun 在全部成員結清時不列）。'all'：指定的專案一律回傳（估算服務自己依
   * archiveStage 處理）。
   */
  archiveRule?: "bonus_run" | "all"
  /**
   * true＝沒有成員的專案也回傳（members 為空；computeBonusRun 本來就跳過，金額不變）。只給「待補」清單用
   * （services/bonus-gaps-store.ts），試算／批次一律不帶。
   */
  includeMemberless?: boolean
}

/**
 * 有成員的專案（依封存規則篩），含合約總額（我方承攬合約＋追加減，同 billing-store.contractTotal
 * 口徑）、截至 asOf 的實收合計（received_on ≤ asOf；沒填入帳日但有金額的也算——錢已經進來了，
 * 不能因為日期沒登記就從分母消失）與累計已發生專案成本（services/project-gross-profit.ts）。
 */
export async function loadInputs(tenantId: string, asOf: string, opts: LoadInputsOptions = {}): Promise<LoadedInputs> {
  const archiveRule = opts.archiveRule ?? "bonus_run"
  const cols = "id, code, name, description, share_mode, bonus_pool, bonus_rate_pct, archived_at, archive_reason, replaced_by_project_id"
  let projects: ProjectRow[]
  if (opts.projectIds) {
    const ids = [...new Set(opts.projectIds)]
    if (ids.length === 0) return { projects: [], projectMeta: new Map(), employeeMeta: new Map(), archiveStage: new Map() }
    const { data, error } = await supabaseAdmin.from("projects").select(cols).eq("tenant_id", tenantId).in("id", ids)
    if (error) throw new Error(`bonus-run loadInputs (projects): ${error.message}`)
    projects = (data ?? []) as ProjectRow[]
  } else {
    projects = await fetchAll<ProjectRow>(
      (from, to) =>
        supabaseAdmin.from("projects").select(cols).eq("tenant_id", tenantId).is("deleted_at", null).order("id", { ascending: true }).range(from, to),
      "bonus-run loadInputs (projects)",
    )
  }
  const projectMeta = new Map<string, ProjectMeta>(projects.map((p) => [p.id, { id: p.id, code: p.code, name: p.name }]))
  const archiveStage = new Map<string, ArchiveStage>()
  if (projects.length === 0) return { projects: [], projectMeta, employeeMeta: new Map(), archiveStage }
  const ids = projects.map((p) => p.id)

  type MemberRow = { project_id: string; employee_id: string; role_in_project: string | null; share_pct: string | number | null; share_amount: string | number | null }
  const memberRows: MemberRow[] = []
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100)
    memberRows.push(
      ...(await fetchAll<MemberRow>(
        (from, to) =>
          supabaseAdmin
            .from("project_members")
            .select("project_id, employee_id, role_in_project, share_pct, share_amount")
            .eq("tenant_id", tenantId)
            .in("project_id", chunk)
            .order("id", { ascending: true })
            .range(from, to),
        "bonus-run loadInputs (members)",
      )),
    )
  }
  const membersByProject = new Map<string, Array<{ employeeId: string; roleInProject: string | null; sharePct: number | null; shareAmount: number | null }>>()
  for (const m of memberRows) {
    const arr = membersByProject.get(m.project_id) ?? []
    arr.push({
      employeeId: m.employee_id,
      roleInProject: m.role_in_project ?? null,
      sharePct: num(m.share_pct),
      shareAmount: num(m.share_amount),
    })
    membersByProject.set(m.project_id, arr)
  }
  // 試算只看有成員的案；估算服務（指定 projectIds）沒有成員也要回專案層數字。
  const candidates = opts.projectIds || opts.includeMemberless ? projects : projects.filter((p) => (membersByProject.get(p.id) ?? []).length > 0)
  const unpaidDecisions = await loadUnpaidDecisions(tenantId, candidates.map((p) => p.id))
  const tz = candidates.some((p) => p.archived_at || p.replaced_by_project_id || unpaidDecisions.has(p.id)) ? await getTenantTimezone(tenantId) : null
  const archivedOn = (p: ProjectRow): string | null => (p.archived_at ? localDateKey(p.archived_at, tz ?? "Asia/Taipei") : null)
  const replacedAt = await loadReplacedAt(tenantId, candidates, unpaidDecisions)
  const stageOn = (p: ProjectRow): string | null => {
    const at = replacedAt.get(p.id)
    return at ? localDateKey(at, tz ?? "Asia/Taipei") : archivedOn(p)
  }
  for (const p of candidates) archiveStage.set(p.id, replacedAt.has(p.id) ? "duplicate_replaced" : archiveStageOf(stageOn(p), p.archive_reason, asOf, p.replaced_by_project_id))
  if (candidates.length === 0) return { projects: [], projectMeta, employeeMeta: new Map(), archiveStage }
  const candidateIds = candidates.map((p) => p.id)
  // 獎金池口徑與營業稅率（租戶設定）；成本只有毛利制用得到，Excel 含稅入帳制不撈成本。
  const [poolBasis, vatRate] = await Promise.all([loadBonusPoolBasis(tenantId), loadVatRate(tenantId)])
  const gpInput = await loadGrossProfitInput(tenantId, candidateIds, asOf, { includeCost: poolBasis === "gross_profit" })
  const gp = summarizeProjectGrossProfit(candidateIds, gpInput)

  // 被新階段取代的舊階段（2026-12-10 會議）：分出「被取代前就登錄」與之後的尾款，沒發過的尾款進季獎金；
  // 全部結清的由 computeBonusRun 濾掉。
  const replacedOn = new Map<string, string>()
  for (const p of candidates) {
    if (archiveStage.get(p.id) === "duplicate_replaced") replacedOn.set(p.id, stageOn(p) as string)
  }
  const stageBillings = gpInput.billings.filter((b) => replacedOn.has(b.project_id))
  const [audits, baseRuns] = await Promise.all([
    loadReceiptAudits(tenantId, stageBillings.map((b) => b.id).filter((id): id is string => !!id)),
    loadStageBaseRuns(tenantId, [...replacedOn.keys()]),
  ])
  const receivedAtArchive = summarizeProjectGrossProfit([...replacedOn.keys()], {
    billings: stageBillings.map((b) => ({
      ...b,
      received_amount: receiptBaseAmount(
        { receivedOn: b.received_on, receivedAmount: num(b.received_amount) ?? 0 },
        audits.get(b.id ?? "") ?? [],
        replacedAt.get(b.project_id) as string,
        replacedOn.get(b.project_id) as string,
      ),
    })),
    allocations: [],
    subcontractPayments: [],
  })
  const scoped = candidates
  if (scoped.length === 0) return { projects: [], projectMeta, employeeMeta: new Map(), archiveStage }
  const scopedIds = scoped.map((p) => p.id)

  type ContractRow = { id: string; project_id: string; doc_type: string; our_role: string; amount: string | number | null; is_primary?: boolean; signed_on: string | null; created_at: string }
  const contractRows: ContractRow[] = []
  for (let i = 0; i < scopedIds.length; i += 100) {
    const chunk = scopedIds.slice(i, i + 100)
    contractRows.push(
      ...(await fetchAll<ContractRow>(
        (from, to) =>
          supabaseAdmin
            .from("contracts")
            .select("id, project_id, doc_type, our_role, amount, is_primary, signed_on, created_at")
            .eq("tenant_id", tenantId)
            .in("project_id", chunk)
            .in("our_role", OUR_CONTRACT_ROLES)
            .in("doc_type", ["contract", "change_order", "quotation"])
            .is("deleted_at", null)
            .order("id", { ascending: true })
            .range(from, to),
        "bonus-run loadInputs (contracts)",
      )),
    )
  }
  // 獎金的合約分母與專案頁同一支算法（summarizeContracts，2026-12-28）：有主約只算主約＋追加減；沒有主約標記的舊資料
  // 照舊把承攬合約書全部加總；沒有任何合約書＝最新有效報價單＋追加減；都沒有＝沒有合約總額。
  const contractsBy = new Map<string, ContractRow[]>()
  for (const c of contractRows) {
    const list = contractsBy.get(c.project_id)
    if (list) list.push(c)
    else contractsBy.set(c.project_id, [c])
  }
  const contractTotal = new Map<string, number>()
  for (const [projectId, rows] of contractsBy) {
    const { total } = summarizeContracts(rows)
    if (total !== null) contractTotal.set(projectId, total)
  }

  const empIds = [...new Set(scoped.flatMap((p) => (membersByProject.get(p.id) ?? []).map((m) => m.employeeId)))]
  let employeeMeta = new Map<string, EmployeeMeta>()
  if (empIds.length > 0) {
    const { data: empRows, error: eErr } = await supabaseAdmin
      .from("employees")
      .select("id, name, emp_no")
      .eq("tenant_id", tenantId)
      .in("id", empIds)
    if (eErr) throw new Error(`bonus-run loadInputs (employees): ${eErr.message}`)
    employeeMeta = new Map<string, EmployeeMeta>(
      ((empRows ?? []) as EmployeeMeta[]).map((e) => [e.id, { id: e.id, name: e.name, emp_no: e.emp_no ?? null }]),
    )
  }

  const inputs: BonusProjectInput[] = scoped.map((p) => {
    const money = gp.get(p.id)
    return {
      projectId: p.id,
      shareMode: p.share_mode,
      bonusPool: num(p.bonus_pool),
      bonusRatePct: num(p.bonus_rate_pct),
      projectNote: p.description,
      contractTotal: contractTotal.has(p.id) ? (contractTotal.get(p.id) as number) : null,
      receivedTotal: money?.revenue ?? 0,
      cost: money?.cost ?? 0,
      disbursementCost: money?.disbursementCost ?? 0,
      subcontractCost: money?.subcontractCost ?? 0,
      archived: archiveRule === "bonus_run" && archiveStage.get(p.id) === "archived",
      poolBasis,
      vatRate,
      members: membersByProject.get(p.id) ?? [],
      ...(replacedOn.has(p.id)
        ? {
            replacedStage: {
              archivedOn: replacedOn.get(p.id) as string,
              receivedAtArchive: receivedAtArchive.get(p.id)?.revenue ?? 0,
              paidAtArchive: sumBaseRuns((baseRuns.get(p.id) ?? []).filter((r) => !r.reversed)),
              unpaidDecision: decisionInputOf(unpaidDecisions.get(p.id), baseRuns.get(p.id) ?? []),
              decisionState: {
                replacedAt: replacedAt.get(p.id) as string,
                baseRunIds: (baseRuns.get(p.id) ?? []).map((r) => r.runId),
                reversedRunIds: (baseRuns.get(p.id) ?? []).filter((r) => r.reversed).map((r) => r.runId),
              },
            },
          }
        : {}),
    }
  })
  return { projects: inputs, projectMeta, employeeMeta, archiveStage, poolBasis, vatRate }
}

/**
 * 舊階段第一次被取代的時間（ISO）：新階段的建立時間與目前封存時間取較早的。取消封存再封存會改掉 archived_at，
 * 但新階段的建立時間不變，所以不必另外存欄位。沒有取代案 id 的舊資料用封存時間。
 * 取消封存期間，新階段還在（未刪除）就仍是舊階段；新階段已刪除＝回到一般案，但老闆決定「不納入」的那筆仍要記得，
 * 否則會被當一般獎金發出去（要發就取消決定）。
 */
async function loadReplacedAt(tenantId: string, projects: readonly ProjectRow[], decisions: ReadonlyMap<string, StoredUnpaidDecision>): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const p of projects) {
    const d = decisions.get(p.id)
    if (d?.decision === "exclude" && d.replacedAt) out.set(p.id, d.replacedAt)
  }
  const replaced = projects.filter((p) => p.replaced_by_project_id || (p.archived_at && isDuplicateReplacedArchive(p.archive_reason)))
  if (replaced.length === 0) return out
  const createdAt = new Map<string, string>()
  const live = new Set<string>()
  const newIds = [...new Set(replaced.map((p) => p.replaced_by_project_id).filter((id): id is string => !!id))]
  for (let i = 0; i < newIds.length; i += 100) {
    const { data, error } = await supabaseAdmin.from("projects").select("id, created_at, deleted_at").eq("tenant_id", tenantId).in("id", newIds.slice(i, i + 100))
    if (error) throw new Error(`bonus-run loadReplacedAt: ${error.message}`)
    for (const r of (data ?? []) as Array<{ id: string; created_at: string | null; deleted_at: string | null }>) {
      if (r.created_at) createdAt.set(r.id, r.created_at)
      if (!r.deleted_at) live.add(r.id)
    }
  }
  for (const p of replaced) {
    if (!p.archived_at && !live.has(p.replaced_by_project_id as string)) continue
    const created = p.replaced_by_project_id ? createdAt.get(p.replaced_by_project_id) : undefined
    const times = [created, p.archived_at].filter((t): t is string => !!t).sort((a, b) => Date.parse(a) - Date.parse(b))
    if (times[0]) out.set(p.id, times[0])
  }
  return out
}

/** 期款入帳欄位的稽核紀錄（期別 id → 依時間的變動），判斷某筆入帳是取代前還是取代後才登錄。 */
async function loadReceiptAudits(tenantId: string, billingIds: readonly string[]): Promise<Map<string, ReceiptAudit[]>> {
  const out = new Map<string, ReceiptAudit[]>()
  type Row = { id: string; record_id: string; at: string; old_row: Record<string, unknown> | null; new_row: Record<string, unknown> | null }
  for (let i = 0; i < billingIds.length; i += 100) {
    const rows = await fetchAll<Row>(
      (from, to) =>
        supabaseAdmin
          .from("audit_logs")
          .select("id, record_id, at, old_row, new_row")
          .eq("tenant_id", tenantId)
          .eq("table_name", "project_billings")
          .in("record_id", billingIds.slice(i, i + 100))
          .order("at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to),
      "bonus-run loadReceiptAudits",
    )
    for (const r of rows) out.set(r.record_id, [...(out.get(r.record_id) ?? []), { at: r.at, oldRow: r.old_row, newRow: r.new_row }])
  }
  return out
}

export const REPLACED_UNPAID_COLUMNS = [
  "replaced_unpaid_decision",
  "replaced_unpaid_amount",
  "replaced_unpaid_snapshot",
  "replaced_unpaid_decided_at",
  "replaced_unpaid_decided_by_emp_id",
] as const

/** 決定當時的狀態（projects.replaced_unpaid_snapshot）：每人金額，以及那時已算過這筆獎金／已沖銷的批次。 */
export type UnpaidDecisionSnapshot = {
  replacedAt: string
  members: Array<{ employeeId: string; amount: number }>
  baseRunIds: string[]
  reversedRunIds: string[]
}
type StoredUnpaidDecision = { decision: string; replacedAt: string | null; snapshot: UnpaidDecisionSnapshot | null }

/** 老闆對「取代前未發獎金」的決定（有決定的才回）；migration 0128 未套用 → 全部視為待確認。 */
async function loadUnpaidDecisions(tenantId: string, projectIds: readonly string[]): Promise<Map<string, StoredUnpaidDecision>> {
  const out = new Map<string, StoredUnpaidDecision>()
  if (projectIds.length === 0 || !(await columnsExist("projects", REPLACED_UNPAID_COLUMNS.join(", ")))) return out
  for (let i = 0; i < projectIds.length; i += 100) {
    const { data, error } = await supabaseAdmin
      .from("projects")
      .select("id, replaced_unpaid_decision, replaced_unpaid_snapshot")
      .eq("tenant_id", tenantId)
      .not("replaced_unpaid_decision", "is", null)
      .in("id", projectIds.slice(i, i + 100))
    if (error) throw new Error(`bonus-run loadUnpaidDecisions: ${error.message}`)
    for (const r of (data ?? []) as Array<{ id: string; replaced_unpaid_decision: string | null; replaced_unpaid_snapshot: UnpaidDecisionSnapshot | null }>)
      if (r.replaced_unpaid_decision) out.set(r.id, { decision: r.replaced_unpaid_decision, replacedAt: r.replaced_unpaid_snapshot?.replacedAt ?? null, snapshot: r.replaced_unpaid_snapshot })
  }
  return out
}

type StageBaseRun = { runId: string; reversed: boolean; byEmployee: Map<string, number> }

function sumBaseRuns(runs: readonly StageBaseRun[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of runs) for (const [emp, amount] of r.byEmployee) out.set(emp, (out.get(emp) ?? 0) + amount)
  return out
}

/** 決定之後又發了多少、有沒有被沖銷：用批次 id 比對，不靠時間先後。 */
function decisionInputOf(d: StoredUnpaidDecision | undefined, runs: readonly StageBaseRun[]): UnpaidDecisionInput | null {
  if (!d) return null
  const s = d.snapshot
  return {
    decision: d.decision,
    members: s ? new Map(s.members.map((m) => [m.employeeId, m.amount])) : null,
    paidSince: sumBaseRuns(runs.filter((r) => !r.reversed && !s?.baseRunIds.includes(r.runId))),
    reversedSince: runs.some((r) => r.reversed && !s?.reversedRunIds.includes(r.runId)),
  }
}

/**
 * 舊階段「取代前就登錄的入帳」在哪些批次發過、每位成員多少（專案 → 批次）：
 * 一般批次的明細（取代前，或取消封存期間照一般案算的）全額計入；舊階段尾款批次只計「老闆決定納入」的那一份。
 * 被（已發放的）沖銷抵掉的原批標 reversed，不計入已發——那段等於沒發過；沖銷批次本身不列。
 */
async function loadStageBaseRuns(tenantId: string, projectIds: readonly string[]): Promise<Map<string, StageBaseRun[]>> {
  const out = new Map<string, StageBaseRun[]>()
  if (projectIds.length === 0) return out
  const { data, error } = await supabaseAdmin
    .from("bonus_runs")
    .select("id, kind, reverses_run_id")
    .eq("tenant_id", tenantId)
    .eq("status", "paid")
    .is("deleted_at", null)
  if (error) throw new Error(`bonus-run loadStageBaseRuns (runs): ${error.message}`)
  const runs = (data ?? []) as Array<{ id: string; kind: string | null; reverses_run_id: string | null }>
  const reversed = new Set(runs.filter((r) => r.kind === "reversal").map((r) => r.reverses_run_id))
  const runIds = runs.filter((r) => r.kind !== "reversal").map((r) => r.id)
  if (runIds.length === 0) return out
  type Row = { run_id: string; project_id: string; employee_id: string; amount: string | number | null; snapshot: ItemSnapshot | null }
  for (let i = 0; i < projectIds.length; i += 100) {
    const chunk = projectIds.slice(i, i + 100)
    const rows = await fetchAll<Row>(
      (from, to) =>
        supabaseAdmin
          .from("bonus_run_items")
          .select("run_id, project_id, employee_id, amount, snapshot")
          .eq("tenant_id", tenantId)
          .in("run_id", runIds)
          .in("project_id", chunk)
          .order("id", { ascending: true })
          .range(from, to),
      "bonus-run loadStageBaseRuns (items)",
    )
    for (const row of rows) {
      const amount = row.snapshot?.replacedStageArchivedOn ? (row.snapshot.replacedStageBasePaid ?? 0) : (num(row.amount) ?? 0)
      if (amount === 0) continue
      const list = out.get(row.project_id) ?? []
      let run = list.find((r) => r.runId === row.run_id)
      if (!run) list.push((run = { runId: row.run_id, reversed: reversed.has(row.run_id), byEmployee: new Map() }))
      run.byEmployee.set(row.employee_id, (run.byEmployee.get(row.employee_id) ?? 0) + amount)
      out.set(row.project_id, list)
    }
  }
  return out
}

/** 先前 paid 且未刪的 runs 裡，同 (project, employee) 的 amount 合計。重算 draft 時排除自己。 */
export async function loadPaidBefore(tenantId: string, excludeRunId?: string | null, projectIds?: readonly string[]): Promise<Map<string, number>> {
  let q = supabaseAdmin.from("bonus_runs").select("id").eq("tenant_id", tenantId).eq("status", "paid").is("deleted_at", null)
  if (excludeRunId) q = q.neq("id", excludeRunId)
  const { data: runs, error } = await q
  if (error) throw new Error(`bonus-run loadPaidBefore (runs): ${error.message}`)
  const runIds = (runs ?? []).map((r) => r.id as string)
  const map = new Map<string, number>()
  if (runIds.length === 0) return map
  type PaidBeforeItemRow = { run_id: string; project_id: string; employee_id: string; amount: string | number | null }
  const items: PaidBeforeItemRow[] = []
  // 指定專案（估算服務）：只撈這些專案的明細；id 清單分批，避免網址過長。
  const projectChunks: Array<readonly string[] | null> = []
  if (projectIds) {
    const uniqIds = [...new Set(projectIds)]
    if (uniqIds.length === 0) return map
    for (let i = 0; i < uniqIds.length; i += 100) projectChunks.push(uniqIds.slice(i, i + 100))
  } else {
    projectChunks.push(null)
  }
  for (const chunk of projectChunks) {
    items.push(
      ...(await fetchAll<PaidBeforeItemRow>(
        (from, to) => {
          let q = supabaseAdmin
            .from("bonus_run_items")
            .select("run_id, project_id, employee_id, amount")
            .eq("tenant_id", tenantId)
            .in("run_id", runIds)
          if (chunk) q = q.in("project_id", chunk as string[])
          return q.order("id", { ascending: true }).range(from, to)
        },
        "bonus-run loadPaidBefore (items)",
      )),
    )
  }
  for (const it of items) {
    const key = paidBeforeKey(it.project_id, it.employee_id)
    map.set(key, (map.get(key) ?? 0) + (num(it.amount) ?? 0))
  }
  return map
}

/**
 * 本案是否已有「核准或已發放」的獎金紀錄（2026-10-27 分潤簡化：有的話改分潤必須填變更原因）。
 * 判斷：未刪除、狀態 approved／paid 的批次裡，有任何一列是這個專案（金額 0 的列也算，保守）。
 */
export async function projectHasReviewedBonus(tenantId: string, projectId: string): Promise<boolean> {
  const { data: runs, error } = await supabaseAdmin
    .from("bonus_runs")
    .select("id")
    .eq("tenant_id", tenantId)
    .in("status", ["approved", "paid"])
    .is("deleted_at", null)
  if (error) throw new Error(`bonus-run projectHasReviewedBonus (runs): ${error.message}`)
  const runIds = (runs ?? []).map((r) => r.id as string)
  for (let i = 0; i < runIds.length; i += 100) {
    const { data: items, error: itemErr } = await supabaseAdmin
      .from("bonus_run_items")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("project_id", projectId)
      .in("run_id", runIds.slice(i, i + 100))
      .limit(1)
    if (itemErr) throw new Error(`bonus-run projectHasReviewedBonus (items): ${itemErr.message}`)
    if ((items ?? []).length > 0) return true
  }
  return false
}

/** 各專案最近一個已發放 regular 批次的凍結累計收款，供「之前／本次請領」拆分。 */
export async function loadPreviousReceived(tenantId: string, asOf: string, excludeRunId?: string | null): Promise<Map<string, number>> {
  let q = supabaseAdmin
    .from("bonus_runs")
    .select("id, paid_on, created_at")
    .eq("tenant_id", tenantId)
    .eq("status", "paid")
    .eq("kind", "regular")
    .lte("as_of", asOf)
    .is("deleted_at", null)
    .order("paid_on", { ascending: false })
    .order("created_at", { ascending: false })
  if (excludeRunId) q = q.neq("id", excludeRunId)
  const { data: runs, error } = await q
  if (error) throw new Error(`bonus-run loadPreviousReceived (runs): ${error.message}`)
  const runIds = (runs ?? []).map((run) => run.id as string)
  if (runIds.length === 0) return new Map()
  type PreviousItemRow = { run_id: string; project_id: string; received_total: string | number }
  const rows = await fetchAll<PreviousItemRow>(
    (from, to) => supabaseAdmin
      .from("bonus_run_items")
      .select("run_id, project_id, received_total")
      .eq("tenant_id", tenantId)
      .in("run_id", runIds)
      .order("id", { ascending: true })
      .range(from, to),
    "bonus-run loadPreviousReceived (items)",
  )
  const rank = new Map(runIds.map((id, index) => [id, index]))
  const selectedRank = new Map<string, number>()
  const result = new Map<string, number>()
  for (const row of rows) {
    const candidateRank = rank.get(row.run_id) ?? Number.MAX_SAFE_INTEGER
    if ((selectedRank.get(row.project_id) ?? Number.MAX_SAFE_INTEGER) <= candidateRank) continue
    selectedRank.set(row.project_id, candidateRank)
    result.set(row.project_id, num(row.received_total) ?? 0)
  }
  return result
}

/* ──────────────────────────────────────────────────────────────────
 * 試算（不寫入）
 * ────────────────────────────────────────────────────────────────── */

export type PreviewResult = {
  asOf: string
  items: SerializedItem[]
  totals: BonusTotals
  /** 試算輸入的專案層快照（含被跳過的案），供追溯。 */
  snapshot: Record<string, unknown>
  /** 內部：寫入用的計算列。 */
  calc: BonusItemCalc[]
  projectMeta: Map<string, ProjectMeta>
  employeeMeta: Map<string, EmployeeMeta>
  /**
   * 2026-11-19：自動帶入的每期款獎金（發獎金日 ≤ 本季季末、尚未發放；services/billing-bonus.ts）。
   * 與季獎金比例制明細（items）並列、分開算；items／totals.amount 的算法與改前完全相同。
   */
  billingItems?: SerializedRunBillingItem[]
  /** 內部：寫入用的每期分潤列（舊呼叫端／測試建構的結果可省略＝沒有）。 */
  billingCalc?: RunBillingItemCalc[]
  /** 條件都符合、只差入帳（或入帳日在本季季末以後）的每期款獎金：只顯示，不列入金額。 */
  pendingBillingItems?: SerializedRunBillingItem[]
}

/**
 * 季獎金批次總計補上每期款獎金（有帶入才加鍵，沒有每期分潤的批次 totals 與改前相同）。
 * totals.amount 仍只是季獎金比例制；billingAmount 是每期款獎金；兩者相加＝本批實發。
 */
export function withBillingTotals(totals: BonusTotals, billing: ReadonlyArray<{ employeeId: string; projectId: string; amount: number }>): BonusTotals {
  if (billing.length === 0) return totals
  const billingAmount = Math.round(billing.reduce((s, b) => s + Math.round(b.amount * 100), 0)) / 100
  return {
    ...totals,
    billingAmount,
    billingItemCount: billing.length,
    billingEmployeeCount: new Set(billing.map((b) => b.employeeId.toLowerCase())).size,
    billingProjectCount: new Set(billing.map((b) => b.projectId.toLowerCase())).size,
  }
}

/** 本批實發合計＝季獎金比例制＋每期款獎金。 */
export function runGrandAmount(totals: Partial<BonusTotals> | null | undefined): number {
  return Math.round(((totals?.amount ?? 0) + (totals?.billingAmount ?? 0)) * 100) / 100
}

export async function previewRun(tenantId: string, asOf: string, excludeRunId?: string | null, label?: string | null): Promise<PreviewResult> {
  const runRange = { label: label ?? defaultRunLabel(asOf), asOf }
  const [inputs, paidBefore, previousReceived, billing, alerts] = await Promise.all([
    loadInputs(tenantId, asOf),
    loadPaidBefore(tenantId, excludeRunId),
    loadPreviousReceived(tenantId, asOf, excludeRunId),
    loadRunBillingCandidates(tenantId, runRange, excludeRunId),
    loadBillingBonusAlerts(tenantId, runRange, excludeRunId),
  ])
  const billingCalc = billing.items
  const pendingBillingItems = billing.pending.map(serializeCandidate).sort(compareBillingItems)
  const { items, totals: baseTotals, settledArchived = [], replacedUnpaid = [] } = computeBonusRun(inputs.projects, paidBefore, previousReceived)
  const totals = withBillingTotals(baseTotals, billingCalc)
  const settledSet = new Set(settledArchived)
  const skippedIds = new Set(totals.skipped.map((s) => s.projectId))
  const metaOf = (projectId: string) => inputs.projectMeta.get(projectId)
  /** 舊階段有尾款獎金要發而列入本批的。 */
  const listedReplaced = new Set(items.filter((i) => i.replacedStageArchivedOn).map((i) => i.projectId))
  const snapshot = {
    asOf,
    excludeRunId: excludeRunId ?? null,
    /** 2026-10-27 起：當次試算用的獎金池口徑與營業稅率（已發批次的舊快照沒有這兩鍵）。 */
    poolBasis: inputs.poolBasis ?? null,
    vatRate: inputs.vatRate ?? null,
    projects: inputs.projects.filter((p) => !settledSet.has(p.projectId)).map((p) => {
      const meta = metaOf(p.projectId)
      const b = projectBonusBasisOf(p)
      return {
        projectId: p.projectId,
        code: meta?.code ?? null,
        name: meta?.name ?? null,
        shareMode: p.shareMode,
        basis: b.basis,
        basisLabel: BONUS_BASIS_LABEL[b.basis],
        bonusPool: p.bonusPool,
        effectivePool: b.pool,
        bonusRatePct: p.bonusRatePct,
        projectNote: p.projectNote,
        contractTotal: p.contractTotal,
        receivedTotal: p.receivedTotal,
        cost: b.basis === "gross_profit" ? b.cost : null,
        disbursementCost: b.basis === "gross_profit" ? b.disbursementCost : null,
        subcontractCost: b.basis === "gross_profit" ? b.subcontractCost : null,
        grossProfit: b.basis === "gross_profit" ? b.grossProfit : null,
        taxInclusiveRevenue: b.taxInclusiveRevenue,
        contractPool: b.contractPool,
        overContractPct: b.overContractPct,
        archived: inputs.archiveStage.get(p.projectId) === "archived",
        ...(p.replacedStage
          ? {
              /** 被新階段取代的舊階段：只發尾款；取代前未發的由老闆決定。 */
              replacedStage: {
                archivedOn: p.replacedStage.archivedOn,
                receivedAtArchive: p.replacedStage.receivedAtArchive,
                unpaidAtArchive: items.filter((i) => i.projectId === p.projectId).reduce((s, i) => s + (i.unpaidAtArchive ?? 0), 0),
              },
            }
          : {}),
        memberCount: p.members.length,
        skipped: skippedIds.has(p.projectId),
      }
    }),
    skipped: totals.skipped.map((s) => ({
      ...s,
      code: metaOf(s.projectId)?.code ?? null,
      name: metaOf(s.projectId)?.name ?? null,
    })),
    /** 封存而不列入的專案（複製取代的原案、封存且全部成員已結清），供 HR 追溯。 */
    excludedArchived: [
      ...[...inputs.archiveStage.entries()].filter(([id, st]) => st === "duplicate_replaced" && !listedReplaced.has(id)).map(([projectId]) => ({ projectId, reason: "duplicate_replaced" })),
      ...settledArchived.filter((id) => inputs.archiveStage.get(id) !== "duplicate_replaced").map((projectId) => ({ projectId, reason: "archived_settled" })),
    ].map((e) => ({ ...e, code: metaOf(e.projectId)?.code ?? null, name: metaOf(e.projectId)?.name ?? null })),
    warnings: (totals.warnings ?? []).map((w) => ({ ...w, code: metaOf(w.projectId)?.code ?? null, name: metaOf(w.projectId)?.name ?? null })),
    /** 舊階段取代前沒發的獎金：decision null＝待老闆確認（有才加鍵）。 */
    ...(replacedUnpaid.length > 0
      ? {
          replacedUnpaid: replacedUnpaid.map((u) => ({
            ...u,
            code: metaOf(u.projectId)?.code ?? null,
            name: metaOf(u.projectId)?.name ?? null,
            members: u.members.map((m) => ({ ...m, name: inputs.employeeMeta.get(m.employeeId)?.name ?? null })),
          })),
        }
      : {}),
    /** 每期款獎金：已入帳但沒填發獎金日；已發放後又撤銷入帳（超發）（有才加鍵）。 */
    ...(alerts.undated.length > 0 ? { undatedBillingItems: alerts.undated } : {}),
    ...(alerts.overpaid.length > 0 ? { overpaidBillingItems: alerts.overpaid } : {}),
    /** 未入帳、暫不列入的每期款獎金（有才加鍵）。 */
    ...(pendingBillingItems.length > 0 ? { pendingBillingItems } : {}),
  }
  const serialized: SerializedItem[] = items.map((i) => {
    const p = inputs.projectMeta.get(i.projectId)
    const e = inputs.employeeMeta.get(i.employeeId)
    return {
      id: null,
      runId: null,
      projectId: i.projectId,
      projectCode: p?.code ?? null,
      projectName: p?.name ?? null,
      employeeId: i.employeeId,
      employeeName: e?.name ?? null,
      empNo: e?.emp_no ?? null,
      roleInProject: i.roleInProject,
      shareMode: i.shareMode,
      sharePct: i.sharePct,
      shareAmount: i.shareAmount,
      bonusPool: i.bonusPool,
      bonusRatePct: i.bonusRatePct,
      contractTotal: i.contractTotal,
      receivedTotal: i.receivedTotal,
      receivedPct: i.receivedPct,
      previousReceived: i.previousReceived,
      previousReceivedPct: i.previousReceivedPct,
      currentReceived: i.currentReceived,
      currentReceivedPct: i.currentReceivedPct,
      unallocatedPct: i.unallocatedPct,
      projectNote: i.projectNote,
      entitledCumulative: i.entitledCumulative,
      paidBefore: i.paidBefore,
      amount: i.amount,
      overpaid: i.overpaid,
      overpaidBy: i.overpaidBy,
      basis: i.basis,
      revenue: i.receivedTotal,
      ...costFieldsOf(i),
      overContractPct: i.overContractPct,
      taxInclusiveRevenue: i.taxInclusiveRevenue,
      vatRate: i.vatRate,
      ...(i.replacedStageArchivedOn ? { replacedStageArchivedOn: i.replacedStageArchivedOn } : {}),
    }
  })
  serialized.sort(compareItems)
  const billingItems = billingCalc.map(serializeCandidate).sort(compareBillingItems)
  return { asOf, items: serialized, totals, snapshot, calc: items, projectMeta: inputs.projectMeta, employeeMeta: inputs.employeeMeta, billingItems, billingCalc, pendingBillingItems }
}

function billingRowsOf(calc: readonly RunBillingItemCalc[]) {
  return calc.map((c) => ({ billingId: c.billingId, projectId: c.projectId, employeeId: c.employeeId, amount: c.amount, bonusPaidOn: c.bonusPaidOn, snapshot: c.snapshot }))
}

/** 成本／毛利欄只在毛利制輸出；Excel 含稅入帳制不扣成本，這些欄位一律 null（畫面不顯示毛利）。 */
function costFieldsOf(i: BonusItemCalc): Pick<SerializedItem, "cost" | "disbursementCost" | "subcontractCost" | "grossProfit"> {
  if (i.basis !== "gross_profit") return { cost: null, disbursementCost: null, subcontractCost: null, grossProfit: null }
  return { cost: i.cost, disbursementCost: i.disbursementCost, subcontractCost: i.subcontractCost, grossProfit: i.grossProfit }
}

/** 寫進明細快照用：非毛利制不存成本／毛利鍵。 */
function costFieldsOrOmit(i: BonusItemCalc): Partial<ItemSnapshot> {
  if (i.basis !== "gross_profit") return {}
  return { cost: i.cost, disbursementCost: i.disbursementCost, subcontractCost: i.subcontractCost, grossProfit: i.grossProfit }
}

function compareItems(a: SerializedItem, b: SerializedItem): number {
  return (
    (a.projectCode ?? "").localeCompare(b.projectCode ?? "") ||
    (a.projectName ?? "").localeCompare(b.projectName ?? "") ||
    (a.empNo ?? "").localeCompare(b.empNo ?? "") ||
    (a.employeeName ?? "").localeCompare(b.employeeName ?? "")
  )
}

function itemRowsOf(tenantId: string, runId: string, preview: PreviewResult) {
  return preview.calc.map((i) => {
    const p = preview.projectMeta.get(i.projectId)
    const e = preview.employeeMeta.get(i.employeeId)
    const snapshot: ItemSnapshot = {
      projectCode: p?.code ?? null,
      projectName: p?.name ?? null,
      employeeName: e?.name ?? null,
      empNo: e?.emp_no ?? null,
      roleInProject: i.roleInProject,
      bonusRatePct: i.bonusRatePct,
      previousReceived: i.previousReceived,
      previousReceivedPct: i.previousReceivedPct,
      currentReceived: i.currentReceived,
      currentReceivedPct: i.currentReceivedPct,
      unallocatedPct: i.unallocatedPct,
      projectNote: i.projectNote,
      overpaidBy: i.overpaidBy,
      stale: false,
      basis: i.basis,
      ...costFieldsOrOmit(i),
      overContractPct: i.overContractPct,
      taxInclusiveRevenue: i.taxInclusiveRevenue,
      vatRate: i.vatRate,
      ...(i.replacedStageArchivedOn ? { replacedStageArchivedOn: i.replacedStageArchivedOn } : {}),
      ...(i.replacedStageBasePaid ? { replacedStageBasePaid: i.replacedStageBasePaid } : {}),
    }
    return {
      tenant_id: tenantId,
      run_id: runId,
      project_id: i.projectId,
      employee_id: i.employeeId,
      share_mode: i.shareMode,
      share_pct: i.sharePct,
      share_amount: i.shareAmount,
      bonus_pool: i.bonusPool,
      contract_total: i.contractTotal,
      received_total: i.receivedTotal,
      received_pct: i.receivedPct,
      entitled_cumulative: i.entitledCumulative,
      paid_before: i.paidBefore,
      amount: i.amount,
      overpaid: i.overpaid,
      snapshot,
    }
  })
}

/* ──────────────────────────────────────────────────────────────────
 * 讀取
 * ────────────────────────────────────────────────────────────────── */

export async function loadRun(tenantId: string, id: string): Promise<RunRow | null> {
  const { data, error } = await supabaseAdmin
    .from("bonus_runs")
    .select(await runCols())
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle()
  if (error) throw new Error(`bonus-run loadRun: ${error.message}`)
  return (data as RunRow | null) ?? null
}

// 單一 run 的明細也走分頁：PostgREST 預設 1000 列上限，超過會**靜默截斷**——
// getRun／updateRun／payRun 都靠這支，截斷等於少發錢還看不出來。
async function loadItemRows(tenantId: string, runId: string): Promise<ItemRow[]> {
  return fetchAll<ItemRow>(
    (from, to) =>
      supabaseAdmin
        .from("bonus_run_items")
        .select(ITEM_COLS)
        .eq("tenant_id", tenantId)
        .eq("run_id", runId)
        .order("id", { ascending: true })
        .range(from, to),
    "bonus-run loadItemRows",
  )
}

export async function listRuns(tenantId: string): Promise<SerializedRun[]> {
  const { data, error } = await supabaseAdmin
    .from("bonus_runs")
    .select(await runCols())
    .eq("tenant_id", tenantId)
    .is("deleted_at", null)
    .order("as_of", { ascending: false })
    .order("created_at", { ascending: false })
  if (error) throw new Error(`bonus-run listRuns: ${error.message}`)
  const rows = (data ?? []) as unknown as RunRow[]
  const reversedBy = new Map<string, { id: string; status: string }>()
  for (const r of rows) if (r.kind === "reversal" && r.reverses_run_id) reversedBy.set(r.reverses_run_id, { id: r.id, status: r.status })
  return rows.map((r) => serializeRun(r, reversedBy.get(r.id) ?? null))
}

/** 有效的（未軟刪）沖銷批次，指向 runId 的那一筆；沒有回 null。 */
async function reversalOf(tenantId: string, runId: string): Promise<{ id: string; status: string } | null> {
  const { data, error } = await supabaseAdmin
    .from("bonus_runs")
    .select("id, status")
    .eq("tenant_id", tenantId)
    .eq("reverses_run_id", runId)
    .is("deleted_at", null)
    .maybeSingle()
  if (error) throw new Error(`bonus-run reversalOf: ${error.message}`)
  return data ? { id: data.id as string, status: data.status as string } : null
}

export type RunDetail = {
  run: SerializedRun
  items: SerializedItem[]
  snapshot: Record<string, unknown> | null
  /** 2026-11-19：本批帶入的每期款獎金（來源「每期款獎金：專案X第N期」）；getRun 一定帶（沒有＝空陣列）。 */
  billingItems?: SerializedRunBillingItem[]
  /** 未入帳、暫不列入的每期款獎金（取自最近一次試算的快照）。 */
  pendingBillingItems?: SerializedRunBillingItem[]
  /**
   * 本批獎金寫進哪個月薪資（2026-12-27 季獎金入薪資連動，services/bonus-payroll.ts）。
   * payRun 回應帶寫入結果；getRun 對已發放批次查 payroll_adjustments 來源列。
   * null／省略＝還沒發放，或連動上線前發放的舊批次（沒有薪資列）。
   */
  payroll?: BonusPayrollResult | BonusPayrollSummary | null
}

export async function getRun(tenantId: string, id: string): Promise<RunDetail | null> {
  const row = await loadRun(tenantId, id)
  if (!row) return null
  const items = (await loadItemRows(tenantId, id)).filter((r) => !isStale(r)).map(serializeItem)
  items.sort(compareItems)
  const billingItems = (await loadRunBillingItemRows(tenantId, [id])).map(serializeRunBillingItem).sort(compareBillingItems)
  const payroll = row.status === "paid" ? await bonusRunPayrollSummary(tenantId, id) : null
  return { run: serializeRun(row, await reversalOf(tenantId, id)), items, snapshot: row.snapshot, billingItems, pendingBillingItems: pendingOf(row.snapshot), payroll }
}

function pendingOf(snapshot: Record<string, unknown> | null): SerializedRunBillingItem[] {
  const v = snapshot?.pendingBillingItems
  return Array.isArray(v) ? (v as SerializedRunBillingItem[]) : []
}

/* ──────────────────────────────────────────────────────────────────
 * 寫入：建立 draft／重算／發放／軟刪
 * ────────────────────────────────────────────────────────────────── */

export type CreateRunInput = { label: string; asOf: string; note?: string | null }

/**
 * 已發放過的期別不能重跑（I-14，0914 會議：每季快照不得覆蓋）。**連已軟刪的也算**：錢發過就是發過，
 * 要更正走沖銷（reverseRun），不是刪掉重開。
 */
async function assertLabelNeverPaid(tenantId: string, label: string, exceptId?: string): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from("bonus_runs")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("label", label)
    .eq("status", "paid")
  if (error) throw new Error(`bonus-run assertLabelNeverPaid: ${error.message}`)
  if ((data ?? []).some((r) => r.id !== exceptId)) {
    throw new BonusRunError(409, "label_already_paid", { label, message: `「${label}」已經發放過，不能重跑；要更正請先沖銷已發放的批次，再用新的批次名稱補發` })
  }
}

export async function createRun(tenantId: string, actor: Actor, input: CreateRunInput): Promise<RunDetail> {
  await assertLabelNeverPaid(tenantId, input.label)
  const preview = await previewRun(tenantId, input.asOf, null, input.label)
  const { data: run, error } = await supabaseAdmin
    .from("bonus_runs")
    .insert({
      tenant_id: tenantId,
      label: input.label,
      as_of: input.asOf,
      status: "draft",
      kind: "regular",
      totals: preview.totals,
      snapshot: preview.snapshot,
      note: input.note ?? null,
      created_by_emp_id: actor.empId,
    })
    .select(await runCols())
    .single()
  if (error || !run) {
    if (isUniqueViolation(error)) throw new BonusRunError(409, "label_exists", { label: input.label })
    throw new Error(`bonus-run createRun: ${error?.message}`)
  }
  const runRow = run as unknown as RunRow
  const rows = itemRowsOf(tenantId, runRow.id, preview)
  if (rows.length > 0) {
    const { error: iErr } = await supabaseAdmin.from("bonus_run_items").insert(rows)
    if (iErr) {
      // 明細寫失敗：run 不能留成半成品。正式租戶不能實體刪（no_hard_delete），一律軟刪。
      await supabaseAdmin
        .from("bonus_runs")
        .update({ deleted_at: new Date().toISOString(), deleted_by_emp_id: actor.empId, delete_reason: `items insert failed: ${iErr.message}` })
        .eq("id", runRow.id)
      throw new Error(`bonus-run createRun (items): ${iErr.message}`)
    }
  }
  if ((preview.billingCalc ?? []).length > 0) {
    try {
      await replaceRunBillingItems(tenantId, runRow.id, billingRowsOf(preview.billingCalc ?? []))
    } catch (bErr) {
      await supabaseAdmin
        .from("bonus_runs")
        .update({ deleted_at: new Date().toISOString(), deleted_by_emp_id: actor.empId, delete_reason: `billing items insert failed: ${(bErr as Error).message}` })
        .eq("id", runRow.id)
      throw bErr
    }
  }
  await writeAuditLog({
    tenantId,
    tableName: "bonus_runs",
    recordId: runRow.id,
    action: "INSERT",
    newRow: { label: input.label, as_of: input.asOf, note: input.note ?? null, totals: preview.totals, item_count: rows.length, billing_item_count: (preview.billingCalc ?? []).length },
    actorEmpId: actor.empId,
    context: "POST /bonus-runs",
  })
  return (await getRun(tenantId, runRow.id))!
}

export type UpdateRunInput = { label?: string; asOf?: string; note?: string | null }

/** 未發放（可重算）的狀態。 */
const UNPAID_STATUSES = ["draft", "pending_approval", "approved"] as const

function liveItemsFingerprint(rows: ItemRow[], billingRows: readonly RunBillingItemRow[] = []): string {
  return amountFingerprint([
    ...rows.filter((r) => !isStale(r)).map((r) => ({ projectId: r.project_id, employeeId: r.employee_id, amount: num(r.amount) ?? 0 })),
    // 每期款獎金列（沒有時指紋與改前相同）。
    ...billingFingerprintEntries(billingRows.map((b) => ({ billingId: b.billing_id, employeeId: b.employee_id, amount: num(b.amount) ?? 0 }))),
  ])
}

export type UpdateRunResult = RunDetail & { returnedToDraft: boolean }

/**
 * 未發放（draft／送審中／已核准）才能改；asOf／label 變動或明確要求 recompute 時重算明細（見檔頭 stale 說明）。
 * 送審中／已核准的批次重算後每列金額指紋變了 → 退回 draft（清核准欄位、寫 returned_*），通知送審人（與老闆），
 * 需要重新送審；金額沒變則維持原狀態。
 */
export async function updateRun(
  tenantId: string,
  actor: Actor,
  id: string,
  input: UpdateRunInput,
  opts: { recompute?: boolean } = {},
): Promise<UpdateRunResult | null> {
  const current = await loadRun(tenantId, id)
  if (!current) return null
  if (!(UNPAID_STATUSES as readonly string[]).includes(current.status)) throw new BonusRunError(409, "not_draft", { status: current.status })
  // 沖銷批次的內容是原批取負，不是試算結果：重算會把它覆蓋成一般季批次。只准改備註。
  if (current.kind === "reversal" && (opts.recompute === true || input.asOf !== undefined || input.label !== undefined)) {
    throw new BonusRunError(409, "reversal_not_editable")
  }

  const asOf = input.asOf ?? current.as_of
  const label = input.label ?? current.label
  if (label !== current.label) await assertLabelNeverPaid(tenantId, label, id)
  // 2026-11-19：每期款獎金依「批次所屬季」帶入，標籤改到別季也要重算（同季改名不重算，行為同改前）。
  const quarterChanged =
    input.label !== undefined && input.label !== current.label &&
    runQuarterOf({ label: input.label, asOf }).end !== runQuarterOf({ label: current.label, asOf: current.as_of }).end
  const recompute = opts.recompute === true || input.asOf !== undefined || quarterChanged
  const patch: Record<string, unknown> = { label, as_of: asOf }
  if (input.note !== undefined) patch.note = input.note
  let returnedToDraft = false

  let expectStatus = current.status
  if (recompute) {
    const preview = await previewRun(tenantId, asOf, id, label)
    // 送審中／已核准：先比金額指紋，變了就**先**把批次原子地退回 draft（WHERE status＝讀到的狀態），
    // 再寫明細。順序不能反：先寫明細的話，併發的 payRun 可能用舊明細比對通過、卻把新金額凍結成已發放。
    // 退回落地後 payRun 的 WHERE status='approved' 必然 0 列；payRun 先落地則這裡 0 列 → 409，明細不動。
    const fp = amountFingerprint([
      ...preview.calc.map((i) => ({ projectId: i.projectId, employeeId: i.employeeId, amount: i.amount })),
      ...billingFingerprintEntries(preview.billingCalc ?? []),
    ])
    const after = statusAfterRecompute(current.status, current.approved_fingerprint ?? null, fp)
    if (after.returned) {
      await transitionRow(tenantId, id, current.status, returnPatch(actor.empId, AMOUNT_CHANGED_RETURN_REASON), "updateRun (return to draft)")
      returnedToDraft = true
      expectStatus = "draft"
      // 上次發放中斷留在薪資裡的列也要清掉；清不掉不擋重算，但要留下記錄（下次發放會再以最新金額覆寫）。
      await removeBonusRunFromPayroll(tenantId, id).catch((err: unknown) =>
        logger.error({ tenantId, runId: id, err: err instanceof Error ? err.message : String(err) }, "bonus-payroll: 退回草稿後清除薪資加項失敗"),
      )
    }
    const rows = itemRowsOf(tenantId, id, preview)
    if (rows.length > 0) {
      const { error: upErr } = await supabaseAdmin
        .from("bonus_run_items")
        .upsert(rows, { onConflict: "run_id,project_id,employee_id" })
      if (upErr) {
        if (isPaidFrozen(upErr)) throw new BonusRunError(409, "not_draft", { status: "paid" })
        throw new Error(`bonus-run updateRun (upsert items): ${upErr.message}`)
      }
    }
    // 不在新結果裡的舊列：正式租戶刪不掉（no_hard_delete），就地歸零＋標 stale。
    const keep = new Set(rows.map((r) => paidBeforeKey(r.project_id, r.employee_id)))
    const existing = await loadItemRows(tenantId, id)
    const staleRows = existing.filter((r) => !keep.has(paidBeforeKey(r.project_id, r.employee_id)) && !isStale(r))
    for (const r of staleRows) {
      const { error: sErr } = await supabaseAdmin
        .from("bonus_run_items")
        .update({
          received_total: 0,
          received_pct: 0,
          entitled_cumulative: 0,
          paid_before: 0,
          amount: 0,
          overpaid: false,
          snapshot: { ...(r.snapshot ?? {}), overpaidBy: 0, stale: true },
        })
        .eq("id", r.id)
      if (sErr) {
        if (isPaidFrozen(sErr)) throw new BonusRunError(409, "not_draft", { status: "paid" })
        throw new Error(`bonus-run updateRun (stale item): ${sErr.message}`)
      }
    }
    // 每期款獎金列：未發放批次整批換掉（paid 批次 DB 觸發器擋 → 409）。
    try {
      await replaceRunBillingItems(tenantId, id, billingRowsOf(preview.billingCalc ?? []))
    } catch (bErr) {
      if (isPaidFrozen(bErr as { code?: string; message?: string })) throw new BonusRunError(409, "not_draft", { status: "paid" })
      throw bErr
    }
    patch.totals = preview.totals
    patch.snapshot = preview.snapshot
  }

  // 與 payRun 同一套原子更新：WHERE status＝讀到的狀態 ＋ 受影響列數。併發的 payRun／核准先落地時
  // 這裡命中 0 列（不是 error），回 409 not_draft，而不是讓 trigger 丟 500。
  const { data: updated, error } = await supabaseAdmin
    .from("bonus_runs")
    .update(patch)
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .eq("status", expectStatus)
    .select("id")
  if (error) {
    if (isUniqueViolation(error)) throw new BonusRunError(409, "label_exists", { label })
    if (isPaidFrozen(error)) throw new BonusRunError(409, "not_draft", { status: "paid" })
    throw new Error(`bonus-run updateRun: ${error.message}`)
  }
  if (!updated || updated.length === 0) throw new BonusRunError(409, "not_draft", { status: "changed" })
  await writeAuditLog({
    tenantId,
    tableName: "bonus_runs",
    recordId: id,
    action: "UPDATE",
    oldRow: { label: current.label, as_of: current.as_of, note: current.note, status: current.status, totals: current.totals },
    newRow: { ...patch, recomputed: recompute, returned_to_draft: returnedToDraft },
    actorEmpId: actor.empId,
    context: "PATCH /bonus-runs/:id",
  })
  if (returnedToDraft) {
    const title = `獎金批次 ${current.label} 金額變動，已退回草稿`
    const body = `${AMOUNT_CHANGED_RETURN_REASON}（原狀態：${current.status === "approved" ? "已核准" : "送審中"}）。`
    if (current.submitted_by_emp_id) {
      await enqueue({ tenantId, employeeIds: [current.submitted_by_emp_id], type: "bonus_run", title, body, payload: { bonusRunId: id, event: "returned", auto: true } })
    }
    // 老闆不一定進得了後台：audience=boss 的通知連到 ESS 簽核頁（apps/web lib/ess-notifications.ts）。
    // 老闆＋所有 platform_admin（2026-10-27：平台管理員視同老闆）；送審人上面已通知過，不重複。
    const boss = await loadBossEmpId(tenantId).catch(() => null)
    const bossAudience = await bossNotificationRecipients(tenantId, boss, [current.submitted_by_emp_id])
    if (bossAudience.length > 0) {
      await enqueue({ tenantId, employeeIds: bossAudience, type: "bonus_run", title, body, payload: { bonusRunId: id, event: "returned", auto: true, audience: "boss" } })
    }
  }
  const detail = await getRun(tenantId, id)
  return detail ? { ...detail, returnedToDraft } : null
}

/** 退回草稿要寫的欄位：清送審／核准，記退回。 */
function returnPatch(returnedByEmpId: string | null, reason: string): Record<string, unknown> {
  return {
    status: "draft",
    submitted_at: null,
    submitted_by_emp_id: null,
    approved_at: null,
    approved_by_emp_id: null,
    approved_amount: null,
    approved_fingerprint: null,
    returned_at: new Date().toISOString(),
    returned_by_emp_id: returnedByEmpId,
    return_reason: reason,
  }
}

function assertTransition(status: string, action: Parameters<typeof transitionOf>[1]): void {
  const t = transitionOf(status, action)
  if (!t.ok) throw new BonusRunError(409, t.code, { status })
}

/** 原子狀態轉移：WHERE status＝from；0 列＝被別人搶先 → 409。 */
async function transitionRow(tenantId: string, id: string, from: string, patch: Record<string, unknown>, context: string): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from("bonus_runs")
    .update(patch)
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .eq("status", from)
    .select("id")
  if (error) {
    if (isPaidFrozen(error)) throw new BonusRunError(409, "not_draft", { status: "paid" })
    throw new Error(`bonus-run ${context}: ${error.message}`)
  }
  if (!data || data.length === 0) throw new BonusRunError(409, "status_changed", { expected: from })
}

function moneyText(n: number): string {
  return `${Math.round(n).toLocaleString("en-US")} 元`
}

/**
 * 核准與發放共用：用最新資料重算一次（沖銷批次內容是原批取負，不重算）。金額指紋與送審／核准時不同 →
 * updateRun 已把批次退回草稿並通知送審人與老闆，這裡丟 409 amount_changed（returnedToDraft: true）；
 * 金額相同 → 正常返回（明細已更新成最新），呼叫端繼續狀態轉移。
 */
async function recomputeOrReturn(tenantId: string, actor: Actor, run: RunRow): Promise<void> {
  if (run.kind === "reversal") return
  const fresh = await updateRun(tenantId, actor, run.id, {}, { recompute: true })
  if (fresh?.returnedToDraft) throw new BonusRunError(409, "amount_changed", { returnedToDraft: true })
}

/** 老闆：租戶 features.approval.fallbackApproverEmpId；沒設 → 409 boss_not_configured。 */
async function requireBoss(tenantId: string): Promise<string> {
  const boss = await loadBossEmpId(tenantId)
  if (!boss) throw new BonusRunError(409, "boss_not_configured")
  return boss
}

/**
 * 能核准／退回的人：老闆（features.approval.fallbackApproverEmpId）或 platform_admin（2026-10-27 業主拍板，
 * 與 bonusEditAccessOf、isBossOrPlatformAdmin 同一慣例）。非在職的老闆／platform_admin 不算（lib/actor-status.ts）。
 * platform_admin 不需要老闆存在；其他人：沒設老闆 → 409 boss_not_configured、不是老闆 → 403 not_approver（維持原順序）。
 * 送審人不能核准／退回自己送審的批次（2026-10-27 業主追加 F）——由 assertNotSubmitter 另外擋。
 */
async function assertApprover(tenantId: string, actor: Actor): Promise<void> {
  if (actor.empId && isPlatformAdminRole(actor.role) && !actorIsInactive({ id: actor.empId, active: actor.active })) return
  const boss = await requireBoss(tenantId)
  if (!isBossOrPlatformAdmin(boss, { id: actor.empId, role: actor.role, active: actor.active })) throw new BonusRunError(403, "not_approver")
}

/**
 * 批次的建立者與送審人都不能核准／退回這個批次（2026-10-27 業主追加 F 只擋送審人；安全驗收 L2 起建立者也擋——
 * 建立者可以算好批次交給別人送審，再自己核准）。
 */
function assertNotSubmitter(run: Pick<RunRow, "submitted_by_emp_id" | "created_by_emp_id">, actor: Actor): void {
  if (isSelfSubmitted(run, actor)) throw new BonusRunError(403, "self_approval_forbidden")
}

/** 這個批次是不是 actor 建立或送審的（＝不能自己核准／退回）。純函式。 */
export function isSelfSubmitted(run: { submitted_by_emp_id?: string | null; created_by_emp_id?: string | null }, actor: Actor): boolean {
  if (!actor.empId) return false
  const me = actor.empId.toLowerCase()
  return [run.submitted_by_emp_id, run.created_by_emp_id].some((id) => !!id && id.toLowerCase() === me)
}

/** 呼叫者能不能核准（老闆或 platform_admin；給 ESS 簽核頁／後台決定要不要顯示核准按鈕）。 */
export async function isBonusApprover(tenantId: string, actor: Actor): Promise<boolean> {
  if (!actor.empId) return false
  if (actorIsInactive({ id: actor.empId, active: actor.active })) return false
  if (isPlatformAdminRole(actor.role)) return true
  return isBossOrPlatformAdmin(await loadBossEmpId(tenantId), { id: actor.empId, role: actor.role, active: actor.active })
}

/** 核准通知用的核准人姓名（查不到 → null，內文退回「已核准」）。 */
async function approverDisplayName(tenantId: string, empId: string | null): Promise<string | null> {
  if (!empId) return null
  const { data, error } = await supabaseAdmin.from("employees").select("name").eq("tenant_id", tenantId).eq("id", empId).maybeSingle()
  if (error || !data) return null
  const name = ((data as { name?: string | null }).name ?? "").trim()
  return name || null
}

/** HR 送審：draft → pending_approval，記下金額指紋，通知老闆與所有 platform_admin。 */
export async function submitRun(tenantId: string, actor: Actor, id: string): Promise<RunDetail | null> {
  await requireApprovalSchema()
  const current = await loadRun(tenantId, id)
  if (!current) return null
  assertTransition(current.status, "submit")
  // 要有人能核准：老闆，或（2026-10-27 起視同老闆的）任一在職 platform_admin；都沒有 → 409 boss_not_configured。
  const boss = await loadBossEmpId(tenantId)
  if (!boss && (await loadPlatformAdminEmpIds(tenantId)).length === 0) throw new BonusRunError(409, "boss_not_configured")
  // 送審通知不寄給操作者本人（追加 H）；送審人又不能核准自己送審的批次（追加 F）→ 扣掉自己後沒有人能核准就先擋，
  // 不讓批次卡在「只有自己能核准」（改由其他 HR 送審，或請另一位平台管理員核准）。
  // 能核准的人＝在職老闆＋在職 platform_admin（bossNotificationRecipients 已排除非在職老闆），扣掉送審人與建立者（L2）。
  const approvers = await bossNotificationRecipients(tenantId, boss, [actor.empId, current.created_by_emp_id])
  if (approvers.length === 0) throw new BonusRunError(409, "no_other_approver")
  // 送審前先用最新資料重算一次（沖銷批次不重算）：草稿可能是改版前或很久以前算的，
  // 老闆核准的必須是「現在算出來的」金額。
  let latest = current
  if (current.kind !== "reversal") {
    await updateRun(tenantId, actor, id, {}, { recompute: true })
    latest = (await loadRun(tenantId, id)) ?? current
    assertTransition(latest.status, "submit")
  }
  const items = await loadItemRows(tenantId, id)
  const billingRows = await loadRunBillingItemRows(tenantId, [id])
  const totals = (latest.totals ?? EMPTY_TOTALS) as BonusTotals
  const nowIso = new Date().toISOString()
  await transitionRow(
    tenantId,
    id,
    "draft",
    {
      status: "pending_approval",
      submitted_at: nowIso,
      submitted_by_emp_id: actor.empId,
      approved_at: null,
      approved_by_emp_id: null,
      approved_amount: runGrandAmount(totals),
      approved_fingerprint: liveItemsFingerprint(items, billingRows),
    },
    "submitRun",
  )
  await writeAuditLog({
    tenantId,
    tableName: "bonus_runs",
    recordId: id,
    action: "UPDATE",
    oldRow: { status: "draft" },
    newRow: { status: "pending_approval", submitted_by_emp_id: actor.empId, amount: runGrandAmount(totals) },
    actorEmpId: actor.empId,
    context: "POST /bonus-runs/:id/submit",
  })
  await enqueue({
    tenantId,
    employeeIds: approvers,
    type: "bonus_run",
    title: `待核准：獎金批次 ${current.label}${current.kind === "reversal" ? "（沖銷）" : ""}`,
    body: `本批合計 ${moneyText(runGrandAmount(totals))}${totals.billingAmount ? `（含每期款獎金 ${moneyText(totals.billingAmount)}，${totals.billingEmployeeCount ?? 0} 人、${totals.billingProjectCount ?? 0} 案）` : ""}，${totals.billingAmount ? "季獎金 " : ""}${totals.employeeCount ?? 0} 人、${totals.projectCount ?? 0} 案。請至「待我簽核」或後台獎金批次頁核准。`,
    payload: { bonusRunId: id, event: "submitted", submittedByEmpId: actor.empId },
  })
  return getRun(tenantId, id)
}

/** 老闆（或 platform_admin）核准：pending_approval → approved。核准前再比一次金額指紋（送審後若被改過就不能核准）。 */
export async function approveRun(tenantId: string, actor: Actor, id: string): Promise<RunDetail | null> {
  await requireApprovalSchema()
  const current = await loadRun(tenantId, id)
  if (!current) return null
  await assertApprover(tenantId, actor)
  assertNotSubmitter(current, actor)
  assertTransition(current.status, "approve")
  // 核准前也用最新資料重算比對（與發放同一支）：送審後入帳／成本變了 → 退回草稿、409，老闆不會核准過期的金額。
  await recomputeOrReturn(tenantId, actor, current)
  const items = await loadItemRows(tenantId, id)
  const billingRows = await loadRunBillingItemRows(tenantId, [id])
  const latest = (await loadRun(tenantId, id)) ?? current
  assertTransition(latest.status, "approve")
  if (latest.approved_fingerprint && liveItemsFingerprint(items, billingRows) !== latest.approved_fingerprint) {
    throw new BonusRunError(409, "amount_changed")
  }
  // 送審人不能自己核准（assertNotSubmitter 已擋）；selfApproved 只剩舊資料（2026-10-27 前）會是 true。
  const selfApproved = !!current.submitted_by_emp_id && current.submitted_by_emp_id === actor.empId
  await transitionRow(
    tenantId,
    id,
    "pending_approval",
    { status: "approved", approved_at: new Date().toISOString(), approved_by_emp_id: actor.empId },
    "approveRun",
  )
  await writeAuditLog({
    tenantId,
    tableName: "bonus_runs",
    recordId: id,
    action: "UPDATE",
    oldRow: { status: "pending_approval" },
    newRow: { status: "approved", approved_by_emp_id: actor.empId, ...(selfApproved ? { selfApproved: true, note: "送審人與核准人相同" } : {}) },
    actorEmpId: actor.empId,
    context: "POST /bonus-runs/:id/approve",
  })
  await enqueue({
    tenantId,
    employeeIds: [current.submitted_by_emp_id ?? ""],
    type: "bonus_run",
    title: `獎金批次 ${current.label} 已核准`,
    // 追加 H：platform_admin 核准時不要寫「老闆已核准」——寫實際核准人的名字。
    body: `${(await approverDisplayName(tenantId, actor.empId)) ?? ""}已核准，可以發放。`,
    payload: { bonusRunId: id, event: "approved", approvedByEmpId: actor.empId },
  })
  return getRun(tenantId, id)
}

/** 老闆（或 platform_admin）退回（需原因）：pending_approval／approved → draft，通知送審人。 */
export async function returnRun(tenantId: string, actor: Actor, id: string, reason: string): Promise<RunDetail | null> {
  await requireApprovalSchema()
  const current = await loadRun(tenantId, id)
  if (!current) return null
  await assertApprover(tenantId, actor)
  assertNotSubmitter(current, actor)
  assertTransition(current.status, "return")
  await transitionRow(tenantId, id, current.status, returnPatch(actor.empId, reason), "returnRun")
  await writeAuditLog({
    tenantId,
    tableName: "bonus_runs",
    recordId: id,
    action: "UPDATE",
    oldRow: { status: current.status },
    newRow: { status: "draft", returned_by_emp_id: actor.empId, return_reason: reason },
    actorEmpId: actor.empId,
    context: "POST /bonus-runs/:id/return",
  })
  await enqueue({
    tenantId,
    employeeIds: [current.submitted_by_emp_id ?? ""],
    type: "bonus_run",
    title: `獎金批次 ${current.label} 已退回`,
    body: `退回原因：${reason}`,
    payload: { bonusRunId: id, event: "returned", returnedByEmpId: actor.empId },
  })
  await clearPayrollRows(tenantId, id)
  return getRun(tenantId, id)
}

/**
 * HR 撤回送審（需原因）：pending_approval → draft，通知老闆。已核准後 HR 不能撤回（409 not_withdrawable），
 * 只能請老闆退回。退回欄位（returned_*）一併記下，畫面顯示「曾被撤回」。
 */
export async function withdrawRun(tenantId: string, actor: Actor, id: string, reason: string): Promise<RunDetail | null> {
  await requireApprovalSchema()
  const current = await loadRun(tenantId, id)
  if (!current) return null
  assertTransition(current.status, "withdraw")
  const fullReason = `HR 撤回：${reason}`
  await transitionRow(tenantId, id, "pending_approval", returnPatch(actor.empId, fullReason), "withdrawRun")
  await writeAuditLog({
    tenantId,
    tableName: "bonus_runs",
    recordId: id,
    action: "UPDATE",
    oldRow: { status: "pending_approval" },
    newRow: { status: "draft", returned_by_emp_id: actor.empId, return_reason: fullReason, withdrawn: true },
    actorEmpId: actor.empId,
    context: "POST /bonus-runs/:id/withdraw",
  })
  const boss = await loadBossEmpId(tenantId).catch(() => null)
  // 撤回通知不寄給操作者本人（追加 H：撤回的人若同時是平台管理員／老闆）。
  const bossAudience = await bossNotificationRecipients(tenantId, boss, [actor.empId])
  if (bossAudience.length > 0) {
    await enqueue({
      tenantId,
      employeeIds: bossAudience,
      type: "bonus_run",
      title: `獎金批次 ${current.label} 已由 HR 撤回`,
      body: `撤回原因：${reason}。不需再核准，HR 修正後會重新送審。`,
      payload: { bonusRunId: id, event: "withdrawn", audience: "boss", withdrawnByEmpId: actor.empId },
    })
  }
  return getRun(tenantId, id)
}

/** 批次沒發放（退回／刪除）→ 清掉上次發放中斷留在薪資裡的列；清不掉回 409，不可默默留著。 */
async function clearPayrollRows(tenantId: string, runId: string, cause?: string): Promise<void> {
  try {
    await removeBonusRunFromPayroll(tenantId, runId)
  } catch (err) {
    if (!(err instanceof BonusPayrollCleanupError)) throw err
    logger.error({ tenantId, runId, cause: cause ?? null, err: err.message }, "bonus-payroll: 清除薪資加項失敗")
    throw new BonusRunError(409, "payroll_cleanup_failed", { message: err.message, ...(cause ? { cause } : {}) })
  }
}

/** approved → paid（凍結）。只收已核准；pay 前重抓 paid_before 逐列比對，不一致 → 409 stale_paid_before。 */
export async function payRun(tenantId: string, actor: Actor, id: string, paidOn: string): Promise<RunDetail | null> {
  await requireApprovalSchema()
  const before = await loadRun(tenantId, id)
  if (!before) return null
  assertTransition(before.status, "pay")
  // 定案前用最新資料重算比對（recomputeOrReturn）：金額與核准時不同 → 退回草稿、409，絕不以舊金額發放。
  await recomputeOrReturn(tenantId, actor, before)
  const current = (await loadRun(tenantId, id)) ?? before
  assertTransition(current.status, "pay")

  const allItems = await loadItemRows(tenantId, id)
  const billingRows = await loadRunBillingItemRows(tenantId, [id])
  if (current.approved_fingerprint && liveItemsFingerprint(allItems, billingRows) !== current.approved_fingerprint) {
    throw new BonusRunError(409, "amount_changed")
  }
  const items = allItems.filter((r) => !isStale(r))
  const paidBefore = await loadPaidBefore(tenantId, id)
  const mismatched = items.filter((r) => (num(r.paid_before) ?? 0) !== Math.round(paidBefore.get(paidBeforeKey(r.project_id, r.employee_id)) ?? 0))
  if (mismatched.length > 0) {
    throw new BonusRunError(409, "stale_paid_before", {
      items: mismatched.map((r) => ({ projectId: r.project_id, employeeId: r.employee_id })),
    })
  }
  // 每期款獎金：同一（期別、員工）已在別批發放（淨額 ≠ 0）→ 不可再發（兩個未發放批次同時帶入同一期時，先發的那批算數）。
  // 沖銷批次的負數列本來就是對已發的抵銷，不檢查。
  if (current.kind !== "reversal" && billingRows.length > 0) {
    const netPaid = await loadBillingNetPaid(tenantId, { excludeRunId: id, billingIds: billingRows.map((b) => b.billing_id) })
    const dup = billingRows.filter((b) => Math.round((netPaid.get(billingNetKey(b.billing_id, b.employee_id)) ?? 0) * 100) !== 0)
    if (dup.length > 0) {
      throw new BonusRunError(409, "stale_billing_items", {
        items: dup.map((b) => ({ billingId: b.billing_id, employeeId: b.employee_id })),
      })
    }
  }

  // 季獎金撥入當月薪資（2026-12-27 業主政策，services/bonus-payroll.ts）：
  // 狀態改 paid 之前先把每人每案金額寫成薪資加減項（發放日所在月，鎖定／
  // 定稿順延下月；唯一鍵防重複）。寫不進去就整批不發放——不讓「批次已
  // 凍結、錢沒進薪資」發生；migration 0208 未套用 → 409 明講。
  const payrollItems: BonusPayrollItemInput[] = [
    ...items.map((r) => ({
      projectId: r.project_id,
      employeeId: r.employee_id,
      amount: num(r.amount) ?? 0,
      projectCode: r.snapshot?.projectCode ?? null,
      projectName: r.snapshot?.projectName ?? null,
      source: "pool" as const,
    })),
    ...billingRows.map((b) => ({
      projectId: b.project_id,
      employeeId: b.employee_id,
      amount: num(b.amount) ?? 0,
      projectCode: b.snapshot?.projectCode ?? null,
      projectName: b.snapshot?.projectName ?? null,
      source: "billing" as const,
    })),
  ]
  const runRef = { id, label: current.label, kind: current.kind }
  /**
   * 這次沒把批次改成已發放：批次還沒發放就清掉剛寫的薪資列；若是另一個人同時按且已成功，就照他的發放日
   * 再對齊一次（我方可能剛把月份改成自己的發放日）。清不掉 → 409 payroll_cleanup_failed。
   */
  const undoPayrollUnlessPaid = async (cause: string): Promise<void> => {
    const after = await loadRun(tenantId, id).catch(() => undefined)
    if (after === undefined) {
      throw new BonusRunError(409, "payroll_cleanup_failed", {
        message: "發放沒有完成，也無法確認批次現在的狀態；獎金可能已寫進薪資。請先不要執行薪資，重新整理後確認這批的狀態。",
        cause,
      })
    }
    if (after?.status === "paid") {
      if (after.paid_on && after.paid_on.slice(0, 10) !== paidOn) {
        await postBonusRunToPayroll(tenantId, runRef, payrollItems, after.paid_on.slice(0, 10), after.paid_by_emp_id ?? null)
      }
      return
    }
    await clearPayrollRows(tenantId, id, cause)
  }
  let payroll: BonusPayrollResult
  try {
    payroll = await postBonusRunToPayroll(tenantId, runRef, payrollItems, paidOn, actor.empId)
  } catch (err) {
    if (err instanceof BonusPayrollSchemaError) throw new BonusRunError(409, "migration_required", { migration: "0208" })
    // 什麼都還沒寫：舊列已進定稿薪資單且金額不同。
    if (err instanceof BonusPayrollLockedError) throw new BonusRunError(409, "payroll_locked", { message: err.message, periods: err.periods, employees: err.names })
    // 可能寫到一半（例如舊列沒刪掉）：批次沒發放，已寫的要清掉。
    await undoPayrollUnlessPaid(err instanceof Error ? err.message : String(err))
    throw err
  }

  // 原子更新：WHERE 帶 status='approved' 且用 .select() 拿回受影響列數，取代先前的
  // 「check-then-update」——兩個併發 pay 都通過前面的 current.status 檢查後，
  // 只有先落地的那個真的把列改成 paid；另一個的 WHERE 子句因為列已經不是 approved
  // 而完全不命中，Postgres 回 0 列、不是 error（DB trigger forbid_paid_bonus_mutation
  // 也不會被觸發——它只在「有列被改」時才跑）。回 0 列一律 409 not_draft。
  const { data: updated, error } = await supabaseAdmin
    .from("bonus_runs")
    .update({ status: "paid", paid_on: paidOn, paid_by_emp_id: actor.empId })
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .eq("status", "approved")
    .select("id")
  if (error) {
    await undoPayrollUnlessPaid(error.message)
    // migration 0120 觸發器：同一期同一人已在別批發放、或核准後每期分潤被改過 → 不發（請重算）。
    if (error.code === BILLING_BONUS_PAID_ERRCODE) throw new BonusRunError(409, "stale_billing_items")
    throw new Error(`bonus-run payRun: ${error.message}`)
  }
  if (!updated || updated.length === 0) {
    // 併發：別人已發放，或剛被退回草稿（這時薪資裡的列要清掉）。
    await undoPayrollUnlessPaid("status_changed")
    throw new BonusRunError(409, "not_draft", { status: "paid" })
  }
  // 兩人同時按發放時，沒搶到的那個可能在我改成已發放之前把共用的薪資列清掉 → 已發放後再對齊一次（冪等：列還在就不變）。
  try {
    payroll = await postBonusRunToPayroll(tenantId, runRef, payrollItems, paidOn, actor.empId)
  } catch (err) {
    logger.error({ tenantId, runId: id, err: err instanceof Error ? err.message : String(err) }, "bonus-payroll: 發放後複核薪資列失敗")
  }
  await writeAuditLog({
    tenantId,
    tableName: "bonus_runs",
    recordId: id,
    action: "UPDATE",
    oldRow: { status: "approved", paid_on: null },
    newRow: {
      status: "paid",
      paid_on: paidOn,
      paid_by_emp_id: actor.empId,
      totals: current.totals,
      payroll_period: payroll.period,
      payroll_rows: payroll.rowCount,
      ...(payroll.noPayslip?.length ? { no_payslip_employee_ids: payroll.noPayslip.map((e) => e.employeeId) } : {}),
    },
    actorEmpId: actor.empId,
    context: "POST /bonus-runs/:id/pay",
  })
  const detail = await getRun(tenantId, id)
  return detail ? { ...detail, payroll } : detail
}

/**
 * 開一批紅字沖銷（draft）。規則：
 *   • 原批必須是 paid 的 regular（draft 直接刪就好；沖銷批不能再被沖銷）
 *   • 一批只能被有效沖銷一次（DB partial unique 兜底，這裡先給明確錯誤）
 *   • 只能沖銷**最新一批** paid regular：後面若已有別批發放，那批的 paid_before
 *     是建立在原批之上的，回頭沖掉前一批會讓後批的數字失真——要沖就從最新的往回沖
 * 建好是 draft，走既有的 pay 才生效（pay 前的 stale_paid_before 檢查照樣保護）。
 */
export async function createReversalRun(tenantId: string, actor: Actor, runId: string, reason: string): Promise<RunDetail | null> {
  const original = await loadRun(tenantId, runId)
  if (!original) return null
  if (original.status !== "paid") throw new BonusRunError(409, "not_paid", { status: original.status })
  if (original.kind === "reversal") throw new BonusRunError(409, "reversal_of_reversal")
  const existing = await reversalOf(tenantId, runId)
  if (existing) throw new BonusRunError(409, "already_reversed", { runId: existing.id, status: existing.status })

  const { data: later, error: laterErr } = await supabaseAdmin
    .from("bonus_runs")
    .select("id, label, paid_on")
    .eq("tenant_id", tenantId)
    .eq("status", "paid")
    .eq("kind", "regular")
    .is("deleted_at", null)
    .neq("id", runId)
    .or(`paid_on.gt.${original.paid_on},and(paid_on.eq.${original.paid_on},created_at.gt.${original.created_at})`)
    .limit(1)
  if (laterErr) throw new Error(`bonus-run createReversalRun (later): ${laterErr.message}`)
  if (later && later.length > 0) {
    throw new BonusRunError(409, "not_latest_paid", { laterRunId: later[0].id as string, laterLabel: later[0].label as string })
  }

  const sourceItems = (await loadItemRows(tenantId, runId)).filter((r) => !isStale(r))
  const calc = sourceItems.map((r) => ({
    projectId: r.project_id,
    employeeId: r.employee_id,
    roleInProject: (r.snapshot?.roleInProject as string | null | undefined) ?? null,
    shareMode: r.share_mode,
    sharePct: num(r.share_pct),
    shareAmount: num(r.share_amount),
    bonusPool: num(r.bonus_pool),
    bonusRatePct: typeof r.snapshot?.bonusRatePct === "number" ? r.snapshot.bonusRatePct : null,
    contractTotal: num(r.contract_total),
    receivedTotal: num(r.received_total) ?? 0,
    basis: (r.snapshot?.basis ?? (r.share_mode === "fixed_amount" ? "fixed_amount" : "legacy_pool")) as BonusBasis,
    cost: typeof r.snapshot?.cost === "number" ? r.snapshot.cost : 0,
    disbursementCost: typeof r.snapshot?.disbursementCost === "number" ? r.snapshot.disbursementCost : 0,
    subcontractCost: typeof r.snapshot?.subcontractCost === "number" ? r.snapshot.subcontractCost : 0,
    grossProfit: typeof r.snapshot?.grossProfit === "number" ? r.snapshot.grossProfit : (num(r.received_total) ?? 0),
    overContractPct: typeof r.snapshot?.overContractPct === "number" ? r.snapshot.overContractPct : null,
    vatRate: typeof r.snapshot?.vatRate === "number" ? r.snapshot.vatRate : 0.05,
    taxInclusiveRevenue: typeof r.snapshot?.taxInclusiveRevenue === "number" ? r.snapshot.taxInclusiveRevenue : (num(r.received_total) ?? 0),
    receivedPct: num(r.received_pct) ?? 0,
    previousReceived: typeof r.snapshot?.previousReceived === "number" ? r.snapshot.previousReceived : 0,
    previousReceivedPct: typeof r.snapshot?.previousReceivedPct === "number" ? r.snapshot.previousReceivedPct : 0,
    currentReceived: typeof r.snapshot?.currentReceived === "number" ? r.snapshot.currentReceived : (num(r.received_total) ?? 0),
    currentReceivedPct: typeof r.snapshot?.currentReceivedPct === "number" ? r.snapshot.currentReceivedPct : (num(r.received_pct) ?? 0),
    unallocatedPct: typeof r.snapshot?.unallocatedPct === "number" ? r.snapshot.unallocatedPct : 0,
    projectNote: typeof r.snapshot?.projectNote === "string" ? r.snapshot.projectNote : null,
    entitledCumulative: num(r.entitled_cumulative) ?? 0,
    paidBefore: num(r.paid_before) ?? 0,
    amount: num(r.amount) ?? 0,
    overpaid: r.overpaid,
    overpaidBy: typeof r.snapshot?.overpaidBy === "number" ? (r.snapshot.overpaidBy as number) : 0,
  }))
  const reversed = reversalItemsOf(calc)
  const sourceBilling = await loadRunBillingItemRows(tenantId, [runId])
  const reversedBilling = sourceBilling.map((b) => ({
    billingId: b.billing_id,
    projectId: b.project_id,
    employeeId: b.employee_id,
    amount: num(b.amount) === 0 ? 0 : -(num(b.amount) ?? 0),
    bonusPaidOn: b.bonus_paid_on,
    snapshot: { ...(b.snapshot ?? {}), reversalOfItemId: b.id },
  }))
  const totals = withBillingTotals(reversalTotalsOf((original.totals ?? EMPTY_TOTALS) as BonusTotals, calc), reversedBilling)
  const label = `${original.label}-沖銷`

  const { data: run, error } = await supabaseAdmin
    .from("bonus_runs")
    .insert({
      tenant_id: tenantId,
      label,
      as_of: original.as_of,
      status: "draft",
      kind: "reversal",
      reverses_run_id: runId,
      totals,
      snapshot: { reversalOf: runId, reversalOfLabel: original.label, reason, originalPaidOn: original.paid_on },
      note: reason,
      created_by_emp_id: actor.empId,
    })
    .select(await runCols())
    .single()
  if (error || !run) {
    if (error && isUniqueViolation(error)) {
      // 撞到 bonus_runs_reverses_uq（併發重複沖銷）或 label 唯一
      throw new BonusRunError(409, "already_reversed", { label })
    }
    throw new Error(`bonus-run createReversalRun: ${error?.message}`)
  }
  const newRunId = (run as unknown as RunRow).id
  const rows = reversed.map((i, idx) => ({
    tenant_id: tenantId,
    run_id: newRunId,
    project_id: i.projectId,
    employee_id: i.employeeId,
    share_mode: i.shareMode,
    share_pct: i.sharePct,
    share_amount: i.shareAmount,
    bonus_pool: i.bonusPool,
    contract_total: i.contractTotal,
    received_total: i.receivedTotal,
    received_pct: i.receivedPct,
    entitled_cumulative: i.entitledCumulative,
    paid_before: i.paidBefore,
    amount: i.amount,
    overpaid: false,
    snapshot: { ...(sourceItems[idx].snapshot ?? {}), overpaidBy: 0, stale: false, reversalOfItemId: sourceItems[idx].id },
  }))
  if (rows.length > 0) {
    const { error: iErr } = await supabaseAdmin.from("bonus_run_items").insert(rows)
    if (iErr) {
      await supabaseAdmin
        .from("bonus_runs")
        .update({ deleted_at: new Date().toISOString(), deleted_by_emp_id: actor.empId, delete_reason: `reversal items insert failed: ${iErr.message}` })
        .eq("id", newRunId)
      throw new Error(`bonus-run createReversalRun (items): ${iErr.message}`)
    }
  }
  if (reversedBilling.length > 0) {
    try {
      await replaceRunBillingItems(tenantId, newRunId, reversedBilling)
    } catch (bErr) {
      await supabaseAdmin
        .from("bonus_runs")
        .update({ deleted_at: new Date().toISOString(), deleted_by_emp_id: actor.empId, delete_reason: `reversal billing items insert failed: ${(bErr as Error).message}` })
        .eq("id", newRunId)
      throw bErr
    }
  }
  await writeAuditLog({
    tenantId,
    tableName: "bonus_runs",
    recordId: newRunId,
    action: "INSERT",
    newRow: { kind: "reversal", reverses_run_id: runId, label, reason, totals },
    actorEmpId: actor.empId,
    context: "POST /bonus-runs/:id/reverse",
  })
  return getRun(tenantId, newRunId)
}

/** draft 軟刪（paid → 409 not_draft）。 */
export async function deleteRun(tenantId: string, actor: Actor, id: string, reason: string): Promise<boolean> {
  const current = await loadRun(tenantId, id)
  if (!current) return false
  assertTransition(current.status, "delete")
  // 先清薪資殘留列再刪批次：清不掉就不刪，才能從同一個入口重試（草稿本來就不該有薪資列）。
  await clearPayrollRows(tenantId, id)
  const deletedAt = new Date().toISOString()
  const { data: deleted, error } = await supabaseAdmin
    .from("bonus_runs")
    .update({ deleted_at: deletedAt, deleted_by_emp_id: actor.empId, delete_reason: reason })
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .eq("status", "draft")
    .select("id")
  if (error) throw new Error(`bonus-run deleteRun: ${error.message}`)
  // 讀到之後剛好被發放或送審：沒有刪，不能回成功。
  if (!deleted || deleted.length === 0) throw new BonusRunError(409, "not_draft", { message: "這一批剛被送審或發放，不能刪除，請重新整理" })
  await writeAuditLog({
    tenantId,
    tableName: "bonus_runs",
    recordId: id,
    action: "DELETE",
    oldRow: { label: current.label, as_of: current.as_of, status: current.status, totals: current.totals },
    newRow: { deleted_at: deletedAt, delete_reason: reason },
    actorEmpId: actor.empId,
    context: "DELETE /bonus-runs/:id",
  })
  return true
}

/* ──────────────────────────────────────────────────────────────────
 * 歷年彙總／ESS 個人紀錄（只看 paid 且未刪的批次）
 * ────────────────────────────────────────────────────────────────── */

async function loadPaidRunsWithItems(
  tenantId: string,
  employeeId?: string | null,
): Promise<{ runs: RunRow[]; items: ItemRow[]; billingItems: RunBillingItemRow[] }> {
  const { data: runRows, error } = await supabaseAdmin
    .from("bonus_runs")
    .select(await runCols())
    .eq("tenant_id", tenantId)
    .eq("status", "paid")
    .is("deleted_at", null)
    .order("as_of", { ascending: true })
  if (error) throw new Error(`bonus-run loadPaidRuns: ${error.message}`)
  const runs = (runRows ?? []) as unknown as RunRow[]
  if (runs.length === 0) return { runs, items: [], billingItems: [] }
  const runIds = runs.map((r) => r.id)
  const itemRows = await fetchAll<ItemRow>(
    (from, to) => {
      let q = supabaseAdmin.from("bonus_run_items").select(ITEM_COLS).eq("tenant_id", tenantId).in("run_id", runIds)
      if (employeeId) q = q.eq("employee_id", employeeId)
      return q.order("id", { ascending: true }).range(from, to)
    },
    "bonus-run loadPaidRuns (items)",
  )
  const billingItems = await loadRunBillingItemRows(tenantId, runIds, employeeId)
  return { runs, items: itemRows.filter((r) => !isStale(r)), billingItems }
}

export async function buildSummary(tenantId: string, filter: { year?: number | null; employeeId?: string | null }): Promise<BonusSummary> {
  const { runs, items, billingItems } = await loadPaidRunsWithItems(tenantId, null)
  const runInputs: SummaryRunInput[] = runs.map((r) => ({ id: r.id, label: r.label, asOf: r.as_of, paidOn: r.paid_on }))
  const itemInputs: SummaryItemInput[] = [
    ...items.map((r) => ({
      runId: r.run_id,
      projectId: r.project_id,
      employeeId: r.employee_id,
      amount: num(r.amount) ?? 0,
      employeeName: r.snapshot?.employeeName ?? null,
      empNo: r.snapshot?.empNo ?? null,
    })),
    // 2026-11-19：季獎金批次帶入的每期款獎金也算進歷年／每季／每人合計。
    ...billingItems.map((b) => ({
      runId: b.run_id,
      projectId: b.project_id,
      employeeId: b.employee_id,
      amount: num(b.amount) ?? 0,
      employeeName: b.snapshot?.employeeName ?? null,
      empNo: b.snapshot?.empNo ?? null,
    })),
  ]
  return buildBonusSummary(runInputs, itemInputs, filter)
}

/**
 * ESS「我的獎金」歷史列——**精簡白名單**（2026-10-26 驗收）：員工只看得到自己拿了多少。
 * 刻意不含入帳／成本／毛利／獎金池／獎金比例／累計應得／入帳比例等任何可反推專案毛利的欄位
 * （累計應得＝毛利×比例×趴數，趴數已知就能反推）。
 */
export type MyBonusHistoryRow = {
  id: string
  runId: string
  /** 批次名稱（期別）與期間。 */
  label: string
  asOf: string
  paidOn: string | null
  /** regular＝季批次；reversal＝沖銷（金額為負）。 */
  kind: BonusRunKind
  projectId: string
  projectCode: string | null
  projectName: string | null
  roleInProject: string | null
  shareMode: string
  sharePct: number | null
  /** 固定金額制的本人金額（本人分潤設定，不涉毛利）。 */
  shareAmount: number | null
  /** 本期金額。 */
  amount: number
  /** 這個專案截至這一期（含）本人累計已發。 */
  paidCumulative: number
  /** 標籤：毛利制／舊制（手填獎金池）／固定金額；改版前的批次 null。 */
  basis: BonusBasis | null
  /** 2026-11-19：來源。'quarterly'＝季獎金比例制；'billing'＝每期款獎金（sourceLabel「每期款獎金：專案X第N期」）。 */
  source?: "quarterly" | "billing"
  sourceLabel?: string | null
}

/** ESS：本人在各 paid 批次的明細（最新批次在前）。只回 MyBonusHistoryRow 白名單欄位。 */
export async function myBonusHistory(tenantId: string, employeeId: string): Promise<{ rows: MyBonusHistoryRow[]; total: number }> {
  const { runs, items, billingItems } = await loadPaidRunsWithItems(tenantId, employeeId)
  const runById = new Map(runs.map((r) => [r.id, r]))
  const chronological = items
    .filter((r) => r.employee_id === employeeId)
    .map((r) => ({ r, run: runById.get(r.run_id)! }))
    .sort((a, b) => (a.run.paid_on ?? a.run.as_of).localeCompare(b.run.paid_on ?? b.run.as_of) || a.run.created_at.localeCompare(b.run.created_at))
  const cumulative = new Map<string, number>()
  const rows: MyBonusHistoryRow[] = chronological.map(({ r, run }) => {
    const amount = num(r.amount) ?? 0
    const paidCumulative = (cumulative.get(r.project_id) ?? 0) + amount
    cumulative.set(r.project_id, paidCumulative)
    const snap = r.snapshot ?? {}
    return {
      id: r.id,
      runId: r.run_id,
      label: run.label,
      asOf: run.as_of,
      paidOn: run.paid_on,
      kind: (run.kind === "reversal" ? "reversal" : "regular") as BonusRunKind,
      projectId: r.project_id,
      projectCode: snap.projectCode ?? null,
      projectName: snap.projectName ?? null,
      roleInProject: snap.roleInProject ?? null,
      shareMode: r.share_mode,
      sharePct: num(r.share_pct),
      shareAmount: num(r.share_amount),
      amount,
      paidCumulative,
      basis: snap.basis ?? null,
    }
  })
  // 每期款獎金（白名單同上：只有本人金額、案名、期別，不含本期獎金總額／算法說明）。
  const billingChrono = billingItems
    .filter((b) => b.employee_id === employeeId && runById.has(b.run_id))
    .map((b) => ({ b, run: runById.get(b.run_id)! }))
    .sort((a, b) => (a.run.paid_on ?? a.run.as_of).localeCompare(b.run.paid_on ?? b.run.as_of) || a.run.created_at.localeCompare(b.run.created_at))
  for (const { b, run } of billingChrono) {
    const amount = num(b.amount) ?? 0
    const key = `billing:${b.project_id}`
    const paidCumulative = (cumulative.get(key) ?? 0) + amount
    cumulative.set(key, paidCumulative)
    const snap = b.snapshot ?? {}
    rows.push({
      id: b.id,
      runId: b.run_id,
      label: run.label,
      asOf: run.as_of,
      paidOn: run.paid_on,
      kind: (run.kind === "reversal" ? "reversal" : "regular") as BonusRunKind,
      projectId: b.project_id,
      projectCode: snap.projectCode ?? null,
      projectName: snap.projectName ?? null,
      roleInProject: null,
      shareMode: "billing",
      sharePct: null,
      shareAmount: null,
      amount,
      paidCumulative,
      basis: null,
      source: "billing",
      sourceLabel: sourceLabelOf(snap),
    })
  }
  rows.sort(
    (a, b) =>
      (b.paidOn ?? b.asOf).localeCompare(a.paidOn ?? a.asOf) ||
      b.label.localeCompare(a.label) ||
      (a.projectCode ?? "").localeCompare(b.projectCode ?? ""),
  )
  return { rows, total: rows.reduce((s, r) => s + r.amount, 0) }
}

/**
 * 獎金分潤總表的「發放歷程」（GET /bonus-sheet/projects/:projectId/payouts，services/bonus-sheet.ts
 * loadProjectPayouts）：單一專案在每個未刪批次（任何狀態；草稿由呼叫端決定要不要列）的明細列。
 * 只用 (tenant, project) 撈明細，不載其他專案；軟刪批次的明細與 stale 列（已不在成員名單、金額已歸零）不回。
 */
export async function listProjectRunItems(tenantId: string, projectId: string): Promise<{ runs: SerializedRun[]; items: SerializedItem[] }> {
  const runs = await listRuns(tenantId)
  if (runs.length === 0) return { runs, items: [] }
  const live = new Set(runs.map((r) => r.id))
  const rows = await fetchAll<ItemRow>(
    (from, to) =>
      supabaseAdmin
        .from("bonus_run_items")
        .select(ITEM_COLS)
        .eq("tenant_id", tenantId)
        .eq("project_id", projectId)
        .order("id", { ascending: true })
        .range(from, to),
    "bonus-run listProjectRunItems",
  )
  return { runs, items: rows.filter((r) => live.has(r.run_id) && !isStale(r)).map(serializeItem) }
}

export type PaidMember = { amount: number; name: string | null; empNo: string | null; role: string | null }
export type ProjectPaymentTotals = {
  /** 已發放（含沖銷）批次：projectId → employeeId → 合計金額（＋最近一次明細的姓名／角色）。 */
  paid: Map<string, Map<string, PaidMember>>
  /** 已核准未發放、送審中：projectId → 合計（不計入已發放）。 */
  unpaid: Map<string, { approved: number; pending: number }>
}

/**
 * 獎金分潤總表「管理檢視」（GET /bonus-sheet/manage）：全租戶各專案、各成員的已發放合計（同 loadPaidBefore 口徑：
 * status=paid、未刪、含沖銷負數、stale 列已歸零不影響），與已核准／送審中尚未發放的金額。草稿不算。
 */
export async function loadProjectPaymentTotals(tenantId: string): Promise<ProjectPaymentTotals> {
  const { data: runRows, error } = await supabaseAdmin
    .from("bonus_runs")
    .select("id, status, as_of, created_at")
    .eq("tenant_id", tenantId)
    .in("status", ["paid", "approved", "pending_approval"])
    .is("deleted_at", null)
  if (error) throw new Error(`bonus-run loadProjectPaymentTotals (runs): ${error.message}`)
  const runs = (runRows ?? []) as Array<{ id: string; status: string; as_of: string; created_at: string }>
  const out: ProjectPaymentTotals = { paid: new Map(), unpaid: new Map() }
  if (runs.length === 0) return out
  const statusOf = new Map(runs.map((r) => [r.id, r.status]))
  const order = new Map([...runs].sort((a, b) => a.as_of.localeCompare(b.as_of) || a.created_at.localeCompare(b.created_at)).map((r, i) => [r.id, i]))
  const runIds = runs.map((r) => r.id)
  type Row = { run_id: string; project_id: string; employee_id: string; amount: string | number | null; snapshot: ItemSnapshot | null }
  const rows: Row[] = []
  for (let i = 0; i < runIds.length; i += 100) {
    const chunk = runIds.slice(i, i + 100)
    rows.push(
      ...(await fetchAll<Row>(
        (from, to) =>
          supabaseAdmin
            .from("bonus_run_items")
            .select("run_id, project_id, employee_id, amount, snapshot")
            .eq("tenant_id", tenantId)
            .in("run_id", chunk)
            .order("id", { ascending: true })
            .range(from, to),
        "bonus-run loadProjectPaymentTotals (items)",
      )),
    )
  }
  // 依批次先後套用，姓名／角色取最近一次。
  rows.sort((a, b) => (order.get(a.run_id) ?? 0) - (order.get(b.run_id) ?? 0))
  for (const r of rows) {
    if (r.snapshot?.stale === true) continue
    const amount = num(r.amount) ?? 0
    const status = statusOf.get(r.run_id)
    if (status === "paid") {
      const byEmp = out.paid.get(r.project_id) ?? new Map<string, PaidMember>()
      const prev = byEmp.get(r.employee_id)
      byEmp.set(r.employee_id, {
        amount: Math.round(((prev?.amount ?? 0) + amount) * 100) / 100,
        name: r.snapshot?.employeeName ?? prev?.name ?? null,
        empNo: r.snapshot?.empNo ?? prev?.empNo ?? null,
        role: r.snapshot?.roleInProject ?? prev?.role ?? null,
      })
      out.paid.set(r.project_id, byEmp)
    } else {
      const u = out.unpaid.get(r.project_id) ?? { approved: 0, pending: 0 }
      if (status === "approved") u.approved += amount
      else u.pending += amount
      out.unpaid.set(r.project_id, u)
    }
  }
  return out
}

/* ──────────────────────────────────────────────────────────────────
 * M22：入帳後自動重算 draft 批次
 * ────────────────────────────────────────────────────────────────── */

export interface RecomputeDraftRunsResult {
  /** 重算成功的批次 id。 */
  recomputed: string[]
  /** 重算後金額變動、從送審中／已核准退回草稿的批次 id（#7）。 */
  returnedToDraft: string[]
  /** 重算失敗的批次（不擋呼叫端的主流程，只回報）。 */
  failed: Array<{ id: string; error: string }>
}

/**
 * M22：把該租戶所有**未發放**（draft／送審中／已核准）且 kind='regular' 的獎金批次重算一次。
 *
 * 獎金依入帳與成本（毛利制）累計計算，所以每一次入帳／退回入帳、放款付款／作廢、複委託付款、
 * 合約額／追加減／趴數／比例變動都會改變每個人的應得金額；忘記按重算＝依舊資料發錢。
 * 這支在那些事件成功後 best-effort 跑一次，讓未發放批次永遠跟著最新資料走。
 * 送審中／已核准的批次重算後金額變了 → updateRun 會退回草稿（需重新送審）；金額沒變則維持原狀態。
 *
 * 刻意排除：
 *   • paid 批次——已發放就凍結（DB trigger 也會擋），不是這裡的事。
 *   • kind='reversal'——沖銷批次的內容是原批取負，重算會把它蓋成一般季批次
 *     （updateRun 本來就會丟 reversal_not_editable）。
 *
 * 失敗不丟例外：主流程已經寫進 DB 了，不能因為獎金重算失敗就讓它看起來沒成功。
 * 呼叫端把結果放進回應（`bonusRunsRecomputed`）並自行 log。
 */
export async function recomputeDraftRegularRuns(tenantId: string): Promise<RecomputeDraftRunsResult> {
  const statuses = (await bonusRunsHaveApproval()) ? [...UNPAID_STATUSES] : ["draft"]
  const { data, error } = await supabaseAdmin
    .from("bonus_runs")
    .select("id")
    .eq("tenant_id", tenantId)
    .in("status", statuses)
    .eq("kind", "regular")
    .is("deleted_at", null)
    .order("as_of", { ascending: true })
  if (error) throw new Error(`recomputeDraftRegularRuns (list): ${error.message}`)

  const recomputed: string[] = []
  const returnedToDraft: string[] = []
  const failed: Array<{ id: string; error: string }> = []
  for (const row of (data ?? []) as Array<{ id: string }>) {
    try {
      // actor 留 null：這不是某個人「編輯了批次」，是資料事件連動的系統重算；
      // 誰改了資料由那筆資料自己的 audit 記著。
      const res = await updateRun(tenantId, { empId: null }, row.id, {}, { recompute: true })
      recomputed.push(row.id)
      if (res?.returnedToDraft) returnedToDraft.push(row.id)
    } catch (err) {
      failed.push({ id: row.id, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return { recomputed, returnedToDraft, failed }
}

/* ──────────────────────────────────────────────────────────────────
 * #3 自動重算排程（2026-10-26 驗收：非同步、合併、不拖慢寫入回應）
 *
 * 寫入端（入帳、放款付款／作廢、複委託、合約、分潤設定、封存…）只「排程」重算，不等它跑完：
 *   • 同一租戶在 DEBOUNCE_MS 內的多次觸發合併成一次（一個請求裡連續改好幾筆也只算一次）；
 *   • 正在跑時又被觸發 → 跑完再補跑一次（不會漏掉最後那筆變動，也不會兩個重算同時寫同一批）；
 *   • 失敗只 log（主流程早就回應了）；
 *   • Vercel serverless 上把整段重算交給該請求的 waitUntil（lib/wait-until.ts），回應後不會被凍結而漏跑；
 *     其他環境（本機、長駐伺服器、測試）沒有 waitUntil，照舊用計時器。
 * 為什麼可以非同步：發放前 payRun 會再用最新資料重算比對一次，排程晚幾百毫秒不會讓錯的金額被發出去。
 * ────────────────────────────────────────────────────────────────── */

const DEBOUNCE_MS = 200

type TenantRecomputeState = {
  timer: ReturnType<typeof setTimeout> | null
  running: Promise<void> | null
  again: boolean
  contexts: Set<string>
  /** 全部跑完（含補跑）才 resolve、永不 reject；交給平台的 waitUntil，讓 serverless 等它做完才凍結。 */
  settled: Promise<void>
  settle: () => void
  /** 已有請求在等（waitUntil）：計時器不可 unref。 */
  held: boolean
}
const recomputeStates = new Map<string, TenantRecomputeState>()

function stateOf(tenantId: string): TenantRecomputeState {
  let st = recomputeStates.get(tenantId)
  if (!st) {
    let settle = () => {}
    const settled = new Promise<void>((resolve) => (settle = resolve))
    st = { timer: null, running: null, again: false, contexts: new Set(), settled, settle, held: false }
    recomputeStates.set(tenantId, st)
  }
  return st
}

function startRecompute(tenantId: string): void {
  const st = stateOf(tenantId)
  st.timer = null
  const contexts = [...st.contexts]
  st.contexts.clear()
  st.running = (async () => {
    try {
      const res = await recomputeDraftRegularRuns(tenantId)
      if (res.failed.length > 0) logger.warn({ tenantId, contexts, failed: res.failed }, "bonus recompute: 部分批次重算失敗（主流程已完成）")
    } catch (err) {
      logger.warn({ tenantId, contexts, err: err instanceof Error ? err.message : String(err) }, "bonus recompute: 重算失敗（主流程已完成）")
    } finally {
      st.running = null
      if (st.again) {
        st.again = false
        scheduleBonusRecompute(tenantId, "（補跑）")
      } else if (!st.timer) {
        recomputeStates.delete(tenantId)
        st.settle()
      }
    }
  })()
}

/** 排程重算該租戶全部未發放 regular 批次；立刻返回、永不丟例外。 */
export function scheduleBonusRecompute(tenantId: string, context: string): void {
  try {
    const st = stateOf(tenantId)
    st.contexts.add(context)
    // Vercel：回應送出後函式可能立刻被凍結，計時器不會跑 → 用請求的 waitUntil 撐到重算做完。
    if (runAfterResponse(st.settled)) {
      st.held = true
      st.timer?.ref?.()
    }
    if (st.running) {
      st.again = true
      return
    }
    if (st.timer) return
    st.timer = setTimeout(() => startRecompute(tenantId), DEBOUNCE_MS)
    if (!st.held) st.timer.unref?.()
  } catch (err) {
    logger.warn({ tenantId, context, err: err instanceof Error ? err.message : String(err) }, "bonus recompute: 排程失敗")
  }
}

/** 測試／關機用：等所有已排程與進行中的重算跑完（含補跑）。 */
export async function flushBonusRecompute(): Promise<void> {
  for (let guard = 0; guard < 50 && recomputeStates.size > 0; guard++) {
    for (const [tenantId, st] of [...recomputeStates.entries()]) {
      if (st.timer) {
        clearTimeout(st.timer)
        startRecompute(tenantId)
      }
      if (st.running) await st.running
    }
  }
}

/**
 * #3 自動重算：某專案的合約額／追加減／成員趴數／獎金比例、成本或封存狀態變動後呼叫（P2 與成本寫入端）。
 *
 * 批次明細是整個租戶一起算的——專案第一次有成員、封存案還沒結清，都會讓「本來不在批次裡的案」出現；
 * 只挑含該案的批次會漏。所以排程的是租戶全部未發放 regular 批次，projectId 只用於 log。
 * **非同步**：立刻返回（recomputed 為空、scheduled=true），實際重算由排程合併執行。
 */
export async function recomputeDraftRunsForProject(
  tenantId: string,
  projectId: string,
): Promise<RecomputeDraftRunsResult & { projectId: string; scheduled: true }> {
  scheduleBonusRecompute(tenantId, `project:${projectId}`)
  return { projectId, recomputed: [], returnedToDraft: [], failed: [], scheduled: true }
}

/** 成本／入帳寫入端用：排程重算（非同步、永不丟例外），回空陣列（相容舊呼叫端）。 */
export async function recomputeBonusRunsBestEffort(tenantId: string, projectIds: ReadonlyArray<string | null | undefined>, context: string): Promise<string[]> {
  if (projectIds.some((v) => !!v)) scheduleBonusRecompute(tenantId, context)
  return []
}

/* ──────────────────────────────────────────────────────────────────
 * 老闆的待核准清單（ESS 簽核頁「獎金批次」卡）
 * ────────────────────────────────────────────────────────────────── */

/** 送審中的批次（含明細，舊到新）。只給老闆看（路由先擋）。 */
export async function listPendingApprovals(tenantId: string): Promise<RunDetail[]> {
  if (!(await bonusRunsHaveApproval())) return []
  const { data, error } = await supabaseAdmin
    .from("bonus_runs")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("status", "pending_approval")
    .is("deleted_at", null)
    .order("submitted_at", { ascending: true })
  if (error) throw new Error(`bonus-run listPendingApprovals: ${error.message}`)
  const out: RunDetail[] = []
  for (const row of (data ?? []) as Array<{ id: string }>) {
    const detail = await getRun(tenantId, row.id)
    if (detail) out.push(detail)
  }
  return out
}
