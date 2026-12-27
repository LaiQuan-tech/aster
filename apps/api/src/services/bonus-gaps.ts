import {
  computeBonusRun,
  paidBeforeKey,
  projectBonusBasisOf,
  type BonusBasis,
  type BonusItemCalc,
  type BonusProjectInput,
} from "./bonus-run.js"
import { billingNetKey, runQuarterOf, type BillingDateRow, type BillingShareRow, type RunBillingCandidate } from "./billing-bonus.js"
import { effectiveBillingAmount } from "./project-money.js"

/**
 * 「本季獎金待補」清單（純函式，不碰 IO）——獎金會被默默跳過或可能發錯的專案，列出來請人資處理。
 *
 * **只提示，不改任何金額**。該不該發一律直接跑計算程式（computeBonusRun／splitRunBillingItems 的輸出），
 * 不另抄條件：封存已結清、被新階段取代而沒有尾款的，計算程式不列，這裡也就不會出現。
 *
 *   a no_members        已入帳但專案沒有成員
 *   b no_rate／no_contract  已入帳但沒設獎金比例（獎金池）／合約金額 → 計算程式的 skipped
 *   c pct_under／pct_over   趴數合計不是 100
 *   d inactive_member   成員已離職或停用，本批仍會發給他
 *   e billing_*         每期款已入帳，但沒分給人／沒填發獎金日／沒設獎金
 *   f dual_source       同一案比例制與每期款都有錢，可能重複發
 *   g partial_receipt   每期款只收到部分款項，獎金卻會發整筆
 */
export const BONUS_GAP_KINDS = [
  "no_members", "no_rate", "no_contract", "pct_under", "pct_over", "inactive_member",
  "billing_no_people", "billing_no_date", "billing_not_set", "dual_source", "partial_receipt",
] as const
export type BonusGapKind = (typeof BONUS_GAP_KINDS)[number]

/** 要去專案頁哪一欄補（前端換成錨點）。 */
export type BonusGapTarget = "members" | "rate" | "contract" | "stages"

export type BonusGap = {
  kind: BonusGapKind
  projectId: string
  code: string | null
  name: string | null
  target: BonusGapTarget
  text: string
}

export type GapBillingRow = {
  id: string
  projectId: string
  installmentNo: number | null
  kind: string | null
  receivedOn: string | null
  receivedAmount: number | null
  billedOn: string | null
  billedAmount: number | null
  overrideAmount: number | null
  calculatedAmount: number | null
}

