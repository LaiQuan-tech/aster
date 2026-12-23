/**
 * 法定假別超額的自動處理（2026-12-24，12/10 會議決議）。
 *
 *   • 家庭照顧假一年超過 7 日、婚假／喪假／產檢假／陪產假超過該次事件的法定日數 → 超過的部分改以**事假**計（不給薪）。
 *   • 事假（含家庭照顧假、以及其他假別轉過來的）一年超過 14 日 → 不自動核准：提示改特休，主管要明確同意才放行。
 *   • 生理假超過 3 日併入病假在 services/menstrual-leave.ts；病假超過 30 日只影響給薪（services/leave-pay-context.ts）。
 *
 * 假單維持一張，拆出去的逐日時數記在 leave_requests.statutory_split；月結（settlement）照它把那幾小時記成事假，
 * 餘額也分開記（原假別只扣額度內、超過的扣事假桶），退回時用 reverseStatutorySplit 沖回（冪等）。
 *
 * 只在原假別**沒有 HR 自設額度**時處理；HR 有設額度 → 照 leave-balance-cap 擋。migration 0150 還沒套 → 不拆（記 warn）。
 * 送單只算給員工看並要求確認；真正的拆分在最終核准時由後端以「已核准的其他假單」重算。以前核准的單不會回頭改。
 *
 * 事件型假別：填了事件日期（登記、往生、預產／分娩）的，只有同一天的算同一次事件；沒填的以請假日相近判斷
 *（@hr/rules EVENT_LOOKBACK_DAYS）。額度依請假日選版，切點前已請完舊額度的不補（婚假 2026-10-01、陪產假 2027-01-01）。
 */
import {
  EVENT_LOOKBACK_DAYS,
  deductRateText,
  overLimitHoursByDate,
  partTimeFactor,
  resolveLeaveHourlyBase,
  splitsToPersonal,
  statutoryCapHours,
  statutoryLeaveAvailable,
  statutoryLeaveDef,
  statutoryLeaveKindOf,
  type StatutoryLeaveKind,
} from "@hr/rules"
import { formatLeaveDuration } from "../lib/leave-duration.js"
import { logger } from "../lib/logger.js"
import { isMissingColumnError } from "../lib/schema-compat.js"
import { fetchAllPages } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { diffDaysKey, localDateKey } from "../lib/tz.js"
import { loadDailyRegularHours } from "./daily-regular-hours.js"
import { bucketHasQuota, type LeaveBalanceInsufficient } from "./leave-balance-cap.js"
import { spreadLeaveHours } from "./leave-hours-by-date.js"
import { resolveBalanceBucket } from "./ledger.js"
import { leaveRequestsHaveStatutorySplit, parseStatutorySplit, type StatutorySplitRecord } from "./statutory-split-record.js"
import { adjustBucketUsed, debitQuotaBucketChecked, insertLedgerBucket } from "./menstrual-leave.js"

export const STATUTORY_SPLIT_CONFIRM_REQUIRED = "statutory_split_confirm_required"
export const PERSONAL_OVER_LIMIT_CONSENT_REQUIRED = "personal_over_limit_consent_required"
export const LEAVE_TYPE_NOT_EFFECTIVE = "leave_type_not_effective"

const round2 = (n: number) => Math.round(n * 100) / 100
const EPS = 0.001

export interface SplitTarget {
  tenantId: string
  employeeId: string
  leaveTypeId: string
  startAt: string
  endAt: string
  hours: unknown
  segments?: unknown
  /** 事件日期 YYYY-MM-DD（結婚登記、往生、預產／分娩）。 */
  eventDate?: string | null
  requestId?: string
}

export interface StatutoryPlan {
  kind: StatutoryLeaveKind
  typeName: string
  hoursPerDay: number
  totalHours: number
  /** 超過法定額度、改以事假計；沒有 → null。 */
  split: { personalTypeId: string; personalName: string; entries: Array<{ date: string; hours: number }>; hours: number; capHours: number } | null
  /** 事假（含家庭照顧假）該年合計超過 14 日的時數；沒有 → null。 */
  personalOver: { year: string; hours: number; capHours: number } | null
}

