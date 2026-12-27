import { STATUTORY_LEAVES } from "@hr/rules";
import { describe, expect, it } from "vitest";
import { BEREAVEMENT_RELATIONS, isBereavementLeaveType, statutoryEventDateLabel, statutoryLeaveHint } from "../statutory-leave-hints";
import {
  PERSONAL_OVER_LIMIT_CONSENT_REQUIRED,
  SPLIT_EMPLOYEE_CONFIRM_REQUIRED,
  STATUTORY_REVIEW_CONSENT_REQUIRED,
  STATUTORY_SPLIT_CONFIRM_REQUIRED,
  consentPromptText,
  employeeConfirmText,
  overLimitConsentItemText,
  promptSplitHours,
  statutoryPromptText,
} from "../statutory-split-prompt";
import { needsSplitConfirm, statutoryInfoLines, type StatutoryRequestInfo } from "../statutory-request-info";

describe("ESS 法定假別說明", () => {
  it("喪假顯示親屬關係與可請天數、證明", () => {
    const t = { code: "bereavement_8", name: "喪假（父母、養父母、繼父母、配偶）" };
    expect(isBereavementLeaveType(t)).toBe(true);
    expect(statutoryLeaveHint(t)?.text).toContain("可請 8 日");
    expect(statutoryLeaveHint(t)?.proof).toContain("死亡證明");
  });
  it("產假提示年資未滿 6 個月減半；陪產不當成產假", () => {
    expect(statutoryLeaveHint({ code: "maternity", name: "產假" })?.text).toContain("未滿 6 個月減半");
    expect(statutoryLeaveHint({ code: "maternity", name: "產假" })?.text).not.toContain("到職滿 6 個月，未滿減半");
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

describe("給薪只講一次、以公司實際設定為準（2026-12-27）", () => {
  const PAY = /工資照給|不給薪(?!；)|工資減半|領半薪|工資補償|給薪義務/g;
  const cases = ["2026-12-28", "2027-01-04"].flatMap((date) =>
    STATUTORY_LEAVES.flatMap((d) => [undefined, 0, 0.5, 1].map((rate) => ({ date, kind: d.kind, name: d.name, rate }))),
  );
  it.each(cases)("$date $name 公司扣薪 $rate", ({ date, kind, name, rate }) => {
    const hint = statutoryLeaveHint({ statutoryKind: kind, name, deduct_rate: rate }, date)!;
    if (hint.notBefore) return;
    const parts = hint.detail.replace(/。$/, "").split("；");
    const pay = parts.filter((p) => p.startsWith("本公司"));
    expect(pay).toHaveLength(1);
    // 其他句子不再講給薪；唯一例外是不給薪的流產假提示「可改請病假領半薪」
    const rest = parts.filter((p) => !p.startsWith("本公司") && p !== "可改請病假領半薪").join("；");
    expect(rest.match(PAY)).toBeNull();
    expect(hint.detail).not.toMatch(/；；|，；|；。|^；/);
  });
  it("公司優於法定：照公司，不留法定說法，也不會冒出未滿 6 個月減半", () => {
    const detail = (code: string, name: string) => statutoryLeaveHint({ code, name, deduct_rate: 0 }, "2026-12-28")!.detail;
    expect(detail("personal", "事假")).toBe("一年 14 日（含家庭照顧假）；超過請改特休或由主管明確同意；本公司工資照給。");
    expect(detail("sick", "病假")).toBe("未住院一年 30 日，住院二年內合計 1 年；本公司工資照給。");
  });
  it("津貼、免證明、改請病假等有用資訊保留", () => {
    const detail = (kind: string, date: string) => statutoryLeaveHint({ statutoryKind: kind, name: "x" }, date)!.detail;
    expect(detail("childcare_leave", "2027-01-04")).toContain("可申請津貼；本公司不給薪");
    expect(detail("parental", "2026-12-28")).toContain("可申請津貼；本公司不給薪");
    expect(detail("menstrual", "2026-12-28")).toContain("不需證明");
    expect(detail("miscarriage_short", "2026-12-28")).toContain("可改請病假領半薪；本公司不給薪");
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
  it("簽核人能同意的（14 日、期限）跳同意；員工還沒確認拆分的不能代為同意，只顯示說明", () => {
    expect(consentPromptText(err(STATUTORY_REVIEW_CONSENT_REQUIRED, "期限已過"))).toBe("期限已過");
    expect(overLimitConsentItemText({ error: STATUTORY_REVIEW_CONSENT_REQUIRED })).toContain("期限");
    expect(consentPromptText(err(SPLIT_EMPLOYEE_CONFIRM_REQUIRED, "待確認"))).toBeNull();
    expect(overLimitConsentItemText({ error: SPLIT_EMPLOYEE_CONFIRM_REQUIRED })).toBeNull();
    expect(employeeConfirmText(err(SPLIT_EMPLOYEE_CONFIRM_REQUIRED, "待確認"))).toBe("待確認");
    expect(employeeConfirmText({ error: SPLIT_EMPLOYEE_CONFIRM_REQUIRED })).toContain("員工還沒確認");
    expect(employeeConfirmText(err("not_pending"))).toBeNull();
    expect(promptSplitHours(Object.assign(new Error("x"), { body: { split: { hours: 16 } } }))).toBe(16);
    expect(promptSplitHours(Object.assign(new Error("x"), { body: { split: null } }))).toBe(0);
  });
});

describe("簽核卡與清單的法定假資訊", () => {
  const info: StatutoryRequestInfo = {
    eventLabel: "往生日期", eventDate: "2027-05-30", relation: "sibling", relationLabel: "兄弟姊妹",
    message: "喪假 3 天、事假 2 天。", splitHours: 16, employeeConfirmed: false, needsConsent: false, infos: ["視為另一次事件"],
  };
  it("顯示事件日期、關係、另一次事件、拆分與確認狀態；其他種類的單不顯示", () => {
    const row = { kind: "leave", status: "pending", statutory_info: info };
    expect(statutoryInfoLines(row)).toEqual(["往生日期：2027-05-30（兄弟姊妹）", "視為另一次事件", "喪假 3 天、事假 2 天。", "請假本人還沒確認這個拆法，確認後才能核准"]);
    expect(needsSplitConfirm(row)).toBe(true);
    expect(needsSplitConfirm({ ...row, status: "approved" })).toBe(false);
    expect(statutoryInfoLines({ kind: "leave", statutory_info: { ...info, eventDate: null, relationLabel: null, message: null, employeeConfirmed: null, infos: [] } })).toEqual(["往生日期：未填"]);
    expect(statutoryInfoLines({ kind: "ot", statutory_info: null })).toEqual([]);
  });
});
