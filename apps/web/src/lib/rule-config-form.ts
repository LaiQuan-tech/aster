/**
 * 規則參數頁「加班與計薪」「特休」「勞退與伙食費」三張卡的表單 ↔ 規則設定（純函式，無 IO；2026-12-27 從頁面抽出）。
 *
 * 存檔原則：**只寫使用者真的改過的欄位**。表單顯示的是「缺值時的實際預設」，若整張表單寫回去，會把沒設定的鍵寫死、
 * 把沒填的倍率段變成 ×1、把表單沒有的鍵（overtime.holidayPricing、規則的 compTime…）洗掉——都會改到算錢的結果。
 * 所以 apply* 一律以「要套用的那一版」為底，`touched` 裡、且與底稿顯示值不同的欄位才覆蓋，其餘原樣保留。
 * 填錯（例：中間段沒填上限）丟 Error，訊息直接給畫面顯示；不猜、不補值。
 */
import type { OvertimeRoundingMode, OvertimeRule, OvertimeTier, OvertimeWhen, RuleConfig } from "./admin-api";
import { parseEmployerRatePct, parseMealTaxFree } from "./fixed-allowances-api";
import {
  asExtConfig,
  type AnnualLeaveBasis,
  type FixedHolidayPay,
  type OvertimeBasis,
  type OvertimeBeyondCap,
  type RegularLeavePay,
  type RuleConfigExt,
} from "./rule-config-api";

/** 使用者改過的欄位（頁面在 onChange 時記錄；存檔後不清空，才能改生效日再存一次或改回原值）。 */
export type Touched<F> = ReadonlySet<keyof F>;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 改過、而且與底稿顯示值不同才算要寫。 */
function changedKeys<F extends object>(form: F, shown: F, touched: Touched<F>): (...keys: (keyof F)[]) => boolean {
  return (...keys) => keys.some((k) => touched.has(k) && !same(form[k], shown[k]));
}

/** 值為 undefined 的鍵拿掉（＝不設定，走系統預設）。 */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** 空白 → undefined（用預設）；其餘必須是大於 0 的數字。 */
function optionalPositive(text: string, label: string): number | undefined {
  if (text.trim() === "") return undefined;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`「${label}」要填大於 0 的數字`);
  return n;
}

/** 空白 → fallback；其餘必須是 0 以上的數字。 */
function nonNegative(text: string, label: string, fallback: number): number {
  if (text.trim() === "") return fallback;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) throw new Error(`「${label}」要填 0 以上的數字`);
  return n;
}

/* ------------------------------------------------------------ 加班與計薪 --- */

export interface TierFormRow {
  /** 累計上限（小時）；空白＝這一段沒有上限。 */
  uptoHours: string;
  /** 倍率；上限與倍率都空白＝沒有這一段。 */
  multiplier: string;
}

/** 與 @hr/rules DEFAULT_OFF_DAY_BREAK 相同。 */
export const DEFAULT_OFF_DAY_BREAK = { everyMinutes: 240, breakMinutes: 30, effectiveFrom: "2027-01-01" };

export interface OvertimeParamsForm {
  unitMinutes: string;
  mode: OvertimeRoundingMode;
  minimumMinutes: string;
  mealBreakEnabled: boolean;
  /** auto＝延長工時超過門檻就自動扣；opt_in＝員工下班打卡勾「有用公司晚餐」（或月表上勾）才扣。 */
  mealMode: "auto" | "opt_in";
  mealAfterMinutes: string;
  mealDeductMinutes: string;
  dailyCapMinutes: string;
  monthlyAlertHours: string[];
  hourlyWageDivisor: string;
  fixedHolidayMinChargeHours: string;
  weekdayTiers: TierFormRow[];
  restDayTiers: TierFormRow[];
  lateEarlyEnabled: boolean;
  requireApprovedSheet: boolean;
  requireAnomalyAck: boolean;
  basis: OvertimeBasis;
  monthlyCapHours: string;
  beyondCap: OvertimeBeyondCap;
  regularLeavePay: RegularLeavePay;
  fixedHolidayPay: FixedHolidayPay;
  requirePreApproval: boolean;
  excludeUnapproved: boolean;
  offDayBreakEnabled: boolean;
  offDayBreakFrom: string;
  includeAttendanceBonus: boolean;
  hourlyDailyRoundingEnabled: boolean;
  /** 'hourly'＝只有時薪制（預設）、'all'＝全部員工。 */
  excelCalcAppliesTo: "hourly" | "all";
  hourlyLunchFullSpanOnly: boolean;
  hourlyIgnoreFlexStartCutoff: boolean;
  /** 給付日期＝次月幾日；""＝不顯示。 */
  payDayHourly: string;
  payDayMonthly: string;
}

