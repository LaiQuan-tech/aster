import { insuranceCoverageFor } from "@hr/rules"
import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { loadInsuredPeriods, loadRuleConfigFor } from "./payroll-inputs.js"

/**
 * 薪資單定案前的兩項比對（2026-12-24）：
 *   1. outdatedDraftReason：草稿是不是用舊算法／舊規則算的 → 一定要重跑薪資，不能確認放行
 *   2. approvedAmountDiffOf：草稿金額和月表核准快照不同 → 列出差異，HR 確認後才放行（不自動退回重簽）
 */

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/* --------------------------------------------------- 1. 舊算法／舊規則的草稿 --- */

/** 需要重跑的原因；null＝可以定案。只給草稿用，已定案的薪資單不檢查。 */
export async function outdatedDraftReason(
  tenantId: string,
  employeeId: string,
  period: string,
  breakdown: unknown,
): Promise<string | null> {
  const b = (breakdown ?? {}) as { ruleConfigVersion?: unknown; insuredSalary?: unknown }
  const { rules, version } = await loadRuleConfigFor(tenantId, period)
  // 執行薪資時記下的規則版本；2026-12-24 以前的草稿沒有這一欄，靠下面的勞健保資訊判斷。
  if (b.ruleConfigVersion !== undefined && b.ruleConfigVersion !== version) return "薪資規則已更新"
  const statutory = rules.insurance?.statutory
  if (!statutory) return null
  const insured = b.insuredSalary as { effectiveFrom?: unknown; laborDays?: unknown; healthCharged?: unknown } | undefined
  // 沒有投保薪資或計費日數＝改用法定勞健保之前算的草稿。
  if (!insured || insured.effectiveFrom !== statutory.effectiveFrom || typeof insured.laborDays !== "number") return "勞健保算法已更新"
  const now = insuranceCoverageFor(period, (await loadInsuredPeriods(tenantId, [employeeId])).get(employeeId))
  if (now.laborDays !== insured.laborDays || now.healthCharged !== insured.healthCharged) return "員工的到職日或離職日有異動，勞健保計費日數不同"
  return null
}

/* ------------------------------------------------- 2. 與月表核准時的金額比對 --- */

export interface ApprovedAmountDiff {
  employeeId: string
  /** 核准時、現在的實發（含代墊）。 */
  approvedNet: number
  currentNet: number
  /** 不同的項目（一定至少一項）。 */
  items: Array<{ label: string; approved: number; current: number }>
}

/** 月表快照的金額（SheetMoney）vs 薪資單 breakdown；相同、或核准時沒有金額可比 → null。純函式。 */
export function approvedAmountDiffOf(employeeId: string, snapshotMoney: unknown, breakdown: unknown): ApprovedAmountDiff | null {
  const m = snapshotMoney as Record<string, unknown> | null | undefined
  const b = (breakdown ?? {}) as Record<string, unknown>
  if (!m) return null
  const approvedNet = num(m.netPlusExpenses) ?? num(m.net)
  const currentNet = num(b.net)
  if (approvedNet === null || currentNet === null) return null
  const items: ApprovedAmountDiff["items"] = []
  const compare = (label: string, approved: number | null, current: number | null) => {
    if (approved !== null && current !== null && Math.abs(approved - current) >= 0.005) items.push({ label, approved, current })
  }
  compare("應發", num(m.gross), num(b.gross))
  compare("勞保", num(m.laborInsurance), num(b.laborInsurance))
  compare("健保", num(m.healthInsurance), num(b.healthInsurance))
  compare("應扣合計", num(m.totalDeductions), num(b.totalDeductions))
  compare("實發", approvedNet, currentNet)
  return items.length > 0 ? { employeeId, approvedNet, currentNet, items } : null
}

/** 「實發 核准時 42,000、現在 40,299（勞保 0→1,050、健保 0→651）」。 */
export function approvedDiffText(d: ApprovedAmountDiff): string {
  const yuan = (n: number) => n.toLocaleString("zh-TW")
  const detail = d.items.filter((i) => i.label !== "實發").map((i) => `${i.label} ${yuan(i.approved)}→${yuan(i.current)}`)
  return `實發 核准時 ${yuan(d.approvedNet)}、現在 ${yuan(d.currentNet)}${detail.length > 0 ? `（${detail.join("、")}）` : ""}`
}

/** 該員工該月已核准月表的快照金額；沒有核准月表（或資料表未套用）→ null。 */
export async function loadApprovedMoney(tenantId: string, employeeId: string, period: string): Promise<unknown> {
  const { data, error } = await supabaseAdmin
    .from("attendance_sheets")
    .select("snapshot")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("period", period)
    .in("status", ["approved", "locked"])
    .limit(1)
  if (error) {
    if (!isMissingTableError(error)) throw new Error(`finalize (attendance_sheets): ${error.message}`)
    warnSchemaGapOnce("attendance_sheets", error)
    return null
  }
  return ((data ?? [])[0] as { snapshot?: { money?: unknown } | null } | undefined)?.snapshot?.money ?? null
}
