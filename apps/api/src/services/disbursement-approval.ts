import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { columnsExist, isMissingColumnError, isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { isHrRole } from "../middleware/scope.js"
import { loadChainCandidates, pickDisbursementChain, type ChainSource, type ChainStep } from "./approval-chain.js"
import {
  BOSS_STEP_KIND,
  bossGateStep,
  canActOnStep,
  canHrOverrideStep,
  chainHasBossStep,
  isBossStep,
  isStepCandidate,
  legacyBossGateBlocks,
  standingCanAct,
  type BossGateCtx,
  changeApproverDenial,
  CHANGE_APPROVER_DENIAL_MESSAGE,
  CHANGE_APPROVER_DENIAL_STATUS,
  stepActorStanding,
  stepCandidates,
  type StepLike,
} from "./approval-steps.js"
import {
  actorReassignedRequest,
  bossSignerChecker,
  bossSignerState,
  bossStepNotifyRecipients,
  bossStepHasEligibleSigner,
  isBossOrPlatformAdmin,
  isConfiguredBoss,
  isPlatformAdminRole,
  loadActiveHrAdminEmpIds,
  loadConfiguredBossEmpId,
} from "../lib/boss.js"
import { enqueue } from "./notify.js"
import { writeAuditLog, writeAuditLogStrict } from "./audit.js"
import {
  DisbursementError,
  appendNote,
  assertPaymentsAccepted,
  disbursementCols,
  disbursementsHaveApproval,
  getDisbursement,
  loadAllocations,
  assertAllocationVendorsStillMatch,
  assertPayeeBankStillMatchesVendor,
  assertOtherPayeeStillNotRegisteredVendor,
  assertZeroAllocVendorStillConfirmed,
  nonInstallmentConfirmedIds,
  payeeSimilarWarnings,
  pinPayee,
  disbursementsHaveSplitAccount,
  loadDisbursement,
  serializeMany,
  type Actor,
  type DisbursementRow,
  type SerializedApprovalStep,
  type SerializedDisbursement,
} from "./disbursements.js"

/**
 * M4 放款簽核鏈——承辦建單 → 送簽 → 主管逐關 → 會計關（全體在職會計任一人）→
 * 老闆，全部簽完才是 `approved`，才可以付款。
 *
 * 表是**獨立**的 `disbursement_approval_steps`（不是假單的 `approval_steps`，
 * 那張的 `request_id` NOT NULL FK 到 leave_requests、RLS 與所有讀點都假設每列是
 * 假單關卡——計畫 §3.0 B）。只共用純函式：`services/approval-chain.ts` 的
 * `loadChainCandidates`／`pickDisbursementChain`、`services/approval-steps.ts` 的
 * `stepCandidates`／`isStepCandidate`（`StepLike` 不綁表），以及 `notify.enqueue`。
 * 決策骨架（候選判斷、takeOver 改寫 approver_emp_id、推進到下一關、最後一關收尾）
 * 比照 `routes/requests.ts` 的 `decideOneRequest`。
 *
 * ── 多輪送簽 ──────────────────────────────────────────────────────
 * 駁回／撤回 → 回 `draft`；改完再送簽時 `approval_round + 1`，舊輪關卡整列留著
 * 當軌跡（unique `(disbursement_id, round, step_order)`）。「現在輪到誰」＝
 * `(round = disbursements.approval_round, step_order = disbursements.current_step)`
 * 那一列；不靠掃 `decision='pending'`，撤回留下的待簽列才不會變成幽靈待辦。
 *
 * ── 沒有交易 ──────────────────────────────────────────────────────
 * 同 services/disbursements.ts：所有驗證在第一筆寫入之前做完；關卡寫入失敗就不動
 * 單頭（單子留在 draft，使用者重送即可），通知是 best-effort（失敗只記 log）。
 */

export const DISBURSEMENT_STEP_COLS =
  "id, tenant_id, disbursement_id, round, step_order, approver_emp_id, candidate_emp_ids, step_kind, decision, comment, acted_at, acted_by_emp_id, created_at"

export type DisbursementStepRow = {
  id: string
  tenant_id: string
  disbursement_id: string
  round: number
  step_order: number
  approver_emp_id: string
  candidate_emp_ids: string[] | null
  step_kind: string | null
  decision: "pending" | "approved" | "rejected"
  comment: string | null
  acted_at: string | null
  acted_by_emp_id: string | null
  created_at: string
}

/* ──────────────────────────────────────────────────────────────────
 * schema 探測（正式庫套 migration 0050 之前整組功能退場，不讓既有放款頁面 500）
 * ────────────────────────────────────────────────────────────────── */

const PROBE_TTL_MS = 60_000
let probe: { ok: boolean; at: number } | null = null

/** `disbursement_approval_steps` 表與 `disbursements` 的簽核欄位都在才算就緒。 */
/** 「其他」收款單卡在老闆關、沒有可簽的老闆／平台管理員時的提示（HR 不能代簽）。 */
export const OTHER_PAYEE_NO_BOSS_HINT = "「其他」收款須由老闆或平台管理員核准，目前沒有可簽的人（HR 不能代簽）；請撤回簽核，或請平台管理員新增／設定老闆後再簽。"

/** disbursement_approval_steps.approved_as_boss（migration 0114）是否已套用。 */
export function stepsHaveApprovedAsBoss(): Promise<boolean> {
  return columnsExist("disbursement_approval_steps", "approved_as_boss")
}

export async function disbursementApprovalReady(): Promise<boolean> {
  if (probe && (probe.ok || Date.now() - probe.at < PROBE_TTL_MS)) return probe.ok
  const { error } = await supabaseAdmin.from("disbursement_approval_steps").select("id").limit(1)
  const tableOk = !error || !(isMissingTableError(error) || isMissingColumnError(error))
  if (!tableOk) warnSchemaGapOnce("disbursement_approval_steps", error)
  const ok = tableOk && (await disbursementsHaveApproval())
  probe = { ok, at: Date.now() }
  return ok
}

/** 測試用：清掉探測快取。 */
export function resetDisbursementApprovalProbe(): void {
  probe = null
}

async function assertReady(): Promise<void> {
  if (await disbursementApprovalReady()) return
  throw new DisbursementError(503, "approval_not_available", {
    hint: "放款簽核所需的資料表尚未套用（migration 0050），請先套用遷移。",
  })
}

/* ──────────────────────────────────────────────────────────────────
 * 共用小工具
 * ────────────────────────────────────────────────────────────────── */

function uniq(ids: Array<string | null | undefined>): string[] {
  return [...new Set(ids.filter((v): v is string => !!v))]
}

/** 員工 id → 姓名（簽核軌跡與通知內文用；查不到就留 null）。 */
export async function employeeNames(tenantId: string, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const list = uniq(ids)
  if (list.length === 0) return new Map()
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, name")
    .eq("tenant_id", tenantId)
    .in("id", list.slice(0, 500))
  if (error) throw new Error(`employeeNames: ${error.message}`)
  return new Map((data ?? []).map((r) => [r.id as string, (r.name as string) ?? ""]))
}

const STEP_KIND_LABEL: Record<string, string> = {
  manager: "主管",
  accountant: "會計",
  fallback: "老闆",
  hr: "HR 覆核",
  hr_admin: "HR",
  list: "指定簽核人",
}

/** 純函式：一列關卡 → 前端形狀（姓名由呼叫端先查好）。 */
export function serializeApprovalStep(row: DisbursementStepRow, names: Map<string, string>): SerializedApprovalStep {
  const candidates = stepCandidates(row)
  return {
    id: row.id,
    round: row.round,
    stepOrder: row.step_order,
    stepKind: row.step_kind,
    approverEmpId: row.approver_emp_id,
    approverName: names.get(row.approver_emp_id) ?? null,
    candidateEmpIds: candidates,
    candidateNames: candidates.map((id) => names.get(id)).filter((n): n is string => !!n),
    decision: row.decision,
    comment: row.comment,
    actedAt: row.acted_at,
    actedByEmpId: row.acted_by_emp_id,
    actedByName: row.acted_by_emp_id ? (names.get(row.acted_by_emp_id) ?? null) : null,
  }
}

async function loadSteps(tenantId: string, disbursementIds: string[]): Promise<DisbursementStepRow[]> {
  const ids = uniq(disbursementIds)
  if (ids.length === 0) return []
  const { data, error } = await supabaseAdmin
    .from("disbursement_approval_steps")
    .select(DISBURSEMENT_STEP_COLS)
    .eq("tenant_id", tenantId)
    .in("disbursement_id", ids.slice(0, 500))
    .order("round", { ascending: true })
    .order("step_order", { ascending: true })
  if (error) throw new Error(`loadSteps: ${error.message}`)
  return (data ?? []) as unknown as DisbursementStepRow[]
}

/** 一張放款單的全部簽核關卡（含舊輪），已依 round／step_order 排序並補上姓名。 */
export async function loadApprovalTrail(tenantId: string, disbursementId: string): Promise<SerializedApprovalStep[]> {
  if (!(await disbursementApprovalReady())) return []
  const rows = await loadSteps(tenantId, [disbursementId])
  const names = await employeeNames(
    tenantId,
    rows.flatMap((r) => [r.approver_emp_id, r.acted_by_emp_id, ...(r.candidate_emp_ids ?? [])]),
  )
  return rows.map((r) => serializeApprovalStep(r, names))
}

/**
 * 純函式：現在輪到的那一關＝`(round = approval_round, step_order = current_step)`。
 * 不掃 `decision='pending'`——撤回／駁回留下的待簽列不該變成幽靈待辦（見檔頭）。
 */
export function currentStepOf(
  d: Pick<DisbursementRow, "approval_round" | "current_step">,
  rows: DisbursementStepRow[],
): DisbursementStepRow | null {
  const round = d.approval_round ?? 0
  const order = d.current_step ?? 0
  return rows.find((r) => r.round === round && r.step_order === order) ?? null
}

function moneyText(d: DisbursementRow): string {
  const amount = Number(d.amount ?? 0)
  const withheld = Number(d.withheld_amount ?? 0)
  const gross = Math.round((amount + withheld) * 100) / 100
  return withheld > 0
    ? `${amount.toLocaleString()} 元（毛額 ${gross.toLocaleString()}、代扣 ${withheld.toLocaleString()}）`
    : `${amount.toLocaleString()} 元`
}

function noticeBody(d: DisbursementRow, step: number, totalSteps: number, stepKind: string | null): string {
  const stepText = totalSteps > 1 ? `（第 ${step} 關，共 ${totalSteps} 關）` : ""
  const kindText =
    stepKind === "accountant"
      ? "本關為會計覆核，任一位列名的會計（或代理的 HR）簽核即可。"
      : stepKind === BOSS_STEP_KIND
        ? "本關為老闆簽核，任一位平台管理員（老闆）簽核即可。"
        : ""
  const purpose = d.purpose ? `，用途：${d.purpose}` : ""
  return `放款單 ${d.disbursement_no}：收款方 ${d.payee_name}，實付 ${moneyText(d)}${purpose}。請至「待我簽核」處理${stepText}。${kindText}`
}

/**
 * 「自己的單」：建單人＋送簽人（2026-10-27 業主追加 D）＋曾編輯過草稿的人（安全驗收 M2；`edited_by_emp_ids`，
 * migration 0080——欄位未套用時沒有這組人，退回只看建單人＋送簽人）——這些人都不能簽、也不能改派這張單的任何一關。
 * 簽核鏈從建單人算（老闆關跳過本人）。
 */
export function requestersOf(
  d: Pick<DisbursementRow, "created_by_emp_id" | "submitted_by_emp_id"> & { edited_by_emp_ids?: string[] | null },
): string[] {
  return uniq([d.created_by_emp_id, d.submitted_by_emp_id ?? null, ...(d.edited_by_emp_ids ?? [])]).filter((id): id is string => !!id)
}

/** 同一輪本關之前已簽過（核准）的人（小寫；含代簽：acted_by_emp_id，舊列看 approver_emp_id）。 */
function earlierSigners(rows: DisbursementStepRow[], step: Pick<DisbursementStepRow, "round" | "step_order">): string[] {
  return rows
    .filter((r) => r.round === step.round && r.step_order < step.step_order && r.decision === "approved")
    .map((r) => (r.acted_by_emp_id ?? r.approver_emp_id)?.toLowerCase())
    .filter((id): id is string => !!id)
}

/**
 * 同一輪簽核中 actor 是否已簽過本關之前的任一關（含代簽：acted_by_emp_id；舊列沒有 acted_by_emp_id 時看已核准關的
 * approver_emp_id）。同一人不能簽兩關（2026-10-27 業主追加 D）。純函式。
 */
export function signedEarlierStep(rows: DisbursementStepRow[], step: Pick<DisbursementStepRow, "round" | "step_order">, actorEmpId: string): boolean {
  const me = actorEmpId.toLowerCase()
  return rows.some((r) => {
    if (r.round !== step.round || r.step_order >= step.step_order) return false
    if (r.decision === "pending") return false
    const signer = r.acted_by_emp_id ?? (r.decision === "approved" ? r.approver_emp_id : null)
    return !!signer && signer.toLowerCase() === me
  })
}

/**
 * 放款單的老闆關判斷上下文（一律需要老闆關）：帶上設定的老闆；S2（第三輪安全驗收）：本輪鏈裡完全沒有老闆關的舊單，
 * 最後一關視為老闆關。
 */
function disbursementGateCtx(bossEmpId: string | null, rows: DisbursementStepRow[], step: Pick<DisbursementStepRow, "round" | "step_order">): BossGateCtx {
  const roundRows = rows.filter((r) => r.round === step.round)
  const ctx: BossGateCtx = { requiresBoss: true, bossEmpId }
  if (roundRows.length > 0) {
    ctx.chainHasBossStep = chainHasBossStep(roundRows, ctx)
    ctx.isLastStep = !roundRows.some((r) => r.step_order > step.step_order)
  }
  return ctx
}

/**
 * 輪到某關時要通知的人：非老闆關＝該關候選；老闆關（含視為老闆關的關卡，第三輪驗收 5）＝候選＋目前設定且在職的老闆＋
 * 所有在職 platform_admin；沒有任何可用老闆／平台管理員時另通知可 L3 代簽的非建單人在職 HR（第三輪驗收 4）。
 * 不寄建單人／送簽人／編輯人。查詢失敗 → 只寄候選。
 */
async function stepRecipients(
  tenantId: string,
  step: StepLike & { step_kind?: string | null },
  owners: Array<string | null>,
  earlier: string[] = [],
  ctx?: BossGateCtx,
  payeeKind?: string | null,
): Promise<string[]> {
  try {
    const gate = bossGateStep(step, ctx ?? { requiresBoss: true, bossEmpId: await loadConfiguredBossEmpId(tenantId) })
    if (!isBossStep(gate)) return stepCandidates(step)
    // 2026-11-17：「其他」收款單的老闆關不准 HR 代簽 → 不寄 L3 代簽通知給 HR。
    return await bossStepNotifyRecipients(tenantId, { candidateEmpIds: stepCandidates(step), requesters: owners, earlier, allowHrFallback: payeeKind !== "other" })
  } catch {
    return stepCandidates(step)
  }
}

function basePayload(d: DisbursementRow, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: "disbursement",
    disbursementId: d.id,
    disbursementNo: d.disbursement_no,
    payeeName: d.payee_name,
    amount: Number(d.amount ?? 0),
    ...extra,
  }
}

