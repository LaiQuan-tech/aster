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
  ruleVersionInForce,
  type RuleConfigExt,
  type RuleConfigVersionFull,
} from "./rule-config-api";

/**
 * 一張卡的狀態：form＝目前填的、loaded＝載入時的內容；兩者不同的欄位就是使用者改過的。
 * touched＝重新載入時底下的值已經變了、但保留使用者填的值的欄位：之後就算改回原本的數字也算使用者的決定。
 */
export interface FormCard<F> {
  form: F;
  loaded: F;
  touched?: (keyof F)[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export const loadCard = <F>(form: F): FormCard<F> => ({ form, loaded: form });

const isEdited = <F extends object>(card: FormCard<F>, k: keyof F) => !same(card.form[k], card.loaded[k]) || !!card.touched?.includes(k);

export function editedKeys<F extends object>(card: FormCard<F>): (keyof F)[] {
  return (Object.keys(card.form) as (keyof F)[]).filter((k) => isEdited(card, k));
}

/** 有沒有還沒存的修改（不分哪一張卡）。 */
export const hasEdits = (card: { form: object; loaded: object; touched?: readonly unknown[] }) => !same(card.form, card.loaded) || !!card.touched?.length;

/** 整份比對的欄位：重新載入後保留舊的載入值，別人也改過時存檔才擋得下來。 */
const WHOLE_FIELDS = new Set(["weekdayTiers", "restDayTiers", "holidayTiers", "regularLeaveTiers", "bonusTiers", "monthlyAlertHours", "tiers", "mealMode", "mealBreakEnabled"]);
/** 改了晚餐的任何一欄，就連扣除方式一起保留：分鐘數是照當時的扣除方式填的。 */
const MEAL_FIELDS = ["mealBreakEnabled", "mealMode", "mealAfterMinutes", "mealDeductMinutes"];

/**
 * 重新讀到規則後更新表單：沒改過的欄位換成最新內容，還沒存的修改保留。
 * `submitted`＝剛存成功的表單（別張卡存檔、或單純重新載入時不傳）：送出去的修改算完成，不再是「改過」。
 * `changedByOthers`＝這段期間別人改過的欄位。
 */
export function refreshCard<F extends object>(card: FormCard<F>, fresh: F, submitted?: F, changedByOthers: readonly (keyof F)[] = []): FormCard<F> {
  const origin = submitted ?? card.loaded;
  const keys = Object.keys(fresh) as (keyof F)[];
  const kept = new Set(keys.filter((k) => (submitted ? !same(card.form[k], submitted[k]) : isEdited(card, k))));
  const mealKept = keys.some((k) => kept.has(k) && MEAL_FIELDS.includes(k as string));
  const out: FormCard<F> = { form: { ...fresh }, loaded: { ...fresh } };
  const touched: (keyof F)[] = [];
  for (const k of keys) {
    const whole = WHOLE_FIELDS.has(k as string);
    if (!kept.has(k) && !(mealKept && whole && MEAL_FIELDS.includes(k as string))) continue;
    out.form[k] = card.form[k];
    if (whole) out.loaded[k] = origin[k];
    if (kept.has(k) && (card.touched?.includes(k) || changedByOthers.includes(k) || !same(fresh[k], origin[k]))) touched.push(k);
  }
  return touched.length > 0 ? { ...out, touched } : out;
}

/** 改過、而且與底稿顯示值不同才算要寫。 */
function changedKeys<F extends object>(card: FormCard<F>, shown: F): (...keys: (keyof F)[]) => boolean {
  return (...keys) => keys.some((k) => isEdited(card, k) && !same(card.form[k], shown[k]));
}

/** `before` 之後別人存的版本改了哪些欄位；逐月比「原本採用的」與「現在採用的」。`own`＝自己存的版本。 */
export function changesByOthers<F extends object>(
  before: readonly RuleConfigVersionFull[],
  after: readonly RuleConfigVersionFull[],
  own: ReadonlySet<number>,
  hydrate: (config: RuleConfig) => F,
): { key: keyof F; value: F[keyof F]; month: string }[] {
  const known = Math.max(0, ...before.map((v) => v.version));
  const months = [...new Set(after.filter((v) => v.version > known && !own.has(v.version) && v.effectiveFrom).map((v) => v.effectiveFrom!.slice(0, 7)))].sort();
  return months.flatMap((month) => {
    const was = ruleVersionInForce(before, `${month}-01`)?.config;
    const now = ruleVersionInForce(after, `${month}-01`)?.config;
    if (!was || !now) return [];
    const old = hydrate(was);
    const fresh = hydrate(now);
    return (Object.keys(fresh) as (keyof F)[]).filter((key) => !same(old[key], fresh[key])).map((key) => ({ key, value: fresh[key], month }));
  });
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
  holidayTiers: TierFormRow[];
  regularLeaveTiers: TierFormRow[];
  holidayCompTime: boolean;
  regularLeaveCompTime: boolean;
  /** 固定加班時薪；""＝不用（照倍率）。 */
  flatHourly: string;
  dailyRegularHours: string;
  nightFrom: string;
  nightTo: string;
  nightMultiplier: string;
  bonusBase: string;
  bonusTiers: { lateMinutesUpTo: string; deduct: string }[];
  flexEnabled: boolean;
  flexStartFrom: string;
  flexStartUntil: string;
  flexWorkMinutes: string;
  flexEffectiveFrom: string;
  lunchStart: string;
  lunchMinutes: string;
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
    holidayTiers: tiersToForm(ot.rules.find((r) => r.when === "fixed_holiday")),
    regularLeaveTiers: tiersToForm(ot.rules.find((r) => r.when === "regular_leave")),
    holidayCompTime: ot.rules.find((r) => r.when === "fixed_holiday")?.compTime === true,
    regularLeaveCompTime: ot.rules.find((r) => r.when === "regular_leave")?.compTime === true,
    flatHourly: typeof config.payroll.overtimeFlatHourly === "number" ? String(config.payroll.overtimeFlatHourly) : "",
    dailyRegularHours: String(config.payroll.dailyRegularHours ?? 8),
    nightFrom: config.night.window.from,
    nightTo: config.night.window.to,
    nightMultiplier: String(config.night.multiplier),
    bonusBase: String(config.attendance_bonus.base),
    bonusTiers: config.attendance_bonus.tiers.map((t) => ({ lateMinutesUpTo: t.lateMinutesUpTo == null ? "" : String(t.lateMinutesUpTo), deduct: String(t.deduct) })),
    flexEnabled: ext.attendance?.flex !== null,
    flexStartFrom: ext.attendance?.flex?.startFrom ?? "08:00",
    flexStartUntil: ext.attendance?.flex?.startUntil ?? "10:00",
    flexWorkMinutes: String(ext.attendance?.flex?.workMinutes ?? 480),
    flexEffectiveFrom: ext.attendance?.flex?.effectiveFrom ?? "",
    lunchStart: ext.attendance?.defaultLunch?.start ?? "12:00",
    lunchMinutes: String(ext.attendance?.defaultLunch?.minutes ?? 60),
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

  for (const [key, when, label] of [["weekdayTiers", "weekday_ot", "平日加班倍率"], ["restDayTiers", "rest_day", "休息日加班倍率"], ["holidayTiers", "fixed_holiday", "國定假日倍率"], ["regularLeaveTiers", "regular_leave", "例假日倍率"]] as const) {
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
  // 使用者自己把晚餐扣除打開：三欄一律照畫面，不管要套用的那一版原本是哪一種扣除方式。
  const mealReEnabled = form.mealBreakEnabled && isEdited(card, "mealBreakEnabled");
  if (changed("mealBreakEnabled") && !form.mealBreakEnabled) {
    ot.mealBreak = null;
  } else if (mealReEnabled ? !shown.mealBreakEnabled || (["mealMode", "mealAfterMinutes", "mealDeductMinutes"] as const).some((k) => form[k] !== shown[k]) : form.mealBreakEnabled && mealFields) {
    if (!mealReEnabled) {
      if (!shown.mealBreakEnabled) throw new Error("沒有儲存：要套用的那一版已經關閉晚餐扣除，改晚餐的分鐘不會有作用。請用上方的「載入」帶出那一版的內容再改");
      // 兩種扣除方式的分鐘數意義不同，不能拿一種的分鐘套到另一種。
      assertSameTable(loaded.mealMode, shown.mealMode, "晚餐扣除方式");
    }
    // 重新啟用、或換扣除方式（畫面會一起換掉兩個分鐘數）→ 三欄照畫面；只改分鐘 → 只換那一欄。
    const all = mealReEnabled || changed("mealMode");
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
    assertSameTable(loaded.monthlyAlertHours, shown.monthlyAlertHours, "月加班提醒門檻");
    ot.monthlyAlertHours = form.monthlyAlertHours.map((v) => optionalPositive(v, "月加班提醒門檻")).filter((v): v is number => v !== undefined);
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

  for (const [key, when] of [["holidayCompTime", "fixed_holiday"], ["regularLeaveCompTime", "regular_leave"]] as const) {
    if (!changed(key)) continue;
    const existing = ruleOf(when);
    ot.rules = withRule(ot.rules, compact({ multiplier: 1, ...existing, when, compTime: form[key] ? true : undefined }));
  }
  if (changed("flatHourly")) pay.overtimeFlatHourly = form.flatHourly.trim() === "" ? undefined : Number(form.flatHourly);
  if (changed("flatHourly") && pay.overtimeFlatHourly !== undefined && !(pay.overtimeFlatHourly >= 0)) throw new Error("「固定加班時薪」要填 0 以上的數字，留空＝照倍率算");
  if (changed("dailyRegularHours")) pay.dailyRegularHours = optionalPositive(form.dailyRegularHours, "每日正常工時（小時）") ?? 8;
  if (changed("flexEnabled") && !form.flexEnabled) att.flex = null;
  else if (form.flexEnabled && changed("flexEnabled", "flexStartFrom", "flexStartUntil", "flexWorkMinutes", "flexEffectiveFrom")) {
    att.flex = compact({
      startFrom: changed("flexStartFrom") ? form.flexStartFrom : shown.flexStartFrom,
      startUntil: changed("flexStartUntil") ? form.flexStartUntil : shown.flexStartUntil,
      workMinutes: integerIn(1, 1440, changed("flexWorkMinutes") ? form.flexWorkMinutes : shown.flexWorkMinutes, "彈性上班應工作分鐘"),
      effectiveFrom: (changed("flexEffectiveFrom") ? form.flexEffectiveFrom : shown.flexEffectiveFrom) || undefined,
    });
  }
  if (changed("lunchStart", "lunchMinutes")) {
    att.defaultLunch = {
      start: changed("lunchStart") ? form.lunchStart : shown.lunchStart,
      minutes: integerIn(0, 240, changed("lunchMinutes") ? form.lunchMinutes : shown.lunchMinutes, "午休分鐘"),
    };
  }
  const attendance = compact(att);
  return compact({
    ...ext,
    overtime: compact(ot),
    payroll: compact(pay),
    ...(changed("nightFrom", "nightTo", "nightMultiplier")
      ? { night: { window: { from: changed("nightFrom") ? form.nightFrom : shown.nightFrom, to: changed("nightTo") ? form.nightTo : shown.nightTo }, multiplier: Number(changed("nightMultiplier") ? form.nightMultiplier : shown.nightMultiplier) } }
      : {}),
    ...(changed("bonusBase", "bonusTiers")
      ? {
          attendance_bonus: {
            base: changed("bonusBase") ? Number(form.bonusBase) : Number(shown.bonusBase),
            tiers: (changed("bonusTiers") ? form.bonusTiers : shown.bonusTiers)
              .filter((t) => t.deduct.trim() !== "")
              .map((t) => ({ lateMinutesUpTo: t.lateMinutesUpTo.trim() === "" ? null : Number(t.lateMinutesUpTo), deduct: Number(t.deduct) })),
          },
        }
      : {}),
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

/* ------------------------------------------------------------ 畫面提示 --- */

/** 倍率表本身會少算錢（中間有缺口、最後一段有上限）時的說明；沒有設定倍率、或沒問題＝null。 */
export function tierTableProblem(rows: readonly TierFormRow[], label: string): string | null {
  if (rows.every(isBlankTier)) return null;
  try {
    buildTieredRule("weekday_ot", rows, undefined, label);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : null;
  }
}

/** 時薪除數改動超過原值的 ±50% → 確認文字；沒有設定＝240。 */
export function divisorChangeWarning(before: RuleConfig, after: RuleConfig): string | null {
  const from = before.payroll.hourlyWageDivisor ?? 240;
  const to = after.payroll.hourlyWageDivisor ?? 240;
  if (Math.abs(to - from) <= from * 0.5) return null;
  return `時薪除數要從 ${from} 改成 ${to}，換算出的時薪會變成原本的 ${Math.round((from / to) * 100) / 100} 倍，影響加班費與扣款。確定要改嗎？`;
}

type AnyField = keyof OvertimeParamsForm | keyof AnnualLeaveForm | keyof PensionForm;
const FIELD_LABELS: Record<AnyField, string> = {
  unitMinutes: "取整單位（分）",
  mode: "取整模式",
  minimumMinutes: "最低計入（分）",
  mealBreakEnabled: "啟用晚餐扣除",
  mealMode: "晚餐扣除方式",
  mealAfterMinutes: "延長工時超過幾分鐘扣（門檻分）",
  mealDeductMinutes: "扣除分鐘",
  dailyCapMinutes: "單日加班上限（分）",
  monthlyAlertHours: "月加班提醒門檻",
  hourlyWageDivisor: "時薪除數",
  fixedHolidayMinChargeHours: "國定假日做 1 給 8（小時）",
  weekdayTiers: "平日加班倍率",
  restDayTiers: "休息日加班倍率",
  lateEarlyEnabled: "遲到早退扣款",
  requireApprovedSheet: "結算薪資前須出勤表已核准",
  requireAnomalyAck: "結算薪資前須待確認項目已確認",
  basis: "加班起算",
  monthlyCapHours: "月加班上限（小時）",
  beyondCap: "超過上限",
  regularLeavePay: "例假出勤加發",
  fixedHolidayPay: "國定假日出勤加發",
  requirePreApproval: "加班須事前核准",
  excludeUnapproved: "未核准的加班不計入薪資",
  offDayBreakEnabled: "假日出勤扣休息",
  offDayBreakFrom: "假日出勤扣休息的生效日",
  includeAttendanceBonus: "全勤獎金計入加班費基數",
  hourlyDailyRoundingEnabled: "本俸逐日取整",
  excelCalcAppliesTo: "Excel 計算口徑套用範圍",
  hourlyLunchFullSpanOnly: "午休跨過整段才扣",
  hourlyIgnoreFlexStartCutoff: "彈性上班 08:00 前的打卡照實計入",
  payDayHourly: "給付日期（時薪制）",
  payDayMonthly: "給付日期（月薪制）",
  holidayTiers: "國定假日倍率",
  regularLeaveTiers: "例假日倍率",
  holidayCompTime: "國定假日一律轉補休",
  regularLeaveCompTime: "例假日一律轉補休",
  flatHourly: "固定加班時薪",
  dailyRegularHours: "每日正常工時",
  nightFrom: "夜間加給起",
  nightTo: "夜間加給迄",
  nightMultiplier: "夜間加給倍率",
  bonusBase: "全勤獎金金額",
  bonusTiers: "全勤獎金遲到扣款",
  flexEnabled: "彈性上班",
  flexStartFrom: "彈性上班最早",
  flexStartUntil: "彈性上班最晚",
  flexWorkMinutes: "彈性上班應工作分鐘",
  flexEffectiveFrom: "彈性上班生效日",
  lunchStart: "午休開始",
  lunchMinutes: "午休分鐘",
  tiers: "年資對照表",
  afterMonths: "滿幾個月後逐年遞增",
  perYearDays: "每滿一年加給（日）",
  maxDays: "加給上限（日）",
  typeCode: "對應假別",
  employerRatePct: "雇主提撥率（%）",
  selfContribBase: "勞工自提基數",
  mealTaxFree: "伙食費每月免稅額（元）",
};
const OPTION_LABELS: Record<string, string> = {
  "mode.floor": "無條件捨去", "mode.nearest": "四捨五入", "mode.ceil": "無條件進位",
  "mealMode.auto": "自動扣", "mealMode.opt_in": "有用公司晚餐才扣",
  "basis.regularHours": "法定 8 小時", "basis.shift": "班表淨工時", "basis.anniversary": "到職日週年制", "basis.calendar": "曆年制",
  "beyondCap.settle_separately": "另行給付", "beyondCap.warn": "僅提醒", "beyondCap.pay_in_month": "當月併發",
  "regularLeavePay.max_rest_day": "取高者", "regularLeavePay.statutory": "只算法定",
  "fixedHolidayPay.statutory": "做 1 給 8", "fixedHolidayPay.max_weekday": "取高者",
  "excelCalcAppliesTo.hourly": "只有時薪制員工", "excelCalcAppliesTo.all": "全部員工",
  "selfContribBase.pension_wage": "勞退月提繳工資", "selfContribBase.labor_insured": "勞保投保薪資",
};

/** 欄位名稱；兩張卡都有 basis，看值分辨。 */
export function fieldLabel(key: string, value: unknown): string {
  return value === "anniversary" || value === "calendar" ? "假別年度" : (FIELD_LABELS[key as AnyField] ?? key);
}

/** 表單值 → 給人看的字。 */
export function fieldValueText(key: string, value: unknown): string {
  if (typeof value === "boolean") return value ? "開啟" : "關閉";
  if (Array.isArray(value)) {
    const parts = value.map((v: string | TierFormRow | AnnualTierRow) => {
      if (typeof v === "string") return v;
      if ("multiplier" in v) return isBlankTier(v) ? "" : `${v.uptoHours ? `到 ${v.uptoHours} 小時` : "以上"} ×${v.multiplier}`;
      return `滿 ${v.minMonths} 月 ${v.days} 日`;
    });
    return parts.filter(Boolean).join("、") || "留空";
  }
  return OPTION_LABELS[`${key}.${value}`] ?? (String(value ?? "") || "留空");
}
