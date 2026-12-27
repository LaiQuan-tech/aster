/**
 * 規則參數頁「加班與計薪」「特休」「勞退與伙食費」三張卡的表單 ↔ 規則設定（純函式，無 IO；2026-12-27 從頁面抽出）。
 *
 * 存檔原則：**只寫使用者真的改過的欄位**。表單顯示的是「缺值時的實際預設」，若整張表單寫回去，會把沒設定的鍵寫死、
 * 把沒填的倍率段變成 ×1、把表單沒有的鍵（overtime.holidayPricing、規則的 compTime…）洗掉——都會改到算錢的結果。
 * 所以 apply* 一律以「要套用的那一版」為底（可能是已排定的未來版，與畫面載入的現行版不同），只有「目前填的 ≠ 載入時」
 * 的欄位才覆蓋，物件類（取整、晚餐、給付日期、特休遞增）也是逐欄合併。倍率表、年資表、警示門檻是整份的：
 * 要套用的那一版與畫面載入的不同就擋下，不猜怎麼合。填錯也丟 Error，訊息直接給畫面顯示。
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

/** 一張卡的狀態：form＝目前填的、loaded＝載入時的內容；兩者不同的欄位就是使用者改過的。 */
export interface FormCard<F> {
  form: F;
  loaded: F;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export const loadCard = <F>(form: F): FormCard<F> => ({ form, loaded: form });

export function editedKeys<F extends object>(card: FormCard<F>): (keyof F)[] {
  return (Object.keys(card.form) as (keyof F)[]).filter((k) => !same(card.form[k], card.loaded[k]));
}

/**
 * 存檔後換成最新的實際生效內容。`submitted`＝剛送出去的表單（別張卡存檔時不傳）：送出去的修改算完成、不再是「改過」；
 * 送出之後才又打的字、以及別張卡還沒存的修改保留。
 */
export function refreshCard<F extends object>(card: FormCard<F>, fresh: F, submitted: F = card.loaded): FormCard<F> {
  const out: FormCard<F> = { form: { ...fresh }, loaded: { ...fresh } };
  for (const k of Object.keys(fresh) as (keyof F)[]) {
    if (same(card.form[k], submitted[k])) continue;
    out.form[k] = card.form[k];
    out.loaded[k] = submitted[k];
  }
  return out;
}

/** 改過、而且與底稿顯示值不同才算要寫。 */
function changedKeys<F extends object>(card: FormCard<F>, shown: F): (...keys: (keyof F)[]) => boolean {
  return (...keys) => keys.some((k) => !same(card.form[k], card.loaded[k]) && !same(card.form[k], shown[k]));
}

/** 改過的整份表格：要套用的那一版與畫面載入時不同 → 擋下。 */
function assertSameTable(loaded: unknown, shown: unknown, label: string): void {
  if (!same(loaded, shown)) {
    throw new Error(`沒有儲存：要套用的那一版裡，「${label}」和畫面載入的不一樣。請用上方的「載入第 N 版的內容來改」帶出那一版再改；上方沒有那一版就重新整理頁面`);
  }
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

/** 數字框裡是瀏覽器認不得的文字（value 會變成空字串）：記成這個，才不會被當成留空。 */
export const BAD_NUMBER = "不是數字";

/** 必填的整數（後端這些欄位只收整數）；空白不猜。 */
function integerIn(min: number, max: number, text: string, label: string): number {
  const n = Number(text);
  if (text.trim() === "" || !Number.isInteger(n) || n < min || n > max) {
    const range = max === Infinity ? `${min} 以上` : `${min}～${max}`;
    throw new Error(`「${label}」要填 ${range} 的整數${min === 0 ? "（不需要就填 0）" : ""}`);
  }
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
  // 最後一段有上限的話，超過的時數引擎不會計價（＝0 元）。
  if (tiers.at(-1)!.uptoHours !== undefined) {
    throw new Error(`「${label}」超過 ${prev} 小時的加班沒有倍率。請補上下一段，或把最後一段的上限留空（＝沒有上限）`);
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

/** 給付日期：空白＝不顯示。 */
function payDayValue(text: string, label: string): number | undefined {
  if (text.trim() === "") return undefined;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 31) throw new Error(`「${label}」要填 1～31`);
  return n;
}

/** 把改過的加班與計薪欄位套到 `base`；沒改的一律原樣（沒有任何修改時結果與 base 完全相同）。 */
export function applyOvertimeForm(base: RuleConfig, card: FormCard<OvertimeParamsForm>): RuleConfigExt {
  const { form, loaded } = card;
  const ext = asExtConfig(base);
  const shown = hydrateOvertimeForm(base);
  const changed = changedKeys(card, shown);
  const ot: RuleConfigExt["overtime"] = { ...ext.overtime };
  const pay: RuleConfigExt["payroll"] = { ...ext.payroll };
  const att: NonNullable<RuleConfigExt["attendance"]> = { ...ext.attendance };
  const ruleOf = (when: OvertimeWhen) => ot.rules.find((r) => r.when === when);

  for (const [key, when, label] of [["weekdayTiers", "weekday_ot", "平日加班倍率"], ["restDayTiers", "rest_day", "休息日加班倍率"]] as const) {
    if (!changed(key)) continue;
    assertSameTable(loaded[key], shown[key], label);
    ot.rules = withRule(ot.rules, buildTieredRule(when, form[key], ruleOf(when), label));
  }
  if (changed("fixedHolidayMinChargeHours")) {
    const text = form.fixedHolidayMinChargeHours.trim();
    const minChargeHours = text === "" ? undefined : Number(text);
    if (minChargeHours !== undefined && !(minChargeHours >= 0)) throw new Error("「國定假日做 1 給 8（小時）」要填 0 以上的數字");
    ot.rules = withRule(ot.rules, compact({ multiplier: 1, ...ruleOf("fixed_holiday"), when: "fixed_holiday" as const, minChargeHours }));
  }
  if (changed("unitMinutes", "mode", "minimumMinutes")) {
    // 起點是底稿目前的實際值，只換改過的欄位。
    ot.rounding = {
      unitMinutes: changed("unitMinutes") ? integerIn(1, 240, form.unitMinutes, "取整單位（分）") : Number(shown.unitMinutes),
      mode: changed("mode") ? form.mode : shown.mode,
      minimumMinutes: changed("minimumMinutes") ? integerIn(0, 240, form.minimumMinutes, "最低計入（分）") : Number(shown.minimumMinutes),
    };
  }
  const mealFields = changed("mealMode", "mealAfterMinutes", "mealDeductMinutes");
  if (changed("mealBreakEnabled") && !form.mealBreakEnabled) {
    ot.mealBreak = null;
  } else if (form.mealBreakEnabled && (changed("mealBreakEnabled") || mealFields)) {
    if (!shown.mealBreakEnabled && !changed("mealBreakEnabled")) throw new Error("沒有儲存：要套用的那一版已經關閉晚餐扣除，改晚餐的分鐘不會有作用。請用上方的「載入」帶出那一版的內容再改");
    // 兩種扣除方式的分鐘數意義不同，不能拿一種的分鐘套到另一種。
    assertSameTable(loaded.mealBreakEnabled && shown.mealBreakEnabled ? loaded.mealMode : null, loaded.mealBreakEnabled && shown.mealBreakEnabled ? shown.mealMode : null, "晚餐扣除方式");
    // 重新啟用、或換扣除方式（畫面會一起換掉兩個分鐘數）→ 三欄照畫面；只改分鐘 → 只換那一欄。
    const all = changed("mealBreakEnabled", "mealMode");
    ot.mealBreak = {
      mode: all ? form.mealMode : shown.mealMode,
      afterMinutes: all || changed("mealAfterMinutes") ? integerIn(0, Infinity, form.mealAfterMinutes, "延長工時超過幾分鐘扣（門檻分）") : Number(shown.mealAfterMinutes),
      deductMinutes: all || changed("mealDeductMinutes") ? integerIn(0, 240, form.mealDeductMinutes, "扣除分鐘") : Number(shown.mealDeductMinutes),
    };
    // 「有勾才扣」的門檻通常是 0，不受這條限制。
    const { mode, afterMinutes, deductMinutes } = ot.mealBreak;
    if (mode === "auto" && deductMinutes! > afterMinutes!) throw new Error(`「扣除分鐘」（${deductMinutes}）不能大於門檻（${afterMinutes} 分）`);
  }
  if (changed("dailyCapMinutes")) ot.dailyCapMinutes = form.dailyCapMinutes.trim() === "" ? undefined : integerIn(1, Infinity, form.dailyCapMinutes, "單日加班上限（分）");
  if (changed("monthlyAlertHours")) {
    assertSameTable(loaded.monthlyAlertHours, shown.monthlyAlertHours, "月加班警示門檻");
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
  if (changed("offDayBreakEnabled") && !form.offDayBreakEnabled) {
    att.offDayBreak = null;
  } else if (form.offDayBreakEnabled && changed("offDayBreakEnabled", "offDayBreakFrom")) {
    if (!shown.offDayBreakEnabled && !changed("offDayBreakEnabled")) throw new Error("沒有儲存：要套用的那一版已經關閉假日出勤扣休息，改生效日不會有作用。請用上方的「載入」帶出那一版的內容再改");
    if (!form.offDayBreakFrom) throw new Error("假日出勤扣休息的「生效日」要填（不要扣就取消勾選）");
    att.offDayBreak = { ...(ext.attendance?.offDayBreak ?? DEFAULT_OFF_DAY_BREAK), effectiveFrom: form.offDayBreakFrom };
  }

  if (changed("hourlyDailyRoundingEnabled")) pay.hourlyDailyRounding = form.hourlyDailyRoundingEnabled ? { unitMinutes: 30, mode: "floor" } : undefined;
  if (changed("excelCalcAppliesTo")) pay.excelCalcAppliesTo = form.excelCalcAppliesTo === "all" ? "all" : undefined;
  if (changed("payDayHourly", "payDayMonthly")) {
    const payDay = { ...ext.payroll.payDay };
    if (changed("payDayHourly")) payDay.hourly = payDayValue(form.payDayHourly, "給付日期（時薪制）");
    if (changed("payDayMonthly")) payDay.monthly = payDayValue(form.payDayMonthly, "給付日期（月薪制）");
    pay.payDay = Object.keys(compact(payDay)).length > 0 ? compact(payDay) : undefined;
  }
  if (changed("hourlyWageDivisor")) pay.hourlyWageDivisor = form.hourlyWageDivisor.trim() === "" ? undefined : integerIn(1, 744, form.hourlyWageDivisor, "時薪除數");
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

export function applyAnnualLeaveForm(base: RuleConfig, card: FormCard<AnnualLeaveForm>): RuleConfigExt {
  const { form, loaded } = card;
  const ext = asExtConfig(base);
  const shown = hydrateAnnualLeaveForm(base);
  const changed = changedKeys(card, shown);
  const leave = { ...ext.leave };
  const advanced = changed("tiers") || changed("afterMonths", "perYearDays", "maxDays");
  const problem = advanced ? annualAdvancedError(form) : null;
  if (problem) throw new Error(problem);
  if (changed("typeCode") && !form.typeCode.trim()) throw new Error("請從清單選擇有效的特休假別");
  if (changed("basis")) leave.annualLeaveBasis = form.basis;
  if (changed("tiers")) {
    assertSameTable(loaded.tiers, shown.tiers, "年資對照表");
    leave.annualLeaveTable = form.tiers.map((t) => ({ minMonths: Number(t.minMonths), days: Number(t.days) })).sort((a, b) => a.minMonths - b.minMonths);
  }
  if (changed("afterMonths", "perYearDays", "maxDays")) {
    const pick = (k: "afterMonths" | "perYearDays" | "maxDays") => Number(changed(k) ? form[k] : shown[k]);
    leave.annualLeaveIncrement = { afterMonths: pick("afterMonths"), perYearDays: pick("perYearDays"), maxDays: pick("maxDays") };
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

export function applyPensionForm(base: RuleConfig, card: FormCard<PensionForm>): RuleConfigExt {
  const { form } = card;
  const ext = asExtConfig(base);
  const changed = changedKeys(card, hydratePensionForm(base));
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
