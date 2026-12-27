import { describe, it, expect } from "vitest";
import {
  OT_RATE_FIRST_2H,
  OT_RATE_NEXT,
  OT_RATE_REST_DAY_OVER_8H,
  STATUTORY_OVERTIME_RULES,
  computePayslip,
  parseRuleConfig,
  type AttendanceDay,
  type RuleConfig,
  type SalaryStructure,
} from "../index";

/**
 * 會議拍板(逐字稿):加班倍率用 1.334／1.667／2.67,只多不少——
 * 「你多發薪水沒關係,但是你只要少一塊他就可以舉證」。加班費總額無條件進位到元。
 * 月薪 36,000、時薪 150。
 */
const rules: RuleConfig = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.334 },
  payroll: { method: "monthly", dailyRegularHours: 8, hourlyWageDivisor: 240 },
  attendance: { flex: null },
  overtime: { rules: STATUTORY_OVERTIME_RULES },
});
const salary: SalaryStructure = { method: "monthly", baseSalary: 36000 };

function otDay(dayType: AttendanceDay["dayType"], overtimeMinutes: number): AttendanceDay {
  return {
    date: "2026-11-02",
    workedMinutes: overtimeMinutes,
    lateMinutes: 0,
    overtimeMinutes,
    nightMinutes: 0,
    dayType,
  };
}

describe("加班倍率 1.334／1.667／2.67＋金額進位到元", () => {
  it("法定倍率常數", () => {
    expect(OT_RATE_FIRST_2H).toBe(1.334);
    expect(OT_RATE_NEXT).toBe(1.667);
    expect(OT_RATE_REST_DAY_OVER_8H).toBe(2.67);
  });

  it("平日加班 3h:150×(2×1.334＋1×1.667)=650.25 → 進位 651,分段加總一致", () => {
    const slip = computePayslip([otDay("workday", 180)], salary, rules);
    expect(slip.overtimePay).toBe(651);
    const segSum = slip.overtimeSegments.reduce((a, s) => a + s.amount, 0);
    expect(Math.round(segSum * 100) / 100).toBe(651);
    expect(slip.overtimeSegments.map((s) => s.multiplier).sort()).toEqual([1.334, 1.667]);
  });

  it("休息日 9h:150×(2×1.334＋6×1.667＋1×2.67)=2,301.00 → 整數不誤進位", () => {
    const slip = computePayslip([otDay("rest_day", 540)], salary, rules);
    expect(slip.overtimePay).toBe(2301);
  });

  it("國定假日 10h:1,200＋2×150×1.334=1,600.20 → 進位 1,601", () => {
    const slip = computePayslip([otDay("fixed_holiday", 600)], salary, rules);
    expect(slip.overtimePay).toBe(1601);
  });

  it("無加班 → 0,不進位", () => {
    expect(computePayslip([], salary, rules).overtimePay).toBe(0);
  });
});
