/**
 * 規則參數「總覽」對照表（2026-12-27 業主：「要一目瞭然，系統目前的設定，跟法規建議的參數」）。純函式、唯讀、不改任何計算。
 *
 *   • 有法定標準可比的：結果來自 law-setting-check 的 buildSettingChecks，這裡只換成短字、分組、排序。
 *   • 其餘設定：同一張表列出目前值；沒有法規就寫「沒有規定，公司自訂」。
 *   • RULE_EDITS：每個「修改」視窗放哪些表單欄位。lib/__tests__/rule-overview.test.ts 守著「表單有的欄位這裡一定有」。
 */
import {
  DEFAULT_ANNUAL_LEAVE_INCREMENT,
  DEFAULT_ANNUAL_LEAVE_TABLE,
  DEFAULT_HOURLY_WAGE_DIVISOR,
  DEFAULT_MEAL_TAX_FREE_MONTHLY,
  DEFAULT_OFF_DAY_BREAK,
  PENSION_EMPLOYER_RATE_MIN,
  STATUTORY_OVERTIME_MONTHLY_CAP_HOURS,
  STATUTORY_OVERTIME_RULES,
  parseRuleConfig,
  resolveAnnualLeavePolicy,
  resolveDefaultLunch,
  resolveExcelCalcAppliesTo,
  resolveFixedHolidayPay,
  resolveFlexWindow,
  resolveHolidayPricing,
  resolveHourlyDailyRounding,
  resolveHourlyIgnoreFlexStartCutoff,
  resolveHourlyLunchDeductMode,
  resolveHourlyWageDivisor,
  resolveLateEarlyDeductionEnabled,
  resolveMealTaxFreeMonthly,
  resolveOvertimeBasis,
  resolveOvertimeBeyondCap,
  resolveOvertimeDailyCapMinutes,
  resolveOvertimeExcludeUnapproved,
  resolveOvertimeIncludeAttendanceBonus,
  resolveOvertimeMealBreak,
  resolveOvertimeMonthlyAlertHours,
  resolveOvertimeMonthlyCapHours,
  resolveOvertimeRequirePreApproval,
  resolveOvertimeRounding,
  resolveOvertimeRule,
  resolvePayrollGates,
  resolveRegularLeavePay,
  type RuleConfig,
} from "@hr/rules";
import { FORM_HOLIDAY_MIN, LEGAL, annualLeaveDaysFor, annualLeaveShortfalls, buildSettingChecks, exactRate, hoursMinutesText, type SettingCheckRow, type SettingStatus } from "./law-setting-check";
import { attendanceTiersText, seniorityText, overtimeRateAt, overtimeSegments, overtimeSegmentsText, type CompanyLeaveType } from "./law-tracking";
import type { AnnualLeaveForm, OvertimeParamsForm, PensionForm, TierFormRow } from "./rule-config-form";

/* ------------------------------------------------ 每個「修改」視窗的欄位 --- */

export type RuleCard = "ot" | "annual" | "pension";
type EditDef = { [K in RuleCard]: { card: K; fields: readonly (keyof { ot: OvertimeParamsForm; annual: AnnualLeaveForm; pension: PensionForm }[K])[] } }[RuleCard];
const ot = (...fields: (keyof OvertimeParamsForm)[]): EditDef => ({ card: "ot", fields });
const annual = (...fields: (keyof AnnualLeaveForm)[]): EditDef => ({ card: "annual", fields });
const pension = (...fields: (keyof PensionForm)[]): EditDef => ({ card: "pension", fields });

export const RULE_EDITS = {
  weekdayRate: ot("weekdayTiers"),
  restDayRate: ot("restDayTiers"),
  holidayMin: ot("fixedHolidayMinChargeHours"),
  holidayPay: ot("fixedHolidayPay"),
  regularLeavePay: ot("regularLeavePay"),
  monthlyCap: ot("monthlyCapHours"),
  dailyCap: ot("dailyCapMinutes"),
  basis: ot("basis"),
  rounding: ot("unitMinutes", "mode", "minimumMinutes"),
  meal: ot("mealBreakEnabled", "mealMode", "mealAfterMinutes", "mealDeductMinutes"),
  offDayBreak: ot("offDayBreakEnabled", "offDayBreakFrom"),
  beyondCap: ot("beyondCap"),
  alerts: ot("monthlyAlertHours"),
  preApproval: ot("requirePreApproval"),
  unapproved: ot("excludeUnapproved"),
  divisor: ot("hourlyWageDivisor"),
  wageBase: ot("includeAttendanceBonus"),
  lateEarly: ot("lateEarlyEnabled"),
  approvedSheet: ot("requireApprovedSheet"),
  anomalyAck: ot("requireAnomalyAck"),
  mealTaxFree: pension("mealTaxFree"),
  annualDays: annual("tiers", "afterMonths", "perYearDays", "maxDays"),
  annualBasis: annual("basis"),
  annualType: annual("typeCode"),
  pensionRate: pension("employerRatePct"),
  selfContrib: pension("selfContribBase"),
  hourlyRounding: ot("hourlyDailyRoundingEnabled"),
  hourlyLunch: ot("hourlyLunchFullSpanOnly"),
  hourlyEarly: ot("hourlyIgnoreFlexStartCutoff"),
  excelScope: ot("excelCalcAppliesTo"),
  payDay: ot("payDayHourly", "payDayMonthly"),
  holidayRate: ot("holidayTiers", "holidayCompTime", "flatHourly"),
  regularLeaveRate: ot("regularLeaveTiers", "regularLeaveCompTime"),
  dailyRegular: ot("dailyRegularHours"),
  night: ot("nightFrom", "nightTo", "nightMultiplier"),
  attendanceBonus: ot("bonusBase", "bonusTiers"),
  flex: ot("flexEnabled", "flexStartFrom", "flexStartUntil", "flexWorkMinutes", "flexEffectiveFrom"),
  defaultLunch: ot("lunchStart", "lunchMinutes"),
} as const satisfies Record<string, EditDef>;
export type RuleEditKey = keyof typeof RULE_EDITS;

