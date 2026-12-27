/**
 * 法規追蹤（後台「出勤與簽核 → 法規追蹤」，2026-12-27）：把「系統現在照什麼標準記假、算薪水」整理成白話文字。純函式、唯讀。
 *
 * 畫面上的數字一律由下列來源算出，這裡不另外寫一份：
 *   • 法定值：@hr/rules 的 STATUTORY_LEAVES（statutory-leave-tw.ts）、STATUTORY_TW（statutory-tw.ts）、
 *     STATUTORY_OVERTIME_RULES／DEFAULT_ANNUAL_LEAVE_TABLE／STATUTORY_OVERTIME_MONTHLY_CAP_HOURS（rules-schema.ts）
 *   • 公司設定：GET /rule-config（現行生效的 rule_configs，與薪資同一套選版）＋ GET /leave-types（假別主檔）
 *   • 「系統實際採用」與舉例：直接呼叫計薪用的同一批函式（favorableDeductRate、resolveOvertimeRule、
 *     applyOvertimePipeline、resolveInsuredSalaries、employeePremiums…），規則或法規一改，文字跟著變。
 * 舉例用的月薪（EXAMPLE_BASE_SALARY）只是示範數字，不是任何人的薪資。
 */
import {
  DEFAULT_ANNUAL_LEAVE_INCREMENT,
  DEFAULT_ANNUAL_LEAVE_TABLE,
  NHI_MAX_DEPENDENTS,
  PENSION_EMPLOYER_RATE_MIN,
  STATUTORY_LEAVES,
  STATUTORY_OVERTIME_MONTHLY_CAP_HOURS,
  STATUTORY_OVERTIME_RULES,
  applyOvertimePipeline,
  computePayslip,
  bereavementDaysOfName,
  employeePremiums,
  favorableDeductRate,
  isBereavementKind,
  normLeaveName,
  resolveAnnualLeavePolicy,
  resolveHourlyWageDivisor,
  resolveInsuredSalaries,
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
  resolveFixedHolidayPay,
  resolveFlexWindow,
  resolveHolidayPricing,
  resolveHourlyDailyRounding,
  resolveOffDayBreak,
  resolvePensionEmployerRate,
  resolvePensionWageLevels,
  resolveRegularLeavePay,
  bracketFor,
  statutoryDeductRate,
  statutoryLeaveAvailable,
  statutoryLeaveKindOf,
  statutoryLeaveVersion,
  statutoryTwFor,
  type AnnualLeaveIncrement,
  type AnnualLeaveTier,
  resolveAttendanceDeduction,
  type AttendanceDay,
  type OvertimeWhen,
  type RuleConfig,
  type StatutoryLeaveDef,
  type StatutoryLeaveVersion,
} from "@hr/rules";

/* ------------------------------------------------------------------ 檢視 --- */

export type LawTrackingView = "leave" | "payroll" | "updates";

export const LAW_TRACKING_VIEWS: { value: LawTrackingView; label: string }[] = [
  { value: "leave", label: "記假標準" },
  { value: "payroll", label: "算薪邏輯" },
  { value: "updates", label: "法規更新紀錄" },
];

/** 網址 ?view=（payroll／updates；記假標準＝預設、不寫）。 */
export function parseLawTrackingView(v: string | null | undefined): LawTrackingView {
  return v === "payroll" || v === "updates" ? v : "leave";
}

/* ------------------------------------------------------------------ 共用 --- */

/** 一條標準：系統怎麼做（text），以及公司設定／法定各是多少、實際用哪個。 */
export interface StandardRow {
  label: string;
  /** 系統實際的做法（白話一句）。 */
  text: string;
  /** 公司設定；這一條沒有公司可調的部分 → 省略。 */
  company?: string;
  /** 法定（最低）標準；法規沒有規定數字 → 省略。 */
  statutory?: string;
  /** 兩者都有時：系統實際用哪一個。 */
  applied?: string;
  /** 需要留意（例如公司設定低於法定）。 */
  warn?: string;
  examples?: string[];
}

export interface StandardSection {
  key: string;
  title: string;
  intro?: string;
  rows: StandardRow[];
}

export const EXAMPLE_BASE_SALARY = 36000;

const money = (n: number) => Math.round(n).toLocaleString("zh-TW");
/** 引擎算出的金額（保留到小數 2 位，不另外取整）。 */
const amount = (n: number) => n.toLocaleString("zh-TW", { maximumFractionDigits: 2 });
const pct = (rate: number) => `${Math.round(rate * 1_000_000) / 10_000}%`;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const num = (n: number) => String(Math.round(n * 1_000_000) / 1_000_000);

/** 扣薪比例 → 白話。 */
export function payText(rate: number): string {
  if (rate <= 0) return "全薪（不扣）";
  if (rate >= 1) return "不給薪（整段扣）";
  if (Math.abs(rate - 0.5) < 0.001) return "半薪（扣一半）";
  return `扣 ${pct(rate)} 的工資`;
}

/** 年資月數 → 「6 個月」「1 年」「1 年 6 個月」。 */
export function seniorityText(months: number): string {
  if (months < 12) return `${months} 個月`;
  const years = Math.floor(months / 12);
  const rest = months % 12;
  return rest === 0 ? `${years} 年` : `${years} 年 ${rest} 個月`;
}

/* -------------------------------------------------------------- 記假標準 --- */

/** GET /leave-types 的一列（只取用得到的欄位）。 */
export interface CompanyLeaveType {
  id: string;
  code: string;
  name: string;
  paid: boolean;
  special?: boolean;
  deduct_rate: string | number | null;
  requiresAttachment?: boolean;
  statutoryKind?: string | null;
  disabledAt?: string | null;
}

/** 假別主檔的扣薪比例：有填用填的，否則給薪假 0、不給薪 1（與薪資同規則）。 */
export function companyDeductRate(t: Pick<CompanyLeaveType, "paid" | "deduct_rate">): number {
  if (t.deduct_rate !== null && t.deduct_rate !== undefined && t.deduct_rate !== "") {
    const n = Number(t.deduct_rate);
    if (Number.isFinite(n)) return n;
  }
  return t.paid === false ? 1 : 0;
}

export interface LeavePayLine {
  /** 公司假別名稱。 */
  companyName: string;
  company: string;
  statutory: string;
  applied: string;
  /** 系統用的是哪一邊。 */
  source: "same" | "company" | "statutory";
  note: string;
}