interface TypeRow {
  id: string
  code: string
  name: string
  kind: StatutoryLeaveKind | null
}

interface HistoryRow {
  id: string
  leave_type_id: string
  status: string
  hours: string | number | null
  start_at: string
  end_at: string
  segments?: unknown
  statutory_split?: unknown
  statutory_event_date?: string | null
}

async function loadTypes(tenantId: string): Promise<TypeRow[]> {
  const { data, error } = await supabaseAdmin.from("leave_types").select("id, code, name").eq("tenant_id", tenantId)
  if (error) throw new Error(`statutory split leave_types: ${error.message}`)
  return ((data ?? []) as Array<{ id: string; code: string; name: string }>).map((t) => ({ ...t, kind: statutoryLeaveKindOf(t) }))
}

async function loadPartTimeFactor(tenantId: string, employeeId: string): Promise<number> {
  const { data, error } = await supabaseAdmin
    .from("salary_structures")
    .select("agreed_hours_per_week")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .limit(1)
  if (error) {
    if (isMissingColumnError(error)) return 1
    throw new Error(`statutory split agreed hours: ${error.message}`)
  }
  return partTimeFactor(Number((data as Array<{ agreed_hours_per_week: unknown }> | null)?.[0]?.agreed_hours_per_week ?? 0))
}

