/**
 * Domain types for the worktime + payroll engines.
 *
 * These are plain data shapes (no IO). Dates may be supplied either as native
 * `Date` objects or ISO-8601 strings; the engines normalise on the way in.
 */

import type { InsuranceCoverage, InsuredPeriod, InsuredSalaries } from "./insured-salary.js";
import type { FlexWindow, OvertimeWhen } from "./rules-schema.js";

/** A single in/out punch pair for one working day. */
export interface PunchPair {
  inAt: Date | string;
  outAt: Date | string;
}

/**
 * 班別定義。start/end 為 'HH:MM'。end < start 視為跨日班 (e.g. 22:00→06:00)。
 * breakMinutes 為不計薪的休息時間;breakStart 為午休開始 'HH:MM'(shifts.break_start,
 * 可省略)——午休落在哪一段由 lunch-window.ts 的三條規則決定 (有 breakStart 用它;
 * 涵蓋 12:00 用 12:00;其他沿用舊推算)。isNightShift 純標記用 (引擎以 night.window
 * 重疊計算夜間時數，不依賴此旗標)。
 */
export interface ShiftDef {
  start: string;
  end: string;
  breakMinutes: number;
  breakStart?: string | null;
  isNightShift?: boolean;
  /**
   * 彈性上班時窗 (attendance.flex;只有未排班的工作日由 flexShiftDef 帶):有值時遲到／早退
   * 改看時窗——上班卡晚於 startUntil 算遲到、應下班 = clamp(上班卡, startFrom, startUntil)
   * + workMinutes + 午休重疊;startFrom 前的打卡不算工時。start/end 不再用來判斷遲到早退。
   */
  flex?: FlexWindow | null;
}

/** 一段時間 (與 PunchPair 同一個時鐘:naive local Date 或 ISO 字串)。 */
export interface TimeInterval {
  from: Date | string;
  to: Date | string;
}

/**
 * 該日屬性 (由呼叫端依行事曆判定，引擎不需國定假日表):
 *   workday        工作日
 *   rest_day       休息日 (一例一休的「休」)
 *   regular_leave  例假 (一例一休的「例」;出勤需補假,見 AttendanceDay.compDayOwed)
 *   fixed_holiday  國定/固定假日
 */
export type DayType = "workday" | "rest_day" | "regular_leave" | "fixed_holiday";

/** DayType → 加班規則 when 的對應 (閉集合;worktime 與 payroll 兩個引擎共用)。 */
export const DAY_TYPE_TO_OVERTIME_WHEN: Record<DayType, OvertimeWhen> = {
  workday: "weekday_ot",
  rest_day: "rest_day",
  regular_leave: "regular_leave",
  fixed_holiday: "fixed_holiday",
};

/**
 * 這天的加班走哪條規則:特休日被叫回上班 (ptoWork) 計法同國定假日;其餘照 dayType。
 */
export function overtimeWhenFor(dayType: DayType, ptoWork?: boolean): OvertimeWhen {
  return ptoWork ? "fixed_holiday" : DAY_TYPE_TO_OVERTIME_WHEN[dayType];
}

