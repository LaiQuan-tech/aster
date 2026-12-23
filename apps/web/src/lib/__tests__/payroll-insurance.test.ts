import { describe, expect, it } from "vitest";
import { sheetMoneySections } from "../attendance-sheet-money";
import type { SheetMoney } from "../attendance-sheets-api";
import { autoInsuredText, payslipInsuranceNote, pensionDaysNote } from "../payroll-insurance";

// ⚠️ 名稱與金額都是假值。
describe("計費日數標示", () => {
  it("不足 30 日、健保免繳才標；整月與舊薪資單不標", () => {
    expect(payslipInsuranceNote({ laborDays: 10, healthCharged: false })).toEqual({ labor: "（計費 10 日）", health: "（本月免繳）" });
    expect(payslipInsuranceNote({ laborDays: 30, healthCharged: true })).toEqual({ labor: "", health: "" });
    expect(payslipInsuranceNote(undefined)).toEqual({ labor: "", health: "" });
  });
  it("月表試算卡的應扣列", () => {
    const m = { base: 42000, laborInsurance: 350, healthInsurance: 0, laborInsuranceDays: 10, healthInsuranceExempt: true, otPayByTier: { tier1: 0, tier2: 0, tier3: 0 } } as unknown as SheetMoney;
    const labels = sheetMoneySections(m, ["a", "b", "c"]).flatMap((s) => s.rows.map(([l]) => l));
    expect(labels).toContain("勞保自付（計費 10 日）");
    expect(labels).toContain("健保自付（本月免繳）");
  });
});

describe("autoInsuredText", () => {
  it("列出人與金額；只有一項自動就只列那一項；沒有＝空字串", () => {
    const text = autoInsuredText(
      [
        { employeeId: "a", laborInsuredSalary: 42000, healthInsuredSalary: 42000, laborInsurance: 1050, healthInsurance: 651 },
        { employeeId: "b", laborInsuredSalary: null, healthInsuredSalary: 38200, laborInsurance: 0, healthInsurance: 592 },
      ],
      (id) => `測試${id}`,
    );
    expect(text).toContain("自動對級距 2 人");
    expect(text).toContain("測試a 勞保級距 42,000 扣 1,050、健保級距 42,000 扣 651");
    expect(text).toContain("測試b 健保級距 38,200 扣 592");
    expect(autoInsuredText(undefined, (x) => x)).toBe("");
  });
});

it("勞退提繳日數：整月不標", () => {
  expect(pensionDaysNote(undefined)).toBe("");
  expect(pensionDaysNote(15)).toBe(" × 15/30 日");
  expect(pensionDaysNote(0)).toBe(" × 0/30 日");
});
