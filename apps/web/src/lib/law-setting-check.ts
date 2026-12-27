/**
 * 公司設定檢查（法規追蹤 → 法規更新紀錄最上方，2026-12-27）：把「現行規則設定」逐項和法定標準比，
 * 讓管理員一眼知道哪些設定需要調整。純函式、唯讀；不改任何計算。
 *
 * 比對的兩邊都不寫死：
 *   • 公司設定：GET /rule-config（現行生效的規則）經 @hr/rules 的 resolve* 取實際生效值；假別主檔 GET /leave-types。
 *   • 法定標準：@hr/rules 的 STATUTORY_OVERTIME_RULES、STATUTORY_OVERTIME_MONTHLY_CAP_HOURS、DEFAULT_ANNUAL_LEAVE_TABLE／
 *     DEFAULT_ANNUAL_LEAVE_INCREMENT、PENSION_EMPLOYER_RATE_MIN、DEFAULT_HOURLY_WAGE_DIVISOR、STATUTORY_LEAVES。
 *     加班倍率的法定值是分數（1⅓、1⅔、2⅔）；@hr/rules 存的是公司 Excel 的小數寫法（1.334／1.666667／2.666667，略高於分數），
 *     這裡把它還原成最接近的三分之幾再比（exactRate），所以 1.334 合格、1.33 低於法定。
 *   • 只有本檔下方 LEGAL 裡的四個數字是 @hr/rules 沒有的法定值（每日 12 小時、每日正常工時 8 小時、勞資會議同意後的 54／138 小時），
 *     各自註明法條。
 * 舉例數字一律實際跑加班管線（applyOvertimePipeline）。
 */
import {
  DEFAULT_ANNUAL_LEAVE_INCREMENT,
  DEFAULT_ANNUAL_LEAVE_TABLE,
  DEFAULT_HOURLY_WAGE_DIVISOR,
  PENSION_EMPLOYER_RATE_MIN,
  STATUTORY_OVERTIME_MONTHLY_CAP_HOURS,
  STATUTORY_OVERTIME_RULES,
  applyOvertimePipeline,
  resolveAnnualLeavePolicy,
  resolveHourlyWageDivisor,
  resolveOvertimeDailyCapMinutes,
  resolveOvertimeExcludeUnapproved,
  resolveOvertimeMealBreak,
  resolveOvertimeMonthlyCapHours,
  resolveOvertimeRounding,
  resolveOvertimeRule,
  resolvePensionEmployerRate,
  type AnnualLeaveIncrement,
  type AnnualLeaveTier,
  type OvertimeWhen,
  type RuleConfig,
} from "@hr/rules";
import { buildLeaveStandards, seniorityText, type CompanyLeaveType } from "./law-tracking";

/** @hr/rules 沒有的法定數字（只用來比對與顯示，不參與任何計算）。 */
export const LEGAL = {
  /** 每日正常工時上限（勞基法第 30 條第 1 項）。 */
  dailyRegularHours: 8,
  /** 正常工時加延長工時，一日不得超過（勞基法第 32 條第 2 項）。 */
  dailyTotalHours: 12,
  /** 經工會或勞資會議同意後的每月延長工時上限（勞基法第 32 條第 2 項但書）。 */
  monthlyCapWithConsentHours: 54,
  /** 同上，每三個月的上限。 */
  quarterlyCapWithConsentHours: 138,
} as const;

/** fix＝低於法定，需要調整；manual＝系統判斷不了，需人工確認；auto＝設定低於法定但系統已自動照法定；ok＝合格。 */
export type SettingStatus = "fix" | "manual" | "auto" | "ok";

export interface SettingCheckRow {
  key: string;
  item: string;
  company: string;
  statutory: string;
  status: SettingStatus;
  /** 狀態的文字（畫面不可只靠顏色）。 */
  statusText: string;
  /** 什麼情況會出問題、要怎麼調。 */
  note: string;
  /** 去哪裡調；不需要調 → null。 */
  where: { label: string; href: string; hint?: string } | null;
  /** 法定標準的依據。 */
  law: string;
}

