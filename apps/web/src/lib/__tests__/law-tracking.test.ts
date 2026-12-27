/** 法規追蹤：記假標準／算薪邏輯的文字由規則與 @hr/rules 產生（不是寫死）。全部假資料。 */
import { describe, expect, it } from "vitest";
import { STATUTORY_LEAVES, STATUTORY_OVERTIME_RULES, parseRuleConfig, type RuleConfig } from "@hr/rules";
import {
  buildAnnualLeaveStandard,
  buildLeaveStandards,
  buildPayrollLogic,
  companyDeductRate,
  overtimeTiersText,
  parseLawTrackingView,
  payText,
  ruleVersionText,
  seniorityText,
  type CompanyLeaveType,
  type StandardSection,
} from "../law-tracking";

/** 正式環境目前的加班規則形狀：滿 30 分起算、超過 180 分扣 30 分用餐、1.334／1.666667／2.666667、月上限 40 小時。 */
function rules(over: (r: RuleConfig) => void = () => {}): RuleConfig {
  const tiers = [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8, multiplier: 1.666667 }, { multiplier: 2.666667 }];
  const config = parseRuleConfig({
    attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
    overtime: {
      rules: [
        { when: "weekday_ot", multiplier: 1.334, tiers },
        { when: "rest_day", multiplier: 1.334, tiers },
        { when: "fixed_holiday", multiplier: 1, minChargeHours: 8 },
      ],
      rounding: { unitMinutes: 30, mode: "floor", minimumMinutes: 30 },
      mealBreak: { afterMinutes: 180, deductMinutes: 30 },
      monthlyCapHours: 40,
    },
    night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
    payroll: { method: "monthly", dailyRegularHours: 8, hourlyWageDivisor: 240 },
  });
  over(config);
  return config;
}

const section = (sections: StandardSection[], key: string) => sections.find((s) => s.key === key)!;
const row = (s: StandardSection, label: string) => s.rows.find((r) => r.label.startsWith(label))!;
const textOf = (s: StandardSection) => JSON.stringify(s);

function type(over: Partial<CompanyLeaveType>): CompanyLeaveType {
  return { id: over.code ?? "id", code: "x", name: "測試假", paid: true, deduct_rate: null, ...over };
}

describe("檢視與小工具", () => {
  it("parseLawTrackingView：payroll／updates，其餘＝記假標準", () => {
    expect(parseLawTrackingView("payroll")).toBe("payroll");
    expect(parseLawTrackingView("updates")).toBe("updates");
    for (const v of [null, undefined, "", "leave", "x"]) expect(parseLawTrackingView(v)).toBe("leave");
  });

  it("payText／seniorityText／companyDeductRate／ruleVersionText", () => {
    expect([payText(0), payText(0.5), payText(1), payText(0.3)]).toEqual(["全薪（不扣）", "半薪（扣一半）", "不給薪（整段扣）", "扣 30% 的工資"]);
    expect([seniorityText(6), seniorityText(12), seniorityText(18), seniorityText(120)]).toEqual(["6 個月", "1 年", "1 年 6 個月", "10 年"]);
    expect(companyDeductRate({ paid: true, deduct_rate: null })).toBe(0);
    expect(companyDeductRate({ paid: false, deduct_rate: "" })).toBe(1);
    expect(companyDeductRate({ paid: true, deduct_rate: "0.5" })).toBe(0.5);
    expect(ruleVersionText({ version: 3, effectiveFrom: "2026-11-01", isDefault: false })).toBe("公司規則第 3 版，2026-11-01 起生效。");
    expect(ruleVersionText({ version: 0, effectiveFrom: null, isDefault: true })).toContain("系統預設值");
  });
});

