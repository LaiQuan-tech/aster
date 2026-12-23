"use client";

import { Fragment, useMemo, useEffect, useState } from "react";
import { MoneyInput } from "@/components/MoneyInput";
import { Card, PrimaryButton, ErrorText, Empty, Segmented, inputCls, labelCls } from "@/components/admin-ui";
import {
  getBranding,
  getLeaveTypes,
  getRuleConfig,
  saveRuleConfig,
  saveTenantSettings,
  type LeaveType,
  type RuleConfig,
  type RuleConfigResponse,
  type OvertimeRule,
  type OvertimeTier,
  type OvertimeWhen,
  type OvertimeRoundingMode,
  type TenantFeatures,
} from "@/lib/admin-api";
import {
  asExtConfig,
  getRuleConfigVersionsFull,
  isDefaultRuleVersion,
  ruleVersionLabel,
  type AnnualLeaveBasis,
  type InsuranceBracketSet,
  type OvertimeBasis,
  type OvertimeBeyondCap,
  type FixedHolidayPay,
  type RegularLeavePay,
  type RuleConfigExt,
  type RuleConfigVersionFull,
} from "@/lib/rule-config-api";
import { parseEmployerRatePct, parseMealTaxFree, parsePensionLevels } from "@/lib/fixed-allowances-api";
import { PunchReminderSettings } from "./_components/PunchReminderSettings";
import { RuleConfigDiff } from "@/components/RuleConfigDiff";
import { fmtLocaleDateTime as fmtDateTime } from "@/lib/ess-format";

/**
 * 頁內分頁（2026-09 後台簡化）：八張卡拆成五個面板，一次只畫一個；所有 state／handler 仍在同一個
 * 元件裡（切換面板不會丟掉未存的表單內容）。三筆假行事曆的清單卡已移除，逐日假日請至「行事曆」分頁；
 * 「員工端功能開放」另立 /admin/module-settings/ess-tabs。頁面標題與說明由 AdminShell 依路由表渲染。
 */
type Panel = "attendance" | "insurance" | "versions" | "form" | "json";

const PANEL_OPTIONS: { value: Panel; label: string }[] = [
  { value: "attendance", label: "差勤參數" },
  { value: "insurance", label: "勞健保" },
  { value: "versions", label: "規則版本" },
  { value: "form", label: "表單參數" },
  { value: "json", label: "原始 JSON" },
];

type YearStatus = "draft" | "published" | "locked";

/**
 * 假單附件上限的預設值（KB）。必須與伺服器預設一致：apps/api/src/services/profile-fields.ts 的
 * `DEFAULT_ATTACHMENT_BYTES = 3 * 1024 * 1024`（3 MB ＝ 3072 KB）——2026-09-23 正式站驗收發現這裡
 * 原本寫 300，租戶沒設過表單參數的話按一次「儲存表單參數」就把上限靜默縮成 300 KB（小 10 倍）。
 */
const DEFAULT_ATTACHMENT_LIMIT_KB = 3072;

/** 版本比對下拉的選項文字：v0 不寫生效日（它沒有），其餘寫「v3（生效 2026-10-01）」。 */
function ruleVersionOptionLabel(v: RuleConfigVersionFull): string {
  return isDefaultRuleVersion(v) ? ruleVersionLabel(v) : `${ruleVersionLabel(v)}（生效 ${v.effectiveFrom ?? "—"}）`;
}

const YEAR_STATUS_META: Record<YearStatus, { label: string; cls: string }> = {
  draft: { label: "草稿", cls: "bg-amber-50 text-amber-700" },
  published: { label: "已發佈", cls: "bg-green-50 text-green-700" },
  locked: { label: "已鎖定", cls: "bg-slate-100 text-slate-700" },
};

/**
 * 員工可自行修改的資料區塊。key 必須與 apps/api/src/services/profile-fields.ts 的 PROFILE_SECTIONS
 * 一致（順序也一致；api 的 __tests__/profile-fields.test.ts 會檢查）。
 */
const FIELD_OPTIONS = [
  { value: "basic", label: "基本資料" },
  { value: "contact", label: "通訊資料" },
  { value: "bank", label: "匯款帳號" },
  { value: "education", label: "學歷" },
  { value: "certification", label: "證照" },
  { value: "workHistory", label: "工作經歷" },
];

/* --------------------------------------------- 加班與計薪參數（亞斯特出勤表） --- */
/**
 * 這個區塊把 packages/rules/src/rules-schema.ts 的加班/計薪 knob 做成表單覆蓋
 * ruleConfig.config 的對應欄位，其餘欄位（attendance_bonus / night / insurance）
 * 原樣保留。所有數字欄位在表單內存字串，避免 controlled input 出現 NaN；儲存時
 * 才轉數字，轉不出來就退回目前值或欄位預設值。
 *
 * 三段倍率與固定假日 minChargeHours 的預設值取自
 * packages/rules/src/__tests__/golden.test.ts「規則五 亞斯特 115-06」：
 * 前 2h ×1.334、2–8h ×1.666667、8h 以上 ×2.666667；固定假日 ×1 做 1 給 8。
 */

interface TierFormRow {
  uptoHours: string;
  multiplier: string;
}

const ASTER_STATUTORY_TIERS: [TierFormRow, TierFormRow, TierFormRow] = [
  { uptoHours: "2", multiplier: "1.334" },
  { uptoHours: "8", multiplier: "1.666667" },
  { uptoHours: "", multiplier: "2.666667" },
];

/** 與 @hr/rules DEFAULT_OFF_DAY_BREAK 相同。 */
const DEFAULT_OFF_DAY_BREAK = { everyMinutes: 240, breakMinutes: 30, effectiveFrom: "2027-01-01" };

interface OvertimeParamsForm {
  unitMinutes: string;
  mode: OvertimeRoundingMode;
  minimumMinutes: string;
  mealBreakEnabled: boolean;
  /** 2026-10-17：auto＝延長工時超過門檻就自動扣；opt_in＝員工下班打卡勾「有用公司晚餐」（或月表上勾）才扣。 */
  mealMode: "auto" | "opt_in";
  mealAfterMinutes: string;
  mealDeductMinutes: string;
  dailyCapMinutes: string;
  monthlyAlertHours: [string, string, string];
  hourlyWageDivisor: string;
  fixedHolidayMinChargeHours: string;
  weekdayTiers: [TierFormRow, TierFormRow, TierFormRow];
  restDayTiers: [TierFormRow, TierFormRow, TierFormRow];
  lateEarlyEnabled: boolean;
  requireApprovedSheet: boolean;
  requireAnomalyAck: boolean;
  /* 2026-09-23 需求補齊（M1／W9）*/
  basis: OvertimeBasis;
  monthlyCapHours: string;
  beyondCap: OvertimeBeyondCap;
  /* 2026-10-17 驗收修正：例假／國定假日加發計法 */
  regularLeavePay: RegularLeavePay;
  fixedHolidayPay: FixedHolidayPay;
  /* 2026-11 加班事前核准制：overtime.requirePreApproval（省略＝false）。 */
  requirePreApproval: boolean;
  /* 2026-12-24 未核准不計入（預設關）、假日出勤休息時間（預設開、2027-01-01 起）。 */
  excludeUnapproved: boolean;
  offDayBreakEnabled: boolean;
  offDayBreakFrom: string;
  /* 2026-11-11 全勤獎金計入加班費基數：overtime.includeAttendanceBonus（省略＝false，未設定顯示關閉）。 */
  includeAttendanceBonus: boolean;
  /* 2026-12-11 時薪制計薪口徑（只對薪資結構為時薪制的員工生效；預設全關＝現行算法）。 */
  hourlyDailyRoundingEnabled: boolean;
  /** 套用範圍：'hourly'＝只有時薪制（預設）、'all'＝全部員工（月薪制套用前請業主確認）。 */
  excelCalcAppliesTo: "hourly" | "all";
  hourlyLunchFullSpanOnly: boolean;
  hourlyIgnoreFlexStartCutoff: boolean;
  /** 給付日期＝次月幾日（payroll.payDay）；""＝不顯示（現行）。 */
  payDayHourly: string;
  payDayMonthly: string;
}

const DEFAULT_OT_FORM: OvertimeParamsForm = {
  unitMinutes: "30",
  mode: "floor",
  minimumMinutes: "30",
  mealBreakEnabled: true,
  mealMode: "auto",
  mealAfterMinutes: "180",
  mealDeductMinutes: "30",
  dailyCapMinutes: "240",
  monthlyAlertHours: ["36", "40", "46"],
  hourlyWageDivisor: "240",
  fixedHolidayMinChargeHours: "8",
  weekdayTiers: ASTER_STATUTORY_TIERS,
  restDayTiers: ASTER_STATUTORY_TIERS,
  lateEarlyEnabled: false,
  requireApprovedSheet: false,
  requireAnomalyAck: true,
  basis: "regularHours",
  monthlyCapHours: "40",
  beyondCap: "settle_separately",
  regularLeavePay: "max_rest_day",
  fixedHolidayPay: "statutory",
  requirePreApproval: false,
  excludeUnapproved: false,
  offDayBreakEnabled: true,
  offDayBreakFrom: DEFAULT_OFF_DAY_BREAK.effectiveFrom,
  includeAttendanceBonus: false,
  hourlyDailyRoundingEnabled: false,
  excelCalcAppliesTo: "hourly",
  payDayHourly: "",
  payDayMonthly: "",
  hourlyLunchFullSpanOnly: false,
  hourlyIgnoreFlexStartCutoff: false,
};

function tiersToForm(tiers: OvertimeTier[] | undefined): [TierFormRow, TierFormRow, TierFormRow] {
  if (!tiers || tiers.length === 0) return ASTER_STATUTORY_TIERS;
  const at = (i: number): TierFormRow => {
    const t = tiers[i];
    if (!t) return { uptoHours: "", multiplier: "" };
    return { uptoHours: t.uptoHours !== undefined ? String(t.uptoHours) : "", multiplier: String(t.multiplier) };
  };
  return [at(0), at(1), at(2)];
}

function alertHoursToForm(hours: number[] | undefined): [string, string, string] {
  // 與 API 預設一致（2026-12-11 起 [36, 40, 46]）。
  const source = hours && hours.length > 0 ? hours : [36, 40, 46];
  const at = (i: number) => (source[i] !== undefined ? String(source[i]) : "");
  return [at(0), at(1), at(2)];
}

