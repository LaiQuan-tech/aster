import { describe, it, expect } from "vitest";
import { applyOvertimePipeline, computeAttendanceDay, flexShiftDef } from "../worktime-engine";
import { computePayslip } from "../payroll-engine";
import { excelCalcAppliesToMethod, hourlyAttendanceOptionsEnabled, parseRuleConfig, type RuleConfig } from "../rules-schema";
import type { AttendanceDay, SalaryStructure, ShiftDef } from "../types";

/**
 * 時薪制計薪口徑（2026-12-11 業主，對齊時薪 Excel）。三個選項都只對時薪制員工生效、預設關＝現行算法：
 *   • payroll.hourlyDailyRounding       本俸逐日取整：min(每日正常工時, 取整(工時 − 加班))
 *   • attendance.hourlyLunchDeductMode  'full_span_only'：跨過整段午休才扣整段
 *   • attendance.hourlyIgnoreFlexStartCutoff：彈性上班 08:00 前的打卡照實計入（午休照扣）
 * 資料全為假資料。
 */

const base: RuleConfig = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: {
    rules: [
      {
        when: "weekday_ot",
        multiplier: 1.34,
        tiers: [{ uptoHours: 2, multiplier: 1.34 }, { uptoHours: 8, multiplier: 1.666667 }, { multiplier: 2.666667 }],
      },
    ],
    rounding: { unitMinutes: 30, mode: "floor", minimumMinutes: 30 },
    mealBreak: null,
  },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "monthly", dailyRegularHours: 8 },
});
const on: RuleConfig = parseRuleConfig({
  ...base,
  payroll: { ...base.payroll, hourlyDailyRounding: { unitMinutes: 30, mode: "floor" } },
  attendance: { hourlyLunchDeductMode: "full_span_only", hourlyIgnoreFlexStartCutoff: true },
});

const D = "2026-11-02"; // 週一（彈性上班已生效）
const at = (hm: string) => `${D}T${hm.length === 5 ? `${hm}:00` : hm}`;
const pair = (a: string, b: string) => ({ inAt: at(a), outAt: at(b) });
const ctx = { date: D, dayType: "workday" as const };

function day(rules: RuleConfig, a: string, b: string, hourlyPay?: boolean): AttendanceDay {
  const flex = flexShiftDef(rules, D) as ShiftDef;
  return computeAttendanceDay([pair(a, b)], flex, rules, { ...ctx, ...(hourlyPay !== undefined ? { hourlyPay } : {}) });
}

describe("選項沒開：與改版前完全相同", () => {
  it("規則沒有新鍵 → hourlyAttendanceOptionsEnabled=false；帶 hourlyPay 與不帶結果相同", () => {
    expect(hourlyAttendanceOptionsEnabled(base)).toBe(false);
    expect(hourlyAttendanceOptionsEnabled(on)).toBe(true);
    for (const [a, b] of [
      ["09:02", "12:07"],
      ["07:54", "16:24"],
      ["09:00", "18:00"],
      ["12:30", "19:10"],
    ] as const) {
      expect(day(base, a, b, true)).toEqual(day(base, a, b));
    }
  });
});

describe("時薪制出勤口徑（worktime-engine，DayContext.hourlyPay）", () => {
  it("full_span_only：中午 12:07 下班不扣 7 分（overlap 會扣）", () => {
    expect(day(base, "09:02", "12:07").workedMinutes).toBe(178);
    expect(day(on, "09:02", "12:07", true).workedMinutes).toBe(185);
  });
  it("full_span_only：跨過整段午休照扣 60；12:30 才到不扣", () => {
    expect(day(on, "09:00", "18:00", true).workedMinutes).toBe(480);
    expect(day(on, "12:30", "18:00", true).workedMinutes).toBe(330);
    expect(day(base, "12:30", "18:00").workedMinutes).toBe(300);
  });
  it("full_span_only：中午拆兩段打卡以最早上班～最晚下班判斷（驗收 B #1）", () => {
    const split = (a: string, b: string, c: string, d: string) =>
      computeAttendanceDay([pair(a, b), pair(c, d)], flexShiftDef(on, D) as ShiftDef, on, { ...ctx, hourlyPay: true });
    // 09:00–12:30 ＋ 12:31–18:00：跨過整段午休 → 扣在班部分的重疊 59 分 → 480，不再多算 30 分加班
    expect(split("09:00", "12:30", "12:31", "18:00").workedMinutes).toBe(480);
    // 12:00 出、12:45 回：合計扣滿 60 分（45 分空檔＋15 分重疊）
    expect(split("09:00", "12:00", "12:45", "18:00").workedMinutes).toBe(480);
    // 下午才到（沒跨過午休）→ 不扣
    expect(split("12:30", "15:00", "15:10", "18:00").workedMinutes).toBe(320);
  });
  it("hourlyIgnoreFlexStartCutoff：早到早走不判早退（05:30–14:30，驗收 B #2）", () => {
    const d = day(on, "05:30", "14:30", true);
    expect(d.workedMinutes).toBe(480);
    expect(d.earlyLeaveMinutes ?? 0).toBe(0);
  });
  it("hourlyIgnoreFlexStartCutoff：07:54 上班照實計入，午休照扣；遲到判斷不變", () => {
    const off = day(base, "07:54", "16:24");
    const hourly = day(on, "07:54", "16:24", true);
    expect(off.workedMinutes).toBe(444);
    expect(hourly.workedMinutes).toBe(450);
    expect(hourly.lateMinutes).toBe(off.lateMinutes);
  });
  it("選項有開但不是時薪制（hourlyPay 省略／false）→ 月薪員工完全不變", () => {
    for (const [a, b] of [
      ["09:02", "12:07"],
      ["07:54", "16:24"],
      ["09:00", "18:00"],
      ["07:30", "20:15"],
    ] as const) {
      expect(day(on, a, b)).toEqual(day(base, a, b));
      expect(day(on, a, b, false)).toEqual(day(base, a, b));
    }
  });
});