describe("算薪邏輯：加班數字來自現行規則", () => {
  it("正式環境的規則 → 滿 30 分起算、超過 180 分扣 30 分、三段倍率、月上限 40（法定 46）", () => {
    const ot = section(buildPayrollLogic({ rules: rules(), period: "2026-12" }), "overtime");
    expect(row(ot, "加班時間怎麼取整").text).toBe("以 30 分鐘為單位無條件捨去；滿 30 分鐘才起算，未滿不算加班。");
    // 舉例直接跑計薪用的加班管線
    expect(row(ot, "加班時間怎麼取整").examples).toEqual([
      "平日多做 20 分鐘 → 算 0 分鐘加班",
      "平日多做 50 分鐘 → 算 30 分鐘加班",
      "平日多做 100 分鐘 → 算 90 分鐘加班",
      "平日多做 200 分鐘 → 算 150 分鐘加班",
    ]);
    expect(row(ot, "加班中的用餐時間").text).toContain("加班超過 180 分鐘，先扣 30 分鐘用餐時間");
    const weekday = row(ot, "平日加班");
    expect(weekday.company).toBe("第 1～2 小時 ×1.334；第 3～8 小時 ×1.666667；第 9 小時起 ×2.666667");
    expect(weekday.statutory).toBe("第 1～2 小時 ×1.334；第 3 小時起 ×1.666667");
    expect(weekday.warn).toBeUndefined();
    expect(weekday.examples).toEqual(["本薪 36,000 元、平日加班 2 小時 → 加班費約 400 元"]);
    const cap = row(ot, "每月加班上限");
    expect(cap).toMatchObject({ company: "每月 40 小時", statutory: "每月 46 小時（勞基法第 32 條）", applied: "照公司設定" });
    expect(cap.text).toContain("另外結算");
    // 例假規則沒設定 → 引擎的法定預設（做 1 給 8）
    expect(row(ot, "例假日出勤").company).toContain("至少算 8 小時");
  });

  it("規則改了，文字跟著變（不是寫死）", () => {
    const changed = rules((r) => {
      r.overtime.rounding = { unitMinutes: 1, mode: "floor", minimumMinutes: 0 };
      r.overtime.mealBreak = { mode: "opt_in", deductMinutes: 60 };
      r.overtime.monthlyCapHours = 54;
      r.overtime.beyondCap = "warn";
      r.overtime.requirePreApproval = true;
      r.overtime.excludeUnapproved = true;
      r.overtime.includeAttendanceBonus = true;
      r.payroll.hourlyWageDivisor = 200;
      r.leave_deduction = { lateEarly: { enabled: true } };
      r.attendance_bonus = { base: 2000, tiers: [{ lateMinutesUpTo: 10, deduct: 500 }, { lateMinutesUpTo: null, deduct: 2000 }] };
    });
    const sections = buildPayrollLogic({ rules: changed, period: "2026-12" });
    const ot = section(sections, "overtime");
    expect(row(ot, "加班時間怎麼取整").text).toBe("照實際分鐘計算，不取整，也沒有最低門檻。");
    expect(row(ot, "加班中的用餐時間").text).toContain("勾選「有用公司晚餐」才扣 60 分鐘");
    expect(row(ot, "每月加班上限")).toMatchObject({ company: "每月 54 小時", warn: "公司設定的每月上限超過法定，請確認。" });
    expect(row(ot, "每月加班上限").text).toContain("薪資照算");
    expect(row(ot, "加班要不要先核准").text).toBe("要：加班須先送加班單核准，沒有核准的會在月表標示異常。沒有核准加班單的加班時數不計入薪資。");
    expect(row(ot, "加班的時薪基數").text).toContain("+ 當月實際發的全勤獎金）÷ 200");
    expect(row(section(sections, "wage"), "月薪換算時薪").examples).toEqual(["本薪 36,000 元 → 36,000 ÷ 200 = 每小時 180 元"]);
    const leave = section(sections, "leave");
    expect(row(leave, "全勤獎金").text).toContain("2,000 元；當月遲到累計 10 分鐘以內扣 500 元、其餘扣 2,000 元");
    expect(row(leave, "遲到、早退").text).toContain("÷ 60 × 時薪");
  });

  it("公司倍率低於法定 → 兩個都列並提醒；沒設定的情境 → 提醒不計加班費", () => {
    const low = rules((r) => {
      r.overtime.rules = [{ when: "weekday_ot", multiplier: 1.2 }];
    });
    const ot = section(buildPayrollLogic({ rules: low, period: "2026-12" }), "overtime");
    expect(row(ot, "平日加班")).toMatchObject({ company: "每小時 ×1.2", warn: "公司設定的倍率有低於法定的時段，請確認。" });
    expect(row(ot, "休息日出勤").warn).toBe("這種出勤目前不會算加班費，請確認。");
    expect(overtimeTiersText(STATUTORY_OVERTIME_RULES.find((r) => r.when === "rest_day")!)).toBe("第 1～2 小時 ×1.334；第 3～8 小時 ×1.666667；第 9 小時起 ×2.666667");
  });

  it("保險費率依月份選法定版本：2026-12 勞保 11.5%、2027-01 起 12%；舉例用計薪同一支函式", () => {
    const dec = section(buildPayrollLogic({ rules: rules(), period: "2026-12" }), "insurance");
    expect(dec.intro).toContain("2026-01-01 起的版本");
    expect(row(dec, "勞保（員工自付）").text).toContain("× 11.5% × 員工自付 20%");
    expect(row(dec, "勞保（員工自付）").examples).toEqual(["投保薪資 36,300 元 → 每月 835 元"]);
    expect(row(dec, "健保（員工自付）").examples).toEqual(["投保金額 36,300 元、沒有眷屬 → 每月 563 元", "同上、眷屬 2 人 → 每月 1,689 元"]);
    expect(row(dec, "最低工資").text).toContain("每月 29,500 元、每小時 196 元");
    expect(row(dec, "勞工退休金")).toMatchObject({ company: "6%", statutory: "至少 6%（勞工退休金條例第 14 條）", applied: "與法定相同" });

    const jan = section(buildPayrollLogic({ rules: rules(), period: "2027-01" }), "insurance");
    expect(row(jan, "勞保（員工自付）").text).toContain("× 12% × 員工自付 20%");
    expect(row(jan, "最低工資").text).toContain("每月 30,900 元、每小時 205 元");
    expect(row(jan, "尚待政府正式公告").text).toContain("健保費率");

    const more = rules((r) => {
      r.pension = { employerRate: 0.08 };
    });
    expect(row(section(buildPayrollLogic({ rules: more, period: "2026-12" }), "insurance"), "勞工退休金")).toMatchObject({ company: "8%", applied: "照公司設定（高於法定）" });
  });

  it("四大塊都在：加班、日薪時薪換算、請假扣薪、保險", () => {
    const sections = buildPayrollLogic({ rules: rules(), period: "2026-12" });
    expect(sections.map((s) => s.key)).toEqual(["overtime", "wage", "leave", "insurance"]);
    expect(textOf(section(sections, "leave"))).toContain("請假扣款 = 請假時數 × 時薪 × 該假別的扣薪比例");
    expect(row(section(sections, "leave"), "計算方式").examples?.[1]).toBe("本薪 36,000 元、請半薪的假 1 日 → 150 × 8 × 0.5 = 扣 600 元");
  });
});