export interface DayContext {
  /** ISO date 'YYYY-MM-DD' — 用來定位這天 (純標籤，不參與工時運算)。 */
  date: string;
  dayType: DayType;
  /**
   * W9 加班起算基準：這一天的「正常工時分鐘」。省略 = `payroll.dailyRegularHours
   * × 60`（法定 8 小時，`overtime.basis='regularHours'` 的行為）。
   * `overtime.basis='shift'` 時由呼叫端填「班表淨工時」(span − breakMinutes)，
   * 例如 14:00–22:00 休 60 分的班 → 420：做到 23:00 (淨 480) 就有 60 分加班，
   * 而不是照 8 小時算成 0。無排班的日子呼叫端仍應留空（退回法定 8 小時）。
   */
  regularMinutes?: number;
  /**
   * 當天**已核准**請假覆蓋的時段（與 punches 同一個時鐘）。遲到／早退不計這些時段，
   * 連同與它們相連的午休：日班上午請 09:00–12:00、13:00 到班 → 遲到 0（12:00–13:00
   * 是午休）；下午請 14:00–18:00、14:00 下班 → 早退 0。pending 的假單不要放進來。
   */
  leaveIntervals?: TimeInterval[];
  /**
   * 當天有打卡的休息段（break_in/break_out，呼叫端已從 punches 切掉）。只影響舊推算
   * （lunch-window 規則 3）的班別：不再固定扣 breakMinutes（否則扣兩次）。明確的午休
   * （規則 1、2）一律扣「在班區間與午休的重疊」，切掉的休息段本來就不在區間裡，不會重複扣。
   */
  punchedBreaks?: boolean;
  /**
   * 當天有用公司晚餐 (員工勾選)。overtime.mealBreak.mode='opt_in' 時只有 true 才扣晚餐;
   * mode='auto' (舊 config) 忽略此欄,照時數判斷。
   */
  dinnerTaken?: boolean;
  /**
   * 特休日被叫回上班。計法同國定假日 (整天工時都算加班、做 1 給 8、8h 後分段),
   * 不論 dayType 是什麼。呼叫端負責把那天的特休假單撤掉/不扣假。
   */
  ptoWork?: boolean;
  /**
   * 這位員工套用 Excel 計算口徑 (呼叫端以 excelCalcAppliesToMethod 判斷:範圍 'hourly' = 時薪制、'all' = 全部)。
   * 只在租戶開了出勤口徑選項時有作用 (attendance.hourlyLunchDeductMode / hourlyIgnoreFlexStartCutoff,2026-12-11);
   * 省略或 false = 現行算法。欄名沿用 hourlyPay (歷史名稱)。
   */
  hourlyPay?: boolean;
}

/**
 * 當日一筆請假 (由呼叫端自假單/假別主檔帶入,引擎不判假別)。
 *   code       假別代碼 (sick / personal / …),同 code 多筆在薪資單合併成一條
 *   minutes    請假分鐘
 *   deductRate 扣薪比例 0–1 (1 = 全扣、0.5 = 半薪、0 = 不扣薪但仍記錄)
 */
export interface LeaveEntry {
  code: string;
  minutes: number;
  deductRate: number;
  /**
   * 只對月薪制扣 (2026-11-17 無薪特殊假日):日薪制 (by_attendance_days) 本俸已只算有工時的天數、
   * 時薪制只付實際工時,再扣即重複扣。省略 = 照舊 (月薪制、日薪制都扣)。
   */
  monthlyOnly?: boolean;
  /**
   * 假別代碼在假別主檔查不到 (unspecified／unknown 等,2026-12-11)。時薪制當不給薪 (不加發給薪假工資);
   * 月薪制照 deductRate (呼叫端給 0) 不變。
   */
  unknownType?: boolean;
  /**
   * 月薪制請假扣款的時薪基數 (2026-12-24):"monthly_total" = (本薪 + 計入加班基數的固定津貼 + 當月全勤淨額) ÷ 240
   * (勞動條2字第1140149454號)。省略 = 只用本薪 (改版前已核准的月表快照照原算法,不重算)。
   */
  wageBase?: "monthly_total";
}

/**
 * 一天結算後的出勤結果 (worktime-engine 的輸出、payroll-engine 的輸入)。
 * 所有時間單位皆為「分鐘」。
 */
