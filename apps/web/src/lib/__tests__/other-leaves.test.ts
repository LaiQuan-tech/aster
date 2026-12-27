import { describe, expect, it } from "vitest";
import { STATUTORY_LEAVES } from "@hr/rules";
import { COMP_LEAVE_DETAIL, CUSTOM_LEAVE_DETAIL, otherLeaves } from "../other-leaves";
import { statutoryLeaveHint } from "../statutory-leave-hints";

const type = (code: string, name: string, extra: object = {}) => ({ id: `id-${code}`, code, name, paid: true, ...extra });
const statutory = STATUTORY_LEAVES.map((d) => type(d.code, d.name, { statutoryKind: d.kind, requiresAttachment: d.requiresAttachment }));
const DATE = "2026-12-27";

describe("其他可請的假", () => {
  it("額度表已列的假別不重複；沒有任何額度桶時全部列出", () => {
    const names = (balances: Array<{ leave_type_id: string }>) => otherLeaves(statutory, balances, DATE).map((i) => i.name);
    const rest = names([{ leave_type_id: "id-annual" }, { leave_type_id: "id-sick" }]);
    expect(rest).not.toContain("特休");
    expect(rest).not.toContain("病假");
    expect(rest).toContain("婚假");
    // 三種喪假合成一項，其餘一種一項。
    expect(names([])).toHaveLength(STATUTORY_LEAVES.length - 2);
  });

  it("說明與請假表單同一份，只少了開頭的名稱", () => {
    const [marriage] = otherLeaves([type("marriage", "婚假", { requiresAttachment: true })], [], DATE);
    expect(`婚假：${marriage!.detail}`).toBe(statutoryLeaveHint({ code: "marriage", name: "婚假", paid: true }, DATE)!.text);
    expect(marriage!.detail).toContain("14 日");
    expect(marriage!.detail).toContain("工資照給");
    expect(marriage!.proof).toBe("結婚證書或戶籍謄本");
  });

  it("喪假合成一項、依日數排；已有額度桶的那種不列", () => {
    const types = ["3", "8", "6"].map((d) => statutory.find((t) => t.code === `bereavement_${d}`)!);
    const items = otherLeaves(types, [], DATE);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name: "喪假", detail: "可分次請；本公司工資照給。", proof: "訃聞、死亡證明或除戶謄本" });
    expect(items[0]!.relations!.map((r) => r.days)).toEqual([8, 6, 3]);
    expect(otherLeaves(types, [{ leave_type_id: "id-bereavement_6" }], DATE)[0]!.relations!.map((r) => r.days)).toEqual([8, 3]);
  });

  it("證明只在該假別設為必附時才有；設得不同的喪假分開列", () => {
    expect(otherLeaves([type("marriage", "婚假", { requiresAttachment: false })], [], DATE)[0]!.proof).toBeUndefined();
    const items = otherLeaves(
      [type("bereavement_8", "喪假", { requiresAttachment: true }), type("bereavement_3", "喪假", { requiresAttachment: false })],
      [],
      DATE,
    );
    expect(items.map((i) => i.proof !== undefined)).toEqual([true, false]);
  });

  it("還沒生效的排最後、帶生效日與生效後的天數；生效當天起是一般項目", () => {
    const types = [type("childcare_leave", "育兒假"), type("official", "公假")];
    const items = otherLeaves(types, [], "2026-12-31");
    expect(items.map((i) => i.name)).toEqual(["公假", "育兒假"]);
    expect(items[1]!.notBefore).toBe("2027-01-01");
    expect(items[1]!.detail).toContain("60 日");
    expect(items[1]!.detail).not.toContain("請改選");
    expect(otherLeaves(types, [], "2027-01-01")[0]!.notBefore).toBeUndefined();
  });

  it("公司自訂假別照列名稱；補休說明看請假頁", () => {
    const items = otherLeaves([type("option_x", "颱風假", { requiresAttachment: true }), type("comp", "補休")], [], DATE);
    expect(items[0]).toMatchObject({ name: "颱風假", detail: CUSTOM_LEAVE_DETAIL, proof: "相關憑證" });
    expect(items[1]!.detail).toBe(COMP_LEAVE_DETAIL);
  });
});
