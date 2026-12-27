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
 * 沒有員工確認過的拆段不會套用：送單時（或之後在「我的申請」）確認的內容存在 statutory_split.confirmed，核准時由後端以
 * 「已核准的其他假單」重算，沒確認過或內容不同 → 擋下、通知員工重新確認。以前核准的單不會回頭改。
 *
 * 是不是同一次事件：
 *   • 喪假：往生日期與關係都相同才算；日數依關係（8／6／3），不看選了哪一項喪假。任一張缺資料 → 不拆，提示簽核人／HR 確認。
 *   • 產檢、陪產：填的日期差一個月內＝同一次（預產期與實際分娩日）；差 1～5 個月 → 不拆，提示確認；沒填 → 看請假日相近。
 *   • 婚假：登記日相同；沒填 → 看請假日相近。
 * 婚假、陪產假過了請假期限只提示，由簽核人決定。額度依請假日選版，切點前已請完舊額度的不補（婚假 2026-10-01、陪產假 2027-01-01）。
 */
import {
  EVENT_LOOKBACK_DAYS,
  bereavementRelation,
  deductRateText,
  isBereavementKind,
  leaveDeadlineNotice,
  overLimitHoursByDate,
  partTimeFactor,
  resolveLeaveHourlyBase,
  sameBirth,
  splitsToPersonal,
  statutoryCapHours,
  statutoryEventLabel,
  statutoryLeaveAvailable,
  statutoryLeaveDef,
  statutoryLeaveKindOf,
  type StatutoryLeaveKind,
  type LeaveYear,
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
import { loadLeaveYear } from "./leave-year.js"
import { resolveBalanceBucket } from "./ledger.js"
import {
  leaveRequestsHaveStatutorySplit,
  parseSplitMeta,
  parseStatutorySplit,
  splitKey,
  type SplitConfirmation,
  type SplitMeta,
  type StatutorySplitRecord,
} from "./statutory-split-record.js"
import { adjustBucketUsed, debitQuotaBucketChecked, insertLedgerBucket, leaveTypeColsWithKind } from "./menstrual-leave.js"

export const STATUTORY_SPLIT_CONFIRM_REQUIRED = "statutory_split_confirm_required"
export const PERSONAL_OVER_LIMIT_CONSENT_REQUIRED = "personal_over_limit_consent_required"
/** 法定假要簽核人看過再決定（期限已過、資料不全），用同一個 overLimitConsent 同意。 */
export const STATUTORY_REVIEW_CONSENT_REQUIRED = "statutory_leave_review_required"
/** 拆段沒有員工確認、或內容與確認的不同。 */
export const SPLIT_EMPLOYEE_CONFIRM_REQUIRED = "statutory_split_employee_confirm_required"
export const STATUTORY_EVENT_REQUIRED = "statutory_event_required"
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
  /** 往生者與員工的關係（喪假）。 */
  relation?: string | null
  requestId?: string
}

