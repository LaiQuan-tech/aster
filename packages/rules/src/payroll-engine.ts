/**
 * payroll-engine — 純函式。把一個月的 AttendanceDay[] + 員工薪資結構 + 規則,
 * 結算成可稽核的 PayslipBreakdown。無 IO。
 *
 * gross = 本俸 + 加班費 + 夜間加給 + 全勤獎金(已淨額化:base − 階梯扣款) + 定額補貼。
 * net   = gross − 應扣(勞保/健保/自願提繳/預支/請假扣款/遲到早退扣款) + 代墊支出。
 *
 * 時薪:員工明示 hourlyWage (>0) 優先;否則 本薪 ÷ payroll.hourlyWageDivisor
 * (預設 240,四捨五入到小數 4 位;亞斯特 37000 ÷ 240 = 154.1667)。
 *
 * 本俸依 method 三選一:'monthly' 本薪固定;'by_attendance_days' 出勤天數×日薪;
 * 'hourly'(工讀生/Part-time,C5) Σ當月「正常工時分鐘」÷60×時薪——此制的 hourlyWage
 * 必須明示且 >0,不接受用 baseSalary÷divisor 反推,沒填直接丟錯。
 *
 * 時薪制不重複給付、不重複扣款 (C5 驗收修正):
 *   • 正常工時分鐘 = workedMinutes − overtimeMinutes (下限 0)。worktime-engine 在
 *     例假/固定假把整天工時都放進 overtimeMinutes,所以假日出勤在本俸裡是 0 分鐘,
 *     只走下面「加班費」那條倍率一次;平日超過 dailyRegularHours 的段同理。
 *   • 請假扣款/遲到早退扣款對時薪制一律 0:本俸本來就只付有做的分鐘,沒做的分鐘
 *     沒付過,再扣一次就是雙扣。(月薪制/出勤天數制照舊。)
 *
 * 代墊支出刻意不進 gross:那是代收代付、非薪資所得,課稅基礎不同。
 *
 * 一次性加減項(前期更正,第 6 個參數 adjustments):已匯款的月份不改原薪資單,在下月薪資補發或扣回。
 *   • 課稅的補發(金額 > 0、taxable) → 進 gross,併入扣繳基礎(屬薪資所得)
 *   • 不課稅的補發(金額 > 0、非 taxable) → 不進 gross,只加在實發(稅務性質同代墊支出)
 *   • 扣回(金額 < 0,不論 taxable) → 進 totalDeductions,只減實發;**不減 gross**——已扣繳的稅不因這筆扣回而退,
 *     保守(不少扣),年度結算再調整。taxable 旗標對扣回的意義是「追回的是已課稅所得」,不改變本期計算,只用來讓
 *     工資清冊分欄列出(adjustmentDeductionsTaxable),年度申報時才知道全年應發合計裡有多少是已收回的
 *   • 保險以投保薪資為基數,不受影響
 * 每一筆都在 lines 與 adjustments 逐項列出,標題帶「(更正 YYYY-MM)」,薪資單任何一版(後台、員工、Email)都看得到。
 *
 * 固定津貼(第 7 個參數 extras.fixedAllowances,2026-11-08):HR 在員工薪資資料設定、每月自動帶入的津貼。
 *   • 應稅(taxable) → 全額進 gross(併入扣繳基礎),lines 列在 gross 之前,名稱即津貼名稱
 *   • 伙食費(meal_exempt) → 本張薪資單所有伙食費合計在免稅額內(規則 allowance.mealTaxFreeMonthly,預設 3,000)免稅:免稅部分不進 gross、只加在實發
 *     (lines 列在應扣之後,標「(免稅)」);超過部分應稅、進 gross(lines 標「(超過免稅額)」)
 *   • 保險以投保薪資為基數,不受影響;「計入投保」的合計放 fixedAllowancesInsurable 供 HR 核對級距
 *   沒有有效津貼的薪資單不會出現任何 fixedAllowances* 欄位(輸出與以前完全相同)。
 *
 * 加班時薪基數(2026-11-08 業主確認):月薪制的加班類給付 (平日延長、休息日、例假、國定假日／特休出勤——即所有
 * overtime 規則——以及夜間加給) 改用 overtimeHourlyBase = round4((本薪 + 當月有效且「計入加班費基數」的固定津貼)
 * ÷ hourlyWageDivisor);員工明示了 hourlyWage 的月薪制 = round4(明示時薪 + 該津貼合計 ÷ divisor)。
 * 遲到早退扣款維持原本的 hourlyWage (不含津貼);時薪制／日薪制不攤入津貼。沒有計入加班基數的津貼
 * → 與原本完全相同,且不出現 overtimeHourlyBase 欄位。
 * 全勤獎金計入加班基數(2026-11-11 業主決定;規則 overtime.includeAttendanceBonus,省略 = false,需明確設 true):月薪制再加上
 * 當月實際發放的全勤獎金淨額 (基準 − 遲到扣款) → round4((本薪 + 津貼 + 全勤淨額) ÷ divisor)。全勤只看遲到分鐘,
 * 不依賴加班費,引擎先算全勤再算加班/夜間,不會循環。淨額 0 (未獲全勤或未設定) → 不加,結果與原本相同。
 *
 * 請假扣款時薪(2026-12-24):月薪制 = (本薪 + 計入加班基數的固定津貼 + 當月實發全勤淨額) ÷ divisor
 * (勞動條2字第1140149454號:月工資總額含固定津貼與全勤,不含加班費)。只套用在帶 wageBase = "monthly_total" 的請假;
 * 改版前已核准的月表快照沒有這個標記 → 照原本只用本薪算。全勤獎金不因請假扣。
 *
 * 勞退(2026-11-08):月提繳工資 pensionWage = 員工薪資資料「勞退月提繳工資」(有填就照填),留空 = (本薪 + 計入投保的
 * 固定津貼) 依勞退月提繳分級表 (rules.pension.wageBrackets,依 extras.period 選版;內建 114／115 年版) 向上取級距;
 * 時薪／日薪制 (沒有月本薪) 以當月本俸為基數;算不出來標 pensionWageMissing。手填值夾到分級表最高級。雇主提撥 employerPension = round(pensionWage × rules.pension.employerRate
 * (預設 6%,允許 6%–100%)),不從實發扣除、不進 lines;勞工自提 pensionVoluntary = round(pensionWage × 自提率)
 * (**與雇主同基數**;原本用勞保投保薪資——高薪且有自提的員工實發會因此改變)。不適用勞退新制 (pensionNewSystem=false)
 * → 兩者都 0。
 */

import { nhiEmployeePremium, salaryWithholdingByTable, salaryWithholdingNoExemptionForm, withholdingTableFor } from "./tw-tax.js";
import { MEAL_ALLOWANCE_TAX_FREE_MONTHLY, insurableFixedAllowanceTotal } from "./fixed-allowances.js";
import { overtimeMinutesBeforeMinCharge } from "./worktime-engine.js";
import {
  resolveFixedHolidayPay,
  resolveHolidayPricing,
  resolveOvertimeIncludeAttendanceBonus,
  resolveHourlyDailyRounding,
  excelCalcAppliesToMethod,
  resolveHourlyWageDivisor,
  resolveLateEarlyDeductionEnabled,
  resolveOvertimeRule,
  resolveMealTaxFreeMonthly,
  resolvePensionEmployerRate,
  resolvePensionWageLevels,
  resolveRegularLeavePay,
  type OvertimeWhen,
  type RuleConfig,
} from "./rules-schema.js";
import { employeePremiums, insuranceCoverageFor, insuredBaseFor, pensionDaysFor, resolveInsuredSalaries, statutoryOfRules } from "./insured-salary.js";
import {
  overtimeWhenFor,
  type AttendanceDay,
  type FixedAllowanceInput,
  type OvertimeSegment,
  type PayrollAdjustment,
  type PayrollMethod,
  type PayrollExtras,
  type PayslipAdjustmentLine,
  type PayslipBreakdown,
  type PayslipFixedAllowanceLine,
  type PayslipLeaveSummary,
  type PayslipLine,
  type SalaryStructure,
} from "./types.js";

/**
 * 四捨五入到「分」(小數 2 位) 以消除浮點殘差,同時保留客戶既有薪資表的精度 ——
 * 該表的加班費/應發/實發都帶小數(例 47533.50),若在此就進位到整數元會與其歷史
 * 數字產生數角落差。要不要在發放時進位到整數元,是呈現層/付款層的決定。
 */
function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 加減項在薪資單上的顯示名稱:有更正月份就標「(更正 YYYY-MM)」,讓員工知道這筆補發/扣回對應哪個月。
 * 名稱本身已經寫了同樣的「更正 YYYY-MM」就不重複標。純函式,後台/員工/Email 三處顯示共用同一個規則。
 */
export function adjustmentDisplayLabel(label: string, relatedPeriod?: string | null): string {
  const name = label.trim();
  if (!relatedPeriod) return name;
  const tag = `更正 ${relatedPeriod}`;
  return name.includes(tag) ? name : `${name}(${tag})`;
}

