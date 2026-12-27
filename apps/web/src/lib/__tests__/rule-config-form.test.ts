import { describe, expect, it } from "vitest";
import { computePayslip, parseRuleConfig, STATUTORY_OVERTIME_RULES, type AttendanceDay, type RuleConfig as EngineConfig } from "@hr/rules";
import type { RuleConfig } from "../admin-api";
import {
  annualAdvancedError,
  BAD_NUMBER,
  applyAnnualLeaveForm,
  applyOvertimeForm,
  applyPensionForm,
  buildTieredRule,
  changesByOthers,
  divisorChangeWarning,
  editedKeys,
  hydrateAnnualLeaveForm,
  hydrateOvertimeForm,
  hydratePensionForm,
  loadCard,
  refreshCard,
  tierTableProblem,
  type AnnualLeaveForm,
  type FormCard,
  type OvertimeParamsForm,
  type PensionForm,
} from "../rule-config-form";
import { effectiveDateForMonth, ruleVersionInForce, scheduledVersions, type RuleConfigExt, type RuleConfigVersionFull } from "../rule-config-api";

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
/** 載入 `loaded` 之後改了 patch 這幾欄。 */
const card = <F extends object>(loaded: F, patch: Partial<F> = {}): FormCard<F> => ({ loaded, form: { ...loaded, ...patch } });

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
    const next = applyPensionForm(
      applyAnnualLeaveForm(applyOvertimeForm(c, card(hydrateOvertimeForm(c))), card(hydrateAnnualLeaveForm(c))),
      card(hydratePensionForm(c)),
    );
    expect(next).toEqual(CONFIGS[name]);
    expect(JSON.stringify(next)).toBe(JSON.stringify(c)); // 頁面用這個判斷「沒有要儲存的修改」
    expect(slip(next)).toEqual(slip(CONFIGS[name]));
    expect(c).toEqual(CONFIGS[name]); // 不改傳入物件
  });
});

const edit = (c: RuleConfig, patch: Partial<OvertimeParamsForm>): RuleConfigExt =>
  applyOvertimeForm(c, card(hydrateOvertimeForm(c), patch));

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

describe("最後一段一定要無上限", () => {
  const capped = cfg("四段、四個警示門檻、最後一段有上限");
  /** 平日加班 11 小時那天的加班費（時薪 200）。 */
  const pay = (c: unknown, overtimeMinutes: number) =>
    computePayslip([{ ...DAYS[1]!, workedMinutes: 480 + overtimeMinutes, overtimeMinutes, lateMinutes: 0, nightMinutes: 0 }], { method: "hourly", baseSalary: 0, hourlyWage: 200 }, parseRuleConfig(c)).gross;
  const threeTiers = base({ rules: [{ when: "weekday_ot", multiplier: 1.334, tiers: three }], dailyCapMinutes: 900 }) as RuleConfig;

  it("引擎：最後一段有上限時，超過的時數是 0 元；清空最後一段會被擋下，不會存出這種設定", () => {
    const cut = structuredClone(threeTiers);
    cut.overtime.rules[0]!.tiers = three.slice(0, 2) as never;
    expect(pay(cut, 660)).toBe(pay(cut, 480)); // 第 9～11 小時沒有錢——這就是要擋的原因
    expect(pay(threeTiers, 660)).toBeGreaterThan(pay(threeTiers, 480));
    const rows = hydrateOvertimeForm(threeTiers).weekdayTiers;
    expect(() => edit(threeTiers, { weekdayTiers: [rows[0]!, rows[1]!, { uptoHours: "", multiplier: "" }] })).toThrow("超過 8 小時的加班沒有倍率");
  });
  it("照提示把最後一段上限留空：後面的時數有錢", () => {
    const rows = hydrateOvertimeForm(threeTiers).weekdayTiers;
    const next = edit(threeTiers, { weekdayTiers: [rows[0]!, { uptoHours: "", multiplier: "1.7" }, { uptoHours: "", multiplier: "" }] });
    expect(pay(next, 660)).toBeGreaterThan(pay(next, 480));
  });
  it("既有的有上限設定沒碰就照樣保留", () => {
    expect(edit(capped, { dailyCapMinutes: "200" }).overtime.rules).toEqual(capped.overtime.rules);
  });
});