/** 這張單要不要拆、事假會不會超過 14 日。不是相關假別、或原假別有 HR 自設額度 → null。 */
export async function planStatutoryLeave(
  t: SplitTarget,
  opts: { statuses: Array<"approved" | "pending"> },
): Promise<StatutoryPlan | null> {
  const types = await loadTypes(t.tenantId)
  const type = types.find((x) => x.id === t.leaveTypeId)
  const kind = type?.kind ?? null
  if (!type || !kind || (kind !== "personal" && !splitsToPersonal(kind))) return null
  if (!(await leaveRequestsHaveStatutorySplit())) {
    logger.warn({ tenantId: t.tenantId }, "statutory split skipped: migration 0150 尚未套用")
    return null
  }

  const [tz, dayHours, factor] = await Promise.all([
    getTenantTimezone(t.tenantId),
    loadDailyRegularHours(t.tenantId),
    loadPartTimeFactor(t.tenantId, t.employeeId),
  ])
  const hpd = dayHours > 0 ? dayHours : 8
  const startKey = localDateKey(t.startAt, tz)
  if (bucketHasQuota(await resolveBalanceBucket(supabaseAdmin, t.tenantId, t.employeeId, t.leaveTypeId, startKey))) return null

  const mine = spreadLeaveHours({ hours: (t.hours as string | number | null) ?? null, start_at: t.startAt, end_at: t.endAt, segments: t.segments }, tz, hpd)
  if (mine.size === 0) return null

  // 其他假單：同一種假、事假與家庭照顧假（14 日合計）。
  const personalType = types.find((x) => x.kind === "personal") ?? null
  const relevant = types.filter((x) => x.kind === kind || x.kind === "personal" || splitsToPersonal(x.kind))
  const history = await loadHistory(t, relevant.map((x) => x.id), opts.statuses, startKey, localDateKey(t.endAt, tz))
  const kindById = new Map(types.map((x) => [x.id, x.kind]))

  let split: StatutoryPlan["split"] = null
  if (splitsToPersonal(kind) && personalType) {
    const used = new Map<string, number>()
    for (const r of history) {
      if (kindById.get(r.leave_type_id) !== kind || !sameEvent(kind, t.eventDate ?? null, startKey, r, tz)) continue
      for (const [d, h] of withinByDate(r)) add(used, d, h)
    }
    if (kind === "family_care") {
      for (const year of yearsOf(mine)) add(used, `${year}-01-01`, await bookedExtra([t.leaveTypeId], year, sumYear(history, (r) => (kindById.get(r.leave_type_id) === kind ? withinByDate(r) : null), year)))
    }
    const over = overLimitHoursByDate({ kind, mine, used, hoursPerDay: hpd, factor })
    if (over.size > 0) {
      const entries = [...over].map(([date, hours]) => ({ date, hours }))
      split = {
        personalTypeId: personalType.id,
        personalName: personalType.name,
        entries,
        hours: round2(entries.reduce((s, e) => s + e.hours, 0)),
        capHours: statutoryCapHours(kind, startKey, hpd, factor),
      }
    }
  }

  return {
    kind,
    typeName: type.name,
    hoursPerDay: hpd,
    totalHours: round2([...mine.values()].reduce((a, b) => a + b, 0)),
    split,
    personalOver: await personalOverOf(),
  }

  /** 額度內（沒被拆去事假）的逐日時數。 */
  function withinByDate(r: HistoryRow): Map<string, number> {
    const over = overByDate(r)
    const out = new Map<string, number>()
    for (const [d, h] of spreadLeaveHours(r, tz, hpd)) add(out, d, h - (over.get(d) ?? 0))
    return out
  }

  /** 餘額桶的已請比假單合計多的部分（HR 手動登記的已請、匯入的舊資料）；與畫面上的「已請」同一個數字。 */
  async function bookedExtra(typeIds: string[], year: string, approvedHours: number): Promise<number> {
    let booked = 0
    for (const id of typeIds) booked += (await resolveBalanceBucket(supabaseAdmin, t.tenantId, t.employeeId, id, `${year}-12-31`))?.used ?? 0
    return Math.max(0, round2(booked - approvedHours))
  }

  /** 事假合計：事假＋家庭照顧假全部時數＋其他假別轉成事假的時數；事假有 HR 自設額度 → 以 HR 為準，不看 14 日。 */
  async function personalOverOf(): Promise<StatutoryPlan["personalOver"]> {
    const toPersonal = new Map<string, number>()
    if (kind === "personal" || kind === "family_care") for (const [d, h] of mine) add(toPersonal, d, h)
    else for (const e of split?.entries ?? []) add(toPersonal, e.date, e.hours)
    if (toPersonal.size === 0) return null
    if (personalType && bucketHasQuota(await resolveBalanceBucket(supabaseAdmin, t.tenantId, t.employeeId, personalType.id, startKey))) return null
    const usedByYear = new Map<string, number>()
    const personalByDate = (r: HistoryRow) => {
      const k = kindById.get(r.leave_type_id)
      return k === "personal" || k === "family_care" ? spreadLeaveHours(r, tz, hpd) : overByDate(r)
    }
    for (const r of history) for (const [d, h] of personalByDate(r)) add(usedByYear, d.slice(0, 4), h)
    const pool = types.filter((x) => x.kind === "personal" || x.kind === "family_care").map((x) => x.id)
    for (const year of yearsOf(toPersonal)) {
      add(usedByYear, year, await bookedExtra(pool, year, sumYear(history, personalByDate, year)))
      const adding = [...toPersonal].reduce((s, [d, h]) => s + (d.startsWith(year) ? h : 0), 0)
      const cap = statutoryCapHours("personal", `${year}-12-31`, hpd, factor)
      const over = round2(Math.min(adding, (usedByYear.get(year) ?? 0) + adding - cap))
      if (over > EPS) return { year, hours: over, capHours: cap }
    }
    return null
  }
}

const yearsOf = (m: Map<string, number>) => [...new Set([...m.keys()].map((d) => d.slice(0, 4)))]

/** 已核准假單在某年的時數（byDate 回 null＝不算這張）。 */
function sumYear(rows: HistoryRow[], byDate: (r: HistoryRow) => Map<string, number> | null, year: string): number {
  let total = 0
  for (const r of rows) {
    if (r.status !== "approved") continue
    for (const [d, h] of byDate(r) ?? []) if (d.startsWith(year)) total += h
  }
  return round2(total)
}

function add(m: Map<string, number>, k: string, h: number): void {
  if (h > 0) m.set(k, round2((m.get(k) ?? 0) + h))
}