/**
 * 固定津貼 → 每筆的應稅／免稅切分 (整數元)。純函式。
 * 伙食費 (meal_exempt) 依輸入順序吃每月免稅額 (mealTaxFreeMonthly,預設 3,000),吃完後的部分應稅;應稅津貼全額應稅。
 * 金額先四捨五入到元,<= 0 或非有限數字的略過。
 */
export function splitFixedAllowances(
  inputs: readonly FixedAllowanceInput[],
  mealTaxFreeMonthly: number = MEAL_ALLOWANCE_TAX_FREE_MONTHLY,
): PayslipFixedAllowanceLine[] {
  let mealExemptLeft = Math.max(0, Math.round(mealTaxFreeMonthly));
  const out: PayslipFixedAllowanceLine[] = [];
  for (const a of inputs) {
    const amount = Math.round(Number(a.amount));
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const taxType = a.taxType === "meal_exempt" ? "meal_exempt" : "taxable";
    let taxFreeAmount = 0;
    if (taxType === "meal_exempt") {
      taxFreeAmount = Math.min(amount, mealExemptLeft);
      mealExemptLeft -= taxFreeAmount;
    }
    out.push({
      ...(a.id ? { id: a.id } : {}),
      name: String(a.name ?? "").trim() || "固定津貼",
      amount,
      insurable: a.insurable === true,
      taxType,
      overtimeBase: a.overtimeBase !== false,
      taxableAmount: amount - taxFreeAmount,
      taxFreeAmount,
    });
  }
  return out;
}

/**
 * 雇主勞退提撥 = 月提繳工資 × 提撥率,四捨五入到元。提撥率先換成百萬分之一的整數再乘,
 * 避免 45,800 × 0.06 = 2748.0000000000005 這類浮點殘差在 .5 邊界上翻錯邊。
 */
export function employerPensionOf(pensionWage: number, rate: number, days = 30): number {
  if (!(pensionWage > 0) || !(rate > 0) || !(days > 0)) return 0;
  const ppm = Math.round(rate * 1_000_000);
  // 月中到職／離職:× 提繳日數 ÷ 30,先乘後除、最後取整一次。
  if (days < 30) return Math.round((Math.round(pensionWage) * ppm * days) / 30_000_000);
  return Math.round((Math.round(pensionWage) * ppm) / 1_000_000);
}

/**
 * 勞退月提繳工資 (整數元)。純函式。
 *   • salary.pensionWage > 0 (HR 申報值) → 照用,但夾到該月分級表最高級 (150,000);不在級距上也照用 (API／UI 只提醒)。
 *     source = manual
 *   • 否則 auto:月薪制 (且有本薪) 基數 = 本薪;時薪／日薪制 (或月薪制沒填本薪) 基數 = **當月本俸** (opts.actualBase:
 *     時薪 × 正常工時、出勤天數 × 日薪),再 + 計入投保的固定津貼,依該月適用的分級表取「≥ 基數的最小級距」
 *     (超過最高級取最高級)。基數 <= 0 → null (呼叫端標 pensionWageMissing,不靜默給 0)。
 */
export function resolvePensionWage(
  salary: SalaryStructure,
  fixedAllowances: readonly FixedAllowanceInput[],
  rules: RuleConfig,
  period?: string,
  opts: { method?: PayrollMethod; actualBase?: number } = {},
): { wage: number; source: "manual" | "auto" } | null {
  const date = period ? `${period}-01` : "9999-12-31";
  const { levels } = resolvePensionWageLevels(rules, date);
  const max = levels.length > 0 ? levels[levels.length - 1]! : Infinity;
  if (salary.pensionWage !== undefined && salary.pensionWage > 0) {
    return { wage: Math.min(Math.round(salary.pensionWage), max), source: "manual" };
  }
  const method = opts.method ?? salary.method ?? "monthly";
  // 調薪中 (2026-11-17):勞退提繳工資的申報同勞健保未完成 → 自動算以調薪前本薪為基數。
  const monthlyBase =
    method === "monthly" && salary.salaryRaise && salary.salaryRaise.prevBase > 0 ? salary.salaryRaise.prevBase : salary.baseSalary;
  const base =
    method === "monthly" && monthlyBase !== undefined && monthlyBase > 0
      ? monthlyBase
      : opts.actualBase !== undefined && opts.actualBase > 0
        ? opts.actualBase
        : 0;
  if (base <= 0) return null;
  const total = Math.round(base) + insurableFixedAllowanceTotal(fixedAllowances);
  if (levels.length === 0) return { wage: total, source: "auto" };
  for (const v of levels) if (v >= total) return { wage: v, source: "auto" };
  return { wage: max, source: "auto" };
}

/**
 * 加班類給付的時薪基數 (純函式):月薪制 + 當月有效且 overtimeBase !== false 的固定津貼 (> 0) 才調整,否則 = hourlyWage。
 *   • 沒明示時薪 → round4((本薪 + 津貼) ÷ divisor) (與 resolveHourlyWage 同一個捨入)
 *   • 明示時薪   → round4(明示時薪 + 津貼 ÷ divisor)
 * 時薪制／日薪制一律回 hourlyWage (津貼不攤入)。
 * attendanceBonus = 當月實發全勤獎金淨額;規則 overtime.includeAttendanceBonus (預設 false,設 true) 開啟且 > 0 時併入津貼合計。
 */
export function resolveOvertimeHourlyBase(
  salary: SalaryStructure,
  rules: RuleConfig,
  method: PayrollMethod,
  hourlyWage: number,
  fixedAllowances: readonly FixedAllowanceInput[],
  attendanceBonus = 0,
): number {
  if (method !== "monthly") return hourlyWage;
  const bonus =
    resolveOvertimeIncludeAttendanceBonus(rules) && Number.isFinite(attendanceBonus) && attendanceBonus > 0
      ? attendanceBonus
      : 0;
  const otAllowances = overtimeBaseAllowanceTotal(fixedAllowances) + bonus;
  if (otAllowances <= 0) return hourlyWage;
  const divisor = resolveHourlyWageDivisor(rules);
  if (salary.hourlyWage !== undefined && salary.hourlyWage > 0) return round4(salary.hourlyWage + otAllowances / divisor);
  if (salary.baseSalary !== undefined && salary.baseSalary > 0) return round4((salary.baseSalary + otAllowances) / divisor);
  return hourlyWage;
}

/**
 * 請假扣款的時薪基數 (純函式):與加班時薪基數同一套認定,但全勤淨額一律計入 (不看 includeAttendanceBonus 規則)。
 * 時薪制／日薪制回 hourlyWage。
 */
export function resolveLeaveHourlyBase(
  salary: SalaryStructure,
  rules: RuleConfig,
  method: PayrollMethod,
  hourlyWage: number,
  fixedAllowances: readonly FixedAllowanceInput[],
  attendanceBonus = 0,
): number {
  const withBonus: RuleConfig = { ...rules, overtime: { ...rules.overtime, includeAttendanceBonus: true } };
  return resolveOvertimeHourlyBase(salary, withBonus, method, hourlyWage, fixedAllowances, attendanceBonus);
}

/** 當月有效且「計入加班費基數」(overtimeBase !== false) 的固定津貼合計 (整數元;含伙食費,與課稅無關)。 */
export function overtimeBaseAllowanceTotal(fixedAllowances: readonly FixedAllowanceInput[]): number {
  return fixedAllowances.reduce((acc, a) => {
    const amount = Math.round(Number(a.amount));
    return acc + (a.overtimeBase !== false && Number.isFinite(amount) && amount > 0 ? amount : 0);
  }, 0);
}

/** 分鐘依單位取整 (時薪制本俸逐日取整用)。 */
function roundToUnit(minutes: number, unit: number, mode: "floor" | "ceil" | "round"): number {
  const q = minutes / unit;
  const n = mode === "floor" ? Math.floor(q + 1e-9) : mode === "ceil" ? Math.ceil(q - 1e-9) : Math.round(q);
  return n * unit;
}

/**
 * 時薪制某一天的「計薪正常工時」分鐘 (本俸用;出勤統計表「1-8」欄也用這支,確保顯示 = 實際計薪)。
 * 有開 payroll.hourlyDailyRounding:min(每日正常工時, 取整(工時 − 加班));沒開:max(0, 工時 − 加班) 照分鐘。
 * 不檢查薪資制度 (呼叫端負責只對時薪制呼叫)。
 */
export function hourlyRegularMinutesOfDay(workedMinutes: number, overtimeMinutes: number, rules: RuleConfig): number {
  const raw = Math.max(0, workedMinutes - overtimeMinutes);
  const rounding = resolveHourlyDailyRounding(rules);
  if (!rounding) return raw;
  const cap = Math.round(rules.payroll.dailyRegularHours * 60);
  return Math.min(cap, roundToUnit(raw, rounding.unitMinutes, rounding.mode));
}

