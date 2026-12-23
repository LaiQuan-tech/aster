import { describe, expect, it } from "vitest";
import { buildCompleteBody, buildRaiseBody, defaultCompleteInsured, defaultCompletePension, raisePeriodText, raiseSummary } from "../salary-raises";
import { sheetMoneySections } from "../attendance-sheet-money";
import type { SheetMoney } from "../attendance-sheets-api";

// 調薪中（2026-11-17）表單驗證與顯示。⚠️ 金額都是假值。
describe("buildRaiseBody", () => {
  const form = { effectiveDate: "2030-05-01", newBase: "48,000", labor: "", health: "", pension: "", note: " 年度調薪 " };
  it("合法 → body（逗號去掉、空白投保＝null、備註 trim）", () => {
    expect(buildRaiseBody(form, 36000)).toEqual({
      ok: true,
      body: { effectiveDate: "2030-05-01", newBaseSalary: 48000, newLaborInsuredSalary: null, newHealthInsuredSalary: null, newPensionWage: null, note: "年度調薪" },
    });
  });
  it("缺生效日／新本薪、與目前相同、勞退超過上限 → 錯誤", () => {
    expect(buildRaiseBody({ ...form, effectiveDate: "" }, 36000).ok).toBe(false);
    expect(buildRaiseBody({ ...form, newBase: "" }, 36000).ok).toBe(false);
    expect(buildRaiseBody({ ...form, newBase: "36000" }, 36000)).toEqual({ ok: false, error: "新本薪與目前本薪相同" });
    expect(buildRaiseBody({ ...form, pension: "200000" }, 36000).ok).toBe(false);
  });
});

describe("buildCompleteBody", () => {
  it("勞保／健保留空＝系統自動（null）；勞退留空不帶", () => {
    expect(buildCompleteBody({ completedPeriod: "2030-07", labor: "", health: "", pension: "" })).toEqual({ ok: true, body: { completedPeriod: "2030-07", laborInsuredSalary: null, healthInsuredSalary: null } });
    expect(buildCompleteBody({ completedPeriod: "2030-07", labor: "-1", health: "48200", pension: "" }).ok).toBe(false);
    expect(buildCompleteBody({ completedPeriod: "2030-07", labor: "0", health: "0", pension: "" })).toMatchObject({ ok: true, body: { laborInsuredSalary: 0, healthInsuredSalary: 0 } });
    expect(buildCompleteBody({ completedPeriod: "2030-7", labor: "48200", health: "48200", pension: "" }).ok).toBe(false);
    expect(buildCompleteBody({ completedPeriod: "2030-07", labor: "48,200", health: "48200", pension: "" })).toEqual({
      ok: true,
      body: { completedPeriod: "2030-07", laborInsuredSalary: 48200, healthInsuredSalary: 48200 },
    });
  });
});

describe("defaultCompleteInsured", () => {
  it("維持原本的投保方式：0 仍是 0、自動留空、有申報值帶建議級距；標記時填過的優先", () => {
    expect(defaultCompleteInsured(null, 0, 45800)).toBe("0"); // 舊 API 會回建議 45,800，也不能帶
    expect(defaultCompleteInsured(null, 0, 0)).toBe("0");
    expect(defaultCompleteInsured(null, null, null)).toBe("");
    expect(defaultCompleteInsured(null, 36300, 45800)).toBe("45800");
    expect(defaultCompleteInsured(null, 36300, null)).toBe("36300");
    expect(defaultCompleteInsured(0, 36300, 45800)).toBe("0");
  });
});

describe("顯示文字", () => {
  it("摘要與期間", () => {
    expect(raiseSummary({ prevBaseSalary: 36000, newBaseSalary: 48000 })).toBe("原本薪 36,000 → 新本薪 48,000（＋12,000）");
    expect(raisePeriodText({ status: "completed", startPeriod: "2030-05", completedPeriod: "2030-07" })).toBe("2030 年 5 月起調薪中，2030 年 7 月起全部新");
  });
  it("月表試算卡：調薪中 → 本薪（原）＋調薪差額；沒有 → 照舊", () => {
    const m = { base: 48000, hourlyWage: 200, otPay: 0, otPayByTier: { tier1: 0, tier2: 0, tier3: 0 }, leaveDeduction: 0, lateEarlyDeduction: 0, laborInsurance: 0, healthInsurance: 0, pensionVoluntary: 0, advance: 0, gross: 48000, totalDeductions: 0, expenses: 0, net: 48000, netPlusExpenses: 48000 } as SheetMoney;
    const tiers: [string, string, string] = ["a", "b", "c"];
    expect(sheetMoneySections(m, tiers)[0].rows[0]).toEqual(["本薪", 48000]);
    const r = sheetMoneySections({ ...m, salaryRaise: { prevBase: 36000, newBase: 48000, diff: 12000 } }, tiers)[0].rows;
    expect(r.slice(0, 2)).toEqual([["本薪（原）", 36000], ["調薪差額（調薪中）", 12000]]);
  });
});

describe("defaultCompletePension", () => {
  const hints = { hourlyNegotiated: false, hourlyWage: null, divisor: 240, pensionManual: 36300, suggestedPensionWage: 48200 };
  it("這筆有新值 → 用新值；原本手填且沒新值 → 帶建議級距並標示；原本自動算 → 留空", () => {
    expect(defaultCompletePension(45800, hints)).toEqual({ value: "45800", suggested: false });
    expect(defaultCompletePension(null, hints)).toEqual({ value: "48200", suggested: true });
    expect(defaultCompletePension(null, { ...hints, pensionManual: null })).toEqual({ value: "", suggested: false });
    expect(defaultCompletePension(null, undefined)).toEqual({ value: "", suggested: false });
  });
});
