import { describe, it, expect } from "vitest";
import { parseRuleConfig } from "../rules-schema";
import { computePayslip } from "../payroll-engine";
import { applyOvertimePipeline } from "../worktime-engine";
import type { AttendanceDay, RuleConfig, SalaryStructure } from "../index";

/**
 * 時薪制給薪假工資（2026-12-11 法定假別）：時薪制本俸只付實際工時，給薪假（婚喪、公假、特休…）要另外加發
 * 請假分鐘 ÷ 60 × 時薪 × (1 − deductRate)；病假半薪加一半；事假不給薪加 0。月薪制不變（照舊扣款）。
 */

const rules: RuleConfig = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: { rules: [{ when: "weekday_ot", multiplier: 1.334 }] },
  night: { window: { from: "00:00", to: "00:00" }, multiplier: 2 },
  payroll: { method: "hourly", dailyRegularHours: 8 },
});

const hourly: SalaryStructure = { method: "hourly", hourlyWage: 200, laborInsuredSalary: 0, healthInsuredSalary: 0 };

const day = (date: string, workedMinutes: number, leaves: AttendanceDay["leaves"] = []): AttendanceDay => ({
  date,
  workedMinutes,
  lateMinutes: 0,
  overtimeMinutes: 0,
  nightMinutes: 0,
  dayType: "workday",
  leaves,
});

describe("時薪制給薪假工資", () => {
  it("婚假（0）全額、病假（0.5）一半、事假（1）不加；都不扣款", () => {
    const days = [
      day("2026-12-01", 480),
      day("2026-12-02", 0, [{ code: "marriage", minutes: 480, deductRate: 0 }]),
      day("2026-12-03", 0, [{ code: "sick", minutes: 480, deductRate: 0.5 }]),
      day("2026-12-04", 0, [{ code: "personal", minutes: 480, deductRate: 1 }]),
    ];
    const slip = computePayslip(days, hourly, rules);
    expect(slip.regularPay).toBe(1600);
    expect(slip.hourlyLeavePay).toBe(1600 + 800);
    expect(slip.leaveDeduction).toBe(0);
    expect(slip.gross).toBe(1600 + 2400);
    expect(slip.lines.find((l) => l.label === "給薪假工資(marriage)")?.amount).toBe(1600);
    expect(slip.lines.find((l) => l.label === "給薪假工資(sick)")?.amount).toBe(800);
    expect(slip.lines.some((l) => l.label === "給薪假工資(personal)")).toBe(false);
    expect(Math.round(slip.lines.reduce((a, l) => a + l.amount, 0) * 100) / 100).toBe(slip.gross);
  });

  it("monthlyOnly（無薪特殊假日）不加發", () => {
    const slip = computePayslip([day("2026-12-01", 0, [{ code: "typhoon", minutes: 480, deductRate: 1, monthlyOnly: true }])], hourly, rules);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.gross).toBe(0);
  });

  it("沒有請假 → 不帶 hourlyLeavePay（輸出與改版前相同）", () => {
    const slip = computePayslip([day("2026-12-01", 480)], hourly, rules);
    expect("hourlyLeavePay" in slip).toBe(false);
  });

  it("月薪制不加發，照舊扣款", () => {
    const monthly: SalaryStructure = { method: "monthly", baseSalary: 48000, laborInsuredSalary: 0, healthInsuredSalary: 0 };
    const mRules = parseRuleConfig({ ...rules, payroll: { ...rules.payroll, method: "monthly" } });
    const slip = computePayslip([day("2026-12-02", 0, [{ code: "sick", minutes: 480, deductRate: 0.5 }])], monthly, mRules);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.leaveDeduction).toBe(800);
  });
});