/* ------------------------------------------------------------ 對照表 --- */

/** custom＝沒有法定數字可比，由公司自己決定。 */
export type OverviewStatus = SettingStatus | "custom";

export interface OverviewRow {
  key: string;
  item: string;
  /** 短字，可用換行分成幾行。 */
  company: string;
  statutory: string;
  status: OverviewStatus;
  statusText: string;
  /** 點開才看到的說明；company／statutory 是完整寫法（和短字不同才有）。 */
  detail: { company?: string; statutory?: string; note: string; law?: string };
  /** 可以直接改 → 開哪個視窗。 */
  edit: RuleEditKey | null;
  /** 只能請工程人員改。 */
  engineer?: boolean;
  /** 不用另外改：把這個項目改好，這一列就跟著符合。 */
  fixedBy?: string;
  /** 在別的頁面改。 */
  link?: { label: string; href: string };
  /** 低於（超過）法定、且法定是明確數字：修改視窗給「填入法規建議值」。 */
  fillable?: boolean;
}

export interface OverviewGroup {
  title: string;
  rows: OverviewRow[];
}

export interface RuleOverview {
  groups: OverviewGroup[];
  fix: OverviewRow[];
  manual: OverviewRow[];
  total: number;
  /** 一句總結（法規追蹤頁也用這句）。 */
  headline: string;
  notices: string[];
}

const NO_LAW = "沒有規定，公司自訂";
const ORDER: Record<OverviewStatus, number> = { fix: 0, manual: 1, auto: 2, ok: 3, custom: 3 };
const num = (n: number) => String(Math.round(n * 1_000_000) / 1_000_000);
const money = (n: number) => Math.round(n).toLocaleString("zh-TW");
/** 特休逐月比到年資 40 年（和 annualLeaveShortfalls 同範圍）。 */
const SENIORITY_MONTHS = Array.from({ length: 481 }, (_, m) => m);
/** 段落文字（以「；」分段）→ 一段一行。 */
const lines = (text: string) => text.replaceAll("；", "\n");

/** 版本清單裡的內容是存檔原樣（沒補預設值）；比對前先補齊。有不合格式的值就照原樣比，才看得出哪裡不對。 */
export function rulesForOverview(config: object): RuleConfig {
  try {
    return parseRuleConfig(config);
  } catch {
    const raw = config as RuleConfig;
    return { ...raw, payroll: { ...raw.payroll, dailyRegularHours: raw.payroll.dailyRegularHours ?? 8 } };
  }
}

