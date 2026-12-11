import { describe, it, expect } from "vitest";
import { parseRuleConfig } from "../rules-schema";
import { computePayslip } from "../payroll-engine";
import type { AttendanceDay, RuleConfig, SalaryStructure } from "../index";

/**
 * 時薪制給薪假工資（2026-12-11 法定假別）：時薪制本俸只付實際工時，給薪假（婚喪、公假、特休…）要另外加發
 * 請假分鐘 ÷ 60 × 時薪 × (1 − deductRate)；病假半薪加一半；事假不給薪加 0。月薪制不變（照舊扣款）。
 */

const rules: RuleConfig = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: { rules: [{ when: "weekday_ot", multiplier: 1.334 }] },
  night: { window: { from: "00:00", to: "00:00" }, multiplier: 2 },
  payroll: { method: "hourly", dailyRegularHours: 8 },
});

const hourly: SalaryStructure = { method: "hourly", hourlyWage: 200, laborInsuredSalary: 0, healthInsuredSalary: 0 };

const day = (date: string, workedMinutes: number, leaves: AttendanceDay["leaves"] = []): AttendanceDay => ({
  date,
  workedMinutes,
  lateMinutes: 0,
  overtimeMinutes: 0,
  nightMinutes: 0,
  dayType: "workday",
  leaves,
});

describe("時薪制給薪假工資", () => {
  it("婚假（0）全額、病假（0.5）一半、事假（1）不加；都不扣款", () => {
    const days = [
      day("2026-12-01", 480),
      day("2026-12-02", 0, [{ code: "marriage", minutes: 480, deductRate: 0 }]),
      day("2026-12-03", 0, [{ code: "sick", minutes: 480, deductRate: 0.5 }]),
      day("2026-12-04", 0, [{ code: "personal", minutes: 480, deductRate: 1 }]),
    ];
    const slip = computePayslip(days, hourly, rules);
    expect(slip.regularPay).toBe(1600);
    expect(slip.hourlyLeavePay).toBe(1600 + 800);
    expect(slip.leaveDeduction).toBe(0);
    expect(slip.gross).toBe(1600 + 2400);
    expect(slip.lines.find((l) => l.label === "給薪假工資(marriage)")?.amount).toBe(1600);
    expect(slip.lines.find((l) => l.label === "給薪假工資(sick)")?.amount).toBe(800);
    expect(slip.lines.some((l) => l.label === "給薪假工資(personal)")).toBe(false);
    expect(Math.round(slip.lines.reduce((a, l) => a + l.amount, 0) * 100) / 100).toBe(slip.gross);
  });

  it("monthlyOnly（無薪特殊假日）不加發", () => {
    const slip = computePayslip([day("2026-12-01", 0, [{ code: "typhoon", minutes: 480, deductRate: 1, monthlyOnly: true }])], hourly, rules);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.gross).toBe(0);
  });

  it("沒有請假 → 不帶 hourlyLeavePay（輸出與改版前相同）", () => {
    const slip = computePayslip([day("2026-12-01", 480)], hourly, rules);
    expect("hourlyLeavePay" in slip).toBe(false);
  });

  it("月薪制不加發，照舊扣款", () => {
    const monthly: SalaryStructure = { method: "monthly", baseSalary: 48000, laborInsuredSalary: 0, healthInsuredSalary: 0 };
    const mRules = parseRuleConfig({ ...rules, payroll: { ...rules.payroll, method: "monthly" } });
    const slip = computePayslip([day("2026-12-02", 0, [{ code: "sick", minutes: 480, deductRate: 0.5 }])], monthly, mRules);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.leaveDeduction).toBe(800);
  });
});

describe("時薪制給薪假：不重複給付（2026-12-11 驗收）", () => {
  it("特休日出勤（ptoWork）不付該日假薪", () => {
    const d = { ...day("2026-12-03", 480, [{ code: "annual", minutes: 480, deductRate: 0 }]), ptoWork: true };
    const slip = computePayslip([d], hourly, rules);
    expect(slip.hourlyLeavePay).toBeUndefined();
  });

  it("請假與出勤重疊：只付 應到 − 正常工時 的部分", () => {
    const slip = computePayslip([day("2026-12-04", 240, [{ code: "marriage", minutes: 480, deductRate: 0 }])], hourly, rules);
    expect(slip.regularPay).toBe(800);
    expect(slip.hourlyLeavePay).toBe(800);
  });

  it("同一天多筆假超過應到：扣薪比例低的先付", () => {
    const slip = computePayslip(
      [day("2026-12-05", 0, [{ code: "sick", minutes: 480, deductRate: 0.5 }, { code: "marriage", minutes: 240, deductRate: 0 }])],
      hourly,
      rules,
    );
    // 婚假 4h 全薪 800 ＋ 病假剩 4h 半薪 400
    expect(slip.hourlyLeavePay).toBe(1200);
  });

  it("假別不明（unknownType）當不給薪並列在 unknownLeaveCodes", () => {
    const slip = computePayslip([day("2026-12-07", 0, [{ code: "unspecified", minutes: 480, deductRate: 0, unknownType: true }])], hourly, rules);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.unknownLeaveCodes).toEqual(["unspecified"]);
  });

  it("約定週工時 20 小時：每日上限 4 小時", () => {
    const slip = computePayslip([day("2026-12-02", 0, [{ code: "marriage", minutes: 480, deductRate: 0 }])], { ...hourly, agreedHoursPerWeek: 20 }, rules);
    expect(slip.hourlyLeavePay).toBe(800);
  });
});

describe("P7 時薪制勞退基數含給薪假工資（2026-12-11 驗收）", () => {
  it("上班 10 天＋喪假 8 天 與 上班 18 天 的勞退基數相同", () => {
    const pRules = parseRuleConfig({ ...rules, pension: { employerRate: 0.06 } });
    const dates = Array.from({ length: 18 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`);
    const worked = dates.map((d) => day(d, 480));
    const mixed = dates.map((d, i) => (i < 10 ? day(d, 480) : day(d, 0, [{ code: "bereavement_8", minutes: 480, deductRate: 0 }])));
    const a = computePayslip(worked, hourly, pRules, 0, 0, [], { period: "2026-12" });
    const b = computePayslip(mixed, hourly, pRules, 0, 0, [], { period: "2026-12" });
    expect(b.gross).toBe(a.gross);
    expect(a.pensionWage).toBeGreaterThan(0);
    expect(b.pensionWage).toBe(a.pensionWage);
    expect(b.employerPension).toBe(a.employerPension);
  });
});
