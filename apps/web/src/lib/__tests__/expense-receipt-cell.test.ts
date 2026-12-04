/** 費用核銷本期單據：有憑證才顯示「憑證（N）」連結（lib/expense-receipt-cell）。 */
import { describe, expect, it } from "vitest";
import { receiptCellOf } from "../expense-receipt-cell";

describe("receiptCellOf", () => {
  it("有憑證 → 「憑證（N）」連結；展開後「收合（N）」", () => {
    expect(receiptCellOf(2, true)).toEqual({ kind: "link", label: "憑證（2）" });
    expect(receiptCellOf(1, false)).toEqual({ kind: "link", label: "憑證（1）" });
    expect(receiptCellOf(3, true, true)).toEqual({ kind: "link", label: "收合（3）" });
  });
  it("沒憑證 → 不給連結：要求憑證的顯示「缺憑證」，免附的顯示「免附」", () => {
    expect(receiptCellOf(0, true)).toEqual({ kind: "missing" });
    expect(receiptCellOf(0, false)).toEqual({ kind: "exempt" });
  });
  it("舊 API 沒帶數字 → 照舊顯示「憑證」連結（免附類別仍顯示免附）", () => {
    expect(receiptCellOf(undefined, true)).toEqual({ kind: "link", label: "憑證" });
    expect(receiptCellOf(null, true, true)).toEqual({ kind: "link", label: "收合" });
    expect(receiptCellOf(undefined, false)).toEqual({ kind: "exempt" });
  });
});