/** 比對結果 → 短字。沒列到的沿用原文。 */
function shorten(rules: RuleConfig, row: SettingCheckRow): { item?: string; company?: string; statutory?: string; edit?: RuleEditKey } {
  switch (row.key) {
    case "ot-weekday_ot":
      return { item: "平日加班", statutory: lines(row.statutory.replace("（都是「以上」）", "")), edit: "weekdayRate" };
    case "ot-rest_day":
      return { item: "休息日出勤", statutory: lines(row.statutory.replace("（都是「以上」）", "")), edit: "restDayRate" };
    case "ot-fixed_holiday":
    case "ot-regular_leave": {
      const cut = (text: string) => lines(text.replace(/；只要出勤就至少.*$/, ""));
      return { item: row.key === "ot-fixed_holiday" ? "國定假日出勤" : "例假日出勤", company: cut(row.company), statutory: `${cut(row.statutory)}${row.key === "ot-regular_leave" ? "\n另外補假 1 天" : ""}`, edit: row.key === "ot-fixed_holiday" ? "holidayRate" : "regularLeaveRate" };
    }
    case "ot-wage-base":
      return {
        item: "加班時薪含全勤獎金",
        company: row.statusText === "不適用" ? "用固定時薪" : rules.attendance_bonus.base <= 0 ? "沒有設全勤獎金" : resolveOvertimeIncludeAttendanceBonus(rules) ? "有算進去" : "沒有算進去",
        statutory: "每月固定發的要算進去",
        edit: "wageBase",
      };
    case "hourly-divisor":
      return { item: "時薪除數", statutory: `月薪 ÷ ${DEFAULT_HOURLY_WAGE_DIVISOR}`, edit: "divisor" };
    case "daily-regular-hours":
      return { statutory: `${LEGAL.dailyRegularHours} 小時以內`, edit: "dailyRegular" };
    case "ot-rounding": {
      const r = resolveOvertimeRounding(rules);
      const exact = r.unitMinutes <= 1 && r.minimumMinutes <= 0;
      const mode = r.mode === "floor" ? "無條件捨去" : r.mode === "ceil" ? "無條件進位" : "四捨五入";
      return { item: "加班取整", company: exact ? "照實際分鐘" : `${r.minimumMinutes > 0 ? `滿 ${r.minimumMinutes} 分鐘才算\n` : ""}每 ${r.unitMinutes} 分鐘${mode}`, statutory: "照實際分鐘", edit: "rounding" };
    }
    case "ot-meal": {
      const meal = resolveOvertimeMealBreak(rules);
      const off = !meal || meal.deductMinutes <= 0;
      return { item: "晚餐扣除", company: off ? "不扣" : meal.mode === "opt_in" ? `員工勾選才扣 ${meal.deductMinutes} 分鐘` : `加班超過 ${meal.afterMinutes} 分鐘\n自動扣 ${meal.deductMinutes} 分鐘`, statutory: "真的有休息才能扣", edit: "meal" };
    }
    case "off-day-break": {
      const set = rules.attendance?.offDayBreak;
      const rule = set === undefined ? DEFAULT_OFF_DAY_BREAK : set;
      const off = !rule || rule.breakMinutes <= 0;
      return { item: "假日出勤扣休息", company: off ? "不扣" : `做滿 ${hoursMinutesText(rule.everyMinutes)}後扣 ${rule.breakMinutes} 分鐘\n${rule.effectiveFrom} 起`, statutory: "真的有休息才能扣", edit: "offDayBreak" };
    }
    case "ot-monthly-cap":
      return { company: `${num(resolveOvertimeMonthlyCapHours(rules))} 小時`, statutory: `${STATUTORY_OVERTIME_MONTHLY_CAP_HOURS} 小時以內`, edit: "monthlyCap" };
    case "ot-daily-cap": {
      const cap = resolveOvertimeDailyCapMinutes(rules);
      return {
        company: hoursMinutesText(cap),
        statutory: `${hoursMinutesText(Math.max(0, LEGAL.dailyTotalHours - rules.payroll.dailyRegularHours) * 60)}以內\n一天總共 ${LEGAL.dailyTotalHours} 小時`,
        edit: "dailyCap",
      };
    }
    case "ot-exclude-unapproved":
      return { item: "沒核准的加班", company: resolveOvertimeExcludeUnapproved(rules) ? "不計薪" : "照打卡計薪", statutory: "有打卡就推定在工作", edit: "unapproved" };
    case "annual-leave": {
      const policy = resolveAnnualLeavePolicy(rules);
      const legalText = "滿半年 3 日起，最多 30 日";
      const isLegal = JSON.stringify([policy.table, policy.increment]) === JSON.stringify([DEFAULT_ANNUAL_LEAVE_TABLE, DEFAULT_ANNUAL_LEAVE_INCREMENT]);
      const short = annualLeaveShortfalls(policy.table, policy.increment)[0];
      if (short) {
        const at = `滿 ${seniorityText(short.fromMonths)}`;
        return { company: short.company > 0 ? `${at}只有 ${num(short.company)} 日` : `${at}沒有特休`, statutory: `${at}要有 ${num(short.statutory)} 日`, edit: "annualDays" };
      }
      const first = policy.table.find((t) => t.days > 0);
      // 照遞增規則實算到年資 40 年；上限填 30 但每年不加給的話，實際到不了 30。
      const max = Math.max(...SENIORITY_MONTHS.map((m) => annualLeaveDaysFor(m, policy.table, policy.increment)));
      return { company: isLegal ? legalText : first ? `滿${first.minMonths === 6 ? "半年" : ` ${num(first.minMonths)} 個月`} ${num(first.days)} 日起，最多 ${num(max)} 日` : "沒有給特休", statutory: legalText, edit: "annualDays" };
    }
    case "pension-rate":
      return { item: "公司提撥率", company: row.company.replace("（沒有另外設定）", ""), edit: "pensionRate" };
    case "leave-ok":
      return { company: "都請得到，沒有多扣薪", statutory: "都要能請，不能多扣薪" };
    default:
      return {};
  }
}

/** 合格的倍率小數取三位就好（1.666667 → 1.667），完整數字在點開的說明；不合格的不取，免得看起來像合格。 */
const shortRates = (text: string) => text.replace(/×(\d+\.\d{4,})/g, (_, n: string) => `×${Number(n).toFixed(3)}`);

const statusLabel = (status: OverviewStatus, text: string) =>
  status === "ok" ? (text.startsWith("合格") ? "符合" : text) : status === "manual" ? "要確認" : status === "auto" ? "已自動照法定" : status === "custom" ? "公司自訂" : text;

/** 低於法定、而且法定是明確數字的項目，可以一鍵填入。時薪除數比 240 小對員工較好，只有大於 240 才給。 */
const FILLABLE: ReadonlySet<RuleEditKey> = new Set(["weekdayRate", "restDayRate", "holidayMin", "monthlyCap", "dailyCap", "rounding", "divisor", "annualDays", "pensionRate", "mealTaxFree"]);

function fromCheck(rules: RuleConfig, row: SettingCheckRow): OverviewRow {
  const s = shorten(rules, row);
  const full = s.company ?? lines(row.company);
  const company = row.status === "ok" ? shortRates(full) : full;
  const statutory = s.statutory ?? row.statutory;
  const engineer = false; // 2026-12-28 業主：全部管理員可直接改，不再請工程人員
  const edit = engineer ? null : (s.edit ?? null);
  const link = !edit && !engineer ? (row.where ?? (row.key === "leave-ok" ? { label: "設定 → 假別", href: "/admin/leave-types" } : null)) : null;
  return {
    key: row.key,
    item: s.item ?? row.item,
    company,
    statutory,
    status: row.status,
    statusText: statusLabel(row.status, row.statusText),
    detail: {
      ...(company.replaceAll("\n", "；") !== row.company ? { company: row.company } : {}),
      ...(statutory.replaceAll("\n", "；") !== row.statutory ? { statutory: row.statutory } : {}),
      note: row.note,
      law: row.law,
    },
    edit,
    ...(engineer ? { engineer } : {}),
    ...(link ? { link: { label: "到假別設定", href: link.href } } : {}),
    ...(edit && FILLABLE.has(edit) && (edit === "divisor" ? row.status === "fix" : row.status !== "ok") ? { fillable: true } : {}),
  };
}

type Extra = Pick<OverviewRow, "key" | "item" | "company"> & { edit?: RuleEditKey; engineer?: boolean; statutory?: string; status?: OverviewStatus; statusText?: string; note: string; law?: string; fillable?: boolean };
function extra({ note, law, status = "custom", statusText, statutory = NO_LAW, edit, ...row }: Extra): OverviewRow {
  return { ...row, statutory, status, statusText: statusText ?? statusLabel(status, "合格"), detail: { note, ...(law ? { law } : {}) }, edit: edit ?? null };
}