describe("時薪制給薪假：不重複給付（2026-12-11 驗收）", () => {
  it("特休日整天出勤（ptoWork，無國定假日規則、出勤只以本俸 1 倍計）→ 補到 2 日薪，不是 3 日薪", () => {
    const d = { ...day("2026-12-03", 480, [{ code: "annual", minutes: 480, deductRate: 0 }]), ptoWork: true };
    const slip = computePayslip([d], hourly, rules);
    expect(slip.regularPay).toBe(1600);
    expect(slip.hourlyLeavePay).toBe(1600);
    expect(slip.gross).toBe(3200);
  });

  it("請假與出勤重疊：只付 應到 − 正常工時 的部分", () => {
    const slip = computePayslip([day("2026-12-04", 240, [{ code: "marriage", minutes: 480, deductRate: 0 }])], hourly, rules);
    expect(slip.regularPay).toBe(800);
    expect(slip.hourlyLeavePay).toBe(800);
  });

  it("同一天多筆假超過應到：扣薪比例低的先付", () => {
    const slip = computePayslip(
      [day("2026-12-05", 0, [{ code: "sick", minutes: 480, deductRate: 0.5 }, { code: "marriage", minutes: 240, deductRate: 0 }])],
      hourly,
      rules,
    );
    // 婚假 4h 全薪 800 ＋ 病假剩 4h 半薪 400
    expect(slip.hourlyLeavePay).toBe(1200);
  });

  it("假別不明（unknownType）當不給薪並列在 unknownLeaveCodes", () => {
    const slip = computePayslip([day("2026-12-07", 0, [{ code: "unspecified", minutes: 480, deductRate: 0, unknownType: true }])], hourly, rules);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.unknownLeaveCodes).toEqual(["unspecified"]);
  });

  it("約定週工時 20 小時：每日上限 4 小時", () => {
    const slip = computePayslip([day("2026-12-02", 0, [{ code: "marriage", minutes: 480, deductRate: 0 }])], { ...hourly, agreedHoursPerWeek: 20 }, rules);
    expect(slip.hourlyLeavePay).toBe(800);
  });
});

