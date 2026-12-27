/**
 * 「系統算的金額都可以手動改」三處的畫面邏輯（2026-12-27）：特休折現、加班超額另計、非員工所得。
 * 共同規則：顯示「系統算 X → 改為 Y」、改了要寫原因、可還原、法定項目改了要提醒（不擋）。假資料、不打 API。
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AmountFields } from "@/app/admin/leave-balances/_expiry";
import { NeiFields } from "@/components/finance/TaxSection";
import type { NonEmployeeIncome } from "@/lib/admin-api";
import { overtimeAmountEdit } from "@/lib/cash-payouts-api";
import { BELOW_STATUTORY_WARNING, amountEdit, overrideText, payoutBlock } from "@/lib/leave-expiry-api";
import { NEI_STATUTORY_WARNING, emptyNeiForm, neiBody, neiFormOf, neiFormState, neiOverrideOf } from "@/lib/non-employee-income";

describe("特休折現", () => {
  it("沒改＝用系統金額、不用原因；改了要原因；低於系統金額只提醒不擋；0 或空白（系統也沒數字）擋下", () => {
    expect(amountEdit(10500, "10500", "")).toEqual({ amount: 10500, changed: false, below: false, error: null });
    expect(amountEdit(10500, "", "")).toMatchObject({ amount: 10500, changed: false, error: null });
    expect(amountEdit(10500, "12000", "")).toMatchObject({ amount: 12000, changed: true, below: false, error: "改了金額，請寫原因" });
    expect(amountEdit(10500, "9000", "已先預付")).toEqual({ amount: 9000, changed: true, below: true, error: null });
    expect(amountEdit(10500, "0", "x").error).toContain("不用折現");
    expect(amountEdit(null, "", "").error).toBe("請填折現金額");
    expect(amountEdit(null, "8000", "依合約")).toEqual({ amount: 8000, changed: true, below: false, error: null });
  });

  it("系統算不出金額：可以手動改時不擋折現（自己填）；不能手動改時照舊擋；下一年度已填延期一律擋", () => {
    const item = { amount: null, wageNote: "還沒有薪資資料", blockedReason: null };
    expect(payoutBlock(item)).toBe("不能試算：還沒有薪資資料");
    expect(payoutBlock(item, true)).toBeNull();
    expect(payoutBlock({ ...item, blockedReason: "下一年度已經手動填了延期" }, true)).toContain("延期");
  });

  it("處理紀錄：改過的顯示系統數字、改後數字與原因；沒改過不顯示", () => {
    expect(overrideText({ action: "payout", amount: 9000, calculatedAmount: 10500, overrideReason: "已先預付" })).toBe("系統算 10,500 元 → 已改為 9,000 元（原因：已先預付）");
    expect(overrideText({ action: "payout", amount: 8000, calculatedAmount: null, overrideReason: "依合約" })).toContain("人工填 8,000 元");
    expect(overrideText({ action: "payout", amount: 10500, calculatedAmount: 10500, overrideReason: null })).toBeNull();
  });

  it("畫面：改低了會出現兩個數字、還原按鈕、原因欄與第 38 條提醒；沒改時都不出現", () => {
    const render = (amount: string) => renderToStaticMarkup(<AmountFields system={10500} amount={amount} reason="" onAmount={vi.fn()} onReason={vi.fn()} />);
    const low = render("9000");
    expect(low).toContain("系統算 10,500 元 → 改為 9,000 元");
    expect(low).toContain("還原成系統金額");
    expect(low).toContain("改金額的原因（必填）");
    expect(low).toContain(BELOW_STATUTORY_WARNING);
    const same = render("10500");
    expect(same).not.toContain("還原成系統金額");
    expect(same).not.toContain("改金額的原因");
    expect(same).not.toContain(BELOW_STATUTORY_WARNING);
    expect(render("12000")).not.toContain(BELOW_STATUTORY_WARNING);
    expect(renderToStaticMarkup(<AmountFields system={null} systemNote="還沒有薪資資料" amount="" reason="" onAmount={vi.fn()} onReason={vi.fn()} />)).toContain("系統算不出來（還沒有薪資資料）");
  });
});

describe("加班超額另計", () => {
  const row = { amount: 800.4, calculated_amount: 800.4, override_amount: null, override_reason: null };
  it("改成別的數字要原因；改回系統金額或清空＝還原（送 amount: null）", () => {
    expect(overtimeAmountEdit(row, "800.4", "")).toMatchObject({ dirty: false, manual: false, canSave: false });
    expect(overtimeAmountEdit(row, "1000", "")).toMatchObject({ dirty: true, manual: true, canSave: false });
    expect(overtimeAmountEdit(row, "1000", "老闆同意")).toEqual({ dirty: true, manual: true, canSave: true, patch: { amount: 1000, overrideReason: "老闆同意" } });
    const overridden = { amount: 1000, calculated_amount: 800.4, override_amount: 1000, override_reason: "老闆同意" };
    expect(overtimeAmountEdit(overridden, "1000", "老闆同意")).toMatchObject({ dirty: false, manual: true, canSave: false });
    expect(overtimeAmountEdit(overridden, "800.4", "老闆同意")).toMatchObject({ dirty: true, manual: false, canSave: true, patch: { amount: null } });
    expect(overtimeAmountEdit(overridden, "", "")).toMatchObject({ dirty: true, canSave: true, patch: { amount: null } });
    expect(overtimeAmountEdit(overridden, "1000", "改個說法")).toMatchObject({ dirty: true, canSave: true, patch: { amount: 1000, overrideReason: "改個說法" } });
  });
  it("系統算不出金額（缺薪資資料）：填金額也要原因", () => {
    const missing = { amount: null, calculated_amount: null, override_amount: null, override_reason: null };
    expect(overtimeAmountEdit(missing, "", "")).toMatchObject({ dirty: false, canSave: false });
    expect(overtimeAmountEdit(missing, "500", "")).toMatchObject({ manual: true, canSave: false });
    expect(overtimeAmountEdit(missing, "500", "依時薪估算").canSave).toBe(true);
  });
});

describe("非員工所得", () => {
  const form = (over = {}) => ({ ...emptyNeiForm(), payee: "講師甲", amount: "50000", ...over });
  it("預設帶系統算的（扣繳 10%、補充保費 2.11%，未達 20,000 不計）；沒改就不送覆寫", () => {
    expect(neiFormState(form())).toMatchObject({ systemTax: 5000, systemPremium: 1055, tax: 5000, premium: 1055, changed: false, error: null });
    expect(neiFormState(form({ amount: "19999" })).systemPremium).toBe(0);
    const body = neiBody(form(), false);
    expect(body).toMatchObject({ payeeName: "講師甲", amount: 50000, withholdRate: 0.1 });
    expect(Object.keys(body)).not.toContain("taxWithheld");
    expect(Object.keys(body)).not.toContain("overrideReason");
  });
  it("改了要原因；修改時沒手改的欄位送 null（還原成系統算的）", () => {
    expect(neiFormState(form({ tax: "4000" }))).toMatchObject({ tax: 4000, taxChanged: true, changed: true, error: "改了系統算的扣繳稅額或補充保費，請寫原因" });
    expect(neiFormState(form({ tax: "4000", reason: "依核定" })).error).toBeNull();
    expect(neiFormState(form({ tax: "5000" })).changed).toBe(false);
    expect(neiBody(form({ tax: "4000", reason: "依核定" }), true)).toMatchObject({ taxWithheld: 4000, supplementaryPremium: null, overrideReason: "依核定" });
    expect(neiBody(form(), true)).toMatchObject({ taxWithheld: null, supplementaryPremium: null, idNumber: null });
  });
  const saved: NonEmployeeIncome = { id: "x", payee_name: "講師甲", id_number: null, income_type: null, amount: "50000", tax_withheld: "4000", supplementary_premium: "1055", pay_date: "2026-11-20", note: null, created_at: "", calculated_tax_withheld: 5000, calculated_supplementary_premium: 1055, withhold_rate: 0.1, override_reason: "依核定" };
  it("帶入既有資料：手改過的欄位帶手改數字，其餘跟著系統走；清單標出改過的那一欄", () => {
    expect(neiFormOf(saved)).toMatchObject({ amount: "50000", withholdRate: "0.1", tax: "4000", premium: null, reason: "依核定" });
    expect(neiOverrideOf(saved)).toEqual({ tax: 5000, premium: null, reason: "依核定" });
    // 舊版 API（沒回系統數字）：不標示
    expect(neiOverrideOf({ ...saved, calculated_tax_withheld: undefined, calculated_supplementary_premium: undefined, override_reason: undefined })).toEqual({ tax: null, premium: null, reason: null });
  });
  it("畫面：改了才出現兩個數字、還原、原因欄與法定提醒；尚未啟用時沒有可改的欄位", () => {
    const render = (f: ReturnType<typeof form>, editable = true) => renderToStaticMarkup(<NeiFields form={f} onChange={vi.fn()} editable={editable} />);
    const plain = render(form());
    expect(plain).toContain("系統算 5,000，可以直接改");
    expect(plain).not.toContain(NEI_STATUTORY_WARNING);
    expect(plain).not.toContain("改數字的原因");
    const changed = render(form({ tax: "4000" }));
    expect(changed).toContain("系統算 5,000 → 改為 4,000");
    expect(changed).toContain("還原成系統數字");
    expect(changed).toContain("改數字的原因（必填）");
    expect(changed).toContain(NEI_STATUTORY_WARNING);
    const legacy = render(form(), false);
    expect(legacy).not.toContain("可以直接改");
    expect(legacy).toContain("系統會算：扣繳稅額 5,000、補充保費 1,055");
  });
});
