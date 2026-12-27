import { describe, expect, it } from "vitest";
import {
  STATUTORY_OVERTIME_RULES,
  bonusSupplementaryPremium,
  computePayslip,
  nonFixedSalaryWithholding,
  parseRuleConfig,
  resolveInsuredSalaries,
  salaryWithholdingNoExemptionForm,
  statutoryTwFor,
  statutoryTwWarnings,
  withStatutoryInsurance,
  type AttendanceDay,
  type SalaryStructure,
} from "../index";

/**
 * 薪資結算正確性逐項驗證（2026-12-27，業主：「主要要確定系統結算的薪資是正確的」）。
 * 每個期望值都用官方倍率／級距／費率手算，不用引擎自己的公式自驗：
 *   • 本薪 48,000 → 基準時薪 48,000÷240＝200
 *   • 加班倍率（勞基法 §24/§36/§39）：平日 前2h×1.334、之後×1.666667；
 *     休息日 前2h×1.334、3–8h×1.666667、9h起×2.666667；
 *     例假／國定假日出勤加發一日（8h×1），超過 8h 前2h×1.334、之後×1.666667
 *     （例假系統預設與休息日算法取高者，見 payroll-engine 檔頭）
 *   • 請假扣薪：事假全扣、病假半薪（勞工請假規則 §4/§7）、特休不扣（勞基法 §38）
 *   • 勞保（2026）：投保薪資上限 45,800；普通事故 11.5%＋就保 1%，勞工自付 20%，各自四捨五入
 *   • 健保（2026）：投保金額 48,000→48,200 級；費率 5.17%、自付 30%，每人先四捨五入再乘口數，眷口上限 3
 *   • 勞退：月提繳工資 48,000→48,200 級，雇主提撥 6%（不扣實發）
 *   • 所得稅扣繳：未填免稅額申報表 5%、稅額 ≤2,000 免扣；非固定薪資達起扣標準（2026：90,501）扣 5%
 *   • 獎金入薪：全勤獎金、定額補貼、課稅補發（獎金）進應發 gross
 * ⚠️ 已知缺口（不在本檔假裝通過）：薪資單目前不代扣所得稅（扶養親屬名單只存查），
 * 查表扣繳需公司選定方式（稅額表／5%）後才啟用，見 tw-tax.ts 說明。
 */

