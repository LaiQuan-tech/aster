/**
 * Attendance sheet — shared view-model types for the P1 出勤月表 feature.
 *
 * This file is DB-schema-adjacent but intentionally framework-free: no
 * imports from @hr/db, no logic, just the shapes that the attendance-sheet
 * API endpoints and the frontend agent build against. Keeping it here
 * (rather than inline in a route handler) lets both sides start from the
 * same contract before either implementation exists.
 *
 * Field names mirror `packages/db/src/schema/attendance-sheets.ts` and
 * `attendance-sheet-days.ts` in camelCase; `SheetDayView`/`SheetView` are
 * the *computed* read shapes returned to the client (joined with employee/
 * project names, tier breakdowns, money), not 1:1 DB rows.
 */

/** Sheet-level approval state machine. See `SHEET_TRANSITIONS` below for legal moves. */
export type SheetStatus =
  | "draft"
  | "submitted"
  | "manager_reviewed"
  | "approved"
  | "locked"
  | "returned"

export type AnomalySeverity = "info" | "warn" | "error"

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
  /** M1：本月累計加班已超過 `overtime.monthlyCapHours`，這一天有分鐘落在上限外（info）。 */
  | "overtime_beyond_cap"
  /** M1：同上，且該日沒有已核准的加班單 → 超額時數不該逕自計入（error）。 */
  | "overtime_beyond_cap_unapproved"
  /**
   * 2026-11-01 加班事前核准制：休息日／國定假日出勤、或平日延長工時 > 0，而當天沒有已核准的加班單（error）。
   * 加班費照打卡算不受影響；加班單核准後重算即消失。
   */
  | "overtime_unapproved"
  | "consecutive_late"
  | "pending_leave_in_period"
  | "no_salary_structure"
  /** 2026-10-11：本月有遲到說明老闆還沒決定（視為影響全勤；warn）。 */
  | "late_reports_undecided"
  /** 2026-10-17 一例一休合規（services/compliance.ts）：依日曆連續出勤超過 6 天（跨月也算；error）。 */
  | "seven_day_rule"
  /** 例假出勤（勞基法第 40 條，加發一日工資＋補假，detail.compDayOwed；error）。 */
  | "regular_leave_work"
  /** 特休日出勤（已核准整天特休又有出勤，HR 處理該特休假單；warn）。 */
  | "pto_work"
  /** 單日正常＋延長工時超過 12 小時（休息日亦同；error）。 */
  | "daily_over_12h"
  /** 月延長工時（monthlyOvertimeAlertMinutes 口徑）累計跨過 46 小時的那一天（error）。 */
  | "monthly_ot_over_46h"

export interface SheetAnomaly {
  code: AnomalyCode
  severity: AnomalySeverity
  detail?: Record<string, unknown>
  message: string
}