/** 時薪專用:四捨五入到小數 4 位 (客戶薪資表「平日每小時工資額」的精度)。 */
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * 決定本次計算的基準時薪:員工明示的 hourlyWage (>0) 優先;否則以月薪本俸 ÷
 * hourlyWageDivisor 推算。兩者都沒有就無法折算加班/夜間/請假 → 丟錯,不猜。
 * (API 層對沒填時薪的員工會傳 0 進來,所以 0 視同「未明示」。)
 */
function resolveHourlyWage(salary: SalaryStructure, rules: RuleConfig): number {
  if (salary.hourlyWage !== undefined && salary.hourlyWage > 0) return salary.hourlyWage;
  if (salary.baseSalary !== undefined && salary.baseSalary > 0) {
    return round4(salary.baseSalary / resolveHourlyWageDivisor(rules));
  }
  throw new Error("payroll-engine: hourlyWage or baseSalary required");
}

/**
 * 保費專用:勞保局/健保署的保費是以「整數元」計收,不留小數。
 * 例 38,200 × 5.17% × 30% = 592.482 → 實際扣 592。
 */
function roundYuan(n: number): number {
  return Math.round(n);
}

/**
 * 全勤獎金:以「全月累計遲到分鐘」套階梯。tiers 由小到大,取第一個
 * lateMinutesUpTo === null(封頂) 或 totalLate <= lateMinutesUpTo 的階。
 * 回傳該階扣款 (找不到任何階則扣 0)。匯出給 late-attendance 判斷「是否因遲到失去全勤」。
 */
export function resolveAttendanceDeduction(
  totalLateMinutes: number,
  tiers: RuleConfig["attendance_bonus"]["tiers"],
): number {
  for (const tier of tiers) {
    if (tier.lateMinutesUpTo === null || totalLateMinutes <= tier.lateMinutesUpTo) {
      return tier.deduct;
    }
  }
  return 0;
}

/**
 * 一天的加班依某條規則計價:先把分鐘切成 (倍率, 時數) 的段,再扣已轉補休的分鐘,最後算錢。
 *   固定時薪制 (若設定) 覆蓋一切倍率:一段、倍率記 1、單價 flatHourly。
 *   無 tiers:一段單一倍率。
 *   有 tiers:累進分段,uptoHours 是「累計」上限,最後一段可省略代表無上限。
 * 已轉補休的分鐘 (加班單選補休且核准) 不發現金:從倍率最低的段先扣 (同倍率先扣較早的段),最多扣到
 * 當日加班時數。對員工最有利——高倍率的段留著發現金。
 */
export function priceOvertimeDay(
  rule: { multiplier: number; tiers?: { uptoHours?: number; multiplier: number }[] },
  minutes: number,
  compTimeMinutesWanted: number | undefined,
  hourlyWage: number,
  flatHourly: number | undefined,
): { segs: { multiplier: number; hours: number; amount: number }[]; compMinutes: number; amount: number } {
  const hours = Math.max(0, minutes) / 60;
  const segs: { multiplier: number; hours: number }[] = [];
  if (flatHourly !== undefined || !rule.tiers) {
    segs.push({ multiplier: flatHourly !== undefined ? 1 : rule.multiplier, hours });
  } else {
    let remaining = hours;
    let consumed = 0;
    for (const tier of rule.tiers) {
      if (remaining <= 0) break;
      const cap = tier.uptoHours ?? Infinity;
      const segHours = Math.min(remaining, cap - consumed);
      if (segHours <= 0) continue; // 這段的額度已被前面用完
      segs.push({ multiplier: tier.multiplier, hours: segHours });
      remaining -= segHours;
      consumed += segHours;
    }
  }

  let compMinutes = 0;
  const compMinutesWanted = Math.max(0, compTimeMinutesWanted ?? 0);
  if (compMinutesWanted > 0) {
    let compLeft = Math.min(compMinutesWanted / 60, hours);
    compMinutes = Math.round(compLeft * 60);
    const order = segs
      .map((seg, i) => ({ seg, i }))
      .sort((a, b) => a.seg.multiplier - b.seg.multiplier || a.i - b.i);
    for (const { seg } of order) {
      if (compLeft <= 0) break;
      const take = Math.min(seg.hours, compLeft);
      seg.hours -= take;
      compLeft -= take;
    }
  }

  const priced: { multiplier: number; hours: number; amount: number }[] = [];
  let amount = 0;
  for (const seg of segs) {
    if (seg.hours <= 1e-9) continue;
    const segAmount =
      flatHourly !== undefined ? seg.hours * flatHourly : seg.hours * hourlyWage * seg.multiplier;
    amount += segAmount;
    priced.push({ multiplier: seg.multiplier, hours: seg.hours, amount: segAmount });
  }
  return { segs: priced, compMinutes, amount };
}

/** 時薪制國定假日出勤「加倍」的倍率 (2026-12-11 驗收:寫死 ×2,不從租戶設定的倍率推算——設 2 不可變成 ×3)。 */
export const HOURLY_LEGAL_HOLIDAY_MULTIPLIER = 2;

/**
 * 時薪制國定假日的法定規則:8 小時內實際時數 × 2 (寫死)、不設保底;超過 8 小時照原規則的後續分段
 * (原規則沒有分段 = 超過的時數照原倍率)。呼叫端另與改版前算法 (加發一日:保底 8 小時 × 原規則) 取高者,
 * 任何時數都不比改版前少 (2026-12-11 驗收:做 1 小時不可從 1600 變 400)。
 */
function hourlyLegalHolidayRule(rule: NonNullable<ReturnType<typeof resolveOvertimeRule>>): NonNullable<ReturnType<typeof resolveOvertimeRule>> {
  const rest = rule.tiers && rule.tiers.length > 0 ? rule.tiers.slice(1) : [{ multiplier: rule.multiplier }];
  return {
    ...rule,
    multiplier: HOURLY_LEGAL_HOLIDAY_MULTIPLIER,
    minChargeHours: undefined,
    tiers: [{ uptoHours: 8, multiplier: HOURLY_LEGAL_HOLIDAY_MULTIPLIER }, ...rest] as NonNullable<typeof rule.tiers>,
  };
}

/**
 * 這天「實際做了幾分鐘」的加班 (不含做 1 給 8 的保底):overtimeMinutes 超過保底就是實際值
 * (含人工覆寫);等於／低於保底時以 workedMinutes 重跑管線前三步 (用餐扣除 → 取整 → 最低分鐘),
 * 不超過 overtimeMinutes (月加班超額另計扣掉的分鐘不會被加回來)。
 */
function actualOvertimeMinutes(
  day: AttendanceDay,
  minChargeHours: number | undefined,
  rules: RuleConfig,
): number {
  const minChargeMinutes = Math.round((minChargeHours ?? 0) * 60);
  if (day.overtimeMinutes > minChargeMinutes) return day.overtimeMinutes;
  const derived = overtimeMinutesBeforeMinCharge(day.workedMinutes, rules, day.dayType, undefined, {
    dinnerTaken: day.dinnerTaken,
    ptoWork: day.ptoWork,
  });
  return Math.min(day.overtimeMinutes, derived);
}

/**
 * 例假／國定假日「取高者」的比較基準 (2026-10-17 驗收修正:不讓員工因改制悄悄少領):
 *   • 例假 + overtime.regularLeavePay='max_rest_day' (預設) → 休息日規則 × 實際分鐘
 *   • 國定假日 (含特休出勤) + overtime.fixedHolidayPay='max_weekday' → 平日加班規則 × 實際分鐘 (整段工時)
 * 比較用的規則不存在、或是整條轉補休 (compTime) → null (只算法定)。比較用規則自己的保底照套。
 */
function alternativeOvertimeBasis(
  day: AttendanceDay,
  when: OvertimeWhen,
  rule: { minChargeHours?: number },
  rules: RuleConfig,
): { rule: NonNullable<ReturnType<typeof resolveOvertimeRule>>; minutes: number } | null {
  let altWhen: OvertimeWhen | null = null;
  if (when === "regular_leave" && resolveRegularLeavePay(rules) === "max_rest_day") altWhen = "rest_day";
  else if (when === "fixed_holiday" && resolveFixedHolidayPay(rules) === "max_weekday") altWhen = "weekday_ot";
  if (!altWhen) return null;
  const altRule = resolveOvertimeRule(rules, altWhen);
  if (!altRule || altRule.compTime) return null;
  let minutes = actualOvertimeMinutes(day, rule.minChargeHours, rules);
  if (minutes <= 0) return null;
  const altMin = altRule.minChargeHours ?? 0;
  if (altMin > 0) minutes = Math.max(minutes, Math.round(altMin * 60));
  return { rule: altRule, minutes };
}

