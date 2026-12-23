/**
 * 月中到職／離職的勞健保計費說明（2026-12-24）：薪資單、寄出的薪資條、出勤月表共用。純函式。
 * 整月在保（勞保 30 日、健保照繳）與舊薪資單（沒有計費日數）→ 不帶欄位、不加字，版面與以前相同。
 */
export interface PartialInsurance {
  laborInsuranceDays?: number
  healthInsuranceExempt?: true
}

/** 薪資單 breakdown.insuredSalary → 不足整月時的兩個欄位。 */
export function partialInsuranceOf(insuredSalary: unknown): PartialInsurance {
  const s = insuredSalary as { laborDays?: unknown; healthCharged?: unknown } | null | undefined
  return {
    ...(typeof s?.laborDays === "number" && s.laborDays < 30 ? { laborInsuranceDays: s.laborDays } : {}),
    ...(s?.healthCharged === false ? { healthInsuranceExempt: true as const } : {}),
  }
}

/** 接在「勞保費」「健保費」後面的字；整月在保＝空字串。 */
export function insuranceDaysNote(p: PartialInsurance | null | undefined): { labor: string; health: string } {
  return {
    labor: p?.laborInsuranceDays !== undefined ? `（計費 ${p.laborInsuranceDays} 日）` : "",
    health: p?.healthInsuranceExempt ? "（本月免繳）" : "",
  }
}