/** One day row within a sheet, as returned to the client (computed view, not the raw DB row). */
export interface SheetDayView {
  date: string
  weekday: number
  /** regular_leave＝例假（一例一休，2026-10-17）、rest_day＝休息日、fixed_holiday＝國定假日。 */
  dayType: "workday" | "rest_day" | "regular_leave" | "fixed_holiday"
  firstIn: string | null
  lastOut: string | null
  workedMinutes: number
  lateMinutes: number
  earlyLeaveMinutes: number
  outingMinutes: number
  leaveMinutes: number
  leaveSummary: string | null
  wfh: boolean
  overtime: {
    computed: number
    override: number | null
    overrideReason: string | null
    /** Effective minutes after override (override ?? computed) — what payroll actually uses. */
    effective: number
    tier1: number
    tier2: number
    tier3: number
    /**
     * M1：這一天有多少有效加班分鐘落在「月加班上限」之外（依日期序歸給月底那幾天）。
     * `overtime.beyondCap='settle_separately'` 時這些分鐘不進薪資單的加班費，改記在
     * overtime_settlements 另行給付。核准前的舊快照沒有這欄，讀取端請當 0。
     */
    beyondCap: number
    /**
     * 2026-12-10：例假／國定假日「取高者」的計價基準（只有引擎有比較時才帶）。
     * basis='alternative'＝選中休息日／平日分段（tier1-3 照那條規則與實際分鐘切）；'statutory'＝給一日工資。
     * label 是畫面／匯出直接顯示的說明（例「依休息日分段計價」「例假：給一日工資」）。舊快照沒有這欄。
     */
    pricing?: { basis: "statutory" | "alternative"; label: string }
    /**
     * 2026-12-24 規則 overtime.excludeUnapproved（預設關）：當天沒有已核准加班單、未計入薪資的分鐘。
     * 有值時 effective／tier1-3＝0，computed 仍是打卡算出的原始分鐘（資料不刪）。
     */
    unapprovedExcluded?: number
  }
  /** 2026-12-24 休息日／例假／國定假日自動扣掉的休息分鐘（規則 attendance.offDayBreak）；沒扣＝沒有這欄。 */
  offDayBreakMinutes?: number
  content: string | null
  outingNote: string | null
  projectId: string | null
  projectName: string | null
  note: string | null
  anomalyAck: string | null
  anomalies: SheetAnomaly[]
  /**
   * 2026-10-17 晚餐勾選：`taken`＝當日最終值（月表手動值優先，否則下班卡勾選；null＝未填＝不扣）、
   * `source`＝manual（月表手動）｜punch（下班卡）｜null、`optIn`＝規則是「有勾才扣」（false 時畫面不顯示切換）。
   * 舊快照／舊版 API 沒有這欄。
   */
  dinner?: { taken: boolean | null; source: "manual" | "punch" | null; optIn: boolean }
  /**
   * 2026-12-11 凌晨（結算旗標；舊快照／未重新結算沒有）：`overtime`＝「加班那一段」∩ 00–06（只有開了「凌晨加班至少 2 倍」
   * 的員工才有）、`worked`＝逐段打卡落在 00–06 的出勤分鐘（出勤統計表「凌晨加班」欄）。
   */
  earlyMorning?: { overtime?: number; worked?: number }
}

/** Month-level rollups shown in the sheet header/summary row. */
export interface SheetTotals {
  attendanceDays: number
  workedMinutes: number
  lateMinutes: number
  earlyLeaveMinutes: number
  leaveMinutes: number
  leaveByType: Record<string, number>
  otTier1: number
  otTier2: number
  otTier3: number
  otTotal: number
  /**
   * M1：本月落在月加班上限之外的分鐘合計（= Σ days[].overtime.beyondCap）。
   * 舊快照沒有這欄，讀取端請當 0。
   */
  overtimeBeyondCapMinutes: number
  /** Which statutory monthly OT cap threshold this sheet is at/over, if any. */
  overtimeMonthlyAlert: "none" | `${number}`
  /**
   * M24：三個加班級距的欄名（由 `overtime.rules[when='weekday_ot'].tiers` 產生，
   * 預設規則＝`["前2小時", "超過2小時", "超過8小時"]`；2026-12-11 前為 ≤2h／3-8h／9-12h）。匯出 xlsx 與前端表頭都讀這裡，規則改了
   * 欄名就跟著改。舊快照／舊版 API 沒有這欄 → 讀取端退回預設字串。
   */
  otTierLabels?: string[]
  /**
   * 2026-12-11：各欄表頭的「計算備註＋計算邏輯」（依該月份規則參數產生；attendance-sheet-notes.ts）。
   * 後台月表的表頭 ⓘ 顯示；舊快照沒有這欄時，讀取時依該月份規則補上。
   */
  columnNotes?: Record<string, string>
}

/** 支出明細一列（與 lib/statements/types.ts StatementExpense 同形狀；本檔是 framework-free 合約，不引那個檔）。 */
export interface SheetExpenseItem {
  /** 發生日 'YYYY-MM-DD'。 */
  date: string
  amount: number
  /** 內容（報銷備註；沒有備註＝類別名稱）。 */
  description: string
  /** 專案名稱（申請時選的專案；沒有＝null）。 */
  project: string | null
  /** 已送出、HR 尚未月結核銷。 */
  pending?: boolean
}

/**
 * 時薪制員工的月表版型（2026-12-11 業主時薪 Excel：1-8｜9-10｜凌晨加班｜11-12）。只有薪資結構為時薪制、
 * 且呼叫端看得到金額（後台）時才帶；月薪制／舊版 API 沒有這欄。services/hourly-sheet-layout.ts 產生。
 */
