import { describe, expect, it } from "vitest";
import {
  STATUTORY_TW,
  computePayslip,
  employeePremiums,
  insuranceCoverageFor,
  parseRuleConfig,
  pensionDaysFor,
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

  it("調薪中跨年：當月本薪 30,900 已達最低工資 → 留空或申報 29,500 都用 30,900、扣 804", () => {
    const raise = { baseSalary: 30900, salaryRaise: { prevBase: 29500, since: "2027-01" } };
    for (const labor of [undefined, 29500]) {
      const b = slip("2027-01", { ...raise, laborInsuredSalary: labor });
      expect([b.insuredSalary?.labor, b.laborInsurance]).toEqual([30900, 804]);
    }
    expect(slip("2027-01", { baseSalary: 30900, salaryRaise: { prevBase: 28590, since: "2027-01" } }).insuredSalary?.labor).toBe(30900);
  });

  it("本薪加計入投保的津貼才達最低工資：也不得低於第 1 級；不計入投保的津貼不算", () => {
    const allowance = (insurable: boolean): FixedAllowanceInput[] => [{ name: "職務津貼", amount: 2000, taxType: "taxable", insurable }];
    const salary = { baseSalary: 29000, laborInsuredSalary: 28590 };
    expect(slip("2027-01", salary, allowance(true)).insuredSalary?.labor).toBe(30900);
    expect(slip("2027-01", salary, allowance(false)).insuredSalary?.labor).toBe(28590);
    // 調薪中＋津貼：調薪前本薪＋津貼仍不到第 1 級，留空也套地板。
    const raising = { baseSalary: 29000, salaryRaise: { prevBase: 27000, since: "2027-01" } };
    expect(slip("2027-01", raising, allowance(true)).insuredSalary).toMatchObject({ base: 29000, labor: 30900 });
  });

  it("負數不是「不投保」：不扣並標記要修正", () => {
    const b = slip("2026-11", { baseSalary: 42000, laborInsuredSalary: -1, healthInsuredSalary: 42000 });
    expect(b.insuredSalary).toMatchObject({ labor: 0, employment: 0, laborSource: "invalid", healthSource: "declared" });
    expect([b.laborInsurance, b.healthInsurance, b.insuredSalaryMissing]).toEqual([0, 651, true]);
  });
});

describe("月中到職、離職", () => {
  it.each([
    // 月份、加保日、退保日、勞保計費日數、健保是否繳
    ["2026-11", null, null, 30, true],
    ["2026-11", "2020-01-01", null, 30, true],
    ["2026-11", "2026-11-01", null, 30, true],
    ["2026-02", "2026-02-01", null, 30, true],
    ["2026-12", "2026-12-01", null, 30, true],
    ["2026-11", "2026-11-16", null, 15, true],
    ["2026-12", "2026-12-16", null, 15, true],
    ["2026-12", "2026-12-30", null, 1, true],
    ["2026-12", "2026-12-31", null, 1, true],
    ["2026-02", "2026-02-28", null, 3, true],
    ["2028-02", "2028-02-29", null, 2, true],
    ["2026-11", null, "2026-11-15", 15, false],
    ["2026-11", null, "2026-11-30", 30, true],
    ["2026-12", null, "2026-12-30", 30, false],
    ["2026-12", null, "2026-12-31", 30, true],
    ["2026-02", null, "2026-02-28", 28, true],
    ["2028-02", null, "2028-02-28", 28, false],
    ["2028-02", null, "2028-02-29", 29, true],
    ["2026-01", "2026-01-02", "2026-01-30", 29, false],
    ["2026-02", "2026-02-08", "2026-02-27", 20, false],
    ["2026-12", "2026-12-31", "2026-12-31", 1, true],
    ["2026-11", "2026-11-10", "2026-12-05", 21, true],
    ["2026-11", null, "2026-10-31", 0, false],
    ["2026-11", "2026-12-01", null, 0, false],
  ])("%s 加保 %s 退保 %s → 勞保 %i 日、健保 %s", (period, from, to, laborDays, healthCharged) => {
    expect(insuranceCoverageFor(period, { from, to })).toEqual({ laborDays, healthCharged });
  });

  it("金額與勞保局分擔表的日數列一致（2026 年 29,500 級）", () => {
    const v = statutoryTwFor("2026-11")!;
    const insured = resolveInsuredSalaries({ baseSalary: 29500 }, 0, v);
    const labor = (laborDays: number) => employeePremiums(insured, v, 0, { laborDays, healthCharged: true }).labor;
    expect([1, 2, 5, 15, 28, 29, 30].map(labor)).toEqual([25, 49, 123, 369, 688, 713, 738]);
  });

  it("薪資單：明細標計費日數、本薪不受影響；離職當月免健保；已離職的人都不扣也不算缺資料", () => {
    const hired = slip("2026-11", { baseSalary: 42000, insuredPeriod: { from: "2026-11-16" } });
    expect([hired.base, hired.laborInsurance, hired.healthInsurance]).toEqual([42000, 525, 651]);
    expect(hired.lines.map((l) => l.label)).toContain("勞保費(計費 15 日)");
    expect(hired.insuredSalary).toMatchObject({ laborDays: 15, healthCharged: true });
    const left = slip("2026-11", { baseSalary: 42000, nhiDependents: 2, insuredPeriod: { to: "2026-11-20" } });
    expect([left.laborInsurance, left.healthInsurance]).toEqual([700, 0]);
    for (const insuredPeriod of [{ to: "2026-10-31" }, { ended: true }]) {
      const gone = slip("2026-11", { method: "hourly", hourlyWage: 200, insuredPeriod });
      expect([gone.laborInsurance, gone.healthInsurance, gone.insuredSalaryMissing]).toEqual([0, 0, undefined]);
    }
    expect(slip("2026-11", { baseSalary: 42000 }).lines.map((l) => l.label)).toContain("勞保費");
  });
});