export type BonusGapInput = {
  /** 本季季末：看「到這天為止」的入帳。 */
  rangeEnd: string
  /** 未刪除專案，含沒有成員的（loadInputs includeMemberless）。 */
  projects: readonly BonusProjectInput[]
  meta: ReadonlyMap<string, { code: string | null; name: string | null }>
  /** 預留號（還不是案子）。 */
  reservedIds: ReadonlySet<string>
  /** (projectId:employeeId) → 比例制已發。 */
  paidBefore: ReadonlyMap<string, number>
  /** 未刪除的期款。 */
  billings: readonly GapBillingRow[]
  shares: readonly BillingShareRow[]
  /** 期別 id（小寫）→ 每期款設定。 */
  dates: ReadonlyMap<string, BillingDateRow>
  /** （期別、員工）→ 每期款已發淨額。 */
  billingNetPaid: ReadonlyMap<string, number>
  /** 專案 → 每期款已發淨額合計。 */
  billingPaidByProject: ReadonlyMap<string, number>
  /** 本批會帶入的每期款（計算程式的輸出）。 */
  candidates: readonly RunBillingCandidate[]
  employees: ReadonlyMap<string, { name: string | null; active: boolean }>
}

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`
const pctText = (n: number) => `${Math.round(n * 10000) / 10000}%`
const id = (s: string) => s.toLowerCase()

function addTo<K>(map: Map<K, number>, key: K, n: number): void {
  map.set(key, (map.get(key) ?? 0) + n)
}

/** 沒有成員的案：假想有一個 100% 的人，問計算程式「有人的話會不會發」。已發過的（成員後來被移除）一併抵掉。 */
function memberlessOutcome(p: BonusProjectInput, paid: number): { due: boolean; skipped: boolean } {
  const who = "unassigned"
  const stage = p.replacedStage
  const probe: BonusProjectInput = {
    ...p,
    members: [{ employeeId: who, roleInProject: null, sharePct: 100, shareAmount: null }],
    ...(stage
      ? { replacedStage: { ...stage, paidAtArchive: new Map([[who, [...stage.paidAtArchive.values()].reduce((s, v) => s + v, 0)]]) } }
      : {}),
  }
  const calc = computeBonusRun([probe], new Map([[paidBeforeKey(p.projectId, who), paid]]))
  const skipped = calc.totals.skipped.length > 0
  // 固定金額制沒有人就沒有金額可算：未封存且已入帳就請人確認。
  const fixedActive = p.shareMode !== "pool_pct" && !p.archived && !stage
  return { due: skipped || fixedActive || calc.totals.amount > 0, skipped }
}

/** 計算程式說「缺條件」時，實際要補哪一欄：比例制只要設比例就能算，不必有合約。 */
function missingSetting(p: BonusProjectInput): "no_rate" | "no_contract" {
  const basis: BonusBasis = projectBonusBasisOf(p).basis
  if (basis === "legacy_pool" && !(p.bonusPool !== null && p.bonusPool > 0)) return "no_rate"
  return "no_contract"
}

export function bonusGapsOf(input: BonusGapInput): BonusGap[] {
  const gaps: BonusGap[] = []
  const projects = input.projects.filter((p) => !input.reservedIds.has(p.projectId))
  const projectOf = new Map(projects.map((p) => [id(p.projectId), p]))
  const push = (kind: BonusGapKind, projectId: string, target: BonusGapTarget, text: string) => {
    const m = input.meta.get(projectId)
    gaps.push({ kind, projectId, code: m?.code ?? null, name: m?.name ?? null, target, text })
  }

  const calc = computeBonusRun([...projects], input.paidBefore)
  const itemsBy = new Map<string, BonusItemCalc[]>()
  for (const i of calc.items) itemsBy.set(i.projectId, [...(itemsBy.get(i.projectId) ?? []), i])
  const skipped = new Set(calc.totals.skipped.map((s) => s.projectId))

  const ratePaid = new Map<string, number>()
  for (const [key, amount] of input.paidBefore) addTo(ratePaid, id(key.split(":")[0]), amount)
  const sharesByBilling = new Map<string, BillingShareRow[]>()
  /** 有在用每期款發獎金的案。 */
  const usesBilling = new Set<string>()
  for (const s of input.shares) {
    if (!(s.amount > 0)) continue
    sharesByBilling.set(id(s.billingId), [...(sharesByBilling.get(id(s.billingId)) ?? []), s])
    usesBilling.add(id(s.projectId))
  }
  for (const d of input.dates.values()) if ((d.bonusAmount ?? 0) > 0) usesBilling.add(id(d.projectId))

  // a、b、c：比例制
  for (const p of projects) {
    if (!(p.receivedTotal > 0)) continue
    const perBilling = usesBilling.has(id(p.projectId))
    let lacksSetting = skipped.has(p.projectId)
    if (p.members.length === 0) {
      if (perBilling) continue
      const probe = memberlessOutcome(p, ratePaid.get(id(p.projectId)) ?? 0)
      if (!probe.due) continue
      push("no_members", p.projectId, "members", "已入帳，但專案沒有成員，獎金不會發給任何人")
      lacksSetting = probe.skipped
    }
    if (lacksSetting) {
      // 改用每期款發的案不需要比例；提醒他補比例反而會重複發。
      if (perBilling) continue
      if (missingSetting(p) === "no_rate") push("no_rate", p.projectId, "rate", "已入帳，但沒設獎金比例，不會結算獎金")
      else push("no_contract", p.projectId, "contract", "已入帳，但沒有合約金額，不會結算獎金")
      continue
    }
    if (p.shareMode !== "pool_pct" || !itemsBy.has(p.projectId) || !((projectBonusBasisOf(p).pool ?? 0) > 0)) continue
    const total = Math.round(p.members.reduce((s, m) => s + (m.sharePct ?? 0), 0) * 10000) / 10000
    if (total === 0 && perBilling) continue
    if (total < 100) push("pct_under", p.projectId, "members", `成員分潤合計 ${pctText(total)}，還有 ${pctText(100 - total)} 沒分配`)
    if (total > 100) push("pct_over", p.projectId, "members", `成員分潤合計 ${pctText(total)}，超過 100%，會多發`)
  }

  // d：本批會發給已離職／停用的人
  const duePerMember = new Map<string, { projectId: string; employeeId: string; amount: number }>()
  const addDue = (projectId: string, employeeId: string, amount: number) => {
    const key = `${id(projectId)}:${id(employeeId)}`
    const cur = duePerMember.get(key) ?? { projectId, employeeId, amount: 0 }
    cur.amount += amount
    duePerMember.set(key, cur)
  }
  const live = (projectId: string) => !input.reservedIds.has(projectId)
  const candidates = input.candidates.filter((c) => live(c.projectId))
  for (const i of calc.items) addDue(i.projectId, i.employeeId, i.amount)
  for (const c of candidates) addDue(c.projectId, c.employeeId, c.amount)
  for (const d of duePerMember.values()) {
    const e = input.employees.get(id(d.employeeId))
    if (!(d.amount > 0) || !e || e.active) continue
    push("inactive_member", d.projectId, "members", `${e.name ?? "成員"}已離職或停用，本季仍會發 ${money(d.amount)} 給他`)
  }

  // e：每期款已入帳但設定不完整
  const billingOf = new Map(input.billings.map((b) => [id(b.id), b]))
  for (const b of input.billings) {
    const p = projectOf.get(id(b.projectId))
    if (!p || b.kind === "guild_advance" || b.receivedOn === null || b.receivedOn > input.rangeEnd) continue
    const no = b.installmentNo === null ? "這一期" : `第 ${b.installmentNo} 期`
    const d = input.dates.get(id(b.id))
    const people = sharesByBilling.get(id(b.id)) ?? []
    if (people.length > 0) {
      const unpaid = people.some((s) => Math.round((input.billingNetPaid.get(billingNetKey(s.billingId, s.employeeId)) ?? 0) * 100) === 0)
      if (unpaid && !d?.bonusPaidOn) push("billing_no_date", b.projectId, "stages", `${no}已入帳，沒填發獎金日，不會列入任何一季`)
      continue
    }
    if ((d?.bonusAmount ?? 0) > 0 || (d?.bonusPaidOn && d.bonusAmount === null)) {
      push("billing_no_people", b.projectId, "stages", `${no}已入帳，獎金還沒分給人${d?.bonusPaidOn ? "" : "，也沒填發獎金日"}`)
      continue
    }
    // 整期都沒設：只提醒未封存、而且沒有走比例制的每期款案（比例制會涵蓋那一期；填 0 代表不發）。
    if (d?.bonusAmount === 0 || p.archived || p.replacedStage || !usesBilling.has(id(p.projectId))) continue
    const byRate = (itemsBy.get(p.projectId) ?? []).some((i) => (i.sharePct ?? 0) > 0 || (i.shareAmount ?? 0) > 0)
    if (!byRate) push("billing_not_set", b.projectId, "stages", `${no}已入帳，還沒設本期獎金`)
  }

  // f：兩種來源都有錢，且本批還會再發
  const billingDue = new Map<string, number>()
  for (const c of candidates) addTo(billingDue, id(c.projectId), c.amount)
  const rateDue = new Map<string, number>()
  for (const i of calc.items) addTo(rateDue, id(i.projectId), i.amount)
  const billingPaid = new Map([...input.billingPaidByProject].map(([k, v]) => [id(k), v]))
  for (const p of projects) {
    const key = id(p.projectId)
    const rate = (ratePaid.get(key) ?? 0) + (rateDue.get(key) ?? 0)
    const billing = (billingPaid.get(key) ?? 0) + (billingDue.get(key) ?? 0)
    if (!(rate > 0 && billing > 0 && (rateDue.get(key) ?? 0) + (billingDue.get(key) ?? 0) > 0)) continue
    push("dual_source", p.projectId, "stages", `比例制 ${money(rate)}、每期款 ${money(billing)} 兩邊都有（含已發），請確認沒有重複`)
  }

  // g：只收到部分款項卻會發整筆
  const dueByBilling = new Map<string, number>()
  for (const c of candidates) addTo(dueByBilling, id(c.billingId), c.amount)
  for (const [billingId, due] of dueByBilling) {
    const b = billingOf.get(billingId)
    if (!b || b.receivedAmount === null) continue
    const full = effectiveBillingAmount({ billed_on: b.billedOn, billed_amount: b.billedAmount, override_amount: b.overrideAmount, calculated_amount: b.calculatedAmount })
    if (full === null || Math.round(b.receivedAmount) >= Math.round(full)) continue
    const no = b.installmentNo === null ? "這一期" : `第 ${b.installmentNo} 期`
    push("partial_receipt", b.projectId, "stages", `${no}應收 ${money(full)}、只收到 ${money(b.receivedAmount)}，獎金仍會發整筆 ${money(due)}`)
  }

  const rank = (k: BonusGapKind) => BONUS_GAP_KINDS.indexOf(k)
  return gaps.sort((a, b) => rank(a.kind) - rank(b.kind) || (a.code ?? "").localeCompare(b.code ?? "") || a.projectId.localeCompare(b.projectId) || a.text.localeCompare(b.text))
}

/* ── 本季還沒結算／基準日之後的入帳 ───────────────────────────── */

export type GapRun = { id: string; label: string; asOf: string; status: string; kind: string; reversed: boolean }
type Receipt = { projectId: string; receivedOn: string }

/** 該季有入帳、但沒有任何（未被沖銷的）批次涵蓋到該季 → 還沒結算。比例制是累計制，較晚的批次會涵蓋較早的季。 */
export function unsettledQuartersOf(
  quarters: ReadonlyArray<{ label: string; start: string; end: string }>,
  runs: readonly GapRun[],
  receipts: readonly Receipt[],
  today: string,
): Array<{ label: string; asOf: string; receiptCount: number }> {
  const covered = runs.filter((r) => r.kind === "regular" && !r.reversed).map((r) => runQuarterOf(r).end)
  return quarters.flatMap((q) => {
    if (covered.some((end) => end >= q.end)) return []
    const receiptCount = receipts.filter((r) => r.receivedOn >= q.start && r.receivedOn <= q.end).length
    return receiptCount > 0 ? [{ label: q.label, asOf: today < q.end ? today : q.end, receiptCount }] : []
  })
}

/** 還沒發放的批次：基準日早於季末時，之後到季末的入帳不會進比例制。 */
export function receiptsAfterAsOf(runs: readonly GapRun[], receipts: readonly Receipt[]): Array<{ runId: string; label: string; asOf: string; count: number }> {
  return runs.flatMap((r) => {
    if (r.kind !== "regular" || r.status === "paid") return []
    const { end } = runQuarterOf(r)
    const count = receipts.filter((x) => x.receivedOn > r.asOf && x.receivedOn <= end).length
    return count > 0 ? [{ runId: r.id, label: r.label, asOf: r.asOf, count }] : []
  })
}
