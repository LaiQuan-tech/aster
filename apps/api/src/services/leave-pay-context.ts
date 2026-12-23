/**
 * 請假給薪背景（2026-12-24）：把每位員工本期計算請假扣款需要的資料組成 @hr/rules 的 LeavePayContext——
 *   • 假別 code → 法定種類、公司設定的扣薪比例（薪資逐日取對員工有利者）；
 *   • 到職日與產假類請假整段的起日（年資未滿 6 個月減半，勞基法 §50；分多張單時看第一張）；
 *   • 該年度病假＋住院＋安胎＋第 4 日起生理假超過 30 日半薪額度的時數（逐日）。
 * 只讀已核准的假單，不寫任何資料。
 */
import {
  inSickPool,
  leavePortions,
  sickPoolOverHours,
  statutoryLeaveDef,
  statutoryLeaveKindOf,
  partTimeFactor,
  type LeaveEntry,
  type LeavePayContext,
  type SickPoolEntry,
  type StatutoryLeaveKind,
} from "@hr/rules"
import { early } from "../lib/parallel.js"
import { isMissingColumnError } from "../lib/schema-compat.js"
import { fetchAllPages } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { DEFAULT_TIMEZONE, diffDaysKey, localDateKey } from "../lib/tz.js"
import { spreadLeaveHours } from "./leave-hours-by-date.js"
import { leaveTypeColsWithKind } from "./menstrual-leave.js"

const isSeniorityKind = (k: StatutoryLeaveKind) => statutoryLeaveDef(k).versions.some((v) => v.deductRateUnderSixMonths !== undefined)

/** 產假、流產假分幾張單請時，相隔幾天內算同一段（年資以整段的起日判斷）。產假可分產前產後、中間隔著復職。 */
const chainGapDays = (k: StatutoryLeaveKind): number => (k === "maternity" ? 98 : 14)

export interface LeavePayRaw {
  kindByCode: Map<string, StatutoryLeaveKind>
  nameByCode: Map<string, string>
  hireDateByEmployee: Map<string, string | null>
  /** 到職日讀不到（欄位不存在）。 */
  hireDateUnavailable: boolean
  /** 員工 → code → 本期產假類請假所屬「整段」的起日（分多張單時往前接到第一張）。 */
  startsByEmployee: Map<string, Map<string, string>>
  /** 員工 → 本年度（到本期末）併入病假額度的已核准假單。 */
  sickByEmployee: Map<string, Array<{ code: string; kind: StatutoryLeaveKind; row: SickRow }>>
}

interface SickRow {
  hours: string | number | null
  start_at: string
  end_at: string
  segments?: unknown
}

/** 本期第一天／下期第一天。 */
function bounds(period: string): { first: string; next: string } {
  const [y, m] = period.split("-").map(Number)
  return { first: `${period}-01`, next: m === 12 ? `${y! + 1}-01-01` : `${y}-${String(m! + 1).padStart(2, "0")}-01` }
}

