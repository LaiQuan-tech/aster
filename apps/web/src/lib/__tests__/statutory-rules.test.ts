import { describe, expect, it } from "vitest";
import { withoutStatutoryRules } from "../admin-api";

describe("withoutStatutoryRules — 存規則時不送系統帶入的法定數值", () => {
  it("拿掉 insurance 與勞退分級表，其餘（含雇主提撥率）保留；不改傳入物件", () => {
    const config = {
      night: { multiplier: 2 },
      insurance: { statutory: { effectiveFrom: "2026-01-01" } },
      pension: { employerRate: 0.07, wageBrackets: [{ effectiveFrom: "2026-01-01", levels: [1] }] },
    };
    expect(withoutStatutoryRules(config)).toEqual({ night: { multiplier: 2 }, pension: { employerRate: 0.07 } });
    expect(config.insurance).toBeDefined();
  });
  it("pension 只剩分級表 → 整段不送；沒有 pension 照舊", () => {
    expect(withoutStatutoryRules({ pension: { wageBrackets: [] } })).toEqual({});
    expect(withoutStatutoryRules({ allowance: { mealTaxFreeMonthly: 3000 } })).toEqual({ allowance: { mealTaxFreeMonthly: 3000 } });
  });
});