describe("已排定的未來版與現行版不同：只寫真的改過的欄", () => {
  const now = base(
    { rules: STATUTORY_OVERTIME_RULES, rounding: { unitMinutes: 30, mode: "floor", minimumMinutes: 30 }, mealBreak: { mode: "auto", afterMinutes: 180, deductMinutes: 30 } },
    { payroll: { method: "monthly", dailyRegularHours: 8, payDay: { hourly: 10, monthly: 5 } }, leave: { annualLeaveIncrement: { afterMonths: 120, perYearDays: 1, maxDays: 30 } } },
  ) as RuleConfig;
  const later = base(
    { rules: [{ when: "weekday_ot", multiplier: 1.334, tiers: three }, { when: "rest_day", multiplier: 1.334, tiers: three }], rounding: { unitMinutes: 15, mode: "round", minimumMinutes: 10 }, mealBreak: { mode: "opt_in", afterMinutes: 60, deductMinutes: 45 }, monthlyAlertHours: [10, 20, 30] },
    { payroll: { method: "monthly", dailyRegularHours: 8, payDay: { hourly: 12, monthly: 7 } }, leave: { annualLeaveIncrement: { afterMonths: 132, perYearDays: 2, maxDays: 35 }, annualLeaveTable: [{ minMonths: 6, days: 4 }] } },
  ) as RuleConfig;
  const ot = (patch: Partial<OvertimeParamsForm>) => applyOvertimeForm(later, card(hydrateOvertimeForm(now), patch));
  const al = (patch: Partial<AnnualLeaveForm>) => applyAnnualLeaveForm(later, card(hydrateAnnualLeaveForm(now), patch));

  it("取整、晚餐、給付日期、特休遞增：同組其他欄維持未來版的值", () => {
    expect(ot({ minimumMinutes: "20" }).overtime.rounding).toEqual({ unitMinutes: 15, mode: "round", minimumMinutes: 20 });
    const sameMode = structuredClone(later) as RuleConfigExt;
    sameMode.overtime.mealBreak = { mode: "auto", afterMinutes: 240, deductMinutes: 45 };
    expect(applyOvertimeForm(sameMode, card(hydrateOvertimeForm(now), { mealDeductMinutes: "40" })).overtime.mealBreak).toEqual({ mode: "auto", afterMinutes: 240, deductMinutes: 40 });
    expect(ot({ payDayMonthly: "6" }).payroll.payDay).toEqual({ hourly: 12, monthly: 6 });
    expect(ot({ payDayMonthly: "" }).payroll.payDay).toEqual({ hourly: 12 });
    expect(al({ maxDays: "32" }).leave?.annualLeaveIncrement).toEqual({ afterMonths: 132, perYearDays: 2, maxDays: 32 });
  });
  it("倍率表、年資表、警示門檻兩版不同：擋下；載入未來版後就能改", () => {
    const rows = hydrateOvertimeForm(now).weekdayTiers.map((r, i) => (i === 1 ? { ...r, multiplier: "1.7" } : r));
    expect(() => ot({ weekdayTiers: rows })).toThrow(/平日加班倍率.*不一樣/);
    expect(() => ot({ monthlyAlertHours: ["30", "40", "46"] })).toThrow(/月加班提醒門檻.*不一樣/);
    expect(() => al({ tiers: [{ minMonths: "6", days: "5" }] })).toThrow(/年資對照表.*不一樣/);
    expect(() => ot({ mealDeductMinutes: "40" })).toThrow(/晚餐扣除方式.*不一樣/);
    const loaded = hydrateOvertimeForm(later);
    expect(applyOvertimeForm(later, card(loaded, { mealDeductMinutes: "40" })).overtime.mealBreak).toEqual({ mode: "opt_in", afterMinutes: 60, deductMinutes: 40 });
    const next = applyOvertimeForm(later, card(loaded, { weekdayTiers: loaded.weekdayTiers.map((r, i) => (i === 2 ? { ...r, multiplier: "3" } : r)) }));
    expect(next.overtime.rules[0]?.tiers).toEqual([...three.slice(0, 2), { multiplier: 3 }]);
  });
  it("未來版已關閉晚餐扣除：只改分鐘不會偷偷重新打開", () => {
    const off = structuredClone(later) as RuleConfigExt;
    off.overtime.mealBreak = null;
    expect(() => applyOvertimeForm(off, card(hydrateOvertimeForm(now), { mealDeductMinutes: "40" }))).toThrow("已經關閉晚餐扣除");
  });
});