/* ──────────────────────────────────────────────────────────────────
 * 送簽
 * ────────────────────────────────────────────────────────────────── */

export type SubmitOptions = { forceAcceptance?: boolean; forceReason?: string | null }

export type NewStepRow = {
  tenant_id: string
  disbursement_id: string
  round: number
  step_order: number
  approver_emp_id: string
  candidate_emp_ids: string[]
  step_kind: string
  decision: "pending"
}

/**
 * 純函式：`pickDisbursementChain` 的關卡 → `disbursement_approval_steps` 的待寫入列。
 * `approver_emp_id` ＝第一候選（同假單路徑；候選之一簽核後會被改寫成實際簽的人）。
 */
export function buildStepRows(
  tenantId: string,
  disbursementId: string,
  round: number,
  steps: ChainStep[],
): NewStepRow[] {
  return steps.map((step, i) => ({
    tenant_id: tenantId,
    disbursement_id: disbursementId,
    round,
    step_order: i + 1,
    approver_emp_id: step.candidateEmpIds[0],
    candidate_emp_ids: step.candidateEmpIds,
    step_kind: step.kind,
    decision: "pending" as const,
  }))
}

export type SubmitResult = {
  disbursement: SerializedDisbursement
  approvalSource: ChainSource
  steps: Array<{ stepOrder: number; kind: string; candidateEmpIds: string[]; candidateNames: string[] }>
  notified: number
}

