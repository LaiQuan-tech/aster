/**
 * 出勤月表（attendance sheet）client + 型別。
 *
 * 型別手抄自 apps/api/src/services/attendance-sheet-types.ts（P1-API 的資料形狀
 * 合約，該檔本身宣告是 framework-free 的共用合約）。前端刻意不 import 該檔（web
 * 與 api 是各自的 build 邊界，跨 package import 需要額外的 tsconfig 設定），照抄一份
 * 在這裡維護。若之後與 apps/api/src/routes/attendance-sheets.ts 的實際回應外殼
 * 不一致，以後端實際回應為準回來改這裡（欄位命名、是否包一層 `sheet` 等）。
 */
import { apiErrorMessage, apiFetch, apiDownload } from "./api-client";
import { todayKey } from "./ess-format";
import { describePeriodClosed } from "./period-closed";

// ---------------------------------------------------------------------------
// 型別（手抄自 attendance-sheet-types.ts，保持欄位順序與命名一致）
// ---------------------------------------------------------------------------

export type SheetStatus =
  | "draft"
  | "submitted"
  | "manager_reviewed"
  | "approved"
  | "locked"
  | "returned";

export type AnomalySeverity = "info" | "warn" | "error";

export type AnomalyCode =
  | "missing_in"
  | "missing_out"
  | "unpaired_punch"
  | "absent_scheduled"
  | "leave_overlap_work"
  | "late"
  | "early_leave"
  | "overtime_override"
  | "overtime_over_daily_cap"
  | "holiday_work"
  | "outing_unpaired"
  | "manual_punch"
  | "cross_midnight"
  | "meal_deducted"
  | "monthly_ot_threshold"
  /** M1：本月累計加班超過月上限，這天有分鐘落在上限外（info）。 */
  | "overtime_beyond_cap"
  /** M1：同上，且當日沒有已核准的加班單（error，送出前要填說明）。 */
  | "overtime_beyond_cap_unapproved"
  | "consecutive_late"
  | "pending_leave_in_period"
  /**
   * B8：本月有已核准但人資尚未核銷的假單（月份級；預設 warn，租戶開了
   * blockApproveOnUnsettledLeave 時是 error）。後端以 `as` 轉型送出，共用合約檔沒列，這裡補上。
   */
  | "unsettled_leave_in_period"
  | "no_salary_structure"
  /** 2026-10-11：本月有遲到說明老闆還沒決定（視為影響全勤）。 */
  | "late_reports_undecided"
  /** 2026-10-17 一例一休合規（日級）：連續出勤超過 6 天（跨月也算；error）。 */
  | "seven_day_rule"
  /** 例假出勤（勞基法第 40 條，加發一日工資＋補假；error）。 */
  | "regular_leave_work"
  /** 特休日出勤（HR 處理該特休假單；warn）。 */
  | "pto_work"
  /** 單日正常＋延長工時超過 12 小時（error）。 */
  | "daily_over_12h"
  /** 月延長工時累計跨過 46 小時的那天（error）。 */
  | "monthly_ot_over_46h"
  /** 2026-11 加班事前核准制：這天有加班分鐘，但沒有已核准的加班單（error；加班費照算）。 */
  | "overtime_unapproved";

export interface SheetAnomaly {
  code: AnomalyCode;
  severity: AnomalySeverity;
  detail?: Record<string, unknown>;
  message: string;
}

/** 一天的月表列（computed view，非 DB 原始列）。 */
export interface SheetDayView {
  date: string;
  weekday: number;
  dayType: "workday" | "rest_day" | "regular_leave" | "fixed_holiday";
  firstIn: string | null;
  lastOut: string | null;
  workedMinutes: number;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  outingMinutes: number;
  leaveMinutes: number;
  leaveSummary: string | null;
  wfh: boolean;
  overtime: {
    computed: number;
    override: number | null;
    overrideReason: string | null;
    /** override ?? computed —— payroll 實際採用的分鐘數。 */
    effective: number;
    tier1: number;
    tier2: number;
    tier3: number;
    /**
     * M1：這天有多少有效加班分鐘落在「月加班上限」之外（依日期序歸給月底那幾天）。
     * 規則 `overtime.beyondCap='settle_separately'` 時這些分鐘不算加班費，改記在
     * 「加班超額另計」帳上另行給付。舊版 API／舊快照沒有這欄 → 讀取端請當 0。
     */
    beyondCap?: number;
    /**
     * 例假／國定假日「取高者」的計價基準（API 只在引擎有比較時帶；舊快照沒有）。
     * alternative＝依休息日／平日分段計價（三欄照實際計價段切）；statutory＝給一日工資。
     */
    pricing?: { basis: "statutory" | "alternative"; label: string };
    /** 2026-12-24 規則「未核准不計入」（預設關）：沒有已核准加班單、未計入薪資的分鐘；computed 仍是原始分鐘。 */
    unapprovedExcluded?: number;
  };
  /** 2026-12-24 休息日／例假／國定假日自動扣掉的休息分鐘（連續工作滿 4 小時後，超過的部分最多扣 30 分）。 */
  offDayBreakMinutes?: number;
  content: string | null;
  outingNote: string | null;
  projectId: string | null;
  projectName: string | null;
  note: string | null;
  anomalyAck: string | null;
  anomalies: SheetAnomaly[];
  /**
   * 2026-10-17 晚餐勾選：`taken`＝當日最終值（月表手動優先，否則下班卡勾選；null＝未填＝不扣）、
   * `source`＝manual｜punch｜null、`optIn`＝公司規則「有用晚餐才扣」（false 時不顯示切換）。舊快照／舊 API 沒有。
   */
  dinner?: { taken: boolean | null; source: "manual" | "punch" | null; optIn: boolean };
}

