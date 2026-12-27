/**
 * 薪資明細逐假別彙總的顯示（2026-12-27）：breakdown.leaveSummary（引擎產出）
 * → 「生日假 1 天・全薪不扣款」「志工假 0.5 天・扣款 400」。
 * 後台工資清冊、員工薪資單、列印版共用；舊薪資單沒有 leaveSummary → 空陣列、不出區塊。
 */
export interface LeaveSummaryEntry {
  code: string;
  name?: string;
  minutes: number;
  hours: number;
  days: number;
  deductRates: number[];
  deduction: number;
  paidAmount: number;
}

export function leaveSummaryOf(breakdown: { leaveSummary?: unknown } | null | undefined): LeaveSummaryEntry[] {
  const raw = breakdown?.leaveSummary;
  if (!Array.isArray(raw)) return [];
  const out: LeaveSummaryEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    if (typeof e.code !== "string" || !(Number(e.minutes) > 0)) continue;
    out.push({
      code: e.code,
      ...(typeof e.name === "string" && e.name ? { name: e.name } : {}),
      minutes: Number(e.minutes),
      hours: Number(e.hours) || 0,
      days: Number(e.days) || 0,
      deductRates: Array.isArray(e.deductRates) ? e.deductRates.map(Number).filter(Number.isFinite) : [],
      deduction: Number(e.deduction) || 0,
      paidAmount: Number(e.paidAmount) || 0,
    });
  }
  return out;
}

/** 給薪方式文字：全薪／半薪／無薪／扣薪 30%（拆段多比例時列出全部）。 */
export function leavePayRateLabel(entry: LeaveSummaryEntry): string {
  const labels = entry.deductRates.map((rate) =>
    rate === 0 ? "全薪" : rate === 0.5 ? "半薪" : rate === 1 ? "無薪" : `扣薪 ${Math.round(rate * 100)}%`,
  );
  return labels.length > 0 ? labels.join("＋") : "";
}

/**
 * 一列的金額文字（money 由呼叫端格式化，保持各畫面金額格式一致）：
 * 有扣款 → 「扣款 X」；時薪給薪 → 「給薪 X」；都沒有 → 全薪不扣款／無薪。
 */
export function leaveSummaryAmountLabel(entry: LeaveSummaryEntry, money: (v: number) => string): string {
  if (entry.deduction > 0) return `扣款 ${money(entry.deduction)}`;
  if (entry.paidAmount > 0) return `給薪 ${money(entry.paidAmount)}`;
  if (entry.deductRates.length === 1 && entry.deductRates[0] === 0) return "全薪不扣款";
  if (entry.deductRates.length === 1 && entry.deductRates[0] === 1) return "無薪";
  return money(0);
}