const BLANK_TIER: TierFormRow = { uptoHours: "", multiplier: "" };
/** 倍率表至少畫三列；規則有更多段就全部畫出來。 */
const MIN_TIER_ROWS = 3;

/** 規則 → 倍率表。沒有分段的單一倍率＝第 1 段、無上限；整條規則不存在＝全部空白（不計加班費）。 */
export function tiersToForm(rule: OvertimeRule | undefined): TierFormRow[] {
  const tiers: OvertimeTier[] = !rule ? [] : rule.tiers && rule.tiers.length > 0 ? rule.tiers : [{ multiplier: rule.multiplier }];
  const rows = tiers.map((t) => ({ uptoHours: t.uptoHours !== undefined ? String(t.uptoHours) : "", multiplier: String(t.multiplier) }));
  while (rows.length < MIN_TIER_ROWS) rows.push(BLANK_TIER);
  return rows;
}

const isBlankTier = (r: TierFormRow) => r.uptoHours.trim() === "" && r.multiplier.trim() === "";

/** 倍率表 → 規則。空白列＝沒有這一段，絕不補成 ×1；填一半或順序不對 → 丟出說明。 */
export function buildTieredRule(when: OvertimeWhen, rows: readonly TierFormRow[], existing: OvertimeRule | undefined, label: string): OvertimeRule {
  const last = rows.reduce((acc, r, i) => (isBlankTier(r) ? acc : i), -1);
  if (last < 0) throw new Error(`「${label}」至少要填一段倍率`);
  const tiers: OvertimeTier[] = [];
  let prev = 0;
  for (let i = 0; i <= last; i++) {
    const row = rows[i]!;
    const at = `「${label}」第 ${i + 1} 段`;
    const multiplier = Number(row.multiplier);
    if (row.multiplier.trim() === "" || !Number.isFinite(multiplier) || multiplier <= 0) throw new Error(`${at}要填倍率（大於 0）`);
    if (row.uptoHours.trim() === "") {
      if (i < last) throw new Error(`${at}要填上限（小時），只有最後一段可以留空`);
      tiers.push({ multiplier });
      break;
    }
    const uptoHours = Number(row.uptoHours);
    if (!Number.isFinite(uptoHours) || uptoHours <= prev) throw new Error(`${at}的上限要大於 ${prev} 小時`);
    prev = uptoHours;
    tiers.push({ uptoHours, multiplier });
  }
  const head = tiers[0]!;
  // 有分段時引擎不看 multiplier，取第一段當代表值；本來就沒有分段、改完也只有一個無上限倍率 → 維持沒有分段。
  const base = { ...existing, when, multiplier: head.multiplier };
  return tiers.length === 1 && head.uptoHours === undefined && !existing?.tiers ? base : { ...base, tiers };
}

/** 換掉（或補上）某一條規則，其他規則與順序不動。 */
function withRule(rules: readonly OvertimeRule[], next: OvertimeRule): OvertimeRule[] {
  return rules.some((r) => r.when === next.when) ? rules.map((r) => (r.when === next.when ? next : r)) : [...rules, next];
}

/** 國定假日保底時數「實際生效值」：法定計價且沒有自訂分段時系統保底 8 小時；其他情況沒設定＝沒有保底（空白）。 */
function fixedHolidayMinText(config: RuleConfigExt, rule: OvertimeRule | undefined): string {
  if (!rule) return "";
  if (rule.minChargeHours !== undefined) return String(rule.minChargeHours);
  return fixedHolidayUsesLegalFloor(config) ? "8" : "";
}

/** true＝國定假日走法定計價（沒有自訂分段），保底時數填小於 8 不會生效（@hr/rules legalFixedHolidayRule）。 */
export function fixedHolidayUsesLegalFloor(config: RuleConfig): boolean {
  const ot = asExtConfig(config).overtime;
  const rule = ot.rules.find((r) => r.when === "fixed_holiday");
  return !!rule && (ot.holidayPricing ?? "legal") === "legal" && !rule.compTime && !(rule.tiers && rule.tiers.length > 0);
}

