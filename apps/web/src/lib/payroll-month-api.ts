/**
 * 「月結發薪」頁（/admin/payroll，2026-11-09「薪資資料與執行」＋「薪資單」合併）的 client＋純函式。
 *
 * 對應後端 GET /payroll-periods/:period/employees（apps/api/src/routes/payroll-periods.ts；形狀手抄自
 * services/payroll-period.ts 的 PeriodEmployeeRow——web 與 api 是各自的 build 邊界）。
 * 每位員工一列：月表、待簽申請、未核銷假單、遲到說明、未月結報銷、未核銷預支、薪資單；`ready`＝四項會擋鎖定的
 * 檢查（月表／假單核銷／報銷月結／薪資單定稿）都過——與「完成發薪並鎖定」的檢查清單同一組判定。
 * 待簽申請、遲到說明與沒薪資設定只是提醒（reminders），不擋鎖定。
 *
 * 純函式（篩選、步驟進度、鎖定卡住清單、儲存格文字）都有單元測試：__tests__/payroll-month.test.ts。
 */
import { apiFetch } from "./api-client";
import type { ChecklistKey, PeriodStatus } from "./payroll-periods-api";

export type PayslipRowStatus = "none" | "draft" | "finalized";

export interface PeriodEmployeeRow {
  employeeId: string;
  employeeName: string;
  empNo: string | null;
  status: string;
  employedInPeriod: boolean;
  /** missing＝應有但還沒產生；null＝不需要（不在職且沒有月表）。 */
  sheet: { id: string | null; status: string; ready: boolean } | null;
  pendingRequests: { total: number; byKind: Record<string, number> };
  unsettledLeaves: number;
  undecidedLateReports: number;
  submittedExpenses: { count: number; amount: number };
  openAdvances: number;
  payslip: {
    id: string | null;
    status: PayslipRowStatus;
    required: boolean;
    stale: Array<"fixed_allowances" | "pension_settings">;
    sentAt: string | null;
    net: number | null;
  };
  /** 在職但沒有薪資設定（none）或設定沒填完整（incomplete）；舊 API 沒有。提醒、不擋鎖定。 */
  salaryGap?: { kind: "none" | "incomplete"; label: string } | null;
  blockers: ChecklistKey[];
  reminders: Array<"pending_requests" | "late_reports" | "salary_gap">;
  ready: boolean;
}

export interface PeriodEmployeesResponse {
  period: string;
  status: PeriodStatus;
  ready: boolean;
  summary: { total: number; ready: number; blocked: number; withReminders: number };
  employees: PeriodEmployeeRow[];
}

export function getPeriodEmployees(period: string) {
  return apiFetch<PeriodEmployeesResponse>(`/payroll-periods/${encodeURIComponent(period)}/employees`);
}

export type RunBlockReason = "anomalies_unacknowledged" | "beyond_cap_sheet_not_approved" | "sheet_not_approved";

/** 現在執行薪資會略過誰、哪些草稿要重跑（即時推導；services/payroll-run-check.ts）。 */
export interface RunCheck {
  period: string;
  blocked: Array<{ employeeId: string; reason: RunBlockReason; count: number; messages: string[]; hasDraft: boolean }>;
  /** 照算草稿、但月表核准前不能定案的人（草稿含加班上限外的加班費，分鐘）；舊 API 沒有。 */
  finalizeBlocked?: Array<{ employeeId: string; beyondCapMinutes: number }>;
  outdatedDrafts: Array<{ employeeId: string; reason: string }>;
}

export function getRunCheck(period: string) {
  return apiFetch<RunCheck>(`/payroll-periods/${encodeURIComponent(period)}/run-check`);
}

/* ------------------------------------------------------------- 篩選 --- */

export type RosterFilter = "all" | "blocked" | "ready" | "reminders";

export const ROSTER_FILTER_LABEL: Record<RosterFilter, string> = {
  all: "全部",
  blocked: "待處理",
  ready: "已完成",
  reminders: "有提醒",
};

/** 依篩選與關鍵字（工號、姓名，不分大小寫）挑列。 */
export function filterRoster(rows: readonly PeriodEmployeeRow[], filter: RosterFilter, keyword: string): PeriodEmployeeRow[] {
  const kw = keyword.trim().toLowerCase();
  return rows.filter((r) => {
    if (filter === "blocked" && r.ready) return false;
    if (filter === "ready" && !r.ready) return false;
    if (filter === "reminders" && !hasReminder(r)) return false;
    if (!kw) return true;
    return `${r.empNo ?? ""} ${r.employeeName}`.toLowerCase().includes(kw);
  });
}