/** 月表表頭/彙總列用的月度加總。 */
export interface SheetTotals {
  attendanceDays: number;
  workedMinutes: number;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  leaveMinutes: number;
  leaveByType: Record<string, number>;
  otTier1: number;
  otTier2: number;
  otTier3: number;
  otTotal: number;
  /** M1：本月落在月加班上限之外的分鐘合計；舊版 API 沒有這欄 → 當 0。 */
  overtimeBeyondCapMinutes?: number;
  overtimeMonthlyAlert: "none" | `${number}`;
  /**
   * M24：三個加班級距的欄名（後端依規則的 tiers 產生，預設
   * `["前2小時", "超過2小時", "超過8小時"]`；2026-12-11 前為 ≤2h／3-8h／9-12h）。舊版 API 沒有這欄 → 用 DEFAULT_OT_TIER_LABELS。
   */
  otTierLabels?: string[];
  /** 各欄「計算備註＋計算邏輯」（API 依租戶規則產生；後台月表表頭 ⓘ 用，員工端不顯示）。 */
  columnNotes?: Record<string, string>;
}

/** `totals.otTierLabels` 缺漏時的預設欄名（＝亞斯特手工 Excel 的三欄）。 */
export const DEFAULT_OT_TIER_LABELS: [string, string, string] = ["前2小時", "超過2小時", "超過8小時"];

/**
 * 舊版欄名（2026-12-11 前的快照：「≤2h／3-8h／9-12h」）換成「前2小時／超過2小時／超過8小時」格式；
 * 看不懂的原樣保留，但第一欄若不是「前…／加班…」就補「加班」前綴（表頭已不再自己加「加班」）。
 * 與後端 services/attendance-sheet-notes.ts modernizeOtTierLabels 同一套規則。
 */
export function modernizeOtTierLabels(labels: readonly string[]): string[] {
  const fmt = (n: number) => String(Math.round(n * 100) / 100);
  const out = labels.map((label) => label);
  const first = /^≤(\d+(?:\.\d+)?)h$/.exec(labels[0] ?? "");
  if (first) out[0] = `前${first[1]}小時`;
  for (let i = 1; i < labels.length; i += 1) {
    const m = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)h$/.exec(labels[i] ?? "");
    if (m) out[i] = `超過${fmt(Number(m[1]) - 1)}小時`;
  }
  if (out[0] && !out[0].startsWith("前") && !out[0].startsWith("加班") && out[0] !== "—") out[0] = `加班${out[0]}`;
  return out;
}

/** 從 totals 取三個加班級距欄名（缺漏或不足三個 → 預設值；舊快照欄名轉新格式）。 */
export function otTierLabelsOf(totals: Pick<SheetTotals, "otTierLabels">): [string, string, string] {
  const raw = Array.isArray(totals.otTierLabels) ? modernizeOtTierLabels(totals.otTierLabels.map(String)) : undefined;
  if (!Array.isArray(raw) || raw.length < 3) return DEFAULT_OT_TIER_LABELS;
  return [
    String(raw[0] ?? DEFAULT_OT_TIER_LABELS[0]),
    String(raw[1] ?? DEFAULT_OT_TIER_LABELS[1]),
    String(raw[2] ?? DEFAULT_OT_TIER_LABELS[2]),
  ];
}

/** 薪資試算（只有 HR 看得到；本人查詢自己的表時是 null）。 */
export interface SheetMoney {
  /** Missing in pre-parity approval snapshots; do not infer from gross. */
  base?: number;
  /** 調薪中（2026-11-17）：base 是新本薪；prevBase＝原本薪、diff＝新−舊。沒有調薪中不帶。 */
  salaryRaise?: { prevBase: number; newBase: number; diff: number; since?: string };
  hourlyWage: number;
  otPay: number;
  otPayByTier: { tier1: number; tier2: number; tier3: number };
  nightPay?: number;
  attendanceBonus?: number;
  allowances?: number;
  leaveDeduction: number;
  /** 課稅補發（前期更正，已含在 gross）。沒有就不帶。 */
  adjustmentEarnings?: number;
  /** 時薪制給薪假工資（含特休日出勤補足；已含在 gross，2026-12-15）。只有時薪制有才帶。 */
  hourlyLeavePay?: number;
  /** hourlyLeavePay 裡「特休日出勤補足」的部分。 */
  ptoWorkTopUp?: number;
  lateEarlyDeduction: number;
  laborInsurance: number;
  /** 勞保計費日數（月中到職／離職，不足 30 日才有）。 */
  laborInsuranceDays?: number;
  /** 健保本月免繳（退保當月才有）。 */
  healthInsuranceExempt?: boolean;
  healthInsurance: number;
  pensionVoluntary: number;
  advance: number;
  gross: number;
  totalDeductions: number;
  expenses: number;
  net: number;
  netPlusExpenses: number;
  /** 固定津貼免稅部分（伙食費免稅額內；不在 gross、已含在 net）。2026-11-08 起才有，舊快照沒有＝0。 */
  fixedAllowancesTaxFree?: number;
  /** 加班類給付的時薪基數（月薪制含計入加班基數的固定津貼；2026-11-08）；與 hourlyWage 相同時沒有。 */
  overtimeHourlyBase?: number;
  /** 時薪制本俸逐日取整有開時：計薪正常工時分鐘合計（本俸＝÷60×時薪）。 */
  hourlyRegularMinutes?: number;
  overtimeBaseIncludesAllowances?: boolean;
  overtimeBaseIncludesAttendanceBonus?: boolean;
}

