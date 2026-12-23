import { describe, expect, it } from "vitest";
import {
  STATUTORY_TW,
  computePayslip,
  employeePremiums,
  parseRuleConfig,
  resolveInsuredSalaries,
  resolvePensionWage,
  statutoryTwFor,
  statutoryTwWarnings,
  withStatutoryInsurance,
  DEFAULT_PENSION_WAGE_BRACKETS,
  type FixedAllowanceInput,
  type SalaryStructure,
} from "../index";

/** 勞健保法定數值內建、依薪資月份套用 (2026-12-24)。金額都是假資料。 */

const base = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: { rules: [{ when: "weekday_ot", multiplier: 1.34 }] },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "monthly" },
});
const withOldInsurance = parseRuleConfig({
  ...base,
  insurance: { labor: { rate: 0.5, employeeShare: 1 }, health: { rate: 0.5, employeeShare: 1 } },
  pension: { employerRate: 0.08, wageBrackets: [{ effectiveFrom: "2026-01-01", levels: [10000, 99000] }] },
});

const slip = (period: string, salary: SalaryStructure, fixedAllowances: FixedAllowanceInput[] = [], rules = base) =>
  computePayslip([], { method: "monthly", ...salary }, withStatutoryInsurance(rules, period), 0, 0, [], { period, fixedAllowances });
const pay = (period: string, salary: SalaryStructure) => {
  const b = slip(period, salary);
  return [b.laborInsurance, b.healthInsurance];
};

describe("法定數值表", () => {
  it("每版級距由小到大不重複、第 1 級＝最低工資；勞保上限 45,800、就保 2027 上限 50,600、健保上限 313,000", () => {
    for (const v of STATUTORY_TW) {
      for (const list of [v.labor.levels, v.labor.partTimeLevels, v.labor.shelteredLevels, v.labor.employmentLevels, v.health.levels]) {
        expect([...new Set(list)].sort((a, b) => a - b)).toEqual([...list]);
      }
      expect(v.labor.levels[0]).toBe(v.minimumWage.monthly);
      expect(v.health.levels[0]).toBe(v.minimumWage.monthly);
      expect(v.labor.levels.at(-1)).toBe(45800);
      expect(v.health.levels.at(-1)).toBe(313000);
    }
    expect(STATUTORY_TW.map((v) => [v.labor.levels.length, v.health.levels.length, v.labor.employmentLevels.at(-1)])).toEqual([
      [11, 58, 45800],
      [10, 57, 50600],
    ]);
    expect(DEFAULT_PENSION_WAGE_BRACKETS.map((b) => b.levels.length)).toEqual([62, 62, 62]);
  });

  it("依月份選版；2026 以前沒有法定版本", () => {
    expect(statutoryTwFor("2025-12")).toBeNull();
    expect(statutoryTwFor("2026-01")?.effectiveFrom).toBe("2026-01-01");
    expect(statutoryTwFor("2026-12")?.effectiveFrom).toBe("2026-01-01");
    expect(statutoryTwFor("2027-01")?.effectiveFrom).toBe("2027-01-01");
    expect(statutoryTwFor("2030-05")?.effectiveFrom).toBe("2027-01-01");
  });

  it("警告：2026 沒有；2027 列待公告；2028 加上「尚未內建」", () => {
    expect(statutoryTwWarnings("2025-12")).toEqual([]);
    expect(statutoryTwWarnings("2026-11")).toEqual([]);
    expect(statutoryTwWarnings("2027-01")).toHaveLength(1);
    expect(statutoryTwWarnings("2027-01")[0]).toContain("健保費率");
    const later = statutoryTwWarnings("2028-01");
    expect(later).toHaveLength(2);
    expect(later[0]).toContain("尚未內建 2028 年");
  });
});

describe("withStatutoryInsurance", () => {
  it("2026-01 起覆蓋租戶的費率與勞退分級表、保留雇主提撥率；不改傳入的規則", () => {
    const before = structuredClone(withOldInsurance);
    const r = withStatutoryInsurance(withOldInsurance, "2026-11");
    expect(r.insurance).toMatchObject({ labor: { rate: 0.125, employeeShare: 0.2 }, health: { rate: 0.0517, employeeShare: 0.3 } });
    expect(r.pension).toEqual({ employerRate: 0.08 });
    expect(withOldInsurance).toEqual(before);
    expect(parseRuleConfig(r)).toEqual(r);
  });

  it("2026 以前維持租戶規則；存進租戶規則的法定標記不會讓舊月份走新算法", () => {
    expect(withStatutoryInsurance(withOldInsurance, "2025-12")).toBe(withOldInsurance);
    const leaked = withStatutoryInsurance(withOldInsurance, "2026-11");
    expect(withStatutoryInsurance(leaked, "2025-12").insurance?.statutory).toBeUndefined();
  });

  it("沒有法定標記的規則照舊公式：沒填投保薪資＝不扣、非級距值照乘", () => {
    const old = parseRuleConfig({ ...base, insurance: { labor: { rate: 0.125, employeeShare: 0.2 }, health: { rate: 0.0517, employeeShare: 0.3 } } });
    const run = (s: SalaryStructure) => computePayslip([], { method: "monthly", baseSalary: 42000, ...s }, old);
    expect(run({}).laborInsurance).toBe(0);
    expect(run({ laborInsuredSalary: 38000 }).laborInsurance).toBe(950);
    expect(run({}).insuredSalary).toBeUndefined();
  });
});

