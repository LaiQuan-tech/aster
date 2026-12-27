/**
 * 公司設定檢查：比對邏輯是純函式。先驗「正式環境目前的設定」整張表的預期結果，再逐項驗異常設定值（每項都和計薪引擎對拍）。
 * 全部假資料，不打 API。
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ANNUAL_LEAVE_INCREMENT,
  DEFAULT_ANNUAL_LEAVE_TABLE,
  STATUTORY_LEAVES,
  computePayslip,
  offDayBreakDeduction,
  parseRuleConfig,
  statutoryLeaveAvailable,
  type AttendanceDay,
  type RuleConfig,
} from "@hr/rules";
import { annualLeaveDaysFor, annualLeaveShortfalls, buildSettingChecks, exactRate, hoursMinutesText, type SettingCheckRow } from "../law-setting-check";
import { buildPayrollLogic, overtimeSegments, overtimeShortfalls, overtimeTiersText, type CompanyLeaveType } from "../law-tracking";

const TIERS = [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8, multiplier: 1.666667 }, { multiplier: 2.666667 }];
const TODAY = "2026-12-27";

/** 正式環境目前的設定形狀。 */
function rules(over: (r: RuleConfig) => void = () => {}): RuleConfig {
  const config = parseRuleConfig({
    attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
    overtime: {
      rules: [
        { when: "weekday_ot", multiplier: 1.334, tiers: TIERS },
        { when: "rest_day", multiplier: 1.334, tiers: TIERS },
        { when: "fixed_holiday", multiplier: 1, minChargeHours: 8 },
      ],
      rounding: { unitMinutes: 30, mode: "floor", minimumMinutes: 30 },
      mealBreak: { afterMinutes: 180, deductMinutes: 30 },
      monthlyCapHours: 40,
      dailyCapMinutes: 240,
    },
    night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
    payroll: { method: "monthly", dailyRegularHours: 8, hourlyWageDivisor: 240 },
  });
  over(config);
  return config;
}

/** 系統自動補建的法定假別（今天已生效的每一種各一筆，代碼與名稱同內建）。 */
const PRESETS: CompanyLeaveType[] = STATUTORY_LEAVES.filter((d) => statutoryLeaveAvailable(d.kind, TODAY)).map((d) => ({ id: d.code, code: d.code, name: d.name, paid: true, deduct_rate: null }));

const SAVED: { version: number; effectiveFrom: string | null; isDefault: boolean } = { version: 3, effectiveFrom: "2026-12-01", isDefault: false };
const check = (r: RuleConfig, leaveTypes: CompanyLeaveType[] = PRESETS, version = SAVED, today = TODAY) => buildSettingChecks({ rules: r, leaveTypes, today, version });
const rowOf = (r: RuleConfig, key: string, leaveTypes: CompanyLeaveType[] = PRESETS): SettingCheckRow => check(r, leaveTypes).rows.find((x) => x.key === key)!;
type Tier = { uptoHours?: number; multiplier: number };
const ruleOf = (r: RuleConfig, when: string) => r.overtime.rules.find((x) => x.when === when)!;
const setTiers = (r: RuleConfig, when: string, tiers: Tier[]) => {
  const rule = ruleOf(r, when);
  rule.tiers = tiers as NonNullable<typeof rule.tiers>;
  rule.multiplier = tiers[0]!.multiplier;
};
/** 引擎對拍：月薪 36,000、平日（或指定日別）加班 minutes 分鐘的加班費。 */
const otPay = (r: RuleConfig, minutes: number, dayType: AttendanceDay["dayType"] = "workday") =>
  computePayslip([{ date: "2026-01-05", workedMinutes: dayType === "workday" ? 480 + minutes : minutes, lateMinutes: 0, overtimeMinutes: minutes, nightMinutes: 0, dayType }], { method: "monthly", baseSalary: 36000 }, r).overtimePay;

