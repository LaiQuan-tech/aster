import { supabaseAdmin } from "../lib/supabase.js"
import { isActiveStatus } from "../lib/actor-status.js"
import { chunk, selectAllPages } from "../lib/select-all-pages.js"
import {
  billingBonusQuarterReady,
  BONUS_DATES_TABLE,
  loadAllBillingNetPaidByProject,
  loadAllBillingShares,
  loadRunBillingCandidates,
  quarterRange,
  runQuarterOf,
  type BillingDateRow,
} from "./billing-bonus.js"
import { bonusGapsOf, receiptsAfterAsOf, unsettledQuartersOf, type BonusGap, type GapBillingRow, type GapRun } from "./bonus-gaps.js"
import { defaultRunLabel } from "./bonus-run.js"
import { listRuns, loadInputs, loadPaidBefore, num, tenantToday } from "./bonus-run-store.js"

export type BonusGapsResult = {
  quarter: { label: string; start: string; end: string }
  gaps: BonusGap[]
  /** 已有入帳但還沒建批次的季（本季、上一季）。 */
  unsettled: Array<{ label: string; asOf: string; receiptCount: number }>
  /** 未發放批次的基準日之後、季末以前的入帳筆數。 */
  afterAsOf: Array<{ runId: string; label: string; asOf: string; count: number }>
}

const labelOf = (year: number, quarter: number) => `${year}-Q${quarter}`

/** 未刪除的期款（全租戶，分頁）。 */
async function loadGapBillings(tenantId: string): Promise<GapBillingRow[]> {
  type Row = {
    id: string; project_id: string; installment_no: number | null; kind: string | null; received_on: string | null; received_amount: string | number | null
    billed_on: string | null; billed_amount: string | number | null; override_amount: string | number | null; calculated_amount: string | number | null
  }
  const rows = await selectAllPages<Row>(
    (from, to) =>
      supabaseAdmin
        .from("project_billings")
        .select("id, project_id, installment_no, kind, received_on, received_amount, billed_on, billed_amount, override_amount, calculated_amount")
        .eq("tenant_id", tenantId)
        .is("deleted_at", null)
        .not("received_on", "is", null)
        .order("id", { ascending: true })
        .range(from, to),
    "bonus-gaps billings",
  )
  return rows.map((r) => ({
    id: r.id,
    projectId: r.project_id,
    installmentNo: r.installment_no,
    kind: r.kind,
    receivedOn: r.received_on,
    receivedAmount: num(r.received_amount),
    billedOn: r.billed_on,
    billedAmount: num(r.billed_amount),
    overrideAmount: num(r.override_amount),
    calculatedAmount: num(r.calculated_amount),
  }))
}

async function loadBonusDates(tenantId: string): Promise<Map<string, BillingDateRow>> {
  if (!(await billingBonusQuarterReady())) return new Map()
  type Row = { billing_id: string; project_id: string; bonus_paid_on: string | null; bonus_amount: string | number | null }
  const rows = await selectAllPages<Row>(
    (from, to) =>
      supabaseAdmin
        .from(BONUS_DATES_TABLE)
        .select("billing_id, project_id, bonus_paid_on, bonus_amount")
        .eq("tenant_id", tenantId)
        .order("billing_id", { ascending: true })
        .range(from, to),
    "bonus-gaps dates",
  )
  return new Map(
    rows.map((d) => [
      d.billing_id.toLowerCase(),
      { billingId: d.billing_id, projectId: d.project_id, bonusPaidOn: d.bonus_paid_on, bonusAmount: num(d.bonus_amount), formulaNote: null },
    ]),
  )
}

async function loadReservedIds(tenantId: string): Promise<Set<string>> {
  const rows = await selectAllPages<{ id: string }>(
    (from, to) =>
      supabaseAdmin.from("projects").select("id").eq("tenant_id", tenantId).not("reserved_at", "is", null).order("id", { ascending: true }).range(from, to),
    "bonus-gaps reserved",
  )
  return new Set(rows.map((r) => r.id))
}