/** 整張對照表。leaveTypes 連停用的一起給；讀不到給 null（假別那幾項就不比，並講明）。 */
export function buildRuleOverview(input: {
  rules: RuleConfig;
  leaveTypes: readonly CompanyLeaveType[] | null;
  today: string;
  /** 看已排定的版本時＝它開始採用的那天；法定假別仍以今天比（之後才上路的假別，到時系統會自動補建）。 */
  asOf?: string;
  version: { version: number; effectiveFrom: string | null; isDefault: boolean };
}): RuleOverview {
  const { rules, leaveTypes, version } = input;
  const today = input.asOf ?? input.today;
  const result = buildSettingChecks({ rules, leaveTypes: leaveTypes ?? [], today, version });
  const checks = new Map(result.rows.map((r) => [r.key, r]));
  const row = (key: string) => fromCheck(rules, checks.get(key)!);
  const notices = [...(result.notice ? [result.notice] : []), ...(leaveTypes ? [] : ["假別清單讀取失敗，「特休對應的假別」和法定假別這幾項沒有比對。請重新整理再試。"])];

  /* ---- 加班費倍率 ---- */
  const holidayCheck = checks.get("ot-fixed_holiday")!;
  const holiday = row("ot-fixed_holiday");
  // 只有「至少算幾小時」不足時，問題算在下面那一列，倍率本身是合格的。
  const onlyMinLow = holidayCheck.where === FORM_HOLIDAY_MIN;
  // 國定假日超過 8 小時的部分沿用平日加班倍率：只是平日設太低時，改好平日就一起符合，不用找工程人員。
  // 平日那列本身已符合就不適用（例如平日多切一段，國定假日取到的段不對），要請工程人員改。
  if (holidayCheck.status === "fix" && !onlyMinLow && checks.get("ot-weekday_ot")!.status === "fix") {
    const raised = (r: RuleConfig["overtime"]["rules"][number]) => raiseTiers((r.tiers ?? [{ multiplier: r.multiplier }]).map((t) => ({ uptoHours: t.uptoHours === undefined ? "" : String(t.uptoHours), multiplier: String(t.multiplier) })), "weekday_ot")
      .filter((t) => t.multiplier !== "")
      .map((t) => ({ multiplier: Number(t.multiplier), ...(t.uptoHours !== "" ? { uptoHours: Number(t.uptoHours) } : {}) })) as typeof r.tiers;
    const fixed = { ...rules, overtime: { ...rules.overtime, rules: rules.overtime.rules.map((r) => (r.when === "weekday_ot" ? { ...r, tiers: raised(r) } : r)) } };
    const again = buildSettingChecks({ rules: fixed, leaveTypes: [], today, version }).rows.find((r) => r.key === "ot-fixed_holiday");
    if (again?.status !== "fix" && row("ot-weekday_ot").edit) {
      Object.assign(holiday, { engineer: false, fixedBy: "平日加班", detail: { ...holiday.detail, note: "超過 8 小時的部分用的是「平日加班」的倍率。把「平日加班」改到法定，這一項就會一起符合，不用另外改。" } });
    }
  }
  // 例假日超過 8 小時的法定倍率有不同解讀，不能說「符合」；本來就不足的維持「低於法定」。
  const regularLeave = row("ot-regular_leave");
  if (regularLeave.status !== "fix") Object.assign(regularLeave, { status: "manual", statusText: "要確認" });
  regularLeave.detail = {
    ...regularLeave.detail,
    note: `${checks.get("ot-regular_leave")!.status === "ok" ? "前 8 小時的倍率不低於法定。" : checks.get("ot-regular_leave")!.note.replace("補假要由人資手動安排，系統只標示。", "")}超過 8 小時的倍率法規有不同解讀（勞基法第 24 條第 1 項第 3 款、第 40 條，可能要 ×2），請向勞資顧問確認。只有天災、事變或突發事件才能要求員工在例假日出勤，事後要補假；補假要由人資手動安排，系統只標示。`,
  };
  const holidayRaw = rules.overtime.rules.find((r) => r.when === "fixed_holiday");
  const holidayRule = resolveOvertimeRule(rules, "fixed_holiday");
  if (onlyMinLow && holidayRule) {
    Object.assign(holiday, { status: "ok", statusText: "符合", company: shortRates(lines(overtimeSegmentsText(overtimeSegments(holidayRule)))), detail: { note: "每一段倍率都不低於法定。", law: holidayCheck.law } });
  }
  const rawMin = holidayRaw?.minChargeHours ?? 0;
  const appliedMin = holidayRule?.minChargeHours ?? 0;
  const legalFloor = holidayRaw !== undefined && resolveHolidayPricing(rules) === "legal" && !holidayRaw.compTime && !holidayRaw.tiers?.length;
  // 法定計價時沒有另外填＝系統直接用 8 小時，不算設定偏低。
  const minStatus: OverviewStatus = appliedMin < 8 ? "fix" : holidayRaw?.minChargeHours !== undefined && rawMin < 8 ? "auto" : "ok";
  const holidayMin = extra({
    key: "holiday-min",
    item: "國定假日至少算幾小時",
    company: holidayRaw?.compTime ? "改給補休，不適用" : appliedMin > 0 ? `${num(minStatus === "auto" ? rawMin : appliedMin)} 小時` : "沒有設定",
    statutory: "8 小時（加發一日工資）",
    status: holidayRaw?.compTime ? "custom" : minStatus,
    statusText: holidayRaw?.compTime ? "不適用" : statusLabel(minStatus, minStatus === "fix" ? "要確認" : "合格"),
    edit: "holidayMin",
    fillable: !holidayRaw?.compTime && minStatus !== "ok",
    law: "勞基法第 39 條",
    note:
      minStatus === "auto"
        ? holidayCheck.note
        : `國定假日只要有出勤，做不到這個時數也照這個時數加發。${legalFloor ? "這是法定下限，填小於 8 不會生效。" : "目前系統完全照這裡填的時數算，請不要低於 8。"}`,
  });

  /* ---- 加班計算與上限 ---- */
  const basis = resolveOvertimeBasis(rules);
  const beyond = resolveOvertimeBeyondCap(rules);
  const alerts = resolveOvertimeMonthlyAlertHours(rules);

  /* ---- 薪資 ---- */
  const gates = resolvePayrollGates(rules);
  const bonus = rules.attendance_bonus;
  const taxFree = resolveMealTaxFreeMonthly(rules);

  /* ---- 特休 ---- */
  const policy = resolveAnnualLeavePolicy(rules);
  const annualCheck = checks.get("annual-leave")!;
  const annualDays = row("annual-leave");
  const calendar = policy.basis === "calendar";
  // 曆年制的「要確認」算在「假別年度」那一列；天數本身沒有不足。
  if (annualCheck.status === "manual") Object.assign(annualDays, { status: "ok", statusText: "符合", fillable: false, detail: { ...annualDays.detail, note: "每一段年資的天數都不低於法定。" } });
  const annualType = leaveTypes?.find((t) => t.code === policy.typeCode && !t.disabledAt);
  const typeMissing = leaveTypes !== null && !annualType;

  const leaveRows = leaveTypes ? buildSettingChecks({ rules, leaveTypes, today: input.today, version }).rows.filter((r) => r.key.startsWith("leave-")) : [];

  /* ---- 工時與出勤表 ---- */
  const flex = resolveFlexWindow(rules, today);
  const lunch = resolveDefaultLunch(rules);
  const daily = resolveHourlyDailyRounding(rules);
  const payDay = rules.payroll.payDay;
  const dailyMode = daily?.mode === "ceil" ? "無條件進位" : daily?.mode === "round" ? "四捨五入" : "無條件捨去";

  const groups: OverviewGroup[] = [
    {
      title: "加班費倍率",
      rows: [
        row("ot-weekday_ot"),
        row("ot-rest_day"),
        holiday,
        holidayMin,
        extra({
          key: "holiday-pay",
          item: "國定假日加發算法",
          company: resolveFixedHolidayPay(rules) === "max_weekday" ? "做 1 給 8 與平日倍率\n取高的" : "做 1 給 8",
          statutory: "至少加發一日工資",
          edit: "holidayPay",
          law: "勞基法第 39 條",
          note: "「取高的」＝整段工時再用平日加班倍率算一次，比做 1 給 8 多就給多的。特休被叫回來上班，算法和國定假日相同。",
        }),
        regularLeave,
        extra({
          key: "regular-leave-pay",
          item: "例假日加發算法",
          company: resolveRegularLeavePay(rules) === "statutory" ? "只算法定" : "法定與休息日算法\n取高的",
          statutory: "至少加發一日工資",
          edit: "regularLeavePay",
          law: "勞基法第 40 條",
          note: "「取高的」＝再用休息日的倍率算同樣時數，哪個多給哪個。兩種都要另外補假一日。",
        }),
        extra({
          key: "night",
          item: "夜間加給",
          company: `${rules.night.window.from}～${rules.night.window.to}\n另加時薪 ×${num(rules.night.multiplier)}`,
          edit: "night",
          note: "在這段時間工作的時數，另外加發「夜間時數 × 加班時薪 × 倍率」。",
        }),
      ],
    },
    {
      title: "加班計算與上限",
      rows: [
        row("ot-monthly-cap"),
        row("ot-daily-cap"),
        extra({
          key: "ot-basis",
          item: "從什麼時候開始算加班",
          company: basis === "shift" ? "超過班表工時\n班表超過 8 小時的班別會少算加班" : `一天超過 ${num(rules.payroll.dailyRegularHours)} 小時`,
          statutory: `一天超過 ${LEGAL.dailyRegularHours} 小時就要算`,
          ...(basis === "shift" ? { status: "manual" as const } : {}),
          ...(basis === "regularHours" && rules.payroll.dailyRegularHours <= LEGAL.dailyRegularHours ? { status: "ok" as const } : {}),
          edit: "basis",
          law: "勞基法第 30 條第 1 項（每日正常工時）、第 24 條",
          note:
            basis === "shift"
              ? "照當天班表的工時（扣掉休息）算，超過就是加班；沒有排班的日子以每日正常工時計。如果有班別的工時超過 8 小時，第 8 小時之後到下班前不會算加班，請確認班別設定。"
              : "例如 14:00–22:00 這種只有 7 小時的班，多做的第 1 小時還不算加班。要一超過班表就算，改成「超過班表工時」。",
        }),
        row("ot-rounding"),
        row("ot-meal"),
        row("off-day-break"),
        extra({
          key: "ot-beyond-cap",
          item: "超過每月上限的加班",
          company: beyond === "warn" ? "只提醒，薪資照算" : beyond === "pay_in_month" ? "照付進當月薪資" : "另外給付，不進薪資單",
          statutory: "一樣要給加班費",
          edit: "beyondCap",
          law: "勞基法第 24 條",
          note: "「另外給付」＝超過的時數記到加班另行給付，用現金或補休處理。改給補休要由員工自己選擇、公司同意才可以（勞基法第 32 條之 1）。",
        }),
        extra({
          key: "ot-alerts",
          item: "每月加班提醒門檻",
          company: alerts.length > 0 ? `${alerts.map(num).join("、")} 小時` : "不提醒",
          edit: "alerts",
          note: `員工當月加班累計到這些時數，系統會在月表標示提醒，不影響薪資。法定每月上限是 ${STATUTORY_OVERTIME_MONTHLY_CAP_HOURS} 小時。`,
        }),
        extra({
          key: "ot-pre-approval",
          item: "加班要先核准",
          company: resolveOvertimeRequirePreApproval(rules) ? "要先核准" : "不用",
          edit: "preApproval",
          note: "開啟後，沒有核准加班單的加班會在月表標示待確認。只影響提醒；要不要付錢看「沒核准的加班」。",
        }),
        row("ot-exclude-unapproved"),
      ],
    },
    {
      title: "薪資計算",
      rows: [
        row("hourly-divisor"),
        row("daily-regular-hours"),
        row("ot-wage-base"),
        extra({
          key: "late-early",
          item: "遲到早退扣款",
          company: resolveLateEarlyDeductionEnabled(rules) ? "照分鐘數扣" : "不扣",
          statutory: "只能扣沒上班的時間",
          status: "ok",
          edit: "lateEarly",
          law: "勞基法第 22 條第 2 項（工資應全額給付）",
          note: "開啟後，月薪制、日薪制的扣款 =（遲到 + 早退的分鐘數）÷ 60 × 時薪；時薪制不另外扣。",
        }),
        extra({
          key: "attendance-bonus",
          item: "全勤獎金",
          company: bonus.base > 0 ? `${money(bonus.base)} 元` : "沒有設定",
          edit: "attendanceBonus",
          note: bonus.base > 0 ? `依當月遲到累計分鐘扣：${attendanceTiersText(bonus.tiers).join("；")}。只看遲到，不因請假而扣。` : "這裡只看規則設定；個別員工薪資資料裡的全勤津貼不在這一項。",
        }),
        extra({
          key: "meal-tax-free",
          item: "伙食費免稅額",
          company: `每月 ${money(taxFree)} 元`,
          statutory: `每月 ${money(DEFAULT_MEAL_TAX_FREE_MONTHLY)} 元`,
          status: taxFree > DEFAULT_MEAL_TAX_FREE_MONTHLY ? "fix" : taxFree < DEFAULT_MEAL_TAX_FREE_MONTHLY ? "manual" : "ok",
          ...(taxFree > DEFAULT_MEAL_TAX_FREE_MONTHLY ? { statusText: "要確認" } : {}),
          fillable: taxFree !== DEFAULT_MEAL_TAX_FREE_MONTHLY,
          edit: "mealTaxFree",
          law: "營利事業所得稅查核準則第 88 條（112 年起）",
          note:
            taxFree > DEFAULT_MEAL_TAX_FREE_MONTHLY
              ? `超過 ${money(DEFAULT_MEAL_TAX_FREE_MONTHLY)} 元的部分應該要算進應稅薪資，現在被當成免稅。`
              : taxFree < DEFAULT_MEAL_TAX_FREE_MONTHLY
                ? "比法定少，員工的應稅薪資會被多算。請確認是不是公司要的。"
                : "固定津貼裡課稅方式選「伙食費」的，每人每月合計在這個金額內免稅，超過的部分要課稅。",
        }),
        extra({ key: "approved-sheet", item: "結薪前要先核准出勤表", company: gates.requireApprovedSheet ? "要" : "不用", edit: "approvedSheet", note: "開啟後，出勤月表還沒核准的員工不能結算薪資。" }),
        extra({ key: "anomaly-ack", item: "結薪前待確認項目先確認", company: gates.requireAnomalyAck ? "要" : "不用", edit: "anomalyAck", note: "開啟後，出勤待確認項目還沒確認的員工不能結算薪資。" }),
      ],
    },
    {
      title: "特休與假別",
      rows: [
        annualDays,
        extra({
          key: "annual-basis",
          item: "假別年度",
          company: calendar ? "曆年制，人資手動給" : "週年制，自動發放",
          statutory: "從到職日起算",
          status: calendar ? "manual" : "ok",
          edit: "annualBasis",
          law: "勞基法第 38 條",
          note: calendar ? "曆年制要另外和員工約定，而且系統不會自動發特休，要由人資在「假別餘額」手動給；請確認每個人按到職日比例換算後，天數沒有少於法定。" : "每位員工到職滿週年那天，系統自動發當期特休；事假、病假的年度額度也從到職日起算。",
        }),
        extra({
          key: "annual-type",
          item: "特休對應的假別",
          company: typeMissing ? "原本的假別找不到了" : (annualType?.name ?? "讀不到假別清單"),
          ...(typeMissing ? { status: "fix" as const, statusText: "要重選" } : {}),
          edit: "annualType",
          note: "自動發特休時，天數會記到這個假別的餘額。",
        }),
        ...leaveRows.map((r) => fromCheck(rules, r)),
      ],
    },
    {
      title: "勞退",
      rows: [
        row("pension-rate"),
        extra({
          key: "self-contrib",
          item: "員工自提的計算基數",
          company: rules.pension?.selfContribBase === "labor_insured" ? "勞保投保薪資" : "勞退月提繳工資",
          statutory: "勞退月提繳工資",
          status: rules.pension?.selfContribBase === "labor_insured" ? "manual" : "ok",
          edit: "selfContrib",
          law: "勞工退休金條例第 14 條",
          note: "公司提撥和員工自提用同一個基數（月提繳工資）。改用勞保投保薪資時，兩邊金額可能不同，請先確認和申報的一致。",
        }),
      ],
    },
    {
      title: "上下班與出勤表",
      rows: [
        extra({
          key: "hourly-rounding",
          item: "時薪制每日工時取整",
          company: daily ? `每 ${daily.unitMinutes} 分鐘${dailyMode}` : "照實際分鐘",
          statutory: "照實際分鐘",
          status: !daily ? "ok" : daily.mode === "ceil" ? "ok" : "manual",
          edit: "hourlyRounding",
          law: "勞基法第 22 條第 2 項（工資應全額給付）、第 30 條第 5、6 項（出勤紀錄逐日記載至分鐘）",
          note: daily && daily.mode !== "ceil" ? `每天的正常工時以 ${daily.unitMinutes} 分鐘為單位計算，不足的分鐘沒有付薪。請確認這是公司要的，員工事後可能要求補發。` : "時薪制員工每天的正常工時照打卡分鐘數計薪。",
        }),
        extra({
          key: "hourly-lunch",
          item: "時薪制午休扣法",
          company: resolveHourlyLunchDeductMode(rules) === "full_span_only" ? "跨過整段才扣" : "重疊幾分鐘就扣幾分鐘",
          statutory: "真的有休息才能扣",
          edit: "hourlyLunch",
          law: "勞基法第 35 條",
          note: "「跨過整段才扣」：上班時間涵蓋整段午休（例 12:00–13:00）才扣；中午 12:07 下班、12:30 才到都不扣。",
        }),
        extra({
          key: "hourly-early",
          item: "時薪制 08:00 前打卡",
          company: resolveHourlyIgnoreFlexStartCutoff(rules) ? "照實算工時" : "08:00 前不算",
          statutory: "有打卡就推定在工作",
          status: resolveHourlyIgnoreFlexStartCutoff(rules) ? "ok" : "manual",
          edit: "hourlyEarly",
          law: "勞動事件法第 38 條",
          note: "只影響工時，遲到的判斷不變。選「不算」時，如果員工真的提早開始工作，那段時間還是要給薪；請確認公司有要求員工 08:00 後才開始工作。",
        }),
        extra({
          key: "excel-scope",
          item: "上面三項套用到誰",
          company: resolveExcelCalcAppliesTo(rules) === "all" ? "全部員工" : "只有時薪制員工",
          edit: "excelScope",
          note: "這些是對齊公司出勤統計表 Excel 的算法；套用到的員工，出勤統計表也改用 Excel 版型。改完要重算月表，已核准或鎖定的不會變。",
        }),
        extra({
          key: "flex",
          item: "彈性上班",
          company: flex ? `${flex.startFrom}～${flex.startUntil} 上班\n做滿 ${num(flex.workMinutes / 60)} 小時` : "沒有啟用",
          edit: "flex",
          note: "沒有排班的上班日才套用：太早打的卡不算工時，超過最晚時間才算遲到。",
        }),
        extra({
          key: "default-lunch",
          item: "沒排班時的午休",
          company: lunch.minutes > 0 ? `${lunch.start} 起 ${lunch.minutes} 分鐘` : "不扣午休",
          statutory: "做 4 小時至少休息 30 分鐘",
          edit: "defaultLunch",
          ...(lunch.minutes >= 30 ? { status: "ok" as const } : {}),
          law: "勞基法第 35 條",
          note: "沒有排班的上班日，扣掉上班時間和這段午休重疊的分鐘；有排班的日子看班別自己的午休。",
        }),
        extra({
          key: "pay-day",
          item: "出勤表上的給付日期",
          company: payDay?.hourly || payDay?.monthly ? [payDay.hourly && `時薪制：次月 ${payDay.hourly} 日`, payDay.monthly && `月薪制：次月 ${payDay.monthly} 日`].filter(Boolean).join("\n") : "不顯示",
          edit: "payDay",
          note: "只影響出勤統計表最下面印的日期，不影響計薪。",
        }),
      ],
    },
  ];
  // 需要處理的排在該組最前面，其餘維持原順序（穩定排序）。
  for (const g of groups) g.rows.sort((a, b) => ORDER[a.status] - ORDER[b.status]);
  const all = groups.flatMap((g) => g.rows);
  const fix = all.filter((r) => r.status === "fix");
  const manual = all.filter((r) => r.status === "manual");
  const parts = [fix.length > 0 && `${fix.length} 項要確認`, manual.length > 0 && `${manual.length} 項要人工確認`].filter(Boolean);
  return {
    groups,
    fix,
    manual,
    total: all.length,
    headline: parts.length > 0 ? `${parts.join("，")}；其餘 ${all.length - fix.length - manual.length} 項沒有問題` : "目前的設定都符合法定",
    notices,
  };
}

