import type { OvertimeSegment, RuleConfig } from "@hr/rules"
import type { MoneyPreviewError, SheetView } from "../../services/attendance-sheet-types.js"

/**
 * 兩張表（出勤統計表／薪資明細表）的輸入資料：由 services/employee-statements.ts 從系統各處讀來、
 * 正規化成這個形狀，再交給純函式 builder 排版。任何子資料讀不到都是 null（畫面顯示空白／「—」），不丟錯。
 */

export interface StatementCompany {
  name: string
  address: string
  /** 電話傳真整行（例「T:02-xxxx F:02-xxxx」）；沒有設定＝""。 */
  phone: string
  /** 公司統編（tenants.branding.taxId，2026-12-11）；沒有設定＝""／不帶。 */
  taxId?: string
}

export interface StatementEmployee {
  id: string
  name: string
  empNo: string | null
  title: string | null
  hireDate: string | null
  /** 身分類別（employees.employment_type；兼職＝投保薪資列加註「勞健保加保部分工時」）。舊呼叫端不帶。 */
  employmentType?: string | null
}

/**
 * 金額：優先取已產生的薪資單（payslips.breakdown，引擎的完整輸出）；沒有薪資單時退回月表的試算
 * （SheetView.money），試算沒有逐段加班費（segments＝null）與逐假別扣款（leaveByCode＝null）。
 */
export interface StatementMoney {
  source: "payslip" | "preview"
  /** 薪資單狀態（draft／finalized）；試算＝null。 */
  payslipStatus: string | null
  base: number
  hourlyWage: number
  /** 加班類給付的時薪基數（2026-11-08；月薪制含計入的固定津貼）；沒有＝同 hourlyWage。 */
  overtimeHourlyBase?: number
  /** 時薪制本俸逐日取整有開時：計薪正常工時分鐘合計（薪資單 breakdown／月表試算）。沒有＝不帶。 */
  hourlyRegularMinutes?: number
  overtimeBaseIncludesAllowances?: boolean
  overtimeBaseIncludesAttendanceBonus?: boolean
  overtimePay: number
  nightPay: number
  /** 全勤獎金實發（基準−扣款）。 */
  attendanceBonus: number
  /** 全勤被扣的金額（正值）。 */
  attendanceDeduction: number
  allowances: number
  adjustmentEarnings: number
  adjustmentDeductions: number
  adjustmentNonTaxable: number
  laborInsurance: number
  /** 薪資單當時記錄的勞保投保薪資（只有薪資單來源、且有記錄才帶）。 */
  laborInsuredSalary?: number
  /** 勞保計費日數（月中到職／離職，不足 30 日才帶）。 */
  laborInsuranceDays?: number
  /** 健保本月免繳（退保當月；只有這種情形才帶）。 */
  healthInsuranceExempt?: true
  healthInsurance: number
  /** 勞健保自付額由公司負擔的金額（個人開關；沒開＝不帶）。 */
  insuranceBorneByEmployer?: number
  pensionVoluntary: number
  advance: number
  leaveDeduction: number
  /**
   * 時薪制給薪假工資（含特休日出勤補足；已含在 gross，2026-12-15 起獨立列出）。只有時薪制有才帶；省略＝0。
   * 月薪／日薪沒有這欄，版面與以前相同。
   */
  hourlyLeavePay?: number
  /** hourlyLeavePay 裡「特休日出勤補足」的部分（給薪假工資＝hourlyLeavePay − 它）。沒有就不帶。 */
  ptoWorkTopUp?: number
  /** 假別 code → 扣款金額（正值）；試算＝null。 */
  leaveByCode: Record<string, number> | null
  lateEarlyDeduction: number
  gross: number
  totalDeductions: number
  /** 薪資單上的代墊支出（不進 gross）。 */
  expenses: number
  /** 引擎的實發（含代墊支出與不課稅補發）。 */
  netWithExpenses: number
  /** 逐段加班費（when × 倍率）；試算＝null。 */
  segments: OvertimeSegment[] | null
  /** 員工固定津貼應稅部分（已含在 gross；2026-11-08）。舊資料沒有＝0。 */
  fixedAllowancesTaxable?: number
  /** 員工固定津貼免稅部分（伙食費 2,400 內；不在 gross、含在 netWithExpenses）。 */
  fixedAllowancesTaxFree?: number
  /**
   * 調薪中（2026-11-17）：base 是新本薪；prevBase＝調薪前本薪（「薪資」欄／薪資明細表本薪列顯示它），
   * diff＝新−舊（另列「調薪差額」）。沒有調薪中＝undefined。
   */
  salaryRaise?: { prevBase: number; newBase: number; diff: number; since?: string }
  /** 免稅部分的逐筆名目（薪資單版從 breakdown.fixedAllowances 取；試算版沒有逐筆 → 以「伙食費」一筆呈現）。 */
  fixedAllowanceTaxFreeItems?: Array<{ name: string; amount: number }>
}