export interface AttendanceDay {
  date: string;
  /** 實際工時 = 在班時間 − 午休 (見 worktime-engine);不含休息分鐘。 */
  workedMinutes: number;
  /**
   * 遲到分鐘 = 班表 start 到第一次上班卡之間，扣掉午休與已核准請假覆蓋的時段 (早到為 0)。
   */
  lateMinutes: number;
  /**
   * 早退分鐘 = 最後一次下班卡到班表 end 之間，扣掉午休與已核准請假覆蓋的時段
   * (晚走為 0;rest_day / fixed_holiday 一律 0)。
   */
  earlyLeaveMinutes?: number;
  /**
   * 當日加班分鐘 (計薪用)。worktime-engine 的輸出已經過
   * 用餐扣除 → 取整 → 最低分鐘 → 保底時數 的管線;人工覆寫請直接改這欄。
   */
  overtimeMinutes: number;
  /**
   * 稽核用：系統算出的加班分鐘 (覆寫前的值)。worktime-engine 輸出時恆等於
   * overtimeMinutes;人工覆寫 overtimeMinutes 後兩者即出現差異。
   */
  overtimeMinutesComputed?: number;
  /**
   * 月加班超額另計 (overtime.beyondCap='settle_separately') 從 overtimeMinutes 扣掉的分鐘。
   * 這些分鐘仍是加班 (在另計表依倍率付),時薪制本俸的正常工時不可把它們以 1 倍算回去 (驗收 2026-12-11 B #3)。
   */
  overtimeBeyondCapMinutes?: number;
  /**
   * 假日出勤依 attendance.offDayBreak 自動扣掉的休息分鐘 (2026-12-10;已從 workedMinutes 扣除,只供顯示)。沒扣 = 省略。
   */
  offDayBreakMinutes?: number;
  /** 落在 night.window 內的分鐘 (可與 overtime 重疊)。 */
  nightMinutes: number;
  /** 當日請假 (呼叫端帶入;payroll-engine 據此算請假扣款)。 */
  leaves?: LeaveEntry[];
  /**
   * 老闆已決定這天的遲到「不影響全勤」(late_reports.attendance_decision = 'exempt')。
   * payroll-engine 算全勤獎金的累計遲到分鐘時略過這天;遲到早退扣款 (leave_deduction) 照算。
   * 沒決定或決定「影響」→ 省略 (照算)。
   */
  lateExempt?: boolean;
  dayType: DayType;
  /** 特休日被叫回上班 (DayContext.ptoWork 原樣帶出);payroll 據此改用國定假日規則。 */
  ptoWork?: boolean;
  /**
   * 有薪的公司休假日 (2026-11-17 有薪特殊假日,例:颱風假有薪) 且當天沒出勤:日薪制 (by_attendance_days)
   * 視為有出勤的一天、計入本俸天數。月薪制本來就不扣;時薪制不自動補 (HR 以加減項處理)。
   */
  paidDayOff?: boolean;
  /**
   * 例假出勤需補假的天數 (regular_leave 且當日加班分鐘 > 0 → 1;其餘省略)。
   * 只是標記,引擎不自動產生補假;payroll 會加總到 PayslipBreakdown.compDaysOwed。
   */
  compDayOwed?: number;
  /**
   * 這天已轉補休 (加班單選補休且核准) 的加班分鐘,由呼叫端帶入。payroll 從這天的加班費
   * 扣除:先扣當日倍率最低的段 (同倍率先扣較早的段),最多扣到當日加班分鐘為止。
   */
  compTimeMinutes?: number;
  /**
   * 當天有用公司晚餐 (結算時的最終值;呼叫端帶入,省略 = 未勾)。payroll-engine 只在例假 max_rest_day／
   * 國定假日 max_weekday 反推「實際加班分鐘」時用到 (與 worktime-engine 同一條晚餐扣除判斷)。
   */
  dinnerTaken?: boolean;
}

/** 計薪方式 (與 RuleConfig.payroll.method 對齊)。 */
export type PayrollMethod = "monthly" | "by_attendance_days" | "hourly";

/**
 * 員工的薪資結構。
 * hourlyWage 為加班/夜間/請假扣款折算的基準時薪;可省略 (或給 0),此時引擎以
 * baseSalary ÷ rules.payroll.hourlyWageDivisor 推算 (預設 ÷ 240)。兩者都沒有
 * 就無法折算 → computePayslip 丟錯。
 * baseSalary 供月薪制本俸;dailyWage 供按出勤天數制本俸。
 * method='hourly'(工讀生/Part-time,C5) 時 hourlyWage 兼作本俸基準:
 * 本俸 = Σ當月 (workedMinutes − overtimeMinutes) ÷ 60 × hourlyWage,加班/假日
 * 段只走加班費倍率一次;請假與遲到早退不另扣 (那些分鐘本俸沒付過)。此制不接受
 * 用 baseSalary ÷ divisor 反推時薪——未明示 hourlyWage(>0) 直接丟錯,不猜。
 * method 若提供則覆蓋 rules.payroll.method (允許個別員工不同制)。
 */