/** 有提醒：待簽／遲到／沒薪資設定（舊 API 的 reminders 沒有 salary_gap，用 salaryGap 補）。 */
export function hasReminder(r: PeriodEmployeeRow): boolean {
  return r.reminders.length > 0 || !!r.salaryGap;
}

/** 管理員先看要處理的人：未就緒 → 有提醒 → 已就緒；同組維持原順序（穩定排序）。 */
export function sortRosterForAdmin(rows: readonly PeriodEmployeeRow[]): PeriodEmployeeRow[] {
  const rank = (r: PeriodEmployeeRow) => (!r.ready ? 0 : hasReminder(r) ? 1 : 2);
  return [...rows].sort((a, b) => rank(a) - rank(b));
}

export function rosterCounts(rows: readonly PeriodEmployeeRow[]): Record<RosterFilter, number> {
  return {
    all: rows.length,
    blocked: rows.filter((r) => !r.ready).length,
    ready: rows.filter((r) => r.ready).length,
    reminders: rows.filter(hasReminder).length,
  };
}

export function rosterLabel(r: Pick<PeriodEmployeeRow, "empNo" | "employeeName">): string {
  return r.empNo ? `${r.empNo} · ${r.employeeName}` : r.employeeName;
}

/* ------------------------------------------------------------- 步驟條 --- */

export type StepKey = "check" | "run" | "finalize" | "send" | "lock";

export interface StepView {
  key: StepKey;
  no: number;
  label: string;
  /** 「3/5」之類的進度；沒有可數的就是空字串。 */
  progress: string;
  done: boolean;
}

const STEP_LABEL: Record<StepKey, string> = {
  check: "檢查待辦",
  run: "執行薪資",
  finalize: "核對並定案",
  send: "寄送薪資條",
  lock: "鎖定",
};

/**
 * 五個步驟各自的進度：
 *   ① 檢查待辦：月表／假單核銷／報銷月結都過的人數（薪資單那項在 ②③ 算）
 *   ② 執行薪資：應有薪資單的人裡，已經有薪資單的人數
 *   ③ 核對並定案：應有薪資單的人裡，已定案的人數
 *   ④ 寄送薪資條：已定案的薪資單裡，已寄送的張數（不擋鎖定）
 *   ⑤ 鎖定：該月狀態
 */
export function stepViews(rows: readonly PeriodEmployeeRow[], periodStatus: PeriodStatus | null): StepView[] {
  const checkDone = rows.filter((r) => !r.blockers.some((b) => b !== "payslips")).length;
  const required = rows.filter((r) => r.payslip.required);
  const generated = required.filter((r) => r.payslip.status !== "none").length;
  const finalized = required.filter((r) => r.payslip.status === "finalized").length;
  const finalizedAll = rows.filter((r) => r.payslip.status === "finalized");
  const sent = finalizedAll.filter((r) => !!r.payslip.sentAt).length;
  const locked = periodStatus === "closed";
  const mk = (key: StepKey, no: number, progress: string, done: boolean): StepView => ({ key, no, label: STEP_LABEL[key], progress, done });
  return [
    mk("check", 1, `${checkDone}/${rows.length}`, rows.length > 0 && checkDone === rows.length),
    mk("run", 2, `${generated}/${required.length}`, required.length > 0 && generated === required.length),
    mk("finalize", 3, `${finalized}/${required.length}`, required.length > 0 && finalized === required.length),
    mk("send", 4, `${sent}/${finalizedAll.length}`, finalizedAll.length > 0 && sent === finalizedAll.length),
    mk("lock", 5, locked ? "已鎖定" : periodStatus === "reopened" ? "已重新開放" : "未鎖定", locked),
  ];
}

/* ------------------------------------------------------- 鎖定卡住清單 --- */

export const BLOCKER_LABEL: Record<ChecklistKey, string> = {
  sheets: "出勤月表未核准",
  leave_settlement: "假單未核銷",
  expense_settlement: "報銷未月結",
  payslips: "薪資單未定案",
};

export interface LockBlocker {
  employeeId: string;
  label: string;
  items: string[];
}

/** 鎖定區列出「卡在誰、哪一項」。 */
export function lockBlockersOf(rows: readonly PeriodEmployeeRow[]): LockBlocker[] {
  return rows
    .filter((r) => r.blockers.length > 0)
    .map((r) => ({ employeeId: r.employeeId, label: rosterLabel(r), items: r.blockers.map((b) => BLOCKER_LABEL[b]) }));
}

