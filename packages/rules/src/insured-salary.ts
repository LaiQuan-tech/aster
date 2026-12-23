/**
 * insured-salary — 投保薪資與勞健保自付額的唯一算法 (2026-12-24;純函式)。
 * 薪資執行、月表試算、即時健保、報表、存薪資時的自動選級與調薪建議都用這一份。
 *
 * 只在規則帶法定標記 (insurance.statutory,由 withStatutoryInsurance 依薪資月份注入) 時使用;沒有標記 = 舊公式。
 *
 * 投保薪資欄位的意思:
 *   • 沒填 (undefined) → 依投保基數自動對級距 (≥ 基數的最小級距,超過最高級取最高級)
 *   • 0               → 不在本公司投保,不扣
 *   • 有值             → 照 HR 申報值,只對齊到當期級距 (例:申報 29,500、2027 年第 1 級 30,900 → 30,900);**不因薪資較高而調高**
 *   • 負數             → 資料錯誤 (invalid):不扣,但標記要 HR 修正,不當成「不投保」
 *
 * 月中到職／離職見 insuranceCoverageFor。
 */
import { bracketFor, type RuleConfig } from "./rules-schema.js";
import { statutoryTwByEffectiveFrom, statutoryTwFor, type StatutoryTwVersion } from "./statutory-tw.js";
import { nhiEmployeePremium, premiumShare } from "./tw-tax.js";
import type { PayrollMethod, SalaryStructure } from "./types.js";

/**
 * 計薪方式＋薪資欄位 → 投保基數 (月);資料不足 → null。
 * 時薪制 = 時薪 × 每週約定時數 × 52 ÷ 12;其他 = 本薪。計入投保的固定津貼由呼叫端另加。
 */
export function insuredBaseFor(s: {
  method?: string | null;
  baseSalary?: number | null;
  hourlyWage?: number | null;
  agreedHoursPerWeek?: number | null;
}): number | null {
  if (s.method === "hourly") {
    const wage = s.hourlyWage ?? 0;
    const hours = s.agreedHoursPerWeek ?? 0;
    if (wage <= 0 || hours <= 0) return null;
    return Math.round((wage * hours * 52) / 12);
  }
  const base = s.baseSalary ?? 0;
  return base > 0 ? base : null;
}

export type InsuredSource = "auto" | "declared" | "not_insured" | "missing" | "invalid";

export interface InsuredSalaries {
  /** 投保基數 (本薪或時薪折月＋計入投保的固定津貼);算不出來 = null。 */
  base: number | null;
  /** 勞保投保薪資;不投保或算不出來 = 0。 */
  labor: number;
  laborSource: InsuredSource;
  /** 就保投保薪資;不適用 = 0。 */
  employment: number;
  /** 健保投保金額;不投保或算不出來 = 0。 */
  health: number;
  healthSource: InsuredSource;
}

/** 規則裡的法定版本;沒有標記 → null (= 舊公式)。 */
export function statutoryOfRules(rules: RuleConfig): StatutoryTwVersion | null {
  const from = rules.insurance?.statutory?.effectiveFrom;
  return from ? statutoryTwByEffectiveFrom(from) : null;
}

