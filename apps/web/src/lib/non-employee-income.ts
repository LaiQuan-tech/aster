import { otherIncomeSupplementaryPremium } from "@hr/rules";
import type { NonEmployeeIncome, NonEmployeeIncomeBody } from "./admin-api";

/**
 * 非員工所得表單（新增與修改共用）：扣繳稅額、補充保費預設帶系統算的，人資可以改。
 * 算法與 API（services/non-employee-income.ts）相同：扣繳＝金額 × 扣繳率（四捨五入）；補充保費＝單筆達 20,000 才計。
 * 這裡只是讓畫面先看到數字，存檔時 API 會自己再算一次系統數字。
 */
export const NEI_STATUTORY_WARNING = "扣繳稅額和補充保費是依法要扣的金額，你改的數字和系統算的不一樣，申報會照你填的，請確認";

export interface NeiForm {
  payee: string;
  idNumber: string;
  incomeType: string;
  amount: string;
  withholdRate: string;
  payDate: string;
  note: string;
  /** null＝沒手動填，跟著系統算的走；字串＝人資填的。 */
  tax: string | null;
  premium: string | null;
  reason: string;
}

export const emptyNeiForm = (): NeiForm => ({ payee: "", idNumber: "", incomeType: "", amount: "", withholdRate: "0.1", payDate: "", note: "", tax: null, premium: null, reason: "" });

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** 把一筆既有資料放進表單：手改過的那一欄帶手改的數字，沒改過的留 null（跟著系統走）。 */
export function neiFormOf(row: NonEmployeeIncome): NeiForm {
  const sysTax = row.calculated_tax_withheld ?? num(row.tax_withheld);
  const sysPremium = row.calculated_supplementary_premium ?? num(row.supplementary_premium);
  const amount = num(row.amount);
  const rate = row.withhold_rate ?? (amount > 0 ? Math.round((sysTax / amount) * 10_000) / 10_000 : 0);
  return {
    payee: row.payee_name,
    idNumber: row.id_number ?? "",
    incomeType: row.income_type ?? "",
    amount: String(amount),
    withholdRate: String(rate),
    payDate: row.pay_date ?? "",
    note: row.note ?? "",
    tax: num(row.tax_withheld) !== sysTax ? String(num(row.tax_withheld)) : null,
    premium: num(row.supplementary_premium) !== sysPremium ? String(num(row.supplementary_premium)) : null,
    reason: row.override_reason ?? "",
  };
}

export interface NeiFormState {
  /** 系統算的兩個數字。 */
  systemTax: number;
  systemPremium: number;
  /** 最終會存的兩個數字。 */
  tax: number;
  premium: number;
  taxChanged: boolean;
  premiumChanged: boolean;
  /** 有任何一個和系統不同 → 要寫原因、顯示提醒。 */
  changed: boolean;
  /** 不能送出的原因；null＝可以送。 */
  error: string | null;
}

export function neiFormState(form: NeiForm): NeiFormState {
  const amount = num(form.amount);
  const systemTax = Math.round(amount * num(form.withholdRate));
  const systemPremium = otherIncomeSupplementaryPremium(amount);
  const typed = (v: string | null) => (v === null || v.trim() === "" ? null : Number(v));
  const tax = typed(form.tax) ?? systemTax;
  const premium = typed(form.premium) ?? systemPremium;
  const taxChanged = tax !== systemTax;
  const premiumChanged = premium !== systemPremium;
  const changed = taxChanged || premiumChanged;
  const rate = Number(form.withholdRate);
  const error = !form.payee.trim()
    ? "請填受款人"
    : form.amount.trim() === ""
      ? "請填金額"
      : !(rate >= 0 && rate <= 1)
        ? "扣繳率請填 0 到 1 之間的小數（例如 10% 填 0.1）"
        : !(tax >= 0) || !(premium >= 0)
          ? "扣繳稅額和補充保費不能是負數"
          : changed && !form.reason.trim()
            ? "改了系統算的扣繳稅額或補充保費，請寫原因"
            : null;
  return { systemTax, systemPremium, tax, premium, taxChanged, premiumChanged, changed, error };
}

/** 送給 API 的內容。`editing`＝修改既有資料（沒手改的欄位送 null＝還原成系統算的）。 */
export function neiBody(form: NeiForm, editing: boolean): NonEmployeeIncomeBody {
  const state = neiFormState(form);
  const opt = (v: string) => (v.trim() ? v.trim() : editing ? null : undefined);
  return {
    payeeName: form.payee.trim(),
    idNumber: opt(form.idNumber),
    incomeType: opt(form.incomeType),
    amount: num(form.amount),
    withholdRate: num(form.withholdRate),
    payDate: opt(form.payDate),
    note: opt(form.note),
    ...(state.taxChanged ? { taxWithheld: state.tax } : editing ? { taxWithheld: null } : {}),
    ...(state.premiumChanged ? { supplementaryPremium: state.premium } : editing ? { supplementaryPremium: null } : {}),
    ...(state.changed ? { overrideReason: form.reason.trim() } : {}),
  };
}

/** 清單用：這一列的扣繳／補充保費有沒有被改過，改過就回「系統算 X」。 */
export function neiOverrideOf(row: NonEmployeeIncome): { tax: number | null; premium: number | null; reason: string | null } {
  const tax = row.calculated_tax_withheld;
  const premium = row.calculated_supplementary_premium;
  return {
    tax: tax !== undefined && tax !== num(row.tax_withheld) ? tax : null,
    premium: premium !== undefined && premium !== num(row.supplementary_premium) ? premium : null,
    reason: row.override_reason ?? null,
  };
}
