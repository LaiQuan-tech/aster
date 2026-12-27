import { describe, expect, it } from "vitest";
import { parseRuleConfig, STATUTORY_OVERTIME_RULES } from "../rules-schema";
import { computePayslip } from "../payroll-engine";
import type { AttendanceDay } from "../types";

/**
 * 紙本算薪核對（2026-12-27 業主提供 115 年 11 月兩位員工公司正確版）。
 * 結論：引擎公式與公司一致——加班基數＝（本薪＋固定津貼）÷240、前 2 小時 ×1.334、之後 ×1.667；
 * 差異來自資料／設定（津貼沒建固定津貼、本薪與投保級距未更新、星期日被當例假保底 8 小時、
 * 晚餐扣除、請假時數少 1 小時），不是公式。逐日捨入差 2–3 元（公司逐日四捨五入，引擎總額四捨五入）。
 */
const rules = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: { rules: STATUTORY_OVERTIME_RULES },
  night: { window: { from: "00:00", to: "00:00" }, multiplier: 2 },
  payroll: { method: "monthly", dailyRegularHours: 8, hourlyWageDivisor: 240 },
  insurance: {
    labor: { rate: 0.125, employeeShare: 0.2 },
    health: { rate: 0.0517, employeeShare: 0.3 },
  },
});

const day = (date: string, otHours: number, dayType: AttendanceDay["dayType"] = "workday"): AttendanceDay => ({
  date,
  workedMinutes: (dayType === "workday" ? 8 : 0) * 60 + otHours * 60,
  lateMinutes: 0,
  overtimeMinutes: otHours * 60,
  nightMinutes: 0,
  dayType,
});

describe("紙本案例：李瓊英 115/11（公司實領 40,490）", () => {
  it("本薪 36,000＋津貼 1,000 計入加班基數，投保 36,300", () => {
    // 加班分段（公司版）：前 2 小時段 18.5h、超過 2 小時段 4.5h
    // 星期日 5.5h 以休息日計（2＋3.5）；11/30 平日 3h（2＋1）；其餘平日合計 14.5h
    const days: AttendanceDay[] = [
      day("2026-11-15", 5.5, "rest_day"),
      day("2026-11-30", 3),
      ...Array.from({ length: 7 }, (_, i) => day(`2026-11-${String(i + 2).padStart(2, "0")}`, 2)),
      day("2026-11-10", 0.5),
    ];
    const slip = computePayslip(
      days,
      { method: "monthly", baseSalary: 36000, laborInsuredSalary: 36300, healthInsuredSalary: 36300, nhiDependents: 0 },
      rules,
      0,
      0,
      [],
      { fixedAllowances: [{ amount: 1000, label: "津貼" }], period: "2026-11" },
    );
    expect(slip.laborInsurance).toBe(908);
    expect(slip.healthInsurance).toBe(563);
    // 公司加班 4,961；引擎總額四捨五入 4,959（差 2 元＝逐日捨入差）
    expect(Math.abs(slip.overtimePay - 4961)).toBeLessThanOrEqual(3);
    expect(Math.abs(slip.net - 40490)).toBeLessThanOrEqual(3);
  });
});

describe("紙本案例：陳如億 115/11（公司實領 39,478，含支出 40,373）", () => {
  it("本薪 34,000＋加給 2,000 計入基數（時薪 150），投保 34,800、事假 15 小時", () => {
    // 加班分段（公司版）：1–2 段 26.5h、3–8 段 9.5h；星期日 10h（2＋6＋2×2.667 段以休息日計）
    const days: AttendanceDay[] = [
      day("2026-11-01", 10, "rest_day"),
      day("2026-11-02", 3.5),
      ...Array.from({ length: 11 }, (_, i) => day(`2026-11-${String(i + 3).padStart(2, "0")}`, 2)),
      day("2026-11-16", 0.5),
      {
        ...day("2026-11-18", 0),
        leaves: [{ code: "personal", minutes: 15 * 60, deductRate: 1, wageBase: "monthly_total" }],
      },
    ];
    const slip = computePayslip(
      days,
      { method: "monthly", baseSalary: 34000, laborInsuredSalary: 34800, healthInsuredSalary: 34800, nhiDependents: 1 },
      rules,
      895, // 支出報銷（停車／計程車／公車）併入實發
      0,
      [],
      { fixedAllowances: [{ amount: 2000, label: "加給" }], period: "2026-11" },
    );
    expect(slip.laborInsurance).toBe(870);
    // 健保 1,080＝本人＋1 眷（紙本寫「二眷屬」，口徑要確認：若本人＋2 眷應為 1,620）
    expect(slip.healthInsurance).toBe(1080);
    expect(slip.leaveDeduction).toBe(2250);
    // 公司加班 7,678（星期日 10 小時全以 ×1.667 段計、9–12 段 0）；引擎法定休息日第 9–10 小時 ×2.667，多約 300 元——公司算法低於法定下限，要確認
    expect(slip.overtimePay).toBeGreaterThan(7600);
    expect(slip.net).toBeGreaterThan(40373); // 法定算法高於公司版，差額即星期日第 9–10 小時倍率差
  });
});