describe("勞退提繳日數", () => {
  it.each([
    ["沒有日期", "2026-11", {}, 30],
    ["2/25 到職（勞保局例）", "2026-02", { from: "2026-02-25" }, 6],
    ["2/28 到職（勞保局例）", "2026-02", { from: "2026-02-28" }, 3],
    ["31 日到職", "2026-12", { from: "2026-12-31" }, 1],
    ["1 日到職", "2026-11", { from: "2026-11-01" }, 30],
    ["月中離職", "2026-11", { to: "2026-11-10" }, 10],
    ["大月 30 日離職", "2026-12", { to: "2026-12-30" }, 30],
    ["31 日離職", "2026-12", { to: "2026-12-31" }, 30],
    ["平年 2/28 離職＝30（勞保局例；勞保是 28）", "2026-02", { to: "2026-02-28" }, 30],
    ["閏年 2/28 離職＝28（勞保局例）", "2028-02", { to: "2028-02-28" }, 28],
    ["閏年 2/29 離職＝30", "2028-02", { to: "2028-02-29" }, 30],
    ["同月到離職", "2026-11", { from: "2026-11-05", to: "2026-11-14" }, 10],
    ["離職後的月份", "2026-11", { to: "2026-10-31" }, 0],
    ["還沒到職", "2026-11", { from: "2026-12-01" }, 0],
    ["停用沒有離職日", "2026-11", { ended: true }, 0],
  ])("%s", (_name, period, insured, days) => {
    expect(pensionDaysFor(period, insured)).toBe(days);
  });

  it("勞保局例：2/25 到職、36,300、6% → 436；自提 2% → 145", () => {
    const b = slip("2026-02", { baseSalary: 36300, pensionWage: 36300, pensionVoluntaryRate: 0.02, insuredPeriod: { from: "2026-02-25" } });
    expect(b).toMatchObject({ employerPension: 436, pensionVoluntary: 145, pensionDays: 6, pensionWage: 36300 });
    expect(b.lines.map((l) => l.label)).toContain("勞工自願提繳退休金(提繳 6 日)");
  });

  it("離職後的月份：不提也不扣，不當成缺月提繳工資", () => {
    const b = slip("2026-11", { baseSalary: 42000, pensionVoluntaryRate: 0.06, insuredPeriod: { to: "2026-10-31" } });
    expect(b.pensionVoluntary).toBe(0);
    expect(b.employerPension ?? 0).toBe(0);
    expect(b.pensionWageMissing).toBeUndefined();
  });

  it("整月在職（到職日、離職日都在月外或月底）→ 結果與沒有日期完全相同", () => {
    const s = { baseSalary: 42000, pensionVoluntaryRate: 0.06 };
    const plain = slip("2026-11", s);
    expect(plain.pensionDays).toBeUndefined();
    for (const insuredPeriod of [{ from: "2020-01-01" }, { from: "2026-11-01", to: "2026-11-30" }, { to: "2027-01-05" }]) {
      expect(slip("2026-11", { ...s, insuredPeriod })).toEqual(plain);
    }
  });

  it("2025-12 以前不按日", () => {
    const s = { baseSalary: 42000, pensionVoluntaryRate: 0.06 };
    expect(slip("2025-11", { ...s, insuredPeriod: { from: "2025-11-16" } })).toEqual(slip("2025-11", s));
  });

  it("日薪制月中到職：日薪 × 30 對級距、按日計，不受當月出勤天數影響", () => {
    const day = (n: number) => ({ date: `2026-11-${n}`, dayType: "workday" as const, workedMinutes: 480, lateMinutes: 0, earlyLeaveMinutes: 0, overtimeMinutes: 0, nightMinutes: 0 });
    const b = computePayslip([16, 17, 18, 19, 20, 23, 24, 25, 26, 27].map(day) as never, { method: "by_attendance_days", dailyWage: 1500, hourlyWage: 187.5, insuredPeriod: { from: "2026-11-16" } }, withStatutoryInsurance(base, "2026-11"), 0, 0, [], { period: "2026-11" });
    // 日薪 1,500 × 30 ＝ 45,000 → 級距 45,800；45,800 × 6% × 15/30 ＝ 1,374
    expect(b).toMatchObject({ base: 15000, pensionWage: 45800, pensionDays: 15, employerPension: 1374 });
    const late = computePayslip([30, 31].map((n) => ({ ...day(n), date: `2026-12-${n}` })) as never, { method: "by_attendance_days", dailyWage: 1500, hourlyWage: 187.5, insuredPeriod: { from: "2026-12-30" } }, withStatutoryInsurance(base, "2026-12"), 0, 0, [], { period: "2026-12" });
    expect(late).toMatchObject({ pensionWage: 45800, pensionDays: 1, employerPension: 92 });
  });

  it("時薪制月中到職：依約定週時數換算整月", () => {
    const day = (n: number) => ({ date: `2026-11-${n}`, dayType: "workday" as const, workedMinutes: 480, lateMinutes: 0, earlyLeaveMinutes: 0, overtimeMinutes: 0, nightMinutes: 0 });
    const b = computePayslip([26, 27].map(day) as never, { method: "hourly", hourlyWage: 200, agreedHoursPerWeek: 20, insuredPeriod: { from: "2026-11-26" } }, withStatutoryInsurance(base, "2026-11"), 0, 0, [], { period: "2026-11" });
    // 200 × 20 × 52 ÷ 12 ＝ 17,333 → 級距 17,880；× 6% × 5/30 ＝ 178.8
    expect(b).toMatchObject({ pensionWage: 17880, pensionDays: 5, employerPension: 179 });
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