/** 某天加班「實際被選中的計價基準」(月表分欄顯示用;見 overtimeDayPricingBasis)。 */
export interface OvertimeDayPricingBasis {
  /** 該日的法定規則 (overtimeWhenFor)。 */
  when: OvertimeWhen;
  /**
   * statutory = 用該日規則計價;alternative = 例假 max_rest_day 選中休息日分段、
   * 國定假日 max_weekday 選中平日加班分段 (取高者勝出)。
   */
  basis: "statutory" | "alternative";
  /** 有「取高者」比較時 = true (選中哪一邊都算);沒有比較 = false。 */
  compared: boolean;
  /** 實際計價那條規則的 when (alternative 時為 rest_day / weekday_ot)。 */
  pricedWhen: OvertimeWhen;
  /** 實際計價那條規則 (分欄照它的 tiers 切)。 */
  rule: NonNullable<ReturnType<typeof resolveOvertimeRule>>;
  /** 實際計價的分鐘數 (alternative 時是實際做的分鐘數,不含法定保底)。 */
  minutes: number;
}

/**
 * 月表分欄共用:這天的加班「computePayslip 實際會選哪條規則、算幾分鐘」。
 * 與 computePayslip 逐日迴圈用同一組 (未匯出的) priceOvertimeDay／alternativeOvertimeBasis,
 * 判斷「取高者」的條件也一樣;只回傳選擇結果,不算錢、不影響薪資。
 * 金額比較與時薪成正比,呼叫端沒給時薪時用 1 (選擇結果相同)。
 * 沒加班、沒有對應規則、或該規則整條轉補休 → null (呼叫端照該日規則顯示)。
 */
export function overtimeDayPricingBasis(
  day: AttendanceDay,
  rules: RuleConfig,
  hourlyWage = 1,
): OvertimeDayPricingBasis | null {
  if (day.overtimeMinutes <= 0) return null;
  const when = overtimeWhenFor(day.dayType, day.ptoWork);
  const rule = resolveOvertimeRule(rules, when);
  if (!rule || rule.compTime) return null;
  const flatHourly = rules.payroll.overtimeFlatHourly;
  const statutory: OvertimeDayPricingBasis = {
    when,
    basis: "statutory",
    compared: false,
    pricedWhen: when,
    rule,
    minutes: day.overtimeMinutes,
  };
  const alt = alternativeOvertimeBasis(day, when, rule, rules);
  if (!alt) return statutory;
  const chosen = priceOvertimeDay(rule, day.overtimeMinutes, day.compTimeMinutes, hourlyWage, flatHourly);
  const altPriced = priceOvertimeDay(alt.rule, alt.minutes, day.compTimeMinutes, hourlyWage, flatHourly);
  if (altPriced.amount > chosen.amount + 1e-9) {
    return { when, basis: "alternative", compared: true, pricedWhen: alt.rule.when, rule: alt.rule, minutes: alt.minutes };
  }
  return { ...statutory, compared: true };
}

