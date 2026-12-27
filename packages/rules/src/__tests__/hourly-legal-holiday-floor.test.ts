import { describe, it, expect } from "vitest";
import { computePayslip, HOURLY_LEGAL_HOLIDAY_MULTIPLIER } from "../payroll-engine";
import { parseRuleConfig, type RuleConfig } from "../rules-schema";
import type { AttendanceDay } from "../types";

/**
 * 2026-12-11 驗收（d4661ff FAIL #1、#2）：時薪制國定假日出勤 = max(實際時數 × 2, 改版前「加發一日」)，
 * 任何時數都不比改版前 (d3723d0) 少；加倍寫死 ×2，不從設定倍率推算。
 * 「改版前」數字是用 d3723d0 的 packages/rules 實跑同一組輸入得到（時薪 200）。
 */
const rulesWith = (m: number): RuleConfig =>
  parseRuleConfig({
    attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
    overtime: {
      rules: [
        { when: "weekday_ot", multiplier: 1.334, tiers: [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8, multiplier: 1.667 }, { multiplier: 2.67 }] },
        { when: "rest_day", multiplier: 1.334, tiers: [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8, multiplier: 1.667 }, { multiplier: 2.67 }] },
        { when: "fixed_holiday", multiplier: m, minChargeHours: 8 },
      ],
      rounding: { unitMinutes: 30, mode: "floor", minimumMinutes: 30 },
      mealBreak: null,
    },
    night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
    payroll: { method: "hourly", dailyRegularHours: 8 },
  });

const holiday = (h: number): AttendanceDay => {
  const w = h * 60;
  return { date: "2026-10-10", workedMinutes: w, lateMinutes: 0, overtimeMinutes: Math.max(w, 480), nightMinutes: 0, dayType: "fixed_holiday" };
};
const pay = (h: number, m: number, method: "hourly" | "monthly" = "hourly") => {
  const p = computePayslip([holiday(h)], method === "hourly" ? { method, hourlyWage: 200 } : { method, baseSalary: 48000 }, rulesWith(m));
  return Math.round((p.overtimePay + (method === "hourly" ? p.base : 0)) * 100) / 100;
};
const HOURS = [1, 2, 3.5, 4, 6, 9, 12];
// d3723d0 實跑（tsx 載入 d3723d0 的 src/payroll-engine.ts）
const D3723D0 = {
  1: { 1: 1600, 2: 1600, 3.5: 1600, 4: 1600, 6: 1600, 9: 1800, 12: 2400 },
  2: { 1: 3200, 2: 3200, 3.5: 3200, 4: 3200, 6: 3200, 9: 3600, 12: 4800 },
} as const;

describe("時薪制國定假日：不比改版前少領（d3723d0 對照）", () => {
  it("倍率 1（正式設定）：1h／2h／3.5h／4h 至少加發一日 1600；6h 實際 ×2；9h／12h 8h×2＋平日分段", () => {
    const got = Object.fromEntries(HOURS.map((h) => [h, pay(h, 1)]));
    // 9h:8h×2＋1h×1.334=3466.80 進位 3467;12h:3200＋2h×1.334＋2h×1.667(×200)=4400.40 進位 4401
    expect(got).toEqual({ 1: 1600, 2: 1600, 3.5: 1600, 4: 1600, 6: 2400, 9: 3467, 12: 4401 });
    for (const h of HOURS) expect(got[h]).toBeGreaterThanOrEqual(D3723D0[1][h as keyof (typeof D3723D0)[1]]);
  });

  it("倍率 2：加倍仍是 ×2（不變 ×3）；每個時數都 ≥ 改版前", () => {
    expect(HOURLY_LEGAL_HOLIDAY_MULTIPLIER).toBe(2);
    const got = Object.fromEntries(HOURS.map((h) => [h, pay(h, 2)]));
    for (const h of HOURS) expect(got[h]).toBeGreaterThanOrEqual(D3723D0[2][h as keyof (typeof D3723D0)[2]]);
    // 6h：若誤用「設定倍率 + 1」會是 6×3×200=3600；寫死 ×2 → 2400，改版前（加發一日 8h×2）3200 勝出
    expect(got[6]).toBe(3200);
  });

  it("月薪制也不比改版前少（設定倍率 2 超過 8 小時）", () => {
    expect(pay(9, 2, "monthly")).toBeGreaterThanOrEqual(3600);
    expect(pay(12, 2, "monthly")).toBeGreaterThanOrEqual(4800);
  });
});

describe("S4：國定假日 max_weekday 不把保底分鐘當實際分鐘（不溢付）", () => {
  it("時薪制做 1 小時（overtimeMinutes 含保底 480）：平日比較基準用實際 60 分，不是 480 分", () => {
    const r = parseRuleConfig({ ...rulesWith(1), overtime: { ...rulesWith(1).overtime, fixedHolidayPay: "max_weekday" } });
    const p = computePayslip([holiday(1)], { method: "hourly", hourlyWage: 200 }, r);
    // 法定：至少加發一日 1600（與改版前相同）；若誤用 480 分平日分段＝2h×1.334＋6h×1.667 ≈ 2534
    expect(p.base + p.overtimePay).toBe(1600);
  });
});
