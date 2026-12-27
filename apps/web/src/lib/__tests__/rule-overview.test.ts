/** 規則參數總覽：欄位不漏、狀態、短字、建議值。 */
import { describe, expect, it } from "vitest";
import { STATUTORY_LEAVES, parseRuleConfig, statutoryLeaveAvailable, type RuleConfig } from "@hr/rules";
import type { RuleConfig as WebRuleConfig } from "../admin-api";
import type { CompanyLeaveType } from "../law-tracking";
import { annualLeaveDaysFor } from "../law-setting-check";
import { annualAdvancedError, applyOvertimeForm, hydrateAnnualLeaveForm, hydrateOvertimeForm, hydratePensionForm, loadCard } from "../rule-config-form";
import { RULE_EDITS, buildRuleOverview, legalOvertimeFill, parseRulesTab, raiseAnnual, raiseTiers, type RuleOverview } from "../rule-overview";

const TODAY = "2026-12-27";
const TIERS = [{ uptoHours: 2, multiplier: 1.334 }, { uptoHours: 8, multiplier: 1.666667 }, { multiplier: 2.666667 }];
const BASE = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: {
    rules: [
      { when: "weekday_ot", multiplier: 1.334, tiers: TIERS },
      { when: "rest_day", multiplier: 1.334, tiers: TIERS },
      { when: "fixed_holiday", multiplier: 1, minChargeHours: 8 },
    ],
  },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "monthly", dailyRegularHours: 8, hourlyWageDivisor: 240 },
});
const rules = (edit?: (r: RuleConfig) => void) => {
  const r = structuredClone(BASE) as RuleConfig;
  edit?.(r);
  return r;
};
const LEAVES: CompanyLeaveType[] = STATUTORY_LEAVES.filter((d) => statutoryLeaveAvailable(d.kind, TODAY)).map((d) => ({ id: d.code, code: d.code, name: d.name, paid: true, deduct_rate: null }));
const build = (r = rules(), leaveTypes: CompanyLeaveType[] | null = LEAVES) => buildRuleOverview({ rules: r, leaveTypes, today: TODAY, version: { version: 3, effectiveFrom: "2026-12-01", isDefault: false } });
const all = (o: RuleOverview) => o.groups.flatMap((g) => g.rows);
const row = (o: RuleOverview, key: string) => all(o).find((r) => r.key === key)!;

describe("欄位清單：表單有的欄位，總覽一定有地方改", () => {
  const config = BASE as unknown as WebRuleConfig;
  const forms = { ot: hydrateOvertimeForm(config), annual: hydrateAnnualLeaveForm(config), pension: hydratePensionForm(config) };
  for (const card of ["ot", "annual", "pension"] as const) {
    it(`${card}：每個欄位剛好出現在一個修改視窗`, () => {
      const fields = Object.values(RULE_EDITS).filter((e) => e.card === card).flatMap((e) => [...e.fields] as string[]);
      expect(fields.sort()).toEqual(Object.keys(forms[card]).sort());
    });
  }

  it("每個修改視窗都有一列可以打開它，而且只有一列", () => {
    const edits = all(build()).flatMap((r) => (r.edit ? [r.edit] : []));
    expect(edits.sort()).toEqual(Object.keys(RULE_EDITS).sort());
  });
});

