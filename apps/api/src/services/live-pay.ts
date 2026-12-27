import { type AttendanceDay, type PayrollMethod, type PayslipBreakdown } from "@hr/rules"
import { computePayslip } from "./premium-override.js"
import { monthRangeKeys } from "../lib/tz.js"
import { logger } from "../lib/logger.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { applyEmployeeSalaryPolicy, applyNightPolicy } from "./employee-features.js"
import { loadEngineDays } from "./payroll-days.js"
import { loadPayrollInputs, relabelLeaveLines, toSalaryStructure, todayDateString } from "./payroll-inputs.js"

/**
 * 即時薪資（月結發薪頁「即時薪資」欄，2026-12-27）：HR 不必等月底執行薪資，平常就能看每個人本月目前算出來的金額，
 * 用來核對系統有沒有算對。
 *
 * **只算不存**：不寫薪資單、不改任何資料、不發通知。這支裡只有 select。
 *
 * **和正式結算同一支引擎、同一份輸入**（POST /payroll/run，routes/payroll.ts）：
 *   loadPayrollInputs（規則、薪資設定、調薪、眷屬、報銷、預支、加減項、固定津貼、假別比例）
 *   → loadEngineDays（已核准月表用快照，其餘讀 attendance_days；未核准加班、遲到免扣同一套）
 *   → applyNightPolicy／applyEmployeeSalaryPolicy／toSalaryStructure → computePayslip → relabelLeaveLines
 * 參數的組法逐項照 routes/payroll.ts 的 engineArgs；測試 live-pay.test.ts「和執行薪資的結果一致」會拿兩邊的數字比對，
 * 那邊改了組法、這邊沒跟上就會失敗。
 *
 * 和正式結算不同的地方（都是因為這裡不能寫資料、也不該擋人）：
 *   • 不補法定假別（ensureStatutoryLeaveTypes 會寫資料）；假別主檔有缺時，正式結算會先補齊再算。
 *   • 不看執行前的閘門（月表有未說明異常、月表未核准等）：正式結算會略過那些人，這裡照算給 HR 看。
 *   • 已鎖定的月份照算（正式結算會回 period_closed）。
 *
 * 金額的時間範圍：出勤資料是「現在庫裡這個月有的」，本月就是算到今天；之後才發生的打卡還沒有資料。
 * 月薪制的本薪、勞健保、勞退是整月的金額（引擎本來就不按天折算），加班與扣款才隨出勤累計。
 */

export type LivePayState = "current" | "past" | "future"
export type LivePayStatus = "ok" | "no_salary" | "wage_missing"

/** 核對用的一列金額；live＝即時算、payslip＝薪資單上的（沒有薪資單＝null）。 */
export interface LivePayItem {
  key: LivePayItemKey
  label: string
  live: number
  payslip: number | null
  /** 有薪資單且兩邊不同。 */
  differs: boolean
}

export type LivePayItemKey =
  | "base"
  | "overtimePay"
  | "nightPay"
  | "attendanceBonus"
  | "allowances"
  | "otherAdditions"
  | "gross"
  | "leaveDeduction"
  | "lateEarlyDeduction"
  | "laborInsurance"
  | "healthInsurance"
  | "pensionVoluntary"
  | "otherDeductions"
  | "totalDeductions"
  | "net"

export interface LivePayEmployee {
  employeeId: string
  /** ok＝算得出來；no_salary＝還沒有薪資資料；wage_missing＝薪資設定不完整（引擎不猜時薪）。 */
  status: LivePayStatus
  method?: PayrollMethod
  net?: number
  gross?: number
  totalDeductions?: number
  /** 核對用的金額列（本薪、加班費…實發）。 */
  items?: LivePayItem[]
  /** 引擎的完整明細（與薪資單 breakdown 同形狀），畫面用薪資單明細元件呈現。 */
  breakdown?: PayslipBreakdown
  /** 這個人最後一筆出勤資料的日期（不晚於 asOf）；沒有出勤資料＝null。 */
  dataThrough?: string | null
  /** 日期晚於 asOf 的出勤資料天數（例如已核准的未來請假）；正式結算現在執行也會算進去。 */
  futureDays?: number
  /** 出勤月表已核准：出勤照核准當下的內容算（和正式結算相同）。 */
  fromApprovedSheet?: boolean
  /** 這個月已有的薪資單（草稿或已定案）；沒有＝null。 */
  payslip?: { id: string; status: string; net: number | null; matches: boolean; differences: LivePayItem[] } | null
}