/* ------------------------------------------------------------ 儲存格 --- */

export type CellTone = "ok" | "warn" | "bad" | "none";

export interface Cell {
  text: string;
  tone: CellTone;
}

const SHEET_STATUS_TEXT: Record<string, string> = {
  missing: "未產生",
  draft: "草稿",
  submitted: "待主管",
  manager_reviewed: "待 HR",
  returned: "已退回",
  approved: "已核准",
  locked: "已鎖定",
};

export function sheetCell(r: PeriodEmployeeRow): Cell {
  if (!r.sheet) return { text: "—", tone: "none" };
  return { text: SHEET_STATUS_TEXT[r.sheet.status] ?? r.sheet.status, tone: r.sheet.ready ? "ok" : "bad" };
}

export function requestsCell(r: PeriodEmployeeRow): Cell {
  return r.pendingRequests.total > 0 ? { text: `${r.pendingRequests.total} 張`, tone: "warn" } : { text: "—", tone: "ok" };
}

export function lateCell(r: PeriodEmployeeRow): Cell {
  return r.undecidedLateReports > 0 ? { text: `${r.undecidedLateReports} 筆未決定`, tone: "warn" } : { text: "—", tone: "ok" };
}

/** 核銷／報銷：未核銷假單與未月結報銷（兩者都擋鎖定）；未核銷預支只附註。 */
export function settlementCell(r: PeriodEmployeeRow): Cell {
  const parts: string[] = [];
  if (r.unsettledLeaves > 0) parts.push(`假單 ${r.unsettledLeaves}`);
  if (r.submittedExpenses.count > 0) parts.push(`報銷 ${r.submittedExpenses.count}`);
  if (parts.length > 0) return { text: `${parts.join("、")} 未處理`, tone: "bad" };
  return { text: r.openAdvances > 0 ? `預支 ${r.openAdvances} 未沖` : "—", tone: "ok" };
}

export function payslipCell(r: PeriodEmployeeRow): Cell {
  const net = r.payslip.net != null ? ` ${r.payslip.net.toLocaleString("zh-TW")}` : "";
  if (r.payslip.status === "finalized") return { text: `已定案${net}`, tone: "ok" };
  if (r.payslip.status === "draft") return { text: `${r.payslip.stale.length > 0 ? "需重算" : "草稿"}${net}`, tone: r.payslip.required ? "bad" : "warn" };
  if (r.salaryGap) return { text: r.salaryGap.label, tone: r.payslip.required ? "bad" : "warn" };
  return r.payslip.required ? { text: "未產生", tone: "bad" } : { text: "—", tone: "none" };
}

/* ------------------------------------------------------------ 狀態徽章 --- */

export interface RowBadge {
  text: string;
  tone: "bad" | "warn" | "ok";
}

/**
 * 員工列狀態徽章：擋鎖定的四項（月表／假單／報銷／薪資單）用紅、只提醒的（沒薪資設定／待簽／遲到）用黃。
 * 沒薪資設定不擋鎖定，所以 ready 的人也可能帶黃徽章——這時不另外加「✓ 已完成」，免得同列又綠又紅；
 * 薪資單未產生／未定案（應有薪資單的人）一定要有徽章，否則整列只剩一句沒原因的「待處理」。
 */
export function rowBadges(r: PeriodEmployeeRow): RowBadge[] {
  const out: RowBadge[] = [];
  if (r.salaryGap) out.push({ text: r.salaryGap.kind === "none" ? "沒薪資設定" : "薪資設定未填完整", tone: "warn" });
  if (r.sheet && !r.sheet.ready) out.push({ text: `月表${sheetCell(r).text}`, tone: "bad" });
  if (r.unsettledLeaves > 0) out.push({ text: `假單 ${r.unsettledLeaves} 未核銷`, tone: "bad" });
  if (r.submittedExpenses.count > 0) out.push({ text: `報銷 ${r.submittedExpenses.count} 未月結`, tone: "bad" });
  if (r.payslip.stale.length > 0) out.push({ text: "薪資單需重算", tone: "bad" });
  else if (r.payslip.required && r.payslip.status === "none") out.push({ text: "薪資單未產生", tone: "bad" });
  else if (r.payslip.required && r.payslip.status === "draft") out.push({ text: "薪資單未定案", tone: "bad" });
  if (r.pendingRequests.total > 0) out.push({ text: `待簽 ${r.pendingRequests.total}`, tone: "warn" });
  if (r.undecidedLateReports > 0) out.push({ text: `遲到 ${r.undecidedLateReports} 未決定`, tone: "warn" });
  if (out.length === 0) out.push({ text: r.ready ? "✓ 已完成" : "待處理", tone: r.ready ? "ok" : "warn" });
  return out;
}

