import { describe, expect, it } from "vitest";
import {
  bankAccountOptionLabel, bankAccountsBlockMessage, bankAccountsState, defaultBankAccountId, humanizeBankAccountError, nonPrimaryAccountNotice, selectableBankAccounts, vendorWithBankAccount, type VendorBankAccount,
} from "../vendor-bank-accounts";
import type { Vendor } from "../company-api";

/** 廠商多收款帳號：下拉只列可用帳號、預設預選、套用到廠商。全部是假資料。 */
const acc = (id: string | null, over: Partial<VendorBankAccount> = {}): VendorBankAccount => ({
  id, isPrimary: id === null, label: id ?? "主要帳戶", bankCode: "001", bankName: "測試銀行", bankAccount: "0000123456",
  accountHolder: "測試廠商", isDefault: false, disabled: false, verified: true, changePending: false, ...over,
});
const vendor = { id: "v1", name: "測試廠商", bankName: "主行", bankCode: "999", bankAccount: "0000111", accountHolder: "測試廠商", bankVerified: true, bankChangePending: false } as Vendor;

describe("放款單可選帳號", () => {
  const list = [acc(null, { verified: false }), acc("ok"), acc("unverified", { verified: false }), acc("pending", { changePending: true }), acc("off", { disabled: true })];
  it("主要帳戶＋已確認、未停用、無待覆核的帳號", () => {
    expect(selectableBankAccounts(list, null).map((a) => a.id)).toEqual([null, "ok"]);
  });
  it("單上目前選的帳號一律保留，讓使用者看到它的狀態", () => {
    expect(selectableBankAccounts(list, "pending").map((a) => a.id)).toEqual([null, "ok", "pending"]);
  });
  it("預設帳號可用才預選，否則主要帳戶", () => {
    expect(defaultBankAccountId([acc(null), acc("a", { isDefault: true })])).toBe("a");
    expect(defaultBankAccountId([acc(null), acc("a", { isDefault: true, changePending: true })])).toBeNull();
    expect(defaultBankAccountId([acc(null, { isDefault: true })])).toBeNull();
  });
  it("選項只顯示帳號末 4 碼", () => {
    const text = bankAccountOptionLabel(acc("工程款", { isDefault: true }));
    expect(text).toContain("****3456");
    expect(text).not.toContain("0000123456");
    expect(text).toContain("（預設）");
  });
});

describe("vendorWithBankAccount", () => {
  it("主要帳戶原樣；其他帳號整組換並帶它自己的確認狀態", () => {
    expect(vendorWithBankAccount(vendor, acc(null))).toBe(vendor);
    expect(vendorWithBankAccount(vendor, acc("a", { verified: false }))).toMatchObject({ bankAccount: "0000123456", bankCode: "001", bankVerified: false, bankChangePending: false });
  });
  it("主要帳戶變更待覆核時整家都擋", () => {
    expect(vendorWithBankAccount({ ...vendor, bankChangePending: true }, acc("a")).bankChangePending).toBe(true);
  });
});

describe("放款單送出前要先確定匯到哪個帳號", () => {
  const load = (vendorId: string, error = false) => ({ vendorId, accounts: error ? null : [acc(null)], error });
  it("載入中、換廠商後還是前一家的清單、載入失敗 → 擋；載好或不需要 → 可送", () => {
    expect(bankAccountsState("v1", null)).toBe("loading");
    expect(bankAccountsState("v2", load("v1"))).toBe("loading");
    expect(bankAccountsState("v1", load("v1", true))).toBe("error");
    expect(bankAccountsState("v1", load("v1"))).toBe("ready");
    expect(bankAccountsState("", load("v1"))).toBe("none");
    expect(bankAccountsBlockMessage("loading")).toContain("正在載入");
    expect(bankAccountsBlockMessage("error")).toContain("不能送出");
    expect([bankAccountsBlockMessage("ready"), bankAccountsBlockMessage("none")]).toEqual([null, null]);
  });
  it("非主要帳戶的提示寫明名稱與末 4 碼，不露完整帳號", () => {
    const text = nonPrimaryAccountNotice(acc("工程款", { isDefault: true }));
    for (const t of ["工程款", "****3456", "不是主要帳戶", "預設帳號"]) expect(text).toContain(t);
    expect(text).not.toContain("0000123456");
  });
});

it("錯誤碼轉中文", () => {
  expect(humanizeBankAccountError(Object.assign(new Error("x"), { body: { error: "vendor_bank_account_duplicate" } }))).toContain("同一個帳號");
  expect(humanizeBankAccountError(Object.assign(new Error("x"), { body: { error: "invalid_account_label", message: "名稱不可使用" } }))).toBe("名稱不可使用");
  expect(humanizeBankAccountError(new Error("其他"))).toBe("其他");
});