/* ------------------------------------------------ 填入法規建議值 --- */

/** 倍率表：只把低於法定的段調高，高於法定的保留。填的是 @hr/rules 存的小數（1.334…，略高於分數）。 */
export function raiseTiers(rows: readonly TierFormRow[], when: "weekday_ot" | "rest_day"): TierFormRow[] {
  const legal = STATUTORY_OVERTIME_RULES.find((r) => r.when === when)!;
  const mine = rows
    .filter((r) => Number(r.multiplier) > 0)
    .map((r) => ({ multiplier: Number(r.multiplier), ...(Number(r.uptoHours) > 0 ? { uptoHours: Number(r.uptoHours) } : {}) }));
  const cuts = [...new Set([...mine, ...legal.tiers!].flatMap((t) => (t.uptoHours === undefined ? [] : [t.uptoHours])))].sort((a, b) => a - b);
  const out: { uptoHours: string; multiplier: string }[] = [];
  let from = 0;
  for (const upto of [...cuts, null]) {
    const mid = upto === null ? from + 1 : (from + upto) / 2;
    const legalRate = overtimeRateAt(legal, mid);
    const company = mine.length > 0 ? overtimeRateAt({ multiplier: mine[0]!.multiplier, tiers: mine }, mid) : 0;
    const multiplier = String(company >= exactRate(legalRate) - 1e-6 ? company : legalRate);
    const prev = out.at(-1);
    if (prev && prev.multiplier === multiplier) prev.uptoHours = upto === null ? "" : String(upto);
    else out.push({ uptoHours: upto === null ? "" : String(upto), multiplier });
    from = upto ?? from;
  }
  while (out.length < rows.length) out.push({ uptoHours: "", multiplier: "" });
  return out;
}