describe("對照表", () => {
  it("每格都有字、鍵不重複；不出現程式欄位名；總結數字等於列的狀態", () => {
    const o = build(rules((r) => { r.overtime.monthlyCapHours = 50; }));
    const rows = all(o);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
    for (const r of rows) {
      for (const text of [r.item, r.company, r.statutory, r.statusText, r.detail.note]) expect(text.trim(), r.key).not.toBe("");
      expect([r.item, r.company, r.statutory, r.detail.note, r.detail.company ?? ""].join(), r.key).not.toMatch(/floor|nearest|ceil|regularHours|undefined|NaN|JSON/);
      if (r.engineer) expect(r.edit, r.key).toBeNull();
      expect([!!r.edit, !!r.engineer, !!r.link].filter(Boolean), r.key).toHaveLength(1);
    }
    expect(o.fix).toEqual(rows.filter((r) => r.status === "fix"));
    expect(o.headline).toBe(`${o.fix.length} 項不符法定、要調整，${o.manual.length} 項要人工確認；其餘 ${rows.length - o.fix.length - o.manual.length} 項沒有問題`);
  });

  it("需要調整的排在該組最前面", () => {
    const o = build(rules((r) => { r.overtime.dailyCapMinutes = 600; }));
    expect(o.groups[1]!.rows[0]).toMatchObject({ key: "ot-daily-cap", status: "fix", fillable: true });
  });

  it("沒有法規的寫「沒有規定，公司自訂」", () => {
    expect(row(build(), "night")).toMatchObject({ statutory: "沒有規定，公司自訂", status: "custom", engineer: true, edit: null });
  });

  it("假別清單讀不到：不列假別檢查、講明，不亂報", () => {
    const o = build(rules(), null);
    expect(all(o).some((r) => r.key.startsWith("leave-"))).toBe(false);
    expect(o.notices.join()).toContain("假別清單讀取失敗");
    expect(row(o, "annual-type").status).toBe("custom");
  });

  it("特休假別不見了、伙食費超過免稅上限：要調整", () => {
    const o = build(rules((r) => { r.leave = { ...r.leave, annualLeaveTypeCode: "gone" } as RuleConfig["leave"]; r.allowance = { ...r.allowance, mealTaxFreeMonthly: 5000 } as RuleConfig["allowance"]; }));
    expect(row(o, "annual-type").status).toBe("fix");
    expect(row(o, "meal-tax-free")).toMatchObject({ status: "fix", statusText: "超過法定" });
  });

  it("國定假日保底不足：算在「至少算幾小時」那一列，倍率那列維持符合", () => {
    const o = build(rules((r) => { r.overtime.rules.find((x) => x.when === "fixed_holiday")!.minChargeHours = 4; }));
    expect(["fix", "auto"]).toContain(row(o, "holiday-min").status);
    expect(row(o, "ot-fixed_holiday").status).toBe("ok");
  });
});

it("看之後才採用的版本：還沒上路的法定假別不報缺", () => {
  const o = buildRuleOverview({ rules: rules(), leaveTypes: LEAVES, today: TODAY, asOf: "2027-02-01", version: { version: 5, effectiveFrom: "2027-02-01", isDefault: false } });
  expect(all(o).some((r) => r.key.startsWith("leave-missing"))).toBe(false);
});

it("平日倍率太低連帶國定假日也低：說明改平日就好，不叫人找工程人員", () => {
  const o = build(rules((r) => { r.overtime.rules.find((x) => x.when === "weekday_ot")!.tiers = [{ uptoHours: 2, multiplier: 1.2 }, { multiplier: 1.5 }]; }));
  expect(row(o, "ot-fixed_holiday")).toMatchObject({ status: "fix", engineer: false, fixedBy: "平日加班", edit: null });
});

it("平日已符合、國定假日卻不足：不說「改好平日就好」，請工程人員改", () => {
  // 平日前 2 小時切成兩段：平日合格，但國定假日第 11 小時起取到的是第 2 段 1.334。
  const o = build(rules((r) => { r.overtime.rules.find((x) => x.when === "weekday_ot")!.tiers = [{ uptoHours: 1, multiplier: 1.334 }, { uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.666667 }]; }));
  expect(row(o, "ot-weekday_ot").status).toBe("ok");
  expect(row(o, "ot-fixed_holiday")).toMatchObject({ status: "fix", engineer: true });
  expect(row(o, "ot-fixed_holiday").fixedBy).toBeUndefined();
  expect(row(o, "ot-fixed_holiday").detail.note).not.toContain("一起符合");
});