export interface LeaveStandard {
  key: string;
  name: string;
  /** 法條；公司自訂假別 → null。 */
  law: string | null;
  /** 還沒生效（例如 2027-01-01 才開始的假別）→ 生效日。 */
  startsOn: string | null;
  /** 公司把對應的假別停用了（系統不會自動建回來）→ 目前無法申請。 */
  disabled: boolean;
  /** 額度一句話，例如「一年 30 日」。 */
  quota: string;
  /** 規則說明（法規來源檔的文字）。 */
  rule: string;
  facts: { label: string; text: string }[];
  /** 給薪：每個對應到的公司假別一列；公司沒有對應假別 → 空陣列（照法定）。 */
  pay: LeavePayLine[];
  /** 公司沒有對應假別時的法定給薪。 */
  statutoryPay: string | null;
  upcoming: { from: string; text: string }[];
  /** 法規沒有明文、系統以保守方式處理的地方。 */
  unverified: string[];
  annual?: AnnualLeaveStandard;
}

export interface AnnualLeaveStandard {
  basisText: string;
  tiers: { seniority: string; company: string; statutory: string; below: boolean }[];
  incrementCompany: string;
  incrementStatutory: string;
  warn: string | null;
}

const OVER_LIMIT_TEXT: Record<StatutoryLeaveDef["overLimit"], string | null> = {
  to_personal: "超過的部分系統自動改記事假（不給薪）",
  to_sick: "超過的部分併入病假計算",
  needs_consent: "超過要主管明確同意，系統會建議改請特休",
  unpaid: "超過的部分不給薪",
  hint: "系統只提醒，由簽核人決定",
  none: null,
};

function quotaText(v: StatutoryLeaveVersion, kind?: string): string {
  // 流產假（未滿 3 個月）：日數依妊娠週數不同，資料裡的 days 是最多的那一級。
  if (kind === "miscarriage_short" && v.days !== null) return `每次最多 ${v.days} 日（依妊娠週數）`;
  if (v.days === null) return v.period === "seniority" ? "依年資" : "依實際需要";
  if (v.period === "year") return `一年 ${v.days} 日`;
  if (v.period === "child") return `每名子女 ${v.days} 日`;
  return `每次 ${v.days} 日`;
}

function tierDays(months: number, table: readonly AnnualLeaveTier[]): number {
  let days = 0;
  for (const tier of [...table].sort((a, b) => a.minMonths - b.minMonths)) if (months >= tier.minMonths) days = tier.days;
  return days;
}

const incrementText = (i: AnnualLeaveIncrement) => `滿 ${seniorityText(i.afterMonths)}後每多 1 年加 ${num(i.perYearDays)} 日，最多 ${num(i.maxDays)} 日`;

/** 特休：公司設定（規則的 leave.*）對照勞基法 §38 的年資表。系統依公司設定發放，低於法定只提醒。 */
export function buildAnnualLeaveStandard(rules: RuleConfig): AnnualLeaveStandard {
  const policy = resolveAnnualLeavePolicy(rules);
  const hours = rules.payroll.dailyRegularHours;
  const marks = [...new Set([...policy.table, ...DEFAULT_ANNUAL_LEAVE_TABLE].map((t) => t.minMonths))].sort((a, b) => a - b);
  const tiers = marks.map((months) => {
    const company = tierDays(months, policy.table);
    const statutory = tierDays(months, DEFAULT_ANNUAL_LEAVE_TABLE);
    return { seniority: `滿 ${seniorityText(months)}`, company: `${num(company)} 日`, statutory: `${num(statutory)} 日`, below: company < statutory };
  });
  const incrementBelow =
    policy.increment.perYearDays < DEFAULT_ANNUAL_LEAVE_INCREMENT.perYearDays || policy.increment.maxDays < DEFAULT_ANNUAL_LEAVE_INCREMENT.maxDays;
  return {
    basisText:
      policy.basis === "calendar"
        ? `曆年制：每年 1 月 1 日到 12 月 31 日為一個年度。系統不會自動發放，由人資在「假別餘額」手動給假；事假、病假的額度也照這個年度算。1 日以 ${num(hours)} 小時計。`
        : `週年制：每個人的年度從自己的到職日起算，滿年資當天由系統自動發放；事假、家庭照顧假、病假、生理假的額度也從到職日起算（沒填到職日的人先照曆年）。1 日以 ${num(hours)} 小時計。`,
    tiers,
    incrementCompany: incrementText(policy.increment),
    incrementStatutory: incrementText(DEFAULT_ANNUAL_LEAVE_INCREMENT),
    warn: tiers.some((t) => t.below) || incrementBelow ? "公司設定的特休天數有低於勞基法的地方（標示處）。系統目前照公司設定發放，請確認是否要調整。" : null,
  };
}

function payLine(def: StatutoryLeaveDef, type: CompanyLeaveType, today: string): LeavePayLine {
  const company = companyDeductRate(type);
  const statutory = statutoryDeductRate(def.kind, today);
  const applied = favorableDeductRate(def.kind, company, statutory, today);
  const source = Math.abs(company - statutory) < 0.0001 ? "same" : Math.abs(applied - company) < 0.0001 ? "company" : "statutory";
  return {
    companyName: type.name,
    company: payText(company),
    statutory: payText(statutory),
    applied: payText(applied),
    source,
    note:
      source === "same"
        ? "公司設定與法定相同"
        : source === "company"
          ? "公司給得比法定好，照公司設定"
          : "公司設定扣得比法定多，系統改照法定",
  };
}

/**
 * 記假標準：先列法定假別（每一種對應到公司哪個假別、給薪用哪一邊），再列公司自訂假別。
 * today＝'YYYY-MM-DD'（選法規版本用）。leaveTypes 請連停用的一起給：法定假別被公司停用要標示「無法申請」；停用的自訂假別不列。
 */