export interface SalaryStructure {
  method?: PayrollMethod;
  baseSalary?: number;
  dailyWage?: number;
  hourlyWage?: number;
  /** 勞保投保薪資。法定規則 (2026-01 起):未提供 = 依投保基數自動對級距、0 = 不在本公司投保;舊規則:未提供 = 不計。見 insured-salary。 */
  laborInsuredSalary?: number;
  /** 健保投保金額;未提供／0 的意思同勞保。 */
  healthInsuredSalary?: number;
  /** 健保眷屬人數 (本人不計);健保自付額 = 費率 × 自付比例 × (1 + 眷屬數)。 */
  nhiDependents?: number;
  /** 勞工自願提繳退休金比例 (0–0.06);以**勞退月提繳工資**為基數 (與雇主提撥同基數;2026-11-08 起,原為勞保投保薪資)。 */
  pensionVoluntaryRate?: number;
  /**
   * 勞退月提繳工資 (HR 申報值,整數元)。未提供 = 引擎自動算:(本薪 + 計入投保的固定津貼) 依勞退月提繳分級表向上取級距;
   * 沒有本薪 (時薪／日薪制) 時以勞保投保薪資為基數 (見 payroll-engine resolvePensionWage)。
   */
  pensionWage?: number;
  /**
   * 勞健保自付額由公司負擔 (2026-12-11 個人開關 employees.features.employerPaysInsurance):
   * 照算自付額但不從實發扣 (laborInsurance／healthInsurance = 0),金額改記在 insuranceBorneByEmployer。
   */
  employerPaysInsurance?: boolean;
  /** 不適用就業保險 (個人開關 employees.features.employmentInsuranceExempt;例:雇主):只扣勞保普通事故。已領勞保老年給付者不得再參加勞保 → laborInsuredSalary 設 0。 */
  employmentInsuranceExempt?: boolean;
  /** 在保期間 (預設 = 到職日、離職日);省略 = 整月在保。只影響法定勞健保的計費日數,不影響本薪。 */
  insuredPeriod?: InsuredPeriod;
  /** 是否適用勞退新制;預設 true。false (例:無永久居留的外籍員工) → 雇主提撥與勞工自提都為 0。 */
  pensionNewSystem?: boolean;
  /** 本期預支金額 (扣項)。 */
  advance?: number;
  /**
   * 調薪中 (2026-11-17,salary_raises):baseSalary 已是**新本薪** (本俸、請假／加班時薪、實領都用新的),
   * 但政府端投保調整未完成 → 勞健保投保薪資由呼叫端帶舊值;勞退自動算時以 prevBase 為基數 (舊級距)。
   * 薪資單 lines 的本俸列顯示 prevBase,另列「調薪差額」= 新 − 舊,breakdown.salaryRaise 記兩個數字。只對月薪制有效。
   */
  salaryRaise?: { prevBase: number; since?: string };
  /**
   * 約定週工時 (salary_structures.agreed_hours_per_week;2026-12-11)。只用在時薪制給薪假工資:每日可付請假分鐘上限 =
   * 週工時 ÷ 5 (部分工時勞工請假按「平均週工時 ÷ 40 × 8」比例)。省略／0 = 用 payroll.dailyRegularHours。
   */
  agreedHoursPerWeek?: number;
}

/**
 * 固定津貼的課稅方式 (2026-11-08):
 *   • taxable      應稅:全額併入應發 gross (扣繳基礎)
 *   • meal_exempt  伙食費:同一張薪資單所有伙食費**合計**每月 MEAL_ALLOWANCE_TAX_FREE_MONTHLY (2,400) 元以內免稅,
 *                  超過部分應稅 (所得稅法施行細則/財政部函釋的伙食費免稅額)
 */
export type FixedAllowanceTaxType = "taxable" | "meal_exempt";

/**
 * 員工固定津貼的引擎輸入 (當月有效的那幾筆;生效期間由呼叫端以 activeFixedAllowancesForPeriod 篩好)。
 * 資料來源是 employee_fixed_allowances 表 (HR 在「員工薪資保險資料」逐人維護)。
 */
export interface FixedAllowanceInput {
  /** 資料庫列 id;帶了就記進薪資單明細。 */
  id?: string;
  /** 給員工看的名稱,例「職務加給」「伙食津貼」。 */
  name: string;
  /** 月金額 (整數元,>= 0);0 的略過。 */
  amount: number;
  /**
   * 是否計入投保薪資 (勞健保／勞退提繳工資的經常性給與)。投保薪資留空 (系統自動) 時,
   * 用「底薪 + 計入投保津貼」對級距;有申報值時照申報值算,合計只用來在介面／薪資執行回應提示。
   */
  insurable: boolean;
  taxType: FixedAllowanceTaxType;
  /** 是否計入加班費時薪基數 (經常性給與;與課稅無關)。預設 true;只影響月薪制。 */
  overtimeBase?: boolean;
}