export interface LivePayResult {
  period: string
  state: LivePayState
  /** 算到哪一天：本月＝今天；過去月份＝月底；未來月份＝null。 */
  asOf: string | null
  computedAt: string
  employees: LivePayEmployee[]
}

const ITEM_LABEL: Record<LivePayItemKey, string> = {
  base: "本薪",
  overtimePay: "加班費",
  nightPay: "夜間加給",
  attendanceBonus: "全勤獎金",
  allowances: "津貼",
  otherAdditions: "其他加項",
  gross: "應發",
  leaveDeduction: "請假扣款",
  lateEarlyDeduction: "遲到早退扣款",
  laborInsurance: "勞保",
  healthInsurance: "健保",
  pensionVoluntary: "勞退自提",
  otherDeductions: "其他扣項",
  totalDeductions: "扣款合計",
  net: "實發",
}
const ITEM_ORDER = Object.keys(ITEM_LABEL) as LivePayItemKey[]

const num = (v: unknown): number => {
  const x = typeof v === "number" ? v : Number(v ?? 0)
  return Number.isFinite(x) ? x : 0
}
const round2 = (v: number) => Math.round(v * 100) / 100

/**
 * 從一份 breakdown（即時算的、或薪資單存的）取出核對用的金額。純函式；缺的欄位當 0（舊薪資單沒有的欄位）。
 *   津貼＝定額補貼＋固定津貼合計；其他加項＝課稅補發＋不課稅補發＋代墊／報銷；其他扣項＝扣回＋預支扣回。
 */
export function payItemAmounts(b: Partial<PayslipBreakdown> | null | undefined): Record<LivePayItemKey, number> {
  const x = (b ?? {}) as Partial<PayslipBreakdown>
  return {
    base: num(x.base),
    overtimePay: num(x.overtimePay),
    nightPay: num(x.nightPay),
    attendanceBonus: num(x.attendanceBonus),
    allowances: round2(num(x.allowances) + num(x.fixedAllowancesTotal)),
    otherAdditions: round2(num(x.adjustmentEarnings) + num(x.adjustmentNonTaxable) + num(x.expenses)),
    gross: num(x.gross),
    leaveDeduction: num(x.leaveDeduction),
    lateEarlyDeduction: num(x.lateEarlyDeduction),
    laborInsurance: num(x.laborInsurance),
    healthInsurance: num(x.healthInsurance),
    pensionVoluntary: num(x.pensionVoluntary),
    otherDeductions: round2(num(x.adjustmentDeductions) + num(x.advance)),
    totalDeductions: num(x.totalDeductions),
    net: num(x.net),
  }
}

/** 兩邊差不到 1 分錢當相同（jsonb 來回的浮點誤差）。 */
const differs = (a: number, b: number) => Math.abs(a - b) >= 0.005

interface StoredPayslip {
  id: string
  employee_id: string
  status: string
  base: unknown
  overtime_pay: unknown
  gross: unknown
  breakdown: Partial<PayslipBreakdown> | null
}

/**
 * 即時算的金額和薪資單逐項比對。純函式。
 * 薪資單沒有明細（很舊的資料，breakdown 沒有 net）→ 只比資料表欄位有的本薪、加班費、應發。
 */
export function compareWithPayslip(live: PayslipBreakdown, slip: StoredPayslip | undefined): { items: LivePayItem[]; payslip: LivePayEmployee["payslip"] } {
  const liveAmounts = payItemAmounts(live)
  const hasDetail = !!slip && typeof slip.breakdown?.net === "number"
  const stored = slip ? payItemAmounts(hasDetail ? slip.breakdown : { base: num(slip.base), overtimePay: num(slip.overtime_pay), gross: num(slip.gross) }) : null
  const comparable = (key: LivePayItemKey) => hasDetail || key === "base" || key === "overtimePay" || key === "gross"
  const items = ITEM_ORDER.map((key): LivePayItem => {
    const other = stored && comparable(key) ? stored[key] : null
    return { key, label: ITEM_LABEL[key], live: liveAmounts[key], payslip: other, differs: other !== null && differs(liveAmounts[key], other) }
  })
  if (!slip) return { items, payslip: null }
  const differences = items.filter((i) => i.differs)
  return {
    items,
    payslip: { id: slip.id, status: slip.status, net: hasDetail ? num(slip.breakdown?.net) : null, matches: differences.length === 0, differences },
  }
}

/** period 相對於今天：本月／過去／未來。純函式。 */
export function livePayStateOf(period: string, today: string): LivePayState {
  const current = today.slice(0, 7)
  return period === current ? "current" : period < current ? "past" : "future"
}

