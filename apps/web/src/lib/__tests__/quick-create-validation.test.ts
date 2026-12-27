/**
 * 引導式快速新增（廠商／客戶）的必填規則、body 組裝與草稿暫存。假資料。
 * 重點：只填名稱不能儲存；必填齊了才能建；草稿不存收款帳號。
 */
import { describe, expect, it } from "vitest";
import {
  EMPTY_QUICK_NEW_CLIENT_FIELDS,
  EMPTY_QUICK_NEW_VENDOR,
  checkQuickNewClient,
  checkQuickNewVendor,
  clientDraftFromStore,
  clientDraftToStore,
  isValidTaiwanTaxId,
  quickNewClientBodyFromFields,
  quickNewVendorBody,
  vendorDraftFromStore,
  vendorDraftToStore,
  type QuickNewClientFields,
  type QuickNewVendorFields,
} from "../quick-create-validation";

const fullVendor: QuickNewVendorFields = {
  ...EMPTY_QUICK_NEW_VENDOR,
  name: "測試工程有限公司",
  shortName: "測試工程",
  category: "空調",
  taxId: "12345675",
  contactName: "王小明",
  mobile: "0912-345-678",
  email: "test@example.com",
  paymentTerms: "月結 30 天",
  bankName: "兆豐銀行",
  bankCode: "017",
  bankAccount: "123-456-789",
  bankAccountConfirm: "123456789",
  accountHolder: "測試工程有限公司",
  bankChecked: true,
};

const fullClient: QuickNewClientFields = {
  ...EMPTY_QUICK_NEW_CLIENT_FIELDS,
  name: "測試建設股份有限公司",
  shortName: "測試建設",
  category: "developer",
  taxId: "12345675",
  invoiceType: "triplicate",
  invoiceAddress: "台北市測試路 1 號",
  contactName: "李小華",
  phone: "02-1234-5678",
  email: "client@example.com",
  paymentMethod: "transfer",
  closingDay: "每月 5 日",
  paymentDay: "次月 10 日",
};

describe("isValidTaiwanTaxId", () => {
  it("檢查碼正確才通過", () => {
    expect(isValidTaiwanTaxId("12345675")).toBe(true);
    expect(isValidTaiwanTaxId("12345678")).toBe(false);
    expect(isValidTaiwanTaxId("1234567")).toBe(false);
  });
});

describe("廠商必填", () => {
  it("只填名稱不能儲存，缺項清單列出其餘必填", () => {
    const fields = { ...EMPTY_QUICK_NEW_VENDOR, name: "只有名稱有限公司" };
    const check = checkQuickNewVendor(fields);
    expect(check.complete).toBe(false);
    expect(check.percent).toBeLessThan(100);
    expect(check.issues.map((i) => i.label)).toContain("簡稱");
    expect(check.issues.map((i) => i.label)).toContain("帳號");
    expect(quickNewVendorBody(fields)).toBeNull();
  });

  it("必填齊全才能建，body 帶齊匯款需要的欄位（帳號去連字號）", () => {
    expect(checkQuickNewVendor(fullVendor)).toMatchObject({ complete: true, percent: 100, issues: [] });
    expect(quickNewVendorBody(fullVendor)).toMatchObject({
      name: "測試工程有限公司",
      shortName: "測試工程",
      taxId: "12345675",
      paymentTerms: "月結 30 天",
      bankCode: "017",
      bankAccount: "123456789",
      accountHolder: "測試工程有限公司",
    });
  });

  it("供應商統編必填且驗檢查碼；技師可免統編", () => {
    expect(checkQuickNewVendor({ ...fullVendor, taxId: "" }).complete).toBe(false);
    expect(checkQuickNewVendor({ ...fullVendor, taxId: "12345678" }).issues).toContainEqual(
      expect.objectContaining({ field: "taxId", message: "統編檢查碼不符，請核對" }),
    );
    expect(checkQuickNewVendor({ ...fullVendor, rosterKind: "engineer", taxId: "" }).complete).toBe(true);
  });

  it("電話或手機至少一支；E-mail 格式要對", () => {
    expect(checkQuickNewVendor({ ...fullVendor, mobile: "", phone: "" }).complete).toBe(false);
    expect(checkQuickNewVendor({ ...fullVendor, email: "不是信箱" }).complete).toBe(false);
  });

  it("帳號要再輸入一次且一致、銀行代碼 3 碼、要勾核對存摺", () => {
    expect(checkQuickNewVendor({ ...fullVendor, bankAccountConfirm: "999" }).complete).toBe(false);
    expect(checkQuickNewVendor({ ...fullVendor, bankCode: "17" }).complete).toBe(false);
    expect(checkQuickNewVendor({ ...fullVendor, bankChecked: false }).complete).toBe(false);
  });
});

describe("客戶必填", () => {
  it("只填名稱不能儲存", () => {
    const fields = { ...EMPTY_QUICK_NEW_CLIENT_FIELDS, name: "只有名稱股份有限公司" };
    expect(checkQuickNewClient(fields).complete).toBe(false);
    expect(quickNewClientBodyFromFields(fields)).toBeNull();
  });

  it("必填齊全才能建", () => {
    expect(checkQuickNewClient(fullClient)).toMatchObject({ complete: true, percent: 100 });
    expect(quickNewClientBodyFromFields(fullClient)).toMatchObject({
      name: "測試建設股份有限公司",
      invoiceType: "triplicate",
      closingDay: "每月 5 日",
      paymentDay: "次月 10 日",
    });
  });

  it("三聯式統編必填；二聯式可免、填了驗檢查碼", () => {
    expect(checkQuickNewClient({ ...fullClient, taxId: "" }).complete).toBe(false);
    expect(checkQuickNewClient({ ...fullClient, invoiceType: "duplicate", taxId: "" }).complete).toBe(true);
    expect(checkQuickNewClient({ ...fullClient, invoiceType: "duplicate", taxId: "12345678" }).complete).toBe(false);
  });
});

describe("草稿暫存", () => {
  it("廠商草稿不存收款帳號與核對勾選，其餘欄位還原", () => {
    const stored = vendorDraftToStore(fullVendor);
    expect(stored).not.toContain("123456789");
    const restored = vendorDraftFromStore(stored);
    expect(restored).toMatchObject({ name: "測試工程有限公司", bankAccount: "", bankChecked: false });
  });

  it("客戶草稿完整還原；壞資料回 null", () => {
    expect(clientDraftFromStore(clientDraftToStore(fullClient))).toEqual(fullClient);
    expect(clientDraftFromStore("不是 JSON")).toBeNull();
    expect(vendorDraftFromStore(null)).toBeNull();
  });
});
