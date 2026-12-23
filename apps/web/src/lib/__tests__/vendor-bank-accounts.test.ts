import { describe, expect, it } from "vitest";
import {
  bankAccountOptionLabel, defaultBankAccountId, humanizeBankAccountError, selectableBankAccounts, vendorWithBankAccount, type VendorBankAccount,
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

it("錯誤碼轉中文", () => {
  expect(humanizeBankAccountError(Object.assign(new Error("x"), { body: { error: "vendor_bank_account_duplicate" } }))).toContain("同一個帳號");
  expect(humanizeBankAccountError(new Error("其他"))).toBe("其他");
});
