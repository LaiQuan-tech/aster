import { otherIncomeSupplementaryPremium } from "@hr/rules"
import { columnsExist } from "../lib/schema-compat.js"

/**
 * 非員工所得：扣繳稅額、二代健保補充保費由系統算，人資可以改（sql/0213，2026-12-27 業主規則
 * 「系統算的金額都要能手動改；保留系統數字、必填原因、之後重算不蓋掉手改」）。
 *
 *   tax_withheld / supplementary_premium            最終數字——申報匯出讀這兩欄
 *   calculated_tax_withheld / calculated_supplementary_premium  系統數字——改給付金額或扣繳率時只重算這兩欄
 *   withhold_rate      扣繳率（重算系統數字要用）
 *   override_reason    手改原因；NULL＝沒改過
 *
 * 舊資料（新欄位都是 NULL）＝沒改過：系統數字就是現有數字，扣繳率由「扣繳 ÷ 金額」反推。
 * 這兩個數字是依法要扣的，改了不擋，但回 warnings 讓畫面提醒。金額欄位：給付金額最多兩位小數；扣繳、補充保費只能整數元。
 * 鎖：給付日所在月份已發薪鎖定就不能修改（新增不擋）。同一批的另外兩處——特休折現擋「薪資單已定稿、該月已發薪鎖定」；
 * 加班超額另計不擋鎖定月份，只擋已付款與作廢中（services/overtime-override.ts）。
 */
export const NEI_BASE_COLS = "id, tenant_id, payee_name, id_number, income_type, amount, tax_withheld, supplementary_premium, pay_date, note, created_at"
export const NEI_OVERRIDE_COLS = "calculated_tax_withheld, calculated_supplementary_premium, withhold_rate, override_reason, overridden_by_emp_id, overridden_at, updated_at"

export const neiHasOverride = () => columnsExist("non_employee_income", NEI_OVERRIDE_COLS)
export const neiCols = async () => ((await neiHasOverride()) ? `${NEI_BASE_COLS}, ${NEI_OVERRIDE_COLS}` : NEI_BASE_COLS)

export const NEI_STATUTORY_WARNING = "扣繳稅額和補充保費是依法要扣的金額，你改的數字和系統算的不一樣，申報會照你填的，請確認"

export interface NeiRow {
  id: string
  payee_name: string
  id_number: string | null
  income_type: string | null
  amount: string | number
  tax_withheld: string | number
  supplementary_premium: string | number
  pay_date: string | null
  note: string | null
  created_at: string
  calculated_tax_withheld?: string | number | null
  calculated_supplementary_premium?: string | number | null
  withhold_rate?: string | number | null
  override_reason?: string | null
  overridden_at?: string | null
}

const n = (v: unknown): number => {
  const x = Number(v ?? 0)
  return Number.isFinite(x) ? x : 0
}

/** 系統算的兩個數字。 */
export function calculateNei(amount: number, withholdRate: number): { tax: number; premium: number } {
  return { tax: Math.round(amount * withholdRate), premium: otherIncomeSupplementaryPremium(amount) }
}

/** 現有這一列的系統數字與扣繳率（舊資料：系統數字＝現有數字、扣繳率反推）。 */
export function systemOf(row: NeiRow): { tax: number; premium: number; rate: number } {
  const amount = n(row.amount)
  const tax = row.calculated_tax_withheld != null ? n(row.calculated_tax_withheld) : n(row.tax_withheld)
  const premium = row.calculated_supplementary_premium != null ? n(row.calculated_supplementary_premium) : n(row.supplementary_premium)
  const rate = row.withhold_rate != null ? n(row.withhold_rate) : amount > 0 ? tax / amount : 0
  return { tax, premium, rate }
}

export interface NeiAmountInput {
  amount?: number
  withholdRate?: number
  /** undefined＝沒動；null＝還原成系統數字；數字＝改成這個數。 */
  taxWithheld?: number | null
  supplementaryPremium?: number | null
  overrideReason?: string | null
}

export type NeiAmounts =
  | { ok: true; amount: number; rate: number; calcTax: number; calcPremium: number; tax: number; premium: number; overridden: boolean; reason: string | null }
  | { ok: false; error: "override_reason_required"; message: string }

/**
 * 算出要存的數字。`row`＝現有的列（新增時為 null）。
 * 沒指定扣繳／補充保費時：這一欄之前手改過 → 留著手改的數字（只更新系統數字）；沒改過 → 跟著系統數字走。
 */
export function resolveNeiAmounts(row: NeiRow | null, input: NeiAmountInput): NeiAmounts {
  const before = row ? systemOf(row) : null
  const amount = input.amount ?? (row ? n(row.amount) : 0)
  const rate = input.withholdRate ?? before?.rate ?? 0
  // 金額、扣繳率都沒動就沿用原本的系統數字（舊資料反推的扣繳率有小數誤差，不重算）。
  const untouched = !!before && input.amount === undefined && input.withholdRate === undefined
  const calc = untouched ? { tax: before.tax, premium: before.premium } : calculateNei(amount, rate)
  const pick = (given: number | null | undefined, current: unknown, currentSystem: number | undefined, next: number) => {
    if (given === null) return next
    if (given !== undefined) return given
    return row && currentSystem !== undefined && n(current) !== currentSystem ? n(current) : next
  }
  const tax = pick(input.taxWithheld, row?.tax_withheld, before?.tax, calc.tax)
  const premium = pick(input.supplementaryPremium, row?.supplementary_premium, before?.premium, calc.premium)
  const overridden = tax !== calc.tax || premium !== calc.premium
  const reason = overridden ? input.overrideReason?.trim() || row?.override_reason?.trim() || null : null
  if (overridden && !reason) return { ok: false, error: "override_reason_required", message: "改了系統算的扣繳稅額或補充保費，請寫明原因" }
  return { ok: true, amount, rate, calcTax: calc.tax, calcPremium: calc.premium, tax, premium, overridden, reason }
}

/** 回給畫面的一列：最終數字、系統數字、有沒有改過。 */
export function toNeiView(row: NeiRow) {
  const system = systemOf(row)
  return {
    id: row.id,
    payee_name: row.payee_name,
    id_number: row.id_number,
    income_type: row.income_type,
    amount: row.amount,
    tax_withheld: row.tax_withheld,
    supplementary_premium: row.supplementary_premium,
    pay_date: row.pay_date,
    note: row.note,
    created_at: row.created_at,
    calculated_tax_withheld: system.tax,
    calculated_supplementary_premium: system.premium,
    withhold_rate: Math.round(system.rate * 10_000) / 10_000,
    override_reason: row.override_reason ?? null,
    overridden_at: row.overridden_at ?? null,
  }
}