/* ------------------------------------------------------------ 薪資狀態 --- */

/**
 * 每人一個「薪資狀態」標籤（2026-12-28 業主：「怎麼知道誰的薪資資料表已鎖定？或是在哪狀態」）。
 * 由薪資單狀態＋該月是否已鎖定推導，一人只會落在一個狀態；順序＝流程由前到後。
 */
export type PayStatusKey = "no_setup" | "none" | "stale" | "draft" | "finalized" | "sent" | "locked" | "not_required";

export const PAY_STATUS_ORDER: readonly PayStatusKey[] = ["no_setup", "none", "stale", "draft", "finalized", "sent", "locked", "not_required"];

export interface PayStatusInfo {
  label: string;
  tone: "bad" | "warn" | "info" | "ok" | "none";
  /** 這個狀態是什麼意思。 */
  meaning: string;
  /** 下一步要做什麼。 */
  next: string;
}

export const PAY_STATUS_INFO: Record<PayStatusKey, PayStatusInfo> = {
  no_setup: {
    label: "沒薪資設定",
    tone: "bad",
    meaning: "這位在職，但還沒有薪資設定（或沒填完整），系統算不出薪資。",
    next: "在「沒薪資設定」補上本薪或時薪，再執行薪資。",
  },
  none: {
    label: "未產生",
    tone: "bad",
    meaning: "這個月還沒有算出這位的薪資單。",
    next: "按「執行薪資」產生；如果被略過，先處理「需要處理」列出的原因。",
  },
  stale: {
    label: "需重算",
    tone: "bad",
    meaning: "薪資單是草稿，但之後固定津貼或勞退設定改過，金額已經不是最新的。",
    next: "再按一次「執行薪資」重算，核對後定案。",
  },
  draft: {
    label: "草稿",
    tone: "warn",
    meaning: "薪資已算出來，還可以修改、重算，還沒定案。",
    next: "核對金額沒問題後按「定案」。",
  },
  finalized: {
    label: "已定案",
    tone: "info",
    meaning: "金額已確認定案，但薪資條還沒寄給本人。",
    next: "確認發薪並寄送薪資條，全部完成後鎖定這個月。",
  },
  sent: {
    label: "已寄送",
    tone: "info",
    meaning: "薪資單已定案，薪資條也寄給本人了；這個月還沒鎖定。",
    next: "全員完成後按「完成發薪並鎖定」。",
  },
  locked: {
    label: "已鎖定",
    tone: "ok",
    meaning: "這個月已完成發薪並鎖定，薪資單與出勤月表都不能再改。",
    next: "不用再處理；要更正請用「前期更正」，或由老闆（或老闆指定的人）重新開放。",
  },
  not_required: {
    label: "不需發薪",
    tone: "none",
    meaning: "這個月不用產生薪資單（例如不在職期間）。",
    next: "不用處理。",
  },
};

/** 一位員工的薪資狀態；periodStatus＝該月月結狀態（closed＝已鎖定）。 */
export function payStatusOf(r: Pick<PeriodEmployeeRow, "payslip" | "salaryGap">, periodStatus: PeriodStatus | null): PayStatusKey {
  const p = r.payslip;
  if (p.status === "finalized") return periodStatus === "closed" ? "locked" : p.sentAt ? "sent" : "finalized";
  if (p.status === "draft") return p.stale.length > 0 ? "stale" : "draft";
  if (r.salaryGap) return "no_setup";
  return p.required ? "none" : "not_required";
}

/** 滑鼠移到標籤上顯示的說明：意思＋下一步。 */
export function payStatusTitle(key: PayStatusKey): string {
  const info = PAY_STATUS_INFO[key];
  return `${info.label}：${info.meaning}\n下一步：${info.next}`;
}

/** 各狀態人數（上方統計用）。 */
export function payStatusCounts(
  rows: readonly Pick<PeriodEmployeeRow, "payslip" | "salaryGap">[],
  periodStatus: PeriodStatus | null,
): Record<PayStatusKey, number> {
  const out = Object.fromEntries(PAY_STATUS_ORDER.map((k) => [k, 0])) as Record<PayStatusKey, number>;
  for (const r of rows) out[payStatusOf(r, periodStatus)] += 1;
  return out;
}
