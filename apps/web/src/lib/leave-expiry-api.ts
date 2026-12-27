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
  payrollPeriod: string | null;
  note: string | null;
  createdAt: string;
  changed: boolean;
}

export interface LeaveExpiry {
  today: string;
  dailyRegularHours: number;
  items: ExpiryItem[];
  settled: SettledItem[];
}

export const getLeaveExpiry = () => apiFetch<LeaveExpiry>("/leave-expiry");

export const settleLeaveExpiry = (item: ExpiryItem, body: { action: ExpiryAction; payrollPeriod?: string; note?: string }) =>
  apiFetch<{ id: string; warnings: string[]; payslipStale: boolean }>(`/leave-expiry/${item.balanceId}`, {
    method: "POST",
    body: JSON.stringify({ ...body, expectedHours: item.remainingHours, expectedAmount: item.amount }),
  });

export const undoLeaveSettlement = (id: string) => apiFetch<void>(`/leave-expiry/settlements/${id}`, { method: "DELETE" });

/** 到期欄：「12/31 到期，剩 4 天」「10/31 到期，已過 57 天」「離職」。 */
export function dueText(item: Pick<ExpiryItem, "reason" | "daysLeft" | "expired">): string {
  const verb = item.reason === "termination" ? "離職" : "到期";
  if (item.expired) return `已${verb} ${-item.daysLeft} 天`;
  return item.daysLeft === 0 ? `今天${verb}` : `${item.daysLeft} 天後${verb}`;
}

/** 不能折現的原因；null＝可以。 */
export function payoutBlock(item: Pick<ExpiryItem, "amount" | "wageNote" | "blockedReason">): string | null {
  return item.blockedReason ?? (item.amount === null ? `不能試算：${item.wageNote}` : null);
}

export function settledText(s: SettledItem, hoursPerDay: number): string {
  const time = formatLeaveDuration(s.hours, hoursPerDay);
  if (s.action === "payout") return `折現 ${time}，${(s.amount ?? 0).toLocaleString("zh-TW")} 元，放進 ${s.payrollPeriod} 薪資`;
  if (s.action === "defer") return `${time} 延到下一年度`;
  return `${time} 不用折現`;
}