const PERIOD = "2026-11";
const rules = withStatutoryInsurance(
  parseRuleConfig({
    attendance_bonus: { base: 2000, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
    overtime: { rules: STATUTORY_OVERTIME_RULES },
    night: { window: { from: "22:00", to: "06:00" }, multiplier: 0 },
    payroll: { method: "monthly", dailyRegularHours: 8 },
  }),
  PERIOD,
);

const day = (over: Partial<AttendanceDay>): AttendanceDay => ({
  date: "2026-11-02",
  workedMinutes: 480,
  lateMinutes: 0,
  overtimeMinutes: 0,
  nightMinutes: 0,
  dayType: "workday",
  ...over,
});

const salary: SalaryStructure = { method: "monthly", baseSalary: 48000, nhiDependents: 2 };
const slip = (days: AttendanceDay[] = [], over: Partial<SalaryStructure> = {}, allowances = 0, adjustments: Parameters<typeof computePayslip>[5] = []) =>
  computePayslip(days, { ...salary, ...over }, rules, 0, allowances, adjustments, { period: PERIOD });

describe("逐項驗證：本薪與基準時薪", () => {
  it("本薪 48,000 全額進本俸；基準時薪 200（÷240）", () => {
    const b = slip();
    expect(b.base).toBe(48000);
    expect(b.hourlyWage).toBe(200);
  });
});

describe("逐項驗證：加班費率（平日／休息日／例假／國定假日）", () => {
  it("平日加班 4h：2×200×1.334＋2×200×1.666667＝1,200.27", () => {
    const b = slip([day({ workedMinutes: 720, overtimeMinutes: 240 })]);
    expect(b.overtimePay).toBeCloseTo(1200.27, 2);
  });
  it("休息日出勤 10h：2×1.334＋6×1.666667＋2×2.666667（×200）＝3,600.27", () => {
    const b = slip([day({ dayType: "rest_day", workedMinutes: 600, overtimeMinutes: 600 })]);
    expect(b.overtimePay).toBeCloseTo(3600.27, 2);
  });
  it("例假出勤 8h：法定加發一日 1,600 與休息日算法 2,533.60 取高者（系統預設），並標需補假 1 天", () => {
    const b = slip([day({ dayType: "regular_leave", workedMinutes: 480, overtimeMinutes: 480, compDayOwed: 1 })]);
    expect(b.overtimePay).toBeCloseTo(2533.6, 2);
    expect(b.compDaysOwed).toBe(1);
  });
  it("國定假日出勤 10h：8×200×1＋2×200×1.334＝2,133.60（做 1 給 8）", () => {
    const b = slip([day({ dayType: "fixed_holiday", workedMinutes: 600, overtimeMinutes: 600 })]);
    expect(b.overtimePay).toBeCloseTo(2133.6, 2);
  });
  it("國定假日只做 1h 也給 8h：8×200＝1,600", () => {
    const b = slip([day({ dayType: "fixed_holiday", workedMinutes: 60, overtimeMinutes: 480 })]);
    expect(b.overtimePay).toBeCloseTo(1600, 2);
  });
});

describe("逐項驗證：請假扣薪（事假／病假半薪／特休）", () => {
  it("事假 8h 全扣：8×200＝1,600", () => {
    const b = slip([day({ workedMinutes: 0, leaves: [{ code: "personal", minutes: 480, deductRate: 1 }] })]);
    expect(b.leaveDeduction).toBe(1600);
  });
  it("病假 8h 半薪：8×200×0.5＝800", () => {
    const b = slip([day({ workedMinutes: 0, leaves: [{ code: "sick", minutes: 480, deductRate: 0.5 }] })]);
    expect(b.leaveDeduction).toBe(800);
  });
  it("特休 8h 不扣薪：扣款 0、本薪照給", () => {
    const b = slip([day({ workedMinutes: 0, leaves: [{ code: "annual", minutes: 480, deductRate: 0 }] })]);
    expect(b.leaveDeduction).toBe(0);
    expect(b.base).toBe(48000);
  });
});

describe("逐項驗證：勞保投保薪資級距對應本薪（上下限）", () => {
  const version = statutoryTwFor(PERIOD)!;
  it("本薪 48,000：勞保取上限 45,800、健保取 48,200、就保同勞保 45,800", () => {
    const ins = resolveInsuredSalaries({ baseSalary: 48000 }, 0, version);
    expect([ins.labor, ins.health, ins.employment]).toEqual([45800, 48200, 45800]);
  });
  it("本薪 30,000：勞健保都取 30,300 級（向上取級距）", () => {
    const ins = resolveInsuredSalaries({ baseSalary: 30000 }, 0, version);
    expect([ins.labor, ins.health]).toEqual([30300, 30300]);
  });
  it("本薪低於最低工資（月薪制全時）：勞健保不得低於第 1 級 29,500", () => {
    const ins = resolveInsuredSalaries({ baseSalary: 29500 }, 0, version);
    expect([ins.labor, ins.health]).toEqual([29500, 29500]);
  });
  it("勞保自付：普通事故 45,800×11.5%×20%＝1,053（1,053.4 取整）＋就保 45,800×1%×20%＝92（91.6 取整）＝1,145", () => {
    expect(slip().laborInsurance).toBe(1145);
  });
});

describe("逐項驗證：健保含眷屬（5.17% 自付 30%、眷口上限 3）", () => {
  it("48,200 級每人 748（48,200×5.17%×30%＝747.642 取整）；本人＋2 口＝2,244", () => {
    expect(slip([], { nhiDependents: 0 }).healthInsurance).toBe(748);
    expect(slip([], { nhiDependents: 2 }).healthInsurance).toBe(2244);
  });
  it("眷屬 5 口仍只計 3 口：748×4＝2,992（第 4 口起免繳）", () => {
    expect(slip([], { nhiDependents: 5 }).healthInsurance).toBe(2992);
  });
  it("2027 年健保費率待公告：警告有標示、暫用 5.17%", () => {
    expect(statutoryTwWarnings("2027-01").join()).toContain("健保費率");
    expect(statutoryTwFor("2027-01")!.health.rate).toBe(0.0517);
    expect(statutoryTwFor("2027-01")!.pending.length).toBeGreaterThan(0);
  });
});

describe("逐項驗證：勞退 6%", () => {
  it("月提繳工資 48,200 級；雇主提撥 6%＝2,892，不從實發扣除", () => {
    const b = slip();
    expect(b.pensionWage).toBe(48200);
    expect(b.employerPension).toBe(2892);
    expect(b.employerPensionRate).toBe(0.06);
  });
  it("勞工自提 2% 同基數：48,200×2%＝964 進應扣", () => {
    const b = slip([], { pensionVoluntaryRate: 0.02 });
    expect(b.pensionVoluntary).toBe(964);
  });
});

describe("逐項驗證：所得稅扣繳（官方門檻）", () => {
  it("未填免稅額申報表：全月 40,000 免扣（稅額 2,000 不超過門檻）；48,000 扣 5%＝2,400", () => {
    expect(salaryWithholdingNoExemptionForm(40000)).toBe(0);
    expect(salaryWithholdingNoExemptionForm(48000)).toBe(2400);
  });
  it("非固定薪資（獎金）：2026 起扣標準 90,501，未達免扣、達標準全額 5%", () => {
    expect(nonFixedSalaryWithholding(90500, 90501)).toBe(0);
    expect(nonFixedSalaryWithholding(90501, 90501)).toBe(4525);
    expect(nonFixedSalaryWithholding(100000, 90501)).toBe(5000);
  });
  it("高額獎金二代健保補充保費：累計超過投保金額 4 倍的部分 ×2.11%", () => {
    // 投保 48,200×4＝192,800；之前累計 150,000、本次 100,000 → 超過 57,200×2.11%＝1,206.92→1,207
    expect(bonusSupplementaryPremium(48200, 150000, 100000)).toBe(1207);
  });
});

describe("逐項驗證：獎金入薪與整月對帳", () => {
  it("全勤獎金 2,000、定額補貼 3,000、課稅獎金補發 10,000 都進應發 gross", () => {
    const b = slip([], {}, 3000, [{ label: "季獎金", amount: 10000, taxable: true }]);
    expect(b.attendanceBonus).toBe(2000);
    expect(b.allowances).toBe(3000);
    expect(b.gross).toBe(48000 + 2000 + 3000 + 10000);
  });
  it("整月組合：應發−應扣＝實發，逐項明細加總對得上", () => {
    const b = slip(
      [
        day({ date: "2026-11-02", workedMinutes: 720, overtimeMinutes: 240 }), // 平日加班 4h
        day({ date: "2026-11-03", workedMinutes: 0, leaves: [{ code: "sick", minutes: 480, deductRate: 0.5 }] }),
      ],
      { pensionVoluntaryRate: 0.02 },
      3000,
      [{ label: "季獎金", amount: 10000, taxable: true }],
    );
    // 應發＝48,000＋加班 1,200.27＋全勤 2,000＋補貼 3,000＋獎金 10,000
    expect(b.gross).toBeCloseTo(64200.27, 2);
    // 應扣＝勞保 1,145＋健保（本人＋2 口）2,244＋病假扣 800＋自提 964
    expect(b.totalDeductions).toBe(1145 + 2244 + 800 + 964);
    expect(b.net).toBeCloseTo(b.gross - b.totalDeductions, 2);
    const linesSum = b.lines.reduce((acc, l) => acc + l.amount, 0);
    expect(linesSum).toBeCloseTo(b.net, 2);
  });
});
