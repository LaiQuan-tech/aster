import { supabaseAdmin } from "../lib/supabase.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { writeAuditLog } from "./audit.js"

/**
 * 考核結果連動獎金（2026-12-27 業主決策）。
 * 設定存 tenants.features.kpiBonus：{ enabled, baseAmount, tiers:[{minScore, grade, coefficient}] }
 * 預設啟用、基準金額 10,000、A(≥90)×1.5／B(≥80)×1／C(≥70)×0.5／D(<70)×0，管理員可調。
 * 考核定案時依總分算獎金，寫成一筆薪資加減項（payroll_adjustments，課稅）進對應月份薪資，
 * label 帶考核期間／等級／分數、note 帶考核 id——薪資明細可追溯回考核。
 * 同一考核只產生一次（note 含 review id 先查），金額 0 不產生。
 */

export interface KpiBonusTier {
  minScore: number
  grade: string
  coefficient: number
}
export interface KpiBonusSettings {
  enabled: boolean
  baseAmount: number
  tiers: KpiBonusTier[]
}

export const DEFAULT_KPI_BONUS: KpiBonusSettings = {
  enabled: true,
  baseAmount: 10_000,
  tiers: [
    { minScore: 90, grade: "A", coefficient: 1.5 },
    { minScore: 80, grade: "B", coefficient: 1 },
    { minScore: 70, grade: "C", coefficient: 0.5 },
    { minScore: 0, grade: "D", coefficient: 0 },
  ],
}

export function kpiBonusSettingsOf(features: unknown): KpiBonusSettings {
  const raw = (features as { kpiBonus?: Record<string, unknown> } | null | undefined)?.kpiBonus
  if (!raw || typeof raw !== "object") return DEFAULT_KPI_BONUS
  const tiersRaw = Array.isArray(raw.tiers) ? raw.tiers : []
  const tiers = tiersRaw
    .filter((t): t is Record<string, unknown> => !!t && typeof t === "object")
    .map((t) => ({
      minScore: Number(t.minScore),
      grade: String(t.grade ?? "").slice(0, 10),
      coefficient: Number(t.coefficient),
    }))
    .filter((t) => Number.isFinite(t.minScore) && t.grade && Number.isFinite(t.coefficient) && t.coefficient >= 0)
    .sort((a, b) => b.minScore - a.minScore)
  return {
    enabled: raw.enabled !== false,
    baseAmount: Number.isFinite(Number(raw.baseAmount)) && Number(raw.baseAmount) >= 0 ? Number(raw.baseAmount) : DEFAULT_KPI_BONUS.baseAmount,
    tiers: tiers.length > 0 ? tiers : DEFAULT_KPI_BONUS.tiers,
  }
}

/** 總分 → 等級與獎金金額（純函式）。 */
export function kpiBonusForScore(settings: KpiBonusSettings, totalScore: number): { grade: string; coefficient: number; amount: number } {
  const tier = settings.tiers.find((t) => totalScore >= t.minScore) ?? settings.tiers[settings.tiers.length - 1]
  if (!tier) return { grade: "-", coefficient: 0, amount: 0 }
  return { grade: tier.grade, coefficient: tier.coefficient, amount: Math.round(settings.baseAmount * tier.coefficient) }
}

/** 考核期間 → 獎金入薪資的月份：YYYY-MM 用該月、YYYY-Qn 用季末月、其他用本月（台北）。 */
export function kpiBonusPeriod(reviewPeriod: string, today = new Date()): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(reviewPeriod.trim())
  if (m) return `${m[1]}-${m[2]}`
  const q = /^(\d{4})-Q([1-4])$/i.exec(reviewPeriod.trim())
  if (q) return `${q[1]}-${String(Number(q[2]) * 3).padStart(2, "0")}`
  const taipei = new Date(today.getTime() + 8 * 3600_000)
  return `${taipei.getUTCFullYear()}-${String(taipei.getUTCMonth() + 1).padStart(2, "0")}`
}

export interface KpiBonusResult {
  enabled: boolean
  grade: string
  coefficient: number
  amount: number
  period: string
  adjustmentId: string | null
  /** 已產生過／金額 0／未啟用時說明原因。 */
  skipped?: string
}

/** 定案後產生考核獎金加減項；失敗不擋定案（回 skipped 原因，HR 可人工補）。 */
export async function grantKpiBonus(
  tenantId: string,
  review: { id: string; employee_id: string; period: string; total_score: number | string | null },
  actorEmpId: string | null,
): Promise<KpiBonusResult> {
  const { data } = await readTenantFeatures(tenantId)
  const settings = kpiBonusSettingsOf(data?.features)
  const score = Number(review.total_score ?? 0)
  const { grade, coefficient, amount } = kpiBonusForScore(settings, score)
  const period = kpiBonusPeriod(review.period)
  const base: KpiBonusResult = { enabled: settings.enabled, grade, coefficient, amount, period, adjustmentId: null }
  if (!settings.enabled) return { ...base, skipped: "考核獎金連動已關閉" }
  if (amount <= 0) return { ...base, skipped: `等級 ${grade} 係數 ${coefficient}，獎金 0 元不產生` }
  const note = `考核連動獎金：kpi_review=${review.id} period=${review.period} score=${score} grade=${grade} coefficient=${coefficient} base=${settings.baseAmount}`
  try {
    const { data: existing } = await supabaseAdmin
      .from("payroll_adjustments")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("employee_id", review.employee_id)
      .like("note", `%kpi_review=${review.id}%`)
      .is("deleted_at", null)
      .maybeSingle()
    if (existing) return { ...base, adjustmentId: (existing as { id: string }).id, skipped: "已產生過，不重複" }
    const { data: inserted, error } = await supabaseAdmin
      .from("payroll_adjustments")
      .insert({
        tenant_id: tenantId,
        employee_id: review.employee_id,
        period,
        label: `考核獎金（${review.period} ${grade} ${score}分）`.slice(0, 100),
        amount,
        taxable: true,
        related_period: /^\d{4}-(0[1-9]|1[0-2])$/.test(review.period) ? review.period : null,
        note,
        created_by_emp_id: actorEmpId,
      })
      .select("id")
      .single()
    if (error || !inserted) return { ...base, skipped: `獎金寫入失敗（要確認）：${error?.message ?? "unknown"}` }
    await writeAuditLog({
      tenantId,
      tableName: "payroll_adjustments",
      recordId: (inserted as { id: string }).id,
      action: "INSERT",
      newRow: { kpiReviewId: review.id, grade, coefficient, amount, period },
      actorEmpId,
      context: `考核定案連動獎金：${review.period} ${grade}（${score} 分）→ ${amount} 元進 ${period} 薪資`,
    })
    return { ...base, adjustmentId: (inserted as { id: string }).id }
  } catch (err) {
    return { ...base, skipped: `獎金寫入失敗（要確認）：${err instanceof Error ? err.message : String(err)}` }
  }
}