export interface SettingCheckResult {
  rows: SettingCheckRow[];
  fixCount: number;
  manualCount: number;
  /** 上方一句總結。 */
  summary: string;
  /** 比對的規則不是公司自己存的（系統預設值）時的說明；否則 null。 */
  notice: string | null;
}

const RULES_PAGE = "/admin/module-settings";
const whereForm = (hint: string) => ({ label: "設定 → 規則參數", href: RULES_PAGE, hint });
const whereJson = (what: string) => ({ label: "設定 → 規則參數", href: RULES_PAGE, hint: `表單沒有這一欄，要請工程人員在「原始 JSON」分頁改${what}` });
const WHERE_LEAVE_TYPES = { label: "設定 → 假別", href: "/admin/leave-types" };

const num = (n: number) => String(Math.round(n * 1_000_000) / 1_000_000);
const money = (n: number) => Math.round(n).toLocaleString("zh-TW");
const pct = (rate: number) => `${Math.round(rate * 1_000_000) / 10_000}%`;
/** 比對用的容許誤差：只吸收浮點雜訊與小數第 6 位的四捨五入（1.333333 算合格、1.3333 與 1.33 不算）。 */
const EPS = 1e-6;

/** @hr/rules 的法定倍率（Excel 小數寫法）→ 法律上的分數值：1.334→4/3、1.666667→5/3、2.666667→8/3、1→1。 */
export function exactRate(multiplier: number): number {
  return Math.round(multiplier * 3) / 3;
}

const FRACTION_TEXT: Record<number, string> = { 3: "1", 4: "1⅓", 5: "1⅔", 6: "2", 7: "2⅓", 8: "2⅔" };
const rateText = (exact: number) => FRACTION_TEXT[Math.round(exact * 3)] ?? num(exact);

type Rule = { multiplier: number; tiers?: { uptoHours?: number; multiplier: number }[]; compTime?: boolean; minChargeHours?: number };

function rateAtHour(rule: Rule, hour: number): number {
  if (!rule.tiers || rule.tiers.length === 0) return rule.multiplier;
  for (const tier of rule.tiers) if (tier.uptoHours === undefined || hour <= tier.uptoHours) return tier.multiplier;
  return rule.tiers[rule.tiers.length - 1]!.multiplier;
}

/** 第 1～12 小時逐小時的倍率 → 合併成「第 1～2 小時 ×1.334；第 3～8 小時 ×1.666667…」。 */
function hoursText(rate: (hour: number) => string): string {
  const parts: string[] = [];
  let start = 1;
  for (let h = 2; h <= 13; h += 1) {
    if (h === 13 || rate(h) !== rate(start)) {
      const end = h - 1;
      parts.push(`${h === 13 ? (start === 1 ? "每小時" : `第 ${start} 小時起`) : start === end ? `第 ${start} 小時` : `第 ${start}～${end} 小時`} ×${rate(start)}`);
      start = h;
    }
  }
  return parts.join("；");
}

const SCENARIOS: { when: OvertimeWhen; item: string; law: string }[] = [
  { when: "weekday_ot", item: "加班倍率：平日加班", law: "勞基法第 24 條第 1 項" },
  { when: "rest_day", item: "加班倍率：休息日出勤", law: "勞基法第 24 條第 2 項" },
  { when: "fixed_holiday", item: "加班倍率：國定假日出勤", law: "勞基法第 39 條（超過 8 小時的部分依第 24 條）" },
  { when: "regular_leave", item: "加班倍率：例假日出勤", law: "勞基法第 40 條（超過 8 小時的部分依第 24 條）" },
];