describe("分鐘數欄位：整數、不能留空，錯誤寫欄名", () => {
  it.each([
    ["unitMinutes", "取整單位（分）", ["", "0", "7.5", "241", BAD_NUMBER]],
    ["minimumMinutes", "最低計入（分）", ["", "-1", "7.5", "241", BAD_NUMBER]],
    ["mealAfterMinutes", "延長工時超過幾分鐘扣（門檻分）", ["", "-1", "7.5", BAD_NUMBER]],
    ["mealDeductMinutes", "扣除分鐘", ["", "-1", "7.5", "241", BAD_NUMBER]],
    ["dailyCapMinutes", "單日加班上限（分）", ["0", "7.5", BAD_NUMBER]],
    ["hourlyWageDivisor", "時薪除數", ["0", "7.5", "745", BAD_NUMBER]],
  ] as const)("%s", (key, label, bad) => {
    const c = cfg("三段＋國定假日保底");
    for (const text of bad) expect(() => edit(c, { [key]: text })).toThrow(`「${label}」要填`);
    expect(() => parseRuleConfig(edit(c, { [key]: key === "mealAfterMinutes" ? "60" : "20" }))).not.toThrow();
  });
  it("最低計入與晚餐可以明確填 0；單日上限留空＝拿掉設定（畫面有寫等於 240）", () => {
    const c = cfg("三段＋國定假日保底");
    expect(edit(c, { minimumMinutes: "0" }).overtime.rounding?.minimumMinutes).toBe(0);
    expect(edit(c, { mealDeductMinutes: "0" }).overtime.mealBreak?.deductMinutes).toBe(0);
    expect(edit(edit(c, { dailyCapMinutes: "200" }), { dailyCapMinutes: "" }).overtime).not.toHaveProperty("dailyCapMinutes");
  });
});

describe("合理上限與必填日期", () => {
  it("自動扣：扣除不能大於門檻；有勾才扣的建議值（門檻 0、扣 60）可以存", () => {
    const c = cfg("三段＋國定假日保底");
    expect(() => edit(c, { mealAfterMinutes: "20" })).toThrow("不能大於門檻");
    expect(edit(c, { mealMode: "opt_in", mealAfterMinutes: "0", mealDeductMinutes: "60" }).overtime.mealBreak).toEqual({ mode: "opt_in", afterMinutes: 0, deductMinutes: 60 });
  });
  it("線上既有值超過上限：沒改那一欄就不擋、原樣保留", () => {
    const c = base({ rules: STATUTORY_OVERTIME_RULES, rounding: { unitMinutes: 300, mode: "floor", minimumMinutes: 300 }, mealBreak: { mode: "auto", afterMinutes: 10, deductMinutes: 300 } }, { payroll: { method: "monthly", dailyRegularHours: 8, hourlyWageDivisor: 800.5 } }) as RuleConfig;
    const next = edit(c, { dailyCapMinutes: "200", mode: "ceil" });
    expect(next.overtime.rounding).toEqual({ unitMinutes: 300, mode: "ceil", minimumMinutes: 300 });
    expect(next.overtime.mealBreak).toEqual({ mode: "auto", afterMinutes: 10, deductMinutes: 300 });
    expect(next.payroll.hourlyWageDivisor).toBe(800.5);
  });
  it("假日扣休息的生效日清空：擋下，不會改成 2027-01-01", () => {
    const c = base({ rules: STATUTORY_OVERTIME_RULES }, { attendance: { offDayBreak: { everyMinutes: 240, breakMinutes: 30, effectiveFrom: "2026-12-01" } } }) as RuleConfig;
    expect(() => edit(c, { offDayBreakFrom: "" })).toThrow("「生效日」要填");
    expect(edit(c, { offDayBreakEnabled: false, offDayBreakFrom: "" }).attendance?.offDayBreak).toBeNull();
  });
  it("數字框裡不是數字：每一種數字欄都當錯誤，不當留空", () => {
    const c = cfg("三段＋國定假日保底");
    for (const key of ["monthlyCapHours", "fixedHolidayMinChargeHours"] as const) expect(() => edit(c, { [key]: BAD_NUMBER }), key).toThrow();
    expect(() => edit(c, { monthlyAlertHours: [BAD_NUMBER, "40", "46"] })).toThrow("月加班提醒門檻");
    expect(() => edit(c, { weekdayTiers: [{ uptoHours: BAD_NUMBER, multiplier: "1.5" }] })).toThrow("第 1 段的上限");
    const al = hydrateAnnualLeaveForm(c);
    expect(() => applyAnnualLeaveForm(c, card(al, { maxDays: BAD_NUMBER }))).toThrow("加給上限");
    expect(() => applyPensionForm(c, card(hydratePensionForm(c), { employerRatePct: BAD_NUMBER }))).toThrow("數字");
  });
});

