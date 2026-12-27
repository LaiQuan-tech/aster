import { describe, expect, it } from "vitest";
import { parseRuleConfig, STATUTORY_OVERTIME_RULES } from "../rules-schema";
import { computePayslip } from "../payroll-engine";
import type { AttendanceDay } from "../types";

/**
 * 紙本算薪核對（2026-12-27 業主提供 115 年 11 月四位員工公司正確版＋全公司打卡卡 25 張）。
 * 結論：引擎公式與公司一致——加班基數＝（本薪＋固定津貼）÷240、前 2 小時 ×1.334、之後 ×1.667；
 * 差異來自資料／設定（津貼沒建固定津貼、本薪與投保級距未更新、星期日被當例假保底 8 小時、
 * 晚餐扣除、請假時數少 1 小時、勞健保自付未啟用、補卡時間與紙卡不一致），不是公式。
 * 捨入差：公司逐日／總額取整到元，引擎總額四捨五入到分，差 0.2–3 元（各案例明列）。
 *
 * 打卡卡驗證（卡面欄位右起「上班／下班」，與一般順序相反；平日加班＝打卡跨距 −9 小時
 * （含午休 1 小時）後無條件捨去到 0.5 小時，休息日出勤整段工時算加班）：
 * - 李瓊英：卡面重算平日 17.5h＋星期日 11/15 5.5h＝公司版 18.5＋4.5 分段，吻合
 *   （11/9 手寫 08:33–17:33 無加班、11/12 手寫上班 08:30、11/20 無打卡手寫「1天」）。
 * - 陳如億：事假 15h 與卡面一致（11/4 15–18 事 3h、11/5 14–18 事 4h、11/18 9–18 全天）；
 *   但卡面重算加班平日 28h＋星期日 11/1 約 9.5h，比公司版 26.5＋9.5 分段多約 1.5h——要確認
 *   （公司版逐日時間與紙卡可能不一致，或晚餐扣除口徑不同）。
 * - 李燦翊：公司版逐日時間與紙卡逐格相同，加班 28.0＋2.5 吻合；系統版時間多處不同
 *   （補卡時間差：如 11/3 系統 9:35／20:33、紙卡 9:13／20:33；11/25 系統下班空白、紙卡 19:37；
 *   11/30 系統 9:00／20:38、紙卡 9:15／20:38），系統加班只算 22.5＋3。
 * - 許珈瑋：卡面每格手寫加班合計 25.0h＝公司版 24.0＋1.0，吻合（11/6 去 TV 簽名公出計 0.5h、
 *   11/9 去 TV 簽名公司版未列、11/20 公出計 0.5h）；系統版 11/6 下班 21:34 未扣公出多算、
 *   11/16 與 11/20 加班空白少算，合計 24.5＋2.5。
 */
const rules = parseRuleConfig({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: { rules: STATUTORY_OVERTIME_RULES },
  night: { window: { from: "00:00", to: "00:00" }, multiplier: 2 },
  payroll: { method: "monthly", dailyRegularHours: 8, hourlyWageDivisor: 240 },
  insurance: {
    labor: { rate: 0.125, employeeShare: 0.2 },
    health: { rate: 0.0517, employeeShare: 0.3 },
  },
});

const day = (date: string, otHours: number, dayType: AttendanceDay["dayType"] = "workday"): AttendanceDay => ({
  date,
  workedMinutes: (dayType === "workday" ? 8 : 0) * 60 + otHours * 60,
  lateMinutes: 0,
  overtimeMinutes: otHours * 60,
  nightMinutes: 0,
  dayType,
});

describe("紙本案例：李瓊英 115/11（公司實領 40,490）", () => {
  it("本薪 36,000＋津貼 1,000 計入加班基數，投保 36,300", () => {
    // 加班分段（公司版）：前 2 小時段 18.5h、超過 2 小時段 4.5h
    // 星期日 5.5h 以休息日計（2＋3.5）；11/30 平日 3h（2＋1）；其餘平日合計 14.5h
    const days: AttendanceDay[] = [
      day("2026-11-15", 5.5, "rest_day"),
      day("2026-11-30", 3),
      ...Array.from({ length: 7 }, (_, i) => day(`2026-11-${String(i + 2).padStart(2, "0")}`, 2)),
      day("2026-11-10", 0.5),
    ];
    const slip = computePayslip(
      days,
      { method: "monthly", baseSalary: 36000, laborInsuredSalary: 36300, healthInsuredSalary: 36300, nhiDependents: 0 },
      rules,
      0,
      0,
      [],
      { fixedAllowances: [{ amount: 1000, name: "津貼", insurable: false, taxType: "taxable" }], period: "2026-11" },
    );
    expect(slip.laborInsurance).toBe(908);
    expect(slip.healthInsurance).toBe(563);
    // 公司加班 4,961；引擎總額四捨五入 4,959（差 2 元＝逐日捨入差）
    expect(Math.abs(slip.overtimePay - 4961)).toBeLessThanOrEqual(3);
    expect(Math.abs(slip.net - 40490)).toBeLessThanOrEqual(3);
  });
});