describe("正式環境目前的設定", () => {
  const result = check(rules());

  it("總結：1 項需要調整（加班取整）、2 項需人工確認（用餐扣除、假日出勤扣休息），需要調整的排最前面", () => {
    expect(result.summary).toBe("目前有 1 項設定需要調整。另有 2 項系統判斷不了，需要人工確認。");
    expect(result.notice).toBeNull();
    expect([result.fixCount, result.manualCount]).toEqual([1, 2]);
    expect(result.rows.map((r) => `${r.key}:${r.status}`)).toEqual([
      "ot-rounding:fix",
      "ot-meal:manual",
      "off-day-break:manual",
      "ot-weekday_ot:ok",
      "ot-rest_day:ok",
      "ot-fixed_holiday:ok",
      "ot-regular_leave:ok",
      "ot-wage-base:ok",
      "hourly-divisor:ok",
      "daily-regular-hours:ok",
      "ot-monthly-cap:ok",
      "ot-daily-cap:ok",
      "ot-exclude-unapproved:ok",
      "annual-leave:ok",
      "pension-rate:ok",
      "leave-ok:ok",
    ]);
  });

  it("加班倍率 1.334／1.666667／2.666667 合格，捨入誤差不誤判；法定寫成分數；休息日依據補勞動部解釋", () => {
    const weekday = result.rows.find((r) => r.key === "ot-weekday_ot")!;
    expect(weekday).toMatchObject({
      company: "第 1～2 小時 ×1.334；第 3～8 小時 ×1.666667；第 9 小時起 ×2.666667",
      statutory: "第 1～2 小時 ×1⅓；第 3 小時起 ×1⅔（都是「以上」）",
      statusText: "合格",
      where: null,
      law: "勞基法第 24 條第 1 項",
    });
    const rest = result.rows.find((r) => r.key === "ot-rest_day")!;
    expect(rest.statutory).toBe("第 1～2 小時 ×1⅓；第 3～8 小時 ×1⅔；第 9 小時起 ×2⅔（都是「以上」）");
    expect(rest.law).toBe("勞基法第 24 條第 2 項（超過 8 小時的部分 ×2⅔ 依勞動部解釋）");
    const holiday = result.rows.find((r) => r.key === "ot-fixed_holiday")!;
    expect(holiday.company).toBe("第 1～8 小時 ×1；第 9～10 小時 ×1.334；第 11 小時起 ×1.666667；只要出勤就至少算 8 小時");
    expect(holiday.statutory).toContain("只要出勤就至少加發 8 小時");
  });

  it("例假日：法定標準加「並應事後補假一日」，說明寫補假要人資手動安排", () => {
    const row = result.rows.find((r) => r.key === "ot-regular_leave")!;
    expect(row.statutory).toBe("第 1～8 小時 ×1；第 9～10 小時 ×1⅓；第 11 小時起 ×1⅔；只要出勤就至少加發 8 小時（月薪以外另外加發）；並應事後補假一日");
    expect(row.note).toContain("補假要由人資手動安排，系統只標示。");
    expect(result.rows.find((r) => r.key === "ot-fixed_holiday")!.statutory).not.toContain("補假");
  });

  it("加班起算與取整：低於法定；舉例是引擎實算（25 分算 0、50 分算 30）；欄位名稱照畫面；不寫死老闆已同意", () => {
    const row = result.rows[0]!;
    expect(row).toMatchObject({ item: "加班起算與取整", company: "滿 30 分鐘才算、以 30 分鐘為單位無條件捨去", status: "fix", statusText: "低於法定" });
    expect(row.note).toContain("加班 25 分鐘算 0 分鐘、加班 50 分鐘算 30 分鐘");
    expect(row.note).toContain("若公司決定沿用，請了解有補發風險");
    expect(row.note).toContain("把「取整單位（分）」改成 1、「最低計入（分）」改成 0");
    expect(JSON.stringify(result)).not.toContain("已同意");
    expect(row.where).toEqual({ href: "/admin/module-settings", label: "設定 → 規則參數", hint: "「差勤參數」的「取整單位（分）」「取整模式」「最低計入（分）」" });
  });

  it("用餐扣除：需人工確認，說明員工真的有休息才可以扣", () => {
    const row = result.rows[1]!;
    expect(row).toMatchObject({ company: "當天加班超過 180 分鐘，自動扣 30 分鐘", status: "manual", statusText: "需人工確認" });
    expect(row.note).toContain("員工真的有休息才可以扣");
    expect(row.where?.hint).toBe("「差勤參數」的「晚餐扣除方式」");
  });

  it("每月上限 40：合格且較嚴格，說明寫 46／54／138；每日上限 8 + 4 = 12 合格", () => {
    const monthly = result.rows.find((r) => r.key === "ot-monthly-cap")!;
    expect(monthly).toMatchObject({ company: "每月 40 小時", statutory: "每月 46 小時", statusText: "合格（比法定嚴格）" });
    expect(monthly.note).toContain("可以到每月 54 小時，但每三個月合計不得超過 138 小時");
    expect(result.rows.find((r) => r.key === "ot-daily-cap")!).toMatchObject({
      company: "單日加班上限 4 小時（正常工時 8 小時 + 加班 4 小時 = 一天 12 小時）",
      statusText: "合格",
      statutory: "正常工時加加班，一天不得超過 12 小時",
    });
  });

  it("特休：沒有自訂時講明直接用法定年資表；勞退 6% 合格；時薪除數 240 合格；全勤沒設 → 合格並提醒固定津貼", () => {
    expect(result.rows.find((r) => r.key === "annual-leave")!).toMatchObject({ company: "週年制；沒有另外設定，直接用法定年資表", statusText: "合格" });
    expect(result.rows.find((r) => r.key === "pension-rate")!).toMatchObject({ company: "6%（沒有另外設定）", statutory: "至少 6%", statusText: "合格" });
    expect(result.rows.find((r) => r.key === "hourly-divisor")!).toMatchObject({ company: "月薪 ÷ 240", statusText: "合格" });
    const base = result.rows.find((r) => r.key === "ot-wage-base")!;
    expect(base).toMatchObject({ company: "規則沒有設全勤獎金", statusText: "合格" });
    expect(base.note).toContain("固定津貼要不要算進加班費，是在每位員工的薪資資料逐項勾選，這張表讀不到");
  });
});