function overByDate(r: HistoryRow): Map<string, number> {
  const out = new Map<string, number>()
  for (const e of parseStatutorySplit(r.statutory_split)?.entries ?? []) add(out, e.date, e.hours)
  return out
}

function sameEvent(kind: StatutoryLeaveKind, eventDate: string | null, startKey: string, r: HistoryRow, tz: string): boolean {
  const lookback = EVENT_LOOKBACK_DAYS[kind]
  if (!lookback) return true
  if (eventDate && r.statutory_event_date) return r.statutory_event_date.slice(0, 10) === eventDate
  return Math.abs(diffDaysKey(localDateKey(r.start_at, tz), startKey)) <= lookback
}

async function loadHistory(
  t: SplitTarget,
  typeIds: string[],
  statuses: string[],
  startKey: string,
  endKey: string,
): Promise<HistoryRow[]> {
  // 事件最長往前後各看一年；曆年型看整年 → 前一年 1/1 到隔年 12/31 都涵蓋得到。
  const from = `${Number(startKey.slice(0, 4)) - 1}-01-01T00:00:00Z`
  const to = `${Number(endKey.slice(0, 4)) + 2}-01-02T00:00:00Z`
  const { data, error } = await fetchAllPages<HistoryRow>(
    (a, b) =>
      supabaseAdmin
        .from("leave_requests")
        .select("id, leave_type_id, status, hours, start_at, end_at, segments, statutory_split, statutory_event_date")
        .eq("tenant_id", t.tenantId)
        .eq("employee_id", t.employeeId)
        .eq("kind", "leave")
        .in("leave_type_id", typeIds)
        .in("status", statuses)
        .is("deleted_at", null)
        .gte("end_at", from)
        .lt("start_at", to)
        .order("id", { ascending: true })
        .range(a, b),
    "statutory split history",
  )
  if (error) throw new Error(`statutory split history: ${error.message}`)
  return (data ?? []).filter((r) => r.id !== t.requestId)
}

/* ───────────────────────── 給人看的說明 ───────────────────────── */

const money = (n: number) => `約 ${Math.round(n).toLocaleString("en-US")} 元`

/** 超額說明。hourly（請假時薪）只在給員工本人看時帶，簽核人看不到金額。 */
export function statutoryPlanMessage(plan: StatutoryPlan, hourly: number | null = null): string {
  const dur = (h: number) => formatLeaveDuration(h, plan.hoursPerDay)
  const lines: string[] = []
  if (plan.split) {
    const within = round2(plan.totalHours - plan.split.hours)
    const rate = plan.kind === "family_care" ? 1 : 0
    const cost = (h: number, r: number) => (hourly && r > 0 ? `，扣薪${money(h * hourly * r)}` : "")
    lines.push(
      `「${plan.typeName}」超過法定上限 ${dur(plan.split.capHours)}，這張單會分成兩段：` +
        (within > EPS ? `${plan.typeName} ${dur(within)}（${deductRateText(rate)}${cost(within, rate)}）、` : `${plan.typeName}已無剩餘、`) +
        `${plan.split.personalName} ${dur(plan.split.hours)}（不給薪${cost(plan.split.hours, 1)}）。`,
    )
  }
  if (plan.personalOver) {
    lines.push(
      `${plan.personalOver.year} 年事假（含家庭照顧假）合計會超過 ${dur(plan.personalOver.capHours)}，超出 ${dur(plan.personalOver.hours)}。建議改請特休；仍要請事假需主管明確同意。`,
    )
  }
  return lines.join("")
}

export const needsConfirm = (plan: StatutoryPlan | null): plan is StatutoryPlan => !!plan && (!!plan.split || !!plan.personalOver)

/** 還沒生效的法定假別（育兒假 2027-01-01 起）→ 說明；可以請 → null。 */
export function notEffectiveMessage(type: { code?: string | null; name?: string | null }, dateKey: string): string | null {
  const kind = statutoryLeaveKindOf(type)
  if (!kind || statutoryLeaveAvailable(kind, dateKey)) return null
  return `「${type.name ?? ""}」自 ${statutoryLeaveDef(kind).availableFrom} 起才能請`
}