describe("晚餐重新啟用、時薪除數、倍率表警告", () => {
  const withMeal = (mealBreak: unknown) => base({ rules: STATUTORY_OVERTIME_RULES, mealBreak }) as RuleConfig;
  it("畫面上重新啟用（自動扣）：要套用的那版是「有勾才扣」，仍照畫面存成自動扣", () => {
    const later = withMeal({ mode: "opt_in", afterMinutes: 0, deductMinutes: 60 });
    const screen = hydrateOvertimeForm(withMeal(null));
    const next = applyOvertimeForm(later, card(screen, { mealBreakEnabled: true, mealDeductMinutes: "45" }));
    expect(next.overtime.mealBreak).toEqual({ mode: "auto", afterMinutes: 180, deductMinutes: 45 });
    expect(applyOvertimeForm(later, card(screen, { mealBreakEnabled: true })).overtime.mealBreak).toEqual({ mode: "auto", afterMinutes: 180, deductMinutes: 30 });
    // 要套用的那版已經一模一樣：不寫。
    const already = withMeal({ mode: "auto" });
    expect(applyOvertimeForm(already, card(screen, { mealBreakEnabled: true }))).toEqual(already);
  });
  it("時薪除數超過原值 ±50% 才問；沒設定＝240", () => {
    const d = (hourlyWageDivisor?: number) => ({ ...base({}), payroll: { method: "monthly", dailyRegularHours: 8, ...(hourlyWageDivisor && { hourlyWageDivisor }) } }) as RuleConfig;
    expect(divisorChangeWarning(d(), d(24))).toContain("從 240 改成 24");
    expect(divisorChangeWarning(d(24), d())).toContain("從 24 改成 240");
    for (const to of [120, 174, 360]) expect(divisorChangeWarning(d(), d(to)), String(to)).toBeNull();
    for (const to of [119, 361]) expect(divisorChangeWarning(d(), d(to)), String(to)).not.toBeNull();
  });
  it("倍率表有缺口、最後一段有上限 → 警告；正常或沒設定 → 沒有", () => {
    const t = (uptoHours: string, multiplier: string) => ({ uptoHours, multiplier });
    expect(tierTableProblem([t("2", "1.34"), t("8", "1.67")], "平日")).toContain("超過 8 小時");
    expect(tierTableProblem([t("", "1.34"), t("", "2")], "平日")).toContain("第 1 段要填上限");
    expect(tierTableProblem([t("2", "1.34"), t("", "1.67"), t("", "")], "平日")).toBeNull();
    expect(tierTableProblem([t("", ""), t("", "")], "平日")).toBeNull();
  });
});