describe("加班倍率", () => {
  const exactRules = (over: (r: RuleConfig) => void) =>
    rules((r) => {
      r.overtime.rounding = { unitMinutes: 1, mode: "floor", minimumMinutes: 0 };
      r.overtime.mealBreak = null;
      over(r);
    });

  it("exactRate：Excel 小數寫法還原成分數", () => {
    expect(exactRate(1.334)).toBeCloseTo(4 / 3, 12);
    expect(exactRate(1.666667)).toBeCloseTo(5 / 3, 12);
    expect(exactRate(2.666667)).toBeCloseTo(8 / 3, 12);
    expect(exactRate(1)).toBe(1);
  });

  it("平日 1.33 → 低於法定，直接寫每小時差多少（月薪 36,000）；1.333333 與 1.34 合格；1.3333 不合格", () => {
    const low = rowOf(rules((r) => setTiers(r, "weekday_ot", [{ uptoHours: 2, multiplier: 1.33 }, { multiplier: 1.666667 }])), "ot-weekday_ot");
    expect(low).toMatchObject({ status: "fix", statusText: "低於法定" });
    expect(low.note).toContain("前 2 小時公司是 ×1.33，法定至少 ×1⅓（約 1.3333）；以月薪 36,000 元（時薪 150 元）為例，這一段每小時少付 0.5 元");
    expect(low.where).toEqual({ href: "/admin/module-settings", label: "設定 → 規則參數", hint: "「差勤參數」的「加班分段倍率」" });
    for (const [m, status] of [[1.333333, "ok"], [1.34, "ok"], [1.3333, "fix"]] as const) {
      expect(rowOf(rules((r) => setTiers(r, "weekday_ot", [{ uptoHours: 2, multiplier: m }, { multiplier: 1.666667 }])), "ot-weekday_ot").status).toBe(status);
    }
  });

  it("差距大時寫出金額，不說「少付一點」：平日全部 ×1 → 每小時少付 50 元、100 元", () => {
    const flatOne = rowOf(rules((r) => setTiers(r, "weekday_ot", [{ multiplier: 1 }])), "ot-weekday_ot");
    expect(flatOne.status).toBe("fix");
    expect(flatOne.note).toContain("前 2 小時公司是 ×1，法定至少 ×1⅓（約 1.3333）；以月薪 36,000 元（時薪 150 元）為例，這一段每小時少付 50 元");
    expect(flatOne.note).toContain("超過 2 小時的部分公司是 ×1，法定至少 ×1⅔（約 1.6667）；以月薪 36,000 元（時薪 150 元）為例，這一段每小時少付 100 元");
    expect(flatOne.note).not.toContain("少付一點");
  });

  it("切點不是整數小時也抓得到（2.5、8.5）：公司欄照實際切點寫；與引擎對拍", () => {
    // 平日切在 2.5：第 2～2.5 小時公司還在 ×1.334，法定已是 1⅔
    const r1 = exactRules((r) => setTiers(r, "weekday_ot", [{ uptoHours: 2.5, multiplier: 1.334 }, { multiplier: 1.666667 }]));
    const weekday = rowOf(r1, "ot-weekday_ot");
    expect(weekday.status).toBe("fix");
    expect(weekday.company).toBe("前 2.5 小時 ×1.334；超過 2.5 小時的部分 ×1.666667");
    expect(weekday.note).toContain("超過 2 小時到 2.5 小時的部分公司是 ×1.334，法定至少 ×1⅔（約 1.6667）");
    expect(overtimeShortfalls(ruleOf(r1, "weekday_ot"), { multiplier: 1.334, tiers: [{ uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.666667 }] })).toEqual([
      { from: 2, to: 2.5, company: 1.334, statutory: exactRate(1.666667), unpaid: false },
    ]);
    // 引擎：加班 2.5 小時實付 150 × 1.334 × 2.5 = 500.25，法定最少 150 ×（2 × 4/3 + 0.5 × 5/3）= 525
    expect(otPay(r1, 150)).toBe(500.25);
    expect(otPay(r1, 150)).toBeLessThan(150 * (2 * (4 / 3) + 0.5 * (5 / 3)));

    // 休息日切在 8.5：第 8～8.5 小時公司還在 ×1.666667，法定已是 2⅔
    const r2 = exactRules((r) => setTiers(r, "rest_day", [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8.5, multiplier: 1.666667 }, { multiplier: 2.666667 }]));
    const rest = rowOf(r2, "ot-rest_day");
    expect(rest.status).toBe("fix");
    expect(rest.company).toBe("前 2 小時 ×1.334；超過 2 小時到 8.5 小時 ×1.666667；超過 8.5 小時的部分 ×2.666667");
    expect(rest.note).toContain("超過 8 小時到 8.5 小時的部分公司是 ×1.666667，法定至少 ×2⅔（約 2.6667）");
    const legalRest = rules();
    expect(otPay(r2, 510, "rest_day")).toBeLessThan(otPay(legalRest, 510, "rest_day"));
    expect(otPay(r2, 480, "rest_day")).toBe(otPay(legalRest, 480, "rest_day"));
    // 算薪邏輯頁共用同一個文字函式，也照實際切點寫
    expect(overtimeTiersText(ruleOf(r1, "weekday_ot"))).toBe("前 2.5 小時 ×1.334；超過 2.5 小時的部分 ×1.666667");
  });

  it("整數切點的各級距：平日第 3 小時起 1.66、休息日第 9 小時起 2.66、休息日漏了第三段", () => {
    const weekday = rowOf(rules((r) => setTiers(r, "weekday_ot", [{ uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.66 }])), "ot-weekday_ot");
    expect(weekday.status).toBe("fix");
    expect(weekday.note).toContain("超過 2 小時的部分公司是 ×1.66，法定至少 ×1⅔（約 1.6667）；以月薪 36,000 元（時薪 150 元）為例，這一段每小時少付 1 元");
    const rest = rowOf(rules((r) => setTiers(r, "rest_day", [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8, multiplier: 1.666667 }, { multiplier: 2.66 }])), "ot-rest_day");
    expect(rest.status).toBe("fix");
    expect(rest.note).toContain("超過 8 小時的部分公司是 ×2.66，法定至少 ×2⅔");
    expect(rowOf(rules((r) => setTiers(r, "rest_day", [{ uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.666667 }])), "ot-rest_day").status).toBe("fix");
  });

  it("最後一段有上限（沒有無上限段）：超過的時數引擎完全不付 → 低於法定，講明不算加班費", () => {
    const r = exactRules((x) => setTiers(x, "weekday_ot", [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 4, multiplier: 1.666667 }]));
    expect(overtimeSegments(ruleOf(r, "weekday_ot"))).toEqual([
      { from: 0, to: 2, multiplier: 1.334 },
      { from: 2, to: 4, multiplier: 1.666667 },
      { from: 4, to: null, multiplier: 0 },
    ]);
    // 引擎：加班 5 小時和 4 小時領一樣多
    expect(otPay(r, 300)).toBe(otPay(r, 240));
    const row = rowOf(r, "ot-weekday_ot");
    expect(row).toMatchObject({ status: "fix", statusText: "低於法定", company: "第 1～2 小時 ×1.334；第 3～4 小時 ×1.666667；超過 4 小時的部分系統不算加班費" });
    expect(row.note).toContain("超過 4 小時的部分系統不算加班費（倍率的最後一段設了上限），法定至少 ×1⅔");
    expect(row.note).toContain("每小時少付 250 元");
    expect(row.note).toContain("請把最後一段的上限拿掉");
    expect(overtimeTiersText(ruleOf(r, "weekday_ot"))).toBe("第 1～2 小時 ×1.334；第 3～4 小時 ×1.666667；超過 4 小時的部分系統不算加班費");
    const warn = buildPayrollLogic({ rules: r, period: "2026-12" }).find((s) => s.key === "overtime")!.rows.find((x) => x.label.startsWith("平日加班"))!.warn;
    expect(warn).toBe("公司設定的倍率有低於法定的時段，請確認。");
  });

  it("國定假日設定 ×0.5 或保底 4 小時：照法定計價（預設）時系統自動補到法定；照公司設定計價時 → 低於法定。去哪裡調指對地方", () => {
    const holiday = (r: RuleConfig) => ruleOf(r, "fixed_holiday");
    const autoRate = rowOf(rules((r) => { holiday(r).multiplier = 0.5; }), "ot-fixed_holiday");
    expect(autoRate).toMatchObject({ status: "auto", statusText: "系統已自動照法定", company: "設定是 ×0.5、至少算 8 小時" });
    expect(autoRate.note).toContain("第 1～8 小時 ×1");
    expect(autoRate.where?.hint).toContain("原始 JSON");
    const autoMin = rowOf(rules((r) => { holiday(r).minChargeHours = 4; }), "ot-fixed_holiday");
    expect(autoMin.status).toBe("auto");
    expect(autoMin.where?.hint).toBe("「差勤參數」的「國定假日做 1 給 8（小時）」");
    const lowRate = rowOf(rules((r) => { holiday(r).multiplier = 0.5; r.overtime.holidayPricing = "rule"; }), "ot-fixed_holiday");
    expect(lowRate).toMatchObject({ status: "fix", statusText: "低於法定" });
    expect(lowRate.where?.hint).toBe("表單沒有這一欄，要請工程人員在「進階」分頁的「原始 JSON」改國定假日的倍率與分段");
    const lowMin = rowOf(rules((r) => { holiday(r).minChargeHours = 4; r.overtime.holidayPricing = "rule"; }), "ot-fixed_holiday");
    expect(lowMin.status).toBe("fix");
    expect(lowMin.note).toContain("法定只要出勤就至少加發 8 小時，公司設定是 4 小時");
  });

  it("例假規則、整條轉補休：表單沒有，指到原始 JSON", () => {
    const low = rowOf(rules((r) => { r.overtime.rules.push({ when: "regular_leave", multiplier: 0.5, minChargeHours: 8 }); }), "ot-regular_leave");
    expect(low.status).toBe("fix");
    expect(low.where?.hint).toBe("表單沒有這一欄，要請工程人員在「進階」分頁的「原始 JSON」改例假日出勤的規則");
    expect(low.note).toContain("補假要由人資手動安排，系統只標示。");
    const comp = rowOf(rules((r) => { ruleOf(r, "rest_day").compTime = true; }), "ot-rest_day");
    expect(comp).toMatchObject({ status: "manual", company: "不發加班費，一律改給補休" });
    expect(comp.where?.hint).toContain("原始 JSON");
  });

  it("有固定加班時薪 → 四種出勤都標需人工確認；設成 0 元 → 低於法定（引擎算出來加班費是 0）", () => {
    const positive = check(rules((r) => { r.payroll.overtimeFlatHourly = 200; }));
    const ot = positive.rows.filter((r) => r.item.startsWith("加班倍率"));
    expect(ot).toHaveLength(4);
    for (const row of ot) {
      expect(row).toMatchObject({ status: "manual", statusText: "需人工確認", company: "每小時固定 200 元，不乘倍率" });
      expect(row.where?.hint).toContain("原始 JSON");
    }
    const zeroRules = rules((r) => { r.payroll.overtimeFlatHourly = 0; });
    expect(otPay(zeroRules, 120)).toBe(0);
    const zero = check(zeroRules).rows.filter((r) => r.item.startsWith("加班倍率"));
    expect(zero).toHaveLength(4);
    for (const row of zero) {
      expect(row).toMatchObject({ status: "fix", statusText: "低於法定", company: "每小時固定 0 元，不乘倍率" });
      expect(row.note).toContain("算出來的加班費就是 0 元");
    }
    // 算薪邏輯頁同樣條件
    const logic = buildPayrollLogic({ rules: zeroRules, period: "2026-12" }).find((s) => s.key === "overtime")!;
    expect(logic.rows.find((x) => x.label === "加班的時薪基數")!.text).toContain("加班一律以固定時薪 0 元計算（公司設定），不用月薪換算。固定時薪不是正數");
    expect(logic.rows.find((x) => x.label.startsWith("平日加班"))!).toMatchObject({ company: "每小時固定 0 元，不乘倍率", warn: "固定加班時薪不是正數，系統算出來的加班費會是 0 元或負數，低於法定，請立刻確認。" });
  });
});