export interface StatutoryPlan {
  kind: StatutoryLeaveKind
  typeName: string
  hoursPerDay: number
  totalHours: number
  /** 超過法定額度、改以事假計；沒有 → null。 */
  split: { personalTypeId: string; personalName: string; entries: Array<{ date: string; hours: number }>; hours: number; capHours: number } | null
  /** 事假（含家庭照顧假）該年度合計超過 14 日的時數；year＝年度起迄。沒有 → null。 */
  personalOver: { year: { start: string; end: string }; hours: number; capHours: number } | null
  /** 系統不能替人決定的事（請假期限已過、事件資料不全）：送單時告知、核准時要簽核人明確同意。 */
  notices: string[]
  /** 事件型假別：同一次事件已請的時數與額度（畫面的剩餘假用）。 */
  event?: { usedHours: number; capHours: number }
  /** 只顯示給簽核人看的說明（例如視為另一次事件）。 */
  infos: string[]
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

export async function loadStatutoryTypeRows(tenantId: string): Promise<TypeRow[]> {
  const { data, error } = await supabaseAdmin.from("leave_types").select(await leaveTypeColsWithKind("id, code, name")).eq("tenant_id", tenantId)
  if (error) throw new Error(`statutory split leave_types: ${error.message}`)
  // 內建事假排最前、其餘照代碼：公司有兩個「事假」時，超額一律拆到內建那個，不隨資料庫回傳順序改變。
  const rank = (t: { code: string }) => (t.code === "personal" ? 0 : 1)
  return ((data ?? []) as unknown as Array<{ id: string; code: string; name: string }>)
    .map((t) => ({ ...t, kind: statutoryLeaveKindOf(t) }))
    .sort((a, b) => rank(a) - rank(b) || String(a.code ?? "").localeCompare(String(b.code ?? "")) || a.id.localeCompare(b.id))
}

/** 這個種類會不會進拆段／14 日檢查。 */
export const planAppliesTo = (kind: StatutoryLeaveKind | null): kind is StatutoryLeaveKind => !!kind && (kind === "personal" || splitsToPersonal(kind))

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

/**
 * 這張單要不要拆、事假會不會超過 14 日、有沒有要人確認的事。不是相關假別 → null；
 * 原假別有 HR 自設額度 → 不拆也不看 14 日（照 HR 的額度擋），只留期限與資料不全的提示。
 */
export async function planStatutoryLeave(
  t: SplitTarget,
  opts: { statuses: Array<"approved" | "pending">; types?: TypeRow[] },
): Promise<StatutoryPlan | null> {
  const types = opts.types ?? (await loadStatutoryTypeRows(t.tenantId))
  const type = types.find((x) => x.id === t.leaveTypeId)
  const typeKind = type?.kind ?? null
  if (!type || !planAppliesTo(typeKind)) return null
  if (!(await leaveRequestsHaveStatutorySplit())) {
    logger.warn({ tenantId: t.tenantId }, "statutory split skipped: migration 0150 尚未套用")
    return null
  }

  const [tz, dayHours, factor, yearOf] = await Promise.all([
    getTenantTimezone(t.tenantId),
    loadDailyRegularHours(t.tenantId),
    loadPartTimeFactor(t.tenantId, t.employeeId),
    loadLeaveYear(t.tenantId, t.employeeId),
  ])
  const hpd = dayHours > 0 ? dayHours : 8
  const startKey = localDateKey(t.startAt, tz)
  const mine = spreadLeaveHours({ hours: (t.hours as string | number | null) ?? null, start_at: t.startAt, end_at: t.endAt, segments: t.segments }, tz, hpd)
  if (mine.size === 0) return null
  const totalHours = round2([...mine.values()].reduce((a, b) => a + b, 0))

  const relation = bereavementRelation(t.relation)
  const bereaved = isBereavementKind(typeKind)
  // 喪假日數依關係，不看選了哪一項喪假。
  const kind: StatutoryLeaveKind = bereaved && relation ? `bereavement_${relation.days}` : typeKind
  const notices: string[] = []
  const infos: string[] = []
  const deadline = leaveDeadlineNotice(kind, t.eventDate, [...mine.keys()])
  if (deadline) notices.push(deadline)
  const infoMissing = bereaved && (!t.eventDate || !relation)
  if (infoMissing) notices.push("這張喪假沒有填往生日期或與往生者的關係，系統無法判斷可請日數，超過的部分不會自動改成事假；請確認日數，或由人資補上資料。")

  if (bucketHasQuota(await resolveBalanceBucket(supabaseAdmin, t.tenantId, t.employeeId, t.leaveTypeId, startKey))) {
    return notices.length > 0 ? { kind, typeName: type.name, hoursPerDay: hpd, totalHours, split: null, personalOver: null, notices, infos } : null
  }

  // 其他假單：同一種假、事假與家庭照顧假（14 日合計）。
  const personalType = types.find((x) => x.kind === "personal") ?? null
  const relevant = types.filter((x) => x.kind === kind || x.kind === "personal" || splitsToPersonal(x.kind))
  const history = await loadHistory(t, relevant.map((x) => x.id), opts.statuses, startKey, localDateKey(t.endAt, tz))
  const kindById = new Map(types.map((x) => [x.id, x.kind]))

  let split: StatutoryPlan["split"] = null
  let event: StatutoryPlan["event"]
  if (splitsToPersonal(kind) && personalType && !infoMissing) {
    const used = new Map<string, number>()
    let unsureHours = 0
    for (const r of history) {
      const k = kindById.get(r.leave_type_id) ?? null
      if (bereaved ? !isBereavementKind(k) : k !== kind) continue
      const hours = withinByDate(r)
      const same = eventRelationOf(r)
      if (same === "same") for (const [d, h] of hours) add(used, d, h)
      else if (same === "unsure") unsureHours += [...hours.values()].reduce((x, y) => x + y, 0)
    }
    if (kind === "family_care") {
      for (const year of yearsOf(mine)) add(used, year.start, await bookedExtra([t.leaveTypeId], year, (r) => (kindById.get(r.leave_type_id) === kind ? withinByDate(r) : null)))
    }
    const capHours = statutoryCapHours(kind, startKey, hpd, factor)
    const usedHours = [...used.values()].reduce((x, y) => x + y, 0)
    if (kind !== "family_care") event = { usedHours: round2(usedHours), capHours }
    if (unsureHours > EPS && usedHours + unsureHours + totalHours > capHours + EPS) {
      notices.push(
        bereaved
          ? "近期還有別的喪假沒有填往生日期或關係，無法判斷是不是同一次喪事，超過的部分不會自動改成事假；請確認日數，或由人資補上資料。"
          : `近期另一張「${type.name}」填的預產期或分娩日與這張差超過一個月，無法判斷是不是同一次，超過的部分不會自動改成事假；請確認。`,
      )
    } else {
      const over = overLimitHoursByDate({ kind, mine, used, hoursPerDay: hpd, factor, yearOf })
      if (over.size > 0) {
        const entries = [...over].map(([date, hours]) => ({ date, hours }))
        split = {
          personalTypeId: personalType.id,
          personalName: personalType.name,
          entries,
          hours: round2(entries.reduce((x, e) => x + e.hours, 0)),
          capHours,
        }
      }
    }
  }

  return { kind, typeName: type.name, hoursPerDay: hpd, totalHours, split, personalOver: await personalOverOf(), notices, ...(event ? { event } : {}), infos }

  /** 別張同類假單跟這張是不是同一次事件；不同 → 記一筆說明給簽核人看。 */
  function eventRelationOf(r: HistoryRow): "same" | "unsure" | "different" {
    const lookback = EVENT_LOOKBACK_DAYS[kind]
    if (!lookback) return "same"
    const near = Math.abs(diffDaysKey(localDateKey(r.start_at, tz), startKey)) <= lookback
    const theirs = r.statutory_event_date?.slice(0, 10) ?? null
    const theirRelation = parseSplitMeta(r.statutory_split).relation ?? null
    let result: "same" | "unsure" | "different"
    if (bereaved) {
      if (!theirs || !theirRelation) return near ? "unsure" : "different"
      result = theirs === t.eventDate && theirRelation === relation?.value ? "same" : "different"
    } else if (!theirs || !t.eventDate) {
      return near ? "same" : "different"
    } else {
      result = kind === "marriage" ? (theirs === t.eventDate ? "same" : "different") : sameBirth(theirs, t.eventDate)
    }
    if (result === "different" && near) {
      const rel = bereavementRelation(theirRelation)
      infos.push(`視為另一次事件，額度重新計算：${localDateKey(r.start_at, tz)} 已請的「${types.find((x) => x.id === r.leave_type_id)?.name ?? ""}」${statutoryEventLabel(kind)}為 ${theirs}${rel ? `（${rel.label}）` : ""}。`)
    }
    return result
  }

  /** 額度內（沒被拆去事假）的逐日時數。 */
  function withinByDate(r: HistoryRow): Map<string, number> {
    const over = overByDate(r)
    const out = new Map<string, number>()
    for (const [d, h] of spreadLeaveHours(r, tz, hpd)) add(out, d, h - (over.get(d) ?? 0))
    return out
  }

  /**
   * 餘額桶的已請比已核准假單多的部分（HR 手動登記的已請、匯入的舊資料）。
   * 假單依實際請假日分年度；跨年度的舊單當初整張記在起日那一桶，所以起日年度以整張計，不會把下一年度那幾天又算成多出來的。
   */
  async function bookedExtra(typeIds: string[], year: LeaveYear, byDate: (r: HistoryRow) => Map<string, number> | null): Promise<number> {
    let booked = 0
    for (const id of typeIds) booked += (await resolveBalanceBucket(supabaseAdmin, t.tenantId, t.employeeId, id, year.end))?.used ?? 0
    let fromRequests = 0
    for (const r of history) {
      if (r.status !== "approved") continue
      const wholeRequest = inYear(localDateKey(r.start_at, tz), year)
      for (const [d, h] of byDate(r) ?? []) if (wholeRequest || inYear(d, year)) fromRequests += h
    }
    return Math.max(0, round2(booked - fromRequests))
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
    for (const r of history) for (const [d, h] of personalByDate(r)) add(usedByYear, yearOf(d).start, h)
    const pool = types.filter((x) => x.kind === "personal" || x.kind === "family_care").map((x) => x.id)
    for (const year of yearsOf(toPersonal)) {
      add(usedByYear, year.start, await bookedExtra(pool, year, personalByDate))
      const adding = [...toPersonal].reduce((s, [d, h]) => s + (inYear(d, year) ? h : 0), 0)
      const cap = statutoryCapHours("personal", year.end, hpd, factor)
      const over = round2(Math.min(adding, (usedByYear.get(year.start) ?? 0) + adding - cap))
      if (over > EPS) return { year, hours: over, capHours: cap }
    }
    return null
  }

  function yearsOf(m: Map<string, number>): LeaveYear[] {
    return [...new Map([...m.keys()].map((d) => [yearOf(d).start, yearOf(d)])).values()]
  }
}

const inYear = (d: string, y: LeaveYear) => y.start <= d && d <= y.end

function add(m: Map<string, number>, k: string, h: number): void {
  if (h > 0) m.set(k, round2((m.get(k) ?? 0) + h))
}

function overByDate(r: HistoryRow): Map<string, number> {
  const out = new Map<string, number>()
  for (const e of parseStatutorySplit(r.statutory_split)?.entries ?? []) add(out, e.date, e.hours)
  return out
}

async function loadHistory(
  t: SplitTarget,
  typeIds: string[],
  statuses: string[],
  startKey: string,
  endKey: string,
): Promise<HistoryRow[]> {
  // 事件最長往前後各看一年；年度型看整個假別年度（最長跨前後各一年）→ 前一年 1/1 到隔年 12/31 都涵蓋得到。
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
      `要確認：「${plan.typeName}」已達法定上限 ${dur(plan.split.capHours)}，這張單會分成兩段：` +
        (within > EPS ? `${plan.typeName} ${dur(within)}（${deductRateText(rate)}${cost(within, rate)}）、` : `${plan.typeName}已無剩餘、`) +
        `${plan.split.personalName} ${dur(plan.split.hours)}（不給薪${cost(plan.split.hours, 1)}）。`,
    )
  }
  if (plan.personalOver) {
    lines.push(
      `${plan.personalOver.year.start}～${plan.personalOver.year.end} 的事假（含家庭照顧假）合計會超過 ${dur(plan.personalOver.capHours)}，超出 ${dur(plan.personalOver.hours)}。建議改請特休；仍要請事假需主管明確同意。`,
    )
  }
  lines.push(...plan.notices)
  return lines.join("")
}

