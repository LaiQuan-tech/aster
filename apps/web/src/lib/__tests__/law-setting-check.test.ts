/**
 * 公司設定檢查：比對邏輯是純函式。先驗「正式環境目前的設定」整張表的預期結果，再逐項驗「低於法定」的反例。
 * 全部假資料，不打 API。
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_ANNUAL_LEAVE_INCREMENT, DEFAULT_ANNUAL_LEAVE_TABLE, parseRuleConfig, type RuleConfig } from "@hr/rules";
import { annualLeaveDaysFor, annualLeaveShortfalls, buildSettingChecks, exactRate, type SettingCheckRow } from "../law-setting-check";
import type { CompanyLeaveType } from "../law-tracking";

const TIERS = [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8, multiplier: 1.666667 }, { multiplier: 2.666667 }];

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

const SAVED: { version: number; effectiveFrom: string | null; isDefault: boolean } = { version: 3, effectiveFrom: "2026-12-01", isDefault: false };
const check = (r: RuleConfig, leaveTypes: CompanyLeaveType[] = [], version = SAVED) => buildSettingChecks({ rules: r, leaveTypes, today: "2026-12-27", version });
const rowOf = (r: RuleConfig, key: string, leaveTypes: CompanyLeaveType[] = []): SettingCheckRow => check(r, leaveTypes).rows.find((x) => x.key === key)!;
const setTiers = (r: RuleConfig, when: string, tiers: { uptoHours?: number; multiplier: number }[]) => {
  const rule = r.overtime.rules.find((x) => x.when === when)!;
  rule.tiers = tiers as NonNullable<typeof rule.tiers>;
  rule.multiplier = tiers[0]!.multiplier;
};

describe("正式環境目前的設定", () => {
  const result = check(rules());

  it("總結：1 項低於法定（加班取整）、1 項需人工確認（用餐扣除），需要調整的排最前面", () => {
    expect(result.summary).toBe("目前有 1 項設定低於法定，需要確認。另有 1 項系統判斷不了，需要人工確認。");
    expect(result.notice).toBeNull();
    expect([result.fixCount, result.manualCount]).toEqual([1, 1]);
    expect(result.rows.map((r) => `${r.key}:${r.status}`)).toEqual([
      "ot-rounding:fix",
      "ot-meal:manual",
      "ot-weekday_ot:ok",
      "ot-rest_day:ok",
      "ot-fixed_holiday:ok",
      "ot-regular_leave:ok",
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

  it("加班倍率 1.334／1.666667／2.666667 合格，捨入誤差不誤判；法定寫成分數", () => {
    const weekday = result.rows.find((r) => r.key === "ot-weekday_ot")!;
    expect(weekday).toMatchObject({
      company: "第 1～2 小時 ×1.334；第 3～8 小時 ×1.666667；第 9 小時起 ×2.666667",
      statutory: "第 1～2 小時 ×1⅓；第 3 小時起 ×1⅔（都是「以上」）",
      statusText: "合格",
      where: null,
      law: "勞基法第 24 條第 1 項",
    });
    expect(weekday.note).toContain("例如 1.334 改成 1.33");
    expect(result.rows.find((r) => r.key === "ot-rest_day")!.statutory).toBe("第 1～2 小時 ×1⅓；第 3～8 小時 ×1⅔；第 9 小時起 ×2⅔（都是「以上」）");
    const holiday = result.rows.find((r) => r.key === "ot-fixed_holiday")!;
    expect(holiday.company).toContain("只要出勤就至少算 8 小時");
    expect(holiday.statutory).toContain("只要出勤就至少加發 8 小時");
  });

  it("加班起算與取整：低於法定；舉例是引擎實算（25 分算 0、50 分算 30）；不寫死老闆已同意", () => {
    const row = result.rows[0]!;
    expect(row).toMatchObject({ item: "加班起算與取整", company: "滿 30 分鐘才算、以 30 分鐘為單位無條件捨去", status: "fix", statusText: "低於法定" });
    expect(row.note).toContain("加班 25 分鐘算 0 分鐘、加班 50 分鐘算 30 分鐘");
    expect(row.note).toContain("若公司決定沿用，請了解有補發風險");
    expect(JSON.stringify(result)).not.toContain("已同意");
    expect(row.where).toMatchObject({ href: "/admin/module-settings", label: "設定 → 規則參數" });
  });

  it("用餐扣除：需人工確認，說明員工真的有休息才可以扣", () => {
    const row = result.rows[1]!;
    expect(row).toMatchObject({ company: "當天加班超過 180 分鐘，自動扣 30 分鐘", status: "manual", statusText: "需人工確認" });
    expect(row.note).toContain("員工真的有休息才可以扣");
  });

  it("每月上限 40：合格且較嚴格，說明寫 46／54／138；每日上限 8 + 4 = 12 合格", () => {
    const monthly = result.rows.find((r) => r.key === "ot-monthly-cap")!;
    expect(monthly).toMatchObject({ company: "每月 40 小時", statutory: "每月 46 小時", statusText: "合格（比法定嚴格）" });
    expect(monthly.note).toContain("可以到每月 54 小時，但每三個月合計不得超過 138 小時");
    expect(result.rows.find((r) => r.key === "ot-daily-cap")!).toMatchObject({ statusText: "合格", statutory: "正常工時加加班，一天不得超過 12 小時" });
  });

  it("特休：沒有自訂時講明直接用法定年資表；勞退 6% 合格", () => {
    expect(result.rows.find((r) => r.key === "annual-leave")!).toMatchObject({ company: "週年制；沒有另外設定，直接用法定年資表", statusText: "合格" });
    expect(result.rows.find((r) => r.key === "pension-rate")!).toMatchObject({ company: "6%（沒有另外設定）", statutory: "至少 6%", statusText: "合格" });
  });
});

describe("加班倍率的反例", () => {
  it("exactRate：Excel 小數寫法還原成分數", () => {
    expect(exactRate(1.334)).toBeCloseTo(4 / 3, 12);
    expect(exactRate(1.666667)).toBeCloseTo(5 / 3, 12);
    expect(exactRate(2.666667)).toBeCloseTo(8 / 3, 12);
    expect(exactRate(1)).toBe(1);
  });

  it("平日 1.33 → 低於法定，說明每小時少付；1.333333（六位小數的 4/3）與 1.34 合格；1.3333 不合格", () => {
    const low = rowOf(rules((r) => setTiers(r, "weekday_ot", [{ uptoHours: 2, multiplier: 1.33 }, { multiplier: 1.666667 }])), "ot-weekday_ot");
    expect(low).toMatchObject({ status: "fix", statusText: "低於法定" });
    expect(low.note).toContain("第 1 小時公司是 ×1.33，法定至少 ×1⅓（約 1.3333），每小時都會少付一點");
    expect(low.where?.href).toBe("/admin/module-settings");
    for (const [m, status] of [[1.333333, "ok"], [1.34, "ok"], [1.3333, "fix"]] as const) {
      expect(rowOf(rules((r) => setTiers(r, "weekday_ot", [{ uptoHours: 2, multiplier: m }, { multiplier: 1.666667 }])), "ot-weekday_ot").status).toBe(status);
    }
  });

  it("各級距分別抓得到：平日第 3 小時 1.66、休息日第 9 小時 2.66", () => {
    const weekday = rowOf(rules((r) => setTiers(r, "weekday_ot", [{ uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.66 }])), "ot-weekday_ot");
    expect(weekday.status).toBe("fix");
    expect(weekday.note).toContain("第 3 小時公司是 ×1.66，法定至少 ×1⅔");
    const rest = rowOf(rules((r) => setTiers(r, "rest_day", [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8, multiplier: 1.666667 }, { multiplier: 2.66 }])), "ot-rest_day");
    expect(rest.status).toBe("fix");
    expect(rest.note).toContain("第 9 小時公司是 ×2.66，法定至少 ×2⅔");
    // 休息日第 9 小時起只給 1.666667（漏了第三段）也要抓到
    expect(rowOf(rules((r) => setTiers(r, "rest_day", [{ uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.666667 }])), "ot-rest_day").status).toBe("fix");
  });

  it("國定假日設定 ×0.5 或保底 4 小時：照法定計價（預設）時系統自動補到法定 → 系統已自動照法定；照公司設定計價時 → 低於法定", () => {
    const holiday = (r: RuleConfig) => r.overtime.rules.find((x) => x.when === "fixed_holiday")!;
    const auto = rowOf(rules((r) => { holiday(r).multiplier = 0.5; }), "ot-fixed_holiday");
    expect(auto).toMatchObject({ status: "auto", statusText: "系統已自動照法定", company: "設定是 ×0.5、至少算 8 小時" });
    expect(auto.note).toContain("第 1～8 小時 ×1");
    expect(rowOf(rules((r) => { holiday(r).minChargeHours = 4; }), "ot-fixed_holiday").status).toBe("auto");
    const lowRate = rowOf(rules((r) => { holiday(r).multiplier = 0.5; r.overtime.holidayPricing = "rule"; }), "ot-fixed_holiday");
    expect(lowRate).toMatchObject({ status: "fix", statusText: "低於法定" });
    const lowMin = rowOf(rules((r) => { holiday(r).minChargeHours = 4; r.overtime.holidayPricing = "rule"; }), "ot-fixed_holiday");
    expect(lowMin.status).toBe("fix");
    expect(lowMin.note).toContain("法定只要出勤就至少加發 8 小時，公司設定是 4 小時");
  });

  it("有固定加班時薪 → 四種出勤都標需人工確認，不判合格", () => {
    const result = check(rules((r) => { r.payroll.overtimeFlatHourly = 200; }));
    const ot = result.rows.filter((r) => r.key.startsWith("ot-") && r.item.startsWith("加班倍率"));
    expect(ot).toHaveLength(4);
    for (const row of ot) {
      expect(row).toMatchObject({ status: "manual", statusText: "需人工確認", company: "每小時固定 200 元，不乘倍率" });
      expect(row.where?.hint).toContain("原始 JSON");
    }
  });
});

describe("其他項目的反例", () => {
  it("每月上限 50 → 超過法定（提到勞資會議 54／138）；60 → 連 54 都超過；46 → 合格", () => {
    const fifty = rowOf(rules((r) => { r.overtime.monthlyCapHours = 50; }), "ot-monthly-cap");
    expect(fifty).toMatchObject({ status: "fix", statusText: "超過法定", company: "每月 50 小時" });
    expect(fifty.note).toContain("如果公司沒有開過勞資會議同意，請調回 46 小時以下");
    expect(rowOf(rules((r) => { r.overtime.monthlyCapHours = 60; }), "ot-monthly-cap").note).toContain("連 54 小時都超過");
    expect(rowOf(rules((r) => { r.overtime.monthlyCapHours = 46; }), "ot-monthly-cap")).toMatchObject({ status: "ok", statusText: "合格" });
  });

  it("每日上限 300 分（8 + 5 = 13 小時）→ 超過法定；180 分 → 合格且較嚴格", () => {
    const over = rowOf(rules((r) => { r.overtime.dailyCapMinutes = 300; }), "ot-daily-cap");
    expect(over).toMatchObject({ status: "fix", statusText: "超過法定" });
    expect(over.note).toContain("請把單日加班上限調到 4 小時以下");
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

  it("時薪除數 260 → 低於法定；每日正常工時 9 → 超過法定；未核准加班不計薪 → 需人工確認", () => {
    expect(rowOf(rules((r) => { r.payroll.hourlyWageDivisor = 260; }), "hourly-divisor")).toMatchObject({ status: "fix", company: "月薪 ÷ 260" });
    expect(rowOf(rules((r) => { r.payroll.dailyRegularHours = 9; }), "daily-regular-hours")).toMatchObject({ status: "fix", statusText: "超過法定" });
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
    expect(low.where?.hint).toContain("特休年資表");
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

  it("勞退提撥率設 5% → 系統已自動照法定（實際用 6%）；8% → 合格（比法定好）", () => {
    const low = rowOf(rules((r) => { r.pension = { ...r.pension, employerRate: 0.05 }; }), "pension-rate");
    expect(low).toMatchObject({ status: "auto", statusText: "系統已自動照法定", company: "5%" });
    expect(low.note).toContain("系統實際用 6% 計算");
    expect(rowOf(rules((r) => { r.pension = { ...r.pension, employerRate: 0.08 }; }), "pension-rate")).toMatchObject({ status: "ok", statusText: "合格（比法定好）", company: "8%" });
  });
});

describe("假別", () => {
  const type = (over: Partial<CompanyLeaveType>): CompanyLeaveType => ({ id: over.code ?? "id", code: "x", name: "測試假", paid: true, deduct_rate: null, ...over });

  it("病假扣得比法定多 → 系統已自動照法定；法定假別被停用 → 需要調整，連到假別設定", () => {
    const result = check(rules(), [
      type({ code: "sick", name: "病假", paid: false, deduct_rate: 1 }),
      type({ code: "marriage", name: "婚假", paid: true, deduct_rate: 0, disabledAt: "2026-11-01T00:00:00Z" }),
    ]);
    const sick = result.rows.find((r) => r.key.startsWith("leave-pay-"))!;
    expect(sick).toMatchObject({ item: "請假扣薪比例：病假", status: "auto", statusText: "系統已自動照法定", where: { href: "/admin/leave-types" } });
    expect(sick.note).toContain("員工不會被多扣");
    const disabled = result.rows.find((r) => r.key.startsWith("leave-disabled-"))!;
    expect(disabled).toMatchObject({ item: "法定假別被停用：婚假", status: "fix", statusText: "需要調整", where: { href: "/admin/leave-types" } });
    expect(result.rows.find((r) => r.key === "leave-ok")).toBeUndefined();
    // 停用的排在最前面一群；總結把它算進去
    expect(result.fixCount).toBe(2);
    expect(result.summary).toContain("目前有 2 項設定低於法定");
  });
});

describe("總結與預設值說明", () => {
  it("沒有任何需要調整的 → 「目前沒有低於法定的設定」", () => {
    const clean = check(rules((r) => {
      r.overtime.rounding = { unitMinutes: 1, mode: "floor", minimumMinutes: 0 };
      r.overtime.mealBreak = null;
    }));
    expect(clean.summary).toBe("目前沒有低於法定的設定。");
    expect([clean.fixCount, clean.manualCount]).toEqual([0, 0]);
  });

  it("規則是系統預設值時講明：還沒存過／內容讀不出來", () => {
    expect(check(rules(), [], { version: 0, effectiveFrom: null, isDefault: true }).notice).toContain("系統用的是預設值，下表比對的是系統預設值");
    expect(check(rules(), [], { version: 4, effectiveFrom: "2026-12-01", isDefault: true }).notice).toContain("公司規則第 4 版的內容讀不出來");
  });
});