/** 員工本人的請假時薪（給送單說明用的估計，全勤以沒有遲到計）；算不出來或不是月薪 → null。 */
export async function estimateLeaveHourly(tenantId: string, employeeId: string, period: string): Promise<number | null> {
  try {
    const { buildPayrollInputs } = await import("./payroll-inputs.js")
    const inputs = await buildPayrollInputs(tenantId, employeeId, period)
    const salary = inputs.salary
    if (!salary || (salary.method ?? inputs.rules.payroll.method) !== "monthly") return null
    const base = salary.hourlyWage ?? (salary.baseSalary ?? 0) / (inputs.rules.payroll.hourlyWageDivisor ?? 240)
    const hourly = resolveLeaveHourlyBase(salary, inputs.rules, "monthly", base, inputs.fixedAllowances ?? [], inputs.rules.attendance_bonus.base)
    return hourly > 0 ? hourly : null
  } catch (err) {
    logger.warn({ err, tenantId }, "estimateLeaveHourly failed — 說明不帶金額")
    return null
  }
}

/* ───────────────────────── 最終核准／沖回 ───────────────────────── */

export type SplitApplyResult = { status: "none" } | { status: "ok"; record: StatutorySplitRecord; plan: StatutoryPlan } | { status: "insufficient"; info: LeaveBalanceInsufficient }

const MAX_ROUNDS = 12

/**
 * 最終核准（單子已是 approved）：以其他已核准假單重算 → 寫 statutory_split → 事假桶記帳。
 * 兩張單同時核准：各自寫入後重算一次，結果有變就改寫，直到前後一致才記帳，不會重複拆。
 * 事假有 HR 自設額度且不足 → 已寫的全部沖回，回 insufficient。DB 錯誤 → 沖回後丟例外。
 */
export async function applyStatutorySplit(t: SplitTarget & { requestId: string }): Promise<SplitApplyResult> {
  // 退回過的單可能還留著沒沖完的紀錄 → 先清掉再重算。
  await reverseStatutorySplit(t.tenantId, t.requestId)
  let plan = await planStatutoryLeave(t, { statuses: ["approved"] })
  if (!plan?.split) return { status: "none" }
  // 每次寫入後都重算一次，跟寫的一樣才算定案（改成「不拆」也要驗，否則兩張單會互相讓、結果都沒拆）。
  for (let round = 0; ; round += 1) {
    await writeSplit(t, plan?.split ? recordOf(plan) : null)
    const again = await planStatutoryLeave(t, { statuses: ["approved"] })
    if (JSON.stringify(again?.split ?? null) === JSON.stringify(plan?.split ?? null)) break
    if (round >= MAX_ROUNDS) {
      await writeSplit(t, null)
      throw new Error("statutory split: concurrent approvals did not settle")
    }
    plan = again
    await new Promise((r) => setTimeout(r, 10 + Math.random() * 60))
  }
  if (!plan?.split) return { status: "none" }

  const record = recordOf(plan)
  try {
    const byYear = new Map<string, { date: string; hours: number }>()
    for (const e of record.entries) {
      const y = byYear.get(e.date.slice(0, 4))
      byYear.set(e.date.slice(0, 4), { date: y?.date ?? e.date, hours: round2((y?.hours ?? 0) + e.hours) })
    }
    for (const { date, hours } of byYear.values()) {
      const debit = await debitPersonal(t, record.toLeaveTypeId, date, hours)
      if ("available" in debit) {
        await undo(t, record)
        return {
          status: "insufficient",
          info: { error: "leave_balance_insufficient", leaveTypeId: record.toLeaveTypeId, requestedHours: hours, availableHours: debit.available },
        }
      }
      record.debits.push({ bucketId: debit.bucketId, hours })
    }
    await writeSplit(t, record)
    return { status: "ok", record, plan }
  } catch (err) {
    await undo(t, record)
    throw err
  }
}