/** 送單前要先給員工看過。 */
export const needsConfirm = (plan: StatutoryPlan | null): plan is StatutoryPlan => !!plan && (!!plan.split || needsApproverConsent(plan))

/** 核准時要簽核人明確同意（事假超過 14 日、期限已過、資料不全）。 */
export const needsApproverConsent = (plan: StatutoryPlan): boolean => !!plan.personalOver || plan.notices.length > 0

export function confirmationOf(plan: StatutoryPlan, byEmpId: string): SplitConfirmation | null {
  const s = plan.split
  return s ? { at: new Date().toISOString(), byEmpId, toLeaveTypeId: s.personalTypeId, entries: s.entries, hours: s.hours } : null
}

const planSplitKey = (plan: StatutoryPlan): string => splitKey({ toLeaveTypeId: plan.split!.personalTypeId, entries: plan.split!.entries })

/** 要拆的內容員工都確認過了（不用拆也算）。 */
export const splitConfirmed = (plan: StatutoryPlan | null, meta: SplitMeta): boolean =>
  !plan?.split || (!!meta.confirmed && splitKey(meta.confirmed) === planSplitKey(plan))

/** 記下已就這個拆分通知過員工；以前通知過同樣內容 → false（不用再發）。 */
export async function markSplitAsked(tenantId: string, requestId: string, plan: StatutoryPlan): Promise<boolean> {
  const key = planSplitKey(plan)
  const { meta } = await readSplitMeta(tenantId, requestId)
  if (meta.asked === key) return false
  await writeRaw({ tenantId, requestId }, { ...meta, asked: key })
  return true
}

