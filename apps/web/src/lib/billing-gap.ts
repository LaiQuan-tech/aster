/**
 * 百分比合計不是 100% 時的差額：不塞進最後一期，直接警示（I-14）。
 * 鏡像 apps/api/src/services/billing-schedule.ts 的 percentGap，改一邊要改另一邊（billing-gap.test.ts 逐案比對）。
 */
export const PERCENT_ROUNDING_TOLERANCE = 0.1;

export interface GapRow {
  percentage: number | null;
  overrideAmount: number | null;
  billed: boolean;
  billedAmount: number | null;
}

export function percentGap(rows: readonly GapRow[], contractTotal: number): number {
  let planned = 0;
  for (const r of rows) {
    if (r.percentage !== null) planned += contractTotal * (r.percentage / 100);
    else if (r.billed) planned += r.billedAmount ?? 0;
    else if (r.overrideAmount !== null) planned += r.overrideAmount;
    else return 0;
  }
  const gap = contractTotal - planned;
  return Math.abs(gap) <= Math.abs(contractTotal) * (PERCENT_ROUNDING_TOLERANCE / 100) + 1e-6 ? 0 : Math.round(gap);
}

/** 畫面警示文字；沒有差額 → null。 */
export function percentGapWarning(percentageTotal: number, unallocated: number, money: (n: number) => string): string | null {
  if (unallocated === 0) return null;
  const pct = percentageTotal === 100 ? "" : `百分比合計 ${percentageTotal}%，不是 100%。`;
  return unallocated > 0
    ? `${pct}還有 ${money(unallocated)} 元沒有排進任何一期，系統不會自動加到最後一期。`
    : `${pct}各期合計比合約多 ${money(-unallocated)} 元，系統不會自動從最後一期扣。`;
}