export function resolveInsuredSalaries(
  salary: SalaryStructure,
  insurableAllowances: number,
  version: StatutoryTwVersion,
  opts: { method?: PayrollMethod } = {},
): InsuredSalaries {
  const method = opts.method ?? salary.method ?? "monthly";
  // 調薪中:政府端投保尚未調整 → 以調薪前本薪為基數 (與勞退提繳工資同規則)。
  const baseSalary =
    method === "monthly" && salary.salaryRaise && salary.salaryRaise.prevBase > 0 ? salary.salaryRaise.prevBase : salary.baseSalary;
  const raw = insuredBaseFor({ method, baseSalary, hourlyWage: salary.hourlyWage, agreedHoursPerWeek: salary.agreedHoursPerWeek });
  const base = raw === null ? null : raw + Math.max(0, insurableAllowances);

  const { levels, partTimeLevels, shelteredLevels, employmentLevels } = version.labor;
  const floor = levels[0]!;
  const top = levels[levels.length - 1]!;
  const laborList = [...partTimeLevels, ...levels];

  const pick = (
    declared: number | undefined,
    align: (amount: number) => number,
    auto: (amount: number) => number,
  ): { wage: number; source: InsuredSource } => {
    if (declared !== undefined && Number.isFinite(declared)) {
      if (declared < 0) return { wage: 0, source: "invalid" };
      return declared > 0 ? { wage: align(declared), source: "declared" } : { wage: 0, source: "not_insured" };
    }
    return base === null ? { wage: 0, source: "missing" } : { wage: auto(base), source: "auto" };
  };

  // 月薪制且當月實際本薪＋計入投保的津貼達最低工資 = 全時工作者,不得低於第 1 級。
  // 看當月實際本薪 (不是調薪前本薪):調薪前 29,500、2027-01 起 30,900 的人,留空或申報 29,500 都要用 30,900。
  const fullTime = method === "monthly" && (salary.baseSalary ?? 0) + Math.max(0, insurableAllowances) >= version.minimumWage.monthly;
  const labor = pick(
    salary.laborInsuredSalary,
    (d) => {
      if (fullTime) return Math.max(floor, bracketFor(d, laborList)!);
      return shelteredLevels.includes(d) ? d : bracketFor(d, laborList)!;
    },
    (b) => (fullTime ? Math.max(floor, bracketFor(b, laborList)!) : bracketFor(b, laborList)!),
  );
  const healthOf = (n: number) => bracketFor(n, version.health.levels)!;
  const health = pick(salary.healthInsuredSalary, healthOf, healthOf);

  // 就保:未達勞保上限 → 同勞保投保薪資;達上限 → 以投保基數對就保分級表 (2027 起上限 50,600)。
  let employment = 0;
  if (labor.wage > 0 && salary.employmentInsuranceExempt !== true) {
    employment = labor.wage < top ? labor.wage : Math.max(top, bracketFor(base ?? top, employmentLevels)!);
  }
  return { base, labor: labor.wage, laborSource: labor.source, employment, health: health.wage, healthSource: health.source };
}

/** 在保期間:預設以到職日、離職日 (最後在職日) 當加保日、退保日。 */
export interface InsuredPeriod {
  /** 加保日 'YYYY-MM-DD';沒有 = 月初以前就在保。 */
  from?: string | null;
  /** 退保日 'YYYY-MM-DD' (當日仍在保);沒有 = 仍在保。 */
  to?: string | null;
  /** 已離職但不知道哪一天 → 不計費。 */
  ended?: boolean;
}

export interface InsuranceCoverage {
  /** 勞保、就保計費日數 (0–30)。 */
  laborDays: number;
  /** 健保本月要不要繳 (整月或免繳,不按日)。 */
  healthCharged: boolean;
}

/**
 * 某月 ('YYYY-MM') 的勞健保計費日數。
 *
 * 勞保、就保 (按日,每月以 30 日計):加保當日起計至退保當日止。
 *   • 整月在保 = 30 日,不分 2 月或 31 日的月份
 *   • 月中加保 = 30 − 加保日 + 1 (2/28 加保 = 3 日;30 日、31 日加保都是 1 日)
 *   • 月中退保 = 退保日 (30 日、31 日退保都是 30 日;**2/28 退保 = 28 日**、2/29 = 29 日,不補到 30)
 *   • 同月加退保 = 退保日 − 加保日 + 1 (31 日當 30 日)
 *   勞保條例施行細則 §28-1 https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=N0050002
 *   勞保局試算說明 (2/28 加保 3 天;30、31 日加保各 1 天) https://www.bli.gov.tw/0014162.html
 *   勞保局 FAQ (計至退保當日,連續加保不分大小月以 30 日計) https://www.bli.gov.tw/0006925.html
 *   各日數金額與勞保局分擔表 1–30 日各列一致 https://www.bli.gov.tw/Files/25696
 *
 * 健保 (不按日):投保當月繳全月、退保當月免繳;月底最後一日仍在保的,當月照繳。
 *   健保法 §30 第 2 項 https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=L0060001
 *   衛福部說明 (10/31 離職要扣、10/30 以前離職不得扣) https://www.mohw.gov.tw/cp-3163-27995-1.html
 */
export function insuranceCoverageFor(period: string | undefined, insured: InsuredPeriod | undefined): InsuranceCoverage {
  if (insured?.ended) return { laborDays: 0, healthCharged: false };
  const from = insured?.from?.slice(0, 10) || null;
  const to = insured?.to?.slice(0, 10) || null;
  if (!period || (!from && !to)) return { laborDays: 30, healthCharged: true };
  const [y, m] = period.split("-").map(Number);
  const first = `${period}-01`;
  const last = `${period}-${String(new Date(Date.UTC(y!, m!, 0)).getUTCDate()).padStart(2, "0")}`;
  if ((from && from > last) || (to && to < first) || (from && to && to < from)) return { laborDays: 0, healthCharged: false };
  const dayOf = (date: string) => Math.min(30, Number(date.slice(8, 10)));
  const start = from && from > first ? dayOf(from) : 1;
  const end = to && to <= last ? dayOf(to) : 30;
  return { laborDays: end - start + 1, healthCharged: !to || to >= last };
}

