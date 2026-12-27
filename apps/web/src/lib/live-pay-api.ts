/**
 * 即時薪資（月結發薪頁「即時薪資」欄，2026-12-27）的 client＋純函式。
 *
 * 對應後端 GET /payroll-periods/:period/live-pay（apps/api/src/routes/payroll-live.ts；形狀手抄自
 * services/live-pay.ts——web 與 api 是各自的 build 邊界）。後端用正式結算的同一支引擎、同一份輸入，**只算不存**。
 * 只有人資看得到（後端 requireHrAdmin）；員工端沒有這支的任何入口。
 *
 * 純函式（儲存格文字、說明句）有單元測試：__tests__/live-pay.test.ts。
 */
import { apiFetch } from "./api-client";
import type { PayslipBreakdown } from "./admin-api";

export type LivePayState = "current" | "past" | "future";
export type LivePayStatus = "ok" | "no_salary" | "wage_missing";
export type LivePayMethod = "monthly" | "by_attendance_days" | "hourly";

export interface LivePayItem {
  key: string;
  label: string;
  /** 即時算的金額。 */
  live: number;
  /** 薪資單上的金額；沒有薪資單（或舊薪資單沒有這一項）＝null。 */
  payslip: number | null;
  differs: boolean;
}

export interface LivePayEmployee {
  employeeId: string;
  status: LivePayStatus;
  method?: LivePayMethod;
  net?: number;
  gross?: number;
  totalDeductions?: number;
  items?: LivePayItem[];
  breakdown?: PayslipBreakdown;
  dataThrough?: string | null;
  futureDays?: number;
  fromApprovedSheet?: boolean;
  payslip?: { id: string; status: string; net: number | null; matches: boolean; differences: LivePayItem[] } | null;
}

export interface LivePayResponse {
  period: string;
  state: LivePayState;
  asOf: string | null;
  computedAt: string;
  employees: LivePayEmployee[];
}

export function getLivePay(period: string) {
  return apiFetch<LivePayResponse>(`/payroll-periods/${encodeURIComponent(period)}/live-pay`);
}

/* ------------------------------------------------------------- 文字 --- */

/** 'YYYY-MM-DD' →「12/27」。 */
export function shortDate(date: string | null | undefined): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(date ?? "");
  return m ? `${Number(m[1])}/${Number(m[2])}` : "";
}

/** 畫面讀取狀態：loading＝還在算；error＝沒讀到；ready＝有結果。 */
export type LivePayLoad = { phase: "loading" } | { phase: "error"; message: string } | { phase: "ready"; data: LivePayResponse };

export type LivePayCellTone = "ok" | "warn" | "muted";

export interface LivePayCellView {
  /** 主要文字：金額，或「還沒有薪資資料」等。 */
  text: string;
  /** 第二行小字：算到哪一天、和薪資單同不同。 */
  sub: string | null;
  tone: LivePayCellTone;
  /** 和薪資單不一致。 */
  mismatch: boolean;
}

/**
 * 員工清單「即時薪資」那一格要顯示什麼。純函式。
 * 沒有薪資資料的人顯示「還沒有薪資資料」，不是 0；未來月份不顯示金額。
 */
export function livePayCell(load: LivePayLoad, employee: LivePayEmployee | undefined, money: (v: number) => string): LivePayCellView {
  if (load.phase === "loading") return { text: "計算中…", sub: null, tone: "muted", mismatch: false };
  if (load.phase === "error") return { text: "沒有讀到", sub: "請重新整理", tone: "muted", mismatch: false };
  const { state, asOf } = load.data;
  if (state === "future") return { text: "—", sub: "這個月還沒到", tone: "muted", mismatch: false };
  if (!employee || employee.status === "no_salary") return { text: "還沒有薪資資料", sub: null, tone: "muted", mismatch: false };
  if (employee.status === "wage_missing") return { text: "薪資設定不完整", sub: "算不出來", tone: "warn", mismatch: false };
  const through = state === "current" ? `算到 ${shortDate(asOf)}` : "整個月";
  const slip = employee.payslip;
  if (slip && !slip.matches) return { text: money(employee.net ?? 0), sub: `${through} · 和薪資單不同`, tone: "warn", mismatch: true };
  return { text: money(employee.net ?? 0), sub: slip ? `${through} · 和薪資單相同` : through, tone: "ok", mismatch: false };
}

/**
 * 這個金額涵蓋到哪裡的白話說明（明細最上面那幾句）。純函式。
 * 月薪制的本薪、勞健保、勞退在引擎裡是整月的固定金額，不按天折算——要講清楚，免得人資以為是做幾天算幾天。
 */
export function livePayNotes(employee: LivePayEmployee, state: LivePayState, asOf: string | null): string[] {
  const day = shortDate(asOf);
  const notes: string[] = [];
  if (state === "past") {
    notes.push("這個月已經過完，這是用整個月的出勤算出來的金額。");
  } else if (employee.method === "hourly") {
    notes.push(`時薪制：本薪只算到 ${day} 為止已經打卡的工時，之後每上一天班會再增加；勞健保是整個月的金額。`);
  } else if (employee.method === "by_attendance_days") {
    notes.push(`日薪制：本薪只算到 ${day} 為止有出勤的天數，之後每上一天班會再增加；勞健保是整個月的金額。`);
  } else {
    notes.push(`本薪、勞健保、勞退是整個月的金額，不按天數折算；加班費和請假、遲到扣款算到 ${day}。`);
  }
  if (employee.fromApprovedSheet) notes.push("出勤月表已經核准，出勤照核准時的內容計算。");
  else if (employee.dataThrough) notes.push(`最後一筆出勤資料是 ${shortDate(employee.dataThrough)}。`);
  else notes.push("這個月還沒有出勤資料。");
  if (state === "current" && (employee.futureDays ?? 0) > 0) {
    notes.push(`另有 ${employee.futureDays} 天是 ${day} 之後、已經登記的請假或出勤，也算在裡面（現在執行薪資同樣會算進去）。`);
  }
  return notes;
}

const SLIP_STATUS_LABEL: Record<string, string> = { draft: "草稿", finalized: "已定案" };

/** 和薪資單對照的那一句。沒有薪資單＝null。純函式。 */
export function livePayCompareText(employee: LivePayEmployee): { text: string; mismatch: boolean } | null {
  const slip = employee.payslip;
  if (!slip) return null;
  const kind = SLIP_STATUS_LABEL[slip.status] ?? "薪資單";
  if (slip.matches) return { text: `和這個月的薪資單（${kind}）每一項都相同。`, mismatch: false };
  const names = slip.differences.map((d) => d.label).join("、");
  const hint = slip.status === "finalized" ? "薪資單定案之後資料又有變動，請確認要不要用加減項更正。" : "薪資單產生之後資料又有變動，重新執行薪資就會更新。";
  return { text: `和這個月的薪資單（${kind}）有 ${slip.differences.length} 項不同：${names}。${hint}`, mismatch: true };
}
