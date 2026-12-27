/**
 * 簽核卡片／後台簽核表格的「剩餘假」摘要文字（2026-11-09）。
 *
 * 資料來自 API 在 GET /requests/pending-approvals、GET /requests（HR）請假列附的 `leaveBalance`
 * （apps/api/src/services/leave-balance-summary.ts）：判斷與送單／核准擋額度同一套。
 *   • 有額度 →「剩餘 X 小時（約 Y）· 簽核中 Z 小時」；本單（＋其他簽核中）核准後超過剩餘 → 紅字提醒。
 *   • 無額度 →「本年度已請 X 小時（約 Y）」。
 */
import { formatLeaveDuration, formatLeaveRemaining } from "./leave-duration";
import type { StatutoryCapKind } from "./statutory-leave-cap";

/** 法定額度資訊（API source='statutory'；事假／家庭照顧假／育嬰假／婚假沒有 HR 額度時）。只提示不擋。 */
export interface StatutoryCapInfo {
  kind: StatutoryCapKind;
  capHours: number;
  label: string;
  /** 事假：已請裡屬家庭照顧假（併入）的時數。 */
  familyCareHours?: number;
}

/** 育嬰假非整日的標示（既有資料不改，供 HR 人工更正）。 */
export const UNIT_NON_COMPLIANT_TEXT = "要確認：請假單位應以日計";

/** 「（含家庭照顧假 8 小時）」；沒有 → 空字串。 */
function familyCareNote(info: StatutoryCapInfo | undefined): string {
  const h = round2(num(info?.familyCareHours));
  return h > 0 ? `（含家庭照顧假 ${h} 小時）` : "";
}

export interface LeaveBalanceSummary {
  capped: boolean;
  source: "balance" | "comp" | "statutory" | null;
  remainingHours: number | null;
  pendingHours: number;
  usedHours: number;
  hoursPerDay: number;
  /** 病假：生理假超過全年 3 日併入的時數（已含在已請／剩餘裡）；沒有＝缺席。API 只在本單為生理假時回。 */
  menstrualMergedHours?: number;
  /** 病假：簽核中裡屬「簽核中生理假（含本單）核准後預估併入」的時數；API 只在本單為生理假時回。 */
  menstrualPendingMergeHours?: number;
  /** 本單（生理假）核准後預估併入病假的時數。 */
  estimatedSickMergeHours?: number;
  statutory?: StatutoryCapInfo;
  /** 本單是育嬰假且不是整日。 */
  unitNonCompliant?: boolean;
}

/** 「核准後約有 8 小時併入病假」；不會併入 → 空字串。 */
export function estimatedSickMergeNote(hours: number | null | undefined): string {
  const h = round2(num(hours));
  return h > 0 ? `核准後約有 ${h} 小時併入病假` : "";
}

/** 簽核中文字「・簽核中 12 小時（含生理假預估併入 8 小時）」；沒有簽核中 → 空字串。 */
function pendingNote(pending: number, menstrualPending: number | null | undefined, sep: string): string {
  if (pending <= 0) return "";
  const m = round2(num(menstrualPending));
  return `${sep}簽核中 ${pending} 小時${m > 0 ? `（含生理假預估併入 ${m} 小時）` : ""}`;
}

