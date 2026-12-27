import { describe, expect, it } from "vitest";
import { computePayslip, parseRuleConfig, STATUTORY_OVERTIME_RULES, type AttendanceDay, type RuleConfig as EngineConfig } from "@hr/rules";
import type { RuleConfig } from "../admin-api";
import {
  annualAdvancedError,
  applyAnnualLeaveForm,
  applyOvertimeForm,
  applyPensionForm,
  buildTieredRule,
  hydrateAnnualLeaveForm,
  hydrateOvertimeForm,
  hydratePensionForm,
  type AnnualLeaveForm,
  type OvertimeParamsForm,
  type PensionForm,
} from "../rule-config-form";
import { nextScheduledVersion, ruleVersionInForce, type RuleConfigExt, type RuleConfigVersionFull } from "../rule-config-api";

/** 全部假資料：涵蓋兩段／三段／四段、無 tiers、整條規則不存在、holidayPricing、minChargeHours、compTime 與表單沒有的鍵。 */
const base = (over: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({
  attendance_bonus: { base: 2000, tiers: [{ lateMinutesUpTo: 5, deduct: 0 }, { lateMinutesUpTo: null, deduct: 2000 }] },
  overtime: { rules: [], ...over },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "monthly", dailyRegularHours: 8 },
  ...rest,
});
const three = [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8, multiplier: 1.666667 }, { multiplier: 2.666667 }];

const CONFIGS: Record<string, unknown> = {
  "法定預設（平日兩段）": base({ rules: STATUTORY_OVERTIME_RULES }),
  "三段＋國定假日保底": base({
    rules: [
      { when: "weekday_ot", multiplier: 1.334, tiers: three },
      { when: "rest_day", multiplier: 1.334, tiers: three },
      { when: "fixed_holiday", multiplier: 1, minChargeHours: 8 },
    ],
    rounding: { unitMinutes: 30, mode: "floor", minimumMinutes: 30 },
    mealBreak: { afterMinutes: 180, deductMinutes: 30 },
    monthlyAlertHours: [36, 40, 46],
  }),
  "無 tiers、holidayPricing=rule、minChargeHours、compTime": base(
    {
      holidayPricing: "rule",
      rules: [
        { when: "rest_day", multiplier: 1.67, minChargeHours: 4 },
        { when: "fixed_holiday", multiplier: 2, compTime: true },
        { when: "weekday_ot", multiplier: 1.5 },
        { when: "regular_leave", multiplier: 2, compTime: true, minChargeHours: 8 },
      ],
    },
    {
      payroll: { method: "by_attendance_days", overtimeFlatHourly: 250, dailyRegularHours: 7.5, hourlyDailyRounding: { unitMinutes: 15, mode: "round" }, payDay: { monthly: 5 } },
      attendance: { defaultLunch: { start: "12:30", minutes: 45 }, offDayBreak: null },
      leave: { annualLeaveTypeCode: "al" },
      pension: { employerRate: 0.0725, wageBrackets: [{ effectiveFrom: "2026-01-01", levels: [1500, 3000] }] },
      allowance: { mealTaxFreeMonthly: 2400 },
      leave_deduction: { lateEarly: { enabled: true } },
    },
  ),
  "只有 holidayPricing=legal、沒有任何規則": base({ holidayPricing: "legal", mealBreak: null, monthlyAlertHours: [] }),
  "四段、四個警示門檻、最後一段有上限": base({
    rules: [{ when: "weekday_ot", multiplier: 1, tiers: [...three.slice(0, 2), { uptoHours: 10, multiplier: 2 }, { uptoHours: 12, multiplier: 3 }], compTime: false }],
    monthlyAlertHours: [20, 30, 36, 46],
    rounding: { unitMinutes: 1 },
    mealBreak: { mode: "opt_in" },
  }),
};

const cfg = (name: string) => structuredClone(CONFIGS[name]) as RuleConfig;
const none = new Set<never>();
const allKeys = <F extends object>(f: F) => new Set(Object.keys(f) as (keyof F)[]);

/** 用計薪引擎實算一個月：平日加班、休息日、例假、國定假日各一天（含 3／9／11 小時），比整張薪資單。 */
const DAYS: AttendanceDay[] = (
  [["2026-11-02", "workday", 780, 300], ["2026-11-03", "workday", 1080, 600], ["2026-11-07", "rest_day", 180, 180], ["2026-11-14", "rest_day", 660, 660], ["2026-11-08", "regular_leave", 240, 240], ["2026-11-12", "fixed_holiday", 120, 120], ["2026-11-13", "fixed_holiday", 540, 540]] as const
).map(([date, dayType, workedMinutes, overtimeMinutes]) => ({ date, dayType, workedMinutes, overtimeMinutes, lateMinutes: 10, nightMinutes: 60 }));
const slip = (c: unknown) => {
  const rules: EngineConfig = parseRuleConfig(c);
  return [
    computePayslip(DAYS, { method: "monthly", baseSalary: 48000 }, rules),
    computePayslip(DAYS, { method: "hourly", baseSalary: 0, hourlyWage: 200 }, rules),
  ];
};