export function buildLeaveStandards(input: { leaveTypes: readonly CompanyLeaveType[]; rules: RuleConfig; today: string }): {
  statutory: LeaveStandard[];
  custom: LeaveStandard[];
} {
  const { rules, today } = input;
  const active = input.leaveTypes.filter((t) => !t.disabledAt);
  const kindOf = (t: CompanyLeaveType) => statutoryLeaveKindOf({ code: t.code, name: t.name, statutoryKind: t.statutoryKind ?? null });
  // 公司只有一個泛用「喪假」→ 8／6／3 日三種都由它處理。
  const isGeneric = (t: CompanyLeaveType) => kindOf(t) === "bereavement_8" && bereavementDaysOfName(normLeaveName(t.name)) === null;

  const statutory = STATUTORY_LEAVES.map((def): LeaveStandard => {
    const available = statutoryLeaveAvailable(def.kind, today);
    const v = statutoryLeaveVersion(def.kind, today);
    const direct = input.leaveTypes.filter((t) => kindOf(t) === def.kind);
    const all = direct.length > 0 ? direct : isBereavementKind(def.kind) ? input.leaveTypes.filter(isGeneric) : [];
    const types = all.filter((t) => !t.disabledAt);
    // 對應的公司假別全部停用：系統把停用的也當成「已存在」、不會自動建回來，所以員工請不到。
    const disabled = all.length > 0 && types.length === 0;
    const statutoryRate = statutoryDeductRate(def.kind, today);
    const facts: { label: string; text: string }[] = [
      { label: "可請多少", text: `${quotaText(v, def.kind)}${v.includesHolidays ? "（連續計算，中間的假日也算進去）" : ""}` },
      { label: "最小單位", text: v.unit },
    ];
    if (v.eligibility) facts.push({ label: "資格與期限", text: v.eligibility });
    if (v.deductRateUnderSixMonths !== undefined && v.deductRateUnderSixMonths !== v.deductRate) {
      facts.push({ label: "到職未滿 6 個月", text: payText(v.deductRateUnderSixMonths) });
    }
    // 實際擋核准的是公司假別主檔的「須附證明」設定（API 核准時檢查）；法規只是允許雇主要求。
    for (const t of types) {
      facts.push({
        label: "證明文件（系統實際要求）",
        text: `${t.requiresAttachment ? "要有附件才能核准" : "不用附件也能核准"}（公司假別「${t.name}」的設定）`,
      });
    }
    facts.push({ label: "證明文件（法規）", text: def.requiresAttachment ? `法規允許雇主要求：${def.proof ?? "相關證明"}` : "法規沒有要求附證明" });
    const over = OVER_LIMIT_TEXT[def.overLimit];
    if (over) facts.push({ label: "超過額度", text: over });
    facts.push({ label: "全勤獎金", text: def.attendanceBonus });
    return {
      key: def.kind,
      name: def.name,
      law: def.law,
      startsOn: available ? null : (def.availableFrom ?? v.from),
      disabled,
      quota: quotaText(v, def.kind),
      rule: v.rule,
      facts,
      pay: types.map((t) => payLine(def, t, today)),
      statutoryPay: payText(statutoryRate),
      upcoming: available ? def.versions.filter((x) => x.from > today).map((x) => ({ from: x.from, text: x.rule })) : [],
      unverified: [...(def.unverified ?? [])],
      ...(def.kind === "annual" ? { annual: buildAnnualLeaveStandard(rules) } : {}),
    };
  });

  const custom = active
    .filter((t) => kindOf(t) === null)
    .map((t): LeaveStandard => {
      const rate = companyDeductRate(t);
      return {
        key: t.id,
        name: t.name,
        law: null,
        startsOn: null,
        disabled: false,
        quota: "公司自訂",
        rule: "公司自己訂的假別，法規沒有規定日數與給薪，系統照公司設定處理；可請的時數看「假別餘額」分頁。",
        facts: [{ label: "證明文件（系統實際要求）", text: t.requiresAttachment ? "要有附件才能核准" : "不用附件也能核准" }],
        pay: [{ companyName: t.name, company: payText(rate), statutory: "法規沒有規定", applied: payText(rate), source: "company", note: "照公司設定" }],
        statutoryPay: null,
        upcoming: [],
        unverified: [],
      };
    });

  return { statutory, custom };
}

/* -------------------------------------------------------------- 算薪邏輯 --- */

type OvertimeRule = NonNullable<ReturnType<typeof resolveOvertimeRule>>;

const SCENARIOS: { when: OvertimeWhen; label: string; extra: boolean }[] = [
  { when: "weekday_ot", label: "平日加班（上班日超過正常工時）", extra: false },
  { when: "rest_day", label: "休息日出勤（一例一休的「休」，通常是週六）", extra: false },
  { when: "fixed_holiday", label: "國定假日出勤（特休日被叫回來上班也算）", extra: true },
  { when: "regular_leave", label: "例假日出勤（一例一休的「例」，通常是週日）", extra: true },
];

/** 第 hour 個加班小時（從 1 起算）的倍率。 */
export function overtimeRateAtHour(rule: Pick<OvertimeRule, "multiplier" | "tiers">, hour: number): number {
  if (!rule.tiers || rule.tiers.length === 0) return rule.multiplier;
  for (const tier of rule.tiers) if (tier.uptoHours === undefined || hour <= tier.uptoHours) return tier.multiplier;
  return rule.tiers[rule.tiers.length - 1]!.multiplier;
}

/** 倍率規則裡和分段有關的部分（寬鬆型別：測試與比對會用不完整的規則）。 */
export type TierRule = { multiplier: number; tiers?: readonly { uptoHours?: number; multiplier: number }[] };

/** 加班時數的一段：超過 from 小時、到 to 小時為止（to＝null 沒有上限）。multiplier 0＝這一段引擎完全不付。 */
export interface OvertimeSegment {
  from: number;
  to: number | null;
  multiplier: number;
}

/**
 * 倍率規則 → 依累計時數切出來的段，和引擎 priceOvertimeDay 同一個切法（uptoHours 是累計上限、額度已被前面用完的級距跳過）。
 * 最後一級有上限時，超過的時數引擎不會付任何加班費：補一段 multiplier 0。
 */
export function overtimeSegments(rule: TierRule): OvertimeSegment[] {
  if (!rule.tiers) return [{ from: 0, to: null, multiplier: rule.multiplier }];
  const segs: OvertimeSegment[] = [];
  let consumed = 0;
  for (const tier of rule.tiers) {
    if (tier.uptoHours === undefined) {
      segs.push({ from: consumed, to: null, multiplier: tier.multiplier });
      return segs;
    }
    if (tier.uptoHours <= consumed) continue;
    segs.push({ from: consumed, to: tier.uptoHours, multiplier: tier.multiplier });
    consumed = tier.uptoHours;
  }
  segs.push({ from: consumed, to: null, multiplier: 0 });
  return segs;
}

/** 累計第 hours 小時（可帶小數）落在哪一段的倍率；與引擎一致。 */
export function overtimeRateAt(rule: TierRule, hours: number): number {
  for (const seg of overtimeSegments(rule)) if (seg.to === null || hours <= seg.to) return seg.multiplier;
  return 0;
}

/** 加班倍率的法定值是分數（1⅓、1⅔、2⅔）；@hr/rules 存的是 Excel 小數寫法（1.334／1.666667／2.666667）→ 還原成最接近的三分之幾。 */
export function exactRate(multiplier: number): number {
  return Math.round(multiplier * 3) / 3;
}

/**
 * 公司倍率低於法定的時數區間：把公司與法定兩邊的切點合併分段，每一段取中點比（切點不是整數小時也抓得到）。
 * 法定值用 exactRate 還原成分數，容許小數第 6 位的捨入（1.333333 合格、1.33 不合格）。unpaid＝公司這一段完全不付。
 */