describe("加班時薪有沒有算進全勤", () => {
  const bonus = (include: boolean) =>
    rules((r) => {
      r.attendance_bonus = { base: 2000, tiers: [{ lateMinutesUpTo: 5, deduct: 0 }, { lateMinutesUpTo: null, deduct: 2000 }] };
      r.overtime.includeAttendanceBonus = include;
      r.overtime.rounding = { unitMinutes: 1, mode: "floor", minimumMinutes: 0 };
    });

  it("有全勤但沒算進加班時薪 → 需人工確認，舉例與引擎一致", () => {
    const row = rowOf(bonus(false), "ot-wage-base");
    expect(row).toMatchObject({ status: "manual", statusText: "需人工確認", company: "全勤獎金（基準 2,000 元）沒有算進加班時薪" });
    expect(otPay(bonus(false), 120)).toBe(400.2);
    expect(otPay(bonus(true), 120)).toBe(422.43);
    expect(row.note).toContain("平日加班 2 小時現在給 400.2 元，算進全勤是 422.43 元，差 22.23 元");
    expect(row.note).toContain("固定津貼要不要算進加班費");
    expect(row.where?.hint).toBe("「差勤參數」的「全勤獎金計入加班費基數」");
  });

  it("有算進去 → 合格；有固定加班時薪 → 不適用", () => {
    expect(rowOf(bonus(true), "ot-wage-base")).toMatchObject({ status: "ok", statusText: "合格", company: "全勤獎金（基準 2,000 元）有算進加班時薪" });
    expect(rowOf(rules((r) => { r.payroll.overtimeFlatHourly = 200; }), "ot-wage-base")).toMatchObject({ status: "ok", statusText: "不適用" });
  });
});

