import { describe, expect, it } from "vitest";
import { computeInstallments, percentGap as apiGap } from "../../../../api/src/services/billing-schedule";
import { percentGap, percentGapWarning } from "../billing-gap";
import { predictScheduleAmounts } from "../billing-schedule-predict";

const row = (installmentNo: number, percentage: number | null, over: { overrideAmount?: number; billed?: boolean; billedAmount?: number } = {}) => ({
  installmentNo, percentage, overrideAmount: null, billed: false, billedAmount: null, ...over,
});

describe("百分比合計 ≠ 100% 的差額（前端與後端同一份規則）", () => {
  const CASES = {
    "不足 100%": [row(1, 50), row(2, 30)],
    "超過 100%": [row(1, 60), row(2, 50)],
    "四捨五入誤差": [row(1, 33.33), row(2, 33.33), row(3, 33.33)],
    "剛好 100%": [row(1, 20), row(2, 80)],
    "有整期空白": [row(1, 30), row(2, null)],
    "指定金額＋已請款": [row(1, 30), row(2, null, { overrideAmount: 20_000 }), row(3, null, { billed: true, billedAmount: 10_000 })],
  };
  for (const [name, rows] of Object.entries(CASES)) {
    it(name, () => {
      const total = 100_000;
      expect(percentGap(rows, total)).toBe(apiGap(rows, total));
      const api = computeInstallments(rows, total).rows.map((r) => r.effectiveAmount);
      const web = predictScheduleAmounts(rows.map((r) => ({ ...r, kind: "installment" as const })), total);
      expect(rows.map((r) => web.get(r.installmentNo))).toEqual(api);
    });
  }

  it("警示文字：說出差多少、不會自動塞進最後一期；沒差額不出現", () => {
    const money = (n: number) => n.toLocaleString("en-US");
    expect(percentGapWarning(80, 20_000, money)).toContain("百分比合計 80%，不是 100%。還有 20,000 元沒有排進任何一期");
    expect(percentGapWarning(110, -10_000, money)).toContain("比合約多 10,000 元");
    expect(percentGapWarning(100, 0, money)).toBeNull();
  });
});
