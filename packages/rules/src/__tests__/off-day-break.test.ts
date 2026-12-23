import { describe, expect, it } from "vitest";
import {
  computeAttendanceDay,
  computePayslip,
  offDayBreakDeduction,
  parseRuleConfig,
  resolveOffDayBreak,
  resolveOvertimeExcludeUnapproved,
  unscheduledShiftDef,
  type DayType,
  type RuleConfig,
} from "../index";

const base = {
  overtime: {
    rules: [
      { when: "weekday_ot", multiplier: 1.34 },
      { when: "rest_day", multiplier: 1.34 },
      { when: "fixed_holiday", multiplier: 1, minChargeHours: 8 },
    ],
    rounding: { mode: "floor", unitMinutes: 1, minimumMinutes: 0 },
    mealBreak: { mode: "opt_in", afterMinutes: 30, deductMinutes: 30 },
  },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 0 },
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  payroll: { method: "monthly", dailyRegularHours: 8 },
};
const rulesOf = (over: Record<string, unknown> = {}, ot: Record<string, unknown> = {}): RuleConfig =>
  parseRuleConfig({ ...base, ...over, overtime: { ...base.overtime, ...ot } });

const at = (date: string, hm: string) => new Date(`${date}T${hm}:00`);
const day = (
  date: string,
  segs: Array<[string, string]>,
  dayType: DayType = "rest_day",
  rules = rulesOf(),
  ctx: { dinnerTaken?: boolean } = {},
) =>
  computeAttendanceDay(
    segs.map(([a, b]) => ({ inAt: at(date, a), outAt: at(date, b) })),
    unscheduledShiftDef(rules, dayType),
    rules,
    { date, dayType, ...ctx },
  );

describe("假日出勤連續工作滿 4 小時後扣休息", () => {
  it("2027-01-01 前完全不變（2026-12-31 休息日 8 小時＝480）", () => {
    const r = day("2026-12-31", [["09:00", "17:00"]]);
    expect(r.workedMinutes).toBe(480);
    expect(r).not.toHaveProperty("offDayBreakMinutes");
  });

  it.each([
    ["12:59", 239, undefined],
    ["13:00", 240, undefined], // 剛好滿 4 小時不扣
    ["13:20", 240, 20],
    ["13:30", 240, 30],
    ["14:00", 270, 30],
    ["17:00", 450, 30],
    ["17:30", 480, 30],
    ["18:00", 480, 60],
    ["18:30", 510, 60],
  ] as const)("生效後 09:00–%s → %d 分", (out, worked, deducted) => {
    const r = day("2027-01-02", [["09:00", out]]);
    expect(r.workedMinutes).toBe(worked);
    expect(r.offDayBreakMinutes).toBe(deducted);
  });

  it("工作日不套", () => {
    const r = day("2027-01-04", [["09:00", "18:00"]], "workday");
    expect(r.workedMinutes).toBe(480);
    expect(r.offDayBreakMinutes).toBeUndefined();
  });

  it.each([
    ["08–12、13–17", [["08:00", "12:00"], ["13:00", "17:00"]], 480],
    ["09–13、14–18", [["09:00", "13:00"], ["14:00", "18:00"]], 480],
    ["09:00–12:30、13:00–16:30", [["09:00", "12:30"], ["13:00", "16:30"]], 420],
    ["連續 5 小時後才休 30 分以上", [["08:00", "13:00"], ["13:30", "17:30"]], 540],
    ["休息後又連續 5 小時", [["09:00", "12:00"], ["13:00", "18:00"]], 450],
    ["休息 10 分、合計剛好 4 小時", [["09:00", "11:00"], ["11:10", "13:10"]], 240],
    ["休息 10 分、合計 5 小時 → 補扣 20", [["09:00", "11:00"], ["11:10", "14:10"]], 280],
    ["滿 4 小時後休 10 分 → 補扣 20", [["09:00", "13:00"], ["13:10", "14:10"]], 280],
    ["扣到一半休 10 分 → 合計仍是 30", [["09:00", "13:10"], ["13:20", "14:20"]], 290],
  ] as const)("%s", (_name, segs, worked) => {
    expect(day("2027-01-02", segs.map(([a, b]) => [a, b])).workedMinutes).toBe(worked);
  });

  it("時薪制 full_span_only：沒跨過整段午休＝午休沒扣，那段照樣計入連續工作", () => {
    const rules = rulesOf({ attendance: { hourlyLunchDeductMode: "full_span_only" } });
    const shift = { start: "08:30", end: "17:30", breakMinutes: 60, breakStart: "12:00" };
    const run = (a: string, b: string) =>
      computeAttendanceDay([{ inAt: at("2027-01-02", a), outAt: at("2027-01-02", b) }], shift, rules, {
        date: "2027-01-02",
        dayType: "rest_day",
        hourlyPay: true,
      });
    expect(run("08:30", "12:30").workedMinutes).toBe(240);
    expect(run("12:30", "16:45").workedMinutes).toBe(240); // 255 分 → 超過的 15 分是休息
    expect(run("12:30", "17:30").workedMinutes).toBe(270);
    expect(run("08:30", "17:30").workedMinutes).toBe(450); // 跨過午休扣 60；13:00–17:30 連續 4.5 小時再扣 30
  });

  it("班別已扣午休 → 午休就是休息", () => {
    const rules = rulesOf();
    const r = computeAttendanceDay(
      [{ inAt: at("2027-01-02", "09:00"), outAt: at("2027-01-02", "16:30") }],
      { start: "09:00", end: "18:00", breakMinutes: 60, breakStart: "12:00" },
      rules,
      { date: "2027-01-02", dayType: "rest_day" },
    );
    expect(r.workedMinutes).toBe(390);
    expect(r.offDayBreakMinutes).toBeUndefined();
  });

  it("已扣晚餐的不重複扣：兩者合計＝應休分鐘", () => {
    // 09:00–19:00 = 600 分 → 應休 60；勾晚餐扣 30 → 休息只再扣 30 → 加班 540。
    const withDinner = day("2027-01-02", [["09:00", "19:00"]], "rest_day", rulesOf(), { dinnerTaken: true });
    expect(withDinner.offDayBreakMinutes).toBe(30);
    expect(withDinner.overtimeMinutes).toBe(540);
    const without = day("2027-01-02", [["09:00", "19:00"]]);
    expect(without.overtimeMinutes).toBe(540);
  });

  it("國定假日做 5 小時：工時 270，但做 1 給 8 的保底不變", () => {
    const r = day("2027-01-01", [["09:00", "14:00"]], "fixed_holiday");
    expect(r.workedMinutes).toBe(270);
    expect(r.overtimeMinutes).toBe(480);
    const pay = (d: ReturnType<typeof day>, method: "monthly" | "hourly") =>
      computePayslip([d], method === "monthly" ? { method, baseSalary: 48000 } : { method, hourlyWage: 200 }, rulesOf(), 0, 0, []).overtimePay;
    expect(pay(r, "monthly")).toBe(1600);
    // 時薪制同樣不低於保底一日 1600。
    expect(pay(r, "hourly")).toBeGreaterThanOrEqual(1600);
  });

  it("規則可關（null）、可改生效日", () => {
    expect(resolveOffDayBreak(rulesOf({ attendance: { offDayBreak: null } }), "2027-06-01")).toBeNull();
    const early = rulesOf({ attendance: { offDayBreak: { everyMinutes: 240, breakMinutes: 30, effectiveFrom: "2026-12-01" } } });
    expect(day("2026-12-05", [["09:00", "14:00"]], "rest_day", early).workedMinutes).toBe(270);
  });

  it("offDayBreakDeduction：空輸入為 0", () => {
    expect(offDayBreakDeduction([], [], { everyMinutes: 240, breakMinutes: 30 })).toBe(0);
  });
});