async function loadEmployees(tenantId: string, ids: string[], today: string): Promise<Map<string, { name: string | null; active: boolean }>> {
  const out = new Map<string, { name: string | null; active: boolean }>()
  for (const part of chunk([...new Set(ids)])) {
    const { data, error } = await supabaseAdmin.from("employees").select("id, name, status, terminated_at").eq("tenant_id", tenantId).in("id", part)
    if (error) throw new Error(`bonus-gaps employees: ${error.message}`)
    for (const e of (data ?? []) as Array<{ id: string; name: string | null; status: string | null; terminated_at: string | null }>) {
      // 同前端 lib/employee-status.ts：狀態非在職，或離職日已過。
      const left = !!e.terminated_at && e.terminated_at.slice(0, 10) < today
      out.set(e.id.toLowerCase(), { name: e.name, active: isActiveStatus(e.status) && !left })
    }
  }
  return out
}

/**
 * 某一季的獎金待補清單。`runId` 指定批次時看該批次的季；查無批次 → null。
 * 已發放、沖銷的批次已定案，不再列待補。唯讀，不寫任何資料、不發通知。
 */
export async function loadBonusGaps(tenantId: string, runId: string | null): Promise<BonusGapsResult | null> {
  const [today, allRuns] = await Promise.all([tenantToday(tenantId), listRuns(tenantId)])
  const run = runId ? (allRuns.find((r) => r.id.toLowerCase() === runId.toLowerCase()) ?? null) : null
  if (runId && !run) return null
  const q = runQuarterOf(run ?? { label: defaultRunLabel(today), asOf: today })
  const quarter = { label: labelOf(q.year, q.quarter), start: q.start, end: q.end }
  if (run && (run.status === "paid" || run.kind === "reversal")) return { quarter, gaps: [], unsettled: [], afterAsOf: [] }

  const [inputs, paidBefore, billings, shares, dates, netPaidByProject, billing, reservedIds] = await Promise.all([
    loadInputs(tenantId, quarter.end, { includeMemberless: true }),
    loadPaidBefore(tenantId),
    loadGapBillings(tenantId),
    loadAllBillingShares(tenantId),
    loadBonusDates(tenantId),
    loadAllBillingNetPaidByProject(tenantId),
    loadRunBillingCandidates(tenantId, { label: quarter.label, asOf: quarter.end }),
    loadReservedIds(tenantId),
  ])
  const employees = await loadEmployees(
    tenantId,
    [...inputs.projects.flatMap((p) => p.members.map((m) => m.employeeId)), ...billing.items.map((c) => c.employeeId)],
    today,
  )
  const gaps = bonusGapsOf({
    rangeEnd: quarter.end,
    projects: inputs.projects,
    meta: inputs.projectMeta,
    reservedIds,
    paidBefore,
    billings,
    shares,
    dates,
    billingNetPaid: new Map([...netPaidByProject.values()].flatMap((m) => [...m])),
    billingPaidByProject: new Map([...netPaidByProject].map(([pid, m]) => [pid, [...m.values()].reduce((s, v) => s + v, 0)])),
    candidates: billing.items,
    employees,
  })

  const live = new Set(inputs.projects.filter((p) => !reservedIds.has(p.projectId)).map((p) => p.projectId))
  const receipts = billings.filter((b) => b.receivedOn && (b.receivedAmount ?? 0) > 0 && live.has(b.projectId)).map((b) => ({ projectId: b.projectId, receivedOn: b.receivedOn as string }))
  // 比例制：有人分到趴數（或固定金額）的案。
  const byRate = new Set(inputs.projects.filter((p) => p.members.some((m) => (m.sharePct ?? 0) > 0 || (m.shareAmount ?? 0) > 0)).map((p) => p.projectId))
  const runs: GapRun[] = allRuns.map((r) => ({
    id: r.id, label: r.label, asOf: r.asOf, status: r.status, kind: r.kind,
    reversed: r.reversedByStatus === "paid",
  }))
  const prev = q.quarter === 1 ? { year: q.year - 1, quarter: 4 } : { year: q.year, quarter: q.quarter - 1 }
  return {
    quarter,
    gaps,
    unsettled: run
      ? []
      : unsettledQuartersOf([quarter, { label: labelOf(prev.year, prev.quarter), ...quarterRange(prev.year, prev.quarter) }], runs, receipts, today),
    afterAsOf: receiptsAfterAsOf(run ? runs.filter((r) => r.id === run.id) : runs, receipts.filter((r) => byRate.has(r.projectId))),
  }
}
