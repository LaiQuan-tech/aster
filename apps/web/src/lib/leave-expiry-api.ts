import { apiFetch } from "./api-client";
import { formatLeaveDuration } from "./leave-duration";

/** 特休到期與未休折現（API：routes/leave-expiry.ts；只給 HR）。 */
export type ExpiryAction = "payout" | "defer" | "dismiss";

export interface ExpiryItem {
  balanceId: string;
  employeeId: string;
  empNo: string | null;
  name: string;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  reason: "year_end" | "termination";
  expired: boolean;
  daysLeft: number;
  remainingHours: number;
  deferredHours: number;
  dailyWage: number | null;
  amount: number | null;
  wageNote: string;
  pendingRequests: number;
  suggestedPeriod: string;
  canDefer: boolean;
  blockedReason: string | null;
}

export interface SettledItem {
  id: string;
  employeeId: string;
  empNo: string | null;
  name: string;
  periodStart: string;
  periodEnd: string;
  action: ExpiryAction;
  hours: number;
  amount: number | null;
  /** 系統試算的折現金額；null＝當時沒有薪資資料，金額是人工填的。 */
  calculatedAmount?: number | null;
  /** 人工改金額的原因；null＝沒改過。 */
  overrideReason?: string | null;
  /** 折現金額低於系統試算（提醒用）。 */
  belowCalculated?: boolean;
  /** 可以在這裡再改折現金額。 */
  canEditAmount?: boolean;
  payrollPeriod: string | null;
  note: string | null;
  createdAt: string;
  changed: boolean;
}

export interface LeaveExpiry {
  today: string;
  dailyRegularHours: number;
  /** 可以手動改折現金額（資料庫更新 0212 已套用）；舊版 API 不回這個欄位＝不行。 */
  amountEditable?: boolean;
  items: ExpiryItem[];
  settled: SettledItem[];
}

export const getLeaveExpiry = () => apiFetch<LeaveExpiry>("/leave-expiry");

export const settleLeaveExpiry = (
  item: ExpiryItem,
  body: { action: ExpiryAction; payrollPeriod?: string; note?: string; overrideAmount?: number; overrideReason?: string },
) =>
  apiFetch<{ id: string; warnings: string[]; payslipStale: boolean }>(`/leave-expiry/${item.balanceId}`, {
    method: "POST",
    body: JSON.stringify({ ...body, expectedHours: item.remainingHours, expectedAmount: item.amount }),
  });

/** 處理後再改折現金額；amount＝null＝還原成系統試算的金額。 */
export const amendLeaveSettlement = (id: string, body: { amount: number | null; reason?: string }) =>
  apiFetch<{ id: string; amount: number; calculatedAmount: number | null; warnings: string[] }>(`/leave-expiry/settlements/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });

export const BELOW_STATUTORY_WARNING = "低於系統依勞基法第 38 條算出的金額，請確認";

/**
 * 金額輸入框的狀態（折現當下與事後改金額共用）。
 *   system＝系統試算（null＝算不出來）；input＝輸入框的字（空白＝沒填）。
 *   changed  和系統數字不同 → 要寫原因
 *   below    比系統數字低 → 顯示提醒（不擋）
 *   error    不能送出的原因；null＝可以送
 */
export function amountEdit(system: number | null, input: string, reason: string): { amount: number | null; changed: boolean; below: boolean; error: string | null } {
  const amount = input.trim() === "" ? null : Number(input);
  const valid = amount !== null && Number.isFinite(amount) && amount > 0;
  const changed = valid && amount !== system;
  const error =
    amount === null
      ? system === null
        ? "請填折現金額"
        : null
      : !valid
        ? "金額要大於 0；不發請選「不用折現」"
        : changed && !reason.trim()
          ? "改了金額，請寫原因"
          : null;
  return { amount: valid ? amount : amount === null ? system : null, changed, below: changed && system !== null && amount! < system, error };
}

export const undoLeaveSettlement = (id: string) => apiFetch<void>(`/leave-expiry/settlements/${id}`, { method: "DELETE" });

/** 到期欄：「12/31 到期，剩 4 天」「10/31 到期，已過 57 天」「離職」。 */
export function dueText(item: Pick<ExpiryItem, "reason" | "daysLeft" | "expired">): string {
  const verb = item.reason === "termination" ? "離職" : "到期";
  if (item.expired) return `已${verb} ${-item.daysLeft} 天`;
  return item.daysLeft === 0 ? `今天${verb}` : `${item.daysLeft} 天後${verb}`;
}

/** 不能折現的原因；null＝可以。系統算不出金額時，可以手動改金額（editable）就讓人資自己填。 */
export function payoutBlock(item: Pick<ExpiryItem, "amount" | "wageNote" | "blockedReason">, editable = false): string | null {
  return item.blockedReason ?? (item.amount === null && !editable ? `不能試算：${item.wageNote}` : null);
}

/** 處理紀錄裡的金額說明：「系統算 10,500 元 → 已改為 9,000 元（原因：…）」；沒改過回 null。 */
export function overrideText(s: Pick<SettledItem, "action" | "amount" | "calculatedAmount" | "overrideReason">): string | null {
  if (s.action !== "payout" || !s.overrideReason) return null;
  const fmt = (n: number) => n.toLocaleString("zh-TW");
  const from = s.calculatedAmount == null ? "系統沒有算出金額（沒有薪資資料）" : `系統算 ${fmt(s.calculatedAmount)} 元`;
  return `${from} → ${s.calculatedAmount == null ? "人工填" : "已改為"} ${fmt(s.amount ?? 0)} 元（原因：${s.overrideReason}）`;
}

export function settledText(s: SettledItem, hoursPerDay: number): string {
  const time = formatLeaveDuration(s.hours, hoursPerDay);
  if (s.action === "payout") return `折現 ${time}，${(s.amount ?? 0).toLocaleString("zh-TW")} 元，放進 ${s.payrollPeriod} 薪資`;
  if (s.action === "defer") return `${time} 延到下一年度`;
  return `${time} 不用折現`;
}