describe("載入 → 不改 → 存檔：規則不變", () => {
  it.each(Object.keys(CONFIGS))("%s", (name) => {
    const c = cfg(name);
    parseRuleConfig(c); // 夾具本身是合法設定
    const ot = hydrateOvertimeForm(c);
    const al = hydrateAnnualLeaveForm(c);
    const pf = hydratePensionForm(c);
    // 沒碰任何欄位；以及每一欄都點過、但最後值沒變——兩種都要一字不差。
    for (const next of [
      applyPensionForm(applyAnnualLeaveForm(applyOvertimeForm(c, ot, none), al, none), pf, none),
      applyPensionForm(applyAnnualLeaveForm(applyOvertimeForm(c, ot, allKeys(ot)), al, allKeys(al)), pf, allKeys(pf)),
    ]) {
      expect(next).toEqual(CONFIGS[name]);
      expect(JSON.stringify(next)).toBe(JSON.stringify(c)); // 頁面用這個判斷「沒有要儲存的修改」
      expect(slip(next)).toEqual(slip(CONFIGS[name]));
    }
    expect(c).toEqual(CONFIGS[name]); // 不改傳入物件
  });
});

const edit = (c: RuleConfig, patch: Partial<OvertimeParamsForm>): RuleConfigExt =>
  applyOvertimeForm(c, { ...hydrateOvertimeForm(c), ...patch }, new Set(Object.keys(patch) as (keyof OvertimeParamsForm)[]));

describe("只改一欄，其他原樣", () => {
  it.each(Object.keys(CONFIGS))("%s：改單日上限，除了那一個鍵都不變", (name) => {
    const next = edit(cfg(name), { dailyCapMinutes: "200" });
    const expected = cfg(name) as RuleConfigExt;
    expected.overtime.dailyCapMinutes = 200;
    expect(next).toEqual(expected);
    expect(slip(next)).toEqual(slip(CONFIGS[name]));
  });

  it("改兩段倍率的第二段：還是兩段，不會多出 ×1 的第三段", () => {
    const c = cfg("法定預設（平日兩段）");
    const rows = hydrateOvertimeForm(c).weekdayTiers;
    expect(rows[2]).toEqual({ uptoHours: "", multiplier: "" });
    const next = edit(c, { weekdayTiers: rows.map((r, i) => (i === 1 ? { ...r, multiplier: "1.7" } : r)) });
    expect(next.overtime.rules.find((r) => r.when === "weekday_ot")?.tiers).toEqual([{ uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.7 }]);
    expect(next.overtime.rules.filter((r) => r.when !== "weekday_ot")).toEqual(c.overtime.rules.filter((r) => r.when !== "weekday_ot"));
  });

  it("改單一倍率：minChargeHours 與沒有分段的形狀都保留，holidayPricing 不掉", () => {
    const c = cfg("無 tiers、holidayPricing=rule、minChargeHours、compTime");
    const rows = hydrateOvertimeForm(c).restDayTiers;
    expect(rows[0]).toEqual({ uptoHours: "", multiplier: "1.67" });
    const next = edit(c, { restDayTiers: [{ uptoHours: "", multiplier: "1.8" }, rows[1]!, rows[2]!] });
    expect(next.overtime.rules[0]).toEqual({ when: "rest_day", multiplier: 1.8, minChargeHours: 4 });
    expect(next.overtime.holidayPricing).toBe("rule");
  });

  it("國定假日保底：法定計價沒設定時顯示實際的 8；照規則計價沒設定時留空；清空＝拿掉設定", () => {
    const legal = base({ rules: [{ when: "fixed_holiday", multiplier: 1 }] }) as RuleConfig;
    expect(hydrateOvertimeForm(legal).fixedHolidayMinChargeHours).toBe("8");
    expect(hydrateOvertimeForm(cfg("無 tiers、holidayPricing=rule、minChargeHours、compTime")).fixedHolidayMinChargeHours).toBe("");
    const c = cfg("三段＋國定假日保底");
    expect(edit(c, { fixedHolidayMinChargeHours: "" }).overtime.rules[2]).toEqual({ when: "fixed_holiday", multiplier: 1 });
    expect(edit(c, { fixedHolidayMinChargeHours: "10" }).overtime.rules[2]?.minChargeHours).toBe(10);
  });

  it("改完的設定都過得了後端的格式檢查", () => {
    const next = edit(cfg("無 tiers、holidayPricing=rule、minChargeHours、compTime"), {
      mealBreakEnabled: false, monthlyCapHours: "", hourlyDailyRoundingEnabled: false, payDayMonthly: "", payDayHourly: "10", offDayBreakEnabled: true, lateEarlyEnabled: false,
    });
    expect(() => parseRuleConfig(next)).not.toThrow();
    expect(next.payroll).toEqual({ method: "by_attendance_days", overtimeFlatHourly: 250, dailyRegularHours: 7.5, payDay: { hourly: 10 } });
    expect(next.attendance).toEqual({ defaultLunch: { start: "12:30", minutes: 45 }, offDayBreak: { everyMinutes: 240, breakMinutes: 30, effectiveFrom: "2027-01-01" } });
  });
});