function overtimeRateRows(rules: RuleConfig): SettingCheckRow[] {
  const flat = rules.payroll.overtimeFlatHourly;
  const isFlat = typeof flat === "number" && flat > 0;
  return SCENARIOS.map((s): SettingCheckRow => {
    const legal = STATUTORY_OVERTIME_RULES.find((r) => r.when === s.when)! as Rule;
    const legalMin = legal.minChargeHours ?? 0;
    const statutory = `${hoursText((h) => rateText(exactRate(rateAtHour(legal, h))))}${legalMin > 0 ? `；只要出勤就至少加發 ${num(legalMin)} 小時（月薪以外另外加發）` : "（都是「以上」）"}`;
    const base = { key: `ot-${s.when}`, item: s.item, statutory, law: s.law };
    const rule = resolveOvertimeRule(rules, s.when) as Rule | undefined;
    if (!rule) {
      return {
        ...base,
        company: "沒有設定",
        status: "fix",
        statusText: "低於法定",
        note: "規則裡沒有這種出勤的倍率，系統遇到時不會算加班費。請補上倍率。",
        where: whereForm("「差勤參數」的加班倍率"),
      };
    }
    if (rule.compTime) {
      return {
        ...base,
        company: "不發加班費，一律改給補休",
        status: "manual",
        statusText: "需人工確認",
        note: "加班換補休要由員工自己選擇、雇主同意才可以（勞基法第 32 條之 1），不能由公司一律規定。請確認每一筆都是員工自願。",
        where: whereForm("「差勤參數」的加班倍率"),
      };
    }
    if (isFlat) {
      return {
        ...base,
        company: `每小時固定 ${money(flat!)} 元，不乘倍率`,
        status: "manual",
        statusText: "需人工確認",
        note: "有設固定加班時薪時，系統不看倍率，沒辦法自動判斷夠不夠。請確認「固定時薪 ≥ 每位員工的時薪 × 法定倍率」；薪水較高的員工最容易不足。",
        where: whereJson("固定加班時薪"),
      };
    }
    const ruleMin = rule.minChargeHours ?? 0;
    const company = `${hoursText((h) => num(rateAtHour(rule, h)))}${ruleMin > 0 ? `；只要出勤就至少算 ${num(ruleMin)} 小時` : ""}`;
    const lowHours = Array.from({ length: 12 }, (_, i) => i + 1).filter((h) => rateAtHour(rule, h) < exactRate(rateAtHour(legal, h)) - EPS);
    const lowMinCharge = legalMin > 0 && ruleMin < legalMin - EPS;
    // 國定假日採「照法定」計價時，引擎會把沒有分段的設定自動補到法定（倍率至少 1、至少 8 小時）：原始設定較低就講明。
    const raw = rules.overtime.rules.find((r) => r.when === s.when) as Rule | undefined;
    const rawLower = raw !== undefined && raw !== rule && (raw.multiplier < rule.multiplier - EPS || (raw.minChargeHours ?? 0) < ruleMin - EPS);
    if (lowHours.length === 0 && !lowMinCharge && rawLower) {
      return {
        ...base,
        company: `設定是 ×${num(raw!.multiplier)}、至少算 ${num(raw!.minChargeHours ?? 0)} 小時`,
        status: "auto",
        statusText: "系統已自動照法定",
        note: `公司設定比法定低，系統算薪水時已經自動改用法定：${company}。員工不會少領。建議把設定改成和法定一致，畫面才不會讓人誤會。`,
        where: whereForm("「差勤參數」的加班倍率"),
      };
    }
    if (lowHours.length === 0 && !lowMinCharge) {
      return { ...base, company, status: "ok", statusText: "合格", note: "每一段倍率都不低於法定。如果之後把倍率改小（例如 1.334 改成 1.33），每小時就會少付一點，這裡會變成「低於法定」。", where: null };
    }
    const first = lowHours[0];
    const problems: string[] = [];
    if (first !== undefined) {
      const want = exactRate(rateAtHour(legal, first));
      problems.push(`第 ${first} 小時公司是 ×${num(rateAtHour(rule, first))}，法定至少 ×${rateText(want)}${Number.isInteger(want) ? "" : `（約 ${want.toFixed(4)}）`}，每小時都會少付一點`);
    }
    if (lowMinCharge) problems.push(`法定只要出勤就至少加發 ${num(legalMin)} 小時，公司設定是 ${num(ruleMin)} 小時`);
    return {
      ...base,
      company,
      status: "fix",
      statusText: "低於法定",
      note: `${problems.join("；")}。請把倍率調到不低於法定（常見寫法 1.334／1.666667／2.666667）。`,
      where: whereForm("「差勤參數」的加班倍率"),
    };
  });
}