/** GET /attendance-sheets/:id、/my/attendance-sheet 回傳的完整月表。 */
export interface SheetView {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeNo: string | null;
  /** 到職日 'YYYY-MM-DD'（員工主檔）；舊的核准快照沒有這欄 → 讀取端當作不知道。 */
  hireDate?: string | null;
  department: string | null;
  title: string | null;
  period: string;
  status: SheetStatus;
  managerEmpId: string | null;
  managerName: string | null;
  submittedAt: string | null;
  managerReviewedAt: string | null;
  approvedAt: string | null;
  lockedAt: string | null;
  returnedAt: string | null;
  returnReason: string | null;
  computedAt: string | null;
  days: SheetDayView[];
  monthAnomalies: SheetAnomaly[];
  totals: SheetTotals;
  money: SheetMoney | null;
  anomalyCount: { error: number; warn: number; info: number };
  frozen: boolean;
  /**
   * 這張月表實際被算出來時用的規則版本號（後端 rule_config_version，計算/凍結
   * 當下寫死，不會因為之後 HR 改規則而變動）。C4：畫面顯示「本月適用規則」要
   * 用這個權威值，不要自己依 period 重新推導——推導值只代表「現在看起來應該是
   * 哪版」，回填生效日等情境下會跟這張月表實際算出來的數字對不上。
   */
  ruleConfigVersion: number | null;
  /** 2026-12-11：時薪制員工的月表版型（後台看得到金額時才有；月薪制／舊版 API 沒有）。 */
  hourlyLayout?: SheetHourlyLayout;
  /** 2026-12-24 時薪／兼職人員：預設只顯示有紀錄的日子（正常打卡日也顯示）。 */
  sparseDays?: true;
  /** 版型分流：正職月薪＝紙本欄位；時薪／兼職＝1-8 欄位。舊版 API 沒有。 */
  layoutKind?: "fulltime" | "hourly";
  /** 公司統編（紙本備註用；看得到金額時帶）。 */
  companyTaxId?: string | null;
  /**
   * 紙本下方「支出明細」（日期｜金額｜內容(單價含稅)｜專案名稱）：該月隨薪資給付的報銷（已核銷＋待核銷）。
   * 後台看得到金額的視圖與本人查自己的月表才有；舊版 API／讀取失敗＝沒有。
   */
  expenseItems?: SheetExpenseItem[];
}

/** 支出明細一列（手抄自 attendance-sheet-types.ts SheetExpenseItem）。 */
export interface SheetExpenseItem {
  /** 發生日 'YYYY-MM-DD'。 */
  date: string;
  amount: number;
  /** 內容（報銷備註；沒有備註＝類別名稱）。 */
  description: string;
  /** 專案名稱（沒有＝null）。 */
  project: string | null;
  /** 已送出、HR 尚未月結核銷。 */
  pending?: boolean;
}

/**
 * 時薪制月表版型（業主時薪 Excel：日期｜星期｜起｜迄｜1-8｜9-10｜凌晨加班｜11-12｜金額｜備註）。
 * 「1-8」＝薪資引擎時薪制本俸的逐日正常工時；「9-10」「11-12」＝加班第 1／2 段；「凌晨加班」＝00:00–06:00 工時（只顯示）。
 */
export interface SheetHourlyLayout {
  labels: [string, string, string];
  multipliers: [number, number | null, number | null];
  days: Record<
    string,
    {
      regularMinutes: number;
      /** 三個時數欄（1-8／9-10／11-12）分鐘；舊 API 沒有 → 用 regularMinutes／overtime.tier1／tier2。非上班日三欄皆 0。 */
      segments?: [number, number, number];
      earlyMorningMinutes: number;
      /** 凌晨加班至少 2 倍（2026-12-11）當天改 ×2 的分鐘（已從 9-10／11-12／第 3 段移出）。 */
      earlyDoubledMinutes?: number;
      /** 第 3 段（超過 8 小時加班）扣掉凌晨 ×2 後的分鐘（有 earlyDoubledMinutes 才帶）。 */
      tier3Minutes?: number;
      /** 非上班日的日別（休息日出勤／國定假日出勤（依制度：加倍，至少一日／加發一日；看不到金額＝中性）／例假出勤（加發一日、補假））。 */
      remark?: string;
      /** 非上班日的實際出勤分鐘（寫在備註，不進三欄）。 */
      holidayMinutes?: number;
    }
  >;
  /** 備註列的加班認定說明（依規則）。 */
  note?: string;
  /** 員工薪資制度（只在看得到金額時有；'hourly'＝費率第一列是時薪，其他＝「本薪」）。 */
  payMethod?: string | null;
  /** 費率區依當月實際出現的假日別加列。 */
  extraRates?: Array<{ label: string; multiplier: number; perDayHours?: number; amountBase: "wage" | "ot" }>;
}