/**
 * draft → pending_approval：建單人的主管鏈逐關 → 會計關 → 老闆（`pickDisbursementChain`），
 * 寫成 `round = approval_round + 1` 的關卡，通知第 1 關全部候選。
 * 鏈解不出來 → 409 `no_approver_available`；不是草稿 → 409 `not_draft`。
 */
export async function submitDisbursement(
  tenantId: string,
  actor: Actor,
  id: string,
  opts: SubmitOptions = {},
): Promise<SubmitResult | null> {
  await assertReady()
  const current = await loadDisbursement(tenantId, id)
  if (!current) return null
  if (current.status !== "draft") throw new DisbursementError(409, "not_draft", { status: current.status })

  // M5：未驗收的期款不准送簽（HR 可帶 forceAcceptance＋forceReason 放行）。
  const allocations = await loadAllocations(tenantId, [id])
  // R1b：送簽前重驗分攤副委託的廠商仍是收款廠商。
  await assertAllocationVendorsStillMatch(tenantId, current, allocations)
  // N-1：送簽前重驗收款帳戶快照仍等於名冊現值。
  await assertPayeeBankStillMatchesVendor(tenantId, current)
  // F4（第六輪）：「其他」收款單送簽前重驗戶名不是名冊廠商（開單後名冊才新增同名廠商）。
  await assertOtherPayeeStillNotRegisteredVendor(tenantId, current)
  // M2（第七輪）：登錄廠商零分攤單送簽前重驗「廠商有未付期款 → 須已確認非期款支出」。
  await assertZeroAllocVendorStillConfirmed(tenantId, current, allocations)
  // 業主決定（2026-11-17）：「其他」收款（手動帳戶）一律要在職的設定老闆或 platform_admin 核准（老闆關不准 HR 代簽）。
  // 扣掉建單人／送簽人／草稿編輯人後沒有可簽的老闆或平台管理員 → 送簽就擋（不要建一條永遠卡在老闆關的鏈）。
  if (current.payee_kind === "other") {
    const eligible = await bossStepHasEligibleSigner(tenantId, { exclude: [...requestersOf(current), actor.empId] })
    if (!eligible) {
      throw new DisbursementError(409, "other_payee_no_boss_approver", {
        message: "「其他」收款需由老闆或平台管理員（建單人以外）核准，目前沒有可核准的人；請改由他人建單送簽，或聯絡平台管理員",
      })
    }
  }
  await assertPaymentsAccepted(
    tenantId,
    actor,
    allocations.map((a) => a.subcontract_payment_id).filter((v): v is string => !!v),
    { force: opts.forceAcceptance === true, reason: opts.forceReason, context: "POST /disbursements/:id/submit" },
  )

  const chainOwner = current.created_by_emp_id ?? actor.empId
  if (!chainOwner) throw new DisbursementError(409, "no_approver_available")
  const candidates = await loadChainCandidates(tenantId, chainOwner, "disbursement")
  // 送簽人（可能不是建單人）與草稿編輯人也不能簽自己送／改的單（2026-10-27 業主追加 D、安全驗收 M2）。
  const excludeEmpIds = uniq([actor.empId, ...(current.edited_by_emp_ids ?? [])]).filter((v) => v !== chainOwner)
  const chain = pickDisbursementChain({ ...candidates, excludeEmpIds })
  if (!chain.ok) {
    if (chain.error === "no_accounting_reviewer") {
      const message = "會計關沒有人可以覆核（唯一的會計就是建單人或送簽人，也沒有其他在職 HR 可代理）；請改由承辦建單，或先設定另一位會計／HR"
      throw new DisbursementError(409, chain.error, { message, hint: message })
    }
    throw new DisbursementError(409, chain.error, {
      hint: "找不到可以簽核這張單的人（需要非建單人／送簽人、在職的老闆、平台管理員或 HR），請聯絡管理員設定簽核人。",
    })
  }

  const round = (current.approval_round ?? 0) + 1
  const stepRows = buildStepRows(tenantId, id, round, chain.steps)
  const { error: stepErr } = await supabaseAdmin.from("disbursement_approval_steps").insert(stepRows)
  if (stepErr) {
    // 第三輪驗收 7：兩次送簽同時進來撞 (disbursement_id, round, step_order) 唯一索引 → 409 conflict（不是 500）。
    if ((stepErr as { code?: string }).code === "23505") {
      throw new DisbursementError(409, "conflict", { hint: "這張放款單已在送簽中，請重新整理後再確認。" })
    }
    throw new Error(`submitDisbursement (steps): ${stepErr.message}`)
  }

  const submittedAt = new Date().toISOString()
  // 第二輪安全驗收 L5：單頭只在「仍是草稿、且讀取後沒被改過（updated_at 相同）」時才轉成待簽核——
  // 送簽期間另一請求編輯草稿／並行送簽 → 0 列，刪掉剛插入的關卡並回 409（不讓沒被這條鏈審過的內容進簽核）。
  const splitCols = await disbursementsHaveSplitAccount()
  let headerQuery = supabaseAdmin
    .from("disbursements")
    .update({
      status: "pending_approval",
      current_step: 1,
      approval_round: round,
      submitted_at: submittedAt,
      submitted_by_emp_id: actor.empId,
      updated_at: submittedAt,
    })
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .eq("status", "draft")
  headerQuery = current.updated_at ? headerQuery.eq("updated_at", current.updated_at) : headerQuery.is("updated_at", null)
  // 驗收（TOCTOU）：收款對象也釘住（送簽時的「其他」老闆關判斷依據讀到的 payee_kind）。
  headerQuery = pinPayee(headerQuery, current, splitCols)
  const { data: upRows, error: upErr } = await headerQuery.select("id")
  if (upErr) throw new Error(`submitDisbursement (header): ${upErr.message}`)
  if ((upRows ?? []).length === 0) {
    const { error: cleanupErr } = await supabaseAdmin
      .from("disbursement_approval_steps")
      .delete()
      .eq("tenant_id", tenantId)
      .eq("disbursement_id", id)
      .eq("round", round)
      .eq("decision", "pending")
    if (cleanupErr) logger.warn({ err: cleanupErr, disbursementId: id }, "submitDisbursement: cleanup steps after lost header transition failed")
    throw new DisbursementError(409, "conflict", { hint: "這張放款單在送簽期間被修改或已送出，請重新整理後再送簽。" })
  }

  let notified = 0
  try {
    notified = await enqueue({
      tenantId,
      employeeIds: await stepRecipients(
        tenantId,
        {
          approver_emp_id: chain.steps[0].candidateEmpIds[0],
          candidate_emp_ids: chain.steps[0].candidateEmpIds,
          step_kind: chain.steps[0].kind,
        },
        [chainOwner, ...excludeEmpIds],
        [],
        undefined,
        current.payee_kind,
      ),
      type: "approval",
      title: `待簽核：放款單 ${current.disbursement_no}`,
      body: noticeBody(current, 1, chain.steps.length, chain.steps[0].kind),
      payload: basePayload(current, {
        event: "submitted",
        currentStep: 1,
        totalSteps: chain.steps.length,
        round,
        stepKind: chain.steps[0].kind,
        candidateEmpIds: chain.steps[0].candidateEmpIds,
        approvalSource: chain.source,
        actedByEmpId: actor.empId,
      }),
    })
  } catch (err) {
    logger.warn({ err, disbursementId: id }, "submitDisbursement: notification failed")
  }

  await writeAuditLog({
    tenantId,
    tableName: "disbursements",
    recordId: id,
    action: "UPDATE",
    oldRow: current,
    newRow: { status: "pending_approval", approvalRound: round, approvalSource: chain.source, steps: stepRows },
    actorEmpId: actor.empId,
    context: "POST /disbursements/:id/submit",
  })

  const names = await employeeNames(tenantId, chain.steps.flatMap((s) => s.candidateEmpIds))
  return {
    disbursement: (await getDisbursement(tenantId, id))!,
    approvalSource: chain.source,
    steps: chain.steps.map((s, i) => ({
      stepOrder: i + 1,
      kind: s.kind,
      candidateEmpIds: s.candidateEmpIds,
      candidateNames: s.candidateEmpIds.map((cid) => names.get(cid)).filter((n): n is string => !!n),
    })),
    notified,
  }
}