/** 「（含生理假併入 4 小時）」；沒有併入 → 空字串。 */
export function menstrualMergedNote(hours: number | null | undefined): string {
  const h = round2(num(hours));
  return h > 0 ? `（含生理假併入 ${h} 小時）` : "";
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

export interface LeaveBalanceSummaryView {
  /** 主文字。 */
  text: string;
  /** 本單核准後會超過剩餘時的警示（紅字）；否則 null。 */
  warning: string | null;
}

/**
 * requestHours：本單時數（leave_requests.hours）。
 * leaveTypeName：本單假別名稱（API 的 leave_type_name，租戶假別設定為準）；有給就寫進文字，
 * 讓主管知道是哪個假別的累計（「本年度已請病假 8 小時」「特休剩餘 40 小時」）。
 */
export function leaveBalanceSummaryView(
  lb: LeaveBalanceSummary | null | undefined,
  requestHours: number | string | null | undefined,
  leaveTypeName?: string | null,
): LeaveBalanceSummaryView | null {
  if (!lb) return null;
  const hpd = lb.hoursPerDay;
  const name = (leaveTypeName ?? "").trim();
  const estimate = estimatedSickMergeNote(lb.estimatedSickMergeHours);
  const withEstimate = (t: string) => (estimate ? `${t} · ${estimate}` : t);
  const unitWarn = lb.unitNonCompliant ? UNIT_NON_COMPLIANT_TEXT : null;
  if (lb.source === "statutory" && lb.statutory && lb.remainingHours != null) {
    // 法定額度（只提示不擋）：「事假已請 7.5 小時（約 7 時 30 分）（含家庭照顧假 4 小時）／剩 104.5 小時（約 …）（法定事假一年 14 日，含家庭照顧假）」
    const info = lb.statutory;
    const used = round2(num(lb.usedHours));
    const remaining = round2(num(lb.remainingHours));
    const pending = round2(num(lb.pendingHours));
    const remainText =
      remaining < 0 ? `超過額度 ${round2(-remaining)} 小時` : `剩 ${remaining} 小時（約 ${formatLeaveRemaining(remaining, hpd)}）`;
    const text = `${name}已請 ${used} 小時（約 ${formatLeaveDuration(used, hpd)}）${familyCareNote(info)}／${remainText}（${info.label}）${pendingNote(pending, null, " · ")}`;
    const after = round2(remaining - round2(num(requestHours)));
    let over: string | null = null;
    if (after < -0.001) over = `超過額度：本單核准後超出 ${round2(-after)} 小時（${info.kind === "personal" || info.kind === "family_care" ? "超出部分需主管同意或改請特休" : "請 HR 確認"}；不擋）`;
    else if (round2(after - pending) < -0.001) over = `超過額度：本單＋其他簽核中合計超出 ${round2(pending - after)} 小時（不擋）`;
    const warning = [over, unitWarn].filter(Boolean).join(" · ") || null;
    return { text, warning };
  }
  if (!lb.capped || lb.remainingHours == null) {
    const used = round2(num(lb.usedHours));
    return { text: withEstimate(`本年度已請${name ? name : ""} ${used} 小時（約 ${formatLeaveDuration(used, hpd)}）${menstrualMergedNote(lb.menstrualMergedHours)}`), warning: unitWarn };
  }
  const remaining = round2(num(lb.remainingHours));
  const pending = round2(num(lb.pendingHours));
  const label = name ? `${name}剩餘` : lb.source === "comp" ? "補休剩餘" : "剩餘";
  const head =
    remaining < 0
      ? `${label} ${formatLeaveRemaining(remaining, hpd)}`
      : `${label} ${remaining} 小時（約 ${formatLeaveRemaining(remaining, hpd)}）`;
  const merged = menstrualMergedNote(lb.menstrualMergedHours);
  const text = withEstimate(`${head}${merged}${pendingNote(pending, lb.menstrualPendingMergeHours, " · ")}`);
  const self = round2(num(requestHours));
  const after = round2(remaining - self);
  let warning: string | null = null;
  if (after < -0.001) warning = `要確認：本單核准後將超過額度 ${round2(-after)} 小時`;
  else if (round2(after - pending) < -0.001) warning = `要確認：本單＋其他簽核中合計將超過額度 ${round2(pending - after)} 小時`;
  if (unitWarn) warning = warning ? `${warning} · ${unitWarn}` : unitWarn;
  return { text, warning };
}

/**
 * 申請人「各假別」一覽（2026-11-17 業主：每張請假單都要看到這個人各假別本年度已請多少、還剩多少）。
 * 資料是 API 附的 `leaveBalancesByType`（apps/api/src/services/leave-balance-summary.ts，與擋額度、ESS 假別額度同一套算法）。
 */
export interface LeaveTypeBalanceEntry {
  leaveTypeId: string;
  name: string;
  /** 本張申請的假別。 */
  current: boolean;
  capped: boolean;
  source: "balance" | "comp" | "statutory" | null;
  remainingHours: number | null;
  pendingHours: number;
  usedHours: number;
  /** 病假：生理假超過全年 3 日併入的時數（API 只在本單為生理假時回）。 */
  menstrualMergedHours?: number;
  /** 病假：簽核中裡屬生理假預估併入的時數（API 只在本單為生理假時回）。 */
  menstrualPendingMergeHours?: number;
  /** 本單（生理假）核准後預估併入病假的時數。 */
  estimatedSickMergeHours?: number;
  statutory?: StatutoryCapInfo;
}

export interface LeaveTypeBalanceItem {
  leaveTypeId: string;
  name: string;
  current: boolean;
  /**
   * 「已請 16 小時（約 2 天）／剩 40 小時（約 5 天）・簽核中 4 小時」；無額度「已請 12 小時（約 1 天 4 時）（無額度）」。
   * 補休的已用是補休帳歷年累計（不是本年度）→「累計已用」。
   */
  text: string;
  /** 剩餘為負（超用）。 */
  overused: boolean;
}

/** 各假別一覽 → 每項的顯示文字（天數用 API 回的每日工時換算）。 */
export function leaveTypeBalanceItems(
  list: LeaveTypeBalanceEntry[] | null | undefined,
  hoursPerDay: number | null | undefined,
): LeaveTypeBalanceItem[] {
  if (!list || list.length === 0) return [];
  const hpd = hoursPerDay ?? undefined;
  return list.map((e) => {
    const used = round2(num(e.usedHours));
    const pending = round2(num(e.pendingHours));
    const pendingText = pendingNote(pending, e.menstrualPendingMergeHours, "・");
    const merged = menstrualMergedNote(e.menstrualMergedHours);
    const usedText = `${e.source === "comp" ? "累計已用" : "已請"} ${used} 小時（約 ${formatLeaveDuration(used, hpd)}）`;
    const estimate = e.current ? estimatedSickMergeNote(e.estimatedSickMergeHours) : "";
    const estimateText = estimate ? `・${estimate}` : "";
    if (e.source === "statutory" && e.statutory && e.remainingHours != null) {
      // 法定額度：「已請 7.5 小時（約 …）／剩 104.5 小時（約 …）（法定事假一年 14 日，含家庭照顧假）」；超過 →「／超過額度 X 小時」紅字。
      const remaining = round2(num(e.remainingHours));
      const remainText =
        remaining < 0 ? `超過額度 ${round2(-remaining)} 小時` : `剩 ${remaining} 小時（約 ${formatLeaveRemaining(remaining, hpd)}）`;
      return {
        leaveTypeId: e.leaveTypeId,
        name: e.name,
        current: e.current,
        text: `${usedText}${familyCareNote(e.statutory)}／${remainText}（${e.statutory.label}）${pendingText}`,
        overused: remaining < 0,
      };
    }
    if (!e.capped || e.remainingHours == null) {
      return { leaveTypeId: e.leaveTypeId, name: e.name, current: e.current, text: `${usedText}（無額度）${merged}${pendingText}${estimateText}`, overused: false };
    }
    const remaining = round2(num(e.remainingHours));
    const remainText =
      remaining < 0 ? formatLeaveRemaining(remaining, hpd) : `剩 ${remaining} 小時（約 ${formatLeaveRemaining(remaining, hpd)}）`;
    return {
      leaveTypeId: e.leaveTypeId,
      name: e.name,
      current: e.current,
      text: `${usedText}／${remainText}${merged}${pendingText}${estimateText}`,
      overused: remaining < 0,
    };
  });
}
