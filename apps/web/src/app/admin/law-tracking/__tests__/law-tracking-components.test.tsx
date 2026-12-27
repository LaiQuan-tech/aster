/** 法規追蹤呈現元件的靜態渲染：公司設定／法定標準／系統採用三行、提醒、舉例、特休年資表。假資料。 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { parseRuleConfig } from "@hr/rules";
import { buildLeaveStandards, buildPayrollLogic } from "@/lib/law-tracking";
import { LeaveStandardList, StandardSectionCard } from "../_components";

const rules = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: {
    rules: [{ when: "weekday_ot", multiplier: 1.2 }],
    rounding: { unitMinutes: 30, mode: "floor", minimumMinutes: 30 },
    mealBreak: { afterMinutes: 180, deductMinutes: 30 },
    monthlyCapHours: 40,
  },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "monthly", dailyRegularHours: 8, hourlyWageDivisor: 240 },
});

describe("法規追蹤元件", () => {
  it("算薪邏輯卡：每一條列出做法、公司設定／法定標準／系統採用、提醒與舉例", () => {
    const [overtime] = buildPayrollLogic({ rules, period: "2026-12" });
    const html = renderToStaticMarkup(<StandardSectionCard section={overtime!} />);
    expect(html).toContain("加班怎麼算");
    expect(html).toContain("滿 30 分鐘才起算");
    expect(html).toContain("公司設定");
    expect(html).toContain("法定標準");
    expect(html).toContain("系統採用");
    expect(html).toContain("每月 40 小時");
    expect(html).toContain("每月 46 小時");
    expect(html).toContain("要確認：公司設定的倍率有低於法定的時段。");
    expect(html).toContain("例：平日多做 50 分鐘 → 算 30 分鐘加班");
  });

  it("記假標準清單：假別名稱、額度、給薪對照、即將生效的變更、特休年資表", () => {
    const built = buildLeaveStandards({
      rules,
      today: "2026-12-27",
      leaveTypes: [{ id: "t1", code: "marriage", name: "測試婚假", paid: false, deduct_rate: "1" }],
    });
    const html = renderToStaticMarkup(<LeaveStandardList title="法定假別" items={built.statutory} />);
    expect(html).toContain(`法定假別（${built.statutory.length}）`);
    expect(html).toContain("公司假別名稱：測試婚假");
    expect(html).toContain("全薪（不扣）（公司設定扣得比法定多，系統改照法定）");
    expect(html).toContain("2027-01-01 起改為：");
    expect(html).toContain("2027-01-01 起才有");
    expect(html).toContain("週年制");
    expect(html).toContain("滿 6 個月");
    expect(html).toContain("公司沒有另外設定，照法定");
  });

  it("法定假別被公司停用：標示無法申請，不出現「照法定」", () => {
    const built = buildLeaveStandards({
      rules,
      today: "2026-12-27",
      leaveTypes: [{ id: "t2", code: "menstrual", name: "生理假", paid: true, deduct_rate: "0.5", disabledAt: "2026-06-01T00:00:00Z" }],
    });
    const html = renderToStaticMarkup(<LeaveStandardList title="法定假別" items={built.statutory.filter((s) => s.key === "menstrual")} />);
    expect(html).toContain("公司已停用，目前無法申請");
    expect(html).toContain("公司已停用這個假別，員工目前無法申請");
    expect(html).not.toContain("照法定");
  });
});