describe("假日休息扣除：性質", () => {
  // 固定種子的亂數，重跑結果一樣。
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  const T0 = (date: string) => at(date, "00:00").getTime();
  type Seg = { s: number; e: number }; // 當天第幾秒
  const randomSegs = (): Seg[] => {
    const out: Seg[] = [];
    let t = (6 * 60 + rand(300)) * 60 + rand(60);
    for (let i = 0, n = 1 + rand(4); i < n; i++) {
      const e = t + (1 + rand(400)) * 60 + rand(60);
      out.push({ s: t, e });
      t = e + rand(80) * 60 + rand(60);
    }
    return out;
  };
  const settle = (date: string, segs: Seg[], dayType: DayType, rules: RuleConfig, shift = unscheduledShiftDef(rules, dayType), dinnerTaken = false) =>
    computeAttendanceDay(
      segs.map(({ s, e }) => ({ inAt: new Date(T0(date) + s * 1000), outAt: new Date(T0(date) + e * 1000) })),
      shift,
      rules,
      { date, dayType, dinnerTaken },
    );
  const on = rulesOf();
  const off = rulesOf({ attendance: { offDayBreak: null } });
  const lunchShift = { start: "09:00", end: "18:00", breakMinutes: 60, breakStart: "12:00" };
  const legacyShift = { start: "09:00", end: "18:00", breakMinutes: 60 };

  it("工時對下班時間單調不減（多做不會少領；含秒數、午休、晚餐）", () => {
    for (let i = 0; i < 60; i++) {
      const segs = randomSegs();
      const tail = segs[segs.length - 1];
      const step = i % 2 ? 60 : 17;
      for (const [shift, dinner] of [[undefined, false], [lunchShift, false], [legacyShift, false], [undefined, true]] as const) {
        let prev = -1;
        for (let extra = 0; extra < 11 * 3600; extra += step * 5) {
          const r = settle("2027-01-02", [...segs.slice(0, -1), { s: tail.s, e: tail.e + extra }], "rest_day", on, shift, dinner);
          if (r.workedMinutes < prev) throw new Error(`${JSON.stringify({ segs, extra, dinner, shift })}: ${prev} → ${r.workedMinutes}`);
          prev = r.workedMinutes;
        }
      }
    }
  });

  it.each([
    ["16:30", "17:30", "18:30", 570],
    ["16:31", "17:31", "18:31", 570],
    ["16:31", "17:30", "18:30", 570],
    ["17:00", "18:00", "19:00", 570],
    ["17:01", "18:01", "19:01", 571],
  ])("前段多做不會少算：08:00–%s、%s–%s → %d 分", (out, back, end, worked) => {
    expect(day("2027-01-02", [["08:00", out], [back, end]]).workedMinutes).toBe(worked);
  });

  it("延長任一段（含中間段）工時都不下降：後面整段順延，或回來時間不變（空檔仍滿 30 分）", () => {
    for (let i = 0; i < 400; i++) {
      const segs = randomSegs();
      for (let k = 0; k < segs.length; k++) {
        for (const mode of ["shift", "keep"] as const) {
          const gap = k + 1 < segs.length ? segs[k + 1].s - segs[k].e : Infinity;
          let prev = settle("2027-01-02", segs, "rest_day", on).workedMinutes;
          for (let extra = 60; extra <= 330 * 60; extra += (1 + (i % 4)) * 60) {
            if (mode === "keep" && gap - extra < 30 * 60) break;
            const next = segs.map((x, j) =>
              j < k ? x : j === k ? { s: x.s, e: x.e + extra } : mode === "shift" ? { s: x.s + extra, e: x.e + extra } : x,
            );
            const r = settle("2027-01-02", next, "rest_day", on).workedMinutes;
            if (r < prev) throw new Error(`${JSON.stringify({ segs, k, mode, extra })}: ${prev} → ${r}`);
            prev = r;
          }
        }
      }
    }
  }, 30_000);

  it("沒有負扣；不超過應扣次數（每連續工作滿 4 小時一次、每次 30 分）", () => {
    for (let i = 0; i < 5000; i++) {
      const segs = randomSegs();
      const ded = offDayBreakDeduction(segs.map(({ s, e }) => ({ start: s * 1000, end: e * 1000 })), [], { everyMinutes: 240, breakMinutes: 30 });
      expect(ded).toBeGreaterThanOrEqual(0);
      const total = segs.reduce((a, x) => a + (x.e - x.s) / 60, 0);
      expect(ded).toBeLessThanOrEqual(Math.floor(total / 240) * 30 + 1e-9);
    }
  });

  it("工作日結果與關掉規則完全相同（2027 年）", () => {
    for (let i = 0; i < 1000; i++) {
      const segs = randomSegs();
      const shift = [undefined, lunchShift, legacyShift][i % 3];
      expect(settle("2027-01-04", segs, "workday", on, shift)).toEqual(settle("2027-01-04", segs, "workday", off, shift));
    }
  });

  it("扣除不會讓工時掉到 240 的倍數門檻以下，且不超過不扣的工時", () => {
    for (let i = 0; i < 3000; i++) {
      const segs = randomSegs();
      const before = settle("2027-01-02", segs, "rest_day", off).workedMinutes;
      const after = settle("2027-01-02", segs, "rest_day", on).workedMinutes;
      expect(after).toBeLessThanOrEqual(before);
      if (before >= 240) expect(after).toBeGreaterThanOrEqual(240);
      if (segs.length === 1) {
        // 一段連續：每 270 分鐘的在班是 240 工作＋30 休息；結果至少是「已做滿的 240 倍數」。
        expect(after).toBeGreaterThanOrEqual(Math.floor(before / 270) * 240 + Math.min(before % 270, 240) - 1);
      }
    }
  });

  it("2026 年與關掉規則完全相同", () => {
    for (let i = 0; i < 1500; i++) {
      const segs = randomSegs();
      const type = (["rest_day", "regular_leave", "fixed_holiday", "workday"] as const)[i % 4];
      const shift = [undefined, lunchShift, legacyShift][i % 3];
      expect(settle("2026-12-26", segs, type, on, shift, i % 5 === 0)).toEqual(settle("2026-12-26", segs, type, off, shift, i % 5 === 0));
    }
  });

  it("國定假日與例假的 8 小時保底不變", () => {
    for (let i = 0; i < 500; i++) {
      const segs = randomSegs();
      for (const type of ["fixed_holiday", "regular_leave"] as const) {
        const r = settle("2027-01-02", segs, type, on);
        if (r.workedMinutes > 0) expect(r.overtimeMinutes).toBe(Math.max(480, r.workedMinutes));
      }
    }
  });
});

describe("overtime.excludeUnapproved", () => {
  it("預設關閉", () => {
    expect(resolveOvertimeExcludeUnapproved(rulesOf())).toBe(false);
    expect(resolveOvertimeExcludeUnapproved(rulesOf({}, { excludeUnapproved: true }))).toBe(true);
  });
});