describe("其他項目", () => {
  it("每月上限 50 → 超過法定（提到勞資會議 54／138）；60 → 連 54 都超過；46 → 合格", () => {
    const fifty = rowOf(rules((r) => { r.overtime.monthlyCapHours = 50; }), "ot-monthly-cap");
    expect(fifty).toMatchObject({ status: "fix", statusText: "超過法定", company: "每月 50 小時" });
    expect(fifty.note).toContain("如果公司沒有開過勞資會議同意，請調回 46 小時以下");
    expect(fifty.where?.hint).toBe("「差勤參數」的「月加班上限（小時）」");
    expect(rowOf(rules((r) => { r.overtime.monthlyCapHours = 60; }), "ot-monthly-cap").note).toContain("連 54 小時都超過");
    expect(rowOf(rules((r) => { r.overtime.monthlyCapHours = 46; }), "ot-monthly-cap")).toMatchObject({ status: "ok", statusText: "合格" });
  });

  it("每日上限：300 分 → 超過法定；270 分寫成「4 小時 30 分」；180 分 → 合格且較嚴格", () => {
    expect([hoursMinutesText(240), hoursMinutesText(270), hoursMinutesText(30), hoursMinutesText(750)]).toEqual(["4 小時", "4 小時 30 分", "30 分", "12 小時 30 分"]);
    const over = rowOf(rules((r) => { r.overtime.dailyCapMinutes = 300; }), "ot-daily-cap");
    expect(over).toMatchObject({ status: "fix", statusText: "超過法定" });
    expect(over.note).toContain("請把「單日加班上限（分）」調到 240 分（4 小時）以下");
    const half = rowOf(rules((r) => { r.overtime.dailyCapMinutes = 270; }), "ot-daily-cap");
    expect(half).toMatchObject({ status: "fix", company: "單日加班上限 4 小時 30 分（正常工時 8 小時 + 加班 4 小時 30 分 = 一天 12 小時 30 分）" });
    expect(half.note).toContain("系統要到 12 小時 30 分才提醒");
    expect(rowOf(rules((r) => { r.overtime.dailyCapMinutes = 180; }), "ot-daily-cap").statusText).toBe("合格（比法定嚴格）");
  });

  it("取整：照實際分鐘 → 合格；進位 → 合格（比法定好）；只有最低門檻也算低於法定", () => {
    expect(rowOf(rules((r) => { r.overtime.rounding = { unitMinutes: 1, mode: "floor", minimumMinutes: 0 }; }), "ot-rounding")).toMatchObject({ status: "ok", statusText: "合格", company: "照實際分鐘計算，不取整、沒有最低門檻" });
    expect(rowOf(rules((r) => { r.overtime.rounding = { unitMinutes: 30, mode: "ceil", minimumMinutes: 0 }; }), "ot-rounding").statusText).toBe("合格（比法定好）");
    const minOnly = rowOf(rules((r) => { r.overtime.rounding = { unitMinutes: 1, mode: "floor", minimumMinutes: 30 }; }), "ot-rounding");
    expect(minOnly.status).toBe("fix");
    expect(minOnly.note).toContain("加班 25 分鐘算 0 分鐘");
  });

  it("用餐扣除關閉 → 合格；員工勾選才扣 → 仍需人工確認", () => {
    expect(rowOf(rules((r) => { r.overtime.mealBreak = null; }), "ot-meal")).toMatchObject({ status: "ok", company: "不扣" });
    expect(rowOf(rules((r) => { r.overtime.mealBreak = { mode: "opt_in", deductMinutes: 60 }; }), "ot-meal")).toMatchObject({ status: "manual", company: "員工勾選「有用公司晚餐」才扣 60 分鐘" });
  });

  it("假日出勤自動扣休息：沒設＝系統預設 2027-01-01 起；生效前寫「起會開始扣」，生效後寫「已經在扣」；舉例與引擎一致；關閉 → 合格", () => {
    const before = rowOf(rules(), "off-day-break");
    expect(before).toMatchObject({ status: "manual", statusText: "需人工確認" });
    expect(before.company).toBe("2027-01-01 起會開始扣：休息日、例假、國定假日出勤，連續工作滿 4 小時後，自動扣休息（每次最多 30 分鐘）（公司沒有另外設定，這是系統預設）");
    expect(before.note).toContain("現在還沒開始扣，2027-01-01 起的出勤才會扣。");
    expect(before.note).toContain("連續做 5 小時算 4 小時 30 分、連續做 8 小時算 7 小時 30 分");
    expect(before.note).toContain("員工真的有休息才可以扣");
    const rule = { everyMinutes: 240, breakMinutes: 30 };
    expect(offDayBreakDeduction([{ start: 0, end: 5 * 3_600_000 }], [], rule)).toBe(30);
    expect(offDayBreakDeduction([{ start: 0, end: 8 * 3_600_000 }], [], rule)).toBe(30);
    expect(before.where?.hint).toContain("連續工作滿 4 小時後扣休息");
    const after = check(rules(), PRESETS, SAVED, "2027-01-02").rows.find((r) => r.key === "off-day-break")!;
    expect(after.company.startsWith("2027-01-01 起已經在扣：")).toBe(true);
    expect(after.note).not.toContain("現在還沒開始扣");
    const custom = rowOf(rules((r) => { r.attendance = { ...r.attendance, offDayBreak: { everyMinutes: 240, breakMinutes: 60, effectiveFrom: "2026-01-01" } }; }), "off-day-break");
    expect(custom.company).toBe("2026-01-01 起已經在扣：休息日、例假、國定假日出勤，連續工作滿 4 小時後，自動扣休息（每次最多 60 分鐘）");
    expect(rowOf(rules((r) => { r.attendance = { ...r.attendance, offDayBreak: null }; }), "off-day-break")).toMatchObject({ status: "ok", company: "不扣" });
  });

  it("時薪除數 260 → 低於法定；200 → 需人工確認（請假會多扣：1,440 對 1,200，與引擎一致），不可標合格", () => {
    expect(rowOf(rules((r) => { r.payroll.hourlyWageDivisor = 260; }), "hourly-divisor")).toMatchObject({ status: "fix", company: "月薪 ÷ 260" });
    const r200 = rules((r) => { r.payroll.hourlyWageDivisor = 200; });
    const small = rowOf(r200, "hourly-divisor");
    expect(small).toMatchObject({ status: "manual", statusText: "需人工確認", company: "月薪 ÷ 200" });
    expect(small.note).toContain("請假扣款用的是同一個除數，會扣得比較多");
    expect(small.note).toContain("以月薪 36,000 元、請 1 日不給薪的假為例：現在扣 1,440 元，用 240 算是扣 1,200 元。");
    expect(small.where?.hint).toBe("「差勤參數」的「時薪除數」");
    const leaveDay: AttendanceDay = { date: "2026-01-05", workedMinutes: 0, lateMinutes: 0, overtimeMinutes: 0, nightMinutes: 0, dayType: "workday", leaves: [{ code: "x", minutes: 480, deductRate: 1, wageBase: "monthly_total" }] };
    expect(computePayslip([leaveDay], { method: "monthly", baseSalary: 36000 }, r200).leaveDeduction).toBe(1440);
    expect(computePayslip([leaveDay], { method: "monthly", baseSalary: 36000 }, rules()).leaveDeduction).toBe(1200);
  });

  it("每日正常工時 9 → 超過法定（只能改原始 JSON）；未核准加班不計薪 → 需人工確認", () => {
    const nine = rowOf(rules((r) => { r.payroll.dailyRegularHours = 9; }), "daily-regular-hours");
    expect(nine).toMatchObject({ status: "fix", statusText: "超過法定" });
    expect(nine.where?.hint).toContain("原始 JSON");
    expect(rowOf(rules((r) => { r.overtime.excludeUnapproved = true; }), "ot-exclude-unapproved")).toMatchObject({ status: "manual" });
  });

  it("特休：年資表某一年資少於法定 → 列出是哪一段年資", () => {
    expect(annualLeaveDaysFor(5, DEFAULT_ANNUAL_LEAVE_TABLE, DEFAULT_ANNUAL_LEAVE_INCREMENT)).toBe(0);
    expect([6, 12, 24, 36, 60, 120, 132, 288, 480].map((m) => annualLeaveDaysFor(m, DEFAULT_ANNUAL_LEAVE_TABLE, DEFAULT_ANNUAL_LEAVE_INCREMENT))).toEqual([3, 7, 10, 14, 15, 16, 17, 30, 30]);
    expect(annualLeaveShortfalls(DEFAULT_ANNUAL_LEAVE_TABLE, DEFAULT_ANNUAL_LEAVE_INCREMENT)).toEqual([]);
    const low = rowOf(
      rules((r) => {
        r.leave = { ...r.leave, annualLeaveTable: DEFAULT_ANNUAL_LEAVE_TABLE.map((t) => (t.minMonths === 36 ? { ...t, days: 12 } : { ...t })) };
      }),
      "annual-leave",
    );
    expect(low).toMatchObject({ status: "fix", statusText: "低於法定" });
    expect(low.company).toContain("滿 3 年 12 日");
    expect(low.note).toContain("年資滿 3 年～未滿 5 年：公司 12 日、法定 14 日");
    expect(low.where?.hint).toBe("「差勤參數」特休區塊「進階」裡的「年資對照表」與遞增設定");
  });

  it("特休：遞增規則比法定差（封頂 20 日）→ 列出從哪一年資開始不足；少了滿 6 個月那一級也抓得到", () => {
    const capped = rowOf(rules((r) => { r.leave = { ...r.leave, annualLeaveIncrement: { afterMonths: 120, perYearDays: 1, maxDays: 20 } }; }), "annual-leave");
    expect(capped.status).toBe("fix");
    expect(capped.note).toContain("年資滿 15 年～未滿 16 年：公司 20 日、法定 21 日");
    const noHalfYear = rowOf(rules((r) => { r.leave = { ...r.leave, annualLeaveTable: DEFAULT_ANNUAL_LEAVE_TABLE.filter((t) => t.minMonths !== 6).map((t) => ({ ...t })) }; }), "annual-leave");
    expect(noHalfYear.note).toContain("年資滿 6 個月～未滿 1 年：公司 0 日、法定 3 日");
  });

  it("特休：曆年制且年資表不低於法定 → 需人工確認（系統不自動發）", () => {
    expect(rowOf(rules((r) => { r.leave = { ...r.leave, annualLeaveBasis: "calendar" }; }), "annual-leave")).toMatchObject({ status: "manual", company: "曆年制；沒有另外設定，直接用法定年資表" });
  });

  it("勞退提撥率設 5% → 系統已自動照法定（實際用 6%）；8% → 合格（比法定好）；欄位名稱照畫面", () => {
    const low = rowOf(rules((r) => { r.pension = { ...r.pension, employerRate: 0.05 }; }), "pension-rate");
    expect(low).toMatchObject({ status: "auto", statusText: "系統已自動照法定", company: "5%" });
    expect(low.note).toContain("系統實際用 6% 計算");
    expect(low.where?.hint).toBe("「勞健保」分頁「進階」裡的「雇主提撥率」");
    expect(rowOf(rules((r) => { r.pension = { ...r.pension, employerRate: 0.08 }; }), "pension-rate")).toMatchObject({ status: "ok", statusText: "合格（比法定好）", company: "8%" });
  });
});