function hourlyBaseRows(rules: RuleConfig): SettingCheckRow[] {
  const divisor = resolveHourlyWageDivisor(rules);
  const hours = rules.payroll.dailyRegularHours;
  return [
    {
      key: "hourly-divisor",
      item: "月薪換算時薪的除數",
      company: `月薪 ÷ ${num(divisor)}`,
      statutory: `月薪 ÷ ${DEFAULT_HOURLY_WAGE_DIVISOR}（30 日 × 8 小時）`,
      ...(divisor > DEFAULT_HOURLY_WAGE_DIVISOR + EPS
        ? { status: "fix" as const, statusText: "低於法定", note: `除數比 ${DEFAULT_HOURLY_WAGE_DIVISOR} 大，算出來的時薪比較低，加班費會跟著變少。請改回 ${DEFAULT_HOURLY_WAGE_DIVISOR}。`, where: whereForm("「差勤參數」的時薪除數") }
        : { status: "ok" as const, statusText: divisor < DEFAULT_HOURLY_WAGE_DIVISOR - EPS ? "合格（比法定好）" : "合格", note: `除數越大時薪越低；超過 ${DEFAULT_HOURLY_WAGE_DIVISOR} 就會低於法定。`, where: null }),
      law: "勞基法第 24 條「平日每小時工資額」；勞動部解釋月薪制以月薪 ÷ 30 ÷ 8 計算",
    },
    {
      key: "daily-regular-hours",
      item: "每日正常工時",
      company: `${num(hours)} 小時`,
      statutory: `不得超過 ${LEGAL.dailyRegularHours} 小時`,
      ...(hours > LEGAL.dailyRegularHours + EPS
        ? { status: "fix" as const, statusText: "超過法定", note: `系統要做超過 ${num(hours)} 小時才開始算加班，第 ${LEGAL.dailyRegularHours} 小時到第 ${num(hours)} 小時之間的加班費會漏掉。請改回 ${LEGAL.dailyRegularHours} 小時。`, where: whereJson("每日正常工時") }
        : { status: "ok" as const, statusText: "合格", note: "超過這個時數的部分才算加班。", where: null }),
      law: "勞基法第 30 條第 1 項",
    },
  ];
}

function roundingRow(rules: RuleConfig): SettingCheckRow {
  const r = resolveOvertimeRounding(rules);
  const base = { key: "ot-rounding", item: "加班起算與取整", statutory: "照實際加班時間計算（出勤紀錄要記到分鐘）", law: "勞基法第 24 條、第 30 條第 5、6 項（出勤紀錄逐日記載至分鐘）" };
  const modeText = r.mode === "floor" ? "無條件捨去" : r.mode === "ceil" ? "無條件進位" : "四捨五入";
  const exact = r.unitMinutes <= 1 && r.minimumMinutes <= 0;
  const company = exact ? "照實際分鐘計算，不取整、沒有最低門檻" : `${r.minimumMinutes > 0 ? `滿 ${r.minimumMinutes} 分鐘才算` : "沒有最低門檻"}、以 ${r.unitMinutes} 分鐘為單位${modeText}`;
  // 只看取整與門檻本身（用餐扣除另外一列）；數字實際跑加班管線。
  const noMeal = { ...rules, overtime: { ...rules.overtime, mealBreak: null } } as RuleConfig;
  const counted = (raw: number) => applyOvertimePipeline(raw, noMeal, "workday");
  const losing = Array.from({ length: 240 }, (_, i) => i + 1).filter((raw) => counted(raw) < raw);
  if (losing.length === 0) {
    return { ...base, company, status: "ok", statusText: exact ? "合格" : "合格（比法定好）", note: "算進薪水的加班時間不會比實際少。如果改成「滿幾分鐘才算」或「以幾分鐘為單位捨去」，被捨掉的時間就是沒付的加班費。", where: null };
  }
  const preferred = [Math.max(1, r.minimumMinutes - 5), r.unitMinutes + 20].filter((raw) => losing.includes(raw));
  const samples = [...new Set(preferred.length > 0 ? preferred : [losing[0]!])];
  return {
    ...base,
    company,
    status: "fix",
    statusText: "低於法定",
    note: `被捨掉的時間沒有算加班費：${samples.map((raw) => `加班 ${raw} 分鐘算 ${counted(raw)} 分鐘`).join("、")}。法律上加班要照實際時間給，員工事後可以要求補發。若公司決定沿用，請了解有補發風險；要改成照實際分鐘，把單位改成 1 分鐘、最低門檻改成 0。`,
    where: whereForm("「差勤參數」的加班取整"),
  };
}

