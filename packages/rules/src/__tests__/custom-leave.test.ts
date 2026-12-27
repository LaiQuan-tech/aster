import { describe, it, expect } from "vitest";
import {
  customLeaveQuota,
  customLeaveQuotaLabel,
  customLeaveQuotaViolation,
  isCustomLeaveType,
  leaveTypeAppliesToEmployee,
} from "../custom-leave";
import { parseRuleConfig } from "../rules-schema";
import { computePayslip } from "../payroll-engine";
import type { AttendanceDay, SalaryStructure } from "../index";

/**
 * 公司自訂假別（2026-12-27）：非法定假別的額度／適用對象純函式，
 * 以及薪資連動——給薪比例照 deduct_rate（全薪 0／半薪 0.5／無薪 1／自訂），
 * 薪資明細逐假別列天數與金額（leaveSummary）；法定假別行為不變。
 */

describe("isCustomLeaveType", () => {
  it("認不出法定種類＝公司自訂；法定假別（含 HR 指定）不是", () => {
    expect(isCustomLeaveType({ code: "birthday", name: "生日假" })).toBe(true);
    expect(isCustomLeaveType({ code: "volunteer", name: "志工假" })).toBe(true);
    expect(isCustomLeaveType({ code: "sick", name: "病假" })).toBe(false);
    expect(isCustomLeaveType({ code: "my_sick", name: "公司病假", statutoryKind: "sick" })).toBe(false);
    expect(isCustomLeaveType(null)).toBe(false);
  });
});

describe("leaveTypeAppliesToEmployee", () => {
  const emp = { id: "e1", deptId: "d1" };
  it("全公司／舊資料（沒設定）→ 都能請", () => {
    expect(leaveTypeAppliesToEmployee({ code: "birthday", name: "生日假" }, emp)).toBe(true);
    expect(leaveTypeAppliesToEmployee({ code: "birthday", name: "生日假", appliesTo: "all" }, emp)).toBe(true);
  });
  it("指定部門：部門對得上才行，沒部門不行", () => {
    const t = { code: "birthday", name: "生日假", applies_to: "departments", department_ids: ["d1", "d2"] };
    expect(leaveTypeAppliesToEmployee(t, emp)).toBe(true);
    expect(leaveTypeAppliesToEmployee(t, { id: "e2", deptId: "d9" })).toBe(false);
    expect(leaveTypeAppliesToEmployee(t, { id: "e2", deptId: null })).toBe(false);
  });
  it("指定員工：名單內才行；空名單誰都不行（不默默變全公司）", () => {
    expect(leaveTypeAppliesToEmployee({ code: "x", name: "寵物假", appliesTo: "employees", employeeIds: ["e1"] }, emp)).toBe(true);
    expect(leaveTypeAppliesToEmployee({ code: "x", name: "寵物假", appliesTo: "employees", employeeIds: [] }, emp)).toBe(false);
  });
  it("法定假別不套適用對象（不能把法定權利縮小）", () => {
    const t = { code: "sick", name: "病假", applies_to: "employees", employee_ids: ["someone-else"] };
    expect(leaveTypeAppliesToEmployee(t, emp)).toBe(true);
  });
});

describe("customLeaveQuota / 額度檢查", () => {
  it("沒設或設不完整＝不限額", () => {
    expect(customLeaveQuota({ code: "x", name: "生日假" })).toBeNull();
    expect(customLeaveQuota({ code: "x", name: "生日假", quotaPeriod: "year" })).toBeNull();
    expect(customLeaveQuota({ code: "x", name: "生日假", quota_period: "year", quota_days: "3" })).toEqual({ period: "year", days: 3 });
    expect(customLeaveQuotaLabel({ code: "x", name: "生日假", quotaPeriod: "month", quotaDays: 1 })).toBe("每月 1 天");
    expect(customLeaveQuotaLabel({ code: "x", name: "生日假" })).toBe("不限額");
  });

  const byDate = (entries: Array<[string, number]>) => new Map(entries);
  it("每年 3 天：已用 2.5 天再請 1 天 → 超額；請 0.5 天剛好", () => {
    const quota = { period: "year" as const, days: 3 };
    const used = byDate([["2027-03-01", 20]]);
    expect(customLeaveQuotaViolation({ quota, hoursPerDay: 8, usedByDate: used, requestedByDate: byDate([["2027-06-01", 8]]) })).toMatchObject({
      periodKey: "2027",
      usedHours: 20,
      requestedHours: 8,
      quotaHours: 24,
    });
    expect(customLeaveQuotaViolation({ quota, hoursPerDay: 8, usedByDate: used, requestedByDate: byDate([["2027-06-01", 4]]) })).toBeNull();
    // 不同年份各自算
    expect(customLeaveQuotaViolation({ quota, hoursPerDay: 8, usedByDate: used, requestedByDate: byDate([["2028-01-05", 24]]) })).toBeNull();
  });
  it("每月 1 天：跨月的單逐日切，兩邊都不超就不擋", () => {
    const quota = { period: "month" as const, days: 1 };
    const requested = byDate([["2027-01-31", 8], ["2027-02-01", 8]]);
    expect(customLeaveQuotaViolation({ quota, hoursPerDay: 8, usedByDate: byDate([]), requestedByDate: requested })).toBeNull();
    const used = byDate([["2027-02-10", 4]]);
    expect(customLeaveQuotaViolation({ quota, hoursPerDay: 8, usedByDate: used, requestedByDate: requested })?.periodKey).toBe("2027-02");
  });
});