export function overtimeShortfalls(
  rule: TierRule,
  legal: TierRule,
): { from: number; to: number | null; company: number; statutory: number; unpaid: boolean }[] {
  const mine = overtimeSegments(rule);
  const cuts = [...new Set([0, ...mine.flatMap((x) => (x.to === null ? [] : [x.to])), ...overtimeSegments(legal).flatMap((x) => (x.to === null ? [] : [x.to]))])].sort((x, y) => x - y);
  const out: { from: number; to: number | null; company: number; statutory: number; unpaid: boolean }[] = [];
  cuts.forEach((from, i) => {
    const to = cuts[i + 1] ?? null;
    const mid = to === null ? from + 1 : (from + to) / 2;
    const company = overtimeRateAt(rule, mid);
    const statutory = exactRate(overtimeRateAt(legal, mid));
    if (company >= statutory - 1e-6) return;
    const unpaid = mine.some((x) => x.multiplier === 0 && x.to === null && mid > x.from) && company === 0 && rule.tiers !== undefined && rule.tiers.every((t) => t.uptoHours !== undefined);
    const prev = out[out.length - 1];
    if (prev && prev.to === from && prev.company === company && prev.statutory === statutory) prev.to = to;
    else out.push({ from, to, company, statutory, unpaid });
  });
  return out;
}

/**
 * 各段 → 文字。切點都是整數小時：「第 1～2 小時 ×1.334；第 3 小時起 ×1.666667」；有非整數切點：照實際切點寫
 * 「前 2.5 小時 ×…；超過 2.5 小時到 8.5 小時 ×…；超過 8.5 小時的部分 ×…」。不付的段寫「超過 N 小時的部分系統不算加班費」。
 */
export function overtimeSegmentsText(segs: readonly OvertimeSegment[], rateText: (multiplier: number) => string = num): string {
  const whole = segs.every((x) => Number.isInteger(x.from) && (x.to === null || Number.isInteger(x.to)));
  return segs
    .map((x) => {
      if (x.multiplier === 0 && x.to === null && x.from > 0) return `超過 ${num(x.from)} 小時的部分系統不算加班費`;
      const range =
        x.from === 0 && x.to === null
          ? "每小時"
          : whole
            ? x.to === null
              ? `第 ${num(x.from + 1)} 小時起`
              : x.from + 1 >= x.to
                ? `第 ${num(x.to)} 小時`
                : `第 ${num(x.from + 1)}～${num(x.to)} 小時`
            : x.from === 0
              ? `前 ${num(x.to ?? 0)} 小時`
              : x.to === null
                ? `超過 ${num(x.from)} 小時的部分`
                : `超過 ${num(x.from)} 小時到 ${num(x.to)} 小時`;
      return `${range} ×${rateText(x.multiplier)}`;
    })
    .join("；");
}

/** 倍率級距 → 「第 1～2 小時 ×1.334；第 3 小時起 ×1.666667」（切點不是整數小時時照實際切點寫）。 */
export function overtimeTiersText(rule: Pick<OvertimeRule, "multiplier" | "tiers" | "compTime" | "minChargeHours">): string {
  if (rule.compTime) return "不發加班費，改給補休";
  const text = !rule.tiers || rule.tiers.length === 0 ? `每小時 ×${num(rule.multiplier)}` : overtimeSegmentsText(overtimeSegments(rule));
  return rule.minChargeHours && rule.minChargeHours > 0 ? `${text}；當天只要有出勤，至少算 ${num(rule.minChargeHours)} 小時` : text;
}

const ROUNDING_MODE_TEXT = { floor: "無條件捨去", nearest: "四捨五入", ceil: "無條件進位" } as const;

function overtimeMinuteExamples(rules: RuleConfig): string[] {
  const meal = resolveOvertimeMealBreak(rules);
  const samples = [...new Set([20, 50, 100, (meal?.afterMinutes ?? 180) + 20])];
  if (meal?.mode !== "opt_in") {
    return samples.map((raw) => `平日多做 ${raw} 分鐘 → 算 ${applyOvertimePipeline(raw, rules, "workday")} 分鐘加班`);
  }
  // 勾選制：有勾、沒勾都列。
  return samples.map((raw) => {
    const off = applyOvertimePipeline(raw, rules, "workday");
    const on = applyOvertimePipeline(raw, rules, "workday", undefined, { dinnerTaken: true });
    return `平日多做 ${raw} 分鐘 → 沒勾用餐算 ${off} 分鐘、有勾用餐算 ${on} 分鐘加班`;
  });
}

const DAY_TYPE_OF: Record<OvertimeWhen, AttendanceDay["dayType"]> = {
  weekday_ot: "workday",
  rest_day: "rest_day",
  fixed_holiday: "fixed_holiday",
  regular_leave: "regular_leave",
};

/**
 * 舉例用的加班費：組一天的出勤（加班分鐘跑同一條加班管線），直接丟進計薪引擎 computePayslip 取 overtimePay。
 * 所以取整、保底、固定時薪、例假與休息日取高、國定假日與平日取高……全部和實際薪資單同一套。
 * hours＝平日是「正常工時以外多做的時數」，其他日別是「當天計入的出勤時數」。月薪制、本薪 baseSalary、沒有津貼。
 * 算不出來（規則不完整）→ null，畫面不列舉例。
 */
export function overtimePayExample(rules: RuleConfig, when: OvertimeWhen, hours: number, baseSalary = EXAMPLE_BASE_SALARY): number | null {
  try {
    const dayType = DAY_TYPE_OF[when];
    const raw = Math.round(hours * 60);
    const overtimeMinutes = applyOvertimePipeline(raw, rules, dayType);
    const regular = Math.round(rules.payroll.dailyRegularHours * 60);
    const day: AttendanceDay = {
      date: "2026-01-05",
      workedMinutes: dayType === "workday" ? regular + raw : raw,
      lateMinutes: 0,
      overtimeMinutes,
      nightMinutes: 0,
      dayType,
    };
    return computePayslip([day], { method: "monthly", baseSalary }, rules).overtimePay;
  } catch {
    return null;
  }
}

/** 當月完全沒遲到時實際發的全勤獎金（與引擎同一算法：基準 − 遲到 0 分鐘落在的級距扣款）。 */
export function fullAttendanceBonus(rules: RuleConfig): number {
  const bonus = rules.attendance_bonus;
  return Math.max(0, bonus.base - resolveAttendanceDeduction(0, bonus.tiers));
}

/**
 * 用計薪引擎實算「月薪制、本薪 baseSalary、沒有津貼、當月沒遲到，請扣薪比例 deductRate 的假 hours 小時」扣多少。
 * 帶 wageBase: "monthly_total"（現行月表的口徑：時薪含當月實發全勤獎金）。算不出來 → null。
 */
