/** 規則參數總覽：欄位不漏、狀態、短字、建議值。 */
import { describe, expect, it } from "vitest";
import { STATUTORY_LEAVES, parseRuleConfig, statutoryLeaveAvailable, type RuleConfig } from "@hr/rules";
import type { RuleConfig as WebRuleConfig } from "../admin-api";
import type { CompanyLeaveType } from "../law-tracking";
import { applyOvertimeForm, hydrateAnnualLeaveForm, hydrateOvertimeForm, hydratePensionForm, loadCard } from "../rule-config-form";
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
    expect(f).toMatchObject({ perYearDays: "2", maxDays: "30" });
  });
});

it("舊分頁名稱對到新位置", () => {
  expect(["attendance", "insurance", "versions", "form", "advanced", "reminder", null, "x"].map(parseRulesTab)).toEqual(["overview", "insurance", "other", "other", "other", "reminder", "overview", "overview"]);
});