describe("保費（公司結算表的數字）", () => {
  it("42,000 → 1,050／651；38,200 → 955／592", () => {
    expect(pay("2026-11", { baseSalary: 42000, laborInsuredSalary: 42000, healthInsuredSalary: 42000 })).toEqual([1050, 651]);
    expect(pay("2026-11", { baseSalary: 38200, laborInsuredSalary: 38200, healthInsuredSalary: 38200 })).toEqual([955, 592]);
  });

  it("2027 年 30,900：勞保 742＋就保 62＝804（各自四捨五入再相加）", () => {
    const b = slip("2027-01", { baseSalary: 30900 });
    expect(b.laborInsurance).toBe(804);
    expect(b.insuredSalary).toMatchObject({ laborOrdinaryPremium: 742, employmentPremium: 62, effectiveFrom: "2027-01-01" });
  });

  it("剛好 .5 元一律進位：全部級距與整數算法一致", () => {
    for (const v of STATUTORY_TW) {
      for (const w of [...v.labor.partTimeLevels, ...v.labor.levels]) {
        const p = employeePremiums({ base: w, labor: w, laborSource: "auto", employment: w, health: 0, healthSource: "not_insured" }, v);
        // 以 BigInt 算 金額×費率(百萬分之一)×20%，四捨五入。
        const half = (rate: number) => Number((BigInt(w) * BigInt(Math.round(rate * 1e6)) * 2n + 5_000_000n) / 10_000_000n);
        expect(p.laborOrdinary).toBe(half(v.labor.ordinaryRate));
        expect(p.employment).toBe(half(v.labor.employmentRate));
      }
    }
  });

  it("健保眷屬最多計 3 口：每人先四捨五入再乘", () => {
    const h = (nhiDependents: number) => slip("2026-11", { baseSalary: 38200, nhiDependents }).healthInsurance;
    expect([h(0), h(2), h(3), h(5)]).toEqual([592, 592 * 3, 592 * 4, 592 * 4]);
  });
});

describe("投保薪資：留空＝自動、0＝不投保、有值＝申報值", () => {
  it("留空：本薪＋計入投保的固定津貼向上取級距；不計入投保的不算", () => {
    const fa = (amount: number, insurable: boolean): FixedAllowanceInput => ({ name: "加給", amount, insurable, taxType: "taxable" });
    expect(slip("2026-11", { baseSalary: 36000 }).insuredSalary).toMatchObject({ base: 36000, labor: 36300, health: 36300, laborSource: "auto" });
    expect(slip("2026-11", { baseSalary: 36000 }, [fa(3000, true)]).insuredSalary).toMatchObject({ base: 39000, labor: 40100 });
    expect(slip("2026-11", { baseSalary: 36000 }, [fa(3000, false)]).insuredSalary).toMatchObject({ base: 36000, labor: 36300 });
  });

  it("跨年自動換級距：29,500 → 2027 年 30,900（留空與申報值都是）", () => {
    for (const s of [{ baseSalary: 29500 }, { baseSalary: 29500, laborInsuredSalary: 29500, healthInsuredSalary: 29500 }]) {
      expect(slip("2026-12", s).insuredSalary).toMatchObject({ labor: 29500, health: 29500 });
      expect(slip("2027-01", s).insuredSalary).toMatchObject({ health: 30900 });
    }
    expect(slip("2027-01", { baseSalary: 30900, laborInsuredSalary: 29500 }).insuredSalary?.labor).toBe(30900);
  });

  it("0＝不在本公司投保：不扣、不算缺資料；勞保 0 時就保也不扣，健保各自獨立", () => {
    const b = slip("2026-11", { baseSalary: 42000, laborInsuredSalary: 0 });
    expect([b.laborInsurance, b.healthInsurance]).toEqual([0, 651]);
    expect(b.insuredSalary).toMatchObject({ laborSource: "not_insured", employment: 0 });
    expect(b.insuredSalaryMissing).toBeUndefined();
  });

  it("申報值低於薪資級距：照申報值，不自動調高；非級距值對齊到級距", () => {
    expect(slip("2026-11", { baseSalary: 60000, laborInsuredSalary: 38000, healthInsuredSalary: 33000 }).insuredSalary).toMatchObject({
      labor: 38200,
      health: 33300,
      laborSource: "declared",
    });
  });

  it("健保沒有部分工時級距：低於第 1 級取第 1 級；勞保部分工時照申報", () => {
    const part: SalaryStructure = { method: "hourly", hourlyWage: 200, laborInsuredSalary: 20008, healthInsuredSalary: 20008 };
    expect(slip("2026-11", part).insuredSalary).toMatchObject({ labor: 20008, health: 29500 });
  });

  it("月薪制且本薪達最低工資：勞保不得低於第 1 級；庇護級距只認未達最低工資者的申報值", () => {
    expect(slip("2026-11", { baseSalary: 32000, laborInsuredSalary: 20008 }).insuredSalary?.labor).toBe(29500);
    expect(slip("2026-11", { baseSalary: 8000, laborInsuredSalary: 7500 }).insuredSalary?.labor).toBe(7500);
    expect(slip("2026-11", { baseSalary: 8000 }).insuredSalary?.labor).toBe(11100);
  });

  it("時薪制：時薪×每週約定時數×52÷12；缺每週時數 → 算不出、不扣並標記", () => {
    expect(slip("2026-11", { method: "hourly", hourlyWage: 200, agreedHoursPerWeek: 20 }).insuredSalary).toMatchObject({ base: 17333, labor: 17880, health: 29500 });
    const b = slip("2026-11", { method: "hourly", hourlyWage: 200 });
    expect([b.laborInsurance, b.healthInsurance, b.insuredSalaryMissing]).toEqual([0, 0, true]);
    expect(slip("2026-11", { method: "hourly", hourlyWage: 200, laborInsuredSalary: 0, healthInsuredSalary: 0 }).insuredSalaryMissing).toBeUndefined();
  });

  it("調薪中：以調薪前本薪對級距", () => {
    const b = slip("2026-11", { baseSalary: 48000, salaryRaise: { prevBase: 36000, since: "2026-11" } });
    expect(b.insuredSalary).toMatchObject({ base: 36000, labor: 36300 });
  });
});