export function leaveDeductionExample(rules: RuleConfig, hours: number, deductRate: number, baseSalary = EXAMPLE_BASE_SALARY): number | null {
  try {
    const day: AttendanceDay = {
      date: "2026-01-05",
      workedMinutes: 0,
      lateMinutes: 0,
      overtimeMinutes: 0,
      nightMinutes: 0,
      dayType: "workday",
      leaves: [{ code: "example", minutes: Math.round(hours * 60), deductRate, wageBase: "monthly_total" }],
    };
    return computePayslip([day], { method: "monthly", baseSalary }, rules).leaveDeduction;
  } catch {
    return null;
  }
}

/** 全勤的遲到級距 → 「5 分鐘以內不扣」「6～15 分鐘扣 500 元」「超過 15 分鐘扣 2,000 元」（與引擎同樣由前往後取第一個符合的級距）。 */
export function attendanceTiersText(tiers: RuleConfig["attendance_bonus"]["tiers"]): string[] {
  const parts: string[] = [];
  let prev: number | null = null;
  for (const tier of tiers) {
    const what = tier.deduct > 0 ? `扣 ${money(tier.deduct)} 元` : "不扣";
    if (tier.lateMinutesUpTo === null) {
      parts.push(prev === null ? `不論遲到幾分鐘都${what}` : `超過 ${prev} 分鐘${what}`);
      break;
    }
    parts.push(prev === null ? `${tier.lateMinutesUpTo} 分鐘以內${what}` : `${prev + 1}～${tier.lateMinutesUpTo} 分鐘${what}`);
    prev = tier.lateMinutesUpTo;
  }
  // 最後一級不是「其餘」：引擎對超過最後一級的遲到不扣（resolveAttendanceDeduction 回 0），要講出來。
  const last = tiers[tiers.length - 1];
  if (!last) parts.push("不論遲到幾分鐘都不扣");
  else if (last.lateMinutesUpTo !== null) parts.push(`超過 ${last.lateMinutesUpTo} 分鐘不扣`);
  return parts;
}