/** 某天 Excel 三個時數欄（1-8／9-10／11-12）的分鐘：新 API 用 segments，舊的照 regularMinutes／tier1／tier2。 */
export function hourlySegmentsOf(layout: SheetHourlyLayout, day: Pick<SheetDayView, "date" | "overtime">): [number, number, number] {
  const fig = layout.days[day.date];
  if (fig?.segments) return fig.segments;
  return [fig?.regularMinutes ?? 0, day.overtime.tier1, day.overtime.tier2];
}

/** 某天備註要加的日別與時數（「休息日出勤 9.5 小時」；超過 12 小時另註）。上班日、沒有日別 → 空字串。 */
export function hourlyDayRemark(layout: SheetHourlyLayout, date: string): string {
  const fig = layout.days[date];
  if (!fig?.remark) return "";
  const min = fig.holidayMinutes ?? 0;
  const h = (n: number) => Number((n / 60).toFixed(2));
  return [`${fig.remark} ${h(min)} 小時`, min > 720 ? `超過12小時 ${h(min - 720)} 小時` : ""].filter(Boolean).join("／");
}

/** 時薪制費率列「1-8小時｜200」「9-10小時｜268」…：時薪（加班列用加班時薪基數）× 倍率；欄名「—」或沒有倍率的略過。 */
export function hourlyRateRows(
  layout: SheetHourlyLayout,
  money: Pick<SheetMoney, "hourlyWage" | "overtimeHourlyBase"> | null,
): Array<{ label: string; multiplier: number; amount: number | null; text?: string }> {
  const out: Array<{ label: string; multiplier: number; amount: number | null; text?: string }> = [];
  // 月薪制等（看得到金額、payMethod 不是時薪）：第一列「本薪」，1-8 只列時數不計價（與出勤統計表一致）。
  const salaried = money != null && layout.payMethod != null && layout.payMethod !== "hourly";
  layout.labels.forEach((label, i) => {
    const m = layout.multipliers[i];
    if (label === "—" || m == null) return;
    if (i === 0 && salaried) {
      out.push({ label: `${label}小時`, multiplier: m, amount: null, text: "本薪" });
      return;
    }
    const base = money ? (i === 0 ? money.hourlyWage : (money.overtimeHourlyBase ?? money.hourlyWage)) : null;
    out.push({ label: `${label}小時`, multiplier: m, amount: base == null ? null : Math.round(base * m * 100) / 100 });
  });
  for (const x of layout.extraRates ?? []) {
    const base = money ? (x.amountBase === "wage" ? money.hourlyWage : (money.overtimeHourlyBase ?? money.hourlyWage)) : null;
    out.push({ label: x.label, multiplier: x.multiplier, amount: base == null ? null : Math.round(base * x.multiplier * (x.perDayHours ?? 1) * 100) / 100 });
  }
  return out;
}

/**
 * 每日「金額」（紙本出勤統計表欄位）：時薪制＝1-8×時薪＋9-10／11-12×各段單價；
 * 月薪制 1-8 是本薪不逐日計價，只列加班段。非上班日（remark）與看不到金額 → null。
 * 與列印格線（api hourly-attendance-statement）同一口徑。
 */
export function hourlyDayAmount(
  layout: SheetHourlyLayout,
  day: Pick<SheetDayView, "date" | "overtime">,
  money: Pick<SheetMoney, "hourlyWage" | "overtimeHourlyBase"> | null,
): number | null {
  if (!money || layout.days[day.date]?.remark) return null;
  const seg = hourlySegmentsOf(layout, day);
  const otBase = money.overtimeHourlyBase ?? money.hourlyWage;
  const salaried = layout.payMethod != null && layout.payMethod !== "hourly";
  let amt = salaried ? 0 : (seg[0] / 60) * money.hourlyWage;
  if (layout.multipliers[1] != null) amt += (seg[1] / 60) * otBase * layout.multipliers[1];
  if (layout.multipliers[2] != null) amt += (seg[2] / 60) * otBase * layout.multipliers[2];
  amt += ((layout.days[day.date]?.earlyDoubledMinutes ?? 0) / 60) * otBase * 2;
  return amt > 0 ? Math.round(amt * 100) / 100 : null;
}

/** GET /attendance-sheets 清單端點的精簡列，不是完整 SheetView。 */
export interface SheetListItem {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeNo: string | null;
  department: string | null;
  deptId: string | null;
  period: string;
  status: SheetStatus;
  managerEmpId: string | null;
  anomalyCount: { error: number; warn: number; info: number };
  otTotalMinutes: number;
  overtimeMonthlyAlert: "none" | `${number}`;
  submittedAt: string | null;
  approvedAt: string | null;
  computedAt: string | null;
}