/** 薪資單上的一筆固定津貼 (引擎輸出,存進 payslips.breakdown.fixedAllowances)。 */
export interface PayslipFixedAllowanceLine {
  id?: string;
  name: string;
  /** 月金額 (整數元) = taxableAmount + taxFreeAmount。 */
  amount: number;
  insurable: boolean;
  taxType: FixedAllowanceTaxType;
  /** 計入加班費時薪基數。 */
  overtimeBase: boolean;
  /** 應稅部分 (已計入 gross)。 */
  taxableAmount: number;
  /** 免稅部分 (只有伙食費會有;不進 gross,直接加在 net)。 */
  taxFreeAmount: number;
}

/** computePayslip 的第 7 個參數 (選填的擴充輸入)。 */
export interface PayrollExtras {
  /** 本期有效的固定津貼。預設無。 */
  fixedAllowances?: readonly FixedAllowanceInput[];
  /** 計算月份 'YYYY-MM' (選勞退月提繳分級表／扣繳稅額表的版本用);省略 = 最新的一組。 */
  period?: string;
  /**
   * 所得稅代扣 (2026-12-27 業主決策:自動啟用、管理員可關閉)。
   * 省略 = 不扣 (引擎舊行為;API 層依公司設定預設啟用後才傳入)。
   * dependents = 配偶及受扶養親屬人數 (免稅額申報表);method table=查稅額表、flat5=未填申報表 5%。
   */
  incomeTax?: { enabled: boolean; method: "table" | "flat5"; dependents: number };
}

/** 薪資單逐項。amount 正為加項、負為扣項。 */
export interface PayslipLine {
  label: string;
  amount: number;
}

/**
 * 逐假別的請假彙總（2026-12-27 公司自訂假別薪資連動）：薪資明細要看得出
 * 「這個假別請了幾天、扣（或給）了多少錢」，不只是一條扣款總額。
 * 全薪假（扣款 0）也列——月薪制本來就不出扣款列，沒有這份彙總就看不到它。
 * 金額與 lines 對帳：月薪／日薪制 Σ deduction = leaveDeduction；
 * 時薪制 Σ paidAmount = hourlyLeavePay − (ptoWorkTopUp ?? 0)。
 */
export interface PayslipLeaveSummary {
  /** 假別代碼（leave_types.code；特殊假日是名稱代碼）。 */
  code: string;
  /** 假別中文名稱（API relabel 時補；引擎只知代碼，沒補就不帶）。 */
  name?: string;
  /** 本期請假分鐘（計薪口徑：monthlyOnly 對非月薪制不計）。 */
  minutes: number;
  /** 請假時數（分鐘 ÷ 60，四捨五入到小數 2 位）。 */
  hours: number;
  /** 請假天數（時數 ÷ 每日正常工時，四捨五入到小數 2 位）。 */
  days: number;
  /** 本期實際套用的扣薪比例（0 全薪／0.5 半薪／1 無薪；法定拆段時可能不只一個）。 */
  deductRates: number[];
  /** 請假扣款（正值；月薪／日薪制）。全薪假為 0。 */
  deduction: number;
  /** 給薪假工資（正值；時薪制，已含在 gross）。無薪假為 0。 */
  paidAmount: number;
}

/**
 * 薪資一次性加減項的輸入(前期更正:已匯款的月份不改原薪資單,於下月補發或扣回)。
 * 資料來源是 payroll_adjustments 表(HR 在薪資作業頁逐人維護),不是薪資結構——逐期事件,放進哪一期的薪資單
 * 由那一列的 period 決定。
 */
export interface PayrollAdjustment {
  /** 資料庫列 id;帶了就會記進薪資單明細,定稿前用它比對加減項有沒有異動。 */
  id?: string;
  /** 給員工看的名稱,例「補發 9 月加班費」。 */
  label: string;
  /** 帶正負號的金額,非 0:正=補發(加項)、負=扣回(減項)。 */
  amount: number;
  /** 是否屬薪資所得(補發的加項併入應發與扣繳基礎)。預設 true;false=不課稅的補發,只加在實發。 */
  taxable?: boolean;
  /** 更正的是哪個月('YYYY-MM'),薪資單顯示為「更正 YYYY-MM」。 */
  relatedPeriod?: string | null;
}