function overtimeSection(rules: RuleConfig): StandardSection {
  const regularHours = rules.payroll.dailyRegularHours;
  const divisor = resolveHourlyWageDivisor(rules);
  const rounding = resolveOvertimeRounding(rules);
  const meal = resolveOvertimeMealBreak(rules);
  const cap = resolveOvertimeMonthlyCapHours(rules);
  const beyond = resolveOvertimeBeyondCap(rules);
  const includeBonus = resolveOvertimeIncludeAttendanceBonus(rules);
  const flat = rules.payroll.overtimeFlatHourly;
  // 全勤獎金計入加班時薪時，舉例用「當月沒遲到、領到全勤」的時薪（與下方各舉例跑引擎的結果同一個基數）。
  const bonusInOt = includeBonus ? fullAttendanceBonus(rules) : 0;
  const hourly = round4((EXAMPLE_BASE_SALARY + bonusInOt) / divisor);
  const rows: StandardRow[] = [];

  rows.push({
    label: "從什麼時候開始算加班",
    text:
      resolveOvertimeBasis(rules) === "shift"
        ? `超過當天班表工時的部分算加班；沒有排班的日子以一天 ${num(regularHours)} 小時計。午休不算工時。`
        : `一天工作超過 ${num(regularHours)} 小時的部分算加班。午休不算工時。`,
    statutory: "一天正常工時不得超過 8 小時（勞基法第 30 條）",
    company: `一天 ${num(regularHours)} 小時`,
    applied: "照公司設定",
    ...(regularHours > 8 ? { warn: "要確認：公司設定的每日正常工時超過法定 8 小時。" } : {}),
  });

  rows.push({
    label: "加班時間怎麼取整、多久才起算",
    text:
      rounding.unitMinutes <= 1 && rounding.minimumMinutes <= 0
        ? "照實際分鐘計算，不取整，也沒有最低門檻。"
        : `以 ${rounding.unitMinutes} 分鐘為單位${ROUNDING_MODE_TEXT[rounding.mode]}；${
            rounding.minimumMinutes > 0 ? `滿 ${rounding.minimumMinutes} 分鐘才起算，未滿不算加班` : "沒有最低門檻"
          }。`,
    examples: overtimeMinuteExamples(rules),
  });

  rows.push({
    label: "加班中的用餐時間",
    text: !meal
      ? "不扣用餐時間。"
      : meal.mode === "opt_in"
        ? `員工在加班當天勾選「有用公司晚餐」才扣 ${meal.deductMinutes} 分鐘${meal.afterMinutes > 0 ? `（且加班超過 ${meal.afterMinutes} 分鐘）` : ""}；沒勾不扣。休息日與假日出勤，在正常工時（${num(regularHours)} 小時）以內有勾也不扣${meal.afterMinutes > 0 ? `，超過正常工時 ${meal.afterMinutes} 分鐘以上才扣` : "，超過正常工時才扣"}。`
        : `當天加班超過 ${meal.afterMinutes} 分鐘，先扣 ${meal.deductMinutes} 分鐘用餐時間，再取整。休息日與假日出勤是「超過正常工時的部分」超過 ${meal.afterMinutes} 分鐘才扣。`,
  });

  rows.push({
    label: "加班的時薪基數",
    text:
      typeof flat === "number"
        ? `加班一律以固定時薪 ${money(flat)} 元計算（公司設定），不用月薪換算。${flat > 0 ? "" : "固定時薪不是正數，系統算出來的加班費會是 0 元或負數，請立刻確認。"}`
        : `月薪制：加班時薪 =（本薪 + 設定為「計入加班費」的固定津貼${includeBonus ? " + 當月實際發的全勤獎金" : ""}）÷ ${num(divisor)}。時薪制、日薪制用員工自己的時薪。`,
    examples:
      typeof flat === "number"
        ? []
        : bonusInOt > 0
          ? [
              `本薪 ${money(EXAMPLE_BASE_SALARY)} 元、沒有津貼、當月沒遲到領全勤獎金 ${money(bonusInOt)} 元 →（${money(EXAMPLE_BASE_SALARY)} + ${money(bonusInOt)}）÷ ${num(divisor)} = 每小時 ${num(hourly)} 元`,
            ]
          : [`本薪 ${money(EXAMPLE_BASE_SALARY)} 元、沒有津貼 → ${money(EXAMPLE_BASE_SALARY)} ÷ ${num(divisor)} = 每小時 ${num(hourly)} 元`],
  });

  // 引擎只看「有沒有設」（priceOvertimeDay 的 flatHourly !== undefined），設成 0 也會蓋掉所有倍率。
  const isFlat = typeof flat === "number";
  const regularLeaveMax = resolveRegularLeavePay(rules) === "max_rest_day";
  const fixedHolidayMax = resolveFixedHolidayPay(rules) === "max_weekday";
  for (const s of SCENARIOS) {
    const rule = resolveOvertimeRule(rules, s.when);
    const legal = STATUTORY_OVERTIME_RULES.find((r) => r.when === s.when);
    if (!rule) {
      rows.push({ label: s.label, text: "公司規則沒有設定這種情況，系統不計加班費。", ...(legal ? { statutory: overtimeTiersText(legal) } : {}), warn: "這種出勤目前不會算加班費，請確認。" });
      continue;
    }
    const flatApplies = isFlat && !rule.compTime;
    const below = !isFlat && !rule.compTime && legal ? overtimeShortfalls(rule, legal).length > 0 : false;
    // 固定時薪蓋掉所有倍率（引擎 priceOvertimeDay）；保底時數與轉補休仍照規則。
    const company = flatApplies
      ? `每小時固定 ${money(flat ?? 0)} 元，不乘倍率${rule.minChargeHours && rule.minChargeHours > 0 ? `；當天只要有出勤，至少算 ${num(rule.minChargeHours)} 小時` : ""}`
      : overtimeTiersText(rule);
    const higher = rule.compTime
      ? null
      : s.when === "regular_leave" && regularLeaveMax
        ? "例假規則與「休息日的算法」各算一次，取金額高的給"
        : s.when === "fixed_holiday" && fixedHolidayMax
          ? "國定假日規則與「平日倍率 × 整段工時」各算一次，取金額高的給"
          : null;
    const notes: string[] = [];
    if (s.extra) notes.push("月薪已包含當天的工資，這裡是另外加發的部分。");
    if (higher) notes.push(`${higher}，員工不會因此少領。`);
    if (s.when === "fixed_holiday" && resolveHolidayPricing(rules) === "legal" && !rule.compTime) {
      notes.push("時薪制員工：8 小時內照實際出勤時數 × 2 計算，不套「至少算 8 小時」；再和原本的算法（至少算 8 小時 × 公司設定倍率）比較，取金額高的給。");
    }
    if (s.when === "regular_leave") notes.push("依法例假日出勤要另外補假一天：系統只在月表標示「需補假 1 日」，不會自動加進補休餘額，要由人資另外安排。");
    const examples: string[] = [];
    if (!rule.compTime) {
      for (const hours of s.when === "weekday_ot" ? [2] : s.when === "regular_leave" ? [4, 8] : [8]) {
        const pay = overtimePayExample(rules, s.when, hours);
        if (pay === null) continue;
        examples.push(`本薪 ${money(EXAMPLE_BASE_SALARY)} 元、${bonusInOt > 0 && !flatApplies ? `含全勤獎金 ${money(bonusInOt)} 元（當月沒遲到）、時薪 ${num(hourly)} 元、` : ""}${s.when === "weekday_ot" ? "平日加班" : "當天出勤"} ${hours} 小時 → ${s.extra ? "另外加發" : "加班費"} ${amount(pay)} 元`);
      }
    }
    rows.push({
      label: s.label,
      text: `${company}。${notes.join("")}`,
      company,
      ...(legal ? { statutory: overtimeTiersText(legal) } : {}),
      applied: higher ?? (flatApplies ? "照公司設定的固定時薪" : "照公司設定（上面那一行）"),
      ...(below ? { warn: "要確認：公司設定的倍率有低於法定的時段。" } : {}),
      ...(flatApplies ? { warn: (flat ?? 0) > 0 ? "固定時薪不乘倍率，是否不低於法定倍率換算的金額，請自行確認。" : "要確認：固定加班時薪不是正數，系統算出來的加班費會是 0 元或負數，低於法定。" } : {}),
      examples,
    });
  }

  rows.push({
    label: "每月加班上限",
    text: `每月加班以 ${num(cap)} 小時為上限。${
      beyond === "settle_separately"
        ? "超過的時數不進當月薪資單，另外結算（現金或補休）。"
        : beyond === "pay_in_month"
          ? "超過的時數照樣付進當月薪資，上限只用來提醒。"
          : "超過只在月表標示提醒，薪資照算。"
    }國定假日與特休日出勤，正常工時（${num(regularHours)} 小時）以內不計入、超過的部分才計入；例假日出勤不計入這個上限，但超過 ${num(regularHours)} 小時的部分仍會算進每月加班提醒。`,
    company: `每月 ${num(cap)} 小時`,
    statutory: `每月 ${STATUTORY_OVERTIME_MONTHLY_CAP_HOURS} 小時（勞基法第 32 條）`,
    applied: "照公司設定",
    ...(cap > STATUTORY_OVERTIME_MONTHLY_CAP_HOURS ? { warn: "要確認：公司設定的每月上限超過法定。" } : {}),
  });

  rows.push({
    label: "加班提醒",
    text: `單日加班超過 ${num(resolveOvertimeDailyCapMinutes(rules) / 60)} 小時、或當月累計到 ${resolveOvertimeMonthlyAlertHours(rules).map(num).join("、")} 小時，系統會標示提醒；只是提醒，不會少算。`,
  });

  rows.push({
    label: "加班要不要先核准",
    text: `${resolveOvertimeRequirePreApproval(rules) ? "要：加班須先送加班單核准，沒有核准的會在月表標示待確認。" : "不強制：沒有加班單也不會標示待確認。"}${
      resolveOvertimeExcludeUnapproved(rules) ? "沒有核准加班單的加班時數不計入薪資。" : "沒有加班單的加班，仍照打卡時數計薪。"
    }`,
  });

  rows.push({
    label: "夜間工作加給",
    text: `${rules.night.window.from}～${rules.night.window.to} 之間工作的時數，另外加發：夜間時數 × 加班時薪 × ${num(rules.night.multiplier)}。`,
  });

  return { key: "overtime", title: "加班怎麼算", intro: "以下數字來自公司目前生效的規則設定；法定標準列在旁邊對照。", rows };
}

function wageSection(rules: RuleConfig): StandardSection {
  const divisor = resolveHourlyWageDivisor(rules);
  const hours = rules.payroll.dailyRegularHours;
  const hourly = round4(EXAMPLE_BASE_SALARY / divisor);
  return {
    key: "wage",
    title: "日薪、時薪怎麼換算",
    rows: [
      {
        label: "三種計薪方式",
        text: "每位員工在薪資資料裡各自設定：月薪制（每月本薪固定）、日薪制（出勤天數 × 日薪）、時薪制（實際正常工時 × 時薪）。",
      },
      {
        label: "月薪換算時薪",
        text: `時薪 = 本薪 ÷ ${num(divisor)}（算到小數第 4 位）。員工資料有直接填時薪的，用填的。`,
        examples: [`本薪 ${money(EXAMPLE_BASE_SALARY)} 元 → ${money(EXAMPLE_BASE_SALARY)} ÷ ${num(divisor)} = 每小時 ${num(hourly)} 元`],
      },
      {
        label: "一天算幾小時",
        text: `一天正常工時 ${num(hours)} 小時；請假、特休的「1 日」都以 ${num(hours)} 小時換算。`,
        examples: [`本薪 ${money(EXAMPLE_BASE_SALARY)} 元 → 一天的工資 = ${num(hourly)} × ${num(hours)} = ${money(hourly * hours)} 元`],
      },
      {
        label: "伙食費免稅額",
        text: `固定津貼裡的伙食費，每月 ${money(resolveMealTaxFreeMonthly(rules))} 元以內免稅，超過的部分併入應稅薪資。`,
      },
    ],
  };
}