it("用班表起算加班、08:00 前打卡不算：都要人工確認，也算進總結", () => {
  const safe = rules((r) => { r.overtime.basis = "regularHours"; r.attendance = { ...r.attendance, hourlyIgnoreFlexStartCutoff: true } as RuleConfig["attendance"]; });
  const risky = rules((r) => { r.overtime.basis = "shift"; r.attendance = { ...r.attendance, hourlyIgnoreFlexStartCutoff: false } as RuleConfig["attendance"]; });
  expect(row(build(safe), "ot-basis").status).toBe("ok");
  expect(row(build(safe), "hourly-early").status).toBe("ok");
  const o = build(risky);
  expect(row(o, "ot-basis")).toMatchObject({ status: "manual", statusText: "要確認", company: expect.stringContaining("班表超過 8 小時的班別會少算加班") });
  expect(row(o, "hourly-early")).toMatchObject({ status: "manual", statusText: "要確認" });
  expect(o.manual).toHaveLength(build(safe).manual.length + 2);
  expect(o.headline).toContain(`${o.manual.length} 項要人工確認`);
});

it("例假日出勤：不說「符合」，說明出勤條件、補假，超過 8 小時請問顧問；不足時仍是低於法定", () => {
  const r = row(build(), "ot-regular_leave");
  expect(r).toMatchObject({ status: "manual", statusText: "要確認", engineer: true });
  for (const text of ["天災、事變或突發事件", "事後要補假", "請向勞資顧問確認"]) expect(r.detail.note).toContain(text);
  const low = row(build(rules((x) => { x.overtime.rules.push({ when: "regular_leave", multiplier: 0.5, minChargeHours: 8 }); })), "ot-regular_leave");
  expect(low.status).toBe("fix");
  expect(low.detail.note).toContain("天災");
});

describe("特休短字", () => {
  const annual = (table: { minMonths: number; days: number }[], increment = { afterMonths: 120, perYearDays: 1, maxDays: 30 }) =>
    row(build(rules((r) => { r.leave = { ...r.leave, annualLeaveTable: table, annualLeaveIncrement: increment } as RuleConfig["leave"]; })), "annual-leave");
  const T = [{ minMonths: 6, days: 3 }, { minMonths: 12, days: 7 }, { minMonths: 24, days: 10 }, { minMonths: 36, days: 14 }, { minMonths: 60, days: 15 }, { minMonths: 120, days: 16 }];

  it("低於法定：直接寫第一段不足的年資與天數", () => {
    expect(annual(T.filter((t) => t.minMonths !== 24))).toMatchObject({ status: "fix", company: "滿 2 年只有 7 日", statutory: "滿 2 年要有 10 日" });
    expect(annual(T.slice(1))).toMatchObject({ company: "滿 6 個月沒有特休", statutory: "滿 6 個月要有 3 日" });
    // 只有每年加給是 0：兩欄不會一樣。
    const flat = annual(T, { afterMonths: 120, perYearDays: 0, maxDays: 30 });
    expect(flat).toMatchObject({ status: "fix", company: "滿 11 年只有 16 日" });
  });

  it("「最多幾日」照遞增規則實算，不是照上限欄位", () => {
    expect(annual([{ minMonths: 0, days: 31 }], { afterMonths: 120, perYearDays: 0, maxDays: 99 }).company).toContain("最多 31 日");
  });
});

