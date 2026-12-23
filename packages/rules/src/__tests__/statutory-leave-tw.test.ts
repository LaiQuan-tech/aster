import { describe, expect, it } from "vitest";
import {
  STATUTORY_LEAVES,
  computePayslip,
  favorableDeductRate,
  leavePortions,
  maternityEntitlementDays,
  overLimitHoursByDate,
  parseRuleConfig,
  partTimeFactor,
  sickPoolOverHours,
  statutoryCapDays,
  statutoryDeductRate,
  statutoryLeaveAvailable,
  statutoryLeaveKindOf,
  bereavementRelation,
  leaveDeadlineNotice,
  sameBirth,
  suggestStatutoryKind,
  statutoryLeaveVersion,
  underSixMonths,
  type LeavePayContext,
  type SickPoolEntry,
  type StatutoryLeaveKind,
} from "../index.js";

const days = (from: string, n: number, hours = 8) => {
  const out = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    const d = new Date(`${from}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    out.set(d.toISOString().slice(0, 10), hours);
  }
  return out;
};
const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

describe("每個法定假別的日數與給薪（2026-12-24 當天）", () => {
  const expected: Record<StatutoryLeaveKind, [number | null, number]> = {
    annual: [null, 0], sick: [30, 0.5], menstrual: [3, 0.5], personal: [14, 1], family_care: [7, 1], marriage: [14, 0],
    bereavement_8: [8, 0], bereavement_6: [6, 0], bereavement_3: [3, 0], official: [null, 0], occupational_injury: [null, 0],
    maternity: [56, 0], miscarriage_4w: [28, 0], miscarriage_short: [7, 1], pregnancy_rest: [null, 0.5], prenatal: [7, 0],
    paternity: [7, 0], childcare_leave: [60, 1], parental: [30, 1],
  };
  it.each(STATUTORY_LEAVES.map((d) => [d.kind, d] as const))("%s", (kind, def) => {
    const v = statutoryLeaveVersion(kind, "2026-12-24");
    expect([v.days, v.deductRate]).toEqual(expected[kind]);
    expect(def.law).toMatch(/§/);
    // 自動建立的假別要認得回自己，而且不會被別種先認走。
    expect(statutoryLeaveKindOf({ code: def.code, name: def.name })).toBe(kind);
    expect(statutoryLeaveKindOf({ code: "option_x", name: def.name })).toBe(kind);
  });
  it("版本由舊到新；自訂假別、津貼不認", () => {
    for (const d of STATUTORY_LEAVES) expect(d.versions.map((v) => v.from)).toEqual(d.versions.map((v) => v.from).sort());
    expect(statutoryLeaveKindOf({ code: "typhoon", name: "颱風假" })).toBeNull();
    expect(statutoryLeaveKindOf({ code: "x", name: "育嬰津貼" })).toBeNull();
    expect(statutoryLeaveKindOf({ code: "x", name: "喪假" })).toBe("bereavement_8");
    expect(statutoryLeaveKindOf({ code: "sick", name: "自訂", statutory_kind: "menstrual" })).toBe("menstrual");
  });
});

describe("三個切點前後一天", () => {
  it("2026-01-01 家庭照顧假可按小時", () => {
    expect(statutoryLeaveVersion("family_care", "2025-12-31").unit).toBe("日");
    expect(statutoryLeaveVersion("family_care", "2026-01-01").unit).toBe("日或小時");
  });
  it("2026-10-01 婚假 8 → 14 日", () => {
    expect([statutoryCapDays("marriage", "2026-09-30"), statutoryCapDays("marriage", "2026-10-01")]).toEqual([8, 14]);
  });
  it("2027-01-01 產假、陪產、短期流產、育兒假", () => {
    expect([statutoryLeaveVersion("maternity", "2026-12-31").days, statutoryLeaveVersion("maternity", "2027-01-01").days]).toEqual([56, 98]);
    expect([statutoryCapDays("paternity", "2026-12-31"), statutoryCapDays("paternity", "2027-01-01")]).toEqual([7, 14]);
    expect([statutoryDeductRate("miscarriage_short", "2026-12-31"), statutoryDeductRate("miscarriage_short", "2027-01-01")]).toEqual([1, 0]);
    expect(statutoryDeductRate("miscarriage_short", "2027-01-01", true)).toBe(0.5);
    expect([statutoryLeaveAvailable("childcare_leave", "2026-12-31"), statutoryLeaveAvailable("childcare_leave", "2027-01-01")]).toEqual([false, true]);
  });
  it("產假過渡：第 56 天落在 2027-01-01（含）之後 → 98 日", () => {
    expect(maternityEntitlementDays("2026-11-06")).toBe(56); // 最後一日 2026-12-31
    expect(maternityEntitlementDays("2026-11-07")).toBe(98); // 最後一日 2027-01-01
  });
});

describe("超額拆段", () => {
  const over = (kind: Parameters<typeof overLimitHoursByDate>[0]["kind"], mine: Map<string, number>, used = new Map<string, number>(), factor = 1) =>
    overLimitHoursByDate({ kind, mine, used, hoursPerDay: 8, factor });

  it("家庭照顧假：已用 6 日再請 2 日 → 第 2 日轉事假；部分時數只拆超過的小時", () => {
    expect([...over("family_care", days("2026-12-01", 2), days("2026-03-02", 6))]).toEqual([["2026-12-02", 8]]);
    expect([...over("family_care", days("2026-12-01", 1), new Map([["2026-03-02", 52]]))]).toEqual([["2026-12-01", 4]]);
  });
  it("跨年：各年額度分開", () => {
    expect(total(over("family_care", days("2026-12-31", 2), days("2026-03-02", 7)))).toBe(8);
    expect(over("family_care", days("2027-01-01", 7), days("2026-03-02", 7)).size).toBe(0);
  });
  it("婚假過渡：切點前請完 8 日 → 不補；只請 7 日 → 補到 14 日", () => {
    expect(total(over("marriage", days("2026-10-05", 2), days("2026-09-01", 8)))).toBe(16);
    expect(total(over("marriage", days("2026-10-05", 7), days("2026-09-01", 7)))).toBe(0);
    expect(total(over("marriage", days("2026-10-05", 8), days("2026-09-01", 7)))).toBe(8);
  });
  it("陪產假過渡：一張單跨 2027-01-01", () => {
    expect(over("paternity", days("2026-12-30", 4), days("2026-12-20", 4)).size).toBe(0); // 切點前只請 6 日 → 升到 14 日
    expect([...over("paternity", days("2026-12-30", 4), days("2026-12-20", 5)).keys()]).toEqual(["2027-01-01", "2027-01-02"]); // 切點前已請完 7 日
  });
  it("喪假 3 日、產檢 7 日", () => {
    expect(total(over("bereavement_3", days("2026-12-01", 5)))).toBe(16);
    expect(total(over("prenatal", days("2026-12-01", 1), days("2026-10-01", 7)))).toBe(8);
  });
  it("部分工時：週 20 小時 → 額度減半；沒填或滿 40 → 不折", () => {
    expect([partTimeFactor(20), partTimeFactor(0), partTimeFactor(null), partTimeFactor(48)]).toEqual([0.5, 1, 1, 1]);
    expect(total(over("family_care", days("2026-12-01", 8, 4), new Map(), 0.5))).toBe(4);
  });
});

describe("病假 30 日半薪額度", () => {
  const e = (kind: StatutoryLeaveKind, m: Map<string, number>): SickPoolEntry[] => [...m].map(([date, hours]) => ({ date, code: kind, kind, hours }));
  it("第 30 日內不超過；第 31 日起超過", () => {
    expect(sickPoolOverHours(e("sick", days("2026-03-01", 30)), 8).size).toBe(0);
    expect([...sickPoolOverHours(e("sick", days("2026-03-01", 31)), 8)]).toEqual([["2026-03-31|sick", 8]]);
  });
  it("安胎與第 4 日起的生理假併計；生理假前 3 日不佔、本身不列超過", () => {
    const menstrual = new Map(["2026-01-05", "2026-02-05", "2026-03-05", "2026-04-05"].map((d) => [d, 8]));
    const out = sickPoolOverHours([...e("menstrual", menstrual), ...e("pregnancy_rest", days("2026-05-01", 20)), ...e("sick", days("2026-06-01", 10))], 8);
    expect([...out]).toEqual([["2026-06-10|sick", 8]]);
  });
  it("跨年重新計算；部分工時依比例", () => {
    expect(sickPoolOverHours(e("sick", days("2026-12-02", 60)), 8).size).toBe(0); // 2026 30 日＋2027 30 日
    expect(sickPoolOverHours(e("sick", days("2026-03-01", 31, 4)), 8, 0.5).get("2026-03-31|sick")).toBe(4);
  });
});

describe("給薪取對員工有利者", () => {
  const ctx = (over: Partial<LeavePayContext> = {}): LeavePayContext => ({
    kindByCode: new Map<string, StatutoryLeaveKind>([["sick", "sick"], ["maternity", "maternity"], ["mis", "miscarriage_short"], ["menstrual", "menstrual"]]),
    companyRateByCode: new Map([["sick", 0.5], ["maternity", 0], ["mis", 1], ["menstrual", 0.5], ["birthday", 1]]),
    hireDate: "2020-01-01",
    ...over,
  });
  it("公司設得比法定差 → 用法定；公司特別優待 → 用公司的", () => {
    expect(favorableDeductRate("sick", 1, 0.5, "2026-12-01")).toBe(0.5);
    expect(favorableDeductRate("sick", 0, 1, "2026-12-01")).toBe(0);
    expect(favorableDeductRate("personal", 0, 1, "2026-12-01")).toBe(0);
    expect(favorableDeductRate("marriage", 1, 0, "2026-12-01")).toBe(0);
  });
  it("同一天跨過 30 日 → 拆成半薪與不給薪兩段；自訂假別照公司設定", () => {
    expect(leavePortions(ctx({ sickOver: new Map([["2026-12-01|sick", 3]]) }), "2026-12-01", "sick", 480)).toEqual([
      { minutes: 300, deductRate: 0.5 },
      { minutes: 180, deductRate: 1 },
    ]);
    expect(leavePortions(ctx(), "2026-12-01", "birthday", 60)).toEqual([{ minutes: 60, deductRate: 1 }]);
  });
  it("年資滿 6 個月前後一天", () => {
    expect([underSixMonths("2026-06-15", "2026-12-14"), underSixMonths("2026-06-15", "2026-12-15")]).toEqual([true, false]);
    expect(underSixMonths("2026-08-31", "2027-02-27")).toBe(true);
    expect(underSixMonths("2026-08-31", "2027-02-28")).toBe(false);
    const junior = ctx({ hireDate: "2026-06-15" });
    expect(leavePortions(junior, "2026-12-14", "maternity", 480)[0]!.deductRate).toBe(0.5);
    expect(leavePortions(junior, "2026-12-15", "maternity", 480)[0]!.deductRate).toBe(0);
    // 起日未滿 6 個月 → 整段減半
    expect(leavePortions({ ...junior, leaveStartByCode: new Map([["maternity", "2026-12-01"]]) }, "2026-12-20", "maternity", 480)[0]!.deductRate).toBe(0.5);
  });
  it("未滿 3 個月流產：2026 不給薪、2027 比照產假", () => {
    expect(leavePortions(ctx(), "2026-12-31", "mis", 480)[0]!.deductRate).toBe(1);
    expect(leavePortions(ctx(), "2027-01-01", "mis", 480)[0]!.deductRate).toBe(0);
  });
});

describe("請假扣款時薪（月工資總額 ÷ 240）", () => {
  const rules = (bonus: number) =>
    parseRuleConfig({
      attendance_bonus: { base: bonus, tiers: [{ lateMinutesUpTo: 0, deduct: 0 }, { lateMinutesUpTo: null, deduct: 100 }] },
      overtime: { rules: [{ when: "weekday_ot", multiplier: 1.34 }] },
      night: { window: { from: "22:00", to: "06:00" }, multiplier: 0.2 },
      payroll: { method: "monthly", dailyRegularHours: 8 },
    });
  const run = (o: { base: number; bonus: number; late?: number; minutes: number; rate: number; allowance?: number; legacy?: boolean }) =>
    computePayslip(
      [
        {
          date: "2026-12-01",
          workedMinutes: 0,
          lateMinutes: o.late ?? 0,
          overtimeMinutes: 0,
          nightMinutes: 0,
          dayType: "workday",
          leaves: [{ code: "sick", minutes: o.minutes, deductRate: o.rate, ...(o.legacy ? {} : { wageBase: "monthly_total" as const }) }],
        },
      ],
      {
        method: "monthly",
        baseSalary: o.base,
        laborInsuredSalary: 0,
        healthInsuredSalary: 0,
      },
      rules(o.bonus),
      0,
      0,
      [],
      {
        period: "2026-12",
        fixedAllowances: o.allowance ? [{ name: "職務加給", amount: o.allowance, insurable: true, taxType: "taxable", overtimeBase: true }] : [],
      },
    );

  it("37,000＋加給 2,000，病假 5 小時半薪 → 406.25", () => {
    const b = run({ base: 37000, bonus: 0, minutes: 300, rate: 0.5, allowance: 2000 });
    expect(b.leaveHourlyBase).toBe(162.5);
    expect(b.leaveDeduction).toBeCloseTo(406.25, 2);
  });
  it("官方例：33,000 含全勤 3,000（實發 2,900）病假 1 日 → 扣 548.33，實發 32,352", () => {
    const b = run({ base: 30000, bonus: 3000, late: 1, minutes: 480, rate: 0.5 });
    expect(b.attendanceBonus).toBe(2900);
    expect(Math.round(30000 + b.attendanceBonus - b.leaveDeduction)).toBe(32352);
  });
  it("系統不因請假扣全勤：同例沒有遲到 → 全勤 3,000 照發、扣 550", () => {
    const b = run({ base: 30000, bonus: 3000, minutes: 480, rate: 0.5 });
    expect(b.attendanceBonus).toBe(3000);
    expect(b.leaveDeduction).toBe(550);
  });
  it("改版前已核准的快照（沒有 wageBase）→ 金額不變", () => {
    const b = run({ base: 37000, bonus: 0, minutes: 300, rate: 0.5, allowance: 2000, legacy: true });
    expect(b.leaveDeduction).toBeCloseTo((37000 / 240) * 5 * 0.5, 1);
    expect(b.leaveHourlyBase).toBeUndefined();
  });
});

describe("自動套用只認明確依據（2026-12-24 驗收）", () => {
  const custom = (name: string) => ({ code: "custom_x", name });
  it.each([
    "過年假", "新年假", "跨年假", "週年假", "特別假", "子女婚假", "兄弟姊妹婚假", "離婚假", "寵物喪假", "同事喪假", "喪假慰問假",
    "住院陪伴假", "育兒彈性工時", "育兒照顧假", "產檢陪同假", "半薪病假", "全薪病假", "病假（半薪）", "無薪事假", "工傷假", "職災假",
    "補休", "防疫照顧假", "疫苗接種假", "天然災害假", "謀職假", "生日假", "公出", "哺乳假", "家庭日", "心理假", "育嬰津貼",
  ])("%s 保留公司設定", (name) => {
    expect(statutoryLeaveKindOf(custom(name))).toBeNull();
  });
  it("彈性休假 code pto 不是特休", () => expect(statutoryLeaveKindOf({ code: "pto", name: "彈性休假" })).toBeNull());
  it.each([
    ["特別休假", "annual"], ["法定特休", "annual"], ["普通傷病假", "sick"], ["公傷病假", "occupational_injury"], ["事假（家庭照顧）", "family_care"],
    ["喪假(曾祖父母)", "bereavement_3"], ["喪假-兄弟姊妹", "bereavement_3"], ["祖父母喪假", "bereavement_6"], ["喪假（配偶之父母）", "bereavement_6"],
    ["喪假（父母、養父母、繼父母、配偶）", "bereavement_8"], ["流產假", "miscarriage_4w"], ["流產假（未滿3個月）", "miscarriage_short"],
    ["陪產假", "paternity"], ["育嬰留職停薪", "parental"],
  ] as const)("%s → %s", (name, kind) => expect(statutoryLeaveKindOf(custom(name))).toBe(kind));
  it("HR 指定（statutory_kind）優先於代碼與名稱", () => {
    expect(statutoryLeaveKindOf({ code: "custom_x", name: "半薪病假", statutory_kind: "sick" })).toBe("sick");
    expect(statutoryLeaveKindOf({ code: "personal", name: "事假", statutory_kind: "family_care" })).toBe("family_care");
  });
  it("可能相關的只列給 HR；已認得或無關的不列", () => {
    expect(suggestStatutoryKind(custom("半薪病假"))).toBe("sick");
    expect(suggestStatutoryKind(custom("工傷假"))).toBe("occupational_injury");
    expect(suggestStatutoryKind(custom("子女婚假"))).toBe("marriage");
    expect(suggestStatutoryKind(custom("寵物喪假"))).toBe("bereavement_8");
    expect(suggestStatutoryKind(custom("病假"))).toBeNull();
    expect(suggestStatutoryKind(custom("生日假"))).toBeNull();
    expect(suggestStatutoryKind(custom("補休"))).toBeNull();
  });
});

describe("給薪、期限、分娩日（2026-12-24 驗收）", () => {
  it("2027 年自動建立的流產假（主檔 0）不算公司優待：未滿 6 個月仍減半", () => {
    expect(favorableDeductRate("miscarriage_short", 0, 0.5, "2027-02-01")).toBe(0.5);
    expect(favorableDeductRate("miscarriage_short", 1, 0, "2027-02-01")).toBe(0);
    expect(favorableDeductRate("miscarriage_short", 0, 1, "2026-06-01")).toBe(0); // 2027 以前就給薪＝公司優待
  });
  it("婚假期限", () => {
    expect(leaveDeadlineNotice("marriage", "2026-10-11", ["2026-10-01", "2026-12-31"])).toBeNull();
    expect(leaveDeadlineNotice("marriage", "2026-10-11", ["2027-01-01"])).toContain("雇主同意");
    expect(leaveDeadlineNotice("marriage", "2025-10-11", ["2026-12-01"])).toContain("1 年");
    expect(leaveDeadlineNotice("marriage", "2026-10-11", ["2026-09-30"])).toContain("最早");
    expect(leaveDeadlineNotice("marriage", null, ["2026-10-01"])).toContain("沒有填");
  });
  it("陪產假期限：2026 為 15 日、2027 起 60 日；分娩前不檢查", () => {
    expect(leaveDeadlineNotice("paternity", "2026-12-01", ["2026-12-15"])).toBeNull();
    expect(leaveDeadlineNotice("paternity", "2026-12-01", ["2026-12-16"])).toContain("15 日");
    expect(leaveDeadlineNotice("paternity", "2026-12-20", ["2027-02-01"])).toBeNull();
    expect(leaveDeadlineNotice("paternity", "2026-12-20", ["2027-02-18"])).toContain("60 日");
    expect(leaveDeadlineNotice("paternity", "2027-03-01", ["2026-12-01"])).toBeNull();
    // 過渡：2027-01-01 時 15 日已過完 → 不適用 60 日
    expect(leaveDeadlineNotice("paternity", "2026-11-20", ["2027-01-04"])).toContain("15 日");
    expect(leaveDeadlineNotice("paternity", "2026-12-17", ["2027-01-04"])).toContain("15 日");
    expect(leaveDeadlineNotice("paternity", "2026-12-18", ["2027-01-04"])).toBeNull();
  });
  it("預產期與實際分娩日差一個月內＝同一次；喪假關係對應日數", () => {
    expect(sameBirth("2026-12-01", "2026-12-20")).toBe("same");
    expect(sameBirth("2026-12-01", "2027-02-20")).toBe("unsure");
    expect(sameBirth("2026-01-01", "2026-12-20")).toBe("different");
    expect(bereavementRelation("grandmother")?.days).toBe(6);
    expect(bereavementRelation("pet")).toBeNull();
  });
});

describe("沒有代碼的假別", () => {
  it("代碼空白或缺席時只看名稱，不會被當成育兒假", () => {
    for (const code of [undefined, null, ""]) {
      expect(statutoryLeaveKindOf({ name: "半薪病假", code })).toBeNull();
      expect(statutoryLeaveKindOf({ name: "生日假", code })).toBeNull();
      expect(statutoryLeaveKindOf({ name: "育兒假", code })).toBe("childcare_leave");
      expect(suggestStatutoryKind({ name: "半薪病假", code })).toBe("sick");
    }
  });
});
