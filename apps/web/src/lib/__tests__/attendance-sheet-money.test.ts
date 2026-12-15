import { describe, expect, it } from "vitest";
import { sheetMoneySections } from "../attendance-sheet-money";
import type { SheetMoney } from "../attendance-sheets-api";

// 出勤月表薪資試算卡（2026-11-08）：補貼欄標題、免稅津貼列，應發 − 應扣 ＋ 免稅 ＝ 實發。假資料。
const base: SheetMoney = {
  base: 40000, hourlyWage: 166.6667, otPay: 0, otPayByTier: { tier1: 0, tier2: 0, tier3: 0 }, nightPay: 0, attendanceBonus: 0,
  allowances: 3000, leaveDeduction: 0, lateEarlyDeduction: 0, laborInsurance: 1003, healthInsurance: 622, pensionVoluntary: 0,
  advance: 0, gross: 43000, totalDeductions: 1625, expenses: 0, net: 44375, netPlusExpenses: 44375, fixedAllowancesTaxFree: 3000,
};
const T: [string, string, string] = ["≤2h", "3-8h", "9-12h"];
const value = (sections: ReturnType<typeof sheetMoneySections>, label: string) =>
  sections.flatMap((s) => s.rows).find(([l]) => l === label)?.[1];

describe("sheetMoneySections", () => {
  it("補貼欄標題＝定額補貼＋固定津貼（應稅）；實發段有免稅津貼列，應發−應扣＋免稅＝實發", () => {
    const s = sheetMoneySections(base, T);
    expect(value(s, "定額補貼＋固定津貼（應稅）")).toBe(3000);
    expect(value(s, "定額補貼")).toBeUndefined();
    const taxFree = value(s, "免稅津貼（不計應發）")!;
    expect(taxFree).toBe(3000);
    expect(value(s, "應發合計")! - value(s, "應扣合計")! + taxFree).toBe(value(s, "實發金額"));
  });
  it("沒有免稅津貼（含舊快照沒有這欄）→ 不多一列", () => {
    const { fixedAllowancesTaxFree: _omit, ...legacy } = base;
    const s = sheetMoneySections({ ...legacy, net: 41375, netPlusExpenses: 41375 }, T);
    expect(s[2]!.rows.map(([l]) => l)).toEqual(["實發金額", "代墊支出（不計薪資所得）", "薪資＋代墊"]);
  });
});

// 時薪制給薪假工資（2026-12-15）：時薪 200、正常班 8h ＋ 特休日出勤 8h、沒設國定假日規則（引擎 gross 4,800）。
describe("sheetMoneySections：時薪制給薪假工資獨立列", () => {
  const hourly: SheetMoney = {
    base: 1600, hourlyWage: 200, otPay: 0, otPayByTier: { tier1: 0, tier2: 0, tier3: 0 }, nightPay: 0, attendanceBonus: 0,
    allowances: 0, leaveDeduction: 0, hourlyLeavePay: 3200, ptoWorkTopUp: 1600, lateEarlyDeduction: 0, laborInsurance: 0,
    healthInsurance: 0, pensionVoluntary: 0, advance: 0, gross: 4800, totalDeductions: 0, expenses: 0, net: 4800, netPlusExpenses: 4800,
  };
  it("應發段列出「給薪假工資」「特休日出勤補足」，各項加總＝應發合計", () => {
    const s = sheetMoneySections(hourly, T);
    expect(value(s, "給薪假工資")).toBe(1600);
    expect(value(s, "特休日出勤補足")).toBe(1600);
    const rows = s[0]!.rows.filter(([l]) => l !== "應發合計");
    expect(rows.reduce((a, [, v]) => a + (v ?? 0), 0)).toBe(value(s, "應發合計"));
  });
  it("月薪制（沒有 hourlyLeavePay）→ 應發段與以前相同、不多列", () => {
    const s = sheetMoneySections(base, T);
    expect(s[0]!.rows.map(([l]) => l)).toEqual([
      "本薪", "加班費 ≤2h", "加班費 3-8h", "加班費 9-12h", "夜間加給", "全勤獎金", "定額補貼＋固定津貼（應稅）", "應發合計",
    ]);
  });
});

// 課稅補發（前期更正，2026-12-15）：已在 gross，網頁薪資卡應發段另列才對得上應發合計；沒有就不多列（上一組已驗）。
describe("sheetMoneySections：課稅補發列", () => {
  it("有課稅補發 1,234 → 「定額補貼＋固定津貼（應稅）」後面列「課稅補發」，應發段加總＝gross", () => {
    const m: SheetMoney = { ...base, adjustmentEarnings: 1234, gross: 44234 };
    const s = sheetMoneySections(m, T);
    const labels = s[0]!.rows.map(([l]) => l);
    expect(labels.indexOf("課稅補發")).toBe(labels.indexOf("定額補貼＋固定津貼（應稅）") + 1);
    expect(value(s, "課稅補發")).toBe(1234);
    const rows = s[0]!.rows.filter(([l]) => l !== "應發合計");
    expect(rows.reduce((a, [, v]) => a + (v ?? 0), 0)).toBe(m.gross);
    expect(value(s, "應發合計")).toBe(m.gross);
  });
});