export interface StatementExpense {
  date: string
  amount: number
  description: string
  project: string | null
  /** 已送出、HR 尚未月結核銷（2026-11-10）。舊資料沒有＝已核銷。 */
  pending?: boolean
}

/** 報銷合計（含待核銷）與其中待核銷金額。 */
export function expenseTotals(items: StatementExpense[] | null | undefined): { total: number; pending: number } {
  let total = 0
  let pending = 0
  for (const e of items ?? []) {
    total += e.amount
    if (e.pending) pending += e.amount
  }
  return { total, pending }
}

export interface StatementSalaryInfo {
  laborInsuredSalary: number | null
  nhiDependents: number | null
  /** 投保薪資（勞保）調整歷程：生效日 ≤ 該月底的最近 3 筆、舊→新（2026-11-10；舊資料／表未套用＝空或沒有）。 */
  insuredAdjustments?: Array<{ effectiveOn: string; laborInsuredSalary: number }>
  /** 2026-11-17：薪資結構缺本薪或時薪（時薪制缺時薪；其他制兩者皆空／0）：引擎拒算，試算與跑薪資都會略過此人。 */
  wageBasisMissing?: boolean
  /**
   * 2026-11-17：以「目前」健保投保金額與眷屬數（直接輸入優先，否則明細投保中筆數）即時算出的員工自付健保費；
   * 沒有薪資結構／沒設保險規則＝null。出勤統計表拿它比對薪資單或核准快照的健保金額（healthMismatch）。
   */
  liveHealthInsurance?: number | null
}

/** 行事曆當日（tenant_calendar_days）：假日名稱（雙十節、颱風假…）與日別。 */
export interface StatementCalendarDay {
  dayType: string
  label: string | null
}

/** 某一天的一筆核准假單（請假單工作表用）。 */
export interface StatementLeaveDay {
  /** 假別名稱（特休、病假…）。 */
  name: string
  /** 當日請假起訖（租戶當地 'HH:MM'）；不可得＝null。 */
  start: string | null
  end: string | null
  hours: number | null
  reason: string | null
}

export interface StatementData {
  period: string
  tz: string
  employee: StatementEmployee
  company: StatementCompany | null
  attendance: SheetView | null
  money: StatementMoney | null
  /**
   * 2026-11-17：看得到金額卻沒有金額（money null）時的原因代碼；有金額、看不到金額或原因不明＝null／不帶。
   * 見 SheetView.previewError。
   */
  previewError?: MoneyPreviewError | null
  expenses: StatementExpense[] | null
  salary: StatementSalaryInfo | null
  /** 假別 code → 名稱（缺勤區「事假／病假」對應用）。 */
  leaveNames: Record<string, string>
  /** 備註列（晚餐規則）；由規則產生。 */
  mealNote: string
  /** 給付日期（規則 payroll.payDay：次月 N 日，依薪資制度；沒設定＝null）。 */
  payDate: string | null
  /** 加保日（系統目前沒有來源＝null）。 */
  insuredSince: string | null
  /** 該月行事曆覆寫（日期 → 日別／假日名稱）；讀不到＝null（假日判斷退回週末）。 */
  calendar?: Record<string, StatementCalendarDay> | null
  /** 該月核准假單逐日明細（日期 → 假單）；讀不到＝null。 */
  leaveDays?: Record<string, StatementLeaveDay[]> | null
  /**
   * 2026-12-11：該月份規則（表尾加班時段標題與倍率、時薪制「1-8」欄的逐日取整都照它）；讀不到＝null
   *（倍率退回舊的固定值、時薪制版型照分鐘計）。
   */
  rules?: RuleConfig | null
  /**
   * 2026-12-11：員工薪資制度（salary_structures.method，沒設定＝規則預設）。'hourly'＝出勤統計表改用時薪 Excel 版型；
   * 讀不到＝null（月薪版型）。與看不看得到金額無關。
   */
  payMethod?: string | null
}