export interface SheetHourlyLayout {
  /** 三個時數欄名（例 ["1-8", "9-10", "11-12"]；第三欄沒有＝"—"）。 */
  labels: [string, string, string]
  /** 費率倍率：[1, 平日加班第 1 段, 第 2 段]（沒有＝null）。 */
  multipliers: [number, number | null, number | null]
  /** 日期 → 「1-8」正常工時分鐘（＝薪資引擎計薪口徑）、「凌晨加班」00:00–06:00 分鐘（只顯示）。 */
  days: Record<
    string,
    {
      /** 「1-8」分鐘（＝segments[0]；舊欄位保留）。 */
      regularMinutes: number
      /** 三個時數欄（1-8／9-10／11-12）的分鐘；舊快照／舊 API 沒有 → 讀取端用 regularMinutes／tier1／tier2。 */
      segments?: [number, number, number]
      earlyMorningMinutes: number
      /**
       * 凌晨加班至少 2 倍（2026-12-11 個人開關）實際以 ×2 計的分鐘：已從 segments 的 9-10／11-12（與 tier3）移出，
       * 費率區另列「凌晨 ×2」。沒開／當天沒換＝沒有這欄。
       */
      earlyDoubledMinutes?: number
      /** 第 3 段（超過 8 小時加班）扣掉凌晨 ×2 後的分鐘（只有 earlyDoubledMinutes 有值時才帶）。 */
      tier3Minutes?: number
      /** 假日別備註（休息日出勤／國定假日出勤（依制度：加倍，至少一日／加發一日；看不到金額＝中性）／例假出勤（加發一日、補假））。 */
      remark?: string
      /** 非上班日的實際出勤分鐘（不含保底；三個時數欄不填，寫在備註）。 */
      holidayMinutes?: number
    }
  >
  /** 員工薪資制度（'hourly'／'monthly'…；費率區第一列：時薪制＝時薪、其他＝本薪）。 */
  payMethod?: string | null
  /** 費率區依當月實際出現的假日別加列。 */
  extraRates?: Array<{ label: string; multiplier: number; perDayHours?: number; amountBase: "wage" | "ot" }>
  /** 備註列的加班認定說明（依規則 overtime.rounding；例「上班超過8小時且加班滿30分鐘才算加班…」）。 */
  note: string
}

/** Money breakdown for the sheet (payroll-adjacent, but this module only carries the shape). */
export interface SheetMoney {
  /** Missing in pre-parity approval snapshots; do not infer from gross. */
  base?: number
  hourlyWage: number
  otPay: number
  otPayByTier: { tier1: number; tier2: number; tier3: number }
  nightPay?: number
  attendanceBonus?: number
  allowances?: number
  leaveDeduction: number
  /** 課稅補發（前期更正，已含在 gross；2026-12-15 起月表 xlsx 應發項目另列）。沒有就不帶。 */
  adjustmentEarnings?: number
  /** 時薪制給薪假工資（含特休日出勤補足；已含在 gross，2026-12-15）。只有時薪制有才帶。 */
  hourlyLeavePay?: number
  /** hourlyLeavePay 裡「特休日出勤補足」的部分。沒有就不帶。 */
  ptoWorkTopUp?: number
  lateEarlyDeduction: number
  laborInsurance: number
  /** 勞保計費日數（月中到職／離職，不足 30 日才帶）。 */
  laborInsuranceDays?: number
  /** 健保本月免繳（退保當月；只有這種情形才帶）。 */
  healthInsuranceExempt?: true
  healthInsurance: number
  /** 勞健保自付額由公司負擔的金額（個人開關；沒開＝不帶）。 */
  insuranceBorneByEmployer?: number
  pensionVoluntary: number
  advance: number
  gross: number
  totalDeductions: number
  expenses: number
  net: number
  netPlusExpenses: number
  /** 固定津貼的免稅部分（伙食費免稅額內；已含在 net／netPlusExpenses、不在 gross）。舊快照沒有＝0。 */
  fixedAllowancesTaxFree?: number
  /** 加班類給付的時薪基數（月薪制含計入加班基數的固定津貼）；與 hourlyWage 相同時沒有。 */
  overtimeHourlyBase?: number
  /** 時薪制本俸逐日取整有開時：計薪正常工時分鐘合計（本俸＝÷60×時薪）。沒開／非時薪制＝沒有。 */
  hourlyRegularMinutes?: number
  overtimeBaseIncludesAllowances?: boolean
  overtimeBaseIncludesAttendanceBonus?: boolean
  /**
   * 調薪中（2026-11-17）：base 是新本薪；prevBase＝調薪前本薪（出勤統計表「薪資」欄顯示它），diff＝新−舊。
   * 沒有調薪中不帶。
   */
  salaryRaise?: { prevBase: number; newBase: number; diff: number; since?: string }
}