describe("倍率表填錯要擋，不能補成 ×1", () => {
  const t = (uptoHours: string, multiplier: string) => ({ uptoHours, multiplier });
  it.each([
    ["全部空白", [t("", ""), t("", "")]],
    ["中間沒填倍率", [t("2", "1.34"), t("8", ""), t("", "2")]],
    ["中間空一列", [t("2", "1.34"), t("", ""), t("", "2")]],
    ["中間沒填上限", [t("", "1.34"), t("", "2")]],
    ["上限沒有變大", [t("8", "1.34"), t("2", "2")]],
    ["倍率 0", [t("", "0")]],
  ])("%s", (_name, rows) => {
    expect(() => buildTieredRule("weekday_ot", rows, undefined, "平日加班倍率")).toThrow(/平日加班倍率/);
  });
});

describe("特休、勞退卡", () => {
  const al = (c: RuleConfig, patch: Partial<AnnualLeaveForm>) => applyAnnualLeaveForm(c, { ...hydrateAnnualLeaveForm(c), ...patch }, new Set(Object.keys(patch) as (keyof AnnualLeaveForm)[]));
  const pf = (c: RuleConfig, patch: Partial<PensionForm>) => applyPensionForm(c, { ...hydratePensionForm(c), ...patch }, new Set(Object.keys(patch) as (keyof PensionForm)[]));
  const c = () => cfg("無 tiers、holidayPricing=rule、minChargeHours、compTime");

  it("只改制度：不把年資表寫死", () => {
    expect(al(c(), { basis: "calendar" }).leave).toEqual({ annualLeaveBasis: "calendar", annualLeaveTypeCode: "al" });
  });
  it("只改自提基數：提撥率、分級表、免稅額不變；清空提撥率只拿掉那個鍵", () => {
    const next = pf(c(), { selfContribBase: "labor_insured" });
    expect(next.pension).toEqual({ ...(c() as RuleConfigExt).pension, selfContribBase: "labor_insured" });
    expect(next.allowance).toEqual({ mealTaxFreeMonthly: 2400 });
    expect(pf(c(), { employerRatePct: "" }).pension).not.toHaveProperty("employerRate");
  });
  it("進階欄位填錯：說得出是哪一欄，也存不進去", () => {
    const bad = { ...hydrateAnnualLeaveForm(c()), tiers: [{ minMonths: "6", days: "3" }, { minMonths: "", days: "" }] };
    expect(annualAdvancedError(bad)).toContain("第 2 列");
    expect(() => al(c(), { tiers: bad.tiers })).toThrow("第 2 列");
    expect(() => pf(c(), { employerRatePct: "5" })).toThrow("6%");
  });
});

describe("存檔底稿版本", () => {
  const v = (version: number, effectiveFrom: string | null, isDefault = false): RuleConfigVersionFull => ({
    version, effectiveFrom, createdAt: null, active: false, isDefault, configValid: true, config: base({}) as RuleConfig,
  });
  const rows = [v(4, "2027-02-01"), v(3, "2027-01-01"), v(2, "2027-01-01"), v(1, "2026-06-15"), v(0, null, true)];
  it("取生效月份實際採用的版本：同日取版本號大的，已排定的修改不會被漏掉", () => {
    expect(ruleVersionInForce(rows, "2026-12-27")?.version).toBe(1);
    expect(ruleVersionInForce(rows, "2027-01-01")?.version).toBe(3);
    expect(ruleVersionInForce(rows, "2026-01-01")?.version).toBe(0);
    expect(ruleVersionInForce([], "2026-01-01")).toBeNull();
  });
  it("之後排定的版本", () => {
    expect(nextScheduledVersion(rows, "2026-12-27")?.version).toBe(3);
    expect(nextScheduledVersion(rows, "2027-02-01")).toBeNull();
  });
});
