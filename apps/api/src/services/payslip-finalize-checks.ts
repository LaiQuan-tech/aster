import { insuranceCoverageFor, pensionDaysFor, resolveOvertimeBeyondCap, resolvePayrollGates, type AttendanceDay, type FixedAllowanceInput, type RuleConfig, type SalaryStructure } from "@hr/rules"
import { allocateBeyondCap, beyondCapSettlementAmount } from "./attendance-sheets.js"
import { applyEmployeeSalaryPolicy, applyNightPolicy } from "./employee-features.js"
import { sha256Hex, stableStringify } from "./mcp/crypto.js"
import { capMinutesFor } from "./overtime-cap.js"
import { embeddedAdjustmentsOf } from "./payroll-adjustments.js"
import { loadEngineDays, payableDays } from "./payroll-days.js"
import { buildPayrollInputs } from "./payroll-inputs.js"

/**
 * 薪資單定案前的比對（2026-12-24）：
 *   1. payslipInputsRef：草稿算完之後，規則、薪資設定、津貼、計費日數、出勤與請假有沒有變 → 變了一定要重跑薪資，不能確認放行
 *   2. approvedAmountDiffOf：草稿金額和月表核准快照不同 → 列出差異，HR 確認後才放行（不自動退回重簽）
 *   3. dailyWageLeave：日薪制請假重複扣，HR 用加減項處理並確認後才放行
 *   4. unsettledBeyondCapMinutes：月表未核准、薪資單含加班上限外的加班費 → 不能定案（之後核准月表會再產生一次另計）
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
  attendance: string
}

const REASONS: Array<[keyof PayslipInputsRef, string]> = [
  ["rules", "薪資規則已更新"],
  ["salary", "員工的本薪、投保薪資、眷屬人數、勞健保公司負擔、不適用就業保險、待扣回預支等薪資設定有異動"],
  ["allowances", "津貼、補貼或隨薪資給付的代墊款有異動"],
  ["coverage", "員工的到職日或離職日有異動，勞健保或勞退計費日數不同"],
  ["attendance", "出勤或請假有異動"],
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
  /** 交給引擎的出勤資料（已套個人設定）。 */
  days: readonly AttendanceDay[]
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
    attendance: hash(payableDays(i.days, i.salary.method ?? i.rules.payroll.method)),
  }
}

/** 草稿內嵌的摘要 vs 現在的摘要（null＝沒有薪資設定）→ 需要重跑的原因；null＝沒變。純函式。 */
export function outdatedReasonOf(breakdown: unknown, now: PayslipInputsRef | null): string | null {
  const ref = (breakdown as { inputsRef?: PayslipInputsRef } | null)?.inputsRef
  if (!ref?.attendance) return "薪資算法已更新"
  if (!now) return "員工目前沒有薪資設定"
  return REASONS.find(([key]) => ref[key] !== now[key])?.[1] ?? null
}

/**
 * 月表還沒核准的人，薪資單裡「超過加班上限、之後核准月表會另行給付」的加班分鐘；0＝沒有。
 * 上限分配與另計金額都用月表核准的同一支函式；另計金額是 0（例如整段轉補休）不會重複給付，也算沒有。
 * days＝attendance_days 的加班（未扣上限外、未套個人設定）。純函式。
 */
export function unsettledBeyondCapMinutes(inputs: Parameters<typeof beyondCapSettlementAmount>[0] & { rules: RuleConfig }, days: AttendanceDay[]): number {
  if (resolveOvertimeBeyondCap(inputs.rules) !== "settle_separately") return 0
  const beyond = allocateBeyondCap(
    days.map((d) => ({ date: d.date, effective: d.overtimeMinutes, dayType: d.dayType, ptoWork: d.ptoWork })),
    capMinutesFor(inputs.rules),
    Math.round(inputs.rules.payroll.dailyRegularHours * 60),
  )
  const minutes = [...beyond.values()].reduce((sum, m) => sum + m, 0)
  if (minutes === 0) return 0
  const capped = days.map((d) => {
    const m = beyond.get(d.date) ?? 0
    return m > 0 ? { ...d, overtimeMinutes: d.overtimeMinutes - m, overtimeBeyondCapMinutes: m } : d
  })
  return beyondCapSettlementAmount(inputs, capped, days).amount === 0 ? 0 : minutes
}

interface CurrentInputs {
  /** 沒有薪資設定＝null。 */
  ref: PayslipInputsRef | null
  /** 規則要求先核准月表，但現在沒有核准或鎖定的月表。 */
  sheetMissing: boolean
  approvedMoney: unknown
  unsettledBeyondCap: number
  gateScope: DraftReview["gateScope"]
}