describe("假別", () => {
  const type = (over: Partial<CompanyLeaveType>): CompanyLeaveType => ({ id: over.code ?? "id", code: "x", name: "測試假", paid: true, deduct_rate: null, ...over });
  const leaveRows = (types: CompanyLeaveType[]) => check(rules(), types).rows.filter((r) => r.key.startsWith("leave-"));
  const available = STATUTORY_LEAVES.filter((d) => statutoryLeaveAvailable(d.kind, TODAY));

  it("系統補建的整套法定假別 → 合格，沒有任何「找不到」", () => {
    expect(leaveRows(PRESETS).map((r) => r.key)).toEqual(["leave-ok"]);
  });

  it("假別主檔全空 → 今天已生效的法定假別逐項「找不到這個假別，員工請不到」，不可合格；還沒生效的不列", () => {
    const result = check(rules(), []);
    const missing = result.rows.filter((r) => r.key.startsWith("leave-missing-"));
    expect(missing).toHaveLength(available.length);
    expect(missing.length).toBeGreaterThan(5);
    for (const row of missing) expect(row).toMatchObject({ status: "fix", statusText: "需要調整", company: "找不到這個假別，員工請不到", where: { href: "/admin/leave-types" } });
    expect(result.rows.find((r) => r.key === "leave-ok")).toBeUndefined();
    expect(result.fixCount).toBe(available.length + 1);
    expect(result.summary).toContain(`目前有 ${available.length + 1} 項設定需要調整。`);
    for (const def of STATUTORY_LEAVES.filter((d) => !statutoryLeaveAvailable(d.kind, TODAY))) {
      expect(result.rows.find((r) => r.key === `leave-missing-${def.kind}`)).toBeUndefined();
    }
  });

  it("只缺一種 → 只列那一種；公司只有一個泛用「喪假」時三種喪假都算有，不誤報", () => {
    const marriage = available.find((d) => d.kind === "marriage")!;
    const withoutMarriage = leaveRows(PRESETS.filter((t) => t.code !== marriage.code));
    expect(withoutMarriage.map((r) => r.item)).toEqual([`找不到法定假別：${marriage.name}`]);
    const bereavementCodes = new Set(available.filter((d) => d.kind.startsWith("bereavement")).map((d) => d.code));
    expect(bereavementCodes.size).toBe(3);
    const generic = [...PRESETS.filter((t) => !bereavementCodes.has(t.code)), type({ id: "b", code: "bereavement", name: "喪假" })];
    expect(leaveRows(generic).map((r) => r.key)).toEqual(["leave-ok"]);
    // 沒有任何喪假 → 三種都列
    expect(leaveRows(PRESETS.filter((t) => !bereavementCodes.has(t.code))).filter((r) => r.key.startsWith("leave-missing-bereavement"))).toHaveLength(3);
  });

  it("公司用不同代碼但指定了法定種類（病假、生理假）→ 算有，不誤報", () => {
    const codes = new Set(available.filter((d) => d.kind === "sick" || d.kind === "menstrual").map((d) => d.code));
    const custom = [
      ...PRESETS.filter((t) => !codes.has(t.code)),
      type({ id: "s", code: "c_sick", name: "身體不適假", statutoryKind: "sick", deduct_rate: 0.5 }),
      type({ id: "m", code: "c_men", name: "女性健康假", statutoryKind: "menstrual", deduct_rate: 0.5 }),
    ];
    expect(leaveRows(custom).map((r) => r.key)).toEqual(["leave-ok"]);
  });

  it("病假扣得比法定多 → 系統已自動照法定；法定假別被停用 → 需要調整，連到假別設定", () => {
    const sick = available.find((d) => d.kind === "sick")!;
    const marriage = available.find((d) => d.kind === "marriage")!;
    const types = PRESETS.map((t) => (t.code === sick.code ? { ...t, paid: false, deduct_rate: 1 } : t.code === marriage.code ? { ...t, disabledAt: "2026-11-01T00:00:00Z" } : t));
    const result = check(rules(), types);
    const pay = result.rows.find((r) => r.key.startsWith("leave-pay-"))!;
    expect(pay).toMatchObject({ item: `請假扣薪比例：${sick.name}`, status: "auto", statusText: "系統已自動照法定", where: { href: "/admin/leave-types" } });
    expect(pay.note).toContain("員工不會被多扣");
    const disabled = result.rows.find((r) => r.key.startsWith("leave-disabled-"))!;
    expect(disabled).toMatchObject({ item: `法定假別被停用：${marriage.name}`, status: "fix", statusText: "需要調整", where: { href: "/admin/leave-types" } });
    expect(result.rows.find((r) => r.key === "leave-ok")).toBeUndefined();
    expect(result.rows.filter((r) => r.key.startsWith("leave-missing-"))).toEqual([]);
    expect(result.fixCount).toBe(2);
    expect(result.summary).toBe("目前有 2 項設定需要調整。另有 2 項系統判斷不了，需要人工確認。");
  });
});