/* ──────────────────────────────────────────────────────────────────
 * 核准／駁回
 * ────────────────────────────────────────────────────────────────── */

export type DecisionResult = {
  status: "pending_approval" | "approved" | "draft"
  currentStep: number | null
  notified: number
  disbursement: SerializedDisbursement
}

/**
 * 核准：推進到下一關（仍 pending_approval），或最後一關 → `approved` ＋ `approved_at`。
 * 駁回：整張退回 `draft`，理由追加進備註，通知建單人；要再走就重新送簽（round+1）。
 * `allowHrOverride` 讓 HR 代簽（`acted_by_emp_id` 記實際按的人，`approver_emp_id` 不改寫）。
 */
export async function decideDisbursement(params: {
  action: "approve" | "reject"
  tenantId: string
  id: string
  actor: Actor
  comment?: string | null
  allowHrOverride?: boolean
}): Promise<DecisionResult | null> {
  const { action, tenantId, id, actor, comment, allowHrOverride = true } = params
  await assertReady()
  if (!actor.empId) throw new DisbursementError(403, "not_an_employee")

  const current = await loadDisbursement(tenantId, id)
  if (!current) return null
  if (current.status !== "pending_approval") throw new DisbursementError(409, "not_pending", { status: current.status })

  const rows = await loadSteps(tenantId, [id])
  const round = current.approval_round ?? 0
  const step = currentStepOf(current, rows)
  if (!step) throw new DisbursementError(409, "current_step_not_found")

  // 老闆關：任一在職 platform_admin 也是簽核人；建單人本人不能簽自己單子的老闆關（HR 代簽也不行）。
  // 動態判斷（不改寫既有關卡），已在簽核中的單也適用。同 routes/requests.ts decideOneRequest。
  // 自己的單（建單人或送簽人）任何一關都不能簽（含 HR 代簽；追加 B／D）；非在職不能簽（追加 A）。
  const stepActor = { id: actor.empId, role: actor.role, active: actor.active }
  // 放款單一律需要老闆關：候選含老闆的關卡視為老闆關（第二輪安全驗收 H1；舊單老闆在主管鏈上時那關是 kind='manager'）。
  // 第三輪驗收 2：老闆關也放行目前設定的老闆；S2：本輪鏈裡完全沒有老闆的舊單，最後一關視為老闆關。
  const bossEmpId = await loadConfiguredBossEmpId(tenantId)
  const gateCtx = disbursementGateCtx(bossEmpId, rows, step)
  const gate = bossGateStep(step, gateCtx)
  const standing = stepActorStanding(gate, stepActor, requestersOf(current), { bossEmpId })
  if (standing === "own_request") throw new DisbursementError(403, "own_request")
  const isCandidate = standingCanAct(standing)
  let signedBefore = signedEarlierStep(rows, step, actor.empId)
  const earlier = earlierSigners(rows, step)
  // 老闆關可簽者狀態（第三輪 S1）：fresh＝扣掉簽過前面關卡的人仍有老闆／平台管理員可簽；any＝只扣申請人仍有。
  const bossState = isBossStep(gate)
    ? await bossSignerState(tenantId, { requesters: requestersOf(current), earlier, stepCandidateEmpIds: stepCandidates(step) })
    : null
  // S1 防禦性例外：唯一可簽的老闆／平台管理員已簽過前面關卡 → 不開放 HR 代簽，改允許他簽老闆關。
  const actorBossish =
    isPlatformAdminRole(actor.role) || isConfiguredBoss(bossEmpId, actor.empId) || (isBossStep(step) && isStepCandidate(step, actor.empId))
  const bossSignedEarlierWaiver = signedBefore && isCandidate && !!bossState && !bossState.fresh && bossState.any && actorBossish
  if (bossSignedEarlierWaiver) signedBefore = false
  // HR 代簽：老闆關原則上不准（追加 C），其他關照舊。L3：完全找不到「非建單人／送簽人／編輯人、在職」的老闆／平台管理員
  // （不論是否簽過前面關卡，S1）→ 允許在職、非申請人、本輪沒簽過的 HR 代簽。第二輪 M2：改派過的 HR 不能 L3 代簽。
  let bossStepHrFallback = false
  if (allowHrOverride && !isCandidate && !signedBefore && isBossStep(gate) && isHrRole(actor.role ?? undefined) && actor.active !== false && bossState && !bossState.any) {
    bossStepHrFallback = !(await actorReassignedRequest(tenantId, "disbursements", id, actor.empId))
  }
  const canOverride = allowHrOverride && canHrOverrideStep(gate, stepActor, { bossStepHrFallback })
  if (!isCandidate && !canOverride) throw new DisbursementError(403, "not_current_approver")
  // 同一輪同一人不能簽兩關（含代簽；追加 D）。
  if (signedBefore) throw new DisbursementError(403, "already_signed_step")
  // 業主決定（2026-11-17）：「其他」收款單的老闆關（或最後一關）只限在職的設定老闆或 platform_admin 本人核准——
  // HR 代簽（L3）與舊單「沒有老闆可簽就放行」都不適用。建單人／送簽人本人已由 own_request 擋下。
  if (action === "approve" && current.payee_kind === "other") {
    const isLast = !rows.some((r) => r.round === step.round && r.step_order > step.step_order)
    if ((isBossStep(gate) || isLast) && !isBossOrPlatformAdmin(bossEmpId, stepActor)) {
      throw new DisbursementError(403, "other_payee_requires_boss_approval", {
        message: "「其他」收款（手動帳戶）的放款單最後須由老闆或平台管理員核准",
      })
    }
  }
  // S2：舊單鏈裡沒有任何老闆關 → 最終核准必須是老闆／平台管理員（沒有任何可用老闆／平台管理員時照 L3 放行）。
  if (action === "approve" && legacyBossGateBlocks({ ctx: gateCtx, actor: stepActor, noEligibleBossSigner: !!bossState && !bossState.any })) {
    throw new DisbursementError(409, "boss_step_required", { message: "這張單的簽核鏈沒有老闆關，最後一關需由平台管理員（老闆）核准" })
  }
  const hrFallbackAudit = {
    ...(bossStepHrFallback && !isCandidate ? { bossStepHrFallback: true, auditNote: "無可用老闆／平台管理員，HR 代簽" } : {}),
    ...(standing === "boss" ? { bossByCurrentBoss: true } : {}),
    ...(bossSignedEarlierWaiver ? { bossSignedEarlierWaiver: true } : {}),
  }
  // 候選之一（含 platform_admin 簽老闆關）簽核 → approver_emp_id 改寫成實際簽的人；HR 代簽不改寫（同假單路徑）。
  const takeOver = isCandidate && step.approver_emp_id !== actor.empId
  // R1b：核准前重驗分攤副委託的廠商仍是收款廠商（駁回不擋）。
  if (action === "approve") {
    const approveAllocations = await loadAllocations(tenantId, [id])
    await assertAllocationVendorsStillMatch(tenantId, current, approveAllocations)
    // N-1：核准前重驗收款帳戶快照仍等於名冊現值（駁回不擋）。
    await assertPayeeBankStillMatchesVendor(tenantId, current)
    // F4（第六輪）：「其他」收款單核准前重驗戶名不是名冊廠商（駁回不擋）。
    await assertOtherPayeeStillNotRegisteredVendor(tenantId, current)
    // M2（第七輪）：登錄廠商零分攤單核准前重驗（駁回不擋）。
    await assertZeroAllocVendorStillConfirmed(tenantId, current, approveAllocations)
  }

  const actedAt = new Date().toISOString()
  const stepPatch: Record<string, unknown> = {
    decision: action === "approve" ? "approved" : "rejected",
    comment: comment?.trim() || null,
    acted_at: actedAt,
    acted_by_emp_id: actor.empId,
    ...(takeOver ? { approver_emp_id: actor.empId } : {}),
    // 2026-11-17（migration 0114）：核准當下是否為在職的設定老闆／platform_admin；「其他」收款付款前看這個標記。
    ...(action === "approve" && (await stepsHaveApprovedAsBoss()) ? { approved_as_boss: isBossOrPlatformAdmin(bossEmpId, stepActor) } : {}),
  }
  // 並發防護（2026-10-27 驗收）：只更新仍是 decision='pending' 的關卡、以 .select() 確認更新列數。
  // 兩人同時按（核准＋核准、駁回＋核准）只有先寫進去的那位成立，另一位 409 not_pending，不做任何後續動作。
  const { data: stepHit, error: stepErr } = await supabaseAdmin
    .from("disbursement_approval_steps")
    .update(stepPatch)
    .eq("tenant_id", tenantId)
    .eq("id", step.id)
    .or("decision.eq.pending,decision.is.null")
    .select("id")
  if (stepErr) throw new Error(`decideDisbursement (step): ${stepErr.message}`)
  if ((stepHit ?? []).length === 0) throw new DisbursementError(409, "not_pending", { status: current.status })

  /** 單頭狀態轉移：只在仍是 pending_approval、仍停在本關時才寫；0 列＝搶輸（單子同時被撤回…）→ 還原關卡、409。 */
  const splitColsDecide = await disbursementsHaveSplitAccount()
  const transitionHeader = async (patch: Record<string, unknown>, label: string): Promise<void> => {
    let headerQ = supabaseAdmin
      .from("disbursements")
      .update(patch)
      .eq("tenant_id", tenantId)
      .eq("id", id)
      .eq("status", "pending_approval")
      .eq("current_step", step.step_order)
      .eq("approval_round", current.approval_round ?? 0)
    // 驗收（TOCTOU）：收款對象釘住（「其他」收款的老闆關判斷依據讀到的 payee_kind）。
    headerQ = pinPayee(headerQ, current, splitColsDecide)
    const { data, error } = await headerQ.select("id")
    if (error) throw new Error(`decideDisbursement (${label}): ${error.message}`)
    if ((data ?? []).length > 0) return
    const { error: revertErr } = await supabaseAdmin
      .from("disbursement_approval_steps")
      .update({
        decision: "pending",
        comment: null,
        acted_at: null,
        acted_by_emp_id: null,
        approver_emp_id: step.approver_emp_id,
        ...("approved_as_boss" in stepPatch ? { approved_as_boss: null } : {}),
      })
      .eq("tenant_id", tenantId)
      .eq("id", step.id)
      .eq("decision", stepPatch.decision as string)
      .eq("acted_by_emp_id", actor.empId as string)
    if (revertErr) logger.warn({ err: revertErr, disbursementId: id }, "decideDisbursement: revert step after lost header transition failed")
    throw new DisbursementError(409, "not_pending")
  }

  const actorName = (await employeeNames(tenantId, [actor.empId])).get(actor.empId) ?? "簽核人"
  const laterSteps = rows.filter((r) => r.round === round && r.step_order > step.step_order).sort((a, b) => a.step_order - b.step_order)
  let notified = 0

  if (action === "reject") {
    const note = appendNote(current.note, `駁回（${actorName}）：${comment?.trim() || "未填理由"}`)
    await transitionHeader({ status: "draft", current_step: null, note, updated_at: actedAt }, "reject header")
    notified = await notifyOwner(tenantId, current, {
      event: "rejected",
      round,
      currentStep: step.step_order,
      actedByEmpId: actor.empId,
      title: `放款單 ${current.disbursement_no} 被駁回`,
      body: `${actorName} 駁回了放款單 ${current.disbursement_no}（收款方 ${current.payee_name}）：${comment?.trim() || "未填理由"}。單子已退回草稿，修改後可重新送簽。`,
    })
    await writeAuditLog({
      tenantId,
      tableName: "disbursements",
      recordId: id,
      action: "UPDATE",
      oldRow: current,
      newRow: { status: "draft", decision: "rejected", round, stepOrder: step.step_order, comment: comment ?? null, byProxy: !isCandidate, bossByPlatformAdmin: standing === "platform_admin", ...hrFallbackAudit },
      actorEmpId: actor.empId,
      context: "POST /disbursements/:id/reject",
    })
    return { status: "draft", currentStep: null, notified, disbursement: (await getDisbursement(tenantId, id))! }
  }

  if (laterSteps.length > 0) {
    const next = laterSteps[0]
    await transitionHeader({ current_step: next.step_order, updated_at: actedAt }, "advance")
    const totalSteps = rows.filter((r) => r.round === round).length
    try {
      notified = await enqueue({
        tenantId,
        employeeIds: await stepRecipients(tenantId, next, requestersOf(current), [...earlier, actor.empId.toLowerCase()], disbursementGateCtx(bossEmpId, rows, next), current.payee_kind),
        type: "approval",
        title: `待簽核：放款單 ${current.disbursement_no}`,
        body: noticeBody(current, next.step_order, totalSteps, next.step_kind),
        payload: basePayload(current, {
          event: "advanced",
          currentStep: next.step_order,
          totalSteps,
          round,
          stepKind: next.step_kind,
          candidateEmpIds: stepCandidates(next),
          actedByEmpId: actor.empId,
        }),
      })
    } catch (err) {
      logger.warn({ err, disbursementId: id }, "decideDisbursement: advance notification failed")
    }
    // 2026-11-17：「其他」收款單進到老闆關但沒有可簽的老闆／平台管理員（HR 不能代簽）→ 通知申請人與 HR 撤回或新增平台管理員。
    if (current.payee_kind === "other") {
      try {
        const gate = bossGateStep(next, disbursementGateCtx(bossEmpId, rows, next))
        if (isBossStep(gate) && !(await bossStepHasEligibleSigner(tenantId, { exclude: requestersOf(current), stepCandidateEmpIds: stepCandidates(next) }))) {
          const seen = new Set<string>()
          const ids = [...requestersOf(current), ...(await loadActiveHrAdminEmpIds(tenantId))].filter((x) => {
            const k = x.toLowerCase()
            if (seen.has(k)) return false
            seen.add(k)
            return true
          })
          await enqueue({
            tenantId,
            employeeIds: ids,
            type: "approval",
            title: `放款單 ${current.disbursement_no} 卡在老闆關`,
            body: OTHER_PAYEE_NO_BOSS_HINT,
            payload: basePayload(current, { event: "other_payee_no_boss", currentStep: next.step_order, totalSteps, round }),
          })
        }
      } catch (err) {
        logger.warn({ err, disbursementId: id }, "decideDisbursement: other payee no-boss notice failed")
      }
    }
    await writeAuditLog({
      tenantId,
      tableName: "disbursements",
      recordId: id,
      action: "UPDATE",
      oldRow: current,
      newRow: { decision: "approved", round, stepOrder: step.step_order, nextStep: next.step_order, comment: comment ?? null, byProxy: !isCandidate, bossByPlatformAdmin: standing === "platform_admin", ...hrFallbackAudit },
      actorEmpId: actor.empId,
      context: "POST /disbursements/:id/approve",
    })
    return { status: "pending_approval", currentStep: next.step_order, notified, disbursement: (await getDisbursement(tenantId, id))! }
  }

  await transitionHeader({ status: "approved", current_step: null, approved_at: actedAt, updated_at: actedAt }, "approve header")
  notified = await notifyOwner(tenantId, current, {
    event: "approved",
    round,
    currentStep: step.step_order,
    actedByEmpId: actor.empId,
    title: `放款單 ${current.disbursement_no} 已核准`,
    body: `${actorName} 完成最後一關簽核，放款單 ${current.disbursement_no}（收款方 ${current.payee_name}，實付 ${moneyText(current)}）已核准，可以付款了。`,
  })
  await writeAuditLog({
    tenantId,
    tableName: "disbursements",
    recordId: id,
    action: "UPDATE",
    oldRow: current,
    newRow: { status: "approved", round, stepOrder: step.step_order, comment: comment ?? null, byProxy: !isCandidate, bossByPlatformAdmin: standing === "platform_admin", ...hrFallbackAudit },
    actorEmpId: actor.empId,
    context: "POST /disbursements/:id/approve",
  })
  return { status: "approved", currentStep: null, notified, disbursement: (await getDisbursement(tenantId, id))! }
}