/** 由目前 config 推算表單初值；config 缺的欄位一律套引擎 resolve* 的同一組預設值。 */
function hydrateOvertimeForm(config: RuleConfig): OvertimeParamsForm {
  const ot = asExtConfig(config).overtime;
  const weekday = ot.rules.find((r) => r.when === "weekday_ot");
  const rest = ot.rules.find((r) => r.when === "rest_day");
  const fixed = ot.rules.find((r) => r.when === "fixed_holiday");
  const mealBreak = ot.mealBreak;
  return {
    unitMinutes: String(ot.rounding?.unitMinutes ?? 30),
    mode: ot.rounding?.mode ?? "floor",
    minimumMinutes: String(ot.rounding?.minimumMinutes ?? 30),
    // schema 語意：省略 mealBreak = 用預設（視為啟用）；明確 null 才是關閉。
    mealBreakEnabled: mealBreak !== null,
    // 沒帶 mode＝auto（舊設定）。門檻／扣除分鐘的預設依模式（與引擎 resolveOvertimeMealBreak 相同）：auto 180／30、opt_in 0／60。
    mealMode: mealBreak?.mode === "opt_in" ? "opt_in" : "auto",
    mealAfterMinutes: String(mealBreak?.afterMinutes ?? (mealBreak?.mode === "opt_in" ? 0 : 180)),
    mealDeductMinutes: String(mealBreak?.deductMinutes ?? (mealBreak?.mode === "opt_in" ? 60 : 30)),
    dailyCapMinutes: String(ot.dailyCapMinutes ?? 240),
    monthlyAlertHours: alertHoursToForm(ot.monthlyAlertHours),
    hourlyWageDivisor: String(config.payroll.hourlyWageDivisor ?? 240),
    fixedHolidayMinChargeHours: String(fixed?.minChargeHours ?? 8),
    weekdayTiers: tiersToForm(weekday?.tiers),
    restDayTiers: tiersToForm(rest?.tiers),
    lateEarlyEnabled: config.leave_deduction?.lateEarly?.enabled ?? false,
    requireApprovedSheet: config.payroll.requireApprovedSheet ?? false,
    requireAnomalyAck: config.payroll.requireAnomalyAck ?? true,
    // 預設值與 @hr/rules 的 resolveOvertimeBasis／MonthlyCapHours／BeyondCap 同一組。
    basis: ot.basis ?? "regularHours",
    monthlyCapHours: String(ot.monthlyCapHours ?? 40),
    beyondCap: ot.beyondCap ?? "settle_separately",
    // 與 @hr/rules resolveRegularLeavePay／resolveFixedHolidayPay 同一組預設。
    regularLeavePay: ot.regularLeavePay ?? "max_rest_day",
    fixedHolidayPay: ot.fixedHolidayPay ?? "statutory",
    requirePreApproval: ot.requirePreApproval === true,
    excludeUnapproved: ot.excludeUnapproved === true,
    offDayBreakEnabled: asExtConfig(config).attendance?.offDayBreak !== null,
    offDayBreakFrom: asExtConfig(config).attendance?.offDayBreak?.effectiveFrom ?? DEFAULT_OFF_DAY_BREAK.effectiveFrom,
    // 與 @hr/rules resolveOvertimeIncludeAttendanceBonus 同一組預設（省略＝true）。
    includeAttendanceBonus: ot.includeAttendanceBonus === true,
    // 時薪制計薪口徑（2026-12-11）：省略＝關（現行算法）。
    hourlyDailyRoundingEnabled: asExtConfig(config).payroll.hourlyDailyRounding !== undefined,
    excelCalcAppliesTo: asExtConfig(config).payroll.excelCalcAppliesTo === "all" ? "all" : "hourly",
    hourlyLunchFullSpanOnly: asExtConfig(config).attendance?.hourlyLunchDeductMode === "full_span_only",
    hourlyIgnoreFlexStartCutoff: asExtConfig(config).attendance?.hourlyIgnoreFlexStartCutoff === true,
    payDayHourly: asExtConfig(config).payroll.payDay?.hourly != null ? String(asExtConfig(config).payroll.payDay?.hourly) : "",
    payDayMonthly: asExtConfig(config).payroll.payDay?.monthly != null ? String(asExtConfig(config).payroll.payDay?.monthly) : "",
  };
}

/* --------------------------------------------- 特休（週年制）W1 --- */
/**
 * 年資→天數表以「日」設定（勞基法 §38 的級距），發放時由排程 ×
 * payroll.dailyRegularHours 轉成小時寫進 leave_balances（餘額桶存的是小時）。
 * 整段留空＝全部用引擎預設（見 @hr/rules resolveAnnualLeavePolicy），
 * 所以表單只在「與預設不同」時才送出——這樣租戶設定裡不會塞一堆等同預設的值。
 */
interface AnnualTierRow {
  minMonths: string;
  days: string;
}

interface AnnualLeaveForm {
  basis: AnnualLeaveBasis;
  tiers: AnnualTierRow[];
  afterMonths: string;
  perYearDays: string;
  maxDays: string;
  typeCode: string;
}

const DEFAULT_ANNUAL_TIERS: AnnualTierRow[] = [
  { minMonths: "6", days: "3" },
  { minMonths: "12", days: "7" },
  { minMonths: "24", days: "10" },
  { minMonths: "36", days: "14" },
  { minMonths: "60", days: "15" },
  { minMonths: "120", days: "16" },
];

const DEFAULT_ANNUAL_FORM: AnnualLeaveForm = {
  basis: "anniversary",
  tiers: DEFAULT_ANNUAL_TIERS,
  afterMonths: "120",
  perYearDays: "1",
  maxDays: "30",
  typeCode: "annual",
};

function hydrateAnnualLeaveForm(config: RuleConfig): AnnualLeaveForm {
  const leave = asExtConfig(config).leave;
  const tiers = leave?.annualLeaveTable;
  return {
    basis: leave?.annualLeaveBasis ?? "anniversary",
    tiers:
      tiers && tiers.length > 0
        ? [...tiers]
            .sort((a, b) => a.minMonths - b.minMonths)
            .map((t) => ({ minMonths: String(t.minMonths), days: String(t.days) }))
        : DEFAULT_ANNUAL_TIERS,
    afterMonths: String(leave?.annualLeaveIncrement?.afterMonths ?? 120),
    perYearDays: String(leave?.annualLeaveIncrement?.perYearDays ?? 1),
    maxDays: String(leave?.annualLeaveIncrement?.maxDays ?? 30),
    typeCode: leave?.annualLeaveTypeCode ?? "annual",
  };
}

/* --------------------------------------------- 勞健保費率（C5，工讀生時薪制配套） --- */
/**
 * config.insurance 在 admin-api.ts 維持 `insurance?: unknown`（該檔本次只動
 * salary 區段，不動 RuleConfig 型別區），形狀在這裡自行 narrow。
 *
 * 留白（任一欄位空白）＝不計勞健保——payroll-engine 的判斷是
 * `ins && salary.laborInsuredSalary ? ... : 0`，沒有 insurance 整段就是 0,
 * 這跟「費率填 0」意義不同（後者仍會走保費公式，只是算出 0 元；前者是
 * 完全不進這條計算路徑）。所以表單用「四個欄位是否都有值」決定要不要送出
 * 整段 insurance，而不是把空白存成數字 0。
 */
interface InsuranceRatePair {
  rate: string;
  employeeShare: string;
}

/**
 * 投保級距表（M12，2026-09-23）：一組級距含生效日，勞保／健保各一串由小到大的
 * 投保薪資。HR 設定薪資沒帶投保薪資時，API 自動選「≥ 基數的最小級距」。
 * 表單用字串收，存檔時才切成數字（逗號／空白／換行都當分隔）。
 */
interface BracketSetForm {
  effectiveFrom: string;
  labor: string;
  health: string;
}

interface InsuranceParamsForm {
  labor: InsuranceRatePair;
  health: InsuranceRatePair;
  brackets: BracketSetForm[];
}

const DEFAULT_INSURANCE_FORM: InsuranceParamsForm = {
  labor: { rate: "", employeeShare: "" },
  health: { rate: "", employeeShare: "" },
  brackets: [],
};

/** "28590, 28800 30300" → [28590, 28800, 30300]（由小到大，去掉非數字）。 */
function parseBracketList(input: string): number[] {
  return input
    .split(/[\s,、]+/)
    .map((v) => Number(v.replace(/[^0-9.]/g, "")))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
}

/** config.allowance.mealTaxFreeMonthly → 表單字串；沒設定回空白（＝預設 3,000）。 */
function mealTaxFreeOf(config: unknown): string {
  const v = (config as { allowance?: { mealTaxFreeMonthly?: unknown } } | null)?.allowance?.mealTaxFreeMonthly;
  return typeof v === "number" && Number.isFinite(v) ? String(v) : "";
}

/** config.pension.wageBrackets → 表單列（levels 以逗號串起來）；沒設定＝[]（＝系統內建 115 年版）。 */
function pensionBracketsOf(config: unknown): Array<{ effectiveFrom: string; levels: string }> {
  const list = (config as { pension?: { wageBrackets?: unknown } } | null)?.pension?.wageBrackets;
  if (!Array.isArray(list)) return [];
  return list
    .filter((b): b is { effectiveFrom: string; levels: number[] } => !!b && typeof b === "object" && typeof (b as { effectiveFrom?: unknown }).effectiveFrom === "string" && Array.isArray((b as { levels?: unknown }).levels))
    .map((b) => ({ effectiveFrom: b.effectiveFrom, levels: b.levels.join(", ") }));
}

/** config.pension.employerRate（比例）→ 表單「%」字串；沒設定回空白（＝預設 6%）。 */
function employerRatePctOf(config: unknown): string {
  const rate = (config as { pension?: { employerRate?: unknown } } | null)?.pension?.employerRate;
  return typeof rate === "number" && Number.isFinite(rate) ? String(Math.round(rate * 10000) / 100) : "";
}

/** 由目前 config.insurance（unknown）安全解析表單初值；形狀不對或缺省一律回退成空白（=未設定）。 */
function hydrateInsuranceForm(insurance: unknown): InsuranceParamsForm {
  if (!insurance || typeof insurance !== "object") return DEFAULT_INSURANCE_FORM;
  const ins = insurance as {
    labor?: { rate?: unknown; employeeShare?: unknown };
    health?: { rate?: unknown; employeeShare?: unknown };
    brackets?: unknown;
  };
  const toStr = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? String(v) : "");
  const nums = (v: unknown) => (Array.isArray(v) ? v.filter((n): n is number => typeof n === "number").join(", ") : "");
  const brackets = Array.isArray(ins.brackets)
    ? (ins.brackets as Array<{ effectiveFrom?: unknown; labor?: unknown; health?: unknown }>)
        .map((b) => ({
          effectiveFrom: typeof b.effectiveFrom === "string" ? b.effectiveFrom : "",
          labor: nums(b.labor),
          health: nums(b.health),
        }))
        .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))
    : [];
  // 沒設定 → 預帶法定值（勞保 12.5%／員工 20%、健保 5.17%／員工 30%；2026-12-11 業主），按儲存才生效。
  return {
    labor: ins.labor
      ? { rate: toStr(ins.labor.rate), employeeShare: toStr(ins.labor.employeeShare) }
      : { rate: "0.125", employeeShare: "0.2" },
    health: ins.health
      ? { rate: toStr(ins.health.rate), employeeShare: toStr(ins.health.employeeShare) }
      : { rate: "0.0517", employeeShare: "0.3" },
    brackets,
  };
}

function buildTieredRule(
  when: OvertimeWhen,
  tiers: [TierFormRow, TierFormRow, TierFormRow],
  existing: OvertimeRule | undefined,
): OvertimeRule {
  const t1 = { uptoHours: Number(tiers[0].uptoHours) || 2, multiplier: Number(tiers[0].multiplier) || 1 };
  const t2 = { uptoHours: Number(tiers[1].uptoHours) || 8, multiplier: Number(tiers[1].multiplier) || 1 };
  const t3 = { multiplier: Number(tiers[2].multiplier) || 1 };
  return {
    when,
    // 沒有 tiers 時的後備單一倍率；有 tiers 時引擎忽略，取第一段當代表值。
    multiplier: t1.multiplier,
    tiers: [t1, t2, t3],
    compTime: existing?.compTime,
  };
}

function buildFixedHolidayRule(existing: OvertimeRule | undefined, minChargeHoursInput: string): OvertimeRule {
  const parsed = Number(minChargeHoursInput);
  const minChargeHours =
    minChargeHoursInput.trim() !== "" && Number.isFinite(parsed) ? parsed : existing?.minChargeHours;
  return {
    when: "fixed_holiday",
    multiplier: existing?.multiplier ?? 1,
    compTime: existing?.compTime,
    tiers: existing?.tiers,
    minChargeHours,
  };
}