// ── 薪資連動 ────────────────────────────────────────────────────────────────
const monthlyRules = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: { rules: [{ when: "weekday_ot", multiplier: 1.334 }] },
  night: { window: { from: "00:00", to: "00:00" }, multiplier: 2 },
  payroll: { method: "monthly", dailyRegularHours: 8 },
});
const monthly: SalaryStructure = { method: "monthly", baseSalary: 48000, laborInsuredSalary: 0, healthInsuredSalary: 0 };
// 本薪 48000 ÷ 240 = 時薪 200；1 天 8 小時全額 = 1600。
const day = (date: string, leaves: AttendanceDay["leaves"] = []): AttendanceDay => ({
  date, workedMinutes: 0, lateMinutes: 0, overtimeMinutes: 0, nightMinutes: 0, dayType: "workday", leaves,
});

describe("薪資連動：公司自訂假別依給薪比例扣薪，明細列天數與金額", () => {
  it("全薪（0）不扣、半薪（0.5）扣一半、自訂扣 30%、無薪（1）全扣", () => {
    const slip = computePayslip(
      [
        day("2027-03-01", [{ code: "birthday", minutes: 480, deductRate: 0 }]),
        day("2027-03-02", [{ code: "volunteer", minutes: 480, deductRate: 0.5 }]),
        day("2027-03-03", [{ code: "pet", minutes: 240, deductRate: 0.3 }]),
        day("2027-03-04", [{ code: "sabbatical", minutes: 480, deductRate: 1 }]),
      ],
      monthly,
      monthlyRules,
    );
    // 0 + 800 + 240 + 1600
    expect(slip.leaveDeduction).toBe(2640);
    expect(slip.lines.find((l) => l.label === "請假扣款(volunteer)")?.amount).toBe(-800);
    expect(slip.lines.some((l) => l.label === "請假扣款(birthday)")).toBe(false);
    expect(slip.leaveSummary).toEqual([
      { code: "birthday", minutes: 480, hours: 8, days: 1, deductRates: [0], deduction: 0, paidAmount: 0 },
      { code: "volunteer", minutes: 480, hours: 8, days: 1, deductRates: [0.5], deduction: 800, paidAmount: 0 },
      { code: "pet", minutes: 240, hours: 4, days: 0.5, deductRates: [0.3], deduction: 240, paidAmount: 0 },
      { code: "sabbatical", minutes: 480, hours: 8, days: 1, deductRates: [1], deduction: 1600, paidAmount: 0 },
    ]);
    expect(slip.leaveSummary!.reduce((s, e) => s + e.deduction, 0)).toBe(slip.leaveDeduction);
  });

  it("法定病假半薪行為不變，彙總同樣列出", () => {
    const slip = computePayslip([day("2027-03-02", [{ code: "sick", minutes: 480, deductRate: 0.5 }])], monthly, monthlyRules);
    expect(slip.leaveDeduction).toBe(800);
    expect(slip.leaveSummary).toEqual([
      { code: "sick", minutes: 480, hours: 8, days: 1, deductRates: [0.5], deduction: 800, paidAmount: 0 },
    ]);
  });

  it("時薪制：自訂全薪假加發給薪假工資、無薪不加，彙總列給薪金額", () => {
    const hourlyRules = parseRuleConfig({ ...monthlyRules, payroll: { ...monthlyRules.payroll, method: "hourly" } });
    const hourly: SalaryStructure = { method: "hourly", hourlyWage: 200, laborInsuredSalary: 0, healthInsuredSalary: 0 };
    const slip = computePayslip(
      [
        day("2027-03-01", [{ code: "birthday", minutes: 480, deductRate: 0 }]),
        day("2027-03-02", [{ code: "pet", minutes: 480, deductRate: 0.3 }]),
        day("2027-03-03", [{ code: "sabbatical", minutes: 480, deductRate: 1 }]),
      ],
      hourly,
      hourlyRules,
    );
    expect(slip.hourlyLeavePay).toBe(1600 + 1120);
    expect(slip.leaveDeduction).toBe(0);
    expect(slip.leaveSummary).toEqual([
      { code: "birthday", minutes: 480, hours: 8, days: 1, deductRates: [0], deduction: 0, paidAmount: 1600 },
      { code: "pet", minutes: 480, hours: 8, days: 1, deductRates: [0.3], deduction: 0, paidAmount: 1120 },
      { code: "sabbatical", minutes: 480, hours: 8, days: 1, deductRates: [1], deduction: 0, paidAmount: 0 },
    ]);
  });

  it("沒請假 → 不帶 leaveSummary（舊輸出不變）；假別不明月薪制也提醒", () => {
    const none = computePayslip([day("2027-03-01")], monthly, monthlyRules);
    expect("leaveSummary" in none).toBe(false);
    const unknown = computePayslip(
      [day("2027-03-01", [{ code: "unspecified", minutes: 480, deductRate: 0, unknownType: true }])],
      monthly,
      monthlyRules,
    );
    expect(unknown.unknownLeaveCodes).toEqual(["unspecified"]);
    expect(unknown.leaveDeduction).toBe(0);
  });
});