/** 通知建單人（沒有建單人就通知送簽人）；best-effort。 */
async function notifyOwner(
  tenantId: string,
  d: DisbursementRow,
  opts: { event: string; round: number; currentStep: number; actedByEmpId: string | null; title: string; body: string },
): Promise<number> {
  const targets = uniq([d.created_by_emp_id, d.submitted_by_emp_id ?? null]).filter((id) => id !== opts.actedByEmpId)
  if (targets.length === 0) return 0
  try {
    return await enqueue({
      tenantId,
      employeeIds: targets,
      type: "approval",
      title: opts.title,
      body: opts.body,
      payload: basePayload(d, {
        event: opts.event,
        round: opts.round,
        currentStep: opts.currentStep,
        actedByEmpId: opts.actedByEmpId,
      }),
    })
  } catch (err) {
    logger.warn({ err, disbursementId: d.id }, "notifyOwner failed")
    return 0
  }
}

/* ──────────────────────────────────────────────────────────────────
 * HR：變更簽核人／撤回
 * ────────────────────────────────────────────────────────────────── */

/** HR 把現行關卡換人（候選收斂成這一人），並通知新簽核人。 */
export async function changeDisbursementApprover(
  tenantId: string,
  actor: Actor,
  id: string,
  approverEmpId: string,
): Promise<{ stepOrder: number; previousApproverEmpId: string; notified: number } | null> {
  await assertReady()
  const current = await loadDisbursement(tenantId, id)
  if (!current) return null
  if (current.status !== "pending_approval") throw new DisbursementError(409, "not_pending", { status: current.status })

  // 自己的單（建單人／送簽人／草稿編輯人）不能改派任何關卡（2026-10-27 安全驗收 H2／M1）。
  if (actor.empId && requestersOf(current).some((r) => r.toLowerCase() === actor.empId!.toLowerCase())) {
    throw new DisbursementError(403, "own_request", { message: CHANGE_APPROVER_DENIAL_MESSAGE.own_request })
  }

  const { data: target, error: targetErr } = await supabaseAdmin
    .from("employees")
    .select("id, status, role")
    .eq("tenant_id", tenantId)
    .eq("id", approverEmpId)
    .maybeSingle()
  if (targetErr) throw new Error(`changeDisbursementApprover (target): ${targetErr.message}`)
  if (!target || target.status !== "active") throw new DisbursementError(400, "invalid_approver")

  const rows = await loadSteps(tenantId, [id])
  const step = currentStepOf(current, rows)
  if (!step) throw new DisbursementError(409, "current_step_not_found")

  // 改派授權（H2）：老闆關只有老闆本人或在職 platform_admin 能改派、且只能改派給老闆或在職 platform_admin；
  // 任何關卡都不能改派給建單人／送簽人／草稿編輯人或操作者自己。
  // 老闆 id 一律要帶（非老闆關不准改派給老闆／平台管理員，第二輪 M2）；候選含老闆的關卡視為老闆關（第二輪 H1）。
  const bossEmpId = await loadConfiguredBossEmpId(tenantId)
  const denial = changeApproverDenial({
    step: bossGateStep(step, disbursementGateCtx(bossEmpId, rows, step)),
    actor: { id: actor.empId ?? "", role: actor.role, active: actor.active },
    requester: requestersOf(current),
    target: { id: target.id as string, role: (target as { role?: string | null }).role ?? null },
    bossEmpId,
  })
  if (denial) throw new DisbursementError(CHANGE_APPROVER_DENIAL_STATUS[denial], denial, { message: CHANGE_APPROVER_DENIAL_MESSAGE[denial] })

  // 第三輪安全驗收 S3：改派紀錄是「改派過的 HR 不能 L3 代簽」的依據——先寫稽核（失敗就丟例外、不改派），再改關卡。
  await writeAuditLogStrict({
    tenantId,
    tableName: "disbursements",
    recordId: id,
    action: "UPDATE",
    oldRow: current,
    newRow: { changeApprover: true, round: step.round, stepOrder: step.step_order, previousApproverEmpId: step.approver_emp_id, approverEmpId },
    actorEmpId: actor.empId,
    context: "POST /disbursements/:id/change-approver",
  })
  const { error } = await supabaseAdmin
    .from("disbursement_approval_steps")
    .update({ approver_emp_id: approverEmpId, candidate_emp_ids: [approverEmpId] })
    .eq("tenant_id", tenantId)
    .eq("id", step.id)
  if (error) throw new Error(`changeDisbursementApprover (update): ${error.message}`)

  const totalSteps = rows.filter((r) => r.round === step.round).length
  let notified = 0
  try {
    notified = await enqueue({
      tenantId,
      employeeIds: [approverEmpId],
      type: "approval",
      title: `待簽核：放款單 ${current.disbursement_no}`,
      body: noticeBody(current, step.step_order, totalSteps, step.step_kind),
      payload: basePayload(current, {
        event: "approver_changed",
        currentStep: step.step_order,
        totalSteps,
        round: step.round,
        previousApproverEmpId: step.approver_emp_id,
        actedByEmpId: actor.empId,
      }),
    })
  } catch (err) {
    logger.warn({ err, disbursementId: id }, "changeDisbursementApprover: notification failed")
  }

  return { stepOrder: step.step_order, previousApproverEmpId: step.approver_emp_id, notified }
}