describe("重新載入：別人也改過同一欄", () => {
  const c = (unitMinutes: number, mealBreak: unknown = { mode: "auto", afterMinutes: 180, deductMinutes: 30 }) =>
    base({ rules: STATUTORY_OVERTIME_RULES, rounding: { unitMinutes, mode: "floor", minimumMinutes: 30 }, mealBreak }) as RuleConfig;
  const v = (version: number, effectiveFrom: string, config: RuleConfig): RuleConfigVersionFull => ({ version, effectiveFrom, createdAt: null, active: false, isDefault: false, configValid: true, config });

  it("別人改的是下個月：目前生效的值沒變，也抓得到；改回原值仍算我的決定", () => {
    const before = [v(1, "2020-01-01", c(30))];
    const after = [v(2, "2027-01-01", c(60)), ...before];
    const others = changesByOthers(before, after, new Set(), hydrateOvertimeForm);
    expect(others).toEqual([{ key: "unitMinutes", value: "60", month: "2027-01" }]);
    expect(changesByOthers(before, after, new Set([2]), hydrateOvertimeForm)).toEqual([]);
    const mine = refreshCard(card(hydrateOvertimeForm(c(30)), { unitMinutes: "45" }), hydrateOvertimeForm(c(30)), undefined, others.map((o) => o.key));
    const back = { ...mine, form: { ...mine.form, unitMinutes: "30" } };
    expect(editedKeys(back)).toEqual(["unitMinutes"]);
    expect(applyOvertimeForm(c(60), back).overtime.rounding?.unitMinutes).toBe(30);
  });
  it("別人改了晚餐扣除方式、我改了扣除分鐘：保留舊方式，存檔擋下", () => {
    const theirs = c(30, { mode: "opt_in", afterMinutes: 0, deductMinutes: 60 });
    const mine = refreshCard(card(hydrateOvertimeForm(c(30)), { mealDeductMinutes: "45" }), hydrateOvertimeForm(theirs));
    expect(mine.form.mealMode).toBe("auto");
    expect(() => applyOvertimeForm(theirs, mine)).toThrow(/晚餐扣除方式.*不一樣/);
  });
  it("倍率表兩人都改：就算我改回原樣也擋下", () => {
    const start = hydrateOvertimeForm(c(30));
    const theirs = c(30);
    theirs.overtime.rules = theirs.overtime.rules.map((r) => (r.when === "weekday_ot" ? { ...r, tiers: three } : r));
    const mine = refreshCard(card(start, { weekdayTiers: [{ uptoHours: "", multiplier: "9" }] }), hydrateOvertimeForm(theirs));
    expect(() => applyOvertimeForm(theirs, mine)).toThrow(/平日加班倍率.*不一樣/);
    expect(() => applyOvertimeForm(theirs, { ...mine, form: { ...mine.form, weekdayTiers: start.weekdayTiers } })).toThrow(/平日加班倍率.*不一樣/);
  });
});

describe("存檔後的表單狀態", () => {
  it("送出的欄位換回生效值、不再算改過；送出後才打的字與別張卡的修改保留", () => {
    const fresh = { a: "1", b: "1" };
    const edited = { loaded: fresh, form: { a: "2", b: "1" } };
    expect(refreshCard(edited, fresh, edited.form)).toEqual(loadCard(fresh));
    expect(refreshCard(edited, fresh)).toEqual(edited);
    expect(refreshCard({ loaded: fresh, form: { a: "2", b: "9" } }, fresh, edited.form)).toEqual({ loaded: fresh, form: { a: "1", b: "9" } });
  });
});

describe("特休、勞退卡", () => {
  const al = (c: RuleConfig, patch: Partial<AnnualLeaveForm>) => applyAnnualLeaveForm(c, card(hydrateAnnualLeaveForm(c), patch));
  const pf = (c: RuleConfig, patch: Partial<PensionForm>) => applyPensionForm(c, card(hydratePensionForm(c), patch));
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
  it("選月份 → 生效日：平常是 1 日；同月已有較晚的版本就用同一天，存了才會採用", () => {
    const mid = [v(5, "2027-01-20"), ...rows];
    expect(effectiveDateForMonth(rows, "2027-01")).toEqual({ date: "2027-01-01", after: null });
    const { date, after } = effectiveDateForMonth(mid, "2027-01");
    expect([date, after?.version]).toEqual(["2027-01-20", 5]);
    expect(ruleVersionInForce([v(6, "2027-01-01"), ...mid], "2027-01-01")?.version).toBe(5); // 填 1 日不會被採用
    expect(ruleVersionInForce([v(6, date), ...mid], "2027-01-01")?.version).toBe(6);
  });
  it("之後排定的版本", () => {
    expect(scheduledVersions(rows, "2026-12-27").map((r) => r.version)).toEqual([3, 4]);
    expect(scheduledVersions(rows, "2027-02-01")).toEqual([]);
    // 選版以月為單位：本月稍晚生效的這個月就採用了，不算「之後」。
    expect(scheduledVersions([v(5, "2026-12-30"), ...rows], "2026-12-27").map((r) => r.version)).toEqual([3, 4]);
  });
});