/**
 * 實際回應形狀（對過 apps/api/src/routes/attendance-sheets.ts 後修正，2026-09-14）：
 * PATCH day 只回扁平的異動欄位（不是完整 SheetDayView，也沒有 effective），
 * submit/review/approve/return/reopen/recompute 只回 `{id, status, ...一兩個時間欄}`
 * 不是 `{sheet}`。前端一律靠 `mergeDayPatch` 合併回既有 day、靠重新 GET 取得
 * 完整 SheetView（見各頁面 handlePatchDay／load 用法），不要假設這些端點會回整份表。
 */
export interface SheetDayPatchResult {
  date: string;
  overtimeMinutesComputed: number;
  overtimeMinutesOverride: number | null;
  overrideReason: string | null;
  otTier1: number;
  otTier2: number;
  otTier3: number;
  /**
   * 例假／國定假日「取高者」的計價說明（2026-12-11 起 API 帶；null＝這天沒有比較）。
   * 舊版 API 沒這欄（undefined）→ 前端照分欄有沒有變決定沿用或拿掉。
   */
  otPricing?: SheetDayView["overtime"]["pricing"] | null;
  content: string | null;
  outingNote: string | null;
  projectId: string | null;
  note: string | null;
  anomalyAck: string | null;
  anomalies: SheetAnomaly[];
}

/** 把 PATCH day 的扁平回應合併回現有的 SheetDayView（保留 firstIn/workedMinutes 等本次不會變的欄位）。 */
export function mergeDayPatch(day: SheetDayView, raw: SheetDayPatchResult): SheetDayView {
  return {
    ...day,
    content: raw.content,
    outingNote: raw.outingNote,
    projectId: raw.projectId,
    note: raw.note,
    anomalyAck: raw.anomalyAck,
    anomalies: raw.anomalies,
    overtime: {
      ...day.overtime,
      computed: raw.overtimeMinutesComputed,
      override: raw.overtimeMinutesOverride,
      overrideReason: raw.overrideReason,
      effective: raw.overtimeMinutesOverride ?? raw.overtimeMinutesComputed,
      tier1: raw.otTier1,
      tier2: raw.otTier2,
      tier3: raw.otTier3,
      // PATCH day 不回 beyondCap（超額是「整個月的分配」，改一天要整月重算）：
      // 先留著舊值，呼叫端重新 GET 整張表時才會更新。
      beyondCap: day.overtime.beyondCap,
      // 計價說明：API 有帶（含 null＝沒有比較）就用 API 的（與分欄同一套即時算法）；
      // 舊版 API 沒帶 → 分欄沒變就沿用，變了先拿掉，重新 GET 時才會帶回正確的。
      pricing:
        raw.otPricing !== undefined
          ? (raw.otPricing ?? undefined)
          : raw.otTier1 === day.overtime.tier1 && raw.otTier2 === day.overtime.tier2 && raw.otTier3 === day.overtime.tier3
            ? day.overtime.pricing
            : undefined,
    },
  };
}

/** PATCH /attendance-sheets/:id/days/:date 的 body 形狀。 */
export interface SheetDayPatch {
  overtimeMinutesOverride?: number | null;
  overrideReason?: string;
  content?: string;
  outingNote?: string;
  projectId?: string | null;
  note?: string;
  anomalyAck?: string;
  /** 2026-10-17 晚餐：true／false＝手動設定、null＝清掉回到下班卡勾選。改完伺服器重算當天加班，呼叫端要重新 GET 整張表。 */
  dinnerTaken?: boolean | null;
}

export const SHEET_STATUS_LABEL: Record<SheetStatus, string> = {
  draft: "草稿",
  submitted: "已送出",
  manager_reviewed: "經理已審",
  approved: "已核准",
  locked: "已鎖定",
  returned: "已退回",
};

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

export function listAttendanceSheets(
  params: {
    period?: string;
    status?: string;
    deptId?: string;
    anomaly?: boolean;
    /**
     * "mine"：不論角色（含 HR／會計）都只列本人＋所管部門員工的月表、忽略 deptId——
     * ESS「待我審核」用；後台不帶（財務角色看全租戶）。
     */
    scope?: "mine";
  } = {},
) {
  const qs = new URLSearchParams();
  if (params.period) qs.set("period", params.period);
  if (params.status) qs.set("status", params.status);
  if (params.deptId) qs.set("deptId", params.deptId);
  if (params.anomaly) qs.set("anomaly", "1");
  if (params.scope) qs.set("scope", params.scope);
  const suffix = qs.toString();
  return apiFetch<{ sheets: SheetListItem[] }>(`/attendance-sheets${suffix ? `?${suffix}` : ""}`);
}

export function getAttendanceSheet(id: string) {
  return apiFetch<{ sheet: SheetView }>(`/attendance-sheets/${id}`);
}

export function getMyAttendanceSheet(period: string) {
  // timezone：租戶時區（2026-12-11 起 API 帶；舊版沒有 → 呼叫端用預設）。
  return apiFetch<{ sheet: SheetView; timezone?: string }>(`/my/attendance-sheet?period=${encodeURIComponent(period)}`);
}

export function generateAttendanceSheets(period: string) {
  // warnings：結算時特休出勤日補休帳對帳提醒（2026-12-15）。沒有就不帶。
  return apiFetch<{ generated: number; rebuilt: number; skipped: { employeeId: string; status: SheetStatus }[]; warnings?: string[] }>(
    "/attendance-sheets/generate",
    { method: "POST", body: JSON.stringify({ period }) },
  );
}