/** HR 撤回送簽：pending_approval → draft（理由必填，追加進備註＋稽核）。 */
export async function withdrawDisbursement(
  tenantId: string,
  actor: Actor,
  id: string,
  reason: string,
): Promise<SerializedDisbursement | null> {
  await assertReady()
  const current = await loadDisbursement(tenantId, id)
  if (!current) return null
  if (current.status !== "pending_approval") throw new DisbursementError(409, "not_pending", { status: current.status })

  const actorName = actor.empId ? ((await employeeNames(tenantId, [actor.empId])).get(actor.empId) ?? "HR") : "HR"
  const nowIso = new Date().toISOString()
  const note = appendNote(current.note, `撤回簽核（${actorName}）：${reason}`)
  // 驗收（2026-11-17）：條件寫入——仍是送簽中、同一輪、讀取後沒被改過（updated_at）才退回草稿；
  // 撤回與核准／付款並發時搶輸 → 0 列 → 409 conflict_retry，不會把已核准／已匯款覆寫成草稿。
  let withdrawQ = supabaseAdmin
    .from("disbursements")
    .update({ status: "draft", current_step: null, note, updated_at: nowIso })
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .eq("status", "pending_approval")
  withdrawQ = current.approval_round == null ? withdrawQ.is("approval_round", null) : withdrawQ.eq("approval_round", current.approval_round)
  withdrawQ = current.updated_at ? withdrawQ.eq("updated_at", current.updated_at) : withdrawQ.is("updated_at", null)
  const { data: withdrawn, error } = await withdrawQ.select("id")
  if (error) throw new Error(`withdrawDisbursement: ${error.message}`)
  if ((withdrawn ?? []).length === 0) {
    throw new DisbursementError(409, "conflict_retry", { hint: "這張放款單剛被核准、付款或修改，撤回未生效；請重新整理後再確認。" })
  }

  await notifyOwner(tenantId, current, {
    event: "withdrawn",
    round: current.approval_round ?? 0,
    currentStep: current.current_step ?? 0,
    actedByEmpId: actor.empId,
    title: `放款單 ${current.disbursement_no} 已撤回簽核`,
    body: `${actorName} 撤回了放款單 ${current.disbursement_no} 的簽核：${reason}。單子已退回草稿。`,
  })
  await writeAuditLog({
    tenantId,
    tableName: "disbursements",
    recordId: id,
    action: "UPDATE",
    oldRow: current,
    newRow: { status: "draft", withdrawn: true, reason, round: current.approval_round ?? 0 },
    actorEmpId: actor.empId,
    context: "POST /disbursements/:id/withdraw",
  })
  return getDisbursement(tenantId, id)
}

