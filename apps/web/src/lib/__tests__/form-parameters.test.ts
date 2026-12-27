import { describe, expect, it } from "vitest";
import { EDITABLE_SECTION_OPTIONS, formParametersOf, mergeFormParameters, reviewToggleEdits, sectionEditable, sectionLocked, toggleSection } from "../form-parameters";

const ALL = ["basic", "contact", "bank", "education"];
const shown = (approval: boolean, list?: string[]) => ALL.filter((s) => sectionEditable(s, approval, list));

describe("表單參數顯示＝後端實際行為（profile-fields.ts）", () => {
  it("沒設定：不送審時匯款帳號不能自己改，送審時全部可改", () => {
    expect(shown(false)).toEqual(["basic", "contact", "education"]);
    expect(shown(true)).toEqual(ALL);
  });
  it("有設定清單：不送審時基本／通訊仍然可改（開關停用）", () => {
    expect(shown(true, ["bank"])).toEqual(["bank"]);
    expect(shown(false, ["bank"])).toEqual(["basic", "contact", "bank"]);
    expect(sectionLocked("basic", false)).toBe(true);
    expect(sectionLocked("basic", true)).toBe(false);
  });
  it("切換：從實際生效的清單開始；畫面沒有的鍵保留", () => {
    expect(toggleSection("bank", false, undefined, ALL)).toEqual(["basic", "contact", "education", "bank"]);
    expect(toggleSection("bank", true, ["bank", "other"], ALL)).toEqual(["other"]);
  });
});

describe("存檔只寫改過的鍵", () => {
  it("沒改就跟原本一樣；沒設定過的不會被寫死", () => {
    expect(mergeFormParameters({}, {})).toEqual({});
    const stored = formParametersOf({ formParameters: { editableFields: ["basic"], future: 1 } });
    expect(mergeFormParameters(stored, {})).toEqual({ editableFields: ["basic"], future: 1 });
    expect(mergeFormParameters(stored, { myDataRequiresApproval: true })).toEqual({ editableFields: ["basic"], future: 1, myDataRequiresApproval: true });
  });
  it("附件上限：空白＝用預設；超出範圍擋下", () => {
    expect(mergeFormParameters({ attachmentLimitKb: 500 }, { attachmentLimitKb: "" })).toEqual({});
    expect(() => mergeFormParameters({}, { attachmentLimitKb: "0" })).toThrow("50000");
  });
});

describe("沒作用的選項不列", () => {
  it("只列基本、通訊、匯款帳號；已存的學歷等鍵切換後仍保留", () => {
    const visible = EDITABLE_SECTION_OPTIONS.map((o) => o.value);
    expect(visible).toEqual(["basic", "contact", "bank"]);
    expect(toggleSection("contact", true, ["basic", "contact", "education", "workHistory"], visible)).toEqual(["basic", "education", "workHistory"]);
  });
});

describe("關掉送審時收回匯款帳號", () => {
  it("送審期間點別的區塊把 bank 帶進清單，關掉送審後員工不能直接改薪轉帳號", () => {
    const visible = EDITABLE_SECTION_OPTIONS.map((o) => o.value);
    const list = toggleSection("basic", true, undefined, visible);
    expect(list).toContain("bank");
    const edits = reviewToggleEdits(false, list);
    expect(sectionEditable("bank", false, edits.editableFields)).toBe(false);
    expect(edits.editableFields).toEqual(["contact"]);
  });
  it("沒有 bank 或打開送審時不動清單", () => {
    expect(reviewToggleEdits(false, ["basic"])).toEqual({ myDataRequiresApproval: false });
    expect(reviewToggleEdits(false, undefined)).toEqual({ myDataRequiresApproval: false });
    expect(reviewToggleEdits(true, ["bank"])).toEqual({ myDataRequiresApproval: true });
  });
});