export function patchAttendanceSheetDay(sheetId: string, date: string, patch: SheetDayPatch) {
  return apiFetch<{ day: SheetDayPatchResult }>(`/attendance-sheets/${sheetId}/days/${date}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

/**
 * 送出／審核／核准／退回／重開／重算這六個端點都只回 `{id, status, ...一兩個
 * 時間欄}`，不是完整 SheetView（已對過 apps/api/src/routes/attendance-sheets.ts
 * 實際回應確認）。呼叫端請在成功後重新 GET 該表（或 /my/attendance-sheet）
 * 換回完整 SheetView，不要直接拿這裡的回傳值當新的 sheet 狀態使用。
 */
export function submitAttendanceSheet(id: string) {
  return apiFetch<{ id: string; status: SheetStatus; managerEmpId: string | null }>(
    `/attendance-sheets/${id}/submit`,
    { method: "POST" },
  );
}

/** 給 ESS「待我審核」快速審：主管第一關 approve/return。 */
export function reviewAttendanceSheet(id: string, decision: "approve" | "return", comment?: string) {
  return apiFetch<{ id: string; status: SheetStatus }>(`/attendance-sheets/${id}/review`, {
    method: "POST",
    body: JSON.stringify({ decision, comment }),
  });
}

/** HR 後台：manager_reviewed → approved。 */
export function approveAttendanceSheet(id: string) {
  // warnings：超過月加班上限另計的提示（例：缺薪資資料，金額未計）；舊 API 不回 → undefined。
  return apiFetch<{ id: string; status: SheetStatus; approvedAt: string | null; warnings?: string[] }>(
    `/attendance-sheets/${id}/approve`,
    { method: "POST" },
  );
}

export interface BatchApproveResult {
  approved: { id: string; employeeId: string; employeeName: string; warnings: string[] }[];
  skipped: { id: string; reason: string; status?: SheetStatus }[];
  approvedCount: number;
  skippedCount: number;
}

/**
 * 一鍵核准無異常的待核准月表（出勤統計表頁）：只送畫面上看得到的 id（公司／部門範圍），
 * 後端逐張重查狀態與異常，不符合的略過並回原因，不整批失敗。權限同單張核准（財務角色）。
 */
export function batchApproveAttendanceSheets(period: string, sheetIds: string[]) {
  return apiFetch<BatchApproveResult>("/attendance-sheets/batch-approve", {
    method: "POST",
    body: JSON.stringify({ period, sheetIds }),
  });
}


/* ------------------------------------------------ 月結簡化：批次待確認／批次代送 --- */

export interface AnomalyGroupItem {
  sheetId: string;
  employeeId: string;
  employeeName: string;
  date: string;
  code: string;
  message: string;
  status: SheetStatus;
}

export interface AnomalyGroup {
  code: string;
  message: string;
  count: number;
  people: number;
  /** 所有類別都可勾選批次填說明。 */
  batchable: boolean;
  /** 加班類預設全勾；其餘類別預設不勾，須逐項勾選確認。 */
  defaultChecked?: boolean;
  items: AnomalyGroupItem[];
  truncated: boolean;
}

/** 待確認（error 級、未填說明）依代碼分組：同類一次看清。 */
export function getAnomalyGroups(period: string) {
  return apiFetch<{ period: string; total: number; groups: AnomalyGroup[] }>(
    `/attendance-sheets/anomaly-groups?period=${encodeURIComponent(period)}`,
  );
}

/** 同類待確認一次填同一句說明（只送勾選的；後端重查狀態與代碼，不覆寫已有說明）。 */
export function batchAckAnomalies(period: string, code: string, ack: string, items: { sheetId: string; date: string }[]) {
  return apiFetch<{ acked: number; skipped: { sheetId: string; date: string; reason: string }[]; skippedCount: number }>(
    "/attendance-sheets/batch-ack",
    { method: "POST", body: JSON.stringify({ period, code, ack, items }) },
  );
}

export interface BatchSubmitResult {
  submitted: { id: string; employeeId: string; employeeName: string; status: SheetStatus }[];
  approved: { id: string; employeeId: string; employeeName: string; warnings: string[] }[];
  skipped: { id: string; reason: string; status?: SheetStatus }[];
  submittedCount: number;
  approvedCount: number;
  skippedCount: number;
}

/** 管理員批次代送草稿／退回；autoApprove＝無異常且已到核准關的一併核准（有主管的不跳關）。 */
export function batchSubmitAttendanceSheets(period: string, sheetIds: string[], autoApprove: boolean) {
  return apiFetch<BatchSubmitResult>("/attendance-sheets/batch-submit", {
    method: "POST",
    body: JSON.stringify({ period, sheetIds, autoApprove }),
  });
}

export function returnAttendanceSheet(id: string, reason: string) {
  // warnings：從已核准退回時，超額另計已付款的警示（舊 API 不回 → undefined）。
  return apiFetch<{ id: string; status: SheetStatus; returnReason: string | null; warnings?: string[] }>(
    `/attendance-sheets/${id}/return`,
    { method: "POST", body: JSON.stringify({ reason }) },
  );
}

export function reopenAttendanceSheet(id: string, reason: string) {
  // warnings：超額另計已付款的警示（草稿會被作廢、待重新核准重算）；舊 API 不回 → undefined。
  return apiFetch<{ id: string; status: SheetStatus; warnings?: string[] }>(`/attendance-sheets/${id}/reopen`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

export function recomputeAttendanceSheet(id: string) {
  // warnings：結算時特休出勤日補休帳對帳提醒（2026-12-15；SheetReviewBar 的 run() 會接在成功訊息後面）。
  return apiFetch<{ id: string; status: SheetStatus; computedAt: string | null; warnings?: string[] }>(
    `/attendance-sheets/${id}/recompute`,
    { method: "POST" },
  );
}

export function exportAttendanceSheetXlsx(id: string, filename: string) {
  return apiDownload(`/attendance-sheets/${id}/export.xlsx`, filename);
}

export function exportAttendanceSheetsXlsx(period: string, filename: string, companyId?: string | null) {
  return apiDownload(`/attendance-sheets/export.xlsx?period=${encodeURIComponent(period)}${companyId ? `&companyId=${companyId}` : ""}`, filename);
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 錯誤碼對照表——涵蓋 apps/api/src/routes/attendance-sheets.ts 檔頭註解列出的全部 code。 */
const API_ERROR_MESSAGES: Record<string, string> = {
  override_reason_required: "覆寫加班時數時必須填寫原因",
  sheet_not_editable: "此月表目前狀態不可編輯（若是加班覆寫，核准後需先「重開」才能再改）",
  anomalies_unacknowledged: "尚有待確認項目未填寫說明，請先逐項說明後再送出",
  not_found: "找不到這張出勤月表",
  day_not_found: "找不到這一天的資料，或已超出本期範圍",
  invalid_transition: "目前狀態不允許這個操作",
  locked: "此月表已鎖定，不可再變更",
  version_conflict: "資料已被其他人變更，請重新整理後再試",
  sheets_not_migrated: "此租戶尚未啟用出勤月表功能",
  forbidden: "沒有權限執行此操作",
  not_an_employee: "此帳號尚未對應到員工資料",
  unauthorized: "請重新登入",
  invalid_body: "送出的內容格式不正確",
  invalid_query: "查詢參數不正確",
  invalid_date: "日期格式不正確",
  invalid_period: "月份格式不正確，請用 YYYY-MM",
  overtime_settlements_not_migrated: "此租戶尚未啟用加班超額另計功能",
  settlement_paid: "這筆超額另計已標記付款，不可再修改",
};

/**
 * 把 apiFetch 丟出的 Error（訊息格式 `[status] code或訊息`）轉成中文提示；辨識不出來就用白話說明。
 * 該月已發薪鎖定（409 period_closed）→「YYYY-MM 已結算，請洽管理者」（lib/period-closed.ts）；
 * 出勤月表的產生／重算／逐日修改／送出／審核／核准／退回／重開都會碰到，這個函式是它們共用的出口。
 */
export function friendlyError(err: unknown, fallback: string): string {
  return knownErrorText(err) ?? apiErrorMessage(err, fallback);
}

/** 只查對照表：認得的錯誤碼 → 中文；認不得 → null（呼叫端自己決定怎麼說）。 */
export function knownErrorText(err: unknown): string | null {
  const closed = describePeriodClosed(err);
  if (closed) return closed;
  if (!(err instanceof Error)) return null;
  return API_ERROR_MESSAGES[err.message.replace(/^\[\d+\]\s*/, "").trim()] ?? null;
}

/** 送出前的前端自我檢查：找出「需處理且尚未填寫說明」的異常，逐日列出給 UI 顯示。 */
export function unacknowledgedErrors(sheet: SheetView): { date: string; anomaly: SheetAnomaly }[] {
  const out: { date: string; anomaly: SheetAnomaly }[] = [];
  for (const day of sheet.days) {
    if (day.anomalyAck && day.anomalyAck.trim()) continue;
    for (const anomaly of day.anomalies) {
      if (anomaly.severity === "error") out.push({ date: day.date, anomaly });
    }
  }
  return out;
}

/**
 * 出勤月表的「日」一律以台北時間為準（API 用租戶時區、預設 Asia/Taipei；前端拿不到租戶設定，固定台北）。
 */
export const SHEET_TIME_ZONE = "Asia/Taipei";

/**
 * 「這個月」的月表期別 'YYYY-MM'（台北時間；`now` 可注入以利測試）。
 * 不要用 `new Date().toISOString().slice(0, 7)`：那是 UTC，每月 1 日台北 00:00–07:59 會算成上個月。
 * 頁面要在元件裡算（useState 初始化函式），不要放模組層——模組層只在載入時算一次，SSR 時用的還是伺服器時間。
 */
export function currentSheetPeriod(now: Date | number | string = new Date()): string {
  return todayKey(SHEET_TIME_ZONE, now).slice(0, 7);
}

// ---------------------------------------------------------------------------
// 月份級異常（2026-10-12）：月加班門檻、連續遲到、假單待簽核／未核銷、遲到說明未決定、未設定薪資結構。
// 不屬於任何一天，表格的「異常」欄放不下；畫面元件是 components/AttendanceSheetTable 的 SheetMonthAnomalies。
// ---------------------------------------------------------------------------

/** 誰在看：員工端（本人月表、主管審核頁）或後台。 */
export type MonthAnomalyAudience = "ess" | "admin";

/** 只有 HR 能處理、員工端不顯示的月份級異常。 */
const HR_ONLY_MONTH_ANOMALIES: ReadonlySet<string> = new Set<AnomalyCode>(["no_salary_structure"]);

/**
 * message 空白時的中文說明（API 一律會帶中文 message，這是舊快照或欄位缺漏時的保險）。
 * 對照 apps/api/src/services/attendance-sheets.ts 產生月份級異常的那一段。
 */
export const MONTH_ANOMALY_FALLBACK_TEXT: Partial<Record<AnomalyCode, string>> = {
  monthly_ot_threshold: "本月加班累計已達門檻",
  consecutive_late: "本月有連續遲到",
  pending_leave_in_period: "本月仍有假單待簽核，核准後請假時數才會計入",
  unsettled_leave_in_period: "本月有假單已核准但人資尚未核銷",
  late_reports_undecided: "本月有遲到說明老闆尚未決定（視為影響全勤）",
  no_salary_structure: "尚未設定薪資結構，無法試算金額",
};

/**
 * 日級異常的中文標籤（API message 空白時用；顏色一律依 severity，與其他 error 異常一致）。
 * 目前日級異常 API 都會帶中文 message，這張表是新代碼上線初期／舊快照缺 message 時的保險。
 */
export const DAY_ANOMALY_FALLBACK_TEXT: Partial<Record<AnomalyCode, string>> = {
  overtime_unapproved: "加班未事前核准",
  overtime_beyond_cap_unapproved: "超過月加班上限且未核准",
  regular_leave_work: "例假出勤",
  daily_over_12h: "單日工時超過 12 小時",
  monthly_ot_over_46h: "月加班超過 46 小時",
  seven_day_rule: "連續出勤超過 6 天",
};

/** 日級異常要顯示的文字：API 的 message；空白時用代碼對照的中文；都沒有就用代碼原文。 */
export function dayAnomalyText(anomaly: { code?: unknown; message?: unknown }): string {
  if (typeof anomaly.message === "string" && anomaly.message.trim()) return anomaly.message.trim();
  const code = typeof anomaly.code === "string" ? anomaly.code : "";
  const byCode = Object.prototype.hasOwnProperty.call(DAY_ANOMALY_FALLBACK_TEXT, code)
    ? DAY_ANOMALY_FALLBACK_TEXT[code as AnomalyCode]
    : undefined;
  return byCode ?? code;
}

/** 代碼也不認得時的通用說法。 */
export const MONTH_ANOMALY_GENERIC_TEXT = "本月出勤有一項需要留意的狀況";

const SEVERITY_ORDER: Record<AnomalySeverity, number> = { error: 0, warn: 1, info: 2 };

export interface MonthAnomalyItem {
  code: string;
  severity: AnomalySeverity;
  text: string;
}

/** 一筆月份級異常要顯示的文字：API 的 message；空白時用代碼對照的中文；代碼也不認得就用通用說法。 */
export function monthAnomalyText(anomaly: { code?: unknown; message?: unknown }): string {
  if (typeof anomaly.message === "string" && anomaly.message.trim()) return anomaly.message.trim();
  // hasOwnProperty：避免 constructor／toString 這類代碼撈到 Object.prototype 上的東西。
  const code = typeof anomaly.code === "string" ? anomaly.code : "";
  const byCode = Object.prototype.hasOwnProperty.call(MONTH_ANOMALY_FALLBACK_TEXT, code)
    ? MONTH_ANOMALY_FALLBACK_TEXT[code as AnomalyCode]
    : undefined;
  return byCode ?? MONTH_ANOMALY_GENERIC_TEXT;
}

/**
 * 要顯示的月份級異常：員工端（`"ess"`）拿掉只有 HR 能處理的項目（未設定薪資結構）；嚴重度不認得的當 info；
 * 依嚴重度排序（error → warn → info；同級維持 API 原順序，Array#sort 是穩定排序）。
 * 不是陣列、缺代碼又缺訊息的資料一律略過，不丟例外。
 */
export function visibleMonthAnomalies(
  list: readonly SheetAnomaly[] | null | undefined,
  audience: MonthAnomalyAudience,
): MonthAnomalyItem[] {
  if (!Array.isArray(list)) return [];
  const items: MonthAnomalyItem[] = [];
  for (const raw of list as readonly unknown[]) {
    if (!raw || typeof raw !== "object") continue;
    const anomaly = raw as { code?: unknown; severity?: unknown; message?: unknown };
    const code = typeof anomaly.code === "string" ? anomaly.code : "";
    const hasMessage = typeof anomaly.message === "string" && anomaly.message.trim() !== "";
    if (!code && !hasMessage) continue;
    if (audience === "ess" && HR_ONLY_MONTH_ANOMALIES.has(code)) continue;
    const severity: AnomalySeverity = anomaly.severity === "error" || anomaly.severity === "warn" ? anomaly.severity : "info";
    items.push({ code, severity, text: monthAnomalyText(anomaly) });
  }
  return items.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}
