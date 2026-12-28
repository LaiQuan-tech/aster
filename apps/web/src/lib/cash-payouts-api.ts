/**
 * 現金給付（不進薪資單的兩筆帳）的 API client：
 *   • 三節／節慶獎金 `festival_bonuses`（M6，API 由 WP7 實作）
 *   • 加班超額另計 `overtime_settlements`（M1，**API 由 WP1 實作**，這裡照 §3.2 的
 *     端點契約寫；WP1 若調整回應形狀，只要改這個檔的型別即可，頁面不動）
 * 另外補上薪資條寄送（M3）的兩支端點。`payslips.sent_at/sent_to` 現在已經在
 * `lib/admin-api.ts` 的 `Payslip`／`lib/ess-api.ts` 的 `MyPayslip` 上（WP10 補齊），
 * 這裡的 `PayslipSendFields` 只留成對它的引用，供既有呼叫端沿用。
 *
 * 新 feature 一律另開 `lib/<feature>-api.ts`（§3.4 檔案互斥原則），不擠 admin-api.ts。
 */
import { apiFetch } from "./api-client";
import { formatMoney } from "@/lib/money";
import { TAIPEI_TZ, todayKey as essTodayKey } from "./ess-format";
import type { Payslip } from "./admin-api";

/* ── 薪資條寄送（M3）────────────────────────────────────────────────── */

/**
 * `payslips` 在 migration 0050 之後多出來的兩欄（遷移前 API 不回，故全 optional）。
 * 型別本體已在 `Payslip` 上，這裡只做引用，不再各自維護一份。
 */
export type PayslipSendFields = Pick<Payslip, "sent_at" | "sent_to">;

export interface SendPayslipResult {
  id: string;
  sentAt: string;
  sentTo: string;
}

export interface SendBatchSkipped {
  id: string;
  employeeId: string;
  /** `not_finalized`｜`no_recipient`｜`send_failed`｜`already_sent`。 */
  reason: string;
  message?: string;
}

export interface SendBatchResult {
  period: string;
  sent: number;
  sentIds: string[];
  skipped: SendBatchSkipped[];
}

/** 單張寄送。409：`not_finalized`／`mail_not_configured`／`no_recipient`。 */
export function sendPayslip(id: string) {
  return apiFetch<SendPayslipResult>(`/payslips/${id}/send`, { method: "POST" });
}

/** 整個期別批次寄送（只寄已定案的；其餘列在 skipped）。onlyUnsent＝已寄過最新內容的不重寄。 */
export function sendPayslipsBatch(period: string, onlyUnsent = false) {
  return apiFetch<SendBatchResult>(`/payslips/send-batch`, {
    method: "POST",
    body: JSON.stringify(onlyUnsent ? { period, onlyUnsent } : { period }),
  });
}

/* ── 三節／節慶獎金（M6）────────────────────────────────────────────── */

export const FESTIVALS = ["lunar_new_year", "dragon_boat", "mid_autumn", "other"] as const;
export type Festival = (typeof FESTIVALS)[number];

export const FESTIVAL_LABEL: Record<Festival, string> = {
  lunar_new_year: "春節",
  dragon_boat: "端午",
  mid_autumn: "中秋",
  other: "其他",
};

export type FestivalBasis = "half_month" | "last_year";

export interface FestivalBonus {
  id: string;
  employee_id: string;
  festival: string;
  year: number;
  reference_date: string | null;
  /** 建議金額（API 已把 numeric 轉成 number）。 */
  suggested_amount: number | null;
  prorate_months: number | null;
  final_amount: number | null;
  /** 去年同一個節日的實發金額；null＝去年沒有紀錄（多半是還沒到職）。 */
  last_year_amount?: number | null;
  /** `draft`｜`paid`。 */
  status: string;
  paid_on: string | null;
  note: string | null;
  employee_name: string | null;
  emp_no: string | null;
  hire_date: string | null;
  /** 今天已離職或停用：發放時預設不發，要勾選才發。舊 API 沒有。 */
  employee_inactive?: boolean;
}

