/** 放款單少輸入的帶入規則。全部假資料。 */
import { describe, expect, it } from "vitest";
import {
  allocationTotals, amountsFollowAllocations, openDisbursementHref, suggestPayingCompany, suggestReceiptIssuer, summarizeManualPaid, withAllocations, withInvoiceNo,
} from "../disbursement-autofill";

const companies = [
  { id: "def", isDefault: true, isActive: true },
  { id: "a", isDefault: false, isActive: true },
  { id: "b", isDefault: false, isActive: true },
  { id: "off", isDefault: false, isActive: false },
];
const p = (payingCompanyId: string | null, projectCompanyId: string | null = null, receiptIssuerCompanyId: string | null = null) => ({ payingCompanyId, projectCompanyId, receiptIssuerCompanyId });

describe("付款公司", () => {
  it("期款的放款公司 → 專案承接公司 → 預設公司", () => {
    expect(suggestPayingCompany([p("a", "b")], companies)).toEqual({ companyId: "a", source: "installment" });
    expect(suggestPayingCompany([p(null, "b")], companies)).toEqual({ companyId: "b", source: "project" });
    expect(suggestPayingCompany([p(null)], companies)).toEqual({ companyId: "def", source: "default" });
    expect(suggestPayingCompany([], companies)).toEqual({ companyId: "def", source: "default" });
  });
  it("停用的公司一律不帶，往下一層找", () => {
    expect(suggestPayingCompany([p("off", "b")], companies).companyId).toBe("b");
    expect(suggestPayingCompany([p("off", "off")], companies).companyId).toBe("def");
  });
  it("多期結果相同才帶；不同公司留空讓人選", () => {
    expect(suggestPayingCompany([p("a"), p(null, "a")], companies).companyId).toBe("a");
    expect(suggestPayingCompany([p("a"), p("b")], companies)).toEqual({ companyId: "", source: "mixed" });
  });
  it("收據抬頭：全部相同且啟用才帶", () => {
    expect(suggestReceiptIssuer([p(null, null, "a"), p(null, null, "a")], companies)).toBe("a");
    expect(suggestReceiptIssuer([p(null, null, "a"), p(null)], companies)).toBe("");
    expect(suggestReceiptIssuer([p(null, null, "off")], companies)).toBe("");
    expect(suggestReceiptIssuer([], companies)).toBe("");
  });
});

describe("金額自動加總", () => {
  const row = (amount: string, withheldAmount = "0") => ({ amount, withheldAmount });
  const state = { amount: "0", withheldAmount: "0", grossAmount: "0", allocations: [] as ReturnType<typeof row>[] };

  it("實付＝毛額－代扣，含小數不失真", () => {
    expect(allocationTotals([row("1000.1", "100.05"), row("0.2")])).toEqual({ amount: "900.25", withheldAmount: "100.05", grossAmount: "1000.3" });
  });
  it("自動模式跟著分攤；人改過就只換分攤", () => {
    const next = withAllocations(state, [row("1000", "100")], false);
    expect(next).toMatchObject({ amount: "900", withheldAmount: "100", grossAmount: "1000" });
    expect(withAllocations({ ...next, amount: "800", grossAmount: "900" }, [row("5000")], true)).toMatchObject({ amount: "800", grossAmount: "900", allocations: [row("5000")] });
  });
  it("分攤全部移除：保留原金額", () => {
    expect(withAllocations({ ...state, amount: "900", withheldAmount: "100", grossAmount: "1000" }, [], false)).toMatchObject({ amount: "900", grossAmount: "1000" });
  });
  it("載入既有單：合計對得上才算自動，沒有分攤的印刷費不算", () => {
    expect(amountsFollowAllocations({ amount: "900", withheldAmount: "100", grossAmount: "1000", allocations: [row("1000", "100")] })).toBe(true);
    expect(amountsFollowAllocations({ amount: "500", withheldAmount: "0", grossAmount: "500", allocations: [] })).toBe(false);
  });
});

it("發票號碼：由空白變有值才自動勾；人取消後繼續打字不會再勾；清空不取消", () => {
  expect(withInvoiceNo({ invoiceNo: "", hasInvoice: false }, "A").hasInvoice).toBe(true);
  expect(withInvoiceNo({ invoiceNo: "A", hasInvoice: false }, "AB").hasInvoice).toBe(false);
  expect(withInvoiceNo({ invoiceNo: "A", hasInvoice: true }, "").hasInvoice).toBe(true);
  expect(withInvoiceNo({ invoiceNo: "", hasInvoice: false }, "A", true).hasInvoice).toBe(false);
  expect(withInvoiceNo({ invoiceNo: "", hasInvoice: false }, " ").hasInvoice).toBe(false);
});

it("只登記在專案頁：本月／本年到今天為止的筆數與實付", () => {
  const items = [
    { paidOn: "2026-12-01", paidAmount: 100 },
    { paidOn: "2026-12-27", paidAmount: null },
    { paidOn: "2026-12-28", paidAmount: 999 },
    { paidOn: "2026-01-05", paidAmount: 50 },
    { paidOn: "2025-12-05", paidAmount: 999 },
    { paidOn: null, paidAmount: 999 },
  ];
  expect(summarizeManualPaid(items, "2026-12-27")).toEqual({ monthCount: 2, monthTotal: 100, yearCount: 3, yearTotal: 150 });
});

it("開放款單捷徑的網址", () => {
  expect(openDisbursementHref("pay-1")).toBe("/admin/disbursements?view=payables&pay=pay-1");
});