/** 目前設定 → 表單；缺的欄位顯示引擎 resolve* 實際採用的預設值。 */
export function hydrateOvertimeForm(config: RuleConfig): OvertimeParamsForm {
  const ext = asExtConfig(config);
  const ot = ext.overtime;
  const meal = ot.mealBreak;
  const alerts = (ot.monthlyAlertHours ?? [36, 40, 46]).map(String);
  while (alerts.length < 3) alerts.push("");
  return {
    unitMinutes: String(ot.rounding?.unitMinutes ?? 30),
    mode: ot.rounding?.mode ?? "floor",
    minimumMinutes: String(ot.rounding?.minimumMinutes ?? 30),
    // 省略 mealBreak＝用預設（啟用）；明確 null 才是關閉。
    mealBreakEnabled: meal !== null,
    mealMode: meal?.mode === "opt_in" ? "opt_in" : "auto",
    mealAfterMinutes: String(meal?.afterMinutes ?? (meal?.mode === "opt_in" ? 0 : 180)),
    mealDeductMinutes: String(meal?.deductMinutes ?? (meal?.mode === "opt_in" ? 60 : 30)),
    dailyCapMinutes: String(ot.dailyCapMinutes ?? 240),
    monthlyAlertHours: alerts,
    hourlyWageDivisor: String(config.payroll.hourlyWageDivisor ?? 240),
    fixedHolidayMinChargeHours: fixedHolidayMinText(ext, ot.rules.find((r) => r.when === "fixed_holiday")),
    weekdayTiers: tiersToForm(ot.rules.find((r) => r.when === "weekday_ot")),
    restDayTiers: tiersToForm(ot.rules.find((r) => r.when === "rest_day")),
    lateEarlyEnabled: config.leave_deduction?.lateEarly?.enabled ?? false,
    requireApprovedSheet: config.payroll.requireApprovedSheet ?? false,
    requireAnomalyAck: config.payroll.requireAnomalyAck ?? true,
    basis: ot.basis ?? "regularHours",
    monthlyCapHours: String(ot.monthlyCapHours ?? 40),
    beyondCap: ot.beyondCap ?? "settle_separately",
    regularLeavePay: ot.regularLeavePay ?? "max_rest_day",
    fixedHolidayPay: ot.fixedHolidayPay ?? "statutory",
    requirePreApproval: ot.requirePreApproval === true,
    excludeUnapproved: ot.excludeUnapproved === true,
    offDayBreakEnabled: ext.attendance?.offDayBreak !== null,
    offDayBreakFrom: ext.attendance?.offDayBreak?.effectiveFrom ?? DEFAULT_OFF_DAY_BREAK.effectiveFrom,
    includeAttendanceBonus: ot.includeAttendanceBonus === true,
    hourlyDailyRoundingEnabled: ext.payroll.hourlyDailyRounding !== undefined,
    excelCalcAppliesTo: ext.payroll.excelCalcAppliesTo === "all" ? "all" : "hourly",
    hourlyLunchFullSpanOnly: ext.attendance?.hourlyLunchDeductMode === "full_span_only",
    hourlyIgnoreFlexStartCutoff: ext.attendance?.hourlyIgnoreFlexStartCutoff === true,
    payDayHourly: ext.payroll.payDay?.hourly != null ? String(ext.payroll.payDay.hourly) : "",
    payDayMonthly: ext.payroll.payDay?.monthly != null ? String(ext.payroll.payDay.monthly) : "",
  };
}