/**
 * 加減項在這張薪資單裡的歸屬:
 *   • earning     課稅的補發(正、taxable)→ 併入應發 gross、扣繳基礎
 *   • deduction   扣回(負,不論 taxable)→ 併入應扣 totalDeductions,只減實發
 *   • non_taxable 不課稅的補發(正、非 taxable)→ 不進 gross,直接加在實發(同代墊支出的稅務性質)
 */
export type PayslipAdjustmentTreatment = "earning" | "deduction" | "non_taxable";

/** 薪資單上的一筆加減項(引擎輸出,存進 payslips.breakdown.adjustments)。 */
export interface PayslipAdjustmentLine {
  id?: string;
  label: string;
  /** 帶正負號的金額(正=補發、負=扣回)。 */
  amount: number;
  taxable: boolean;
  /** 更正的月份 'YYYY-MM';沒有則 null。 */
  relatedPeriod: string | null;
  treatment: PayslipAdjustmentTreatment;
}

/**
 * 薪資單明細 (payroll-engine 的輸出)。所有欄位為金額。
 * gross = base + overtimePay + nightPay + attendanceBonus + allowances
 *         − attendanceDeduction
 * (attendanceDeduction 以正值表示扣了多少;已反映在 gross)。
 *
 * 注意 allowances 與 expenses 的差別 —— 兩者稅務性質相反,不可互換:
 *   • allowances 定額補貼 → **屬薪資所得**,進 gross,應計入投保薪資
 *   • expenses   實報實銷 → 非所得,不進 gross,直接加在實發
 */