/** 月表金額試算失敗的原因代碼（見 SheetView.previewError）。 */
export type MoneyPreviewError = "salary_structure_missing" | "salary_base_missing" | "preview_failed"

/** Full sheet view returned by GET /attendance-sheets/:id (and similar). */
export interface SheetView {
  id: string
  employeeId: string
  employeeName: string
  employeeNo: string | null
  /** Employee master hire date; optional for backward-compatible frozen snapshots. */
  hireDate?: string | null
  department: string | null
  title: string | null
  period: string
  status: SheetStatus
  managerEmpId: string | null
  managerName: string | null
  submittedAt: string | null
  managerReviewedAt: string | null
  approvedAt: string | null
  lockedAt: string | null
  returnedAt: string | null
  returnReason: string | null
  computedAt: string | null
  days: SheetDayView[]
  monthAnomalies: SheetAnomaly[]
  /** 2026-12-11：時薪制員工的月表版型（後台）；月薪制／看不到金額／舊版 API 沒有。 */
  hourlyLayout?: SheetHourlyLayout
  /**
   * 2026-12-24：時薪／兼職人員 → 畫面預設只顯示有紀錄的日子（正常打卡日也顯示）。兼職看身分類別；「時薪制」屬薪資資訊，
   * 只有看得到金額的視圖才據以帶（主管／會計看不到；本人由 GET /me 的 sparseDays 得知）。
   */
  sparseDays?: true
  /** 版型分流（2026-12-28）：正職月薪＝紙本欄位（日期/星期/起/迄/請假/加班/超過2/內容/外出）；
   *  時薪／兼職＝1-8 欄位。舊快照／舊版 API 沒有 → 前端退回 payMethod 判斷。 */
  layoutKind?: "fulltime" | "hourly"
  /** 公司統編（紙本備註「發票請打公司統編NO.…」；看得到金額時帶，沒填＝null）。 */
  companyTaxId?: string | null
  /**
   * 紙本下方「支出明細」（日期｜金額｜內容(單價含稅)｜專案名稱）：該月隨薪資給付的報銷（已核銷＋已送出待核銷）。
   * 即時讀取（核准快照不凍結）；看得到金額的視圖與本人查自己的月表才帶，讀取失敗／不該看＝不帶（畫面與 Excel 顯示「—」）。
   */
  expenseItems?: SheetExpenseItem[]
  totals: SheetTotals
  money: SheetMoney | null
  /**
   * 2026-11-17：money 為 null 的原因（只有即時試算會帶；凍結快照沒有）。
   * salary_structure_missing＝沒有薪資結構；salary_base_missing＝有結構但缺本薪或時薪（引擎拒算）；
   * preview_failed＝其他試算錯誤。有算出金額或沒要求金額＝null／不帶。
   */
  previewError?: MoneyPreviewError | null
  anomalyCount: { error: number; warn: number; info: number }
  /** True once status is 'locked' — UI should render read-only. */
  frozen: boolean
  /**
   * C4：這張月表被計算/凍結當下實際套用的規則版本號（來自 rule_configs.version，
   * 依 effective_from 依「這張表的 period」選版——不是「今天」的版本）。凍結
   * 後永久不變；尚未算過一次的全新草稿可能是 null。前端顯示「本月適用規則」
   * 要用這個權威值，不要自己依 period 重新推導 GET /rule-config/versions。
   */
  ruleConfigVersion: number | null
}

/**
 * Legal status transitions. Keys with an empty array are terminal from the
 * user-action side (`locked` only changes via a separate reopen/admin path,
 * not a normal transition — hence no entry back to `approved` here).
 */
export const SHEET_TRANSITIONS: Record<SheetStatus, SheetStatus[]> = {
  draft: ["submitted"],
  returned: ["submitted"],
  submitted: ["manager_reviewed", "returned"],
  manager_reviewed: ["approved", "returned"],
  approved: ["locked", "returned", "draft"],
  locked: [],
}
