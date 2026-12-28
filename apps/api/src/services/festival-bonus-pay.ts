import { supabaseAdmin } from "../lib/supabase.js"

/**
 * 三節獎金發放（2026-12-28）：先把整批驗過，再一次發放——全成全敗。
 *
 *   • 正常路徑：DB 函式 pay_festival_bonuses（sql/0229）在同一個交易裡再驗一次並更新，任何一列不符就整批不動。
 *   • 函式還沒套用：退回逐列條件式更新（狀態仍是草稿、金額沒變才更新）。中途失敗就停下，回報哪些已發、哪些沒發。
 */

type Numeric = string | number | null

export interface FestivalDraft {
  id: string
  employee_id: string
  final_amount: Numeric
}

export interface FestivalPerson {
  id: string
  name: string | null
  status?: string | null
  hire_date?: string | null
  terminated_at?: string | null
}

export interface NamedEmployee {
  employeeId: string
  name: string
}

/** 那一天是否已離職或停用。離職日當天仍算在職；離職日早於到職日是上一段任職留下的，不算。 */
export function isInactiveOn(e: FestivalPerson | undefined, day: string): boolean {
  if (!e) return true
  if ((e.status || "active") !== "active") return true
  const left = e.terminated_at?.slice(0, 10)
  const hired = e.hire_date?.slice(0, 10)
  return !!left && left < day && !(hired && left < hired)
}

export interface FestivalPayPlan<T extends FestivalDraft> {
  payable: T[]
  /** 已離職／停用、HR 沒有勾選仍要發的人。 */
  inactive: NamedEmployee[]
  /** 實發金額空白或 0 的人。 */
  empty: NamedEmployee[]
}

/** 哪些列可以發（純函式）。 */
export function planFestivalPay<T extends FestivalDraft>(
  drafts: readonly T[],
  people: ReadonlyMap<string, FestivalPerson>,
  day: string,
  includeInactive: ReadonlySet<string>,
): FestivalPayPlan<T> {
  const plan: FestivalPayPlan<T> = { payable: [], inactive: [], empty: [] }
  for (const d of drafts) {
    const person = people.get(d.employee_id)
    const named = { employeeId: d.employee_id, name: person?.name?.trim() || d.employee_id.slice(0, 8) }
    if (isInactiveOn(person, day) && !includeInactive.has(d.employee_id)) plan.inactive.push(named)
    else if (!(Number(d.final_amount ?? 0) > 0)) plan.empty.push(named)
    else plan.payable.push(d)
  }
  return plan
}

export type FestivalPayOutcome =
  | { kind: "paid"; ids: string[] }
  /** 名單、金額或在職狀態在按下發放的同時被改過：一筆都沒發。 */
  | { kind: "changed" }
  /** 只會在 DB 函式未套用時發生：發到一半停下。 */
  | { kind: "partial"; paidIds: string[]; cause: string }

function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return error.code === "PGRST202" || error.code === "42883" || /could not find the function/i.test(error.message ?? "")
}

export async function payFestivalRows(
  tenantId: string,
  rows: readonly FestivalDraft[],
  opts: { paidOn: string; actorEmpId: string | null; includeInactive: readonly string[] },
): Promise<FestivalPayOutcome> {
  const { data, error } = await supabaseAdmin.rpc("pay_festival_bonuses", {
    p_tenant_id: tenantId,
    p_rows: rows.map((r) => ({ id: r.id, final_amount: Number(r.final_amount) })),
    p_paid_on: opts.paidOn,
    p_actor_emp_id: opts.actorEmpId,
    p_include_inactive: [...opts.includeInactive],
  })
  if (!error) return { kind: "paid", ids: ((data ?? []) as string[]).map(String) }
  if (!isMissingFunction(error)) {
    if (/festival_rows_changed/.test(error.message ?? "")) return { kind: "changed" }
    throw new Error(`pay_festival_bonuses: ${error.message}`)
  }

  const paidIds: string[] = []
  for (const r of rows) {
    const res = await supabaseAdmin
      .from("festival_bonuses")
      .update({ status: "paid", paid_on: opts.paidOn, paid_by_emp_id: opts.actorEmpId, updated_at: new Date().toISOString() })
      .eq("tenant_id", tenantId)
      .eq("id", r.id)
      .eq("status", "draft")
      .eq("final_amount", r.final_amount)
      .select("id")
    const hit = !res.error && (res.data ?? []).length === 1
    if (!hit) {
      if (paidIds.length === 0 && !res.error) return { kind: "changed" }
      return { kind: "partial", paidIds, cause: res.error?.message ?? "這一列剛被別人改過" }
    }
    paidIds.push(r.id)
  }
  return { kind: "paid", ids: paidIds }
}