/**
 * 全公司這個月的即時薪資。一次批次載入（和正式結算同一組批次查詢），不逐人查。
 * today 可注入（測試用）；預設＝台北時間今天。
 */
export async function computeLivePay(tenantId: string, period: string, today: string = todayDateString()): Promise<LivePayResult> {
  const state = livePayStateOf(period, today)
  const computedAt = new Date().toISOString()
  // 未來月份：還沒有出勤可算，不顯示（也不查任何資料）。
  if (state === "future") return { period, state, asOf: null, computedAt, employees: [] }
  const asOf = state === "current" ? today : monthRangeKeys(period).to

  // 與正式結算相同：不指定員工＝這家公司所有有薪資設定的人。
  const inputs = await loadPayrollInputs(tenantId, period)
  const salaries = Array.from(inputs.salaryByEmployee.values())
  const employeeIds = salaries.map((s) => s.employee_id)

  const [engineDays, slipsRes, employeesRes] = await Promise.all([
    employeeIds.length > 0
      ? loadEngineDays(tenantId, period, employeeIds, {
          rules: inputs.rules,
          leaveRatesOf: (id) => inputs.leavePayByEmployee?.get(id) ?? inputs.deductRateByCode,
        })
      : null,
    supabaseAdmin.from("payslips").select("id, employee_id, status, base, overtime_pay, gross, breakdown").eq("tenant_id", tenantId).eq("period", period),
    // 沒有薪資資料的人也要回一列（畫面顯示「還沒有薪資資料」，不是 0）。
    supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId),
  ])
  if (slipsRes.error) throw new Error(`computeLivePay (payslips): ${slipsRes.error.message}`)
  if (employeesRes.error) throw new Error(`computeLivePay (employees): ${employeesRes.error.message}`)
  const slipByEmployee = new Map<string, StoredPayslip>()
  for (const row of (slipsRes.data ?? []) as unknown as StoredPayslip[]) slipByEmployee.set(row.employee_id, row)

  const employees: LivePayEmployee[] = []
  for (const sal of salaries) {
    const id = sal.employee_id
    const days: AttendanceDay[] = engineDays?.daysByEmployee.get(id) ?? []
    // ↓ 逐項照 routes/payroll.ts POST /payroll/run 的 engineArgs。
    const features = inputs.featuresByEmployee?.get(id)
    const policy = applyNightPolicy(features, days, inputs.rules)
    const salaryInput = applyEmployeeSalaryPolicy(
      features,
      toSalaryStructure(sal, inputs.dependentsByEmployee.get(id) ?? 0, inputs.advanceRecoveryByEmployee.get(id) ?? 0),
    )
    let breakdown: PayslipBreakdown
    try {
      breakdown = computePayslip(
        policy.days,
        salaryInput,
        policy.rules,
        inputs.expensesByEmployee.get(id) ?? 0,
        inputs.allowancesByEmployee.get(id) ?? 0,
        inputs.adjustmentsByEmployee.get(id) ?? [],
        { fixedAllowances: inputs.fixedAllowancesByEmployee?.get(id) ?? [], period },
      )
    } catch (err) {
      // 引擎不猜時薪（時薪制沒填時薪、或本薪與時薪都沒有）：正式結算會略過這個人，這裡回報「薪資設定不完整」。
      logger.warn({ err, tenantId, employeeId: id, period }, "live pay: wage missing")
      employees.push({ employeeId: id, status: "wage_missing" })
      continue
    }
    relabelLeaveLines(breakdown, inputs.leaveNameByCode)
    const dates = days.map((d) => d.date).sort()
    const past = dates.filter((d) => d <= asOf)
    const { items, payslip } = compareWithPayslip(breakdown, slipByEmployee.get(id))
    employees.push({
      employeeId: id,
      status: "ok",
      method: salaryInput.method ?? inputs.rules.payroll.method,
      net: breakdown.net,
      gross: breakdown.gross,
      totalDeductions: breakdown.totalDeductions,
      items,
      breakdown,
      dataThrough: past.length > 0 ? past[past.length - 1]! : null,
      futureDays: dates.length - past.length,
      fromApprovedSheet: engineDays?.fromSnapshot.has(id) ?? false,
      payslip,
    })
  }
  const withSalary = new Set(employeeIds)
  for (const row of (employeesRes.data ?? []) as Array<{ id: string }>) {
    if (!withSalary.has(row.id)) employees.push({ employeeId: row.id, status: "no_salary" })
  }
  return { period, state, asOf, computedAt, employees }
}
