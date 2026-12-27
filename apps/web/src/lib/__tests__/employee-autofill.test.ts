import { describe, expect, it } from "vitest";
import { BANKS, bankNameOf, genderFromIdNumber, statusDateNote, suggestEmpNo, withBankAutofill } from "../employee-autofill";

/** 全部是假值；證號只用來驗格式判斷，不是真實證號。 */
describe("suggestEmpNo", () => {
  it("沿用既有格式與位數，最大號＋1", () => {
    expect(suggestEmpNo(["A001", "A022", "A003", null, ""])).toBe("A023");
    expect(suggestEmpNo(["A099"])).toBe("A100");
    expect(suggestEmpNo(["A999"])).toBe("A1000");
    expect(suggestEmpNo(["001", "002"])).toBe("003");
    expect(suggestEmpNo(["HR-2024-07", "HR-2024-08"])).toBe("HR-2024-09");
  });
  it("多種格式 → 用最多人的那種；沒有可參考的 → 空白", () => {
    expect(suggestEmpNo(["A001", "A002", "T900"])).toBe("A003");
    expect(suggestEmpNo([])).toBe("");
    expect(suggestEmpNo(["老闆", null, undefined])).toBe("");
  });
  it("建議的工號不會跟現有的重複", () => {
    const nos = ["B07", "B7", "B10", "A1", "A2"];
    expect(nos).not.toContain(suggestEmpNo(nos));
  });
});

describe("genderFromIdNumber", () => {
  it.each([
    ["A100000000", "男"],
    ["a200000000", "女"],
    ["A800000000", "男"],
    ["A900000000", "女"],
    ["AA00000000", "男"],
    ["AC00000000", "男"],
    ["AB00000000", "女"],
    ["AD00000000", "女"],
  ])("%s → %s", (id, g) => expect(genderFromIdNumber(id)).toBe(g));
  it.each(["", null, "A1", "A300000000", "AE00000000", "123456789", "P12345678X"])("%s → 不猜", (id) => {
    expect(genderFromIdNumber(id)).toBeNull();
  });
});

describe("銀行代碼與戶名", () => {
  const empty = { bankCode: "", bankName: "", bankAccount: "", accountHolder: "" };
  it("代碼 3 碼或 7 碼查得到；代碼不重複", () => {
    expect(bankNameOf("822")).toBe("中國信託商業銀行");
    expect(bankNameOf("8220123")).toBe("中國信託商業銀行");
    expect(bankNameOf("82")).toBeNull();
    expect(bankNameOf("999")).toBeNull();
    expect(new Set(BANKS.map(([c]) => c)).size).toBe(BANKS.length);
  });
  it("選代碼 → 帶名稱與戶名；換代碼跟著換；打到一半會清掉", () => {
    const a = withBankAutofill(empty, { bankCode: "808" }, "測試員工", "");
    expect(a).toEqual({ bankCode: "808", bankName: "玉山商業銀行", bankAccount: "", accountHolder: "測試員工" });
    expect(withBankAutofill(a, { bankCode: "012" }, "測試員工", "").bankName).toBe("台北富邦商業銀行");
    expect(withBankAutofill(a, { bankCode: "80" }, "測試員工", "").bankName).toBe("");
  });
  it("自己填的名稱與戶名不覆蓋", () => {
    const mine = { bankCode: "808", bankName: "玉山 測試分行", bankAccount: "0001", accountHolder: "測試家人" };
    expect(withBankAutofill(mine, { bankCode: "812" }, "測試員工", "測試家人")).toEqual({ ...mine, bankCode: "812" });
  });
  it("全部清空 → 自動帶的也清掉，原本存過的戶名保留", () => {
    const a = withBankAutofill(empty, { bankCode: "808" }, "測試員工", "");
    expect(withBankAutofill(a, { bankCode: "" }, "測試員工", "")).toEqual(empty);
    expect(withBankAutofill(a, { bankCode: "" }, "測試員工", "測試員工").accountHolder).toBe("測試員工");
  });
});

describe("statusDateNote", () => {
  const today = "2026-06-15";
  it("一致 → 不提示", () => {
    expect(statusDateNote({ status: "active", terminatedAt: "" }, today)).toBeNull();
    expect(statusDateNote({ status: "inactive", terminatedAt: "2026-06-01" }, today)).toBeNull();
  });
  it("矛盾 → 說明怎麼處理", () => {
    expect(statusDateNote({ status: "active", terminatedAt: "2026-06-14" }, today)).toContain("已過");
    expect(statusDateNote({ status: "active", terminatedAt: "2026-06-15" }, today)).toContain("不會自動停用");
    expect(statusDateNote({ status: "inactive", terminatedAt: "" }, today)).toContain("沒有離職日");
  });
});