function leaveDeductionSection(rules: RuleConfig): StandardSection {
  const divisor = resolveHourlyWageDivisor(rules);
  const hours = rules.payroll.dailyRegularHours;
  const hourly = round4(EXAMPLE_BASE_SALARY / divisor);
  const bonus = rules.attendance_bonus;
  const tiers = attendanceTiersText(bonus.tiers);
  // 規則有設全勤獎金時，月薪制請假用的時薪含當月實發全勤：舉例改由引擎實算（當月沒遲到）。
  const bonusNet = bonus.base > 0 ? fullAttendanceBonus(rules) : 0;
  const leaveHourly = round4((EXAMPLE_BASE_SALARY + bonusNet) / divisor);
  const leaveExamples =
    bonus.base > 0
      ? ([
          ["不給薪", 1],
          ["半薪", 0.5],
        ] as const).flatMap(([name, rate]) => {
          const deducted = leaveDeductionExample(rules, hours, rate);
          if (deducted === null) return [];
          const wage = bonusNet > 0 ? `當月沒遲到領全勤獎金 ${money(bonusNet)} 元、` : `當月全勤獎金 0 元、`;
          const formula = bonusNet > 0 ? `時薪（${money(EXAMPLE_BASE_SALARY)} + ${money(bonusNet)}）÷ ${num(divisor)} = ${num(leaveHourly)} 元；` : "";
          return [`本薪 ${money(EXAMPLE_BASE_SALARY)} 元、${wage}請${name}的假 1 日 → ${formula}${num(leaveHourly)} × ${num(hours)} × ${num(rate)} = 扣 ${amount(deducted)} 元`];
        })
      : [
          `本薪 ${money(EXAMPLE_BASE_SALARY)} 元、請不給薪的假 1 日 → ${num(hourly)} × ${num(hours)} × 1 = 扣 ${money(hourly * hours)} 元`,
          `本薪 ${money(EXAMPLE_BASE_SALARY)} 元、請半薪的假 1 日 → ${num(hourly)} × ${num(hours)} × 0.5 = 扣 ${money(hourly * hours * 0.5)} 元`,
        ];
  return {
    key: "leave",
    title: "請假怎麼扣薪",
    rows: [
      {
        label: "計算方式",
        text: "請假扣款 = 請假時數 × 時薪 × 該假別的扣薪比例。全薪假不扣、半薪假扣一半、不給薪的假全扣；各假別的比例見「記假標準」。",
        examples: leaveExamples,
      },
      {
        label: "月薪制請假用的時薪",
        text: `（本薪 + 設定為「計入加班費」的固定津貼 + 當月實際發的全勤獎金）÷ ${num(divisor)}，不含加班費（依勞動部 2026-01-09 函釋）。2026-12-24 改版前已核准的月表，維持當時只用本薪計算。`,
      },
      {
        label: "時薪制、日薪制",
        text: "時薪制不另外扣：沒上班的時間本來就沒有付薪。請的是給薪假時，另外補發「請假時數 × 時薪 ×（1 − 扣薪比例）」。日薪制照上面的公式扣。",
      },
      {
        label: "公司設定與法定不同時",
        text: "法定假別的扣薪比例，系統取「公司設定」與「法定」之中對員工有利的；公司設定扣得比法定多時，自動改照法定。",
      },
      {
        label: "全勤獎金",
        text:
          bonus.base > 0
            ? `規則設定的全勤獎金基準是 ${money(bonus.base)} 元。依當月遲到累計分鐘扣：${tiers.join("；")}。老闆核定「不影響全勤」的遲到不計入累計。全勤獎金只看遲到，不因請假而扣。`
            : "公司目前沒有在規則設定全勤獎金。（這裡只看規則設定；個別員工薪資資料裡若另外有全勤名目的津貼，不在這一項的範圍。）",
      },
      {
        label: "遲到、早退",
        text: resolveLateEarlyDeductionEnabled(rules)
          ? "月薪制、日薪制：（遲到 + 早退的分鐘數）÷ 60 × 時薪，從薪資扣。時薪制不另外扣。"
          : "不另外從本薪扣款（只影響全勤獎金）。",
      },
    ],
  };
}

