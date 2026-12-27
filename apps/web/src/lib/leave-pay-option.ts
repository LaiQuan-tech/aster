/**
 * 假別的「給薪」選項（純函式；2026-12-27）：全薪／半薪／無薪／自訂比例，取代原本「支薪」勾選＋「扣薪比例」兩個欄位。
 *
 * 計薪只看有效扣薪比例：deduct_rate 有值用它（夾在 0～1），否則支薪 0、不支薪 1（與 API settlement.leaveDeductRate 同規則）。
 * 編輯既有假別時，選項算出來的比例跟原本相同就不送這兩個欄位，資料庫的值不會被改寫。
 */
export type PayOption = "full" | "half" | "none" | "custom";

export const PAY_OPTIONS: ReadonlyArray<{ value: PayOption; label: string }> = [
  { value: "full", label: "全薪" },
  { value: "half", label: "半薪" },
  { value: "none", label: "無薪" },
  { value: "custom", label: "自訂比例" },
];

export interface LeavePayFields {
  paid: boolean;
  /** PostgREST 對 numeric 回字串；null＝依 paid 推算。 */
  deduct_rate: string | number | null;
}

export interface PayChoice {
  option: PayOption;
  /** 自訂時的扣薪百分比（0～100，畫面字串）。 */
  deductPct: string;
}

export function effectiveDeductRate(t: LeavePayFields): number {
  if (t.deduct_rate !== null && t.deduct_rate !== undefined && t.deduct_rate !== "") {
    const n = Number(t.deduct_rate);
    if (Number.isFinite(n)) return Math.min(1, Math.max(0, n));
  }
  return t.paid ? 0 : 1;
}

const pctText = (rate: number) => String(Math.round(rate * 100));

export function payChoiceOf(t: LeavePayFields): PayChoice {
  const rate = effectiveDeductRate(t);
  const option: PayOption = rate === 0 ? "full" : rate === 0.5 ? "half" : rate === 1 ? "none" : "custom";
  return { option, deductPct: option === "custom" ? pctText(rate) : "" };
}

/** 選項 → 扣薪比例；自訂沒填或超出範圍 → 丟出說明。 */
export function deductRateOf(choice: PayChoice): number {
  if (choice.option === "full") return 0;
  if (choice.option === "half") return 0.5;
  if (choice.option === "none") return 1;
  const pct = Number(choice.deductPct);
  if (choice.deductPct.trim() === "" || !Number.isInteger(pct) || pct < 0 || pct > 100) throw new Error("自訂比例請填 0～100 的整數（扣薪百分之幾）");
  return pct / 100; // 資料庫欄位是 numeric(3,2)，只存得下整數百分比
}

/** 選項 → API 欄位。給了 existing 且比例沒變 → 空物件（不改寫既有值）。 */
export function payFieldsOf(choice: PayChoice, existing?: LeavePayFields): { paid?: boolean; deductRate?: number } {
  const rate = deductRateOf(choice);
  if (existing) {
    const before = payChoiceOf(existing);
    if (before.option === choice.option && (choice.option !== "custom" || before.deductPct === choice.deductPct.trim())) return {};
  }
  return { paid: rate < 1, deductRate: rate };
}

/** 列表標籤：全薪／半薪／無薪／扣薪 30%。 */
export function payLabel(t: LeavePayFields): string {
  const { option, deductPct } = payChoiceOf(t);
  return option === "custom" ? `扣薪 ${deductPct}%` : PAY_OPTIONS.find((o) => o.value === option)!.label;
}