/**
 * 特休年資表：每一段年資取「目前」與「法定」較多的天數，不會比兩者都多。
 * 用「年資表＋遞增」寫得出來就用；寫不出來（例如公司自己把每年的天數都列進表裡）就把每個變動點逐列寫出，不再遞增。
 */
export function raiseAnnual(form: AnnualLeaveForm): Pick<AnnualLeaveForm, "tiers" | "afterMonths" | "perYearDays" | "maxDays"> {
  const mine = form.tiers.filter((t) => t.minMonths.trim() !== "" && t.days.trim() !== "" && Number.isFinite(Number(t.minMonths)) && Number.isFinite(Number(t.days))).map((t) => ({ minMonths: Number(t.minMonths), days: Number(t.days) }));
  const at = (table: readonly { minMonths: number; days: number }[], m: number) => [...table].sort((a, b) => a.minMonths - b.minMonths).filter((t) => t.minMonths <= m).at(-1)?.days ?? 0;
  const months = [...new Set([...mine, ...DEFAULT_ANNUAL_LEAVE_TABLE].map((t) => t.minMonths))].sort((a, b) => a - b);
  const legal = DEFAULT_ANNUAL_LEAVE_INCREMENT;
  const compact = (list: { m: number; days: number }[]) => list.filter((t, i) => (i === 0 ? t.days > 0 || list.length === 1 : t.days !== list[i - 1]!.days)).map((t) => ({ minMonths: t.m, days: t.days }));
  const table = compact(months.map((m) => ({ m, days: Math.max(at(mine, m), at(DEFAULT_ANNUAL_LEAVE_TABLE, m)) })));
  const value = (text: string, fallback: number) => (text.trim() !== "" && Number.isFinite(Number(text)) ? Number(text) : fallback);
  const own = { afterMonths: value(form.afterMonths, legal.afterMonths), perYearDays: value(form.perYearDays, legal.perYearDays), maxDays: value(form.maxDays, legal.maxDays) };
  const target = SENIORITY_MONTHS.map((m) => Math.max(annualLeaveDaysFor(m, mine, own), annualLeaveDaysFor(m, DEFAULT_ANNUAL_LEAVE_TABLE, legal)));
  const best = { afterMonths: Math.min(own.afterMonths, legal.afterMonths), perYearDays: Math.max(own.perYearDays, legal.perYearDays), maxDays: Math.max(own.maxDays, legal.maxDays) };
  const increment = [best, { ...legal }].find((inc) => target.every((days, m) => annualLeaveDaysFor(m, table, inc) === days));
  const out = increment ? { table, ...increment } : { table: compact(target.map((days, m) => ({ m, days }))), afterMonths: SENIORITY_MONTHS.length - 1, perYearDays: 0, maxDays: Math.max(...target) };
  return {
    tiers: out.table.map((t) => ({ minMonths: String(t.minMonths), days: String(t.days) })),
    afterMonths: String(out.afterMonths),
    perYearDays: String(out.perYearDays),
    maxDays: String(out.maxDays),
  };
}