/* ──────────────────────────────────────────────────────────────────
 * 待簽核清單
 * ────────────────────────────────────────────────────────────────── */

export type PendingDisbursementApproval = SerializedDisbursement & {
  /** 現在輪到第幾關／共幾關（本輪）。 */
  currentStepOrder: number
  totalSteps: number
  stepKind: string | null
  stepKindLabel: string | null
  candidateEmpIds: string[]
  candidateNames: string[]
  createdByName: string | null
  submittedByName: string | null
  /** 是否輪到「我」簽（HR 全租戶模式才可能 false）。 */
  mine: boolean
  /** 2026-11-17：「其他」收款卡在老闆關且無可簽的老闆／平台管理員（HR 不能代簽）時的提示。 */
  otherPayeeNoBossHint?: string
}

/**
 * 輪到我簽的放款單。`scope='all'`（限 HR／會計）改列全租戶送簽中的單，
 * `mine` 標示哪幾張是真的輪到自己。沒有簽核表（尚未套遷移）時回空陣列。
 */
export async function listPendingDisbursementApprovals(
  tenantId: string,
  actor: Actor,
  opts: { scope?: "mine" | "all" } = {},
): Promise<PendingDisbursementApproval[]> {
  if (!(await disbursementApprovalReady())) return []
  if (!actor.empId) return []
  const { data, error } = await supabaseAdmin
    .from("disbursements")
    .select(await disbursementCols())
    .eq("tenant_id", tenantId)
    .eq("status", "pending_approval")
    .order("submitted_at", { ascending: true, nullsFirst: true })
    .limit(500)
  if (error) throw new Error(`listPendingDisbursementApprovals: ${error.message}`)
  const rows = (data ?? []) as unknown as DisbursementRow[]
  if (rows.length === 0) return []

  const steps = await loadSteps(
    tenantId,
    rows.map((r) => r.id),
  )
  const byDisbursement = new Map<string, DisbursementStepRow[]>()
  for (const s of steps) {
    const arr = byDisbursement.get(s.disbursement_id)
    if (arr) arr.push(s)
    else byDisbursement.set(s.disbursement_id, [s])
  }

  const wantAll = opts.scope === "all"
  const picked: Array<{ row: DisbursementRow; step: DisbursementStepRow; total: number; mine: boolean; stuck?: boolean }> = []
  // L3：HR 看老闆關時，若這張單找不到可簽的老闆／平台管理員，HR 也算「輪到我」（同 decideDisbursement 的判斷）。
  const actorIsHr = isHrRole(actor.role ?? undefined) && actor.active !== false
  let checker: Awaited<ReturnType<typeof bossSignerChecker>> | null = null
  const bossEmpId = rows.length > 0 ? await loadConfiguredBossEmpId(tenantId) : null
  for (const row of rows) {
    const rowSteps = byDisbursement.get(row.id) ?? []
    const rawStep = currentStepOf(row, rowSteps)
    if (!rawStep) continue
    // 候選含老闆的關卡視為老闆關（第二輪 H1）：platform_admin 也看得到、L3 判斷同老闆關。
    const step = bossGateStep(rawStep, disbursementGateCtx(bossEmpId, rowSteps, rawStep))
    const requesters = requestersOf(row)
    const isMineRequest = requesters.some((r) => r.toLowerCase() === actor.empId!.toLowerCase())
    const canAct = canActOnStep(step, { id: actor.empId, role: actor.role, active: actor.active }, requesters, { bossEmpId })
    const signedEarlier = signedEarlierStep(rowSteps, step, actor.empId)
    let mine = canAct && !signedEarlier
    if (!mine && !isMineRequest && step.step_kind === BOSS_STEP_KIND && (canAct || (actorIsHr && !signedEarlier))) {
      // 老闆關：S1 例外（唯一的老闆／平台管理員已簽前面關卡 → 仍輪到他）與 L3（完全沒有老闆／平台管理員 → HR 可代簽）。
      checker ??= await bossSignerChecker(tenantId)
      const state = await bossSignerState(tenantId, { requesters, earlier: earlierSigners(rowSteps, step), stepCandidateEmpIds: stepCandidates(step) }, checker)
      const actorBossish =
        isPlatformAdminRole(actor.role) || isConfiguredBoss(bossEmpId, actor.empId) || (isBossStep(rawStep) && isStepCandidate(rawStep, actor.empId))
      // 2026-11-17：「其他」收款單的老闆關不准 HR 代簽（L3）→ 不列為 HR「輪到我」。
      mine = canAct ? actorBossish && !state.fresh && state.any : !state.any && row.payee_kind !== "other"
    }
    // 2026-11-17：「其他」收款單卡在老闆關、又沒有可簽的老闆／平台管理員 → HR 不能代簽，提示撤回或新增平台管理員。
    let stuck = false
    if (row.payee_kind === "other" && step.step_kind === BOSS_STEP_KIND && actorIsHr && wantAll) {
      checker ??= await bossSignerChecker(tenantId)
      const state = await bossSignerState(tenantId, { requesters, earlier: earlierSigners(rowSteps, step), stepCandidateEmpIds: stepCandidates(step) }, checker)
      stuck = !state.any
    }
    if (!mine && !wantAll) continue
    picked.push({ row, step, total: rowSteps.filter((s) => s.round === step.round).length, mine, stuck })
  }
  if (picked.length === 0) return []

  const serialized = await serializeMany(
    tenantId,
    picked.map((p) => p.row),
  )
  const byId = new Map(serialized.map((s) => [s.id, s]))
  // 第六輪：登錄廠商零分攤單標示「已確認為非期款支出」（核准畫面）。
  const zeroAllocVendorIds = serialized.filter((s) => s.payeeKind === "vendor" && s.allocations.length === 0).map((s) => s.id)
  if (zeroAllocVendorIds.length > 0) {
    const confirmed = await nonInstallmentConfirmedIds(tenantId, zeroAllocVendorIds)
    for (const id of zeroAllocVendorIds) byId.set(id, { ...byId.get(id)!, nonInstallmentConfirmed: confirmed.has(id) })
  }
  // 第八輪：「其他」收款名稱與名冊廠商相近 → 核准畫面醒目標示（已由誰說明／開單後才相近未說明）。
  const similarWarnings = await payeeSimilarWarnings(tenantId, picked.map((p) => p.row))
  for (const [id, warning] of similarWarnings) if (byId.has(id)) byId.set(id, { ...byId.get(id)!, payeeSimilarWarning: warning })
  const names = await employeeNames(
    tenantId,
    picked.flatMap((p) => [p.row.created_by_emp_id, p.row.submitted_by_emp_id ?? null, ...stepCandidates(p.step)]),
  )
  return picked
    .map((p) => {
      const base = byId.get(p.row.id)
      if (!base) return null
      const candidates = stepCandidates(p.step)
      return {
        ...base,
        currentStepOrder: p.step.step_order,
        totalSteps: p.total,
        stepKind: p.step.step_kind,
        stepKindLabel: p.step.step_kind ? (STEP_KIND_LABEL[p.step.step_kind] ?? null) : null,
        candidateEmpIds: candidates,
        candidateNames: candidates.map((id) => names.get(id)).filter((n): n is string => !!n),
        createdByName: p.row.created_by_emp_id ? (names.get(p.row.created_by_emp_id) ?? null) : null,
        submittedByName: p.row.submitted_by_emp_id ? (names.get(p.row.submitted_by_emp_id) ?? null) : null,
        mine: p.mine,
        ...(p.stuck ? { otherPayeeNoBossHint: OTHER_PAYEE_NO_BOSS_HINT } : {}),
      }
    })
    .filter((v): v is PendingDisbursementApproval => v !== null)
}
