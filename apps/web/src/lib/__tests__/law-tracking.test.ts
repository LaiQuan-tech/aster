/** 法規追蹤：記假標準／算薪邏輯的文字由規則與 @hr/rules 產生（不是寫死）。全部假資料。 */
import { describe, expect, it } from "vitest";
import { STATUTORY_LEAVES, STATUTORY_OVERTIME_RULES, computePayslip, parseRuleConfig, resolveAttendanceDeduction, type AttendanceDay, type RuleConfig } from "@hr/rules";
import {
  attendanceTiersText,
  fullAttendanceBonus,
  leaveDeductionExample,
  buildAnnualLeaveStandard,
  buildLeaveStandards,
  buildPayrollLogic,
  companyDeductRate,
  overtimePayExample,
  overtimeTiersText,
  parseLawTrackingView,
  periodText,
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
    expect(ruleVersionText({ version: 0, effectiveFrom: null, isDefault: true })).toBe("這個月沒有適用的公司規則（還沒存過，或生效日晚於本月），目前用的是系統預設值。");
    // 選到的版本內容損壞、退回預設（API 回 version > 0 且 isDefault）：不可寫成「公司還沒存過規則」
    const broken = ruleVersionText({ version: 4, effectiveFrom: "2026-11-01", isDefault: true });
    expect(broken).toContain("公司規則第 4 版的內容讀不出來");
    expect(broken).not.toContain("還沒存過");
    expect(periodText("2026-12")).toBe("2026 年 12 月");
    expect(periodText("2027-01")).toBe("2027 年 1 月");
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
    expect(weekday.examples).toEqual(["本薪 36,000 元、平日加班 2 小時 → 加班費 400.2 元"]);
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
    expect(row(ot, "每月加班上限")).toMatchObject({ company: "每月 54 小時", warn: "要確認：公司設定的每月上限超過法定。" });
    expect(row(ot, "每月加班上限").text).toContain("薪資照算");
    expect(row(ot, "加班要不要先核准").text).toBe("要：加班須先送加班單核准，沒有核准的會在月表標示待確認。沒有核准加班單的加班時數不計入薪資。");
    expect(row(ot, "加班的時薪基數").text).toContain("+ 當月實際發的全勤獎金）÷ 200");
    expect(row(section(sections, "wage"), "月薪換算時薪").examples).toEqual(["本薪 36,000 元 → 36,000 ÷ 200 = 每小時 180 元"]);
    const leave = section(sections, "leave");
    expect(row(leave, "全勤獎金").text).toContain("基準是 2,000 元。依當月遲到累計分鐘扣：10 分鐘以內扣 500 元；超過 10 分鐘扣 2,000 元。");
    expect(row(leave, "遲到、早退").text).toContain("÷ 60 × 時薪");
  });

  it("公司倍率低於法定 → 兩個都列並提醒；沒設定的情境 → 提醒不計加班費", () => {
    const low = rules((r) => {
      r.overtime.rules = [{ when: "weekday_ot", multiplier: 1.2 }];
    });
    const ot = section(buildPayrollLogic({ rules: low, period: "2026-12" }), "overtime");
    expect(row(ot, "平日加班")).toMatchObject({ company: "每小時 ×1.2", warn: "要確認：公司設定的倍率有低於法定的時段。" });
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
    expect(sections.map((s) => s.key)).toEqual(["overtime", "wage", "leave", "insurance", "not-covered"]);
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
    expect(of("sick").facts).toContainEqual({ label: "證明文件（法規）", text: "法規允許雇主要求：診斷證明或就診收據" });
    expect(of("menstrual").facts).toContainEqual({ label: "證明文件（法規）", text: "法規沒有要求附證明" });
    // 流產假（未滿 3 個月）依妊娠週數不同，額度標籤不可寫成固定 7 日
    expect(of("miscarriage_short").quota).toBe("每次最多 7 日（依妊娠週數）");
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

  it("證明文件：系統實際要求讀公司假別主檔的設定（核准時擋的是它），法規那句另列", () => {
    const b = buildLeaveStandards({
      rules: rules(),
      today,
      leaveTypes: [type({ code: "sick", name: "病假", deduct_rate: "0.5", requiresAttachment: false }), type({ code: "personal", name: "事假", paid: false, requiresAttachment: true })],
    }).statutory;
    const sick = b.find((s) => s.key === "sick")!;
    expect(sick.facts).toContainEqual({ label: "證明文件（系統實際要求）", text: "不用附件也能核准（公司假別「病假」的設定）" });
    expect(sick.facts).toContainEqual({ label: "證明文件（法規）", text: "法規允許雇主要求：診斷證明或就診收據" });
    expect(b.find((s) => s.key === "personal")!.facts).toContainEqual({ label: "證明文件（系統實際要求）", text: "要有附件才能核准（公司假別「事假」的設定）" });
    // 公司沒有對應假別 → 沒有「系統實際要求」這一列
    expect(b.find((s) => s.key === "official")!.facts.map((f) => f.label)).not.toContain("證明文件（系統實際要求）");
  });

  it("法定假別被公司停用 → 標示無法申請，不列給薪對照（不可寫成照法定）；沒停用的不標", () => {
    const b = buildLeaveStandards({
      rules: rules(),
      today,
      leaveTypes: [
        type({ code: "menstrual", name: "生理假", deduct_rate: "0.5", disabledAt: "2026-06-01T00:00:00Z" }),
        type({ code: "c9", name: "喪假", disabledAt: "2026-06-01T00:00:00Z" }),
        type({ code: "sick", name: "病假", deduct_rate: "0.5" }),
      ],
    }).statutory;
    expect(b.find((s) => s.key === "menstrual")).toMatchObject({ disabled: true, pay: [] });
    for (const key of ["bereavement_8", "bereavement_6", "bereavement_3"]) expect(b.find((s) => s.key === key)).toMatchObject({ disabled: true, pay: [] });
    expect(b.find((s) => s.key === "sick")!.disabled).toBe(false);
    // 公司根本沒有這個假別（系統下次讀取會自動建立）→ 不算停用
    expect(b.find((s) => s.key === "official")!.disabled).toBe(false);
    expect(of("sick").disabled).toBe(false);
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

describe("舉例金額＝計薪引擎實跑結果（computePayslip），不是另外算的", () => {
  const salary = { method: "monthly" as const, baseSalary: 36000 };
  const day = (over: Partial<AttendanceDay>): AttendanceDay => ({ date: "2026-12-07", workedMinutes: 480, lateMinutes: 0, overtimeMinutes: 0, nightMinutes: 0, dayType: "workday", ...over });
  const pay = (r: RuleConfig, d: AttendanceDay) => computePayslip([d], salary, r).overtimePay;
  const otRow = (r: RuleConfig, label: string) => row(section(buildPayrollLogic({ rules: r, period: "2026-12" }), "overtime"), label);

  it("平日 2 小時、休息日 8 小時、國定假日 8 小時", () => {
    const r = rules();
    expect(overtimePayExample(r, "weekday_ot", 2)).toBe(pay(r, day({ workedMinutes: 600, overtimeMinutes: 120 })));
    expect(overtimePayExample(r, "rest_day", 8)).toBe(pay(r, day({ dayType: "rest_day", overtimeMinutes: 480 })));
    expect(overtimePayExample(r, "fixed_holiday", 8)).toBe(pay(r, day({ dayType: "fixed_holiday", overtimeMinutes: 480 })));
    expect(overtimePayExample(r, "weekday_ot", 2)).toBe(400.2);
    expect(overtimePayExample(r, "rest_day", 8)).toBe(1900.2);
    expect(overtimePayExample(r, "fixed_holiday", 8)).toBe(1200);
    expect(otRow(r, "休息日出勤").examples).toEqual(["本薪 36,000 元、當天出勤 8 小時 → 加班費 1,900.2 元"]);
    expect(otRow(r, "國定假日出勤").examples).toEqual(["本薪 36,000 元、當天出勤 8 小時 → 另外加發 1,200 元"]);
  });

  it("例假日：預設與休息日算法取高 → 4 小時 1,200（做 1 給 8）、8 小時 1,900.2（休息日算法較高），不是只用例假規則的 1,200", () => {
    const r = rules();
    expect(overtimePayExample(r, "regular_leave", 4)).toBe(pay(r, day({ dayType: "regular_leave", workedMinutes: 240, overtimeMinutes: 480 })));
    expect(overtimePayExample(r, "regular_leave", 8)).toBe(pay(r, day({ dayType: "regular_leave", overtimeMinutes: 480 })));
    expect(overtimePayExample(r, "regular_leave", 4)).toBe(1200);
    expect(overtimePayExample(r, "regular_leave", 8)).toBe(1900.2);
    const regular = otRow(r, "例假日出勤");
    expect(regular.examples).toEqual(["本薪 36,000 元、當天出勤 4 小時 → 另外加發 1,200 元", "本薪 36,000 元、當天出勤 8 小時 → 另外加發 1,900.2 元"]);
    expect(regular.applied).toBe("例假規則與「休息日的算法」各算一次，取金額高的給");
    // 補假：只標示，不自動給
    expect(regular.text).toContain("系統只在月表標示「需補假 1 日」，不會自動加進補休餘額，要由人資另外安排");
    expect(regular.text).not.toContain("另外要補休一天");

    // 明確設成只算法定 → 8 小時就是 1,200，「系統採用」也跟著變
    const statutoryOnly = rules((x) => {
      x.overtime.regularLeavePay = "statutory";
    });
    expect(overtimePayExample(statutoryOnly, "regular_leave", 8)).toBe(1200);
    expect(otRow(statutoryOnly, "例假日出勤").applied).toBe("照公司設定（上面那一行）");
  });

  it("國定假日設成與平日倍率取高（max_weekday）→ 舉例與「系統採用」跟著引擎", () => {
    const r = rules((x) => {
      x.overtime.fixedHolidayPay = "max_weekday";
    });
    const expected = pay(r, day({ dayType: "fixed_holiday", overtimeMinutes: 480 }));
    expect(overtimePayExample(r, "fixed_holiday", 8)).toBe(expected);
    expect(expected).toBeGreaterThan(1200);
    const holiday = otRow(r, "國定假日出勤");
    expect(holiday.applied).toBe("國定假日規則與「平日倍率 × 整段工時」各算一次，取金額高的給");
    expect(holiday.examples).toEqual([`本薪 36,000 元、當天出勤 8 小時 → 另外加發 ${expected.toLocaleString("zh-TW", { maximumFractionDigits: 2 })} 元`]);
    // 時薪制的算法另外說明
    expect(holiday.text).toContain("時薪制員工：8 小時內照實際出勤時數 × 2 計算，不套「至少算 8 小時」");
  });

  it("有設固定加班時薪 → 四個情境都寫「每小時固定 X 元，不乘倍率」，舉例＝引擎結果（2 小時 400 元）", () => {
    const r = rules((x) => {
      x.payroll.overtimeFlatHourly = 200;
    });
    expect(overtimePayExample(r, "weekday_ot", 2)).toBe(pay(r, day({ workedMinutes: 600, overtimeMinutes: 120 })));
    expect(overtimePayExample(r, "weekday_ot", 2)).toBe(400);
    for (const label of ["平日加班", "休息日出勤", "國定假日出勤", "例假日出勤"]) {
      const x = otRow(r, label);
      expect(x.company, label).toContain("每小時固定 200 元，不乘倍率");
      expect(x.text, label).not.toContain("×1.334");
      expect(x.warn, label).toContain("固定時薪不乘倍率");
    }
    expect(otRow(r, "平日加班")).toMatchObject({ applied: "照公司設定的固定時薪", examples: ["本薪 36,000 元、平日加班 2 小時 → 加班費 400 元"] });
    expect(otRow(r, "休息日出勤").examples).toEqual(["本薪 36,000 元、當天出勤 8 小時 → 加班費 1,600 元"]);
  });
});

describe("驗收修正的其他文字", () => {
  const sectionsOf = (r: RuleConfig, period = "2026-12") => buildPayrollLogic({ rules: r, period });

  it("全勤級距：不扣的級距也列，寫成區間；與引擎取級距的結果一致；補上「不影響全勤」的遲到不計入", () => {
    const tiers = [{ lateMinutesUpTo: 5, deduct: 0 }, { lateMinutesUpTo: 15, deduct: 500 }, { lateMinutesUpTo: null, deduct: 2000 }];
    expect(attendanceTiersText(tiers)).toEqual(["5 分鐘以內不扣", "6～15 分鐘扣 500 元", "超過 15 分鐘扣 2,000 元"]);
    expect([3, 5, 6, 15, 16].map((m) => resolveAttendanceDeduction(m, tiers))).toEqual([0, 0, 500, 500, 2000]);
    expect(attendanceTiersText([{ lateMinutesUpTo: null, deduct: 0 }])).toEqual(["不論遲到幾分鐘都不扣"]);
    const r = rules((x) => {
      x.attendance_bonus = { base: 2000, tiers };
    });
    const text = row(section(sectionsOf(r), "leave"), "全勤獎金").text;
    expect(text).toContain("5 分鐘以內不扣；6～15 分鐘扣 500 元；超過 15 分鐘扣 2,000 元");
    expect(text).toContain("老闆核定「不影響全勤」的遲到不計入累計");
  });

  it("投保薪資有填：以申報值為準但對齊分級表、不自動調高；勞退月中到離職按天數折算", () => {
    const ins = section(sectionsOf(rules()), "insurance");
    const text = row(ins, "投保薪資怎麼決定").text;
    expect(text).toContain("以申報值為準，但會對齊到當期的分級表");
    expect(text).toContain("不會因為實際薪資比較高而自動調高");
    expect(text).not.toContain("照填的申報值");
    expect(row(ins, "勞工退休金").text).toContain("月中到職或離職按提繳天數折算（每月以 30 天計）");
  });

  it("勾選制用餐：舉例同時列有勾／沒勾；休息日與假日正常工時內有勾也不扣", () => {
    const r = rules((x) => {
      x.overtime.rounding = { unitMinutes: 1, mode: "floor", minimumMinutes: 0 };
      x.overtime.mealBreak = { mode: "opt_in", deductMinutes: 60 };
    });
    const ot = section(sectionsOf(r), "overtime");
    expect(row(ot, "加班時間怎麼取整").examples).toContain("平日多做 100 分鐘 → 沒勾用餐算 100 分鐘、有勾用餐算 40 分鐘加班");
    expect(row(ot, "加班中的用餐時間").text).toContain("休息日與假日出勤，在正常工時（8 小時）以內有勾也不扣");
  });

  it("每月上限：國定假日與特休出勤正常工時內不計入；例假不計入上限但超過 8 小時計入提醒", () => {
    const text = row(section(sectionsOf(rules()), "overtime"), "每月加班上限").text;
    expect(text).toContain("國定假日與特休日出勤，正常工時（8 小時）以內不計入、超過的部分才計入");
    expect(text).toContain("例假日出勤不計入這個上限，但超過 8 小時的部分仍會算進每月加班提醒");
  });

  it("本頁未涵蓋：假日出勤休息依月份（2026-12 還不扣、2027-01 起扣）、彈性上班、時薪制取整都讀規則", () => {
    const dec = section(sectionsOf(rules(), "2026-12"), "not-covered");
    expect(row(dec, "假日出勤的休息時間").text).toBe("這個月還不扣。2027-01-01 起：休息日、例假日、國定假日出勤，每連續工作滿 4 小時後，超過的部分自動扣最多 30 分鐘休息（系統預設）。");
    const jan = section(sectionsOf(rules(), "2027-01"), "not-covered");
    expect(row(jan, "假日出勤的休息時間").text).toContain("每連續工作滿 4 小時後，超過的部分自動扣最多 30 分鐘休息（系統預設，2027-01-01 起）");
    expect(row(dec, "彈性上班").text).toContain("08:00 以前的打卡不算工時，晚於 10:00 到班才算遲到，要做滿 8 小時");
    expect(row(dec, "時薪制每日工時取整").text).toBe("沒有設定，時薪制照實際分鐘計算。");

    const custom = rules((x) => {
      x.attendance = { offDayBreak: null, flex: null };
      x.payroll.hourlyDailyRounding = { unitMinutes: 30, mode: "floor" };
    });
    const c = section(sectionsOf(custom, "2027-01"), "not-covered");
    expect(row(c, "假日出勤的休息時間").text).toBe("目前關閉，不自動扣。");
    expect(row(c, "彈性上班").text).toBe("這個月沒有啟用。");
    expect(row(c, "時薪制每日工時取整").text).toBe("時薪制員工每天的正常工時以 30 分鐘為單位無條件捨去。");
  });
});

describe("規則有設全勤獎金時的舉例（2026-12-27 複驗）", () => {
  const TIERS = [{ lateMinutesUpTo: 5, deduct: 0 }, { lateMinutesUpTo: null, deduct: 2000 }];
  const withBonus = (include: boolean) =>
    rules((r) => {
      r.attendance_bonus = { base: 2000, tiers: TIERS };
      r.overtime.includeAttendanceBonus = include;
    });

  it("請假扣款由引擎實算：基準 2,000、當月沒遲到 → 時薪 158.3333、請 1 日扣 1,266.67", () => {
    const r = withBonus(false);
    expect(fullAttendanceBonus(r)).toBe(2000);
    expect(leaveDeductionExample(r, 8, 1)).toBe(1266.67);
    expect(leaveDeductionExample(r, 8, 0.5)).toBe(633.33);
    const examples = row(section(buildPayrollLogic({ rules: r, period: "2026-12" }), "leave"), "計算方式").examples!;
    expect(examples).toEqual([
      "本薪 36,000 元、當月沒遲到領全勤獎金 2,000 元、請不給薪的假 1 日 → 時薪（36,000 + 2,000）÷ 240 = 158.3333 元；158.3333 × 8 × 1 = 扣 1,266.67 元",
      "本薪 36,000 元、當月沒遲到領全勤獎金 2,000 元、請半薪的假 1 日 → 時薪（36,000 + 2,000）÷ 240 = 158.3333 元；158.3333 × 8 × 0.5 = 扣 633.33 元",
    ]);
  });

  it("全勤計入加班時薪時：時薪基數與四種加班舉例用同一個時薪 158.3333，並註明含全勤獎金", () => {
    const r = withBonus(true);
    const ot = section(buildPayrollLogic({ rules: r, period: "2026-12" }), "overtime");
    expect(row(ot, "加班的時薪基數").examples).toEqual(["本薪 36,000 元、沒有津貼、當月沒遲到領全勤獎金 2,000 元 →（36,000 + 2,000）÷ 240 = 每小時 158.3333 元"]);
    const weekday = row(ot, "平日加班").examples!;
    // 引擎：158.3333 × 1.334 × 2 = 422.43
    expect(weekday).toEqual(["本薪 36,000 元、含全勤獎金 2,000 元（當月沒遲到）、時薪 158.3333 元、平日加班 2 小時 → 加班費 422.43 元"]);
    const day: AttendanceDay = { date: "2026-01-05", workedMinutes: 600, lateMinutes: 0, overtimeMinutes: 120, nightMinutes: 0, dayType: "workday" };
    expect(computePayslip([day], { method: "monthly", baseSalary: 36000 }, r).overtimePay).toBe(422.43);
    for (const label of ["休息日出勤", "國定假日出勤", "例假日出勤"]) {
      for (const example of row(ot, label).examples!) expect(example, label).toContain("含全勤獎金 2,000 元（當月沒遲到）、時薪 158.3333 元");
    }
  });

  it("全勤不計入加班時薪（預設）：加班舉例維持只用本薪，不提全勤", () => {
    const ot = section(buildPayrollLogic({ rules: withBonus(false), period: "2026-12" }), "overtime");
    expect(row(ot, "加班的時薪基數").examples).toEqual(["本薪 36,000 元、沒有津貼 → 36,000 ÷ 240 = 每小時 150 元"]);
    expect(JSON.stringify(row(ot, "平日加班").examples)).not.toContain("全勤");
  });

  it("基準 0：舉例維持原樣；全勤那一列整句改成「公司目前沒有在規則設定全勤獎金」，不說公司完全沒有全勤", () => {
    const leave = section(buildPayrollLogic({ rules: rules(), period: "2026-12" }), "leave");
    expect(row(leave, "計算方式").examples).toEqual([
      "本薪 36,000 元、請不給薪的假 1 日 → 150 × 8 × 1 = 扣 1,200 元",
      "本薪 36,000 元、請半薪的假 1 日 → 150 × 8 × 0.5 = 扣 600 元",
    ]);
    const text = row(leave, "全勤獎金").text;
    expect(text.startsWith("公司目前沒有在規則設定全勤獎金。")).toBe(true);
    expect(text).not.toContain("基準是 0 元");
    expect(text).not.toContain("依當月遲到累計分鐘扣");
    expect(text).toContain("個別員工薪資資料裡若另外有全勤名目的津貼");
  });

  it("級距最後一級不是「其餘」：補上「超過 N 分鐘不扣」，與引擎一致", () => {
    const tiers = [{ lateMinutesUpTo: 5, deduct: 0 }, { lateMinutesUpTo: 15, deduct: 500 }];
    expect(attendanceTiersText(tiers)).toEqual(["5 分鐘以內不扣", "6～15 分鐘扣 500 元", "超過 15 分鐘不扣"]);
    expect(resolveAttendanceDeduction(16, tiers)).toBe(0);
    expect(attendanceTiersText([])).toEqual(["不論遲到幾分鐘都不扣"]);
  });
});
