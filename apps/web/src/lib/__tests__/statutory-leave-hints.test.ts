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