export interface PayslipBreakdown {
  /** 本俸 (月薪 baseSalary 或 出勤天數×dailyWage)。 */
  base: number;
  /**
   * 調薪中 (2026-11-17):base 是新本薪;prevBase = 調薪前本薪 (出勤統計表「薪資」欄、薪資單本俸列顯示它),
   * diff = base − prevBase (薪資單另列「調薪差額」)。since = 調薪中起始月份 'YYYY-MM'。沒有調薪中不帶。
   */
  salaryRaise?: { prevBase: number; newBase: number; diff: number; since?: string };
  /** 與 base 同義的別名,保留供報表使用。 */
  regularPay?: number;
  /**
   * 本次計算實際採用的基準時薪:員工明示的 hourlyWage,或 baseSalary ÷
   * hourlyWageDivisor (四捨五入到小數 4 位,例 37000 ÷ 240 = 154.1667)。
   */
  hourlyWage: number;
  /**
   * 加班類給付 (加班費、夜間加給) 採用的時薪基數 (2026-11-08):月薪制 + 計入加班基數的固定津貼。
   * 只有與 hourlyWage 不同時才有;請假／遲到早退扣款仍用 hourlyWage。
   */
  overtimeHourlyBase?: number;
  /** 請假扣款採用的時薪基數 (見 LeaveEntry.wageBase);只有本期有請假扣款、且與 hourlyWage 不同時才帶。 */
  leaveHourlyBase?: number;
  /**
   * 時薪制本俸逐日取整 (payroll.hourlyDailyRounding) 有開時才帶:計薪的正常工時分鐘合計
   * (逐日 min(每日正常工時, 取整(工時 − 加班)) 加總;本俸 = 這個 ÷ 60 × 時薪)。
   */
  hourlyRegularMinutes?: number;
  /** overtimeHourlyBase 實際含固定津貼／全勤獎金 (供顯示文字區分來源;只在 overtimeHourlyBase 出現時帶)。 */
  overtimeBaseIncludesAllowances?: boolean;
  overtimeBaseIncludesAttendanceBonus?: boolean;
  /** 加班費現金總額 (compTime 的部分不計入此)。 */
  overtimePay: number;
  /** 夜間加給總額。 */
  nightPay: number;
  /** 全勤獎金實發 (base 扣掉階梯扣款後的全勤項;見 attendanceDeduction)。 */
  attendanceBonus: number;
  /** 全勤獎金被扣的金額 (正值)。 */
  attendanceDeduction: number;
  /** 定額補貼合計 (屬薪資所得,已計入 gross;見本介面開頭說明)。 */
  allowances: number;
  /**
   * 轉補休的加班分鐘 (不發現金,僅供 ledger):compTime=true 規則的整日分鐘
   * + 各日 AttendanceDay.compTimeMinutes 實際扣掉的分鐘。
   */
  compTimeMinutes: number;
  /** 例假出勤需補假的天數合計 (Σ AttendanceDay.compDayOwed);只有 > 0 時才有這個欄位。 */
  compDaysOwed?: number;
  /** 應發合計。 */
  gross: number;
  /** 加班費按加班別×倍率分段的逐段明細 (供薪資明細表逐列呈現)。 */
  overtimeSegments: OvertimeSegment[];
  /** 勞健保自付額由公司負擔的金額 (SalaryStructure.employerPaysInsurance;只有開了才帶)。 */
  insuranceBorneByEmployer?: number;
  /**
   * 法定勞健保的計算依據 (2026-12-24;薪資月份 2026-01 起才帶):採用版本、投保薪資與來源、勞保／就保各自的自付額。
   * 勞健保自付額由公司負擔時仍帶原始金額 (實扣看 laborInsurance／healthInsurance)。
   */
  insuredSalary?: InsuredSalaries & InsuranceCoverage & { effectiveFrom: string; laborOrdinaryPremium: number; employmentPremium: number };
  /** 投保薪資沒填又算不出投保基數、或填了負數 → 勞保或健保沒扣,要 HR 補資料。沒有就不帶。 */
  insuredSalaryMissing?: true;
  /** 勞保自付額 (正值;含就保)。 */
  laborInsurance: number;
  /** 健保自付額 (正值)。 */
  healthInsurance: number;
  /** 勞工自願提繳退休金 (正值)。 */
  pensionVoluntary: number;
  /** 本期預支 (正值)。 */
  advance: number;
  /** 所得稅代扣 (正值);沒有代扣 = 不帶。扣繳基礎 = 應發 − 勞退自提 − 請假扣款 − 遲到早退扣款 (不小於 0)。 */
  incomeTax?: number;
  /** 請假扣款 (正值) = Σ 請假分鐘 ÷ 60 × 時薪 × deductRate。 */
  leaveDeduction: number;
  /**
   * 時薪制給薪假工資 (2026-12-11):Σ 請假分鐘 ÷ 60 × 時薪 × (1 − deductRate),已含在 gross。
   * 只有時薪制且本期有給薪假時才帶;省略 = 0。
   */
  hourlyLeavePay?: number;
  /**
   * hourlyLeavePay 裡「特休日出勤補足」的部分 (2026-12-15):特休出勤日補到勞基法 §39 下限時,超過整天特休工資的差額
   * (明細另列「特休日出勤補足」)。已含在 hourlyLeavePay 與 gross;沒有就不帶。顯示端用 hourlyLeavePay − 它 = 給薪假工資。
   */
  ptoWorkTopUp?: number;
  /** 本期有假別代碼查不到 (unknownType) 的請假 → 時薪制當不給薪、月薪制當不扣薪,預覽提示「假別不明」。沒有就不帶。 */
  unknownLeaveCodes?: string[];
  /** 逐假別請假彙總（天數＋金額，見 PayslipLeaveSummary）。本期沒請假就不帶，舊薪資單輸出不變。 */
  leaveSummary?: PayslipLeaveSummary[];
  /**
   * 遲到早退扣款 (正值) = Σ(遲到 + 早退分鐘) ÷ 60 × 時薪;
   * 僅 rules.leave_deduction.lateEarly.enabled 時計,否則 0。
   */
  lateEarlyDeduction: number;
  /** 應扣合計 = 勞保 + 健保 + 自願提繳 + 預支 + 請假扣款 + 遲到早退扣款 (正值)。 */
  totalDeductions: number;
  /** 員工代墊支出 (加項;不計入 gross,直接加在實發)。 */
  expenses: number;
  /** 實發金額 = gross − totalDeductions + expenses (+ adjustmentNonTaxable)。 */
  net: number;
  /** 逐項稽核明細。 */
  lines: PayslipLine[];
  /**
   * 一次性加減項(前期更正)。**只有本期有加減項時才有這四個欄位**(舊薪資單沒有,讀的人都要容忍缺席)。
   * 對帳:
   *   gross           = … + adjustmentEarnings
   *   totalDeductions = … + adjustmentDeductions
   *   net             = gross − totalDeductions + expenses + adjustmentNonTaxable
   * 稅務處理:課稅的補發進 gross(併入扣繳基礎);扣回**只減實發、不減 gross**——已扣繳的稅不因這筆扣回而退,
   * 保守(不少扣),年度結算再調整。保險以投保薪資為基數,不受影響。
   */
  /** 課稅的補發合計(正值),已計入 gross。 */
  adjustmentEarnings?: number;
  /** 扣回合計(正值),已計入 totalDeductions。 */
  adjustmentDeductions?: number;
  /** 扣回合計中,追回的是已課稅所得(taxable)的部分(正值);其餘是追回不課稅的給付。只供工資清冊分欄,不影響計算。 */
  adjustmentDeductionsTaxable?: number;
  /** 不課稅的補發合計(正值),不進 gross、直接加在 net。 */
  adjustmentNonTaxable?: number;
  /** 每一筆加減項(依輸入順序)。 */
  adjustments?: PayslipAdjustmentLine[];
  /**
   * 固定津貼 (2026-11-08)。**只有本期有有效的固定津貼時才有這五個欄位** (舊薪資單、沒有津貼的員工都沒有)。
   * 對帳:
   *   gross = … + fixedAllowancesTaxable
   *   net   = gross − totalDeductions + expenses + adjustmentNonTaxable + fixedAllowancesTaxFree
   * 應稅部分併入 gross (扣繳基礎,與課稅補發同一個處理);伙食費免稅額內的部分不進 gross、直接加在實發。
   * 保費不受影響 (以投保薪資為基數);計入投保的合計見 fixedAllowancesInsurable,供 HR 核對投保級距。
   */
  fixedAllowances?: PayslipFixedAllowanceLine[];
  /** 固定津貼合計 (= 應稅 + 免稅)。 */
  fixedAllowancesTotal?: number;
  /** 固定津貼應稅部分合計,已計入 gross。 */
  fixedAllowancesTaxable?: number;
  /** 固定津貼免稅部分合計 (伙食費免稅額內,預設 3,000),不進 gross、直接加在 net。 */
  fixedAllowancesTaxFree?: number;
  /** 標記「計入投保薪資」的固定津貼合計 (只供提示,不影響保費)。 */
  fixedAllowancesInsurable?: number;
  /**
   * 雇主勞退提撥 (公司負擔,2026-11-08)。**不從員工實發扣除、不在 lines 裡**;只有適用勞退新制且月提繳工資 > 0 時才有。
   *   employerPension = round(pensionWage × employerPensionRate × 提繳日數 ÷ 30) (四捨五入到元;整月 = 30 日)
   * 勞工自提 pensionVoluntary 用同一個 pensionWage 當基數。
   */
  employerPension?: number;
  /** 本張薪資單採用的雇主提撥率 (比例,例 0.06)。 */
  employerPensionRate?: number;
  /** 勞退月提繳工資 (HR 申報值,或依分級表自動算)。 */
  pensionWage?: number;
  /** pensionWage 的來源:manual = 員工薪資資料有填;auto = 依分級表自動算。 */
  pensionWageSource?: "manual" | "auto";
  /** 勞退提繳日數 (0–29;月中到職／離職才有,整月不帶)。雇主提繳與勞工自提都按這個日數。 */
  pensionDays?: number;
  /** 只有「不適用勞退新制」時才有 (= false):雇主提撥與勞工自提都為 0。 */
  pensionNewSystem?: false;
  /** 員工薪資資料手填的月提繳工資原值 (有填才有;夾到分級表最高級之前的值)。草稿過期比對用。 */
  pensionWageInput?: number;
  /** 適用新制但算不出月提繳工資 (沒有手填、月薪制沒本薪、時薪／日薪制當月本俸為 0) → true;雇主提撥與自提都是 0,要人工確認。 */
  pensionWageMissing?: true;
}

/** 加班費的一個分段 (例:平日前 2 小時 1.334 倍)。 */
export interface OvertimeSegment {
  /** 加班別 (對應 RuleConfig.overtime.rules[].when)。 */
  when: OvertimeWhen;
  /** 該段倍率。 */
  multiplier: number;
  /** 該段時數 (小時)。 */
  hours: number;
  /** 該段金額。 */
  amount: number;
}