describe("填入法規建議值", () => {
  it("倍率：低的調到法定、高的保留；存出來通過表單檢查，再比對就合格", () => {
    const base = rules((r) => { r.overtime.rules.find((x) => x.when === "rest_day")!.tiers = [{ uptoHours: 2, multiplier: 1.1 }, { multiplier: 1.9 }]; });
    expect(row(build(base), "ot-rest_day").status).toBe("fix");
    const web = base as unknown as WebRuleConfig;
    const card = loadCard(hydrateOvertimeForm(web));
    const form = { ...card.form, ...legalOvertimeFill("restDayRate", card.form, base) };
    const next = applyOvertimeForm(web, { ...card, form }) as unknown as RuleConfig;
    const tiers = next.overtime.rules.find((x) => x.when === "rest_day")!.tiers!;
    expect(tiers[0]!.uptoHours).toBe(2);
    expect(tiers[1]).toEqual({ uptoHours: 8, multiplier: 1.9 });
    expect(tiers[2]!.multiplier).toBeGreaterThan(2.6);
    expect(row(build(next), "ot-rest_day").status).toBe("ok");
  });

  it("倍率表空的也填得出法定表", () => {
    expect(raiseTiers([{ uptoHours: "", multiplier: "" }], "weekday_ot")).toHaveLength(2);
  });

  it("特休：每段取較多的天數，遞增取對員工較好的", () => {
    const f = raiseAnnual({ basis: "anniversary", typeCode: "annual", tiers: [{ minMonths: "3", days: "2" }, { minMonths: "12", days: "5" }, { minMonths: "24", days: "20" }], afterMonths: "", perYearDays: "2", maxDays: "20" });
    expect(f.tiers.slice(0, 4)).toEqual([{ minMonths: "3", days: "2" }, { minMonths: "6", days: "3" }, { minMonths: "12", days: "7" }, { minMonths: "24", days: "20" }]);
  });

  it("特休：填出來的每一段年資剛好等於「目前與法定較多的」，不會比兩者都多", () => {
    const LEGAL_TIERS = [[6, 3], [12, 7], [24, 10], [36, 14], [60, 15], [120, 16]] as const;
    const days = (tiers: readonly (readonly [number, number])[], inc: readonly [number, number, number]) => (m: number) =>
      annualLeaveDaysFor(m, tiers.map(([minMonths, d]) => ({ minMonths, days: d })), { afterMonths: inc[0], perYearDays: inc[1], maxDays: inc[2] });
    const cases: [readonly (readonly [number, number])[], [number, number, number]][] = [
      [LEGAL_TIERS, [60, 0, 30]], // 每年不加給、起點又比法定早
      [LEGAL_TIERS, [120, 0, 30]],
      [[...LEGAL_TIERS, [132, 17], [144, 18]], [120, 0, 30]], // 自己逐年列、後面沒列完
      [[[6, 3], [24, 20]], [120, 2, 20]],
      [LEGAL_TIERS, [120, 1, 30]],
    ];
    for (const [tiers, inc] of cases) {
      const f = raiseAnnual({ basis: "anniversary", typeCode: "annual", tiers: tiers.map(([m, d]) => ({ minMonths: String(m), days: String(d) })), afterMonths: String(inc[0]), perYearDays: String(inc[1]), maxDays: String(inc[2]) });
      expect(annualAdvancedError(f as Parameters<typeof annualAdvancedError>[0])).toBeNull();
      const filled = days(f.tiers.map((t) => [Number(t.minMonths), Number(t.days)] as const), [Number(f.afterMonths), Number(f.perYearDays), Number(f.maxDays)]);
      const company = days(tiers, inc);
      const legal = days(LEGAL_TIERS, [120, 1, 30]);
      for (let m = 0; m <= 480; m += 1) expect(filled(m), `${JSON.stringify(inc)} 滿 ${m} 個月`).toBe(Math.max(company(m), legal(m)));
    }
  });

  it("時薪除數：大於 240 才給填入鈕；比 240 小對員工較好，不給", () => {
    const divisor = (n: number) => row(build(rules((r) => { r.payroll.hourlyWageDivisor = n; })), "hourly-divisor");
    expect(divisor(260)).toMatchObject({ status: "fix", fillable: true });
    expect(divisor(220).status).toBe("manual");
    expect(divisor(220).fillable).toBeUndefined();
  });
});

it("舊分頁名稱對到新位置", () => {
  expect(["attendance", "insurance", "versions", "form", "advanced", "reminder", null, "x"].map(parseRulesTab)).toEqual(["overview", "insurance", "other", "other", "other", "reminder", "overview", "overview"]);
});
