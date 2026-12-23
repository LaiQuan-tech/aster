import { insuranceCoverageFor, pensionDaysFor, type FixedAllowanceInput, type RuleConfig, type SalaryStructure } from "@hr/rules"
import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { applyEmployeeSalaryPolicy, applyNightPolicy } from "./employee-features.js"
import { sha256Hex, stableStringify } from "./mcp/crypto.js"
import { buildPayrollInputs } from "./payroll-inputs.js"

/**
 * 薪資單定案前的兩項比對（2026-12-24）：
 *   1. payslipInputsRef：草稿算完之後，規則、薪資設定、津貼、計費日數有沒有變 → 變了一定要重跑薪資，不能確認放行
 *   2. approvedAmountDiffOf：草稿金額和月表核准快照不同 → 列出差異，HR 確認後才放行（不自動退回重簽）
 */

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/* ----------------------------------------------- 1. 計算輸入有沒有變 --- */

/** 草稿 breakdown.inputsRef：執行薪資當下各組輸入的摘要；定案時重新讀一次比對。 */
export interface PayslipInputsRef {
  rules: string
  salary: string
  allowances: string
  coverage: string
}

const REASONS: Array<[keyof PayslipInputsRef, string]> = [
  ["rules", "薪資規則已更新"],
  ["salary", "員工的本薪、投保薪資、眷屬人數、勞健保公司負擔、不適用就業保險、待扣回預支等薪資設定有異動"],
  ["allowances", "津貼、補貼或隨薪資給付的代墊款有異動"],
  ["coverage", "員工的到職日或離職日有異動，勞健保或勞退計費日數不同"],
]

/** 金額加總的浮點尾數會隨資料列順序不同（0.1＋0.2＋0.3），取摘要前先去掉，否則沒改東西也會被當成過期。 */
function dropFloatNoise(v: unknown): unknown {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v
  if (Array.isArray(v)) return v.map(dropFloatNoise)
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, dropFloatNoise(x)]))
  return v
}

/** 純函式。salary＝已套用員工個人設定、直接交給引擎的那一份；rules＝引擎實際用的規則。 */
export function payslipInputsRef(i: {
  period: string
  rules: RuleConfig
  salary: SalaryStructure
  fixedAllowances: readonly FixedAllowanceInput[]
  /** 定額補貼、隨薪資給付的代墊款。 */
  allowances: number
  expenses: number
}): PayslipInputsRef {
  const hash = (v: unknown) => sha256Hex(stableStringify(dropFloatNoise(v))).slice(0, 16)
  const { insuredPeriod, ...salary } = i.salary
  const fixed = i.fixedAllowances.map((f) => stableStringify(dropFloatNoise(f))).sort()
  return {
    rules: hash(i.rules),
    salary: hash(salary),
    allowances: hash([fixed, i.allowances, i.expenses]),
    // 只看計費日數：補填很久以前的到職日不影響金額，不必重跑。
    coverage: hash([insuranceCoverageFor(i.period, insuredPeriod), pensionDaysFor(i.period, insuredPeriod)]),
  }
}

/** 現在重跑薪資會用的輸入摘要；沒有薪資設定＝null。 */
export async function currentInputsRef(tenantId: string, employeeId: string, period: string): Promise<PayslipInputsRef | null> {
  const now = await buildPayrollInputs(tenantId, employeeId, period)
  if (!now.salary) return null
  return payslipInputsRef({
    period,
    rules: applyNightPolicy(now.features, [], now.rules).rules,
    salary: applyEmployeeSalaryPolicy(now.features, now.salary),
    fixedAllowances: now.fixedAllowances ?? [],
    allowances: now.allowances,
    expenses: now.expenses,
  })
}

export interface DraftReview {
  /** 需要重跑薪資的原因；null＝可以定案。 */
  outdated: string | null
  approvedDiff: ApprovedAmountDiff | null
}

/** 草稿定案前的檢查（已定案的薪資單不用）。沒有摘要的草稿＝這個檢查上線前算的，一律視為過期。 */
export async function reviewDraft(tenantId: string, employeeId: string, period: string, breakdown: unknown): Promise<DraftReview> {
  const approvedDiff = approvedAmountDiffOf(employeeId, await loadApprovedMoney(tenantId, employeeId, period), breakdown)
  const ref = (breakdown as { inputsRef?: PayslipInputsRef } | null)?.inputsRef
  if (!ref) return { outdated: "薪資算法已更新", approvedDiff }
  const current = await currentInputsRef(tenantId, employeeId, period)
  if (!current) return { outdated: "員工目前沒有薪資設定", approvedDiff }
  return { outdated: REASONS.find(([key]) => ref[key] !== current[key])?.[1] ?? null, approvedDiff }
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
  compare("勞退自提", num(m.pensionVoluntary), num(b.pensionVoluntary))
  compare("應扣合計", num(m.totalDeductions), num(b.totalDeductions))
  compare("實發", approvedNet, currentNet)
  return items.length > 0 ? { employeeId, approvedNet, currentNet, items } : null
}

/** HR 看過的差異和現在的是不是同一筆（人、核准與現在金額、每個項目都相同）。 */
export function sameApprovedDiff(seen: ApprovedAmountDiff, now: ApprovedAmountDiff): boolean {
  return stableStringify(seen) === stableStringify(now)
}

/** 「實發 核准時 42,000、現在 40,299（勞保 0→1,050、健保 0→651）」。 */
export function approvedDiffText(d: ApprovedAmountDiff): string {
  const yuan = (n: number) => n.toLocaleString("zh-TW")
  const detail = d.items.filter((i) => i.label !== "實發").map((i) => `${i.label} ${yuan(i.approved)}→${yuan(i.current)}`)
  return `實發 核准時 ${yuan(d.approvedNet)}、現在 ${yuan(d.currentNet)}${detail.length > 0 ? `（${detail.join("、")}）` : ""}`
}

/** 該員工該月已核准月表的快照金額；沒有核准月表（或資料表未套用）→ null。 */
async function loadApprovedMoney(tenantId: string, employeeId: string, period: string): Promise<unknown> {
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
