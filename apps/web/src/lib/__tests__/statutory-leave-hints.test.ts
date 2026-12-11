import { describe, expect, it } from "vitest";
import { isBereavementLeaveType, statutoryLeaveHint } from "../statutory-leave-hints";

describe("ESS 法定假別說明", () => {
  it("喪假顯示親屬關係與可請天數、證明", () => {
    const t = { code: "bereavement_8", name: "喪假（父母、養父母、繼父母、配偶）" };
    expect(isBereavementLeaveType(t)).toBe(true);
    expect(statutoryLeaveHint(t)?.text).toContain("可請 8 日");
    expect(statutoryLeaveHint(t)?.proof).toContain("死亡證明");
  });
  it("產假提示年資未滿 6 個月減半；陪產不當成產假", () => {
    expect(statutoryLeaveHint({ code: "maternity", name: "產假" })?.text).toContain("未滿 6 個月減半");
    expect(statutoryLeaveHint({ code: "paternity", name: "陪產檢及陪產假" })?.text).toContain("陪產檢及陪產假");
  });
  it("一般自訂假別沒有說明", () => {
    expect(statutoryLeaveHint({ code: "option_x", name: "颱風假" })).toBeNull();
    expect(isBereavementLeaveType({ code: "annual", name: "特休" })).toBe(false);
  });
});

describe("ESS 說明依假別實際扣薪比例組字（2026-12-11 驗收）", () => {
  it("婚假設 0 → 工資照給；公司改成 0.5 → 工資減半；沒設比例且不支薪 → 不給薪", () => {
    expect(statutoryLeaveHint({ code: "marriage", name: "婚假", deduct_rate: "0.00" })?.text).toContain("工資照給");
    expect(statutoryLeaveHint({ code: "marriage", name: "婚假", deduct_rate: "0.50" })?.text).toContain("工資減半");
    expect(statutoryLeaveHint({ code: "official", name: "公假", deduct_rate: null, paid: false })?.text).toContain("不給薪");
  });
  it("讀不到扣薪設定時用法定說法", () => {
    expect(statutoryLeaveHint({ code: "sick", name: "病假(半薪)" })?.text).toContain("30 日內工資減半");
  });
});