function TierEditor({
  title,
  hint,
  tiers,
  onChange,
}: {
  title: string;
  hint: string;
  tiers: [TierFormRow, TierFormRow, TierFormRow];
  onChange: (index: 0 | 1 | 2, field: "uptoHours" | "multiplier", value: string) => void;
}) {
  const rowLabels = ["第 1 段（≤2h）", "第 2 段（≤8h）", "第 3 段（其後）"];
  return (
    <div>
      <p className="mb-2 text-sm font-medium text-gray-700">{title}</p>
      <div className="overflow-x-auto rounded-lg border border-gray-100">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-gray-100 text-xs text-gray-500">
              <th className="py-1.5 pl-3">段別</th>
              <th className="py-1.5">上限（小時）</th>
              <th className="py-1.5 pr-3">倍率</th>
            </tr>
          </thead>
          <tbody>
            {([0, 1, 2] as const).map((i) => (
              <tr key={i} className="border-t border-gray-50">
                <td className="py-1.5 pl-3 text-xs text-gray-500">{rowLabels[i]}</td>
                <td className="py-1.5">
                  {i === 2 ? (
                    <span className="text-xs text-gray-400">無上限</span>
                  ) : (
                    <input
                      type="number"
                      min={0}
                      step="any"
                      value={tiers[i].uptoHours}
                      onChange={(e) => onChange(i, "uptoHours", e.target.value)}
                      className="w-20 rounded-md border border-gray-300 px-2 py-1 text-sm"
                    />
                  )}
                </td>
                <td className="py-1.5 pr-3">
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={tiers[i].multiplier}
                    onChange={(e) => onChange(i, "multiplier", e.target.value)}
                    className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-1 text-xs text-gray-400">{hint}</p>
    </div>
  );
}

/* --------------------------------------------- 規則版本生效日（C4） --- */
/**
 * 存規則時可選「這次改動何時生效」，對應 saveRuleConfig 的 opts.effectiveFrom：
 * "now" = 立即生效（今天）、"nextMonth"（不傳 opts）= 後端預設下個月1號、
 * "custom" = 指定日期，實際送出 'YYYY-MM-DD'。
 */
type EffectiveMode = "now" | "nextMonth" | "custom";

function toEffectiveOpts(mode: EffectiveMode, date: string): { effectiveFrom?: string } {
  if (mode === "now") return { effectiveFrom: "now" };
  if (mode === "custom") return date ? { effectiveFrom: date } : {};
  return {};
}

/**
 * 本地「今天」（YYYY-MM-DD，瀏覽器本地時區）。不用 toISOString().slice(0,10)：
 * UTC+8 時區下每天 00:00–08:00 會少算一天（同 apps/web/src/lib/projects-ext-api.ts
 * 的 localTodayKey 註解），這裡只是顯示文案用，不影響送給後端的 effectiveFrom 值。
 */
function localTodayKey(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 存檔成功後的提示文案；effectiveFrom 來自 saveRuleConfig 的回傳值。 */
function describeSaveResult(version: number, effectiveFrom: string): string {
  return effectiveFrom <= localTodayKey()
    ? `已儲存第 ${version} 版，已立即生效`
    : `已儲存第 ${version} 版，將於 ${effectiveFrom} 生效`;
}

function EffectiveDateFields({
  mode,
  date,
  onModeChange,
  onDateChange,
  groupName,
}: {
  mode: EffectiveMode;
  date: string;
  onModeChange: (mode: EffectiveMode) => void;
  onDateChange: (date: string) => void;
  groupName: string;
}) {
  return (
    <div>
      <label className={labelCls}>生效時間</label>
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-1.5 text-sm text-gray-700">
          <input type="radio" name={groupName} checked={mode === "now"} onChange={() => onModeChange("now")} />
          立即生效
        </label>
        <label className="flex items-center gap-1.5 text-sm text-gray-700">
          <input
            type="radio"
            name={groupName}
            checked={mode === "nextMonth"}
            onChange={() => onModeChange("nextMonth")}
          />
          下個月 1 日生效
        </label>
        <label className="flex items-center gap-1.5 text-sm text-gray-700">
          <input type="radio" name={groupName} checked={mode === "custom"} onChange={() => onModeChange("custom")} />
          指定日期
        </label>
        {mode === "custom" && (
          <input
            type="date"
            min={localTodayKey()}
            value={date}
            onChange={(e) => onDateChange(e.target.value)}
            className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
          />
        )}
      </div>
    </div>
  );
}

/** 給付日期表單 → payroll.payDay（1–31 才收；兩個都沒有＝undefined，不寫鍵）。 */
function payDayOf(hourly: string, monthly: string): { hourly?: number; monthly?: number } | undefined {
  const day = (t: string) => {
    const n = Number(t.trim());
    return t.trim() !== "" && Number.isInteger(n) && n >= 1 && n <= 31 ? n : undefined;
  };
  const out: { hourly?: number; monthly?: number } = {};
  const h = day(hourly);
  const m = day(monthly);
  if (h != null) out.hourly = h;
  if (m != null) out.monthly = m;
  return Object.keys(out).length > 0 ? out : undefined;
}

export default function ModuleSettingsPage() {
  const [panel, setPanel] = useState<Panel>("attendance");
  const [ruleConfig, setRuleConfig] = useState<RuleConfigResponse | null>(null);
  const [otForm, setOtForm] = useState<OvertimeParamsForm>(DEFAULT_OT_FORM);
  const [features, setFeatures] = useState<TenantFeatures>({});
  const [myDataRequiresApproval, setMyDataRequiresApproval] = useState(true);
  const [editableFields, setEditableFields] = useState("basic,contact,bank,education,certification,workHistory");
  const [attachmentLimitKb, setAttachmentLimitKb] = useState(String(DEFAULT_ATTACHMENT_LIMIT_KB));
  const [activeYear, setActiveYear] = useState(String(new Date().getFullYear()));
  const [yearStatus, setYearStatus] = useState<YearStatus>("published");
  const [workCalendar, setWorkCalendar] = useState("台灣行事曆");
  const [attendanceCutoffDay, setAttendanceCutoffDay] = useState("25");
  const [allowEmployeeDispute, setAllowEmployeeDispute] = useState(true);
  const [enableAutoSettlement, setEnableAutoSettlement] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [ruleVersions, setRuleVersions] = useState<RuleConfigVersionFull[] | null>(null);
  const [ruleVersionsError, setRuleVersionsError] = useState<string | null>(null);
  // M9 版本比對：選兩版看差異；null = 還沒選（預設挑最新兩版）。
  const [diffBase, setDiffBase] = useState<number | null>(null);
  const [diffTarget, setDiffTarget] = useState<number | null>(null);
  const [viewVersion, setViewVersion] = useState<number | null>(null);
  const [jsonEffectiveMode, setJsonEffectiveMode] = useState<EffectiveMode>("nextMonth");
  const [jsonEffectiveDate, setJsonEffectiveDate] = useState("");
  const [otEffectiveMode, setOtEffectiveMode] = useState<EffectiveMode>("nextMonth");
  const [otEffectiveDate, setOtEffectiveDate] = useState("");
  const [insuranceForm, setInsuranceForm] = useState<InsuranceParamsForm>(DEFAULT_INSURANCE_FORM);
  const [insuranceEffectiveMode, setInsuranceEffectiveMode] = useState<EffectiveMode>("nextMonth");
  const [insuranceEffectiveDate, setInsuranceEffectiveDate] = useState("");
  // 2026-11-08 雇主勞退提撥率（畫面用「%」，存比例）；空白＝未設定（預設 6%）。
  const [pensionPct, setPensionPct] = useState("");
  const [pensionSelfBase, setPensionSelfBase] = useState<"pension_wage" | "labor_insured">("pension_wage");
  const [mealTaxFree, setMealTaxFree] = useState("");
  const [pensionBrackets, setPensionBrackets] = useState<Array<{ effectiveFrom: string; levels: string }>>([]);
  const [pensionEffectiveMode, setPensionEffectiveMode] = useState<EffectiveMode>("nextMonth");
  const [pensionEffectiveDate, setPensionEffectiveDate] = useState("");
  const [annualForm, setAnnualForm] = useState<AnnualLeaveForm>(DEFAULT_ANNUAL_FORM);
  const [annualEffectiveMode, setAnnualEffectiveMode] = useState<EffectiveMode>("nextMonth");
  const [annualEffectiveDate, setAnnualEffectiveDate] = useState("");
  const [leaveTypes, setLeaveTypes] = useState<LeaveType[] | null>(null);

  /** 版本比對的兩個版本；任一個找不到（清單重載過）就不畫比對表。 */
  const diffPair = useMemo(() => {
    if (!ruleVersions || diffBase == null || diffTarget == null) return null;
    const base = ruleVersions.find((v) => v.version === diffBase);
    const target = ruleVersions.find((v) => v.version === diffTarget);
    return base && target ? { base, target } : null;
  }, [ruleVersions, diffBase, diffTarget]);

  const parsedEditableFields = useMemo(
    () =>
      new Set(
        editableFields
          .split(",")
          .map((field) => field.trim())
          .filter(Boolean),
      ),
    [editableFields],
  );

  useEffect(() => {
    getRuleConfig()
      .then((res) => {
        setRuleConfig(res);
        setDraft(JSON.stringify(res.config, null, 2));
        setOtForm(hydrateOvertimeForm(res.config));
        setInsuranceForm(hydrateInsuranceForm(res.config.insurance));
        setPensionPct(employerRatePctOf(res.config));
        setPensionSelfBase(
          (res.config as { pension?: { selfContribBase?: unknown } } | null)?.pension?.selfContribBase === "labor_insured" ? "labor_insured" : "pension_wage",
        );
        setMealTaxFree(mealTaxFreeOf(res.config));
        setPensionBrackets(pensionBracketsOf(res.config));
        setAnnualForm(hydrateAnnualLeaveForm(res.config));
      })
      .catch((err) => setError(err instanceof Error ? err.message : "載入模組設定失敗"));
    // 特休卡的「對應假別」下拉；拿不到就退回純文字輸入（見該卡）。
    getLeaveTypes()
      .then((res) => setLeaveTypes(res.leaveTypes))
      .catch(() => setLeaveTypes([]));
    getBranding()
      .then((res) => {
        const nextFeatures = res.features ?? {};
        const formParameters = (nextFeatures.formParameters as {
          myDataRequiresApproval?: boolean;
          editableFields?: string[];
          attachmentLimitKb?: number;
        } | undefined) ?? {};
        const attendanceModule = (nextFeatures.attendanceModule as {
          activeYear?: string;
          yearStatus?: YearStatus;
          workCalendar?: string;
          attendanceCutoffDay?: number;
          allowEmployeeDispute?: boolean;
          enableAutoSettlement?: boolean;
        } | undefined) ?? {};
        setFeatures(nextFeatures);
        setMyDataRequiresApproval(formParameters.myDataRequiresApproval ?? true);
        setEditableFields((formParameters.editableFields ?? ["basic", "contact", "bank", "education", "certification", "workHistory"]).join(","));
        setAttachmentLimitKb(String(formParameters.attachmentLimitKb ?? DEFAULT_ATTACHMENT_LIMIT_KB));
        setActiveYear(attendanceModule.activeYear ?? String(new Date().getFullYear()));
        setYearStatus(attendanceModule.yearStatus ?? "published");
        setWorkCalendar(attendanceModule.workCalendar ?? "台灣行事曆");
        setAttendanceCutoffDay(String(attendanceModule.attendanceCutoffDay ?? 25));
        setAllowEmployeeDispute(attendanceModule.allowEmployeeDispute ?? true);
        setEnableAutoSettlement(attendanceModule.enableAutoSettlement ?? false);
      })
      .catch(() => null);
  }, []);

  /**
   * 版本歷史非關鍵路徑：拿不到就顯示錯誤字樣，不擋頁面其餘內容。
   * M9 之後用 `?full=1`（每版附內容）才比對得出兩版差在哪；比對的預設選擇跟著
   * 更新成「最新兩版」，但使用者已經自己選過就不動他的選擇。
   * rows 已由 getRuleConfigVersionsFull 排成新版在前、v0（系統預設）在最後，所以只有 v1 時
   * 預設就是 v0 ↔ v1；沒有 v0 的舊回應也照樣運作（只有一版就顯示「至少要有兩個版本」）。
   */
  async function reloadRuleVersions() {
    try {
      const rows = await getRuleConfigVersionsFull();
      setRuleVersions(rows);
      setDiffTarget((prev) => (prev != null && rows.some((r) => r.version === prev) ? prev : (rows[0]?.version ?? null)));
      setDiffBase((prev) => (prev != null && rows.some((r) => r.version === prev) ? prev : (rows[1]?.version ?? null)));
      setRuleVersionsError(null);
    } catch (err) {
      setRuleVersionsError(err instanceof Error ? err.message : "版本歷史載入失敗");
    }
  }

  useEffect(() => {
    void reloadRuleVersions();
  }, []);

  /**
   * 重新載入「現在實際生效」的規則狀態。存檔成功後改呼叫這個，不要用剛存的 config
   * 手動兜一個 RuleConfigResponse——這次存檔若選的是未來生效（下個月或指定日期），
   * 存檔當下真正生效的其實還是舊版本，直接把新版本標成「目前生效」會誤導畫面。
   *
   * （審查修正）刻意只更新 ruleConfig，不要跟著 setDraft／setOtForm：這兩個是
   * 編輯器目前的內容，本來就等於「剛剛送出的那筆」。若存的是未來生效版，這裡拿
   * 回來的 res.config 是還沒換版的舊內容，setDraft/setOtForm 進去等於把使用者
   * 剛存的改動從畫面上悄悄復原——下次他再存一次，就會把這次的調整蓋掉重存成
   * 舊值（相當於靜默遺失這次的修改）。
   */
  async function reloadRuleConfig() {
    const res = await getRuleConfig();
    setRuleConfig(res);
    return res;
  }

  async function onSave() {
    setError(null);
    setMessage(null);
    if (jsonEffectiveMode === "custom" && !jsonEffectiveDate) {
      setError("請選擇指定生效日期");
      return;
    }
    try {
      const parsed = JSON.parse(draft);
      const res = await saveRuleConfig(parsed, toEffectiveOpts(jsonEffectiveMode, jsonEffectiveDate));
      setMessage(describeSaveResult(res.version, res.effectiveFrom));
      await reloadRuleConfig().catch(() => {
        // 存檔已成功；重新整理「目前生效」狀態失敗不影響這次存檔結果。
      });
      void reloadRuleVersions(); // 版本歷史表格同步補上剛存的這一版，不 await（非關鍵路徑）。
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存失敗");
    }
  }

  function patchOt(partial: Partial<OvertimeParamsForm>) {
    setOtForm((prev) => ({ ...prev, ...partial }));
  }

  function setTierField(
    which: "weekdayTiers" | "restDayTiers",
    index: 0 | 1 | 2,
    field: "uptoHours" | "multiplier",
    value: string,
  ) {
    setOtForm((prev) => {
      const tiers: [TierFormRow, TierFormRow, TierFormRow] = [...prev[which]];
      tiers[index] = { ...tiers[index], [field]: value };
      return { ...prev, [which]: tiers };
    });
  }

  function setAlertHour(index: 0 | 1 | 2, value: string) {
    setOtForm((prev) => {
      const arr: [string, string, string] = [...prev.monthlyAlertHours];
      arr[index] = value;
      return { ...prev, monthlyAlertHours: arr };
    });
  }

  /**
   * 把表單覆蓋進目前 config 的 overtime / payroll / leave_deduction，其餘欄位
   * （attendance_bonus / night / insurance）原樣保留後整包 PUT——後端 parseRuleConfig
   * 驗證的是完整物件，沒有「只改一個欄位」的 PATCH 語意。
   */
  async function onSaveOvertimeParams() {
    if (!ruleConfig) return;
    setError(null);
    setMessage(null);
    if (otEffectiveMode === "custom" && !otEffectiveDate) {
      setError("請選擇指定生效日期");
      return;
    }
    try {
      const base = ruleConfig.config;
      const existingWeekday = base.overtime.rules.find((r) => r.when === "weekday_ot");
      const existingRest = base.overtime.rules.find((r) => r.when === "rest_day");
      const existingFixed = base.overtime.rules.find((r) => r.when === "fixed_holiday");

      const weekdayRule = buildTieredRule("weekday_ot", otForm.weekdayTiers, existingWeekday);
      const restRule = buildTieredRule("rest_day", otForm.restDayTiers, existingRest);
      const fixedRule = buildFixedHolidayRule(existingFixed, otForm.fixedHolidayMinChargeHours);

      const merged: RuleConfigExt = {
        ...asExtConfig(base),
        overtime: {
          // 這張表單只編平日／休息日／國定假日三條；其他規則（例：例假 regular_leave）原樣保留，不能存一次就被洗掉。
          rules: [
            weekdayRule,
            restRule,
            fixedRule,
            ...base.overtime.rules.filter((r) => r.when !== "weekday_ot" && r.when !== "rest_day" && r.when !== "fixed_holiday"),
          ],
          rounding: {
            unitMinutes: Number(otForm.unitMinutes) || 30,
            mode: otForm.mode,
            minimumMinutes: Number(otForm.minimumMinutes) || 0,
          },
          mealBreak: otForm.mealBreakEnabled
            ? {
                // 晚餐扣除模式（2026-10-17 起可在這張卡設定）：auto 自動扣／opt_in 有勾晚餐才扣。
                mode: otForm.mealMode,
                afterMinutes: Number(otForm.mealAfterMinutes) || 0,
                deductMinutes: Number(otForm.mealDeductMinutes) || 0,
              }
            : null,
          dailyCapMinutes: otForm.dailyCapMinutes.trim() === "" ? undefined : Number(otForm.dailyCapMinutes) || undefined,
          monthlyAlertHours: otForm.monthlyAlertHours
            .map((v) => Number(v))
            .filter((v) => Number.isFinite(v) && v > 0),
          // M1／W9：起算基準、月上限、超額處理。留空的月上限＝不寫這個鍵（引擎預設 40）。
          basis: otForm.basis,
          monthlyCapHours:
            otForm.monthlyCapHours.trim() === "" ? undefined : Number(otForm.monthlyCapHours) || undefined,
          beyondCap: otForm.beyondCap,
          regularLeavePay: otForm.regularLeavePay,
          fixedHolidayPay: otForm.fixedHolidayPay,
          requirePreApproval: otForm.requirePreApproval,
          excludeUnapproved: otForm.excludeUnapproved,
          includeAttendanceBonus: otForm.includeAttendanceBonus,
        },
        // 時薪制出勤口徑（2026-12-11）：其餘 attendance 鍵（defaultLunch／flex）原樣保留；關閉＝不寫這個鍵（＝現行算法）。
        attendance: {
          ...asExtConfig(base).attendance,
          hourlyLunchDeductMode: otForm.hourlyLunchFullSpanOnly ? "full_span_only" : undefined,
          hourlyIgnoreFlexStartCutoff: otForm.hourlyIgnoreFlexStartCutoff ? true : undefined,
          // 假日出勤休息時間：關＝明寫 null（省略會套預設 2027-01-01 起）。
          offDayBreak: otForm.offDayBreakEnabled
            ? {
                ...(asExtConfig(base).attendance?.offDayBreak ?? DEFAULT_OFF_DAY_BREAK),
                effectiveFrom: otForm.offDayBreakFrom || DEFAULT_OFF_DAY_BREAK.effectiveFrom,
              }
            : null,
        },
        payroll: {
          ...base.payroll,
          // 時薪制本俸逐日取整（2026-12-11）：開＝30 分無條件捨去（對齊時薪 Excel）；關＝不寫（照分鐘計）。
          hourlyDailyRounding: otForm.hourlyDailyRoundingEnabled
            ? (asExtConfig(base).payroll.hourlyDailyRounding ?? { unitMinutes: 30, mode: "floor" })
            : undefined,
          // 套用範圍：預設（時薪制）不寫這個鍵；全部員工＝'all'。
          excelCalcAppliesTo: otForm.excelCalcAppliesTo === "all" ? "all" : undefined,
          // 給付日期（2026-12-11）：兩個都空＝不寫（不顯示，現行）。
          payDay: payDayOf(otForm.payDayHourly, otForm.payDayMonthly),
          hourlyWageDivisor:
            otForm.hourlyWageDivisor.trim() === "" ? undefined : Number(otForm.hourlyWageDivisor) || undefined,
          requireApprovedSheet: otForm.requireApprovedSheet,
          requireAnomalyAck: otForm.requireAnomalyAck,
        },
        leave_deduction: {
          ...base.leave_deduction,
          lateEarly: { enabled: otForm.lateEarlyEnabled },
        },
      };

      const res = await saveRuleConfig(merged, toEffectiveOpts(otEffectiveMode, otEffectiveDate));
      setMessage(describeSaveResult(res.version, res.effectiveFrom));
      await reloadRuleConfig().catch(() => {
        // 存檔已成功；重新整理「目前生效」狀態失敗不影響這次存檔結果。
      });
      void reloadRuleVersions(); // 版本歷史表格同步補上剛存的這一版，不 await（非關鍵路徑）。
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存加班與計薪參數失敗");
    }
  }

  function patchInsurance(kind: "labor" | "health", field: keyof InsuranceRatePair, value: string) {
    setInsuranceForm((prev) => ({ ...prev, [kind]: { ...prev[kind], [field]: value } }));
  }

  /**
   * 把表單覆蓋進 config.insurance，其餘欄位（attendance_bonus / overtime / night /
   * payroll / leave_deduction）原樣保留後整包 PUT。四個欄位任一空白就整段存
   * undefined（JSON.stringify 會省略該鍵，後端 parseRuleConfig 視為未設定）——
   * 留白＝不計勞健保，不是「費率 0」，兩者對員工實際扣款的意義不同，不能只送 0。
   */
  async function onSaveInsuranceParams() {
    if (!ruleConfig) return;
    setError(null);
    setMessage(null);
    if (insuranceEffectiveMode === "custom" && !insuranceEffectiveDate) {
      setError("請選擇指定生效日期");
      return;
    }
    const allFilled =
      insuranceForm.labor.rate.trim() !== "" &&
      insuranceForm.labor.employeeShare.trim() !== "" &&
      insuranceForm.health.rate.trim() !== "" &&
      insuranceForm.health.employeeShare.trim() !== "";
    // 級距表：只收「有生效日且兩串都有數字」的組；一組都沒有就整個鍵不送（＝不自動選級距）。
    const brackets: InsuranceBracketSet[] = insuranceForm.brackets
      .map((b) => ({ effectiveFrom: b.effectiveFrom.trim(), labor: parseBracketList(b.labor), health: parseBracketList(b.health) }))
      .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.effectiveFrom) && b.labor.length > 0 && b.health.length > 0)
      .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    if (insuranceForm.brackets.length > 0 && brackets.length !== insuranceForm.brackets.length) {
      setError("投保級距表：每一組都要有生效日（YYYY-MM-DD）與至少一個勞保／健保級距金額");
      return;
    }
    if (brackets.length > 0 && !allFilled) {
      setError("投保級距表要與四個費率欄位一起設定（級距表存在 insurance 區段底下）");
      return;
    }
    try {
      const base = ruleConfig.config;
      const merged: RuleConfigExt = {
        ...asExtConfig(base),
        insurance: allFilled
          ? {
              labor: {
                rate: Number(insuranceForm.labor.rate) || 0,
                employeeShare: Number(insuranceForm.labor.employeeShare) || 0,
              },
              health: {
                rate: Number(insuranceForm.health.rate) || 0,
                employeeShare: Number(insuranceForm.health.employeeShare) || 0,
              },
              ...(brackets.length > 0 ? { brackets } : {}),
            }
          : undefined,
      };
      const res = await saveRuleConfig(merged, toEffectiveOpts(insuranceEffectiveMode, insuranceEffectiveDate));
      setMessage(describeSaveResult(res.version, res.effectiveFrom));
      await reloadRuleConfig().catch(() => {
        // 存檔已成功；重新整理「目前生效」狀態失敗不影響這次存檔結果。
      });
      void reloadRuleVersions(); // 版本歷史表格同步補上剛存的這一版，不 await（非關鍵路徑）。
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存勞健保費率失敗");
    }
  }

  /** 雇主勞退提撥率：只覆蓋 config.pension，其餘規則原樣保留後整包 PUT（後端 schema 再擋 6%–100%）。 */
  async function onSavePensionRate() {
    if (!ruleConfig) return;
    setError(null);
    setMessage(null);
    if (pensionEffectiveMode === "custom" && !pensionEffectiveDate) {
      setError("請選擇指定生效日期");
      return;
    }
    const parsed = parseEmployerRatePct(pensionPct);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const meal = parseMealTaxFree(mealTaxFree);
    if (!meal.ok) {
      setError(meal.error);
      return;
    }
    const brackets: { effectiveFrom: string; levels: number[] }[] = [];
    for (const b of pensionBrackets) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.effectiveFrom.trim())) {
        setError("勞退月提繳分級表：每一組都要有生效日（YYYY-MM-DD）");
        return;
      }
      const levels = parsePensionLevels(b.levels);
      if (!levels.ok) {
        setError(`勞退月提繳分級表（${b.effectiveFrom}）：${levels.error}`);
        return;
      }
      brackets.push({ effectiveFrom: b.effectiveFrom.trim(), levels: levels.levels });
    }
    brackets.sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    try {
      const pension = {
        ...(parsed.rate === null ? {} : { employerRate: parsed.rate }),
        ...(brackets.length > 0 ? { wageBrackets: brackets } : {}),
        ...(pensionSelfBase === "labor_insured" ? { selfContribBase: "labor_insured" as const } : {}),
      };
      const merged: RuleConfigExt = {
        ...asExtConfig(ruleConfig.config),
        pension: Object.keys(pension).length > 0 ? pension : undefined,
        allowance: meal.value === null ? undefined : { mealTaxFreeMonthly: meal.value },
      };
      const res = await saveRuleConfig(merged, toEffectiveOpts(pensionEffectiveMode, pensionEffectiveDate));
      setMessage(describeSaveResult(res.version, res.effectiveFrom));
      await reloadRuleConfig().catch(() => {
        // 存檔已成功；重新整理失敗不影響這次存檔結果。
      });
      void reloadRuleVersions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存勞退與伙食費參數失敗");
    }
  }

  function patchAnnual(partial: Partial<AnnualLeaveForm>) {
    setAnnualForm((prev) => ({ ...prev, ...partial }));
  }

  function setAnnualTier(index: number, field: keyof AnnualTierRow, value: string) {
    setAnnualForm((prev) => {
      const tiers = prev.tiers.map((t, i) => (i === index ? { ...t, [field]: value } : t));
      return { ...prev, tiers };
    });
  }

  /**
   * 特休（週年制）W1：把 config.leave 整段覆蓋後存新版。年資表以「日」設定，
   * 發放時由排程 × payroll.dailyRegularHours 轉小時；曆年制只是把自動發放關掉，
   * 餘額桶維持 HR 手動維護。
   */
  async function onSaveAnnualLeave() {
    if (!ruleConfig) return;
    setError(null);
    setMessage(null);
    if (annualEffectiveMode === "custom" && !annualEffectiveDate) {
      setError("請選擇指定生效日期");
      return;
    }
    const tiers = annualForm.tiers
      .map((t) => ({ minMonths: Number(t.minMonths), days: Number(t.days) }))
      .filter((t) => Number.isFinite(t.minMonths) && t.minMonths >= 0 && Number.isFinite(t.days) && t.days >= 0)
      .sort((a, b) => a.minMonths - b.minMonths);
    if (tiers.length === 0) {
      setError("年資對照表至少要有一列（年資滿幾個月 → 給幾天）");
      return;
    }
    if (!leaveTypes?.some((type) => type.code === annualForm.typeCode)) {
      setError("請從清單選擇有效的特休假別");
      return;
    }
    try {
      const merged: RuleConfigExt = {
        ...asExtConfig(ruleConfig.config),
        leave: {
          annualLeaveBasis: annualForm.basis,
          annualLeaveTable: tiers,
          annualLeaveIncrement: {
            afterMonths: Number(annualForm.afterMonths) || 0,
            perYearDays: Number(annualForm.perYearDays) || 0,
            maxDays: Number(annualForm.maxDays) || 0,
          },
          annualLeaveTypeCode: annualForm.typeCode.trim(),
        },
      };
      const res = await saveRuleConfig(merged, toEffectiveOpts(annualEffectiveMode, annualEffectiveDate));
      setMessage(describeSaveResult(res.version, res.effectiveFrom));
      await reloadRuleConfig().catch(() => {
        // 存檔已成功；重新整理「目前生效」狀態失敗不影響這次存檔結果。
      });
      void reloadRuleVersions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存特休設定失敗");
    }
  }

  async function onSaveFormParameters() {
    setError(null);
    setMessage(null);
    try {
      // 只送自己的鍵：API 對 features 是淺層合併（沒帶的鍵維持原值）。不要把整包 features 送回去——頁面資料可能是舊的，
      // 帶上去的老闆（approval）、解鎖名單（payroll）會被當成「有人在改」（HR 會被 403，老闆／平台管理員則會被默默改回舊值）。
      const ownFeatures = {
        formParameters: {
          myDataRequiresApproval,
          editableFields: editableFields
            .split(",")
            .map((field) => field.trim())
            .filter(Boolean),
          attachmentLimitKb: Number(attachmentLimitKb) || DEFAULT_ATTACHMENT_LIMIT_KB,
        },
      };
      const saved = await saveTenantSettings({ features: ownFeatures });
      setFeatures(saved.features ?? { ...features, ...ownFeatures });
      setMessage("表單參數已儲存");
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存表單參數失敗");
    }
  }

  async function onSaveAttendanceModule() {
    setError(null);
    setMessage(null);
    try {
      // 同上：只送自己的鍵。
      const ownFeatures = {
        attendanceModule: {
          activeYear,
          yearStatus,
          workCalendar,
          attendanceCutoffDay: Number(attendanceCutoffDay) || 25,
          allowEmployeeDispute,
          enableAutoSettlement,
        },
      };
      const saved = await saveTenantSettings({ features: ownFeatures });
      setFeatures(saved.features ?? { ...features, ...ownFeatures });
      setMessage("差勤模組設定已儲存");
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存差勤模組設定失敗");
    }
  }

  function toggleEditableField(field: string) {
    const next = new Set(parsedEditableFields);
    if (next.has(field)) next.delete(field);
    else next.add(field);
    setEditableFields(Array.from(next).join(","));
  }

  return (
    <>
      <Segmented<Panel>
        aria-label="規則參數分頁"
        options={PANEL_OPTIONS}
        value={panel}
        onChange={setPanel}
        className="w-full md:w-auto"
      />

      {message && <p className="text-sm text-green-600">{message}</p>}
      {error && <ErrorText>{error}</ErrorText>}

      {panel === "attendance" && (
        <>
          <PunchReminderSettings />
          <Card>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-gray-900">年度狀態與差勤參數</h2>
                <p className="mt-1 text-sm text-gray-500">年度狀態、行事曆、截止日與員工異議設定。</p>
              </div>
              <span className={`rounded-full px-3 py-1 text-xs font-medium ${YEAR_STATUS_META[yearStatus].cls}`}>
                {activeYear} {YEAR_STATUS_META[yearStatus].label}
              </span>
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label className={labelCls}>年度</label>
                <input className={inputCls} value={activeYear} onChange={(event) => setActiveYear(event.target.value)} placeholder="2026" />
              </div>
              <div>
                <label className={labelCls}>年度狀態</label>
                <select className={inputCls} value={yearStatus} onChange={(event) => setYearStatus(event.target.value as YearStatus)}>
                  <option value="draft">草稿</option>
                  <option value="published">已發佈</option>
                  <option value="locked">已鎖定</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>預設行事曆</label>
                <input className={inputCls} value={workCalendar} onChange={(event) => setWorkCalendar(event.target.value)} placeholder="台灣行事曆" />
              </div>
              <div>
                <label className={labelCls}>差勤截止日</label>
                <input type="number" min={1} max={31} className={inputCls} value={attendanceCutoffDay} onChange={(event) => setAttendanceCutoffDay(event.target.value)} />
              </div>
              <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                <input type="checkbox" checked={allowEmployeeDispute} onChange={(event) => setAllowEmployeeDispute(event.target.checked)} />
                允許員工出勤異議
              </label>
              <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                <input type="checkbox" checked={enableAutoSettlement} onChange={(event) => setEnableAutoSettlement(event.target.checked)} />
                啟用自動結算提醒
              </label>
            </div>
            <div className="mt-4">
              <PrimaryButton onClick={onSaveAttendanceModule}>儲存差勤模組設定</PrimaryButton>
            </div>
          </Card>

          <Card>
            <div className="mb-4">
              <h2 className="text-base font-semibold text-gray-900">加班與計薪參數</h2>
              <p className="mt-1 text-sm text-gray-500">
                對應客戶「出勤統計表」Excel 的加班取整、用餐扣除、分段倍率與計薪規則（來源：亞斯特 115-06 出勤表案例）。
              </p>
            </div>

            {ruleConfig ? (
              <div className="space-y-6">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div>
                    <label className={labelCls}>取整單位（分）</label>
                    <input
                      type="number"
                      min={1}
                      className={inputCls}
                      value={otForm.unitMinutes}
                      onChange={(e) => patchOt({ unitMinutes: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">Excel：30 分為單位無條件捨去</p>
                  </div>
                  <div>
                    <label className={labelCls}>取整模式</label>
                    <select
                      className={inputCls}
                      value={otForm.mode}
                      onChange={(e) => patchOt({ mode: e.target.value as OvertimeRoundingMode })}
                    >
                      <option value="floor">無條件捨去 floor</option>
                      <option value="nearest">四捨五入 nearest</option>
                      <option value="ceil">無條件進位 ceil</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>最低計入（分）</label>
                    <input
                      type="number"
                      min={0}
                      className={inputCls}
                      value={otForm.minimumMinutes}
                      onChange={(e) => patchOt({ minimumMinutes: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">Excel：未滿 30 分不計加班</p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={otForm.mealBreakEnabled}
                      onChange={(e) => patchOt({ mealBreakEnabled: e.target.checked })}
                    />
                    啟用晚餐扣除
                  </label>
                  <div className="sm:col-span-3">
                    <label className={labelCls}>晚餐扣除方式</label>
                    <select
                      disabled={!otForm.mealBreakEnabled}
                      className={`${inputCls} disabled:bg-gray-50 disabled:text-gray-400`}
                      value={otForm.mealMode}
                      onChange={(e) => {
                        const mode = e.target.value === "opt_in" ? "opt_in" : "auto";
                        // 換模式時把門檻／扣除分鐘換成該模式的建議值（仍可再改）。
                        patchOt(
                          mode === "opt_in"
                            ? { mealMode: mode, mealAfterMinutes: "0", mealDeductMinutes: "60" }
                            : { mealMode: mode, mealAfterMinutes: "180", mealDeductMinutes: "30" },
                        );
                      }}
                    >
                      <option value="opt_in">有用公司晚餐才扣（員工下班打卡勾選，HR 可在月表改）</option>
                      <option value="auto">自動扣（延長工時超過門檻就扣）</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">
                      「有勾才扣」：當天有延長工時時，員工下班打卡會看到「今天有用公司晚餐」（預設不勾）；月表的「晚餐」可再修正，修正後重算當天加班。
                    </p>
                  </div>
                  <div>
                    <label className={labelCls}>延長工時超過幾分鐘扣（門檻分）</label>
                    <input
                      type="number"
                      min={0}
                      disabled={!otForm.mealBreakEnabled}
                      className={`${inputCls} disabled:bg-gray-50 disabled:text-gray-400`}
                      value={otForm.mealAfterMinutes}
                      onChange={(e) => patchOt({ mealAfterMinutes: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>扣除分鐘</label>
                    <input
                      type="number"
                      min={0}
                      disabled={!otForm.mealBreakEnabled}
                      className={`${inputCls} disabled:bg-gray-50 disabled:text-gray-400`}
                      value={otForm.mealDeductMinutes}
                      onChange={(e) => patchOt({ mealDeductMinutes: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">
                      {otForm.mealMode === "opt_in" ? "有勾晚餐的日子扣這麼多分鐘（建議 60）" : "Excel：延長工時超過 3 小時（180 分）扣 30 分晚餐"}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className={labelCls}>單日加班上限（分）</label>
                    <input
                      type="number"
                      min={0}
                      className={inputCls}
                      value={otForm.dailyCapMinutes}
                      onChange={(e) => patchOt({ dailyCapMinutes: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">
                      Excel：單日加班上限 240 分（4 小時）；引擎只回傳不裁切，供結算頁判異常
                    </p>
                  </div>
                  <div>
                    <label className={labelCls}>月加班警示門檻（小時，由小到大）</label>
                    <div className="flex gap-2">
                      {([0, 1, 2] as const).map((i) => (
                        <input
                          key={i}
                          type="number"
                          min={0}
                          className={inputCls}
                          value={otForm.monthlyAlertHours[i]}
                          onChange={(e) => setAlertHour(i, e.target.value)}
                        />
                      ))}
                    </div>
                    <p className="mt-1 text-xs text-gray-400">預設 36 / 40 / 46 小時（46＝法定單月上限）；月表「月累計加班警示」與月加班提醒異常都用這組</p>
                  </div>
                </div>

                {/* M1／W9（2026-09-23 需求補齊）：加班起算基準、月上限、超額處理 */}
                <div className="grid grid-cols-1 gap-4 rounded-md border border-gray-200 p-3 sm:grid-cols-3">
                  <div>
                    <label className={labelCls}>加班起算</label>
                    <select
                      className={inputCls}
                      value={otForm.basis}
                      onChange={(e) => patchOt({ basis: e.target.value as OvertimeBasis })}
                    >
                      <option value="regularHours">法定 8 小時</option>
                      <option value="shift">班表淨工時</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">
                      客戶 Excel 的語意是「超過班表淨工時即加班」；14:00–22:00 這類班別選「法定 8 小時」每天會少算 1 小時
                    </p>
                  </div>
                  <div>
                    <label className={labelCls}>月加班上限（小時）</label>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      className={inputCls}
                      value={otForm.monthlyCapHours}
                      onChange={(e) => patchOt({ monthlyCapHours: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">預設 40（法定上限 46）；送加班單超過即標記，月表核准時處理超額</p>
                  </div>
                  <div>
                    <label className={labelCls}>超過上限</label>
                    <select
                      className={inputCls}
                      value={otForm.beyondCap}
                      onChange={(e) => patchOt({ beyondCap: e.target.value as OvertimeBeyondCap })}
                    >
                      <option value="settle_separately">另行給付（不進薪資單）</option>
                      <option value="warn">僅警示（薪資照算）</option>
                      <option value="pay_in_month">當月併發（照付進當月、上限只警示不擋核准）</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">
                      「另行給付」＝超額時數歸入加班另行給付帳（現金／補休），出勤月表與薪資單維持合規版
                    </p>
                  </div>
                </div>

                {/* 2026-10-17 驗收修正：例假／國定假日加發計法 */}
                <div className="grid grid-cols-1 gap-4 rounded-md border border-gray-200 p-3 sm:grid-cols-2">
                  <div>
                    <label className={labelCls}>例假出勤加發</label>
                    <select
                      className={inputCls}
                      value={otForm.regularLeavePay}
                      onChange={(e) => patchOt({ regularLeavePay: e.target.value as RegularLeavePay })}
                    >
                      <option value="max_rest_day">法定與休息日算法取高者（預設）</option>
                      <option value="statutory">只算法定（加發一日）</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">
                      法定＝加發 8 小時 ×1（超過 8 小時依例假分段）；取高者＝再拿休息日倍率算同樣時數，哪個多給哪個。兩者都要補假一日
                    </p>
                  </div>
                  <div>
                    <label className={labelCls}>國定假日出勤加發</label>
                    <select
                      className={inputCls}
                      value={otForm.fixedHolidayPay}
                      onChange={(e) => patchOt({ fixedHolidayPay: e.target.value as FixedHolidayPay })}
                    >
                      <option value="statutory">做 1 給 8（預設）</option>
                      <option value="max_weekday">做 1 給 8 與平日加班倍率取高者</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">取高者＝整段工時以平日加班倍率計算，比做 1 給 8 多就給多的（特休出勤同國定假日）</p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <TierEditor
                    title="加班分段倍率 · 平日延長工時（weekday_ot）"
                    hint="Excel：前 2 小時 ×1.334、2–8 小時 ×1.666667、8 小時以上 ×2.666667"
                    tiers={otForm.weekdayTiers}
                    onChange={(i, f, v) => setTierField("weekdayTiers", i, f, v)}
                  />
                  <TierEditor
                    title="加班分段倍率 · 休息日出勤（rest_day）"
                    hint="一例一休的「休」（預設週六）。例假（預設週日）出勤另依法定：做 1 給 8＋需補假一日（regular_leave 規則）"
                    tiers={otForm.restDayTiers}
                    onChange={(i, f, v) => setTierField("restDayTiers", i, f, v)}
                  />
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className={labelCls}>國定假日做 1 給 8（小時）</label>
                    <input
                      type="number"
                      min={0}
                      className={inputCls}
                      value={otForm.fixedHolidayMinChargeHours}
                      onChange={(e) => patchOt({ fixedHolidayMinChargeHours: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">Excel：固定假日出勤 ×1，當日不足 8 小時仍以 8 小時計</p>
                  </div>
                  <div>
                    <label className={labelCls}>時薪除數</label>
                    <input
                      type="number"
                      min={1}
                      className={inputCls}
                      value={otForm.hourlyWageDivisor}
                      onChange={(e) => patchOt({ hourlyWageDivisor: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">Excel：時薪 = 本薪 ÷ 240</p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={otForm.lateEarlyEnabled}
                      onChange={(e) => patchOt({ lateEarlyEnabled: e.target.checked })}
                    />
                    遲到早退扣款
                  </label>
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={otForm.requireApprovedSheet}
                      onChange={(e) => patchOt({ requireApprovedSheet: e.target.checked })}
                    />
                    結算薪資前須出勤表已核准
                  </label>
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={otForm.requireAnomalyAck}
                      onChange={(e) => patchOt({ requireAnomalyAck: e.target.checked })}
                    />
                    結算薪資前須異常已確認
                  </label>
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700 sm:col-span-3">
                    <input
                      type="checkbox"
                      checked={otForm.requirePreApproval}
                      onChange={(e) => patchOt({ requirePreApproval: e.target.checked })}
                    />
                    加班須事前核准（未核准的假日／延長工時出勤列為異常）
                  </label>
                  <label className="flex items-start gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700 sm:col-span-3">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={otForm.excludeUnapproved}
                      onChange={(e) => patchOt({ excludeUnapproved: e.target.checked })}
                    />
                    <span>
                      未核准的加班不計入薪資（月表顯示「未核准 X 分鐘，未計入」，打卡紀錄不會刪除）
                      <span className="mt-1 block text-xs text-red-600">
                        勞動法風險：依勞動事件法第 38 條，出勤紀錄內的時間推定為經雇主同意執行職務；員工實際有工作卻不給加班費，可能違反勞基法第 24
                        條並受罰。開啟前請先諮詢勞資顧問。
                      </span>
                    </span>
                  </label>
                  <div className="rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700 sm:col-span-3">
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={otForm.offDayBreakEnabled}
                        onChange={(e) => patchOt({ offDayBreakEnabled: e.target.checked })}
                      />
                      <span>
                        休息日／例假／國定假日出勤，連續工作滿 4 小時後扣休息（每次最多 30 分鐘）
                        <span className="mt-1 block text-xs text-gray-500">
                          只從超過 4 小時的部分扣：做 4 小時整算 4 小時、做 4 小時半也算 4 小時、做 5 小時算 4.5 小時、做 8 小時算 7.5 小時、做 9 小時算 8
                          小時。中間有 30 分鐘以上的休息（休息卡、分次打卡、已扣的午休或晚餐）就重新計時，例如 08:00–12:00、13:00–17:00
                          算足 8 小時；休息不到 30 分鐘只補扣到 30 分鐘。國定假日「做 1 給 8」與例假的保底不受影響，生效日之前的日子不變。
                        </span>
                      </span>
                    </label>
                    {otForm.offDayBreakEnabled && (
                      <label className="mt-2 flex items-center gap-2 text-xs text-gray-600">
                        生效日
                        <input
                          type="date"
                          className="rounded border border-gray-300 px-2 py-1 text-sm"
                          value={otForm.offDayBreakFrom}
                          onChange={(e) => patchOt({ offDayBreakFrom: e.target.value })}
                        />
                      </label>
                    )}
                  </div>
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700 sm:col-span-3">
                    <input
                      type="checkbox"
                      checked={otForm.includeAttendanceBonus}
                      onChange={(e) => patchOt({ includeAttendanceBonus: e.target.checked })}
                    />
                    全勤獎金計入加班費基數
                    <span className="text-xs text-gray-500">（月薪制：當月實際發放的全勤獎金淨額併入加班／夜間加給時薪基數）</span>
                  </label>
                </div>

                <div className="rounded-md border border-gray-200 p-3">
                  <p className="text-sm font-medium text-gray-800">Excel 計算口徑（出勤統計表）</p>
                  <p className="mt-1 text-xs text-gray-500">
                    對齊公司出勤統計表 Excel 的工時算法；套用範圍內的員工，出勤統計表也改用 Excel 版型。全部不勾＝現行算法。改完要重算月表（已核准／鎖定的不會變）。
                  </p>
                  <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
                    套用範圍
                    <select
                      className="rounded border border-gray-300 px-2 py-1 text-sm"
                      value={otForm.excelCalcAppliesTo}
                      onChange={(e) => patchOt({ excelCalcAppliesTo: e.target.value === "all" ? "all" : "hourly" })}
                    >
                      <option value="hourly">只有時薪制員工</option>
                      <option value="all">全部員工（月薪制套用前請先確認）</option>
                    </select>
                  </label>
                  <div className="mt-2 grid grid-cols-1 gap-2">
                    <label className="flex items-start gap-2 text-sm text-gray-700">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={otForm.hourlyDailyRoundingEnabled}
                        onChange={(e) => patchOt({ hourlyDailyRoundingEnabled: e.target.checked })}
                      />
                      <span>
                        本俸逐日取整
                        <span className="block text-xs text-gray-500">
                          每天正常工時＝（當天工時－加班）以{" "}
                          {ruleConfig ? (asExtConfig(ruleConfig.config).payroll.hourlyDailyRounding?.unitMinutes ?? 30) : 30} 分無條件捨去，每天最多{" "}
                          {ruleConfig?.config.payroll.dailyRegularHours ?? 8} 小時；本俸＝合計 × 時薪。不勾＝照分鐘計。
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 text-sm text-gray-700">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={otForm.hourlyLunchFullSpanOnly}
                        onChange={(e) => patchOt({ hourlyLunchFullSpanOnly: e.target.checked })}
                      />
                      <span>
                        午休跨過整段才扣
                        <span className="block text-xs text-gray-500">
                          整段跨過午休（例 12:00–13:00）才扣 60 分；中午 12:07 下班、12:30 才到都不扣。不勾＝扣在班時間與午休重疊的分鐘。
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 text-sm text-gray-700">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={otForm.hourlyIgnoreFlexStartCutoff}
                        onChange={(e) => patchOt({ hourlyIgnoreFlexStartCutoff: e.target.checked })}
                      />
                      <span>
                        彈性上班 08:00 前的打卡照實計入
                        <span className="block text-xs text-gray-500">
                          從實際上班卡開始算工時（午休照扣，遲到判斷不變）。不勾＝08:00 前不算工時。
                        </span>
                      </span>
                    </label>
                  </div>
                </div>

                <div className="rounded-md border border-gray-200 p-3">
                  <p className="text-sm font-medium text-gray-800">出勤統計表「給付日期」</p>
                  <p className="mt-1 text-xs text-gray-500">
                    表尾給付日期＝薪資月份的次月幾日（例：11 月薪資、填 5 → 115.12.5）。留空＝不顯示。只影響出勤統計表顯示，不影響計薪。
                  </p>
                  <div className="mt-2 flex flex-wrap gap-4 text-sm text-gray-700">
                    <label className="flex items-center gap-2">
                      時薪制：次月
                      <input
                        className="w-16 rounded border border-gray-300 px-2 py-1 text-sm tabular-nums"
                        inputMode="numeric"
                        value={otForm.payDayHourly}
                        onChange={(e) => patchOt({ payDayHourly: e.target.value.replace(/\D/g, "").slice(0, 2) })}
                      />
                      日
                    </label>
                    <label className="flex items-center gap-2">
                      月薪制：次月
                      <input
                        className="w-16 rounded border border-gray-300 px-2 py-1 text-sm tabular-nums"
                        inputMode="numeric"
                        value={otForm.payDayMonthly}
                        onChange={(e) => patchOt({ payDayMonthly: e.target.value.replace(/\D/g, "").slice(0, 2) })}
                      />
                      日
                    </label>
                  </div>
                </div>

                <EffectiveDateFields
                  mode={otEffectiveMode}
                  date={otEffectiveDate}
                  onModeChange={setOtEffectiveMode}
                  onDateChange={setOtEffectiveDate}
                  groupName="ot-effective-mode"
                />

                <div>
                  <PrimaryButton onClick={onSaveOvertimeParams}>儲存加班與計薪參數</PrimaryButton>
                </div>
              </div>
            ) : (
              <Empty>載入中…</Empty>
            )}
          </Card>

          <Card>
            <div className="mb-4">
              <h2 className="text-base font-semibold text-gray-900">特休（週年制）</h2>
              <p className="mt-1 text-sm text-gray-500">
                特休餘額桶要以「到職日週年」還是「曆年」計算，以及年資對應天數。週年制時排程會在每位員工的到職週年日自動發放
                當期天數；曆年制則只保留 HR 手動維護。
              </p>
            </div>

            {ruleConfig ? (
              <div className="space-y-6">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className={labelCls}>制度</label>
                    <select
                      className={inputCls}
                      value={annualForm.basis}
                      onChange={(e) => patchAnnual({ basis: e.target.value as AnnualLeaveBasis })}
                    >
                      <option value="anniversary">到職日週年制（自動發放）</option>
                      <option value="calendar">曆年制（不自動發放）</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">勞基法 §38 以到職日起算；曆年制需另與員工約定</p>
                  </div>
                  <div>
                    <label className={labelCls}>對應假別</label>
                    <select
                      className={inputCls}
                      value={leaveTypes?.some((t) => t.code === annualForm.typeCode) ? annualForm.typeCode : ""}
                      onChange={(e) => patchAnnual({ typeCode: e.target.value })}
                      disabled={!leaveTypes?.length}
                    >
                      <option value="">{leaveTypes?.length ? "請選擇假別" : "請先新增假別"}</option>
                      {leaveTypes?.map((t) => (
                        <option key={t.id} value={t.code}>{t.name}</option>
                      ))}
                    </select>
                    {leaveTypes && annualForm.typeCode && !leaveTypes.some((t) => t.code === annualForm.typeCode) && (
                      <p className="mt-1 text-xs text-amber-700">原設定的假別已不存在，請重新選擇有效假別。</p>
                    )}
                    <p className="mt-1 text-xs text-gray-400">發放時會計入所選假別的餘額</p>
                  </div>
                </div>

                <div>
                  <p className="mb-2 text-sm font-medium text-gray-700">年資對照表（以「日」設定）</p>
                  <div className="overflow-x-auto rounded-lg border border-gray-100">
                    <table className="w-full text-left text-sm">
                      <thead>
                        <tr className="border-b border-gray-100 text-xs text-gray-500">
                          <th className="py-1.5 pl-3">年資滿（月）</th>
                          <th className="py-1.5">給假（日）</th>
                          <th className="py-1.5 pr-3" />
                        </tr>
                      </thead>
                      <tbody>
                        {annualForm.tiers.map((row, i) => (
                          <tr key={i} className="border-t border-gray-50">
                            <td className="py-1.5 pl-3">
                              <input
                                type="number"
                                min={0}
                                className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
                                value={row.minMonths}
                                onChange={(e) => setAnnualTier(i, "minMonths", e.target.value)}
                              />
                            </td>
                            <td className="py-1.5">
                              <input
                                type="number"
                                min={0}
                                step="any"
                                className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
                                value={row.days}
                                onChange={(e) => setAnnualTier(i, "days", e.target.value)}
                              />
                            </td>
                            <td className="py-1.5 pr-3 text-right">
                              <button
                                type="button"
                                onClick={() => patchAnnual({ tiers: annualForm.tiers.filter((_, idx) => idx !== i) })}
                                className="text-xs text-red-600 hover:underline"
                              >
                                刪除
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => patchAnnual({ tiers: [...annualForm.tiers, { minMonths: "", days: "" }] })}
                      className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700"
                    >
                      新增一列
                    </button>
                    <button
                      type="button"
                      onClick={() => patchAnnual({ tiers: DEFAULT_ANNUAL_TIERS })}
                      className="text-xs text-gray-500 hover:underline"
                    >
                      還原勞基法 §38 預設（6 個月 3 日、1 年 7 日、2 年 10 日、3 年 14 日、5 年 15 日、10 年 16 日）
                    </button>
                  </div>
                  <p className="mt-1 text-xs text-gray-400">
                    發放時會 × 每日正常工時換算成小時寫進餘額（特休餘額以小時儲存），畫面上再除回天數顯示
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div>
                    <label className={labelCls}>滿幾個月後逐年遞增</label>
                    <input
                      type="number"
                      min={0}
                      className={inputCls}
                      value={annualForm.afterMonths}
                      onChange={(e) => patchAnnual({ afterMonths: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">預設 120（滿 10 年）</p>
                  </div>
                  <div>
                    <label className={labelCls}>每滿一年加給（日）</label>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      className={inputCls}
                      value={annualForm.perYearDays}
                      onChange={(e) => patchAnnual({ perYearDays: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>加給上限（日）</label>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      className={inputCls}
                      value={annualForm.maxDays}
                      onChange={(e) => patchAnnual({ maxDays: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">勞基法上限 30 日</p>
                  </div>
                </div>

                <EffectiveDateFields
                  mode={annualEffectiveMode}
                  date={annualEffectiveDate}
                  onModeChange={setAnnualEffectiveMode}
                  onDateChange={setAnnualEffectiveDate}
                  groupName="annual-effective-mode"
                />

                <div>
                  <PrimaryButton onClick={onSaveAnnualLeave}>儲存特休設定</PrimaryButton>
                </div>
              </div>
            ) : (
              <Empty>載入中…</Empty>
            )}
          </Card>
        </>
      )}

      {panel === "insurance" && (
        <Card>
          <div className="mb-4">
            <h2 className="text-base font-semibold text-gray-900">勞健保費率</h2>
            <p className="mt-1 text-sm text-gray-500">
              員工的勞保／健保自付額 = 投保薪資 × 費率 × 自付比例（詳見員工「薪資作業」的投保級距）。
              2026 費率請依勞保局／健保署公告確認；四欄留白視同不設定，薪資試算不扣勞健保。
            </p>
          </div>

          {ruleConfig ? (
            <div className="space-y-6">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="rounded-md border border-gray-200 p-3">
                  <p className="mb-2 text-sm font-medium text-gray-700">勞保（普通事故＋就保合計）</p>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>費率</label>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        placeholder="例 0.125"
                        className={inputCls}
                        value={insuranceForm.labor.rate}
                        onChange={(e) => patchInsurance("labor", "rate", e.target.value)}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>員工自付比例</label>
                      <input
                        type="number"
                        min={0}
                        max={1}
                        step="any"
                        placeholder="例 0.2"
                        className={inputCls}
                        value={insuranceForm.labor.employeeShare}
                        onChange={(e) => patchInsurance("labor", "employeeShare", e.target.value)}
                      />
                    </div>
                  </div>
                </div>
                <div className="rounded-md border border-gray-200 p-3">
                  <p className="mb-2 text-sm font-medium text-gray-700">健保</p>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>費率</label>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        placeholder="例 0.0517"
                        className={inputCls}
                        value={insuranceForm.health.rate}
                        onChange={(e) => patchInsurance("health", "rate", e.target.value)}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>員工自付比例</label>
                      <input
                        type="number"
                        min={0}
                        max={1}
                        step="any"
                        placeholder="例 0.3"
                        className={inputCls}
                        value={insuranceForm.health.employeeShare}
                        onChange={(e) => patchInsurance("health", "employeeShare", e.target.value)}
                      />
                    </div>
                  </div>
                </div>
              </div>
              <p className="text-xs text-gray-400">
                四個欄位需全部填寫才會計費；任一欄留白＝整段不設定（薪資試算不扣勞健保），不是「費率 0」。
              </p>

              {/* M12（2026-09-23）：投保級距表，HR 設定薪資沒帶投保薪資時自動選級距 */}
              <div className="rounded-md border border-gray-200 p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-gray-700">投保級距表（含生效日）</p>
                    <p className="mt-1 text-xs text-gray-400">
                      由小到大填投保薪資金額，逗號或空白分隔。HR 設定員工薪資時沒填投保薪資 → 自動選「≥ 基數的最小級距」
                      （時薪制基數 ＝ 時薪 × 每週約定時數 × 52 ÷ 12）。整段留空＝不自動選，維持人工填寫。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setInsuranceForm((prev) => ({
                        ...prev,
                        brackets: [...prev.brackets, { effectiveFrom: `${new Date().getFullYear()}-01-01`, labor: "", health: "" }],
                      }))
                    }
                    className="shrink-0 rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700"
                  >
                    新增一組
                  </button>
                </div>

                {insuranceForm.brackets.length === 0 ? (
                  <p className="text-xs text-gray-400">尚未設定任何級距表。</p>
                ) : (
                  <div className="space-y-3">
                    {insuranceForm.brackets.map((b, i) => (
                      <div key={i} className="rounded-md bg-gray-50 p-3">
                        <div className="mb-2 flex flex-wrap items-end gap-3">
                          <div>
                            <label className={labelCls}>生效日</label>
                            <input
                              type="date"
                              className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                              value={b.effectiveFrom}
                              onChange={(e) =>
                                setInsuranceForm((prev) => ({
                                  ...prev,
                                  brackets: prev.brackets.map((x, idx) => (idx === i ? { ...x, effectiveFrom: e.target.value } : x)),
                                }))
                              }
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => setInsuranceForm((prev) => ({ ...prev, brackets: prev.brackets.filter((_, idx) => idx !== i) }))}
                            className="mb-1.5 text-xs text-red-600 hover:underline"
                          >
                            刪除這一組
                          </button>
                        </div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <label className={labelCls}>勞保投保薪資級距</label>
                            <textarea
                              className="h-20 w-full rounded-md border border-gray-300 p-2 font-mono text-xs"
                              placeholder="28590, 28800, 30300, 31800…"
                              value={b.labor}
                              onChange={(e) =>
                                setInsuranceForm((prev) => ({
                                  ...prev,
                                  brackets: prev.brackets.map((x, idx) => (idx === i ? { ...x, labor: e.target.value } : x)),
                                }))
                              }
                            />
                            <p className="mt-1 text-xs text-gray-400">{parseBracketList(b.labor).length} 級</p>
                          </div>
                          <div>
                            <label className={labelCls}>健保投保金額級距</label>
                            <textarea
                              className="h-20 w-full rounded-md border border-gray-300 p-2 font-mono text-xs"
                              placeholder="28590, 30300, 31800…"
                              value={b.health}
                              onChange={(e) =>
                                setInsuranceForm((prev) => ({
                                  ...prev,
                                  brackets: prev.brackets.map((x, idx) => (idx === i ? { ...x, health: e.target.value } : x)),
                                }))
                              }
                            />
                            <p className="mt-1 text-xs text-gray-400">{parseBracketList(b.health).length} 級</p>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <EffectiveDateFields
                mode={insuranceEffectiveMode}
                date={insuranceEffectiveDate}
                onModeChange={setInsuranceEffectiveMode}
                onDateChange={setInsuranceEffectiveDate}
                groupName="insurance-effective-mode"
              />

              <div>
                <PrimaryButton onClick={onSaveInsuranceParams}>儲存勞健保費率</PrimaryButton>
              </div>
            </div>
          ) : (
            <Empty>載入中…</Empty>
          )}
        </Card>
      )}

      {panel === "insurance" && (
        <Card>
          <div className="mb-4">
            <h2 className="text-base font-semibold text-gray-900">勞退與伙食費參數</h2>
            <p className="mt-1 text-sm text-gray-500">
              每月執行薪資時計算雇主勞退提撥 ＝ 勞退月提繳工資 × 提撥率，四捨五入到元；勞工自提用同一個提繳工資。
              提繳工資在員工薪資資料填寫，留空＝本薪＋計入投保的固定津貼依下方分級表向上取級距。
              雇主提撥是公司成本，不從員工實發扣除，列在薪資單「公司負擔」與工資清冊的人事成本。法定不得低於 6%；留白＝6%。
            </p>
          </div>
          {ruleConfig ? (
            <div className="space-y-4">
              <div className="max-w-xs">
                <label className={labelCls}>雇主提撥率（%，6–100）</label>
                <input
                  type="number"
                  min={6}
                  max={100}
                  step="any"
                  placeholder="6"
                  className={inputCls}
                  value={pensionPct}
                  onChange={(e) => setPensionPct(e.target.value)}
                  data-testid="employer-pension-rate"
                />
              </div>
              <div className="max-w-xs">
                <label className={labelCls}>勞工自提基數</label>
                <select
                  className={inputCls}
                  value={pensionSelfBase}
                  onChange={(e) => setPensionSelfBase(e.target.value as "pension_wage" | "labor_insured")}
                  data-testid="pension-self-contrib-base"
                >
                  <option value="pension_wage">勞退月提繳工資（預設，與雇主提撥同基數）</option>
                  <option value="labor_insured">勞保投保薪資</option>
                </select>
              </div>
              <div className="max-w-xs">
                <label className={labelCls}>伙食費每月免稅額（元）</label>
                <MoneyInput
                  placeholder="3000"
                  className={inputCls}
                  value={mealTaxFree}
                  onValueChange={(v) => setMealTaxFree(v)}
                  data-testid="meal-tax-free"
                />
                <p className="mt-1 text-xs text-gray-400">
                  固定津貼課稅方式選「伙食費」者，每人每月合計在此金額內免稅、超過部分應稅。留白＝3,000（營利事業所得稅查核準則第 88 條，112 年起）。
                </p>
              </div>
              <div className="rounded-md border border-gray-200 p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-gray-700">勞退月提繳分級表（含生效日）</p>
                    <p className="mt-1 text-xs text-gray-400">
                      留空＝系統內建 115 年 1 月 1 日生效版（62 級，1,500～150,000）。勞動部公告新表時新增一組、填生效日與全部級距（由小到大，逗號分隔）。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPensionBrackets((prev) => [...prev, { effectiveFrom: `${new Date().getFullYear() + 1}-01-01`, levels: "" }])}
                    className="shrink-0 rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700"
                  >
                    新增一組
                  </button>
                </div>
                {pensionBrackets.length === 0 ? (
                  <p className="text-xs text-gray-400">使用系統內建分級表。</p>
                ) : (
                  <div className="space-y-3">
                    {pensionBrackets.map((b, i) => (
                      <div key={i} className="rounded-md bg-gray-50 p-3">
                        <div className="mb-2 flex flex-wrap items-end gap-3">
                          <div>
                            <label className={labelCls}>生效日</label>
                            <input
                              type="date"
                              className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                              value={b.effectiveFrom}
                              onChange={(e) => setPensionBrackets((prev) => prev.map((x, idx) => (idx === i ? { ...x, effectiveFrom: e.target.value } : x)))}
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => setPensionBrackets((prev) => prev.filter((_, idx) => idx !== i))}
                            className="mb-1.5 text-xs text-red-600 hover:underline"
                          >
                            刪除這一組
                          </button>
                        </div>
                        <textarea
                          className="h-20 w-full rounded-md border border-gray-300 p-2 font-mono text-xs"
                          placeholder="1500, 3000, 4500, …, 147900, 150000"
                          value={b.levels}
                          onChange={(e) => setPensionBrackets((prev) => prev.map((x, idx) => (idx === i ? { ...x, levels: e.target.value } : x)))}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <EffectiveDateFields
                mode={pensionEffectiveMode}
                date={pensionEffectiveDate}
                onModeChange={setPensionEffectiveMode}
                onDateChange={setPensionEffectiveDate}
                groupName="pension-effective-mode"
              />
              <div>
                <PrimaryButton onClick={onSavePensionRate}>儲存勞退與伙食費參數</PrimaryButton>
              </div>
            </div>
          ) : (
            <Empty>載入中…</Empty>
          )}
        </Card>
      )}

      {panel === "json" && (
        <Card>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-gray-900">差勤 / 薪資規則（原始 JSON）</h2>
              <p className="mt-1 text-sm text-gray-500">
                完整規則 DSL，供進階調整；「差勤參數」分頁的「加班與計薪參數」儲存後會同步更新這裡的內容。
              </p>
            </div>
            {ruleConfig && (
              <span className="rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-600">
                版本 {ruleConfig.version}
              </span>
            )}
          </div>
          {ruleConfig ? (
            <>
              <p className="mb-2 text-xs text-gray-500">
                目前版本：{ruleConfig.version} {ruleConfig.isDefault ? "（預設值）" : ""}
              </p>
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                className="h-96 w-full rounded-md border border-gray-300 p-3 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-[var(--brand)]"
              />
              <div className="mt-4">
                <EffectiveDateFields
                  mode={jsonEffectiveMode}
                  date={jsonEffectiveDate}
                  onModeChange={setJsonEffectiveMode}
                  onDateChange={setJsonEffectiveDate}
                  groupName="json-effective-mode"
                />
              </div>
              <div className="mt-4">
                <PrimaryButton onClick={onSave}>儲存規則</PrimaryButton>
              </div>
            </>
          ) : (
            <Empty>載入中…</Empty>
          )}
        </Card>
      )}

      {panel === "versions" && (
        <>
          <Card>
            <div className="mb-4">
              <h2 className="text-base font-semibold text-gray-900">規則版本歷史</h2>
              <p className="mt-1 text-sm text-gray-500">
                每次儲存規則都會建立一個新版本；「目前生效」比對的是目前載入的版本號（「原始 JSON」分頁顯示），與後端依生效日選版的結果一致。
                點「檢視內容」可以看到那一版當時存的完整規則。v0（系統預設）是還沒存過任何版本時套用的內建規則，
                同樣可以檢視、也可以拿來比對（只有 v1 時就跟 v0 比）。
              </p>
            </div>
            {ruleVersions ? (
              ruleVersions.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-gray-200 text-xs text-gray-500">
                        <th className="py-2 pr-4">版本</th>
                        <th className="py-2 pr-4">生效日</th>
                        <th className="py-2 pr-4">建立時間</th>
                        <th className="py-2 pr-4">目前生效</th>
                        <th className="py-2">內容</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ruleVersions.map((v) => (
                        <Fragment key={v.version}>
                          <tr className="border-b border-gray-50">
                            <td className="py-2 pr-4 font-medium text-gray-800">{ruleVersionLabel(v)}</td>
                            <td className="py-2 pr-4 text-gray-600">{v.effectiveFrom ?? "—"}</td>
                            <td className="py-2 pr-4 text-gray-600">{fmtDateTime(v.createdAt)}</td>
                            <td className="py-2 pr-4">
                              {(isDefaultRuleVersion(v) ? ruleConfig?.isDefault === true : ruleConfig?.version === v.version && !ruleConfig.isDefault) ? (
                                <span className="rounded-full bg-green-50 px-2 py-1 text-xs text-green-700">目前生效</span>
                              ) : (
                                <span className="text-xs text-gray-300">—</span>
                              )}
                            </td>
                            <td className="py-2">
                              <button
                                type="button"
                                onClick={() => setViewVersion(viewVersion === v.version ? null : v.version)}
                                className="text-sm hover:underline"
                                style={{ color: "var(--brand)" }}
                              >
                                {viewVersion === v.version ? "收合" : "檢視內容"}
                              </button>
                              {!v.configValid && (
                                <span className="ml-2 text-xs text-amber-600" title="這一版的內容已不合目前的規則格式，僅供查閱">
                                  舊格式
                                </span>
                              )}
                            </td>
                          </tr>
                          {viewVersion === v.version && (
                            <tr className="border-b border-gray-100 bg-gray-50/60">
                              <td colSpan={5} className="px-3 py-3">
                                <pre className="max-h-96 overflow-auto rounded-md border border-gray-200 bg-white p-3 font-mono text-xs text-gray-700">
                                  {JSON.stringify(v.config, null, 2)}
                                </pre>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty>尚無版本紀錄</Empty>
              )
            ) : ruleVersionsError ? (
              <ErrorText>{ruleVersionsError}</ErrorText>
            ) : (
              <Empty>載入中…</Empty>
            )}
          </Card>

          <Card>
            <div className="mb-4">
              <h2 className="text-base font-semibold text-gray-900">版本比對</h2>
              <p className="mt-1 text-sm text-gray-500">選兩個版本，列出實際有差異的設定項（不是整包 JSON 並排）。</p>
            </div>
            {ruleVersions && ruleVersions.length >= 2 ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-end gap-3">
                  <div>
                    <label className={labelCls}>基準版本</label>
                    <select
                      className={inputCls}
                      value={diffBase ?? ""}
                      onChange={(e) => setDiffBase(e.target.value === "" ? null : Number(e.target.value))}
                    >
                      {ruleVersions.map((v) => (
                        <option key={v.version} value={v.version}>
                          {ruleVersionOptionLabel(v)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>比較版本</label>
                    <select
                      className={inputCls}
                      value={diffTarget ?? ""}
                      onChange={(e) => setDiffTarget(e.target.value === "" ? null : Number(e.target.value))}
                    >
                      {ruleVersions.map((v) => (
                        <option key={v.version} value={v.version}>
                          {ruleVersionOptionLabel(v)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {diffPair ? (
                  <RuleConfigDiff base={diffPair.base} target={diffPair.target} />
                ) : (
                  <p className="text-sm text-gray-500">請選兩個版本。</p>
                )}
              </div>
            ) : (
              <Empty>至少要有兩個版本才能比對。</Empty>
            )}
          </Card>
        </>
      )}

      {panel === "form" && (
        <Card>
          <h2 className="mb-4 text-base font-semibold text-gray-900">表單參數設定</h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
              <input
                type="checkbox"
                checked={myDataRequiresApproval}
                onChange={(event) => setMyDataRequiresApproval(event.target.checked)}
              />
              My Data 修改需送審
            </label>
            <div className="sm:col-span-2">
              <label className={labelCls}>可編輯資料區塊</label>
              <div className="flex flex-wrap gap-2">
                {FIELD_OPTIONS.map((field) => (
                  <button
                    key={field.value}
                    type="button"
                    onClick={() => toggleEditableField(field.value)}
                    className={`rounded-full px-3 py-1.5 text-sm font-medium ${
                      parsedEditableFields.has(field.value)
                        ? "text-white"
                        : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                    }`}
                    style={parsedEditableFields.has(field.value) ? { backgroundColor: "var(--brand)" } : undefined}
                  >
                    {field.label}
                  </button>
                ))}
              </div>
              <input
                className={`${inputCls} mt-2`}
                value={editableFields}
                onChange={(event) => setEditableFields(event.target.value)}
                placeholder="basic,contact,education"
              />
            </div>
            <div>
              <label className={labelCls}>附件上限 KB</label>
              <input
                type="number"
                className={inputCls}
                value={attachmentLimitKb}
                onChange={(event) => setAttachmentLimitKb(event.target.value)}
              />
              <p className="mt-1 text-xs text-gray-400">
                假單附件的大小上限；預設 {DEFAULT_ATTACHMENT_LIMIT_KB} KB（3 MB，與伺服器預設相同）。
              </p>
            </div>
          </div>
          <div className="mt-4">
            <PrimaryButton onClick={onSaveFormParameters}>儲存表單參數</PrimaryButton>
          </div>
        </Card>
      )}
    </>
  );
}
