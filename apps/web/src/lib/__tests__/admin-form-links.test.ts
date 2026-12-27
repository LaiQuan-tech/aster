/** 專案、名冊、報表頁的自動帶入規則。全部假資料。 */
import { describe, expect, it } from "vitest";
import { clientTermsOf, contractDefaults, deptForLead, fiscalYearForOpenedOn, followContractDefaults, scopeAmountHint, signedOnHint, termsForNewClient } from "../project-form-links";
import { monthOfRange, monthRange } from "../month-range";
import { clientsWithTaxId, existingValues } from "../roster-suggestions";
import { contactWithTitle } from "../roster-columns";

describe("換客戶的付款條件", () => {
  const a = clientTermsOf({ invoiceType: "triplicate", closingDay: "每月 5 日" });
  const b = clientTermsOf({ invoiceType: "duplicate", paymentMethod: "transfer", closingDay: "每月 25 日" });
  it("空白或仍是舊客戶預設 → 換新客戶的；人改過的保留", () => {
    expect(termsForNewClient({ ...a, paymentDay: "次月 10 日" }, a, b)).toEqual({ ...b, paymentDay: "次月 10 日" });
    expect(termsForNewClient({ ...a, closingDay: "月底" }, a, b).closingDay).toBe("月底");
  });
  it("換過去再換回原客戶（next＝專案已存的值）→ 回到原樣", () => {
    const saved = clientTermsOf({ closingDay: "每月 5 日" });
    expect(termsForNewClient(termsForNewClient(saved, a, b), b, saved)).toEqual(saved);
  });
});

it("設計內容金額提示：不同才提示，任一邊沒填不提示", () => {
  expect(scopeAmountHint(["1,000", 500], "1500")).toBeNull();
  expect(scopeAmountHint(["", null], "1500")).toBeNull();
  expect(scopeAmountHint([100], "")).toBeNull();
  expect(scopeAmountHint([1000], 1500)).toContain("少 500");
  expect(scopeAmountHint([2000], 1500)).toContain("多 500");
});

it("部門跟負責人、年度跟開案日；人改過的不動", () => {
  expect(deptForLead("", null, "d1")).toBe("d1");
  expect(deptForLead("d1", "d1", "d2")).toBe("d2");
  expect(deptForLead("d9", "d1", "d2")).toBe("d9");
  expect(deptForLead("d1", "d1", null)).toBe("d1");
  expect(fiscalYearForOpenedOn("2026", "2026-12-27", "2027-01-02")).toBe("2027");
  expect(fiscalYearForOpenedOn("2025", "2026-12-27", "2027-01-02")).toBe("2025");
  expect(fiscalYearForOpenedOn("2026", "2026-12-27", "")).toBe("2026");
  expect(fiscalYearForOpenedOn("2026", "", "2027-01-02")).toBe("2026");
});

it("新增文件預設：名稱依類型、對方帶客戶（我方定作不帶）；改過的不動", () => {
  const quote = contractDefaults("quotation", "contractor", "測試客戶");
  expect(quote).toEqual({ title: "報價單", counterparty: "測試客戶" });
  const outsourced = contractDefaults("contract", "client", "測試客戶");
  expect(outsourced).toEqual({ title: "合約書", counterparty: "" });
  expect(followContractDefaults(quote, quote, outsourced)).toEqual(outsourced);
  expect(followContractDefaults({ title: "二期報價", counterparty: "測試下包" }, quote, outsourced)).toEqual({ title: "二期報價", counterparty: "測試下包" });
});

it("簽訂日說明照後端實際規則：報價單看簽訂日，合約與追加減帳存檔就計入，我方定作不計", () => {
  for (const role of ["contractor", "both"] as const) {
    expect(signedOnHint("quotation", role)).toContain("簽訂日最新的報價單");
    expect(signedOnHint("contract", role)).toContain("不看簽訂日");
    expect(signedOnHint("change_order", role)).toContain("不看簽訂日");
  }
  expect(signedOnHint("contract", "client")).toContain("不計入銷售金額");
});

it("月份帶起迄：當月到今天、其他月份到月底（含閏年）", () => {
  expect(monthRange("2026-12", "2026-12-27")).toEqual({ from: "2026-12-01", to: "2026-12-27" });
  expect(monthRange("2026-11", "2026-12-27")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  expect(monthRange("2028-02", "2026-12-27")?.to).toBe("2028-02-29");
  expect(monthRange("", "2026-12-27")).toBeNull();
  expect(monthOfRange("2026-11-01", "2026-11-30", "2026-11", "2026-12-27")).toBe("2026-11");
  expect(monthOfRange("2026-11-02", "2026-11-30", "2026-11", "2026-12-27")).toBe("");
});

describe("名冊", () => {
  it("既有值去重、常用在前", () => {
    expect(existingValues([{ c: "空調" }, { c: " 電力 " }, { c: "電力" }, { c: "" }, { c: null }], (r) => r.c)).toEqual(["電力", "空調"]);
  });
  it("相同統編：8 碼才比、排除自己", () => {
    const rows = [{ id: "1", taxId: "00000000" }, { id: "2", taxId: "11111111" }];
    expect(clientsWithTaxId(rows, " 00000000 ").map((c) => c.id)).toEqual(["1"]);
    expect(clientsWithTaxId(rows, "00000000", "1")).toEqual([]);
    expect(clientsWithTaxId(rows, "0000")).toEqual([]);
  });
  it("承辦窗口併職稱", () => {
    expect(contactWithTitle("王測試", "經理")).toBe("王測試（經理）");
    expect(contactWithTitle("王測試\n李測試", "經理")).toBe("王測試（經理）\n李測試");
    expect(contactWithTitle("王測試 經理", "經理")).toBe("王測試 經理");
    expect(contactWithTitle(null, "經理")).toBe("經理");
    expect(contactWithTitle("王測試", null)).toBe("王測試");
  });
});