describe("記假標準：法定假別對照公司假別", () => {
  const today = "2026-12-27";
  const leaveTypes: CompanyLeaveType[] = [
    type({ code: "sick", name: "病假", deduct_rate: "0.5" }),
    type({ code: "personal", name: "事假", paid: false, deduct_rate: "1" }),
    type({ code: "c1", name: "喪假" }),
    type({ code: "marriage", name: "婚假", paid: false, deduct_rate: "1" }),
    type({ code: "c2", name: "測試優待病假", statutoryKind: "sick", deduct_rate: "0" }),
    type({ code: "c3", name: "測試公司假" }),
    type({ code: "c4", name: "測試停用假", disabledAt: "2026-01-01T00:00:00Z" }),
  ];
  const built = buildLeaveStandards({ leaveTypes, rules: rules(), today });
  const of = (key: string) => built.statutory.find((s) => s.key === key)!;

  it("列出 @hr/rules 的每一種法定假別，名稱、法條、規則文字都來自那一份", () => {
    expect(built.statutory.map((s) => s.key)).toEqual(STATUTORY_LEAVES.map((d) => d.kind));
    const sickDef = STATUTORY_LEAVES.find((d) => d.kind === "sick")!;
    expect(of("sick")).toMatchObject({ name: sickDef.name, law: sickDef.law, rule: sickDef.versions[0]!.rule, quota: "一年 30 日" });
    expect(of("family_care").rule).toContain("併入事假 14 日計算");
    expect(of("sick").facts).toContainEqual({ label: "證明文件", text: "需要附：診斷證明或就診收據" });
    expect(of("family_care").facts).toContainEqual({ label: "超過額度", text: "超過的部分系統自動改記事假（不給薪）" });
    expect(of("maternity").facts).toContainEqual({ label: "到職未滿 6 個月", text: "半薪（扣一半）" });
  });

  it("公司設定與法定不同：兩個都列，並標明系統採用哪一個（對員工有利）", () => {
    // 相同
    expect(of("sick").pay[0]).toMatchObject({ companyName: "病假", company: "半薪（扣一半）", statutory: "半薪（扣一半）", source: "same" });
    // 公司比法定好 → 照公司
    expect(of("sick").pay[1]).toMatchObject({ companyName: "測試優待病假", company: "全薪（不扣）", applied: "全薪（不扣）", source: "company", note: "公司給得比法定好，照公司設定" });
    // 公司扣得比法定多 → 照法律
    expect(of("marriage").pay[0]).toMatchObject({ company: "不給薪（整段扣）", statutory: "全薪（不扣）", applied: "全薪（不扣）", source: "statutory", note: "公司設定扣得比法定多，系統改照法定" });
    // 公司沒有對應假別 → 只列法定
    expect(of("official")).toMatchObject({ pay: [], statutoryPay: "全薪（不扣）" });
  });

  it("泛用「喪假」對應 8／6／3 日三種；自訂假別另列；停用的不列", () => {
    for (const key of ["bereavement_8", "bereavement_6", "bereavement_3"]) expect(of(key).pay.map((p) => p.companyName)).toEqual(["喪假"]);
    expect(built.custom.map((c) => c.name)).toEqual(["測試公司假"]);
    expect(built.custom[0]).toMatchObject({ law: null, quota: "公司自訂" });
    expect(built.custom[0]!.pay[0]).toMatchObject({ statutory: "法規沒有規定", applied: "全薪（不扣）" });
  });

  it("依日期選法規版本：婚假 14 日、2027 的變更預告；育兒假 2027-01-01 才有", () => {
    expect(of("marriage").quota).toBe("每次 14 日");
    expect(buildLeaveStandards({ leaveTypes, rules: rules(), today: "2026-09-30" }).statutory.find((s) => s.key === "marriage")!.quota).toBe("每次 8 日");
    expect(of("paternity").upcoming).toEqual([{ from: "2027-01-01", text: expect.stringContaining("合計 14 日") }]);
    expect(of("childcare_leave").startsOn).toBe("2027-01-01");
    const next = buildLeaveStandards({ leaveTypes, rules: rules(), today: "2027-01-02" }).statutory;
    expect(next.find((s) => s.key === "childcare_leave")!.startsOn).toBeNull();
    expect(next.find((s) => s.key === "paternity")).toMatchObject({ quota: "每次 14 日", upcoming: [] });
  });

  it("特休：週年制／曆年制與年資表讀現行規則，對照勞基法；低於法定會提醒", () => {
    const annual = of("annual").annual!;
    expect(annual.basisText).toContain("週年制");
    expect(annual.tiers[0]).toEqual({ seniority: "滿 6 個月", company: "3 日", statutory: "3 日", below: false });
    expect(annual.tiers.at(-1)).toMatchObject({ seniority: "滿 10 年", company: "16 日" });
    expect(annual.warn).toBeNull();

    const custom = buildAnnualLeaveStandard(
      rules((r) => {
        r.leave = { annualLeaveBasis: "calendar", annualLeaveTable: [{ minMonths: 12, days: 10 }] };
      }),
    );
    expect(custom.basisText).toContain("曆年制");
    expect(custom.tiers.find((t) => t.seniority === "滿 6 個月")).toMatchObject({ company: "0 日", statutory: "3 日", below: true });
    expect(custom.tiers.find((t) => t.seniority === "滿 1 年")).toMatchObject({ company: "10 日", statutory: "7 日", below: false });
    expect(custom.warn).toContain("低於勞基法");
  });
});