function insuranceSection(rules: RuleConfig, period: string): StandardSection {
  const version = statutoryTwFor(period);
  const employerRate = resolvePensionEmployerRate(rules);
  const pensionRow: StandardRow = {
    label: "勞工退休金（公司提撥）",
    text: `公司每月另外提撥「月提繳工資 × ${pct(employerRate)}」到員工的勞退專戶，不從員工薪水扣。月中到職或離職按提繳天數折算（每月以 30 天計）。月提繳工資留空時，依本薪 + 計入投保的固定津貼對勞退分級表往上取級距。員工自願提繳的部分才會從薪水扣。`,
    company: pct(employerRate),
    statutory: `至少 ${pct(PENSION_EMPLOYER_RATE_MIN)}（勞工退休金條例第 14 條）`,
    applied: employerRate > PENSION_EMPLOYER_RATE_MIN ? "照公司設定（高於法定）" : "與法定相同",
    examples: (() => {
      const wage = bracketFor(EXAMPLE_BASE_SALARY, resolvePensionWageLevels(rules, `${period}-01`).levels);
      return wage ? [`本薪 ${money(EXAMPLE_BASE_SALARY)} 元 → 月提繳工資 ${money(wage)} 元 → 公司每月提撥 ${money(wage * employerRate)} 元`] : [];
    })(),
  };
  if (!version) {
    return {
      key: "insurance",
      title: "勞保、健保、就保、勞退",
      intro: "這個月份早於系統內建的法定數值，仍沿用公司規則裡的舊費率。",
      rows: [pensionRow],
    };
  }
  const { labor, health } = version;
  const insured = resolveInsuredSalaries({ method: "monthly", baseSalary: EXAMPLE_BASE_SALARY }, 0, version);
  const premiums = employeePremiums(insured, version, 0);
  return {
    key: "insurance",
    title: "勞保、健保、就保、勞退",
    intro: `費率與級距由系統依薪資月份自動套用政府公告的數值（目前適用 ${version.effectiveFrom} 起的版本），公司不需要、也不能自行設定。完整級距表與官方來源在下方。`,
    rows: [
      {
        label: "投保薪資怎麼決定",
        text: "員工薪資資料的投保薪資留空 → 系統用「本薪 + 計入投保的固定津貼」對分級表，取不低於這個金額的最小一級；有填 → 以申報值為準，但會對齊到當期的分級表（不在表上的金額往上取一級；月薪達最低工資的員工不會低於第 1 級），不會因為實際薪資比較高而自動調高；填 0 → 不在本公司投保、不扣。",
        examples: [`本薪 ${money(EXAMPLE_BASE_SALARY)} 元 → 勞保投保薪資 ${money(insured.labor)} 元、健保投保金額 ${money(insured.health)} 元`],
      },
      {
        label: "勞保（員工自付）",
        text: `投保薪資 × ${pct(labor.ordinaryRate)} × 員工自付 ${pct(labor.employeeShare)}，四捨五入到元。月中到職或離職按在保天數算（每月以 30 天計）。`,
        examples: [`投保薪資 ${money(insured.labor)} 元 → 每月 ${money(premiums.laborOrdinary)} 元`],
      },
      {
        label: "就業保險（員工自付）",
        text: `投保薪資 × ${pct(labor.employmentRate)} × 員工自付 ${pct(labor.employeeShare)}，四捨五入到元。薪資單上的「勞保費」是勞保加就保。`,
        examples: [`投保薪資 ${money(insured.employment)} 元 → 每月 ${money(premiums.employment)} 元；薪資單勞保費合計 ${money(premiums.labor)} 元`],
      },
      {
        label: "健保（員工自付）",
        text: `投保金額 × ${pct(health.rate)} × 員工自付 ${pct(health.employeeShare)}，每人先四捨五入到元，再乘（本人 + 眷屬人數），眷屬最多算 ${NHI_MAX_DEPENDENTS} 人。健保不按天數算：月底還在職就收整個月，月中離職當月不收。`,
        examples: [
          `投保金額 ${money(insured.health)} 元、沒有眷屬 → 每月 ${money(premiums.health)} 元`,
          `同上、眷屬 2 人 → 每月 ${money(employeePremiums(insured, version, 2).health)} 元`,
        ],
      },
      pensionRow,
      {
        label: "最低工資",
        text: `每月 ${money(version.minimumWage.monthly)} 元、每小時 ${money(version.minimumWage.hourly)} 元。月薪制且薪資達最低工資的員工，勞保投保薪資不會低於分級表第 1 級。`,
      },
      ...(version.pending.length > 0 ? [{ label: "尚待政府正式公告", text: `${version.pending.join("、")}。公告後若有不同，系統更新後需要重算。` }] : []),
    ],
  };
}

/** 本頁沒有逐條說明的規則：列出名稱與目前的設定值。 */
function notCoveredSection(rules: RuleConfig, period: string): StandardSection {
  const monthStart = `${period}-01`;
  const offDay = resolveOffDayBreak(rules, monthStart);
  const offDaySource = rules.attendance?.offDayBreak === undefined ? "系統預設" : "公司設定";
  const offDayFuture = offDay ? null : resolveOffDayBreak(rules, "9999-12-31");
  const flex = resolveFlexWindow(rules, monthStart);
  const hourlyRounding = resolveHourlyDailyRounding(rules);
  const offDayRule = (r: NonNullable<typeof offDay>) => `休息日、例假日、國定假日出勤，每連續工作滿 ${num(r.everyMinutes / 60)} 小時後，超過的部分自動扣最多 ${r.breakMinutes} 分鐘休息`;
  return {
    key: "not-covered",
    title: "本頁未涵蓋的規則",
    intro: "下面這些也會影響工時或薪資，本頁只列出目前的設定，沒有逐條舉例。",
    rows: [
      {
        label: "假日出勤的休息時間",
        text: offDay
          ? `${offDayRule(offDay)}（${offDaySource}，${offDay.effectiveFrom} 起）。上面假日出勤的舉例，時數指的是扣完休息後計入的時數。`
          : offDayFuture
            ? `這個月還不扣。${offDayFuture.effectiveFrom} 起：${offDayRule(offDayFuture)}（${offDaySource}）。`
            : "目前關閉，不自動扣。",
      },
      {
        label: "彈性上班",
        text: flex
          ? `沒有排班的上班日：${flex.startFrom} 以前的打卡不算工時，晚於 ${flex.startUntil} 到班才算遲到，要做滿 ${num(flex.workMinutes / 60)} 小時（午休另計）；遲到、早退依此判斷。`
          : "這個月沒有啟用。",
      },
      {
        label: "時薪制每日工時取整",
        text: hourlyRounding
          ? `時薪制員工每天的正常工時以 ${hourlyRounding.unitMinutes} 分鐘為單位${hourlyRounding.mode === "ceil" ? "無條件進位" : hourlyRounding.mode === "floor" ? "無條件捨去" : "四捨五入"}。`
          : "沒有設定，時薪制照實際分鐘計算。",
      },
      {
        label: "其他",
        text: "薪資所得稅扣繳、二代健保補充保費、獎金與分潤、預支與代墊、前期更正的補發或扣回、轉補休的加班、特休未休折發工資、有排班時的午休與遲到判定。",
      },
    ],
  };
}

/** 算薪邏輯：加班、日薪時薪換算、請假扣薪、保險、未涵蓋的規則。period＝'YYYY-MM'（選法定版本用）。 */
export function buildPayrollLogic(input: { rules: RuleConfig; period: string }): StandardSection[] {
  const { rules, period } = input;
  return [overtimeSection(rules), wageSection(rules), leaveDeductionSection(rules), insuranceSection(rules, period), notCoveredSection(rules, period)];
}

/** 'YYYY-MM' → 「2026 年 12 月」。 */
export function periodText(period: string): string {
  const [y, m] = period.split("-");
  return `${y} 年 ${Number(m)} 月`;
}

/** 「目前生效的規則版本」一句話。 */
export function ruleVersionText(res: { version: number; effectiveFrom: string | null; isDefault: boolean }): string {
  // isDefault 有兩種情況（API loadRuleConfig）：這個月沒有適用的版本（version 0），或選到的那一版內容讀不出來而退回預設。
  if (res.isDefault) {
    return res.version > 0
      ? `公司規則第 ${res.version} 版的內容讀不出來，系統目前改用預設值計算。請盡快到「設定 → 規則參數」檢查並重新儲存。`
      : "這個月沒有適用的公司規則（還沒存過，或生效日晚於本月），目前用的是系統預設值。";
  }
  return `公司規則第 ${res.version} 版${res.effectiveFrom ? `，${res.effectiveFrom} 起生效` : ""}。`;
}