describe("時薪制本俸逐日取整（payroll.hourlyDailyRounding）", () => {
  const hourly: SalaryStructure = { method: "hourly", hourlyWage: 200 };
  const monthly: SalaryStructure = { method: "monthly", baseSalary: 40000 };
  const mk = (date: string, worked: number, rules: RuleConfig): AttendanceDay => {
    const ot = applyOvertimePipeline(Math.max(0, worked - 480), rules, "workday");
    return { date, workedMinutes: worked, lateMinutes: 0, overtimeMinutes: ot, overtimeMinutesComputed: ot, nightMinutes: 0, dayType: "workday" };
  };
  const worked = [483, 185, 515, 450, 513, 243, 482, 275, 151, 438];
  const days = (rules: RuleConfig) => worked.map((w, i) => mk(`2026-11-${String(i + 2).padStart(2, "0")}`, w, rules));

  it("逐日 min(480, floor30(工時 − 加班))；加班 30 分單位；本俸 = 合計 × 時薪", () => {
    const p = computePayslip(days(on), hourly, on);
    // 480+180+480+450+480+240+480+270+150+420 = 3630 分 = 60.5h
    expect(p.hourlyRegularMinutes).toBe(3630);
    expect(p.base).toBe(12100);
    // 加班：515→30、513→30 → 1h × 200 × 1.34
    expect(p.overtimePay).toBeCloseTo(268, 2);
  });
  it("沒開 → 照分鐘計、不帶 hourlyRegularMinutes（與改版前相同）", () => {
    const p = computePayslip(days(base), hourly, base);
    expect(p.hourlyRegularMinutes).toBeUndefined();
    const regular = worked.reduce((acc, w) => acc + w - applyOvertimePipeline(Math.max(0, w - 480), base, "workday"), 0);
    expect(p.base).toBeCloseTo((regular / 60) * 200, 2);
  });
  it("月薪制開了選項 → 輸出與沒開完全相同", () => {
    expect(computePayslip(days(base), monthly, on)).toEqual(computePayslip(days(base), monthly, base));
  });
  it("ceil／round 模式；休息日（加班＝全部工時）正常工時 0", () => {
    const ceil = parseRuleConfig({ ...on, payroll: { ...on.payroll, hourlyDailyRounding: { unitMinutes: 30, mode: "ceil" } } });
    expect(computePayslip([mk("2026-11-03", 185, ceil)], hourly, ceil).hourlyRegularMinutes).toBe(210);
    const round = parseRuleConfig({ ...on, payroll: { ...on.payroll, hourlyDailyRounding: { unitMinutes: 30, mode: "round" } } });
    expect(computePayslip([mk("2026-11-03", 195, round)], hourly, round).hourlyRegularMinutes).toBe(210);
    const rest: AttendanceDay = { date: "2026-11-07", workedMinutes: 300, lateMinutes: 0, overtimeMinutes: 300, nightMinutes: 0, dayType: "rest_day" };
    expect(computePayslip([rest], hourly, on).hourlyRegularMinutes).toBe(0);
  });
});

describe("套用範圍 payroll.excelCalcAppliesTo", () => {
  it("省略＝只有時薪制；'all'＝全部員工", () => {
    expect(excelCalcAppliesToMethod(on, "hourly")).toBe(true);
    expect(excelCalcAppliesToMethod(on, "monthly")).toBe(false);
    expect(excelCalcAppliesToMethod(on, null)).toBe(false);
    const all = parseRuleConfig({ ...on, payroll: { ...on.payroll, excelCalcAppliesTo: "all" } });
    expect(excelCalcAppliesToMethod(all, "monthly")).toBe(true);
    expect(excelCalcAppliesToMethod(all, null)).toBe(true);
  });
  it("'all'：月薪制也帶計薪正常工時（本俸仍是固定本薪）；省略：月薪制不變", () => {
    const all = parseRuleConfig({ ...on, payroll: { ...on.payroll, excelCalcAppliesTo: "all" } });
    const d: AttendanceDay[] = [{ date: "2026-11-03", workedMinutes: 185, lateMinutes: 0, overtimeMinutes: 0, nightMinutes: 0, dayType: "workday" }];
    const monthly: SalaryStructure = { method: "monthly", baseSalary: 40000 };
    const p = computePayslip(d, monthly, all);
    expect(p.hourlyRegularMinutes).toBe(180);
    expect(p.base).toBe(computePayslip(d, monthly, base).base);
    expect(computePayslip(d, monthly, on).hourlyRegularMinutes).toBeUndefined();
  });
});


describe("時薪制本俸不把超額另計的加班分鐘以 1 倍算回去（驗收 B #3）", () => {
  it("overtimeBeyondCapMinutes：正常工時 = 工時 − (加班 + 超額)", () => {
    const hourly: SalaryStructure = { method: "hourly", hourlyWage: 200 };
    const d: AttendanceDay = { date: "2026-11-02", workedMinutes: 600, lateMinutes: 0, overtimeMinutes: 60, nightMinutes: 0, dayType: "workday" };
    const withBeyond = computePayslip([{ ...d, overtimeBeyondCapMinutes: 60 }], hourly, base);
    const full = computePayslip([{ ...d, overtimeMinutes: 120 }], hourly, base);
    expect(withBeyond.base).toBe(1600);
    expect(full.base).toBe(1600);
    // 舊算法（沒帶欄位）會算成 9h 本俸＝1,800
    expect(computePayslip([d], hourly, base).base).toBe(1800);
  });
});