describe("總結與預設值說明", () => {
  it("沒有任何需要調整的 → 「目前沒有需要調整的設定」，仍保留需人工確認數", () => {
    const clean = check(rules((r) => {
      r.overtime.rounding = { unitMinutes: 1, mode: "floor", minimumMinutes: 0 };
      r.overtime.mealBreak = null;
    }));
    expect(clean.summary).toBe("目前沒有需要調整的設定。另有 1 項系統判斷不了，需要人工確認。");
    expect([clean.fixCount, clean.manualCount]).toEqual([0, 1]);
    const none = check(rules((r) => {
      r.overtime.rounding = { unitMinutes: 1, mode: "floor", minimumMinutes: 0 };
      r.overtime.mealBreak = null;
      r.attendance = { ...r.attendance, offDayBreak: null };
    }));
    expect(none.summary).toBe("目前沒有需要調整的設定。");
  });

  it("超過法定（每月上限 50）也算進「需要調整」的數字", () => {
    expect(check(rules((r) => { r.overtime.monthlyCapHours = 50; })).summary).toBe("目前有 2 項設定需要調整。另有 2 項系統判斷不了，需要人工確認。");
  });

  it("規則是系統預設值時講明：還沒存過／內容讀不出來", () => {
    expect(check(rules(), PRESETS, { version: 0, effectiveFrom: null, isDefault: true }).notice).toContain("系統用的是預設值，下表比對的是系統預設值");
    expect(check(rules(), PRESETS, { version: 4, effectiveFrom: "2026-12-01", isDefault: true }).notice).toContain("公司規則第 4 版的內容讀不出來");
  });
});
