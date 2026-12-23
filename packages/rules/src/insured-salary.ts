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

export type InsuredSource = "auto" | "declared" | "not_insured" | "missing";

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
      return declared > 0 ? { wage: align(declared), source: "declared" } : { wage: 0, source: "not_insured" };
    }
    return base === null ? { wage: 0, source: "missing" } : { wage: auto(base), source: "auto" };
  };

  // 月薪制且本薪達最低工資 = 全時工作者,不得報部分工時級距。
  const fullTime = method === "monthly" && (baseSalary ?? 0) >= version.minimumWage.monthly;
  const labor = pick(
    salary.laborInsuredSalary,
    (d) => {
      if (fullTime) return Math.max(floor, bracketFor(d, laborList)!);
      return shelteredLevels.includes(d) ? d : bracketFor(d, laborList)!;
    },
    (b) => bracketFor(b, laborList)!,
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

export function employeePremiums(insured: InsuredSalaries, version: StatutoryTwVersion, nhiDependents = 0): EmployeePremiums {
  const { ordinaryRate, employmentRate, employeeShare } = version.labor;
  const laborOrdinary = premiumShare(insured.labor, ordinaryRate, employeeShare);
  const employment = premiumShare(insured.employment, employmentRate, employeeShare);
  return {
    laborOrdinary,
    employment,
    labor: laborOrdinary + employment,
    health: nhiEmployeePremium(insured.health, nhiDependents, version.health.rate, version.health.employeeShare),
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