/** 「填入法規建議值」要改哪些欄位；只回傳表單值，不存檔。 */
export function legalOvertimeFill(key: RuleEditKey, form: OvertimeParamsForm, rules: RuleConfig): Partial<OvertimeParamsForm> | null {
  switch (key) {
    case "weekdayRate":
      return { weekdayTiers: raiseTiers(form.weekdayTiers, "weekday_ot") };
    case "restDayRate":
      return { restDayTiers: raiseTiers(form.restDayTiers, "rest_day") };
    case "holidayMin":
      return { fixedHolidayMinChargeHours: "8" };
    case "monthlyCap":
      return { monthlyCapHours: String(STATUTORY_OVERTIME_MONTHLY_CAP_HOURS) };
    case "dailyCap":
      return { dailyCapMinutes: String(Math.max(1, Math.round((LEGAL.dailyTotalHours - rules.payroll.dailyRegularHours) * 60))) };
    case "rounding":
      return { unitMinutes: "1", minimumMinutes: "0" };
    case "divisor":
      return { hourlyWageDivisor: String(DEFAULT_HOURLY_WAGE_DIVISOR) };
    default:
      return null;
  }
}

export function legalPensionFill(key: RuleEditKey): Partial<PensionForm> | null {
  if (key === "pensionRate") return { employerRatePct: String(PENSION_EMPLOYER_RATE_MIN * 100) };
  if (key === "mealTaxFree") return { mealTaxFree: String(DEFAULT_MEAL_TAX_FREE_MONTHLY) };
  return null;
}

/* ------------------------------------------------ 規則參數頁的分頁 --- */

export type RulesTab = "overview" | "insurance" | "reminder" | "other";
export const RULES_TABS: { value: RulesTab; label: string }[] = [
  { value: "overview", label: "總覽" },
  { value: "insurance", label: "勞健保" },
  { value: "reminder", label: "打卡提醒" },
  { value: "other", label: "其他" },
];
/** 改版前的分頁名稱 → 現在的位置。 */
const OLD_TABS: Record<string, RulesTab> = { attendance: "overview", versions: "other", form: "other", advanced: "other" };

export function parseRulesTab(value: string | null | undefined): RulesTab {
  return RULES_TABS.find((t) => t.value === value)?.value ?? OLD_TABS[value ?? ""] ?? "overview";
}