export function computePayslip(
  days: AttendanceDay[],
  salary: SalaryStructure,
  rules: RuleConfig,
  /** 本期核准的員工代墊支出合計 (加項)。預設 0。 */
  expenses = 0,
  /**
   * 本期定額補貼合計 (油錢補貼這類「每月固定 X 元、不論實花」的給付)。
   * 預設 0。
   *
   * **與 expenses 稅務性質相反,不可互換**:定額補貼屬薪資所得
   * (所得稅法 §14 第 1 類含各種補助費),要進 gross、要併入扣繳、
   * 且應計入勞健保投保薪資。把它當代墊支出處理 = 不課稅 + 不計保
   * = 漏報薪資所得 + 高薪低報。
   *
   * 註:本函式不會因為補貼而自動調整保費 —— 投保薪資是另行申報的級距,
   * 不是從當月 gross 推算的。補貼是否使該員需重新申報投保薪資,
   * 由呼叫端依投保級距表判斷 (該表尚未匯入,見帳本待辦)。
   */
  allowances = 0,
  /**
   * 本期一次性加減項 (前期更正:下月補發或扣回)。預設無。處理規則見檔頭;金額為 0 或不是有限數字的略過。
   * 每筆在 lines 與 breakdown.adjustments 逐項列出,標題帶「(更正 YYYY-MM)」。
   */
  adjustments: readonly PayrollAdjustment[] = [],
  /** 擴充輸入:本期有效的固定津貼 (見檔頭)。預設無。 */
  extras: PayrollExtras = {},
): PayslipBreakdown {
  const method: PayrollMethod = salary.method ?? rules.payroll.method;
  // 時薪制(工讀生/Part-time,C5)不可退而求其次用 baseSalary÷divisor 猜時薪——
  // 明示時薪就是這個制度的定義本身,沒填視同設定錯誤,直接丟錯,不要讓薪資單
  // 默默算出一個「猜的」本俸。(一般制度仍走下面 resolveHourlyWage 的既有 fallback。)
  if (method === "hourly" && !(salary.hourlyWage !== undefined && salary.hourlyWage > 0)) {
    throw new Error("payroll-engine: hourly method requires salary.hourlyWage > 0");
  }
  const hourlyWage = resolveHourlyWage(salary, rules);
  const flatHourly = rules.payroll.overtimeFlatHourly;
  // --- 全勤獎金 (全月累計遲到 → 階梯扣款,從 base 扣) ----------------------
  // 先算:加班時薪基數可能含全勤淨額 (見檔頭);全勤只看遲到分鐘,不依賴加班費。
  // 老闆決定「不影響全勤」的遲到 (lateExempt) 不累計;沒決定 = 影響 (照算)。
  const totalLateMinutes = days.reduce((acc, d) => acc + (d.lateExempt ? 0 : d.lateMinutes), 0);
  const bonusBase = rules.attendance_bonus.base;
  const attendanceDeduction = resolveAttendanceDeduction(
    totalLateMinutes,
    rules.attendance_bonus.tiers,
  );
  const attendanceBonus = bonusBase - attendanceDeduction;

  // 加班類給付的時薪基數：月薪制＋計入加班基數的固定津貼＋全勤淨額（見檔頭）。請假／遲到早退扣款仍用 hourlyWage。
  const overtimeHourly = resolveOvertimeHourlyBase(
    salary,
    rules,
    method,
    hourlyWage,
    extras.fixedAllowances ?? [],
    attendanceBonus,
  );

  // 顯示用:加班時薪基數實際含哪些來源 (只有 overtimeHourlyBase 出現時才帶)。
  const otIncludesAllowances =
    method === "monthly" && overtimeBaseAllowanceTotal(extras.fixedAllowances ?? []) > 0;
  const otIncludesAttendanceBonus =
    method === "monthly" &&
    resolveOvertimeIncludeAttendanceBonus(rules) &&
    Number.isFinite(attendanceBonus) &&
    attendanceBonus > 0;

  const isHourly = method === "hourly";

  // --- 本俸 -------------------------------------------------------------
  // 出勤天數 = 當天有實際工時的天數 (by_attendance_days 制用)。
  // 有薪公司休假日 (paidDayOff,如有薪颱風假) 當天沒出勤也算一天 (2026-11-17)。
  const attendanceDays = days.filter((d) => d.workedMinutes > 0 || d.paidDayOff === true).length;
  // 時薪制本俸 = Σ 當月「正常工時分鐘」÷ 60 × 時薪。正常工時 = workedMinutes −
  // overtimeMinutes:加班段 (平日超時、例假/固定假整天) 只在下面加班費那條以倍率
  // 付一次,不可再以 1 倍算進本俸 (否則 10h 平日 = 10h×1 + 2h×1.34,雙重給付)。
  // overtimeMinutes 經最低分鐘/保底管線後可能大於 workedMinutes → 下限 0。
  // 時薪制本俸逐日取整 (payroll.hourlyDailyRounding,2026-12-11 對齊時薪 Excel;只有時薪制讀):每天正常工時 =
  // min(每日正常工時, 取整(workedMinutes − overtimeMinutes))。沒設定 = 照分鐘計 (下面原式,輸出與改版前相同)。
  // 套用範圍 payroll.excelCalcAppliesTo (省略 = 只有時薪制);本俸公式只有時薪制用到正常工時分鐘,其他制度只多帶 hourlyRegularMinutes。
  const hourlyRounding = excelCalcAppliesToMethod(rules, method) ? resolveHourlyDailyRounding(rules) : null;
  // 正常工時 = 工時 − 有效加班 (含超額另計的分鐘;那些分鐘在另計表付,不以 1 倍再算進本俸)。
  const regularMinutesOf = (d: AttendanceDay): number => {
    const ot = d.overtimeMinutes + (d.overtimeBeyondCapMinutes ?? 0);
    return hourlyRounding ? hourlyRegularMinutesOfDay(d.workedMinutes, ot, rules) : Math.max(0, d.workedMinutes - ot);
  };
  const totalRegularMinutes = days.reduce((acc, d) => acc + regularMinutesOf(d), 0);
  const base =
    method === "by_attendance_days"
      ? round(attendanceDays * (salary.dailyWage ?? 0))
      : isHourly
        ? round((totalRegularMinutes / 60) * hourlyWage)
        : round(salary.baseSalary ?? 0);

  // --- 加班費 / 補休 -----------------------------------------------------
  // 分段倍率是「逐日」套用的:勞基法的前 2 小時是指「當日」前 2 小時,不是當月。
  // 各日同 (when, multiplier) 的段會在最後合併成 overtimeSegments 供明細表列印。
  let overtimePay = 0;
  let compTimeMinutes = 0;
  const segmentAcc = new Map<string, OvertimeSegment>();

  const addSegment = (when: OvertimeWhen, multiplier: number, hours: number, amount: number) => {
    if (hours <= 0) return;
    const key = `${when}@${multiplier}`;
    const prev = segmentAcc.get(key);
    if (prev) {
      prev.hours += hours;
      prev.amount += amount;
    } else {
      segmentAcc.set(key, { when, multiplier, hours, amount });
    }
  };

  let compDaysOwed = 0;
  // 特休出勤日 (ptoWork) 一律付現金、不轉補休 (2026-12-15 驗收:勞基法 §39 特休日出勤給工資,§32-1 補休只適用延長工時
  // 與休息日)。當天忽略 AttendanceDay.compTimeMinutes,國定假日規則設 compTime 也照「不轉補休」的同一條規則計價。
  const rulesNoHolidayComp: RuleConfig = rules.overtime.rules.some((r) => r.when === "fixed_holiday" && r.compTime)
    ? { ...rules, overtime: { ...rules.overtime, rules: rules.overtime.rules.map((r) => (r.when === "fixed_holiday" && r.compTime ? { ...r, compTime: false } : r)) } }
    : rules;
  type DayPricing = { when: OvertimeWhen; compAll: number; chosen: ReturnType<typeof priceOvertimeDay> | null };
  /** 某天的加班計價 (逐日迴圈與特休出勤日「不切超額」重算共用)。null = 不計加班。 */
  const priceDay = (day: AttendanceDay): DayPricing | null => {
    if (day.overtimeMinutes <= 0) return null;
    const dayRules = day.ptoWork ? rulesNoHolidayComp : rules;
    const dayComp = day.ptoWork ? undefined : day.compTimeMinutes;
    // 特休出勤 (ptoWork) 走國定假日規則;例假沒設定規則時 resolveOvertimeRule 給法定預設。
    const when = overtimeWhenFor(day.dayType, day.ptoWork);
    const resolved = resolveOvertimeRule(dayRules, when);
    if (!resolved) return null; // 無對應規則 → 不計加班(亦不補休)
    if (resolved.compTime) return { when, compAll: day.overtimeMinutes, chosen: null }; // 轉補休,不發現金
    // 時薪制國定假日 (法定,2026-12-11):本俸不含這天 → 實際時數 ×2 (8 小時內),不套做 1 給 8 的保底。
    const hourlyHoliday = isHourly && when === "fixed_holiday" && resolveHolidayPricing(dayRules) === "legal";
    const rule = hourlyHoliday ? hourlyLegalHolidayRule(resolved) : resolved;
    const dayMinutes = hourlyHoliday ? actualOvertimeMinutes(day, resolved.minChargeHours, dayRules) : day.overtimeMinutes;
    if (dayMinutes <= 0) return null;

    // 法定 (該日規則) 的算法;例假 max_rest_day／國定假日 max_weekday 另算一個「比較用」的算法,取金額高者。
    let chosen = priceOvertimeDay(rule, dayMinutes, dayComp, overtimeHourly, flatHourly);
    // 國定假日照法定 (2026-12-11) 後,與改版前算法 (d3723d0:設定的原規則、含做 1 給 8 保底,按 overtimeMinutes) 取高者,
    // 任何時數、任何制度都不比改版前少領 (驗收:時薪制做 1 小時不可從 1600 變 400;設定倍率 2 的超過 8 小時也不可變少)。
    if (when === "fixed_holiday" && resolveHolidayPricing(dayRules) === "legal") {
      const configured = dayRules.overtime.rules.find((r) => r.when === "fixed_holiday");
      if (configured && !configured.compTime) {
        const legacy = priceOvertimeDay(configured, day.overtimeMinutes, dayComp, overtimeHourly, flatHourly);
        if (legacy.amount > chosen.amount + 1e-9) chosen = legacy;
      }
    }
    // 比較用基準的「實際分鐘」要用設定的規則 (含做 1 給 8 保底) 判斷:傳 resolved,不傳時薪國定假日拿掉保底的 rule——
    // 否則 overtimeMinutes 裡的保底分鐘會被當成實際分鐘,max_weekday 溢付 (2026-12-11 驗收 S4)。
    const alt = alternativeOvertimeBasis(day, when, resolved, dayRules);
    if (alt) {
      const altPriced = priceOvertimeDay(alt.rule, alt.minutes, dayComp, overtimeHourly, flatHourly);
      if (altPriced.amount > chosen.amount + 1e-9) chosen = altPriced;
    }
    return { when, compAll: 0, chosen };
  };
  // 特休出勤日「當天已付」的加班費,用「不切超額」口徑 (超過月上限另計的分鐘加回後重算;2026-12-15 驗收):
  // 有切超額的薪資單 + 另計 = 不切超額的薪資單,兩邊補差額相同。
  const ptoWorkOvertimePaid = new Map<AttendanceDay, number>();
  for (const day of days) {
    if ((day.compDayOwed ?? 0) > 0) compDaysOwed += day.compDayOwed!;
    if (day.ptoWork) {
      const beyond = day.overtimeBeyondCapMinutes ?? 0;
      const uncapped = beyond > 0 ? priceDay({ ...day, overtimeMinutes: day.overtimeMinutes + beyond, overtimeBeyondCapMinutes: 0 }) : null;
      const own = beyond > 0 ? uncapped : priceDay(day);
      ptoWorkOvertimePaid.set(day, own?.chosen?.amount ?? 0);
    }
    const priced = priceDay(day);
    if (!priced) continue;
    if (!priced.chosen) {
      compTimeMinutes += priced.compAll;
      continue;
    }
    const { when, chosen } = priced;
    compTimeMinutes += chosen.compMinutes;
    for (const seg of chosen.segs) {
      overtimePay += seg.amount;
      addSegment(when, seg.multiplier, seg.hours, seg.amount);
    }
  }
  // 只多不少(會議拍板):加班費總額無條件進位到整數元,絕不少給;進位差額補進金額最大的
  // 分段,使分段加總與總額一致。先 round 到分消除浮點殘差,避免 250.0000001 誤進位。
  overtimePay = Math.ceil(round(overtimePay));
  const overtimeSegments = [...segmentAcc.values()].map((s) => ({
    ...s,
    amount: round(s.amount),
  }));
  if (overtimeSegments.length > 0) {
    const segSum = round(overtimeSegments.reduce((acc, s) => acc + s.amount, 0));
    const diff = round(overtimePay - segSum);
    if (diff !== 0) {
      const largest = overtimeSegments.reduce((a, b) => (b.amount > a.amount ? b : a));
      largest.amount = round(largest.amount + diff);
    }
  }

  // --- 夜間加給 ----------------------------------------------------------
  const totalNightMinutes = days.reduce((acc, d) => acc + d.nightMinutes, 0);
  const nightPay = round(
    (totalNightMinutes / 60) * overtimeHourly * rules.night.multiplier,
  );

  // 全勤獎金已在加班時薪基數之前算好 (attendanceBonus)。

  // --- gross + 逐項稽核明細 ---------------------------------------------
  const baseLabel =
    method === "by_attendance_days" ? "本俸(出勤天數)" : method === "hourly" ? "本俸(時薪)" : "本俸(月薪)";
  // 調薪中 (2026-11-17):本俸列顯示調薪前本薪,緊接一列「調薪差額」(新 − 舊);兩列加總 = base,lines 加總 = gross 不變。
  const raise =
    method === "monthly" && salary.salaryRaise && salary.salaryRaise.prevBase >= 0 && round(salary.salaryRaise.prevBase) !== base
      ? { prevBase: round(salary.salaryRaise.prevBase), newBase: base, diff: round(base - round(salary.salaryRaise.prevBase)), ...(salary.salaryRaise.since ? { since: salary.salaryRaise.since } : {}) }
      : null;
  const lines: PayslipLine[] = raise
    ? [{ label: baseLabel, amount: raise.prevBase }, { label: "調薪差額", amount: raise.diff }]
    : [{ label: baseLabel, amount: base }];
  // 時薪制給薪假工資 (2026-12-11 法定假別):時薪制本俸只付實際工時,請假那段從未付過。給薪假 (特休、婚喪、公假、
  // 公傷病、產檢、陪產…) 依法工資照給、病假／生理假減半 → 加發 請假分鐘 ÷ 60 × 時薪 × (1 − deductRate);
  // 不給薪 (deductRate 1) 加 0。monthlyOnly (無薪特殊假日) 不算。月薪制／日薪制不變。
  // 防重複給付 (2026-12-11 驗收):
  //   • 特休日出勤 (ptoWork,2026-12-15 修正少付):勞基法 §39 下限 = 整天特休工資 + 原始出勤分鐘 ÷ 60 × 時薪。
  //     特休出勤日一律付現、不轉補休 (見上方加班迴圈);超額另計用「不切超額」口徑:下限不扣超額分鐘,「當天已付」
  //     用超額加回後重算的加班費 → 有切超額的薪資單 + 另計 = 不切超額的薪資單。
  //     當天已發的加班費 (國定假日規則;時薪制法定 ×2 的 1 倍即出勤時數的特休工資,含做 1 給 8、取高者) + 本俸
  //     不足下限的差額才補 → 補付 = max(0, 下限 − (當天加班費 + 當天本俸))。明細:不超過整天特休工資的部分依各假別
  //     比例列「給薪假工資(假別)」(每列 ≤ 該假別當天整天工資),超過的部分另列「特休日出勤補足」。
  //     不用「應到 − 出勤」的分鐘上限:加班取整／最低分鐘捨掉的分鐘沒拿到 ×2、holidayPricing='rule' ×1 時
  //     出勤分鐘也沒被加倍,用分鐘上限會低於法定下限 (2026-12-15 驗收)。整天出勤 (legal) 補 0 → 維持 2 日薪。
  //     「整天」= 當日應到分鐘 (有約定週工時時按比例,同下)。
  //   • 每天可付的請假分鐘 ≤ max(0, 當日應到分鐘 − 正常工時分鐘);請假與出勤重疊的部分不付兩次。
  //     當日應到分鐘:有約定週工時 (salary.agreedHoursPerWeek > 0) → 週工時 ÷ 5 (部分工時按「平均週工時 ÷ 40 × 8」比例);
  //     沒有 → payroll.dailyRegularHours。多筆假依扣薪比例由低到高先付 (對員工有利)。
  //   • 假別代碼查不到 (unknownType) → 當不給薪,另列在 unknownLeaveCodes 供預覽提示「假別不明」。
  let hourlyLeaveRaw = 0;
  const hourlyLeaveByCode = new Map<string, number>();
  let ptoWorkTopUpRaw = 0;
  const unknownLeaveCodes = new Set<string>();
  // 逐假別彙總（2026-12-27）：分鐘與實際套用的扣薪比例在下面兩條計薪路徑累計，
  // 金額在明細列定案後回填（與 lines 對帳，見 PayslipLeaveSummary）。
  const leaveSummaryAcc = new Map<string, { minutes: number; rates: Set<number> }>();
  const addLeaveSummary = (code: string, minutes: number, rate: number) => {
    if (!(minutes > 0)) return;
    const acc = leaveSummaryAcc.get(code) ?? { minutes: 0, rates: new Set<number>() };
    acc.minutes += minutes;
    acc.rates.add(Math.min(1, Math.max(0, rate)));
    leaveSummaryAcc.set(code, acc);
  };
  const agreedWeekly = salary.agreedHoursPerWeek !== undefined && salary.agreedHoursPerWeek > 0 ? salary.agreedHoursPerWeek : 0;
  const dayDueMinutes = agreedWeekly > 0 ? (agreedWeekly / 5) * 60 : Math.round(rules.payroll.dailyRegularHours * 60);
  for (const day of isHourly ? days : []) {
    for (const leave of day.leaves ?? []) if (leave.unknownType && !leave.monthlyOnly && leave.minutes > 0) unknownLeaveCodes.add(leave.code);
    const payable = (day.leaves ?? [])
      .filter((l) => !l.monthlyOnly && l.minutes > 0)
      .map((l) => ({ code: l.code, minutes: l.minutes, rate: l.unknownType ? 1 : l.deductRate }))
      .sort((a, b) => a.rate - b.rate);
    for (const l of payable) addLeaveSummary(l.code, l.minutes, l.rate);
    // 在 roomMinutes 內依扣薪比例由低到高付假薪,回傳各假別金額。
    const payLeaves = (roomMinutes: number): { code: string; amount: number }[] => {
      let room = Math.max(0, roomMinutes);
      const out: { code: string; amount: number }[] = [];
      for (const leave of payable) {
        if (room <= 0) break;
        const minutes = Math.min(leave.minutes, room);
        room -= minutes;
        const amount = (minutes / 60) * hourlyWage * Math.max(0, 1 - leave.rate);
        if (amount > 0) out.push({ code: leave.code, amount });
      }
      return out;
    };
    let paid: { code: string; amount: number }[];
    if (day.ptoWork) {
      const fullDay = payLeaves(dayDueMinutes);
      const leaveWageFullDay = fullDay.reduce((acc, p) => acc + p.amount, 0);
      paid = [];
      if (leaveWageFullDay > 0) {
        // 特休出勤日不轉補休 (全部付現);超額另計用「不切超額」口徑 → 下限 = 整天特休工資 + 原始出勤分鐘工資。
        const floor = leaveWageFullDay + (Math.max(0, day.workedMinutes) / 60) * hourlyWage;
        const already = (ptoWorkOvertimePaid.get(day) ?? 0) + (regularMinutesOf(day) / 60) * hourlyWage;
        const topUp = Math.max(0, floor - already);
        const leavePart = Math.min(topUp, leaveWageFullDay);
        if (leavePart > 1e-9) paid = fullDay.map((p) => ({ code: p.code, amount: (leavePart * p.amount) / leaveWageFullDay }));
        if (topUp - leavePart > 1e-9) {
          ptoWorkTopUpRaw += topUp - leavePart;
          hourlyLeaveRaw += topUp - leavePart;
        }
      }
    } else {
      paid = payLeaves(dayDueMinutes - regularMinutesOf(day));
    }
    for (const p of paid) {
      hourlyLeaveRaw += p.amount;
      hourlyLeaveByCode.set(p.code, (hourlyLeaveByCode.get(p.code) ?? 0) + p.amount);
    }
  }
  const hourlyLeavePay = round(hourlyLeaveRaw);

  if (overtimePay !== 0) lines.push({ label: "加班費", amount: overtimePay });
  if (nightPay !== 0) lines.push({ label: "夜間加給", amount: nightPay });
  if (hourlyLeavePay !== 0) {
    const start = lines.length;
    for (const [code, amount] of hourlyLeaveByCode) lines.push({ label: `給薪假工資(${code})`, amount: round(amount) });
    if (ptoWorkTopUpRaw > 1e-9) lines.push({ label: "特休日出勤補足", amount: round(ptoWorkTopUpRaw) });
    const drift = round(hourlyLeavePay - lines.slice(start).reduce((acc, l) => acc + l.amount, 0));
    if (drift !== 0) lines[lines.length - 1]!.amount = round(lines[lines.length - 1]!.amount + drift);
  }
  // breakdown.ptoWorkTopUp 用補過尾差後的明細列金額 (與後台明細列、其他出口一致;2026-12-15 驗收 C)。
  const ptoWorkTopUp = hourlyLeavePay !== 0 ? (lines.find((l) => l.label === "特休日出勤補足")?.amount ?? 0) : 0;
  // 全勤以「基準 − 扣款」兩條呈現,淨額即 attendanceBonus,且 lines 加總 = gross。
  lines.push({ label: "全勤獎金(基準)", amount: bonusBase });
  if (attendanceDeduction !== 0) {
    lines.push({ label: "全勤遲到扣款", amount: -attendanceDeduction });
  }

  // 定額補貼屬薪資所得,進 gross (與 expenses 的處理刻意不同,見參數說明)。
  const allowancesTotal = round(allowances);
  if (allowancesTotal !== 0) lines.push({ label: "定額補貼", amount: allowancesTotal });

  // 一次性加減項 (前期更正):依正負與課稅分三種歸屬,見檔頭。金額先取到分;0/非有限數字略過。
  const adjustmentLines: PayslipAdjustmentLine[] = [];
  let adjustmentEarnings = 0;
  let adjustmentDeductions = 0;
  let adjustmentDeductionsTaxable = 0;
  let adjustmentNonTaxable = 0;
  for (const adj of adjustments) {
    const amount = round(Number(adj.amount));
    if (!Number.isFinite(amount) || amount === 0) continue;
    const taxable = adj.taxable !== false;
    const treatment = amount < 0 ? "deduction" : taxable ? "earning" : "non_taxable";
    adjustmentLines.push({
      ...(adj.id ? { id: adj.id } : {}),
      label: String(adj.label ?? "").trim() || "加減項",
      amount,
      taxable,
      relatedPeriod: adj.relatedPeriod ?? null,
      treatment,
    });
    if (treatment === "earning") adjustmentEarnings += amount;
    else if (treatment === "deduction") {
      adjustmentDeductions += -amount;
      // 追回的是已課稅所得（taxable）還是不課稅的給付：不影響本期怎麼算（一律只減實發、不減 gross），
      // 但工資清冊要分欄列出，年度申報才有資料可以調整。
      if (taxable) adjustmentDeductionsTaxable += -amount;
    } else adjustmentNonTaxable += amount;
  }
  adjustmentEarnings = round(adjustmentEarnings);
  adjustmentDeductions = round(adjustmentDeductions);
  adjustmentDeductionsTaxable = round(adjustmentDeductionsTaxable);
  adjustmentNonTaxable = round(adjustmentNonTaxable);
  const adjustmentLine = (a: PayslipAdjustmentLine): PayslipLine => ({
    label: adjustmentDisplayLabel(a.label, a.relatedPeriod),
    amount: a.amount,
  });
  // 課稅的補發跟定額補貼一樣在 gross 之前進 lines,「lines 加總 = gross」的對帳維持成立。
  for (const a of adjustmentLines) if (a.treatment === "earning") lines.push(adjustmentLine(a));

  // 固定津貼:應稅部分在 gross 之前進 lines;免稅部分 (伙食費 2,400 內) 放到應扣之後,同不課稅補發的位置。
  const fixedLines = splitFixedAllowances(extras.fixedAllowances ?? [], resolveMealTaxFreeMonthly(rules));
  let fixedTaxable = 0;
  let fixedTaxFree = 0;
  let fixedInsurable = 0;
  for (const f of fixedLines) {
    fixedTaxable += f.taxableAmount;
    fixedTaxFree += f.taxFreeAmount;
    if (f.insurable) fixedInsurable += f.amount;
    if (f.taxableAmount > 0) {
      lines.push({ label: f.taxFreeAmount > 0 ? `${f.name}(超過免稅額)` : f.name, amount: f.taxableAmount });
    }
  }

  const gross = round(
    base + overtimePay + nightPay + hourlyLeavePay + attendanceBonus + allowancesTotal + adjustmentEarnings + fixedTaxable,
  );

  // --- 請假扣款 / 遲到早退扣款 (扣項,不動 gross) ---------------------------
  // 請假扣款 = Σ 請假分鐘 ÷ 60 × 請假時薪 × deductRate;比例由呼叫端隨每筆帶入
  // (事假 1、病假 0.5…),同 code 合併成一條明細。總額以未取整的合計四捨五入到分,
  // 逐 code 明細各自取整後,若與總額差 1 分則調整最後一條,確保 lines 加總對得上。
  // 時薪制 (isHourly) 不扣:本俸只付實際工作分鐘,請假的分鐘從未付過,再扣即雙扣。
  const leaveHourlyTotal = resolveLeaveHourlyBase(salary, rules, method, hourlyWage, extras.fixedAllowances ?? [], attendanceBonus);
  let usedLeaveTotal = false;
  const leaveByCode = new Map<string, number>();
  let leaveRaw = 0;
  for (const day of isHourly ? [] : days) {
    for (const leave of day.leaves ?? []) {
      // monthlyOnly (無薪特殊假日):日薪制本俸已少算那一天,不再扣 (2026-11-17)。
      if (leave.monthlyOnly && method !== "monthly") continue;
      // 全薪假（扣款 0）也要進彙總；假別不明月薪制同樣要提醒（照不扣薪計）。
      addLeaveSummary(leave.code, leave.minutes, leave.deductRate);
      if (leave.unknownType && leave.minutes > 0) unknownLeaveCodes.add(leave.code);
      const total = leave.wageBase === "monthly_total";
      const amount = (leave.minutes / 60) * (total ? leaveHourlyTotal : hourlyWage) * leave.deductRate;
      if (amount === 0) continue;
      if (total) usedLeaveTotal = true;
      leaveRaw += amount;
      leaveByCode.set(leave.code, (leaveByCode.get(leave.code) ?? 0) + amount);
    }
  }
  const leaveDeduction = round(leaveRaw);
  const leaveLines: PayslipLine[] = [];
  for (const [code, amount] of leaveByCode) {
    const rounded = round(amount);
    if (rounded === 0) continue; // 不足 1 分的碎數併進下方 drift 調整,不出空行
    leaveLines.push({ label: `請假扣款(${code})`, amount: -rounded });
  }
  if (leaveLines.length > 0) {
    const linesSum = round(leaveLines.reduce((acc, l) => acc + l.amount, 0));
    const drift = round(-leaveDeduction - linesSum);
    if (drift !== 0) {
      const last = leaveLines[leaveLines.length - 1]!;
      last.amount = round(last.amount + drift);
    }
  }
  // 逐假別彙總定案：金額取明細列的定案值（尾差調整後），Σ 與 leaveDeduction／
  // hourlyLeavePay 對得上；沒出明細列的假別（全薪、無薪時薪）金額就是 0。
  const leaveSummary: PayslipLeaveSummary[] = [...leaveSummaryAcc.entries()].map(([code, acc]) => {
    const hours = Math.round((acc.minutes / 60) * 100) / 100;
    const dailyHours = rules.payroll.dailyRegularHours > 0 ? rules.payroll.dailyRegularHours : 8;
    return {
      code,
      minutes: acc.minutes,
      hours,
      days: Math.round((hours / dailyHours) * 100) / 100,
      deductRates: [...acc.rates].sort((a, b) => a - b),
      deduction: 0 - (leaveLines.find((l) => l.label === `請假扣款(${code})`)?.amount ?? 0),
      paidAmount: lines.find((l) => l.label === `給薪假工資(${code})`)?.amount ?? 0,
    };
  });

  // 遲到早退扣款 = Σ(遲到 + 早退分鐘) ÷ 60 × 時薪;只在規則開啟時計。
  // (與全勤階梯扣款是兩回事:那個扣的是全勤獎金,這個扣的是本俸。)
  // 時薪制不扣:遲到/早退的分鐘不在 workedMinutes 裡,本俸已經少付了,不再扣。
  const lateEarlyMinutes = days.reduce(
    (acc, d) => acc + d.lateMinutes + (d.earlyLeaveMinutes ?? 0),
    0,
  );
  const lateEarlyDeduction =
    !isHourly && resolveLateEarlyDeductionEnabled(rules)
      ? round((lateEarlyMinutes / 60) * hourlyWage)
      : 0;

  // --- 應扣項目 ----------------------------------------------------------
  // 保費以「投保薪資」為基數(非本俸)。缺任一設定就當 0,不臆測。
  const ins = rules.insurance;
  // 法定規則 (薪資月份 2026-01 起,規則帶 insurance.statutory):投保薪資與保費都由 insured-salary 算。
  const statutory = statutoryOfRules(rules);
  const insured = statutory
    ? resolveInsuredSalaries(salary, insurableFixedAllowanceTotal(extras.fixedAllowances ?? []), statutory, { method })
    : null;
  // 月中到職／離職:勞保、就保按在保日數,健保整月或免繳 (insuranceCoverageFor)。
  const coverage = insuranceCoverageFor(extras.period, salary.insuredPeriod);
  const premiums = statutory && insured ? employeePremiums(insured, statutory, salary.nhiDependents ?? 0, coverage) : null;
  const unresolved = (source: string | undefined) => source === "missing" || source === "invalid";
  const insuredSalaryMissing =
    (coverage.laborDays > 0 && unresolved(insured?.laborSource)) || (coverage.healthCharged && unresolved(insured?.healthSource));
  const laborInsuranceRaw = premiums
    ? premiums.labor
    : ins && salary.laborInsuredSalary
      ? roundYuan(salary.laborInsuredSalary * ins.labor.rate * ins.labor.employeeShare)
      : 0;
  // 健保自付額含眷屬:本人 + 計費眷口數。
  // 一律走 tw-tax 的 nhiEmployeePremium,那裡有健保法定的 3 口上限裁切
  // (第 4 口起免繳)。先前此處自行相乘且未裁切,與 tw-tax 兩份實作不一致——
  // 眷屬 4 口以上會多扣。裁切邏輯只留一份,避免再次分岔。
  const healthInsuranceRaw = premiums
    ? premiums.health
    : ins && salary.healthInsuredSalary
      ? nhiEmployeePremium(
          salary.healthInsuredSalary,
          salary.nhiDependents ?? 0,
          ins.health.rate,
          ins.health.employeeShare,
        )
      : 0;
  // 勞健保自付額由公司負擔 (個人開關):不從實發扣,金額另記 insuranceBorneByEmployer。
  const employerPaysInsurance = salary.employerPaysInsurance === true;
  const laborInsurance = employerPaysInsurance ? 0 : laborInsuranceRaw;
  const healthInsurance = employerPaysInsurance ? 0 : healthInsuranceRaw;
  // 勞退:雇主提撥與勞工自提同一個基數 (月提繳工資);不適用新制 → 都 0。
  const pensionNewSystem = salary.pensionNewSystem !== false;
  // 提繳日數 (薪資月份 2026-01 起才按日;更早維持整月):到職日起至離職當日止,離職後的月份 = 0。
  const pensionDays = statutory ? pensionDaysFor(extras.period, salary.insuredPeriod) : 30;
  // 時薪／日薪制的當月本俸只含在職那幾天 → 先換算整月工資再對級距、按日數計,才不會折兩次:
  // 日薪制 = 日薪 × 30;時薪制 = 時薪 × 約定週時數 × 52 ÷ 12;沒有約定時數才用當月工資 ÷ 提繳日數 × 30 估算
  // (勞動部:未全月在職者以日薪 × 30 換算月薪資後對級距,再按提繳日數計收 https://www.mol.gov.tw/1607/28690/87756/87796/87812/)。
  const actualBase = base + hourlyLeavePay;
  const agreedMonthly = method === "by_attendance_days" ? (salary.dailyWage ?? 0) * 30 : (insuredBaseFor({ ...salary, method }) ?? 0);
  const partialMonth = pensionDays > 0 && pensionDays < 30;
  const monthlyActualBase = !partialMonth || actualBase <= 0 ? actualBase : agreedMonthly || (actualBase * 30) / pensionDays;
  const pension = pensionNewSystem
    ? // 時薪制給薪假工資也是當月工資 (2026-12-11 驗收):勞退自動算的基數 = 本俸 + 給薪假工資 (月薪制不受影響)。
      resolvePensionWage(salary, extras.fixedAllowances ?? [], rules, extras.period, { method, actualBase: monthlyActualBase })
    : null;
  const pensionWage = pension?.wage ?? 0;
  // 勞工自提基數 (rules.pension.selfContribBase;省略 = 月提繳工資)。
  const selfContribWage =
    rules.pension?.selfContribBase === "labor_insured" ? (insured ? insured.labor : salary.laborInsuredSalary) || pensionWage : pensionWage;
  const pensionVoluntary = pensionWage > 0 ? employerPensionOf(selfContribWage, salary.pensionVoluntaryRate ?? 0, pensionDays) : 0;
  const advance = round(salary.advance ?? 0);
  // 所得稅代扣 (2026-12-27):以應發 gross 為全月給付總額;查表或未填申報表 5%。
  // 勞工自願提繳退休金不計入薪資所得 (勞退條例 §14),扣繳基礎先減自提額。
  // 請假扣款、遲到早退扣款是員工沒領到的薪資 (2026-12-28):應發 gross 沒減、另列扣項,扣繳基礎要減掉;不小於 0。
  const incomeTaxCfg = extras.incomeTax?.enabled ? extras.incomeTax : null;
  const taxYear = extras.period && /^\d{4}-/.test(extras.period) ? Number(extras.period.slice(0, 4)) : new Date().getFullYear();
  const taxableGross = Math.max(0, round(gross - pensionVoluntary - leaveDeduction - lateEarlyDeduction));
  const incomeTax = incomeTaxCfg
    ? incomeTaxCfg.method === "flat5"
      ? salaryWithholdingNoExemptionForm(taxableGross)
      : salaryWithholdingByTable(taxableGross, incomeTaxCfg.dependents, taxYear)
    : 0;
  const totalDeductions = round(
    laborInsurance +
      healthInsurance +
      pensionVoluntary +
      advance +
      leaveDeduction +
      lateEarlyDeduction +
      adjustmentDeductions +
      incomeTax,
  );

  // 代墊支出是「代收代付」,不是薪資所得 → 不進 gross,直接加在實發。
  // 不課稅的補發 (加減項) 稅務性質相同,同樣只加在實發。
  const expensesTotal = round(expenses);
  const net = round(gross - totalDeductions + expensesTotal + adjustmentNonTaxable + fixedTaxFree);

  // 不足整月才標計費日數 (整月 = 30 日,明細與以前相同)。
  if (laborInsurance !== 0)
    lines.push({ label: premiums && coverage.laborDays < 30 ? `勞保費(計費 ${coverage.laborDays} 日)` : "勞保費", amount: -laborInsurance });
  if (healthInsurance !== 0) lines.push({ label: "健保費", amount: -healthInsurance });
  if (pensionVoluntary !== 0)
    lines.push({ label: pensionDays < 30 ? `勞工自願提繳退休金(提繳 ${pensionDays} 日)` : "勞工自願提繳退休金", amount: -pensionVoluntary });
  if (advance !== 0) lines.push({ label: "預支", amount: -advance });
  if (incomeTax !== 0) lines.push({ label: "所得稅代扣", amount: -incomeTax });
  if (leaveDeduction !== 0) lines.push(...leaveLines);
  if (lateEarlyDeduction !== 0)
    lines.push({ label: "遲到早退扣款", amount: -lateEarlyDeduction });
  for (const a of adjustmentLines) if (a.treatment === "deduction") lines.push(adjustmentLine(a));
  if (expensesTotal !== 0) lines.push({ label: "支出(代墊)", amount: expensesTotal });
  for (const a of adjustmentLines) if (a.treatment === "non_taxable") lines.push(adjustmentLine(a));
  for (const f of fixedLines) if (f.taxFreeAmount > 0) lines.push({ label: `${f.name}(免稅)`, amount: f.taxFreeAmount });

  // --- 公司負擔:雇主勞退提撥 (不影響 gross/net/lines) ---------------------------
  const employerPensionRate = resolvePensionEmployerRate(rules);
  const employerPension = employerPensionOf(pensionWage, employerPensionRate, pensionDays);

  return {
    base,
    ...(raise ? { salaryRaise: raise } : {}),
    regularPay: base,
    hourlyWage,
    // 時薪制本俸逐日取整有開才帶 (2026-12-11):計薪的正常工時分鐘合計 (本俸 = 這個 ÷ 60 × 時薪)。沒開 = 不帶,輸出與以前相同。
    ...(hourlyRounding ? { hourlyRegularMinutes: totalRegularMinutes } : {}),
    // 只有月薪制且有計入加班基數的固定津貼時才帶（加班費／夜間加給用這個時薪；沒有就與以前相同）。
    ...(overtimeHourly !== hourlyWage
      ? {
          overtimeHourlyBase: overtimeHourly,
          overtimeBaseIncludesAllowances: otIncludesAllowances,
          overtimeBaseIncludesAttendanceBonus: otIncludesAttendanceBonus,
        }
      : {}),
    ...(usedLeaveTotal && leaveHourlyTotal !== hourlyWage ? { leaveHourlyBase: leaveHourlyTotal } : {}),
    overtimePay,
    nightPay,
    // 時薪制有給薪假才帶 (2026-12-11);沒有 = 不帶,輸出與以前相同。
    ...(hourlyLeavePay !== 0 ? { hourlyLeavePay } : {}),
    ...(ptoWorkTopUp !== 0 ? { ptoWorkTopUp } : {}),
    ...(unknownLeaveCodes.size > 0 ? { unknownLeaveCodes: [...unknownLeaveCodes] } : {}),
    ...(leaveSummary.length > 0 ? { leaveSummary } : {}),
    attendanceBonus,
    attendanceDeduction,
    allowances: allowancesTotal,
    compTimeMinutes,
    ...(compDaysOwed > 0 ? { compDaysOwed } : {}),
    gross,
    overtimeSegments,
    laborInsurance,
    healthInsurance,
    pensionVoluntary,
    ...(employerPaysInsurance ? { insuranceBorneByEmployer: round(laborInsuranceRaw + healthInsuranceRaw) } : {}),
    ...(statutory && insured && premiums
      ? {
          insuredSalary: {
            ...insured,
            effectiveFrom: statutory.effectiveFrom,
            laborOrdinaryPremium: premiums.laborOrdinary,
            employmentPremium: premiums.employment,
            laborDays: coverage.laborDays,
            healthCharged: coverage.healthCharged,
          },
        }
      : {}),
    ...(insuredSalaryMissing ? { insuredSalaryMissing: true as const } : {}),
    advance,
    ...(incomeTax !== 0 ? { incomeTax } : {}),
    ...(incomeTaxCfg
      ? { incomeTaxInfo: { method: incomeTaxCfg.method, dependents: incomeTaxCfg.dependents, tableLabel: withholdingTableFor(taxYear).label, taxableGross } }
      : {}),
    leaveDeduction,
    lateEarlyDeduction,
    totalDeductions,
    expenses: expensesTotal,
    net,
    lines,
    // 只有本期真的有加減項才帶這四個欄位(沒有加減項的薪資單輸出與以前完全相同)。
    ...(adjustmentLines.length > 0
      ? { adjustmentEarnings, adjustmentDeductions, adjustmentDeductionsTaxable, adjustmentNonTaxable, adjustments: adjustmentLines }
      : {}),
    // 只有本期真的有有效的固定津貼才帶這五個欄位 (沒有津貼的薪資單輸出與以前完全相同)。
    ...(fixedLines.length > 0
      ? {
          fixedAllowances: fixedLines,
          fixedAllowancesTotal: fixedTaxable + fixedTaxFree,
          fixedAllowancesTaxable: fixedTaxable,
          fixedAllowancesTaxFree: fixedTaxFree,
          fixedAllowancesInsurable: fixedInsurable,
        }
      : {}),
    // 公司負擔:只有適用新制且月提繳工資 > 0 才帶;不適用新制只帶 pensionNewSystem: false。
    ...(pensionWage > 0
      ? { employerPension, employerPensionRate, pensionWage, pensionWageSource: pension!.source }
      : {}),
    ...(pensionNewSystem && pensionDays < 30 ? { pensionDays } : {}),
    ...(pensionNewSystem ? {} : { pensionNewSystem: false as const }),
    ...(salary.pensionWage !== undefined && salary.pensionWage > 0 ? { pensionWageInput: Math.round(salary.pensionWage) } : {}),
    ...(pensionNewSystem && !pension && pensionDays > 0 ? { pensionWageMissing: true as const } : {}),
  };
}