export interface NamedEmployee {
  employeeId: string;
  name: string;
}

export interface PrepareFestivalResult {
  created: number;
  updated: number;
  skipped: Array<{ employeeId: string; reason: string }>;
  bonuses: FestivalBonus[];
}

export function getFestivalBonuses(festival: Festival, year: number) {
  return apiFetch<{ bonuses: FestivalBonus[]; /** 能不能按發放（老闆／平台管理員；沒設定老闆時 HR）。 */ canPay?: boolean }>(`/festival-bonuses?festival=${festival}&year=${year}`);
}

/**
 * 某一年全部節別的獎金列：一次抓整年（API 的 festival 可省略），順序同「照 FESTIVALS 逐節各抓一次再接起來」——
 * 每一節內維持 API 的排序；不在 FESTIVALS 的節別照舊不列。
 */
export async function getFestivalBonusesOfYear(year: number): Promise<{ bonuses: FestivalBonus[] }> {
  const { bonuses } = await apiFetch<{ bonuses: FestivalBonus[] }>(`/festival-bonuses?year=${year}`);
  return { bonuses: FESTIVALS.flatMap((f) => bonuses.filter((b) => b.festival === f)) };
}

/** 產生／重算該節該年的草稿（已發放的列會被跳過並列在 skipped）。 */
export function prepareFestivalBonuses(body: {
  festival: Festival;
  year: number;
  referenceDate: string;
  baseAmount?: number;
  /** 建議值基準：半個月本薪（後端預設）或去年同節。 */
  basis?: FestivalBasis;
}) {
  return apiFetch<PrepareFestivalResult>(`/festival-bonuses/prepare`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** 老闆逐人加減（只有 draft 可改；已發放 → 409 already_paid）。 */
export function patchFestivalBonus(id: string, body: { finalAmount?: number | null; note?: string | null }) {
  return apiFetch<{ bonus: FestivalBonus }>(`/festival-bonuses/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/** 一次發放該節草稿並凍結（全成全敗；老闆／平台管理員才能按）。 */
export function payFestivalBonuses(body: {
  festival: Festival;
  year: number;
  paidOn: string;
  /** 已離職／停用但仍要發的員工 id。 */
  includeInactive?: string[];
  /** 金額空白或 0 的人先跳過、只發其他人。 */
  skipEmpty?: boolean;
}) {
  return apiFetch<{
    paid: number;
    paidOn: string;
    skippedInactive?: NamedEmployee[];
    skippedEmpty?: NamedEmployee[];
    bonuses: FestivalBonus[];
  }>(`/festival-bonuses/pay`, { method: "POST", body: JSON.stringify(body) });
}

export function festivalBonusExportPath(festival: Festival, year: number): string {
  return `/festival-bonuses/export.xlsx?festival=${festival}&year=${year}`;
}

/* ── 加班超額另計（M1；API 由 WP1 實作）──────────────────────────────── */

export const OT_CHANNELS = ["cash", "comp_time", "payroll"] as const;
export type OvertimeChannel = (typeof OT_CHANNELS)[number];

export const OT_CHANNEL_LABEL: Record<OvertimeChannel, string> = {
  cash: "現金",
  comp_time: "補休",
  payroll: "併入薪資",
};

export const OT_SOURCE_LABEL: Record<string, string> = {
  beyond_cap: "月表自動",
  manual: "手動補登",
};

export interface OvertimeSettlement {
  id: string;
  employee_id: string;
  period: string;
  /** `beyond_cap`（月表核准自動產生）｜`manual`。 */
  source: string;
  minutes: number;
  amount: number | null;
  channel: string;
  /** `draft`｜`paid`。 */
  status: string;
  paid_on: string | null;
  note: string | null;
  /** 系統算的金額（月表自動產生的列才有）。舊版 API 不回＝undefined。 */
  calculated_amount?: number | null;
  /** 人資手改的金額；null＝沒改，照系統金額。 */
  override_amount?: number | null;
  override_reason?: string | null;
  overridden_at?: string | null;
  /** WP1 的列表端點一併帶出姓名／工號（沒帶時頁面退回顯示 id 前 8 碼）。 */
  employee_name?: string | null;
  emp_no?: string | null;
}

export function getOvertimeSettlements(params: { period?: string; status?: string; employeeId?: string } = {}) {
  const qs = new URLSearchParams();
  if (params.period) qs.set("period", params.period);
  if (params.status) qs.set("status", params.status);
  if (params.employeeId) qs.set("employeeId", params.employeeId);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiFetch<{ settlements: OvertimeSettlement[]; overrideEnabled?: boolean }>(`/overtime-settlements${suffix}`);
}

/**
 * 月表自動產生的列，金額輸入框現在的狀態（系統金額與手改金額分開存之後才用得到）。
 *   input＝輸入框的字（空白＝沒填）。
 *   dirty      和已存的金額不同，還沒存
 *   manual     填的數字和系統金額不同＝手改 → 要寫原因
 *   canSave    可以按儲存
 *   patch      要送給 API 的內容（回到系統金額就送 amount: null＝還原）
 */
export function overtimeAmountEdit(
  row: Pick<OvertimeSettlement, "amount" | "calculated_amount" | "override_amount" | "override_reason">,
  input: string,
  reason: string,
): { dirty: boolean; manual: boolean; canSave: boolean; patch: { amount: number | null; overrideReason?: string } } {
  const system = row.calculated_amount ?? null;
  const next = input.trim() === "" ? null : Number(input);
  const valid = next === null || (Number.isFinite(next) && next >= 0);
  const manual = valid && next !== null && next !== system;
  const reasonChanged = manual && reason.trim() !== (row.override_reason ?? "");
  const dirty = next !== row.amount || (row.override_amount != null && reasonChanged);
  return {
    dirty,
    manual,
    canSave: valid && dirty && (!manual || reason.trim() !== ""),
    patch: manual ? { amount: next, overrideReason: reason.trim() } : { amount: null },
  };
}

/** 只有 draft 可改（金額／通道／備註）。月表自動產生的列改金額要附 overrideReason；amount: null＝還原成系統金額。 */
export function patchOvertimeSettlement(
  id: string,
  body: { amount?: number | null; overrideReason?: string; channel?: OvertimeChannel; minutes?: number; note?: string | null },
) {
  return apiFetch<{ settlement: OvertimeSettlement }>(`/overtime-settlements/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/** 標記已付款（付款後整列凍結）。 */
export function payOvertimeSettlement(
  id: string,
  body: { paidOn: string; channel?: OvertimeChannel; amount?: number | null },
) {
  return apiFetch<{ settlement: OvertimeSettlement }>(`/overtime-settlements/${id}/pay`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** HR 手動補一筆（不受「每人每月一列」限制）。 */
export function createOvertimeSettlement(body: {
  employeeId: string;
  period: string;
  minutes: number;
  amount?: number | null;
  channel?: OvertimeChannel;
  note?: string | null;
}) {
  return apiFetch<{ settlement: OvertimeSettlement }>(`/overtime-settlements`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function overtimeSettlementExportPath(period?: string): string {
  return `/overtime-settlements/export.xlsx${period ? `?period=${period}` : ""}`;
}

/* ── 共用小工具 ────────────────────────────────────────────────────── */

export function money(value: number | null | undefined): string {
  return formatMoney(value);
}

/** 分鐘 → 「X 小時 Y 分」。 */
export function minutesLabel(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return "—";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} 分`;
  return m === 0 ? `${h} 小時` : `${h} 小時 ${m} 分`;
}

/** 今天（台北）'YYYY-MM-DD'。 */
export const todayKey = (): string => essTodayKey(TAIPEI_TZ);