describe("P7 時薪制勞退基數含給薪假工資（2026-12-11 驗收）", () => {
  it("上班 10 天＋喪假 8 天 與 上班 18 天 的勞退基數相同", () => {
    const pRules = parseRuleConfig({ ...rules, pension: { employerRate: 0.06 } });
    const dates = Array.from({ length: 18 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`);
    const worked = dates.map((d) => day(d, 480));
    const mixed = dates.map((d, i) => (i < 10 ? day(d, 480) : day(d, 0, [{ code: "bereavement_8", minutes: 480, deductRate: 0 }])));
    const a = computePayslip(worked, hourly, pRules, 0, 0, [], { period: "2026-12" });
    const b = computePayslip(mixed, hourly, pRules, 0, 0, [], { period: "2026-12" });
    expect(b.gross).toBe(a.gross);
    expect(a.pensionWage).toBeGreaterThan(0);
    expect(b.pensionWage).toBe(a.pensionWage);
    expect(b.employerPension).toBe(a.employerPension);
  });
});

/**
 * 特休日出勤少付修正（2026-12-15）：6e3f633 把 ptoWork 整天跳過，只做 4 小時時只拿 4h × 2 = 1 日薪，
 * 等於出勤的 4 小時白做。勞基法 §39：至少「特休日工資＋出勤時數工資」。
 * 時薪 200、應到 8h（特休日工資 1,600）；國定假日規則 ×1、做 1 給 8（常見「加發一日」設定），
 * 時薪制國定假日法定 = 實際時數 × 2（8h 內），與改版前算法（8h 保底 × 1）取高者。
 *
 *   出勤   修正前 gross   修正後 gross   組成
 *   0 分         0          1,600        特休 8h 1,600（修正前整天跳過，連特休日工資都沒付）
 *   240 分   1,600          2,400        出勤 4h×2 1,600 ＋ 補特休 4h 800
 *   480 分   3,200          3,200        出勤 8h×2 3,200（維持 2 日薪，不變 3 日薪）
 *   600 分   3,733.6        3,734        8h×2 3,200 ＋ 2h×1.334 533.6 = 3,733.6,加班費進位到元
 */
describe("時薪制特休日出勤（ptoWork）：特休日工資＋出勤工資（2026-12-15 修正少付）", () => {
  const ptoRules: RuleConfig = parseRuleConfig({
    ...rules,
    overtime: {
      rules: [
        { when: "weekday_ot", multiplier: 1.334 },
        { when: "fixed_holiday", multiplier: 1, minChargeHours: 8 },
      ],
    },
  });
  const ptoDay = (worked: number, r: RuleConfig = ptoRules): AttendanceDay => ({
    ...day("2026-12-03", worked, [{ code: "annual", minutes: 480, deductRate: 0 }]),
    overtimeMinutes: applyOvertimePipeline(worked, r, "workday", undefined, { ptoWork: true }),
    ptoWork: true,
  });

  it.each([
    // [出勤分鐘, 加班費, 給薪假工資, gross]
    [0, 0, 1600, 1600],
    [240, 1600, 800, 2400],
    [480, 3200, 0, 3200],
    [600, 3734, 0, 3734], // ceil(3200 + 533.6)
  ])("出勤 %i 分：加班費 %i、補特休 %i、合計 %i", (worked, ot, leave, gross) => {
    const slip = computePayslip([ptoDay(worked)], hourly, ptoRules);
    expect(slip.regularPay).toBe(0);
    expect(slip.overtimePay).toBe(ot);
    expect(slip.hourlyLeavePay ?? 0).toBe(leave);
    expect(slip.gross).toBe(gross);
    // §39 下限：特休日工資 1,600 ＋ 出勤時數 × 200
    expect(slip.gross).toBeGreaterThanOrEqual(1600 + (worked / 60) * 200 - 0.5);
    expect(Math.round(slip.lines.reduce((a, l) => a + l.amount, 0) * 100) / 100).toBe(slip.gross);
  });

  it("出勤 240 分：明細列「給薪假工資(annual)」800", () => {
    const slip = computePayslip([ptoDay(240)], hourly, ptoRules);
    expect(slip.lines.find((l) => l.label === "給薪假工資(annual)")?.amount).toBe(800);
  });

  it("不重複計：國定假日設定 ×2 做 1 給 8（改版前算法 4h 已付 8h×2 = 3,200）→ 不再補特休", () => {
    const r = parseRuleConfig({
      ...rules,
      overtime: { rules: [{ when: "weekday_ot", multiplier: 1.334 }, { when: "fixed_holiday", multiplier: 2, minChargeHours: 8 }] },
    });
    const slip = computePayslip([ptoDay(240, r)], hourly, r);
    expect(slip.overtimePay).toBe(3200);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.gross).toBe(3200);
  });

  it("不重複計：半天特休（240 分）＋出勤 240 分 → ×2 已含那 4h 特休，不再補", () => {
    const d: AttendanceDay = { ...ptoDay(240), leaves: [{ code: "annual", minutes: 240, deductRate: 0 }] };
    const slip = computePayslip([d], hourly, ptoRules);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.gross).toBe(1600);
  });

  // 2026-12-15 驗收：補付改成「補到 §39 下限」——取整捨掉的分鐘、rule 模式 ×1 都不可低於下限。
  const legalFloor = (worked: number) => Math.round((1600 + (worked / 60) * 200) * 100) / 100;
  it.each([
    // [說明, 出勤分鐘, 取整單位, 預期 gross]
    ["取整 30 分、出勤 4h20m（20 分被捨掉）", 260, 30, 2466.67],
    ["取整 30 分、出勤 5h20m", 320, 30, 2666.67],
    ["取整 30 分、出勤 20 分（未達最低分鐘，加班 0）", 20, 30, 1666.67],
    ["取整 1 分、出勤 20 分", 20, 1, 1666.67],
    ["取整 1 分、出勤 10 分", 10, 1, 1633.33],
  ])("%s → gross %d（= 特休日工資 1,600 ＋ 出勤工資）", (_label, worked, unit, gross) => {
    const r = parseRuleConfig({ ...ptoRules, overtime: { ...ptoRules.overtime, rounding: { unitMinutes: unit, mode: "floor", minimumMinutes: unit } } });
    const slip = computePayslip([ptoDay(worked, r)], hourly, r);
    expect(slip.gross).toBe(gross);
    expect(slip.gross).toBe(legalFloor(worked));
    expect(Math.round(slip.lines.reduce((a, l) => a + l.amount, 0) * 100) / 100).toBe(slip.gross);
  });

  it.each([
    [480, 3200],
    [300, 2600],
  ])("holidayPricing='rule'（×1、做 1 給 8）出勤 %i 分 → 至少 %i", (worked, min) => {
    const r = parseRuleConfig({ ...ptoRules, overtime: { ...ptoRules.overtime, holidayPricing: "rule" } });
    const slip = computePayslip([ptoDay(worked, r)], hourly, r);
    expect(slip.overtimePay).toBe(1600);
    expect(slip.gross).toBeGreaterThanOrEqual(min);
    expect(slip.gross).toBe(min);
  });

  it("補付依假別特休工資比例分到明細列（特休 4h ＋ 婚假 4h，出勤 240 分補 800）", () => {
    const d: AttendanceDay = {
      ...ptoDay(240),
      leaves: [
        { code: "annual", minutes: 240, deductRate: 0 },
        { code: "marriage", minutes: 240, deductRate: 0 },
      ],
    };
    const slip = computePayslip([d], hourly, ptoRules);
    expect(slip.hourlyLeavePay).toBe(800);
    expect(slip.lines.find((l) => l.label === "給薪假工資(annual)")?.amount).toBe(400);
    expect(slip.lines.find((l) => l.label === "給薪假工資(marriage)")?.amount).toBe(400);
  });

  it("約定週工時 20 小時：「整天」特休 = 4h（800）", () => {
    const part = { ...hourly, agreedHoursPerWeek: 20 };
    // 沒出勤 → 只補 4h 特休 800（不是 8h 1,600）
    expect(computePayslip([ptoDay(0)], part, ptoRules).gross).toBe(800);
    // 出勤 2h：下限 800 ＋ 400 = 1,200；改版前算法 (做 1 給 8 × 1) 已付 1,600 ≥ 下限 → 不再補
    const slip = computePayslip([ptoDay(120)], part, ptoRules);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.gross).toBe(1600);
  });

  // 2026-12-15 第四次驗收：特休出勤日一律付現金、不轉補休（§39 特休日出勤給工資；§32-1 補休只適用延長工時與休息日）。
  const compRules = parseRuleConfig({
    ...ptoRules,
    overtime: { rules: [{ when: "weekday_ot", multiplier: 1.334 }, { when: "fixed_holiday", multiplier: 1, minChargeHours: 8, compTime: true }] },
  });
  it("國定假日規則設 compTime：特休出勤日照樣付現 3,200、補休 0", () => {
    const slip = computePayslip([ptoDay(480, compRules)], hourly, compRules);
    expect(slip.compTimeMinutes).toBe(0);
    expect(slip.overtimePay).toBe(3200);
    expect(slip.gross).toBe(3200);
  });

  it("當天 compTimeMinutes（申請補休 480）：特休出勤日忽略，付現 3,200、補休 0", () => {
    const slip = computePayslip([{ ...ptoDay(480), compTimeMinutes: 480 }], hourly, ptoRules);
    expect(slip.compTimeMinutes).toBe(0);
    expect(slip.gross).toBe(3200);
  });

  it("部分申請補休（出勤 240、補休 120）：一樣付現 2,400、補休 0", () => {
    const slip = computePayslip([{ ...ptoDay(240), compTimeMinutes: 120 }], hourly, ptoRules);
    expect(slip.compTimeMinutes).toBe(0);
    expect(slip.gross).toBe(2400);
  });

  // 驗收情境 A／B：補休 0；「有切超額」薪資單 ＋ 另計（不切 − 有切 的加班費＋夜間加給）＝「不切超額」薪資單。
  const capPair = (worked: number, comp: number, beyond: number, r: RuleConfig) => {
    const full = applyOvertimePipeline(worked, r, "workday", undefined, { ptoWork: true });
    const capped: AttendanceDay = { ...ptoDay(worked, r), compTimeMinutes: comp, overtimeMinutes: full - beyond, ...(beyond ? { overtimeBeyondCapMinutes: beyond } : {}) };
    const uncapped: AttendanceDay = { ...ptoDay(worked, r), compTimeMinutes: comp, overtimeMinutes: full };
    const a = computePayslip([capped], hourly, r);
    const b = computePayslip([uncapped], hourly, r);
    const separate = Math.round((b.overtimePay + b.nightPay - (a.overtimePay + a.nightPay)) * 100) / 100;
    return { a, b, separate };
  };
  it.each([
    ["A：出勤 540、申請補休 480、超額 60（國定假日 ×1 做 1 給 8）", 540, 480, 60, "x1"],
    ["A：同上，國定假日規則 compTime", 540, 480, 60, "comp"],
    ["A：同上，沒設國定假日規則", 540, 480, 60, "none"],
    ["B：出勤 550、申請補休 550", 550, 550, 0, "x1"],
    ["B：出勤 550、申請補休 550、超額 60", 550, 550, 60, "x1"],
    ["B：出勤 20、申請補休 20", 20, 20, 0, "x1"],
  ])("%s → 補休 0、有切＋另計＝不切", (_l, worked, comp, beyond, kind) => {
    const r = kind === "comp" ? compRules : kind === "none" ? rules : ptoRules;
    const { a, b, separate } = capPair(worked, comp, beyond, r);
    expect(a.compTimeMinutes).toBe(0);
    expect(b.compTimeMinutes).toBe(0);
    expect(Math.round((a.gross + separate) * 100) / 100).toBe(b.gross);
    expect(a.hourlyLeavePay ?? 0).toBe(b.hourlyLeavePay ?? 0);
    // §39 下限：特休日工資 1,600 ＋ 出勤工資
    expect(b.gross).toBeGreaterThanOrEqual(Math.round((1600 + (worked / 60) * 200) * 100) / 100 - 0.01);
  });

  it("差額超過整天特休工資時拆兩列：沒設國定假日規則、出勤 480 分（整段算加班卻無規則可付）", () => {
    // 加班 480 分但沒有 fixed_holiday 規則 → 加班費 0、本俸 0；下限 1,600 ＋ 1,600 = 3,200
    // → 「給薪假工資(annual)」1,600（≤ 整天特休工資）＋「特休日出勤補足」1,600
    const slip = computePayslip([ptoDay(480, rules)], hourly, rules);
    expect(slip.overtimePay).toBe(0);
    expect(slip.regularPay).toBe(0);
    expect(slip.lines.find((l) => l.label === "給薪假工資(annual)")?.amount).toBe(1600);
    expect(slip.lines.find((l) => l.label === "特休日出勤補足")?.amount).toBe(1600);
    expect(slip.hourlyLeavePay).toBe(3200);
    expect(slip.ptoWorkTopUp).toBe(1600);
    expect(slip.gross).toBe(3200);
  });

  it("差額沒超過整天特休工資時只有一列，不出現「特休日出勤補足」", () => {
    const slip = computePayslip([ptoDay(240)], hourly, ptoRules);
    expect(slip.lines.some((l) => l.label === "特休日出勤補足")).toBe(false);
    expect("ptoWorkTopUp" in slip).toBe(false);
  });

  it("沒設國定假日規則（另計表 0 元）：出勤 600、超額另計 120 → 超額分鐘仍算進下限，不低於 3,600", () => {
    const d: AttendanceDay = { ...ptoDay(600, rules), overtimeMinutes: 480, overtimeBeyondCapMinutes: 120 };
    const slip = computePayslip([d], hourly, rules);
    expect(slip.gross).toBeGreaterThanOrEqual(3600);
    expect(slip.gross).toBe(3600);
  });

  it("國定假日規則 compTime：出勤 600、超額另計 120 → 特休出勤日不轉補休，付現 3,200（另計 533.6 另付）", () => {
    const d: AttendanceDay = { ...ptoDay(600, compRules), overtimeMinutes: 480, overtimeBeyondCapMinutes: 120 };
    const slip = computePayslip([d], hourly, compRules);
    expect(slip.compTimeMinutes).toBe(0);
    expect(slip.gross).toBe(3200);
  });

  it("超過月上限另計的分鐘（另計表付）不算進下限：出勤 600 分、另計 120 分 → 3,200，不補", () => {
    const d: AttendanceDay = { ...ptoDay(600), overtimeMinutes: 480, overtimeBeyondCapMinutes: 120 };
    const slip = computePayslip([d], hourly, ptoRules);
    expect(slip.overtimePay).toBe(3200);
    expect(slip.hourlyLeavePay).toBeUndefined();
    expect(slip.gross).toBe(3200);
  });

  it("月薪制、日薪制：同樣的特休出勤日結果不受影響（不加發給薪假工資）", () => {
    const monthly: SalaryStructure = { method: "monthly", baseSalary: 48000, laborInsuredSalary: 0, healthInsuredSalary: 0 };
    const daily: SalaryStructure = { method: "by_attendance_days", dailyWage: 1600, hourlyWage: 200, laborInsuredSalary: 0, healthInsuredSalary: 0 };
    for (const worked of [0, 240, 480, 600]) {
      const m = computePayslip([ptoDay(worked)], monthly, parseRuleConfig({ ...ptoRules, payroll: { ...ptoRules.payroll, method: "monthly" } }));
      const d = computePayslip([ptoDay(worked)], daily, parseRuleConfig({ ...ptoRules, payroll: { ...ptoRules.payroll, method: "by_attendance_days" } }));
      expect(m.hourlyLeavePay).toBeUndefined();
      expect(d.hourlyLeavePay).toBeUndefined();
      expect(m.lines.some((l) => l.label.startsWith("給薪假工資"))).toBe(false);
      expect(d.lines.some((l) => l.label.startsWith("給薪假工資"))).toBe(false);
    }
  });
});