/** 還沒生效的法定假別（育兒假 2027-01-01 起）→ 說明；可以請 → null。 */
export function notEffectiveMessage(type: { code?: string | null; name?: string | null; statutory_kind?: string | null }, dateKey: string): string | null {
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

export type SplitApplyResult = { status: "none"; plan: StatutoryPlan | null } | { status: "unconfirmed"; plan: StatutoryPlan } | { status: "ok"; record: StatutorySplitRecord; plan: StatutoryPlan } | { status: "insufficient"; info: LeaveBalanceInsufficient }

const MAX_ROUNDS = 12

/**
 * 最終核准（單子已是 approved）：以其他已核准假單重算 → 跟員工確認的一致才寫 statutory_split → 事假桶記帳。
 * 呼叫端持有員工鎖（leave-approval-lock.ts）；鎖的表還沒套用時靠「寫入後重算一次，前後一致才記帳」避免重複拆。
 * 沒確認過、或內容不同 → 不寫，回 unconfirmed。事假有 HR 自設額度且不足 → 已寫的全部沖回，回 insufficient。
 */
export async function applyStatutorySplit(t: SplitTarget & { requestId: string }): Promise<SplitApplyResult> {
  // 退回過的單可能還留著沒沖完的紀錄 → 先清掉再重算。
  await reverseStatutorySplit(t.tenantId, t.requestId)
  let plan = await planStatutoryLeave(t, { statuses: ["approved"] })
  if (!plan?.split) return { status: "none", plan }
  const { meta } = await readSplitMeta(t.tenantId, t.requestId)
  // 每次寫入後都重算一次，跟寫的一樣才算定案（改成「不拆」也要驗，否則兩張單會互相讓、結果都沒拆）。
  for (let round = 0; ; round += 1) {
    if (plan && !splitConfirmed(plan, meta)) {
      await writeSplit(t, meta, null)
      return { status: "unconfirmed", plan }
    }
    await writeSplit(t, meta, plan?.split ? recordOf(plan) : null)
    const again = await planStatutoryLeave(t, { statuses: ["approved"] })
    if (JSON.stringify(again?.split ?? null) === JSON.stringify(plan?.split ?? null)) break
    if (round >= MAX_ROUNDS) {
      await writeSplit(t, meta, null)
      throw new Error("statutory split: concurrent approvals did not settle")
    }
    plan = again
    await new Promise((r) => setTimeout(r, 10 + Math.random() * 60))
  }
  if (!plan?.split) return { status: "none", plan }

  const record = recordOf(plan)
  try {
    const yearOf = await loadLeaveYear(t.tenantId, t.employeeId)
    const byYear = new Map<string, { date: string; hours: number }>()
    for (const e of record.entries) {
      const key = yearOf(e.date).start
      const y = byYear.get(key)
      byYear.set(key, { date: y?.date ?? e.date, hours: round2((y?.hours ?? 0) + e.hours) })
    }
    for (const { date, hours } of byYear.values()) {
      const debit = await debitPersonal(t, record.toLeaveTypeId, date, hours)
      if ("available" in debit) {
        await undo(t, meta, record)
        return {
          status: "insufficient",
          info: { error: "leave_balance_insufficient", leaveTypeId: record.toLeaveTypeId, requestedHours: hours, availableHours: debit.available },
        }
      }
      record.debits.push({ bucketId: debit.bucketId, hours })
    }
    await writeSplit(t, meta, record)
    return { status: "ok", record, plan }
  } catch (err) {
    await undo(t, meta, record)
    throw err
  }
}

function recordOf(plan: StatutoryPlan): StatutorySplitRecord {
  const s = plan.split!
  return { kind: plan.kind, toLeaveTypeId: s.personalTypeId, entries: s.entries, hours: s.hours, debits: [] }
}

export async function readSplitMeta(tenantId: string, requestId: string): Promise<{ meta: SplitMeta; raw: unknown }> {
  const { data, error } = await supabaseAdmin.from("leave_requests").select("id, statutory_split").eq("tenant_id", tenantId).eq("id", requestId).maybeSingle()
  if (error) throw new Error(`statutory split read: ${error.message}`)
  const raw = (data as { statutory_split?: unknown } | null)?.statutory_split ?? null
  return { meta: parseSplitMeta(raw), raw }
}

const orNull = (o: object): object | null => (Object.keys(o).length > 0 ? o : null)

const writeSplit = (t: { tenantId: string; requestId: string }, meta: SplitMeta, record: StatutorySplitRecord | null): Promise<void> =>
  writeRaw(t, { ...meta, ...record })

/** 改關係或確認紀錄，已核准的拆段原樣保留。 */
export async function updateSplitMeta(tenantId: string, requestId: string, patch: Partial<SplitMeta>): Promise<void> {
  const { meta, raw } = await readSplitMeta(tenantId, requestId)
  await writeSplit({ tenantId, requestId }, { ...meta, ...patch }, parseStatutorySplit(raw))
}

async function writeRaw(t: { tenantId: string; requestId: string }, value: object): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from("leave_requests")
    .update({ statutory_split: orNull(value) })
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

async function undo(t: { tenantId: string; requestId: string }, meta: SplitMeta, record: StatutorySplitRecord): Promise<void> {
  try {
    await writeSplit(t, meta, record)
    await reverseStatutorySplit(t.tenantId, t.requestId)
  } catch (err) {
    logger.error({ err, ...t, debits: record.debits }, "statutory split undo FAILED — 事假桶可能多記，需人工處理")
  }
}

/**
 * 沖回拆段：把拆段從 statutory_split 拿掉、保留關係與確認紀錄（只有清得到的那一次才沖），再把事假桶減回。重複呼叫回 0。
 * 有桶沖不回 → 剩下的寫回單上並丟例外，下次可重試。
 */
export async function reverseStatutorySplit(tenantId: string, requestId: string): Promise<number> {
  if (!(await leaveRequestsHaveStatutorySplit())) return 0
  const { meta, raw } = await readSplitMeta(tenantId, requestId)
  const record = parseStatutorySplit(raw)
  if (!record) return 0
  const { data: cleared, error: clrErr } = await supabaseAdmin
    .from("leave_requests")
    .update({ statutory_split: orNull(meta) })
    .eq("tenant_id", tenantId)
    .eq("id", requestId)
    .not("statutory_split->>toLeaveTypeId", "is", null)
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
    await writeSplit({ tenantId, requestId }, meta, { ...record, debits: left })
    throw new Error("statutory split reverse: bucket(s) not reversed")
  }
  return round2(total)
}
