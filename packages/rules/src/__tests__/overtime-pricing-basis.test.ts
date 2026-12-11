import { describe, it, expect } from "vitest";
import {
  NEW_TENANT_OVERTIME_MEAL_BREAK,
  NEW_TENANT_OVERTIME_ROUNDING,
  STATUTORY_OVERTIME_RULES,
  computePayslip,
  overtimeDayPricingBasis,
  parseRuleConfig,
  type AttendanceDay,
  type DayType,
  type RuleConfig,
} from "../index";

/**
 * overtimeDayPricingBasis(月表分欄用)與 computePayslip 選的計價基準必須一致:
 * 用基準的規則 tiers 切「基準分鐘數 − 補休」所得的 (倍率, 時數),要等於薪資單的 overtimeSegments。
 * 假資料:月薪 36,000、時薪 150。
 */

const base = {
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.334 },
  payroll: { method: "monthly", dailyRegularHours: 8, hourlyWageDivisor: 240 },
  attendance: { flex: null },
};
const newRules: RuleConfig = parseRuleConfig({
  ...base,
  overtime: { rules: STATUTORY_OVERTIME_RULES, rounding: NEW_TENANT_OVERTIME_ROUNDING, mealBreak: NEW_TENANT_OVERTIME_MEAL_BREAK },
});
const withOt = (patch: Partial<RuleConfig["overtime"]>): RuleConfig =>
  parseRuleConfig({ ...newRules, overtime: { ...newRules.overtime, ...patch } });

function day(dayType: DayType, workedMinutes: number, overtimeMinutes: number, extra: Partial<AttendanceDay> = {}): AttendanceDay {
  return { date: "2026-11-08", workedMinutes, lateMinutes: 0, overtimeMinutes, nightMinutes: 0, dayType, ...extra };
}

/** 照基準規則的 tiers 累進切段 (補休從最低倍率先扣),格式同 overtimeSegments。 */
function segsOf(basis: NonNullable<ReturnType<typeof overtimeDayPricingBasis>>, compMinutes = 0): [number, number][] {
  const segs: { m: number; h: number }[] = [];
  let remaining = basis.minutes / 60;
  let consumed = 0;
  if (!basis.rule.tiers) segs.push({ m: basis.rule.multiplier, h: remaining });
  else
    for (const t of basis.rule.tiers) {
      if (remaining <= 0) break;
      const h = Math.min(remaining, (t.uptoHours ?? Infinity) - consumed);
      if (h <= 0) continue;
      segs.push({ m: t.multiplier, h });
      remaining -= h;
      consumed += h;
    }
  let comp = Math.min(compMinutes / 60, basis.minutes / 60);
  for (const s of [...segs].sort((a, b) => a.m - b.m)) {
    const take = Math.min(s.h, comp);
    s.h -= take;
    comp -= take;
  }
  return segs.filter((s) => s.h > 1e-9).map((s) => [s.m, s.h]);
}

describe("overtimeDayPricingBasis 與 computePayslip 選同一個基準", () => {
  const salary = { method: "monthly" as const, baseSalary: 36000 };
  const cases: [string, RuleConfig, AttendanceDay][] = [];
  for (const worked of [60, 180, 240, 300, 330, 360, 420, 480, 540, 600, 720]) {
    const ot = Math.max(worked, 480);
    cases.push([`例假 ${worked} 分 (max_rest_day)`, newRules, day("regular_leave", worked, ot)]);
    cases.push([`例假 ${worked} 分 (statutory)`, withOt({ regularLeavePay: "statutory" }), day("regular_leave", worked, ot)]);
    cases.push([`國定假日 ${worked} 分 (max_weekday)`, withOt({ fixedHolidayPay: "max_weekday" }), day("fixed_holiday", worked, ot)]);
    cases.push([`例假 ${worked} 分 + 補休 120`, newRules, day("regular_leave", worked, ot, { compTimeMinutes: 120 })]);
    cases.push([`平日加班 ${worked} 分`, newRules, day("workday", 480 + worked, worked)]);
    cases.push([`休息日 ${worked} 分`, newRules, day("rest_day", worked, worked)]);
  }
  for (const [name, rules, d] of cases) {
    it(name, () => {
      const slip = computePayslip([d], salary, rules);
      const basis = overtimeDayPricingBasis(d, rules)!;
      expect(basis).not.toBeNull();
      const got = slip.overtimeSegments.map((s) => [s.multiplier, Math.round(s.hours * 1e6) / 1e6]);
      const want = segsOf(basis, d.compTimeMinutes ?? 0).map(([m, h]) => [m, Math.round(h * 1e6) / 1e6]);
      expect(got).toEqual(want);
      if (d.dayType === "workday" || d.dayType === "rest_day") {
        expect(basis.compared).toBe(false);
        expect(basis.basis).toBe("statutory");
      }
    });
  }

  it("例假 330 分 → 選中休息日分段 (alternative / rest_day / 330 分)", () => {
    const b = overtimeDayPricingBasis(day("regular_leave", 330, 480), newRules)!;
    expect([b.basis, b.compared, b.pricedWhen, b.minutes]).toEqual(["alternative", true, "rest_day", 330]);
  });

  it("沒加班 → null", () => {
    expect(overtimeDayPricingBasis(day("workday", 480, 0), newRules)).toBeNull();
  });
});