function recordOf(plan: StatutoryPlan): StatutorySplitRecord {
  const s = plan.split!
  return { kind: plan.kind, toLeaveTypeId: s.personalTypeId, entries: s.entries, hours: s.hours, debits: [] }
}

async function writeSplit(t: { tenantId: string; requestId: string }, record: StatutorySplitRecord | null): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from("leave_requests")
    .update({ statutory_split: record })
    .eq("tenant_id", t.tenantId)
    .eq("id", t.requestId)
    .select("id")
  if (error) throw new Error(`statutory split write: ${error.message}`)
  if ((data ?? []).length === 0) throw new Error("statutory split write: request not found")
}

/** 事假桶記帳：有 HR 額度 → 檢查＋扣；沒有 → 累加（沒有桶就建記帳桶）。 */
async function debitPersonal(t: SplitTarget, typeId: string, date: string, hours: number): Promise<{ bucketId: string } | { available: number }> {
  const find = () => resolveBalanceBucket(supabaseAdmin, t.tenantId, t.employeeId, typeId, date)
  let bucket = await find()
  if (!bucket) {
    try {
      return { bucketId: await insertLedgerBucket(supabaseAdmin, t, typeId, date, hours) }
    } catch (err) {
      // 另一張單剛好先建了同一桶（唯一索引）→ 改成累加。
      bucket = await find()
      if (!bucket) throw err
    }
  }
  if (bucketHasQuota(bucket)) {
    const available = await debitQuotaBucketChecked(supabaseAdmin, bucket, hours)
    return available === null ? { bucketId: bucket.id } : { available }
  }
  if (!(await adjustBucketUsed(supabaseAdmin, bucket.id, hours))) throw new Error("statutory split debit: bucket vanished")
  return { bucketId: bucket.id }
}

async function undo(t: { tenantId: string; requestId: string }, record: StatutorySplitRecord): Promise<void> {
  try {
    await writeSplit(t, record)
    await reverseStatutorySplit(t.tenantId, t.requestId)
  } catch (err) {
    logger.error({ err, ...t, debits: record.debits }, "statutory split undo FAILED — 事假桶可能多記，需人工處理")
  }
}

/**
 * 沖回拆段：把 statutory_split 清成 null（只有清得到的那一次才沖），再把事假桶減回。重複呼叫回 0。
 * 有桶沖不回 → 剩下的寫回單上並丟例外，下次可重試。
 */
export async function reverseStatutorySplit(tenantId: string, requestId: string): Promise<number> {
  if (!(await leaveRequestsHaveStatutorySplit())) return 0
  const { data, error } = await supabaseAdmin.from("leave_requests").select("id, statutory_split").eq("tenant_id", tenantId).eq("id", requestId).maybeSingle()
  if (error) throw new Error(`statutory split reverse read: ${error.message}`)
  const record = parseStatutorySplit((data as { statutory_split?: unknown } | null)?.statutory_split)
  if (!record) return 0
  const { data: cleared, error: clrErr } = await supabaseAdmin
    .from("leave_requests")
    .update({ statutory_split: null })
    .eq("tenant_id", tenantId)
    .eq("id", requestId)
    .not("statutory_split", "is", null)
    .select("id")
  if (clrErr) throw new Error(`statutory split reverse clear: ${clrErr.message}`)
  if ((cleared ?? []).length === 0) return 0
  let total = 0
  const left: StatutorySplitRecord["debits"] = []
  let firstErr: unknown = null
  for (const d of record.debits) {
    try {
      if (await adjustBucketUsed(supabaseAdmin, d.bucketId, -d.hours)) total += d.hours
    } catch (err) {
      left.push(d)
      firstErr ??= err
    }
  }
  if (left.length > 0) {
    logger.error({ err: firstErr, tenantId, requestId, left }, "statutory split reverse FAILED — 未沖回的事假時數寫回單上")
    await writeSplit({ tenantId, requestId }, { ...record, debits: left })
    throw new Error("statutory split reverse: bucket(s) not reversed")
  }
  return round2(total)
}