function mealRow(rules: RuleConfig): SettingCheckRow {
  const meal = resolveOvertimeMealBreak(rules);
  const base = { key: "ot-meal", item: "加班用餐扣除", statutory: "員工真的有休息的時間，才可以不算工時", law: "勞基法第 35 條（休息時間）；工作時間的認定依勞動部解釋" };
  if (!meal || meal.deductMinutes <= 0) return { ...base, company: "不扣", status: "ok", statusText: "合格", note: "沒有從加班時間扣用餐。", where: null };
  if (meal.mode === "opt_in") {
    return { ...base, company: `員工勾選「有用公司晚餐」才扣 ${meal.deductMinutes} 分鐘`, status: "manual", statusText: "需人工確認", note: "由員工自己勾選才扣，比自動扣合理；但仍要員工真的有停下來休息才可以扣，邊吃邊做不能扣。", where: whereForm("「差勤參數」的加班用餐扣除") };
  }
  return {
    ...base,
    company: `當天加班超過 ${meal.afterMinutes} 分鐘，自動扣 ${meal.deductMinutes} 分鐘`,
    status: "manual",
    statusText: "需人工確認",
    note: `系統不知道員工有沒有真的休息，只要加班超過 ${meal.afterMinutes} 分鐘就扣。員工真的有休息才可以扣；如果實際上沒有休息、邊吃邊做，這 ${meal.deductMinutes} 分鐘就是少付的加班費。可以改成「員工勾選才扣」或關閉。`,
    where: whereForm("「差勤參數」的加班用餐扣除"),
  };
}

function capRows(rules: RuleConfig): SettingCheckRow[] {
  const cap = resolveOvertimeMonthlyCapHours(rules);
  const legalCap = STATUTORY_OVERTIME_MONTHLY_CAP_HOURS;
  const consent = `經工會或勞資會議同意，可以到每月 ${LEGAL.monthlyCapWithConsentHours} 小時，但每三個月合計不得超過 ${LEGAL.quarterlyCapWithConsentHours} 小時`;
  const monthly: SettingCheckRow = {
    key: "ot-monthly-cap",
    item: "每月加班上限",
    company: `每月 ${num(cap)} 小時`,
    statutory: `每月 ${legalCap} 小時`,
    ...(cap > legalCap + EPS
      ? {
          status: "fix" as const,
          statusText: "超過法定",
          note: `公司上限比法定的 ${legalCap} 小時高，員工加班超過 ${legalCap} 小時系統也不會當成超過上限。${consent}；${cap > LEGAL.monthlyCapWithConsentHours ? `公司設定連 ${LEGAL.monthlyCapWithConsentHours} 小時都超過，一定要調低。` : `如果公司沒有開過勞資會議同意，請調回 ${legalCap} 小時以下；有同意也請自行控管三個月的合計，系統不會檢查。`}`,
          where: whereForm("「差勤參數」的每月加班上限"),
        }
      : { status: "ok" as const, statusText: cap < legalCap - EPS ? "合格（比法定嚴格）" : "合格", note: `調到超過 ${legalCap} 小時就會超過法定。${consent}。`, where: null }),
    law: "勞基法第 32 條第 2 項",
  };
  const dailyCap = resolveOvertimeDailyCapMinutes(rules);
  const regular = rules.payroll.dailyRegularHours;
  const total = regular + dailyCap / 60;
  const daily: SettingCheckRow = {
    key: "ot-daily-cap",
    item: "每日加班上限",
    company: `單日加班上限 ${num(dailyCap / 60)} 小時（正常工時 ${num(regular)} 小時 + 加班 ${num(dailyCap / 60)} 小時 = 一天 ${num(total)} 小時）`,
    statutory: `正常工時加加班，一天不得超過 ${LEGAL.dailyTotalHours} 小時`,
    ...(total > LEGAL.dailyTotalHours + EPS
      ? { status: "fix" as const, statusText: "超過法定", note: `員工一天做超過 ${LEGAL.dailyTotalHours} 小時已經違法，但系統要到 ${num(total)} 小時才提醒。請把單日加班上限調到 ${num(Math.max(0, LEGAL.dailyTotalHours - regular))} 小時以下。這個上限只是提醒，不會少算加班費。`, where: whereForm("「差勤參數」的單日加班上限") }
      : { status: "ok" as const, statusText: total < LEGAL.dailyTotalHours - EPS ? "合格（比法定嚴格）" : "合格", note: "這個上限只用來提醒，超過不會少算加班費。調高就會超過法定。", where: null }),
    law: "勞基法第 32 條第 2 項",
  };
  return [monthly, daily];
}

