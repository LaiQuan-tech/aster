import { describe, expect, it } from "vitest";
import {
  computeAttendanceDay,
  computePayslip,
  offDayBreakDeduction,
  parseRuleConfig,
  resolveOffDayBreak,
  resolveOvertimeExcludeUnapproved,
  unscheduledShiftDef,
  type DayType,
  type RuleConfig,
} from "../index";

const base = {
  overtime: {
    rules: [
      { when: "weekday_ot", multiplier: 1.34 },
      { when: "rest_day", multiplier: 1.34 },
      { when: "fixed_holiday", multiplier: 1, minChargeHours: 8 },
    ],
    rounding: { mode: "floor", unitMinutes: 1, minimumMinutes: 0 },
    mealBreak: { mode: "opt_in", afterMinutes: 30, deductMinutes: 30 },
  },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 0 },
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  payroll: { method: "monthly", dailyRegularHours: 8 },
};
const rulesOf = (over: Record<string, unknown> = {}, ot: Record<string, unknown> = {}): RuleConfig =>
  parseRuleConfig({ ...base, ...over, overtime: { ...base.overtime, ...ot } });

const at = (date: string, hm: string) => new Date(`${date}T${hm}:00`);
const day = (
  date: string,
  segs: Array<[string, string]>,
  dayType: DayType = "rest_day",
  rules = rulesOf(),
  ctx: { dinnerTaken?: boolean } = {},
) =>
  computeAttendanceDay(
    segs.map(([a, b]) => ({ inAt: at(date, a), outAt: at(date, b) })),
    unscheduledShiftDef(rules, dayType),
    rules,
    { date, dayType, ...ctx },
  );

describe("假日出勤每連續滿 4 小時扣 30 分", () => {
  it("2027-01-01 前完全不變（2026-12-31 休息日 8 小時＝480）", () => {
    const r = day("2026-12-31", [["09:00", "17:00"]]);
    expect(r.workedMinutes).toBe(480);
    expect(r).not.toHaveProperty("offDayBreakMinutes");
  });

  it.each([
    ["12:59", 239, undefined],
    ["13:00", 210, 30],
    ["17:00", 450, 30],
    ["17:29", 479, 30],
    ["17:30", 450, 60],
  ] as const)("生效後 09:00–%s → %d 分", (out, worked, deducted) => {
    const r = day("2027-01-02", [["09:00", out]]);
    expect(r.workedMinutes).toBe(worked);
    expect(r.offDayBreakMinutes).toBe(deducted);
  });

  it("工作日不套", () => {
    const r = day("2027-01-04", [["09:00", "18:00"]], "workday");
    expect(r.workedMinutes).toBe(480);
    expect(r.offDayBreakMinutes).toBeUndefined();
  });

  it("自己打了休息卡（≥30 分）就不再扣；休息 10 分只補扣 20", () => {
    expect(day("2027-01-02", [["09:00", "12:30"], ["13:00", "16:30"]]).offDayBreakMinutes).toBeUndefined();
    const r = day("2027-01-02", [["09:00", "11:00"], ["11:10", "13:10"]]);
    expect(r.offDayBreakMinutes).toBe(20);
    expect(r.workedMinutes).toBe(220);
  });

  it("班別已扣午休 → 午休就是休息", () => {
    const rules = rulesOf();
    const r = computeAttendanceDay(
      [{ inAt: at("2027-01-02", "09:00"), outAt: at("2027-01-02", "16:30") }],
      { start: "09:00", end: "18:00", breakMinutes: 60, breakStart: "12:00" },
      rules,
      { date: "2027-01-02", dayType: "rest_day" },
    );
    expect(r.workedMinutes).toBe(390);
    expect(r.offDayBreakMinutes).toBeUndefined();
  });

  it("已扣晚餐的不重複扣：兩者合計＝應休分鐘", () => {
    // 09:00–19:00 = 600 分 → 應休 60；勾晚餐扣 30 → 休息只再扣 30 → 加班 540。
    const withDinner = day("2027-01-02", [["09:00", "19:00"]], "rest_day", rulesOf(), { dinnerTaken: true });
    expect(withDinner.offDayBreakMinutes).toBe(30);
    expect(withDinner.overtimeMinutes).toBe(540);
    const without = day("2027-01-02", [["09:00", "19:00"]]);
    expect(without.overtimeMinutes).toBe(540);
  });

  it("國定假日做 4 小時：工時 210，但做 1 給 8 的保底不變", () => {
    const r = day("2027-01-01", [["09:00", "13:00"]], "fixed_holiday");
    expect(r.workedMinutes).toBe(210);
    expect(r.overtimeMinutes).toBe(480);
    const pay = (d: ReturnType<typeof day>, method: "monthly" | "hourly") =>
      computePayslip([d], method === "monthly" ? { method, baseSalary: 48000 } : { method, hourlyWage: 200 }, rulesOf(), 0, 0, []).overtimePay;
    expect(pay(r, "monthly")).toBe(1600);
    // 時薪制：3.5h ×2 ＝ 1400 < 保底一日 1600 → 取高者。
    expect(pay(r, "hourly")).toBeGreaterThanOrEqual(1600);
  });

  it("規則可關（null）、可改生效日", () => {
    expect(resolveOffDayBreak(rulesOf({ attendance: { offDayBreak: null } }), "2027-06-01")).toBeNull();
    const early = rulesOf({ attendance: { offDayBreak: { everyMinutes: 240, breakMinutes: 30, effectiveFrom: "2026-12-01" } } });
    expect(day("2026-12-05", [["09:00", "13:00"]], "rest_day", early).workedMinutes).toBe(210);
  });

  it("offDayBreakDeduction：空輸入為 0", () => {
    expect(offDayBreakDeduction([], [], { everyMinutes: 240, breakMinutes: 30 })).toBe(0);
  });
});

describe("overtime.excludeUnapproved", () => {
  it("預設關閉", () => {
    expect(resolveOvertimeExcludeUnapproved(rulesOf())).toBe(false);
    expect(resolveOvertimeExcludeUnapproved(rulesOf({}, { excludeUnapproved: true }))).toBe(true);
  });
});