describe("紙本案例：陳如億 115/11（公司實領 39,478，含支出 40,373）", () => {
  it("本薪 34,000＋加給 2,000 計入基數（時薪 150），投保 34,800、事假 15 小時", () => {
    // 加班分段（公司版）：1–2 段 26.5h、3–8 段 9.5h；星期日 10h（2＋6＋2×2.667 段以休息日計）
    const days: AttendanceDay[] = [
      day("2026-11-01", 10, "rest_day"),
      day("2026-11-02", 3.5),
      ...Array.from({ length: 11 }, (_, i) => day(`2026-11-${String(i + 3).padStart(2, "0")}`, 2)),
      day("2026-11-16", 0.5),
      {
        ...day("2026-11-18", 0),
        leaves: [{ code: "personal", minutes: 15 * 60, deductRate: 1, wageBase: "monthly_total" }],
      },
    ];
    const slip = computePayslip(
      days,
      { method: "monthly", baseSalary: 34000, laborInsuredSalary: 34800, healthInsuredSalary: 34800, nhiDependents: 1 },
      rules,
      895, // 支出報銷（停車／計程車／公車）併入實發
      0,
      [],
      { fixedAllowances: [{ amount: 2000, name: "加給", insurable: false, taxType: "taxable" }], period: "2026-11" },
    );
    expect(slip.laborInsurance).toBe(870);
    // 健保 1,080＝本人＋1 眷（紙本寫「二眷屬」，口徑要確認：若本人＋2 眷應為 1,620）
    expect(slip.healthInsurance).toBe(1080);
    expect(slip.leaveDeduction).toBe(2250);
    // 公司加班 7,678（星期日 10 小時全以 ×1.667 段計、9–12 段 0）；引擎法定休息日第 9–10 小時 ×2.667，多約 300 元——公司算法低於法定下限，要確認
    expect(slip.overtimePay).toBeGreaterThan(7600);
    expect(slip.net).toBeGreaterThan(40373); // 法定算法高於公司版，差額即星期日第 9–10 小時倍率差
  });
});

describe("紙本案例：李燦翊 115/11（公司實領 43,608，含支出 47,388）", () => {
  it("本薪 38,000＋津貼 1,000 計入加班基數，投保 38,200、健保眷屬 1 口（媽媽加保）", () => {
    // 加班分段（公司版＝打卡卡重算）：前 2 小時段 28.0h、超過 2 小時段 2.5h，逐日照卡面
    const otByDay = [2, 2, 0, 1.5, 2.5, 1, 1, 1, 0.5, 0.5, 1, 2, 1, 2, 2, 1.5, 0, 1, 2.5, 3.5, 2];
    const days = otByDay.map((h, i) => day(`2026-11-${String(i + 2).padStart(2, "0")}`, h));
    const slip = computePayslip(
      days,
      { method: "monthly", baseSalary: 38000, laborInsuredSalary: 38200, healthInsuredSalary: 38200, nhiDependents: 1 },
      rules,
      3780, // 支出報銷（11/6 捷運／計程車／高鐵，台南交大）併入實發
      0,
      [],
      { fixedAllowances: [{ amount: 1000, name: "津貼", insurable: false, taxType: "taxable" }], period: "2026-11" },
    );
    expect(slip.laborInsurance).toBe(955);
    // 健保 1,184＝每口 592（38,200×5.17%×30%＝592.48 取整）×（本人＋媽媽 1 眷）
    expect(slip.healthInsurance).toBe(1184);
    // 公司加班 6,747；引擎 6,746.79（差 0.21 元＝捨入差）
    expect(Math.abs(slip.overtimePay - 6747)).toBeLessThanOrEqual(1);
    // 含支出實發 47,388（不含支出實領 43,608），引擎差 0.21 元
    expect(Math.abs(slip.net - 47388)).toBeLessThanOrEqual(1);
    expect(Math.abs(slip.net - 3780 - 43608)).toBeLessThanOrEqual(1);
  });
});

describe("紙本案例：許珈瑋 115/11（公司實領 47,334）", () => {
  it("本薪 42,000＋加給 1,000 計入加班基數，投保 42,000、無眷屬", () => {
    // 加班分段（公司版＝打卡卡手寫合計）：前 2 小時段 24.0h、超過 2 小時段 1.0h，逐日照卡面手寫
    const otByDay = [1, 2, 1.5, 2.5, 0.5, 2, 1, 0.5, 0.5, 1.5, 0.5, 0.5, 1, 0.5, 2, 2.5, 1, 1.5, 0.5, 2];
    const days = otByDay.map((h, i) => day(`2026-11-${String(i + 2).padStart(2, "0")}`, h));
    const slip = computePayslip(
      days,
      { method: "monthly", baseSalary: 42000, laborInsuredSalary: 42000, healthInsuredSalary: 42000, nhiDependents: 0 },
      rules,
      0,
      0,
      [],
      { fixedAllowances: [{ amount: 1000, name: "加給", insurable: false, taxType: "taxable" }], period: "2026-11" },
    );
    expect(slip.laborInsurance).toBe(1050);
    // 無眷屬仍扣本人健保 651（42,000×5.17%×30%＝651.42 取整）；系統版扣 0 是設定未啟用
    expect(slip.healthInsurance).toBe(651);
    // 公司加班 6,035；引擎 6,035.48（差 0.48 元＝捨入差）
    expect(Math.abs(slip.overtimePay - 6035)).toBeLessThanOrEqual(1);
    expect(Math.abs(slip.net - 47334)).toBeLessThanOrEqual(1);
  });
});