async function loadCurrent(tenantId: string, employeeId: string, period: string): Promise<CurrentInputs> {
  const now = await buildPayrollInputs(tenantId, employeeId, period)
  const attendance = await loadEngineDays(tenantId, period, [employeeId], { rules: now.rules, leaveRatesOf: () => now.leavePay ?? now.deductRateByCode })
  const sheetMissing = resolvePayrollGates(now.rules).requireApprovedSheet && !attendance.fromSnapshot.has(employeeId)
  const approvedMoney = attendance.approvedMoneyByEmployee.get(employeeId) ?? null
  const unsettledBeyondCap = attendance.fromSnapshot.has(employeeId) ? 0 : unsettledBeyondCapMinutes(now, attendance.daysByEmployee.get(employeeId) ?? [])
  const gateScope = { rules: now.rules, employeeIds: [employeeId], unapprovedIds: attendance.fromSnapshot.has(employeeId) ? [] : [employeeId] }
  if (!now.salary) return { ref: null, sheetMissing, approvedMoney, unsettledBeyondCap, gateScope }
  const policy = applyNightPolicy(now.features, attendance.daysByEmployee.get(employeeId) ?? [], now.rules)
  const ref = payslipInputsRef({
    period,
    rules: policy.rules,
    days: policy.days,
    salary: applyEmployeeSalaryPolicy(now.features, now.salary),
    fixedAllowances: now.fixedAllowances ?? [],
    allowances: now.allowances,
    expenses: now.expenses,
  })
  return { ref, sheetMissing, approvedMoney, unsettledBeyondCap, gateScope }
}

/** 現在重跑薪資會用的輸入摘要；沒有薪資設定＝null。 */
export async function currentInputsRef(tenantId: string, employeeId: string, period: string): Promise<PayslipInputsRef | null> {
  return (await loadCurrent(tenantId, employeeId, period)).ref
}

/** 日薪制請假重複扣：多扣的金額、本期已補發（加減項的補發合計）。 */
export interface DailyWageLeave {
  employeeId: string
  doubleDeducted: number
  added: number
}

export interface DraftReview {
  /** 需要重跑薪資的原因；null＝可以定案。 */
  outdated: string | null
  approvedDiff: ApprovedAmountDiff | null
  dailyWageLeave: DailyWageLeave | null
  /** 月表未核准、薪資單含加班上限外的加班費（分鐘）；交給 finalizeGateConflict，0＝沒有。 */
  unsettledBeyondCap: number
  /** 交給 loadRunGates（payroll-run-check.ts）的範圍：這位員工現在能不能算薪資。 */
  gateScope: { rules: RuleConfig; employeeIds: string[]; unapprovedIds: string[] }
}

/** 草稿定案前的檢查（已定案的薪資單不用）。沒有摘要的草稿＝這個檢查上線前算的，一律視為過期。 */
export async function reviewDraft(tenantId: string, employeeId: string, period: string, breakdown: unknown): Promise<DraftReview> {
  const current = await loadCurrent(tenantId, employeeId, period)
  const outdated = (): string | null => {
    if (current.sheetMissing) return "出勤月表還沒核准，或核准後又重新開放（請先核准月表）"
    return outdatedReasonOf(breakdown, current.ref)
  }
  return {
    outdated: outdated(),
    approvedDiff: approvedAmountDiffOf(employeeId, current.approvedMoney, breakdown),
    dailyWageLeave: dailyWageLeaveOf(employeeId, breakdown),
    unsettledBeyondCap: current.unsettledBeyondCap,
    gateScope: current.gateScope,
  }
}

/** 薪資單 breakdown 的加減項補發合計（課稅與不課稅）。 */
const addedTotalOf = (breakdown: unknown): number =>
  embeddedAdjustmentsOf(breakdown).reduce((sum, a) => sum + Math.max(0, num(a.amount) ?? 0), 0)

function dailyWageLeaveOf(employeeId: string, breakdown: unknown): DailyWageLeave | null {
  const doubleDeducted = num((breakdown as { dailyWageDoubleDeducted?: unknown } | null)?.dailyWageDoubleDeducted) ?? 0
  return doubleDeducted > 0 ? { employeeId, doubleDeducted, added: addedTotalOf(breakdown) } : null
}

/** 「請假已從本俸少算、系統又扣了一次，多扣 1,600 元（…）」。 */
export function dailyWageLeaveText(doubleDeducted: number, breakdown: unknown): string {
  const yuan = (n: number) => n.toLocaleString("zh-TW")
  return `日薪制請假已從本俸少算、系統又扣了一次，多扣 ${yuan(doubleDeducted)} 元；請先用加減項（前期更正）補回並重新執行薪資，本期目前補發合計 ${yuan(addedTotalOf(breakdown))} 元`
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