function unapprovedRow(rules: RuleConfig): SettingCheckRow {
  const on = resolveOvertimeExcludeUnapproved(rules);
  return {
    key: "ot-exclude-unapproved",
    item: "沒有核准的加班是否計薪",
    company: on ? "沒有核准加班單的加班不計入薪資" : "照打卡時數計薪（不論有沒有加班單）",
    statutory: "出勤紀錄上的時間，推定是經雇主同意的工作時間",
    ...(on
      ? { status: "manual" as const, statusText: "需人工確認", note: "員工有打卡紀錄卻沒付加班費，發生爭議時由公司負責證明那段時間不是在工作。請確認公司有明確的加班申請制度並確實執行。", where: whereForm("「差勤參數」的「未核准的加班不計入薪資」") }
      : { status: "ok" as const, statusText: "合格", note: "如果改成不計薪，要有明確的加班申請制度，否則有補發風險。", where: null }),
    law: "勞動事件法第 38 條",
  };
}

/** 年資月數 → 特休天數。與 API services/annual-leave.ts 的 annualLeaveDays 同一個算法（該檔在 API 端，web 引用不到）。 */
export function annualLeaveDaysFor(months: number, table: readonly AnnualLeaveTier[], increment: AnnualLeaveIncrement): number {
  let base = 0;
  for (const tier of [...table].sort((a, b) => a.minMonths - b.minMonths)) if (months >= tier.minMonths) base = tier.days;
  if (base <= 0) return 0;
  if (months < increment.afterMonths) return base;
  const grown = base + Math.floor((months - increment.afterMonths) / 12) * increment.perYearDays;
  return Math.min(grown, Math.max(increment.maxDays, base));
}

export interface AnnualLeaveShortfall {
  fromMonths: number;
  /** 不含；null＝一直到最後都不足。 */
  toMonths: number | null;
  company: number;
  statutory: number;
}

/** 逐月比到年資 40 年，回傳公司少於法定的年資區間。 */
export function annualLeaveShortfalls(table: readonly AnnualLeaveTier[], increment: AnnualLeaveIncrement): AnnualLeaveShortfall[] {
  const out: AnnualLeaveShortfall[] = [];
  const LAST = 480;
  for (let m = 0; m <= LAST; m += 1) {
    const company = annualLeaveDaysFor(m, table, increment);
    const statutory = annualLeaveDaysFor(m, DEFAULT_ANNUAL_LEAVE_TABLE, DEFAULT_ANNUAL_LEAVE_INCREMENT);
    if (company >= statutory - EPS) continue;
    const prev = out[out.length - 1];
    if (prev && prev.toMonths === m && prev.company === company && prev.statutory === statutory) prev.toMonths = m + 1;
    else out.push({ fromMonths: m, toMonths: m + 1, company, statutory });
  }
  const last = out[out.length - 1];
  if (last && last.toMonths === LAST + 1) last.toMonths = null;
  return out;
}

