import { describe, expect, it } from "vitest";
import { EDITABLE_SECTION_OPTIONS, mergeFormParameters, sectionEnabled } from "../form-parameters";

const base = { myDataRequiresApproval: true, attachmentLimitKb: 3072, overrides: {} };

describe("表單參數：可自行修改的資料區塊", () => {
  it("沒有作用的學歷、證照、工作經歷不列", () => {
    expect(EDITABLE_SECTION_OPTIONS.map((o) => o.value)).toEqual(["basic", "contact", "bank"]);
  });
  it("只改其他選項：已存的區塊設定原樣保留（含沒列出來的）；沒存過的仍維持沒存過", () => {
    const stored = { editableFields: ["workHistory", "contact", "education"] };
    expect(mergeFormParameters(stored, base)).toEqual({ ...stored, myDataRequiresApproval: true, attachmentLimitKb: 3072 });
    expect(mergeFormParameters({}, base)).toEqual({ myDataRequiresApproval: true, attachmentLimitKb: 3072 });
    expect(mergeFormParameters({ editableFields: [] }, base).editableFields).toEqual([]);
  });
  it("點了某個區塊：只動那一個，沒列出來的照留", () => {
    const stored = { editableFields: ["basic", "contact", "education"] };
    expect(mergeFormParameters(stored, { ...base, overrides: { contact: false } }).editableFields).toEqual(["basic", "education"]);
    expect(mergeFormParameters(stored, { ...base, overrides: { bank: true } }).editableFields).toEqual(["basic", "contact", "bank", "education"]);
  });
  it("沒存過、又不用送審：改別的區塊不會順便打開匯款帳號自改", () => {
    expect(sectionEnabled("bank", undefined, {}, false)).toBe(false);
    expect(sectionEnabled("bank", undefined, {}, true)).toBe(true);
    const out = mergeFormParameters({}, { ...base, myDataRequiresApproval: false, overrides: { contact: false } });
    expect(out.editableFields).toEqual(["basic", "education", "certification", "workHistory"]);
  });
});