/**
 * 某月的勞退提繳日數 (0–30);雇主提繳與勞工自提同一個日數。
 *   • 到職日起提繳至離職當日止 (勞工退休金條例 §16);每月以 30 日計 (施行細則 §22)
 *   • 月中到職 = 30 − 到職日 + 1 (31 日到職 = 1 日)
 *   • 月中離職 = 實際在職日數;**月末日離職 = 算到 30**
 *   ⚠️ 2 月底與勞保不同:平年 2/28 離職,勞退 30 日、勞保 28 日;閏年 2/28 離職兩者都是 28 日,2/29 離職勞退 30 日
 *   勞退條例 §16 https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=N0030020
 *   施行細則 §22 https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=N0030021
 *   勞保局計算說明 (2/25 到職 = 6 日;月提繳工資×提繳率×日數÷30,四捨五入到元) https://www.bli.gov.tw/0012976.html
 *   勞保局手冊「伍、勞工退休金繳納」(2 月底離職的例子) https://www.bli.gov.tw/Files/18079
 */
export function pensionDaysFor(period: string | undefined, insured: InsuredPeriod | undefined): number {
  if (insured?.ended) return 0;
  const from = insured?.from?.slice(0, 10) || null;
  const to = insured?.to?.slice(0, 10) || null;
  if (!period || (!from && !to)) return 30;
  const [y, m] = period.split("-").map(Number);
  const first = `${period}-01`;
  const last = `${period}-${String(new Date(Date.UTC(y!, m!, 0)).getUTCDate()).padStart(2, "0")}`;
  if ((from && from > last) || (to && to < first) || (from && to && to < from)) return 0;
  const dayOf = (date: string) => Math.min(30, Number(date.slice(8, 10)));
  const start = from && from > first ? dayOf(from) : 1;
  const end = to && to < last ? dayOf(to) : 30;
  return end - start + 1;
}

export interface EmployeePremiums {
  /** 勞保普通事故自付額。 */
  laborOrdinary: number;
  /** 就保自付額。 */
  employment: number;
  /** 薪資單「勞保費」= 勞保＋就保 (**各自四捨五入到元再相加**,與勞保局合計表一致)。 */
  labor: number;
  /** 健保自付額 (本人＋計費眷口)。 */
  health: number;
}

/** 自付額;coverage 省略 = 整月在保。 */
export function employeePremiums(
  insured: InsuredSalaries,
  version: StatutoryTwVersion,
  nhiDependents = 0,
  coverage: InsuranceCoverage = { laborDays: 30, healthCharged: true },
): EmployeePremiums {
  const { ordinaryRate, employmentRate, employeeShare } = version.labor;
  const laborOrdinary = premiumShare(insured.labor, ordinaryRate, employeeShare, coverage.laborDays);
  const employment = premiumShare(insured.employment, employmentRate, employeeShare, coverage.laborDays);
  return {
    laborOrdinary,
    employment,
    labor: laborOrdinary + employment,
    health: coverage.healthCharged ? nhiEmployeePremium(insured.health, nhiDependents, version.health.rate, version.health.employeeShare) : 0,
  };
}

/**
 * 依薪資月份 ('YYYY-MM') 把法定勞健保帶進規則 (回新物件,不改傳入的規則):
 *   • ≥ 2026-01:覆蓋 insurance,並拿掉租戶自訂的勞退分級表 (改用系統內建、依生效日選版)
 *   • 更早:維持租戶規則,只拿掉不該存在的法定標記
 */
export function withStatutoryInsurance(rules: RuleConfig, period: string): RuleConfig {
  const v = statutoryTwFor(period);
  if (!v) {
    if (!rules.insurance?.statutory) return rules;
    const { statutory: _drop, ...insurance } = rules.insurance;
    return { ...rules, insurance };
  }
  const { labor, health } = v;
  const { wageBrackets: _brackets, ...pension } = rules.pension ?? {};
  return {
    ...rules,
    ...(rules.pension ? { pension } : {}),
    insurance: {
      labor: { rate: Math.round((labor.ordinaryRate + labor.employmentRate) * 1e6) / 1e6, employeeShare: labor.employeeShare },
      health: { rate: health.rate, employeeShare: health.employeeShare },
      brackets: [{ effectiveFrom: v.effectiveFrom, labor: [...labor.partTimeLevels, ...labor.levels], health: [...health.levels] }],
      statutory: { effectiveFrom: v.effectiveFrom },
    },
  };
}