function payDayOf(hourly: string, monthly: string): { hourly?: number; monthly?: number } | undefined {
  const day = (t: string, label: string) => {
    if (t.trim() === "") return undefined;
    const n = Number(t);
    if (!Number.isInteger(n) || n < 1 || n > 31) throw new Error(`「${label}」要填 1～31`);
    return n;
  };
  const out = compact({ hourly: day(hourly, "給付日期（時薪制）"), monthly: day(monthly, "給付日期（月薪制）") });
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 把改過的加班與計薪欄位套到 `base`；沒改的一律原樣（沒有任何修改時結果與 base 完全相同）。 */
export function applyOvertimeForm(base: RuleConfig, form: OvertimeParamsForm, touched: Touched<OvertimeParamsForm>): RuleConfigExt {
  const ext = asExtConfig(base);
  const changed = changedKeys(form, hydrateOvertimeForm(base), touched);
  const ot: RuleConfigExt["overtime"] = { ...ext.overtime };
  const pay: RuleConfigExt["payroll"] = { ...ext.payroll };
  const att: NonNullable<RuleConfigExt["attendance"]> = { ...ext.attendance };
  const ruleOf = (when: OvertimeWhen) => ot.rules.find((r) => r.when === when);

  if (changed("weekdayTiers")) ot.rules = withRule(ot.rules, buildTieredRule("weekday_ot", form.weekdayTiers, ruleOf("weekday_ot"), "平日加班倍率"));
  if (changed("restDayTiers")) ot.rules = withRule(ot.rules, buildTieredRule("rest_day", form.restDayTiers, ruleOf("rest_day"), "休息日加班倍率"));
  if (changed("fixedHolidayMinChargeHours")) {
    const blank = form.fixedHolidayMinChargeHours.trim() === "";
    const minChargeHours = blank ? undefined : nonNegative(form.fixedHolidayMinChargeHours, "國定假日做 1 給 8（小時）", 0);
    ot.rules = withRule(ot.rules, compact({ multiplier: 1, ...ruleOf("fixed_holiday"), when: "fixed_holiday" as const, minChargeHours }));
  }
  if (changed("unitMinutes", "mode", "minimumMinutes")) {
    ot.rounding = {
      unitMinutes: optionalPositive(form.unitMinutes, "取整單位（分）") ?? 30,
      mode: form.mode,
      minimumMinutes: nonNegative(form.minimumMinutes, "最低計入（分）", 0),
    };
  }
  if (changed("mealBreakEnabled", "mealMode", "mealAfterMinutes", "mealDeductMinutes")) {
    ot.mealBreak = form.mealBreakEnabled
      ? {
          mode: form.mealMode,
          afterMinutes: nonNegative(form.mealAfterMinutes, "延長工時超過幾分鐘扣", 0),
          deductMinutes: nonNegative(form.mealDeductMinutes, "扣除分鐘", 0),
        }
      : null;
  }
  if (changed("dailyCapMinutes")) ot.dailyCapMinutes = optionalPositive(form.dailyCapMinutes, "單日加班上限（分）");
  if (changed("monthlyAlertHours")) {
    ot.monthlyAlertHours = form.monthlyAlertHours.map((v) => optionalPositive(v, "月加班警示門檻")).filter((v): v is number => v !== undefined);
  }
  if (changed("basis")) ot.basis = form.basis;
  if (changed("monthlyCapHours")) ot.monthlyCapHours = optionalPositive(form.monthlyCapHours, "月加班上限（小時）");
  if (changed("beyondCap")) ot.beyondCap = form.beyondCap;
  if (changed("regularLeavePay")) ot.regularLeavePay = form.regularLeavePay;
  if (changed("fixedHolidayPay")) ot.fixedHolidayPay = form.fixedHolidayPay;
  if (changed("requirePreApproval")) ot.requirePreApproval = form.requirePreApproval;
  if (changed("excludeUnapproved")) ot.excludeUnapproved = form.excludeUnapproved;
  if (changed("includeAttendanceBonus")) ot.includeAttendanceBonus = form.includeAttendanceBonus;

  if (changed("hourlyLunchFullSpanOnly")) att.hourlyLunchDeductMode = form.hourlyLunchFullSpanOnly ? "full_span_only" : undefined;
  if (changed("hourlyIgnoreFlexStartCutoff")) att.hourlyIgnoreFlexStartCutoff = form.hourlyIgnoreFlexStartCutoff ? true : undefined;
  if (changed("offDayBreakEnabled", "offDayBreakFrom")) {
    att.offDayBreak = form.offDayBreakEnabled
      ? { ...(ext.attendance?.offDayBreak ?? DEFAULT_OFF_DAY_BREAK), effectiveFrom: form.offDayBreakFrom || DEFAULT_OFF_DAY_BREAK.effectiveFrom }
      : null;
  }

  if (changed("hourlyDailyRoundingEnabled")) pay.hourlyDailyRounding = form.hourlyDailyRoundingEnabled ? { unitMinutes: 30, mode: "floor" } : undefined;
  if (changed("excelCalcAppliesTo")) pay.excelCalcAppliesTo = form.excelCalcAppliesTo === "all" ? "all" : undefined;
  if (changed("payDayHourly", "payDayMonthly")) pay.payDay = payDayOf(form.payDayHourly, form.payDayMonthly);
  if (changed("hourlyWageDivisor")) pay.hourlyWageDivisor = optionalPositive(form.hourlyWageDivisor, "時薪除數");
  if (changed("requireApprovedSheet")) pay.requireApprovedSheet = form.requireApprovedSheet;
  if (changed("requireAnomalyAck")) pay.requireAnomalyAck = form.requireAnomalyAck;

  const attendance = compact(att);
  return compact({
    ...ext,
    overtime: compact(ot),
    payroll: compact(pay),
    attendance: ext.attendance || Object.keys(attendance).length > 0 ? attendance : undefined,
    leave_deduction: changed("lateEarlyEnabled")
      ? { ...ext.leave_deduction, lateEarly: { ...ext.leave_deduction?.lateEarly, enabled: form.lateEarlyEnabled } }
      : ext.leave_deduction,
  });
}

/* ------------------------------------------------------------------ 特休 --- */

export interface AnnualTierRow {
  minMonths: string;
  days: string;
}

export interface AnnualLeaveForm {
  basis: AnnualLeaveBasis;
  tiers: AnnualTierRow[];
  afterMonths: string;
  perYearDays: string;
  maxDays: string;
  typeCode: string;
}

/** 勞基法 §38（與 @hr/rules DEFAULT_ANNUAL_LEAVE_TABLE 相同）。 */
export const DEFAULT_ANNUAL_TIERS: AnnualTierRow[] = [
  { minMonths: "6", days: "3" },
  { minMonths: "12", days: "7" },
  { minMonths: "24", days: "10" },
  { minMonths: "36", days: "14" },
  { minMonths: "60", days: "15" },
  { minMonths: "120", days: "16" },
];

export function hydrateAnnualLeaveForm(config: RuleConfig): AnnualLeaveForm {
  const leave = asExtConfig(config).leave;
  return {
    basis: leave?.annualLeaveBasis ?? "anniversary",
    tiers: leave?.annualLeaveTable
      ? [...leave.annualLeaveTable].sort((a, b) => a.minMonths - b.minMonths).map((t) => ({ minMonths: String(t.minMonths), days: String(t.days) }))
      : DEFAULT_ANNUAL_TIERS,
    afterMonths: String(leave?.annualLeaveIncrement?.afterMonths ?? 120),
    perYearDays: String(leave?.annualLeaveIncrement?.perYearDays ?? 1),
    maxDays: String(leave?.annualLeaveIncrement?.maxDays ?? 30),
    typeCode: leave?.annualLeaveTypeCode ?? "annual",
  };
}

/** 年資表與遞增設定的填寫問題（「進階」收合時也要顯示在外面）；沒問題 → null。 */
export function annualAdvancedError(form: AnnualLeaveForm): string | null {
  const seen = new Set<number>();
  for (const [i, t] of form.tiers.entries()) {
    const months = Number(t.minMonths);
    const days = Number(t.days);
    if (t.minMonths.trim() === "" || !Number.isInteger(months) || months < 0) return `年資對照表第 ${i + 1} 列的「年資滿（月）」要填 0 以上的整數`;
    if (t.days.trim() === "" || !Number.isFinite(days) || days < 0) return `年資對照表第 ${i + 1} 列的「給假（日）」要填 0 以上的數字`;
    if (seen.has(months)) return `年資對照表有兩列都是滿 ${months} 個月`;
    seen.add(months);
  }
  if (form.tiers.length === 0) return "年資對照表至少要有一列（年資滿幾個月 → 給幾天）";
  const after = Number(form.afterMonths);
  if (form.afterMonths.trim() === "" || !Number.isInteger(after) || after < 0) return "「滿幾個月後逐年遞增」要填 0 以上的整數";
  for (const [text, label] of [[form.perYearDays, "每滿一年加給（日）"], [form.maxDays, "加給上限（日）"]] as const) {
    if (text.trim() === "" || !Number.isFinite(Number(text)) || Number(text) < 0) return `「${label}」要填 0 以上的數字`;
  }
  return null;
}

export function applyAnnualLeaveForm(base: RuleConfig, form: AnnualLeaveForm, touched: Touched<AnnualLeaveForm>): RuleConfigExt {
  const ext = asExtConfig(base);
  const changed = changedKeys(form, hydrateAnnualLeaveForm(base), touched);
  const leave = { ...ext.leave };
  const advanced = changed("tiers") || changed("afterMonths", "perYearDays", "maxDays");
  const problem = advanced ? annualAdvancedError(form) : null;
  if (problem) throw new Error(problem);
  if (changed("typeCode") && !form.typeCode.trim()) throw new Error("請從清單選擇有效的特休假別");
  if (changed("basis")) leave.annualLeaveBasis = form.basis;
  if (changed("tiers")) {
    leave.annualLeaveTable = form.tiers.map((t) => ({ minMonths: Number(t.minMonths), days: Number(t.days) })).sort((a, b) => a.minMonths - b.minMonths);
  }
  if (changed("afterMonths", "perYearDays", "maxDays")) {
    leave.annualLeaveIncrement = { afterMonths: Number(form.afterMonths), perYearDays: Number(form.perYearDays), maxDays: Number(form.maxDays) };
  }
  if (changed("typeCode")) leave.annualLeaveTypeCode = form.typeCode.trim();
  return compact({ ...ext, leave: ext.leave || Object.keys(leave).length > 0 ? leave : undefined });
}

/* ---------------------------------------------------------- 勞退與伙食費 --- */

export interface PensionForm {
  /** 雇主提撥率（%）；空白＝沒有另外設定（6%）。 */
  employerRatePct: string;
  selfContribBase: "pension_wage" | "labor_insured";
  /** 伙食費每月免稅額；空白＝沒有另外設定（3,000）。 */
  mealTaxFree: string;
}

export const DEFAULT_PENSION_FORM: PensionForm = { employerRatePct: "", selfContribBase: "pension_wage", mealTaxFree: "" };

export function hydratePensionForm(config: RuleConfig): PensionForm {
  const { pension, allowance } = asExtConfig(config);
  return {
    employerRatePct: typeof pension?.employerRate === "number" ? String(Math.round(pension.employerRate * 10000) / 100) : "",
    selfContribBase: pension?.selfContribBase === "labor_insured" ? "labor_insured" : "pension_wage",
    mealTaxFree: typeof allowance?.mealTaxFreeMonthly === "number" ? String(allowance.mealTaxFreeMonthly) : "",
  };
}

/** 提撥率、免稅額的填寫問題（「進階」收合時也要顯示在外面）；沒問題 → null。 */
export function pensionAdvancedError(form: PensionForm): string | null {
  const rate = parseEmployerRatePct(form.employerRatePct);
  if (!rate.ok) return rate.error;
  const meal = parseMealTaxFree(form.mealTaxFree);
  return meal.ok ? null : meal.error;
}

export function applyPensionForm(base: RuleConfig, form: PensionForm, touched: Touched<PensionForm>): RuleConfigExt {
  const ext = asExtConfig(base);
  const changed = changedKeys(form, hydratePensionForm(base), touched);
  const pension = { ...ext.pension };
  const allowance = { ...ext.allowance };
  if (changed("employerRatePct")) {
    const parsed = parseEmployerRatePct(form.employerRatePct);
    if (!parsed.ok) throw new Error(parsed.error);
    pension.employerRate = parsed.rate ?? undefined;
  }
  if (changed("selfContribBase")) pension.selfContribBase = form.selfContribBase;
  if (changed("mealTaxFree")) {
    const parsed = parseMealTaxFree(form.mealTaxFree);
    if (!parsed.ok) throw new Error(parsed.error);
    allowance.mealTaxFreeMonthly = parsed.value ?? undefined;
  }
  const keep = <T extends object>(before: T | undefined, after: T): T | undefined => (before || Object.keys(compact(after)).length > 0 ? compact(after) : undefined);
  return compact({ ...ext, pension: keep(ext.pension, pension), allowance: keep(ext.allowance, allowance) });
}