function annualLeaveRow(rules: RuleConfig): SettingCheckRow {
  const policy = resolveAnnualLeavePolicy(rules);
  const customized = rules.leave?.annualLeaveTable !== undefined || rules.leave?.annualLeaveIncrement !== undefined;
  const tableText = (table: readonly AnnualLeaveTier[], inc: AnnualLeaveIncrement) =>
    `${[...table].sort((a, b) => a.minMonths - b.minMonths).map((t) => `滿 ${seniorityText(t.minMonths)} ${num(t.days)} 日`).join("、")}；滿 ${seniorityText(inc.afterMonths)}後每年加 ${num(inc.perYearDays)} 日，最多 ${num(inc.maxDays)} 日`;
  const basis = policy.basis === "calendar" ? "曆年制" : "週年制";
  const base = {
    key: "annual-leave",
    item: "特休天數",
    statutory: tableText(DEFAULT_ANNUAL_LEAVE_TABLE, DEFAULT_ANNUAL_LEAVE_INCREMENT),
    law: "勞基法第 38 條第 1 項",
  };
  const shortfalls = annualLeaveShortfalls(policy.table, policy.increment);
  const company = customized ? `${basis}；${tableText(policy.table, policy.increment)}` : `${basis}；沒有另外設定，直接用法定年資表`;
  if (shortfalls.length > 0) {
    const list = shortfalls
      .slice(0, 6)
      .map((s) => `年資滿 ${seniorityText(s.fromMonths)}${s.toMonths === null ? "以上" : s.toMonths - s.fromMonths > 1 ? `～未滿 ${seniorityText(s.toMonths)}` : ""}：公司 ${num(s.company)} 日、法定 ${num(s.statutory)} 日`)
      .join("；");
    return {
      ...base,
      company,
      status: "fix",
      statusText: "低於法定",
      note: `${list}${shortfalls.length > 6 ? `；另有 ${shortfalls.length - 6} 段年資也不足` : ""}。這些年資的員工，系統發的特休會比法律規定少。請把年資表調到不低於法定。`,
      where: whereForm("「差勤參數」的特休年資表"),
    };
  }
  if (policy.basis === "calendar") {
    return {
      ...base,
      company,
      status: "manual",
      statusText: "需人工確認",
      note: "年資表不低於法定。但曆年制時系統不會自動發特休，要由人資在「假別餘額」手動給；請確認每個人按到職日比例換算後，天數沒有少於法定。",
      where: whereForm("「差勤參數」的特休制度"),
    };
  }
  return { ...base, company, status: "ok", statusText: "合格", note: "每一段年資的天數都不低於法定。如果之後把某個年資的天數改少，這裡會列出是哪一段年資不足。", where: null };
}

function pensionRow(rules: RuleConfig): SettingCheckRow {
  const raw = rules.pension?.employerRate;
  const applied = resolvePensionEmployerRate(rules);
  const base = { key: "pension-rate", item: "勞退公司提撥率", statutory: `至少 ${pct(PENSION_EMPLOYER_RATE_MIN)}`, law: "勞工退休金條例第 14 條第 1 項" };
  if (typeof raw === "number" && Number.isFinite(raw) && raw < PENSION_EMPLOYER_RATE_MIN - EPS) {
    return { ...base, company: pct(raw), status: "auto", statusText: "系統已自動照法定", note: `設定值低於法定，系統實際用 ${pct(applied)} 計算。建議把設定改成 ${pct(PENSION_EMPLOYER_RATE_MIN)} 以上，避免誤會。`, where: whereForm("「勞健保」分頁的勞退提撥率") };
  }
  return { ...base, company: typeof raw === "number" ? pct(applied) : `${pct(applied)}（沒有另外設定）`, status: "ok", statusText: applied > PENSION_EMPLOYER_RATE_MIN + EPS ? "合格（比法定好）" : "合格", note: `系統不接受低於 ${pct(PENSION_EMPLOYER_RATE_MIN)} 的提撥率，設得再低也會用 ${pct(PENSION_EMPLOYER_RATE_MIN)} 計算。`, where: null };
}

