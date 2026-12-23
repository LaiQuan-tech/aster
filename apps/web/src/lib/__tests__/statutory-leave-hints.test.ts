import { describe, expect, it } from "vitest";
import { BEREAVEMENT_RELATIONS, isBereavementLeaveType, statutoryEventDateLabel, statutoryLeaveHint } from "../statutory-leave-hints";
import { PERSONAL_OVER_LIMIT_CONSENT_REQUIRED, STATUTORY_SPLIT_CONFIRM_REQUIRED, overLimitConsentItemText, statutoryPromptText } from "../statutory-split-prompt";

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
  it("婚假照給；公司設得比法定差（婚假 0.5、公假不支薪）→ 仍顯示法定的照給；公司特別優待（事假照給）→ 照公司", () => {
    expect(statutoryLeaveHint({ code: "marriage", name: "婚假", deduct_rate: "0.00" })?.text).toContain("工資照給");
    expect(statutoryLeaveHint({ code: "marriage", name: "婚假", deduct_rate: "0.50" })?.text).toContain("工資照給");
    expect(statutoryLeaveHint({ code: "official", name: "公假", deduct_rate: null, paid: false })?.text).toContain("工資照給");
    expect(statutoryLeaveHint({ code: "personal", name: "事假", deduct_rate: "0" })?.text).toContain("工資照給");
    expect(statutoryLeaveHint({ code: "personal", name: "事假", deduct_rate: "1" })?.text).toContain("不給薪");
  });
  it("讀不到扣薪設定時用法定說法", () => {
    expect(statutoryLeaveHint({ code: "sick", name: "病假(半薪)" })?.text).toContain("30 日內工資減半");
  });
});

describe("說明依請假日期選法規版本（2026-12-24）", () => {
  const text = (code: string, name: string, date: string) => statutoryLeaveHint({ code, name }, date)?.text ?? "";
  it("婚假 2026-10-01、產假與陪產假 2027-01-01 前後一天", () => {
    expect(text("marriage", "婚假", "2026-09-30")).toContain("8 日");
    expect(text("marriage", "婚假", "2026-10-01")).toContain("14 日");
    expect(text("maternity", "產假", "2026-12-31")).toContain("8 週");
    expect(text("maternity", "產假", "2027-01-01")).toContain("14 週");
    expect(text("paternity", "陪產檢及陪產假", "2026-12-31")).toContain("合計 7 日");
    expect(text("paternity", "陪產檢及陪產假", "2027-01-01")).toContain("合計 14 日");
  });
  it("育兒假 2027 前帶 notBefore，之後可請", () => {
    expect(statutoryLeaveHint({ code: "childcare_leave", name: "育兒假" }, "2026-12-31")?.notBefore).toBe("2027-01-01");
    expect(statutoryLeaveHint({ code: "childcare_leave", name: "育兒假" }, "2027-01-01")?.notBefore).toBeUndefined();
  });
  it("事件日期欄位與喪假親屬對照", () => {
    expect(statutoryEventDateLabel({ code: "marriage", name: "婚假" })).toBe("結婚登記日");
    expect(statutoryEventDateLabel({ code: "bereavement_3", name: "喪假" })).toBe("往生日期");
    expect(statutoryEventDateLabel({ code: "sick", name: "病假" })).toBeNull();
    expect(BEREAVEMENT_RELATIONS.map((r) => r.days)).toEqual([8, 6, 3]);
    expect(BEREAVEMENT_RELATIONS[0]!.relations).toBe("父母、養父母、繼父母、配偶");
  });
});

describe("超額確認的錯誤碼", () => {
  const err = (code: string, message?: string) => Object.assign(new Error(`[409] ${code}`), { code, body: { error: code, message } });
  it("取 API 附的說明；沒附用保底；別的錯誤 → null", () => {
    expect(statutoryPromptText(err(STATUTORY_SPLIT_CONFIRM_REQUIRED, "拆成兩段"), STATUTORY_SPLIT_CONFIRM_REQUIRED)).toBe("拆成兩段");
    expect(statutoryPromptText(err(PERSONAL_OVER_LIMIT_CONSENT_REQUIRED), PERSONAL_OVER_LIMIT_CONSENT_REQUIRED)).toContain("14 日");
    expect(statutoryPromptText(err("not_pending"), PERSONAL_OVER_LIMIT_CONSENT_REQUIRED)).toBeNull();
    expect(overLimitConsentItemText({ error: PERSONAL_OVER_LIMIT_CONSENT_REQUIRED, message: "請同意" })).toBe("請同意");
    expect(overLimitConsentItemText({ error: "not_pending" })).toBeNull();
  });
});
