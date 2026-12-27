import { describe, expect, it } from "vitest";
import { deductRateOf, effectiveDeductRate, payChoiceOf, payFieldsOf, payLabel, type LeavePayFields } from "../leave-pay-option";

const TYPES: [LeavePayFields, number, string][] = [
  [{ paid: true, deduct_rate: null }, 0, "全薪"],
  [{ paid: false, deduct_rate: null }, 1, "無薪"],
  [{ paid: true, deduct_rate: "0.5" }, 0.5, "半薪"],
  [{ paid: false, deduct_rate: "0.50" }, 0.5, "半薪"],
  [{ paid: false, deduct_rate: "0" }, 0, "全薪"], // 勾不支薪但明設 0：實際全薪
  [{ paid: true, deduct_rate: "1" }, 1, "無薪"],
  [{ paid: true, deduct_rate: "0.33" }, 0.33, "扣薪 33%"],
  [{ paid: true, deduct_rate: 0.07 }, 0.07, "扣薪 7%"],
];

describe("支薪＋扣薪比例合成一個選項", () => {
  it.each(TYPES)("%j：有效扣薪比例不變", (t, rate, label) => {
    expect(effectiveDeductRate(t)).toBe(rate);
    expect(payLabel(t)).toBe(label);
    const choice = payChoiceOf(t);
    expect(deductRateOf(choice)).toBe(rate);
    // 編輯但沒改給薪 → 兩個欄位都不送，資料庫原值不動
    expect(payFieldsOf(choice, t)).toEqual({});
    // 真的寫入時（新假別），寫出來的組合算回去也是同一個比例
    const w = payFieldsOf(choice);
    expect(effectiveDeductRate({ paid: w.paid!, deduct_rate: w.deductRate! })).toBe(rate);
  });
  it("改了選項才送", () => {
    expect(payFieldsOf({ option: "half", deductPct: "" }, { paid: false, deduct_rate: null })).toEqual({ paid: true, deductRate: 0.5 });
    expect(payFieldsOf({ option: "none", deductPct: "" }, { paid: true, deduct_rate: null })).toEqual({ paid: false, deductRate: 1 });
    expect(payFieldsOf({ option: "custom", deductPct: "30" }, { paid: true, deduct_rate: "0.5" })).toEqual({ paid: true, deductRate: 0.3 });
  });
  it.each(["", "-1", "101", "33.3", "abc"])("自訂填「%s」擋下", (deductPct) => {
    expect(() => deductRateOf({ option: "custom", deductPct })).toThrow("0～100");
  });
});