describe("就業保險", () => {
  it("50,000 本薪：2026 就保＝勞保 45,800；2027 就保 50,600（勞保仍 45,800）", () => {
    expect(slip("2026-12", { baseSalary: 50000 }).insuredSalary).toMatchObject({ labor: 45800, employment: 45800 });
    const b = slip("2027-01", { baseSalary: 50000 });
    expect(b.insuredSalary).toMatchObject({ labor: 45800, employment: 50600 });
    expect(b.laborInsurance).toBe(1099 + 101); // 45,800×12%×20%＝1,099.2；50,600×1%×20%＝101.2
  });

  it("2027 申報勞保達上限 45,800：就保依投保基數（47,000 → 48,200）；算不出基數用 45,800", () => {
    expect(slip("2027-01", { baseSalary: 47000, laborInsuredSalary: 45800 }).insuredSalary?.employment).toBe(48200);
    expect(slip("2027-01", { method: "hourly", hourlyWage: 300, laborInsuredSalary: 45800 }).insuredSalary?.employment).toBe(45800);
    expect(slip("2027-01", { baseSalary: 60000, laborInsuredSalary: 43900 }).insuredSalary?.employment).toBe(43900);
  });

  it("不適用就業保險：只扣普通事故（42,000 → 966）", () => {
    const b = slip("2026-11", { baseSalary: 42000, employmentInsuranceExempt: true });
    expect(b.laborInsurance).toBe(966);
    expect(b.insuredSalary).toMatchObject({ labor: 42000, employment: 0, employmentPremium: 0 });
  });
});

describe("勞退與其他", () => {
  it("勞退分級表依月份：30,000 → 2026 年 30,300、2027 年 30,900", () => {
    const wage = (period: string, b: number) => resolvePensionWage({ baseSalary: b }, [], withStatutoryInsurance(withOldInsurance, period), period)?.wage;
    expect(wage("2026-12", 30000)).toBe(30300);
    expect(wage("2027-01", 30000)).toBe(30900);
  });

  it("自提基數＝勞保投保薪資時，用解析後的投保薪資", () => {
    const rules = parseRuleConfig({ ...base, pension: { selfContribBase: "labor_insured" } });
    expect(slip("2026-11", { baseSalary: 60000, pensionVoluntaryRate: 0.06 }, [], rules).pensionVoluntary).toBe(2748); // 45,800×6%
  });

  it("勞健保由公司負擔：實扣 0，仍留計算依據與公司負擔金額", () => {
    const b = slip("2026-11", { baseSalary: 42000, employerPaysInsurance: true });
    expect([b.laborInsurance, b.healthInsurance, b.insuranceBorneByEmployer]).toEqual([0, 0, 1701]);
    expect(b.insuredSalary?.labor).toBe(42000);
  });

  it("日薪制沒有本薪 → 算不出基數", () => {
    const r = resolveInsuredSalaries({ method: "by_attendance_days", dailyWage: 1500 }, 0, statutoryTwFor("2026-11")!);
    expect(r).toMatchObject({ base: null, laborSource: "missing", healthSource: "missing" });
  });
});