export async function loadLeavePayRaw(tenantId: string, period: string, scopeIds: string[]): Promise<LeavePayRaw> {
  const raw: LeavePayRaw = {
    kindByCode: new Map(),
    nameByCode: new Map(),
    hireDateByEmployee: new Map(),
    hireDateUnavailable: false,
    startsByEmployee: new Map(),
    sickByEmployee: new Map(),
  }
  const { data: ltData, error: ltErr } = await supabaseAdmin.from("leave_types").select(await leaveTypeColsWithKind("id, code, name")).eq("tenant_id", tenantId)
  if (ltErr) throw new Error(`loadPayrollInputs (leave types): ${ltErr.message}`)
  const typeById = new Map<string, { code: string; kind: StatutoryLeaveKind }>()
  for (const t of (ltData ?? []) as unknown as Array<{ id: string; code: string; name: string }>) {
    if (t.code && t.name) raw.nameByCode.set(t.code, t.name)
    const kind = statutoryLeaveKindOf(t)
    if (!kind || !t.code) continue
    raw.kindByCode.set(t.code, kind)
    if (inSickPool(kind) || isSeniorityKind(kind)) typeById.set(t.id, { code: t.code, kind })
  }
  if (typeById.size === 0 || scopeIds.length === 0) return raw

  const { first, next } = bounds(period)
  const requestsP = early(() =>
    fetchAllPages<SickRow & { employee_id: string; leave_type_id: string }>((from, to) =>
      supabaseAdmin
        .from("leave_requests")
        .select("id, employee_id, leave_type_id, hours, start_at, end_at, segments")
        .eq("tenant_id", tenantId)
        .eq("kind", "leave")
        .eq("status", "approved")
        .is("deleted_at", null)
        .in("leave_type_id", [...typeById.keys()])
        .in("employee_id", scopeIds)
        .lt("start_at", `${next}T00:00:00+08:00`)
        // 前一年起：產假可能跨年、分多張單，要往前找到整段的起日；病假額度只取本年（下面 pool 判斷）。
        .gte("end_at", `${Number(period.slice(0, 4)) - 1}-01-01T00:00:00+08:00`)
        .order("id", { ascending: true })
        .range(from, to),
      "leave requests of the year",
    ),
  )
  const hireP = early(() => supabaseAdmin.from("employees").select("id, hire_date").eq("tenant_id", tenantId).in("id", scopeIds))

  const { data: reqData, error: reqErr } = await requestsP
  if (reqErr) throw new Error(`loadPayrollInputs (leave requests of the year): ${reqErr.message}`)
  const yearStart = `${period.slice(0, 4)}-01-01`
  const episodes = new Map<string, Array<{ code: string; kind: StatutoryLeaveKind; start: string; end: string }>>()
  for (const r of reqData ?? []) {
    const type = typeById.get(r.leave_type_id)
    if (!type) continue
    const end = localDateKey(r.end_at, DEFAULT_TIMEZONE)
    if (inSickPool(type.kind)) {
      if (end < yearStart) continue
      const list = raw.sickByEmployee.get(r.employee_id) ?? []
      list.push({ ...type, row: r })
      raw.sickByEmployee.set(r.employee_id, list)
    } else {
      const list = episodes.get(r.employee_id) ?? []
      list.push({ ...type, start: localDateKey(r.start_at, DEFAULT_TIMEZONE), end })
      episodes.set(r.employee_id, list)
    }
  }
  for (const [employeeId, list] of episodes) {
    const starts = new Map<string, string>()
    list.sort((a, b) => (a.start < b.start ? 1 : -1)) // 由晚到早，一張一張往前接
    for (const cur of list) {
      if (cur.end < first) continue
      let start = cur.start
      for (const prev of list) {
        if (prev.kind === cur.kind && prev.start < start && diffDaysKey(prev.end, start) <= chainGapDays(cur.kind)) start = prev.start
      }
      if (!starts.has(cur.code) || start < starts.get(cur.code)!) starts.set(cur.code, start)
    }
    if (starts.size > 0) raw.startsByEmployee.set(employeeId, starts)
  }

  const { data: empData, error: empErr } = await hireP
  if (empErr) {
    if (!isMissingColumnError(empErr)) throw new Error(`loadPayrollInputs (hire_date): ${empErr.message}`)
    raw.hireDateUnavailable = true
  }
  for (const e of (empData ?? []) as Array<{ id: string; hire_date: string | null }>) raw.hireDateByEmployee.set(e.id, e.hire_date)
  return raw
}

/** 本期有產假類假單、但沒有到職日（無法判斷年資 → 照給，薪資執行提醒）的員工。 */
export function hireDateMissingOf(raw: LeavePayRaw): string[] {
  return [...raw.startsByEmployee.keys()].filter((id) => raw.hireDateUnavailable || !raw.hireDateByEmployee.get(id))
}

export function leavePayContextFor(
  raw: LeavePayRaw,
  employeeId: string,
  opts: { companyRateByCode: Map<string, number>; hoursPerDay: number; agreedHoursPerWeek?: number | null },
): LeavePayContext {
  const entries: SickPoolEntry[] = []
  for (const { code, kind, row } of raw.sickByEmployee.get(employeeId) ?? []) {
    for (const [date, hours] of spreadLeaveHours(row, DEFAULT_TIMEZONE, opts.hoursPerDay)) entries.push({ date, code, kind, hours })
  }
  return {
    kindByCode: raw.kindByCode,
    companyRateByCode: opts.companyRateByCode,
    hireDate: raw.hireDateByEmployee.get(employeeId) ?? null,
    leaveStartByCode: raw.startsByEmployee.get(employeeId),
    sickOver: sickPoolOverHours(entries, opts.hoursPerDay, partTimeFactor(opts.agreedHoursPerWeek)),
  }
}

const isContext = (r: Map<string, number> | LeavePayContext): r is LeavePayContext => "companyRateByCode" in r

/**
 * attendance_days 一天的假別分鐘 → 引擎的 leaves。傳 LeavePayContext（正式計薪）→ 依當天法規逐段給比例，
 * 並標記請假時薪用月工資總額；傳單純的比例表 → 照表。假別主檔查不到的 code → unknownType。
 */
export function leaveEntriesOf(date: string, breakdown: Record<string, unknown>, rates: Map<string, number> | LeavePayContext): LeaveEntry[] {
  const out: LeaveEntry[] = []
  const known = isContext(rates) ? rates.companyRateByCode : rates
  for (const [code, raw] of Object.entries(breakdown)) {
    const minutes = Number(raw) || 0
    if (minutes <= 0) continue
    const unknown = known.has(code) ? {} : { unknownType: true }
    if (!isContext(rates)) {
      out.push({ code, minutes, deductRate: rates.get(code) ?? 0, ...unknown })
      continue
    }
    for (const p of leavePortions(rates, date, code, minutes)) out.push({ code, ...p, ...unknown, wageBase: "monthly_total" })
  }
  return out
}