function leaveRows(leaveTypes: readonly CompanyLeaveType[], rules: RuleConfig, today: string): SettingCheckRow[] {
  const { statutory } = buildLeaveStandards({ leaveTypes, rules, today });
  const rows: SettingCheckRow[] = [];
  for (const s of statutory) {
    if (s.disabled) {
      rows.push({
        key: `leave-disabled-${s.key}`,
        item: `法定假別被停用：${s.name}`,
        company: "已停用，員工目前無法申請",
        statutory: "法律規定員工可以請",
        status: "fix",
        statusText: "需要調整",
        note: "這是法律規定員工可以請的假，公司的假別設定裡已經停用，系統不會自動開回來，員工需要時請不到。請重新啟用。",
        where: WHERE_LEAVE_TYPES,
        law: "見「記假標準」該假別的說明",
      });
    }
    for (const p of s.pay) {
      if (p.source !== "statutory") continue;
      rows.push({
        key: `leave-pay-${s.key}-${p.companyName}`,
        item: `請假扣薪比例：${p.companyName}`,
        company: p.company,
        statutory: p.statutory,
        status: "auto",
        statusText: "系統已自動照法定",
        note: `公司設定扣得比法定多，系統算薪水時已經自動改用「${p.applied}」，員工不會被多扣。建議把假別的扣薪比例改成和法定一致，畫面才不會讓人誤會。`,
        where: WHERE_LEAVE_TYPES,
        law: "見「記假標準」該假別的說明",
      });
    }
  }
  if (rows.length === 0) {
    rows.push({
      key: "leave-ok",
      item: "法定假別與請假扣薪比例",
      company: "法定假別都沒有被停用；扣薪比例沒有比法定多扣的",
      statutory: "法定假別都要能請；扣薪不得比法定多",
      status: "ok",
      statusText: "合格",
      note: "停用法定假別，或把扣薪比例設得比法定多，這裡會逐項列出。各假別的細節見「記假標準」。",
      where: null,
      law: "勞工請假規則、性別平等工作法、勞基法第 38、50 條",
    });
  }
  return rows;
}

const ORDER: Record<SettingStatus, number> = { fix: 0, manual: 1, auto: 2, ok: 3 };

/**
 * 整張「公司設定檢查」表。today＝'YYYY-MM-DD'（台灣時間；選法規版本用）。
 * version＝GET /rule-config 回的版本資訊：isDefault 時比對的是系統預設值，要講明。
 * leaveTypes 請連停用的一起給。需要調整的排最前面。
 */
export function buildSettingChecks(input: {
  rules: RuleConfig;
  leaveTypes: readonly CompanyLeaveType[];
  today: string;
  version: { version: number; effectiveFrom: string | null; isDefault: boolean };
}): SettingCheckResult {
  const { rules, leaveTypes, today, version } = input;
  const all = [
    ...overtimeRateRows(rules),
    ...hourlyBaseRows(rules),
    roundingRow(rules),
    mealRow(rules),
    ...capRows(rules),
    unapprovedRow(rules),
    annualLeaveRow(rules),
    pensionRow(rules),
    ...leaveRows(leaveTypes, rules, today),
  ];
  const rows = all
    .map((row, i) => ({ row, i }))
    .sort((a, b) => ORDER[a.row.status] - ORDER[b.row.status] || a.i - b.i)
    .map((x) => x.row);
  const fixCount = rows.filter((r) => r.status === "fix").length;
  const manualCount = rows.filter((r) => r.status === "manual").length;
  const manualText = manualCount > 0 ? `另有 ${manualCount} 項系統判斷不了，需要人工確認。` : "";
  return {
    rows,
    fixCount,
    manualCount,
    summary: fixCount > 0 ? `目前有 ${fixCount} 項設定低於法定，需要確認。${manualText}` : `目前沒有低於法定的設定。${manualText}`,
    notice: !version.isDefault
      ? null
      : version.version > 0
        ? `公司規則第 ${version.version} 版的內容讀不出來，系統目前用預設值計算，下表比對的也是系統預設值，不是公司原本的設定。請先到「設定 → 規則參數」檢查並重新儲存。`
        : "這個月沒有適用的公司規則（還沒存過，或生效日晚於本月），系統用的是預設值，下表比對的是系統預設值。",
  };
}
