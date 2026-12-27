/** 2026-11-17 業主回報「儲存薪資資料」按了沒反應：用那組實際值回歸。假資料。 */
import { describe, expect, it } from "vitest";
import {
  advancedFilledCount,
  buildSalaryPutBody,
  insuredBasisNote,
  isSalaryNotSet,
  residualHourlyWageNote,
  residualHoursNote,
  salaryFieldLayout,
  salaryFormFromStructure,
  type SalaryMethod,
} from "../salary-form";
import { salaryFormChanges } from "../salary-history";
import { salaryFormError, wageFieldsChanged } from "../salary-completeness";

// 既有資料：月薪制、本薪 null、時薪 0、日薪 null、勞健保有值；PostgREST numeric 以「數字」回來。
const loadedNumeric = {
  method: "monthly",
  base_salary: null,
  daily_wage: null,
  hourly_wage: 0,
  labor_insured_salary: 30300,
  health_insured_salary: 30300,
  pension_voluntary_rate: 0,
  pension_wage: null,
  pension_new_system: true,
  agreed_hours_per_week: null,
  agreed_days_per_week: null,
};

describe("salary-form：月薪制補本薪 42,000、時薪 0、勞健保 42,000、自提 0、勞退月提繳工資空", () => {
  it("舊寫法：數字直接進比對 → 丟 TypeError（就是按了沒反應的原因），現在已防呆", () => {
    // 修正後 numOrNull／sameAmount 都吃數字，不再丟錯
    expect(() =>
      salaryFormChanges(
        { baseSalary: "", laborGrade: 30300 as unknown as string, healthGrade: 30300 as unknown as string, pensionWage: "" },
        { baseSalary: "42000", laborGrade: "42000", healthGrade: "42000", pensionWage: "" },
      ),
    ).not.toThrow();
    expect(() =>
      wageFieldsChanged(
        { method: "monthly", baseSalary: "", dailyWage: "", hourlyWage: 0 as unknown as string },
        { method: "monthly", baseSalary: "", dailyWage: "", hourlyWage: 0 as unknown as string },
      ),
    ).not.toThrow();
  });

  it("載入一律轉字串；改值後前端檢查通過、會問生效日（本薪＋投保都有變）、body 正確", () => {
    const loaded = salaryFormFromStructure(loadedNumeric);
    expect(loaded).toMatchObject({ method: "monthly", baseSalary: "", hourlyWage: "0", laborGrade: "30300", pensionPct: "0", pensionWage: "" });
    const form = { ...loaded, baseSalary: "42000", laborGrade: "42000", healthGrade: "42000" };
    expect(salaryFormError(form)).toBeNull();
    expect(
      salaryFormChanges(
        { baseSalary: loaded.baseSalary, laborGrade: loaded.laborGrade, healthGrade: loaded.healthGrade, pensionWage: loaded.pensionWage },
        { baseSalary: form.baseSalary, laborGrade: form.laborGrade, healthGrade: form.healthGrade, pensionWage: form.pensionWage },
      ),
    ).toEqual({ base: true, insured: true });
    const body = buildSalaryPutBody(
      form,
      {
        wage: { method: loaded.method, baseSalary: loaded.baseSalary, dailyWage: loaded.dailyWage, hourlyWage: loaded.hourlyWage },
        pension: { wage: loaded.pensionWage, newSystem: loaded.pensionNewSystem },
        insured: { labor: loaded.laborGrade, health: loaded.healthGrade },
      },
      { effectiveDate: "2026-11-17", reason: null, note: null },
    );
    expect(body).toEqual({
      method: "monthly",
      baseSalary: 42000,
      dailyWage: null,
      hourlyWage: 0,
      agreedHoursPerWeek: null,
      laborInsuredSalary: 42000,
      healthInsuredSalary: 42000,
      pensionVoluntaryRate: 0,
      change: { effectiveDate: "2026-11-17", reason: null, note: null },
    });
  });

  it("月薪制時薪留空＝送 0（依本薪自動換算），不擋", () => {
    const form = { ...salaryFormFromStructure(loadedNumeric), baseSalary: "42000", hourlyWage: "" };
    expect(salaryFormError(form)).toBeNull();
    expect(buildSalaryPutBody(form, { wage: null, pension: { wage: "", newSystem: true }, insured: { labor: "", health: "" } }).hourlyWage).toBe(0);
  });

  it("numeric 字串（\"30300.00\"）也正常", () => {
    const f = salaryFormFromStructure({ ...loadedNumeric, labor_insured_salary: "30300.00", hourly_wage: "0.00", pension_voluntary_rate: "0.0000" });
    expect(f.laborGrade).toBe("30300");
    expect(f.hourlyWage).toBe("0");
    expect(f.pensionPct).toBe("0");
  });

  it("投保薪資：沒改不送、清空送 null（自動）、0 送 0（不在本公司投保）", () => {
    const f = salaryFormFromStructure(loadedNumeric);
    const loaded = { wage: null, pension: { wage: "", newSystem: true }, insured: { labor: f.laborGrade, health: f.healthGrade } };
    const same = buildSalaryPutBody(f, loaded);
    expect(same).not.toHaveProperty("laborInsuredSalary");
    expect(same).not.toHaveProperty("healthInsuredSalary");
    expect(buildSalaryPutBody({ ...f, laborGrade: "", healthGrade: "0" }, loaded)).toMatchObject({ laborInsuredSalary: null, healthInsuredSalary: 0 });
    expect(buildSalaryPutBody({ ...f, laborGrade: "0" }, { ...loaded, insured: { labor: "", health: "" } }).laborInsuredSalary).toBe(0);
  });
});

/* ── 2026-12-27：依計薪方式收合欄位，存檔內容不能變 ── */
const structures: Record<SalaryMethod, Record<string, unknown>> = {
  monthly: {
    method: "monthly", base_salary: "42000", daily_wage: null, hourly_wage: "0", agreed_hours_per_week: null, agreed_days_per_week: null,
    labor_insured_salary: "42000", health_insured_salary: "0", pension_voluntary_rate: "0.0300", pension_wage: 42000, pension_new_system: true,
  },
  by_attendance_days: {
    method: "by_attendance_days", base_salary: "30000", daily_wage: "1500.5", hourly_wage: "187.5", agreed_hours_per_week: null, agreed_days_per_week: null,
    labor_insured_salary: null, health_insured_salary: null, pension_voluntary_rate: null, pension_wage: null, pension_new_system: false,
  },
  hourly: {
    method: "hourly", base_salary: "28000", daily_wage: "1000", hourly_wage: "200", agreed_hours_per_week: "20", agreed_days_per_week: "4",
    labor_insured_salary: null, health_insured_salary: null, pension_voluntary_rate: "0", pension_wage: null, pension_new_system: true,
  },
};
const loadedOf = (f: ReturnType<typeof salaryFormFromStructure>) => ({
  wage: { method: f.method, baseSalary: f.baseSalary, dailyWage: f.dailyWage, hourlyWage: f.hourlyWage },
  pension: { wage: f.pensionWage, newSystem: f.pensionNewSystem },
  insured: { labor: f.laborGrade, health: f.healthGrade },
});

describe("載入 → 不改 → 存檔：送出內容與原本等值", () => {
  // 「不改」時原本的 body 只有這三鍵（工天數已拿掉，不送＝資料庫保留）。
  it.each([
    ["monthly", { agreedHoursPerWeek: null, pensionVoluntaryRate: 0.03 }],
    ["by_attendance_days", { agreedHoursPerWeek: null, pensionVoluntaryRate: null }],
    ["hourly", { agreedHoursPerWeek: 20, pensionVoluntaryRate: 0 }],
  ] as const)("%s", (method, expected) => {
    const f = salaryFormFromStructure(structures[method]);
    expect(buildSalaryPutBody(f, loadedOf(f))).toEqual(expected);
  });

  it.each(["monthly", "by_attendance_days", "hourly"] as const)("%s：整份重送（視為新建）→ 每個薪資欄位都等於資料庫原值", (method) => {
    const s = structures[method];
    const n = (v: unknown) => (v === null ? null : Number(v));
    const f = salaryFormFromStructure(s);
    const body = buildSalaryPutBody(f, { wage: null, pension: { wage: "x", newSystem: !f.pensionNewSystem }, insured: { labor: "-1", health: "-1" } });
    expect(body).toEqual({
      method, baseSalary: n(s.base_salary), dailyWage: n(s.daily_wage), hourlyWage: n(s.hourly_wage), agreedHoursPerWeek: n(s.agreed_hours_per_week),
      laborInsuredSalary: n(s.labor_insured_salary), healthInsuredSalary: n(s.health_insured_salary),
      pensionVoluntaryRate: n(s.pension_voluntary_rate), pensionWage: n(s.pension_wage), pensionNewSystem: s.pension_new_system,
    });
  });

  it("切換計薪方式：隱藏欄的既有值照樣送出，不會被清掉", () => {
    const f = salaryFormFromStructure(structures.monthly);
    expect(buildSalaryPutBody({ ...f, method: "hourly", hourlyWage: "250" }, loadedOf(f))).toMatchObject({ method: "hourly", baseSalary: 42000, hourlyWage: 250 });
  });
});

describe("salaryFieldLayout／advancedFilledCount", () => {
  const blank = (method: SalaryMethod) => salaryFormFromStructure({ method });
  const always = ["laborGrade", "healthGrade", "pensionWage", "pensionNewSystem"];

  it("空白表單：各計薪方式只露出用得到的欄，進階不展開", () => {
    expect(salaryFieldLayout(blank("monthly"))).toEqual({ main: ["baseSalary"], advanced: ["hourlyWage", ...always] });
    expect(salaryFieldLayout(blank("by_attendance_days"))).toEqual({ main: ["dailyWage", "hourlyWage", "baseSalary"], advanced: always });
    expect(salaryFieldLayout(blank("hourly"))).toEqual({ main: ["hourlyWage", "agreedHoursPerWeek"], advanced: always });
    for (const m of ["monthly", "by_attendance_days", "hourly"] as const) expect(advancedFilledCount(blank(m))).toBe(0);
  });

  it("用不到但有值的欄 → 列在進階並算已填；0 與空白不算", () => {
    const f = salaryFormFromStructure(structures.hourly);
    expect(salaryFieldLayout(f).advanced).toEqual(["baseSalary", "dailyWage", ...always]);
    expect(advancedFilledCount(f)).toBe(2);
    expect(advancedFilledCount(salaryFormFromStructure({ method: "monthly", hourly_wage: 0 }))).toBe(0);
    const switched = { ...blank("hourly"), agreedHoursPerWeek: "20", method: "monthly" as const };
    expect(salaryFieldLayout(switched).advanced).toContain("agreedHoursPerWeek");
  });

  it("投保 0（不在本公司投保）、月提繳工資、不適用新制 → 都算已填", () => {
    expect(advancedFilledCount(salaryFormFromStructure(structures.monthly))).toBe(3);
    expect(advancedFilledCount(salaryFormFromStructure(structures.by_attendance_days))).toBe(1);
  });

  it("任何有值的欄位一定在 main 或 advanced 裡", () => {
    for (const method of ["monthly", "by_attendance_days", "hourly"] as const) {
      const f = { ...salaryFormFromStructure(structures.hourly), method };
      const { main, advanced } = salaryFieldLayout(f);
      for (const k of ["baseSalary", "dailyWage", "hourlyWage", "agreedHoursPerWeek"] as const) expect([...main, ...advanced]).toContain(k);
    }
  });

  it("原本有值的欄位編輯到一半清空 → 不會消失", () => {
    const loaded = salaryFormFromStructure(structures.hourly);
    expect(salaryFieldLayout({ ...loaded, baseSalary: "" }, loaded).advanced).toContain("baseSalary");
  });
});

describe("算不出投保薪資與殘留欄位的提示", () => {
  const form = (o: Parameters<typeof salaryFormFromStructure>[0]) => salaryFormFromStructure(o);

  it("出勤天數制本薪空白、投保留空 → 明講勞健保會是 0；補本薪或兩項都自己填（含 0＝不投保）→ 不提示", () => {
    const base = { method: "by_attendance_days", daily_wage: 2000, hourly_wage: 250 };
    expect(insuredBasisNote(form(base))).toContain("算不出投保薪資，勞健保會是 0");
    expect(insuredBasisNote(form({ ...base, labor_insured_salary: 30300 }))).toContain("，健保會是 0");
    expect(insuredBasisNote(form({ ...base, base_salary: 42000 }))).toBeNull();
    expect(insuredBasisNote(form({ ...base, labor_insured_salary: 0, health_insured_salary: 30300 }))).toBeNull();
  });

  it("月薪制看本薪；時薪制要時薪與約定每週工時都有", () => {
    expect(insuredBasisNote(form({ method: "monthly", hourly_wage: 250 }))).toContain("本薪（月）沒填");
    expect(insuredBasisNote(form({ method: "monthly", base_salary: 42000 }))).toBeNull();
    expect(insuredBasisNote(form({ method: "hourly", hourly_wage: 250, base_salary: 42000 }))).toContain("約定每週工時");
    expect(insuredBasisNote(form({ method: "hourly", hourly_wage: 250, agreed_hours_per_week: 20 }))).toBeNull();
  });

  it("非時薪制殘留約定每週工時、月薪制殘留時薪 → 說明仍有作用", () => {
    expect(residualHoursNote(form({ method: "monthly", agreed_hours_per_week: 20 }))).toContain("20/40");
    expect(residualHoursNote(form({ method: "by_attendance_days", agreed_hours_per_week: 40 }))).toContain("全職請清空");
    expect(residualHoursNote(form({ method: "hourly", agreed_hours_per_week: 20 }))).toBeNull();
    expect(residualHoursNote(form({ method: "monthly" }))).toBeNull();
    expect(residualHourlyWageNote(form({ method: "monthly", hourly_wage: 250 }))).toContain("加班費");
    expect(residualHourlyWageNote(form({ method: "monthly", hourly_wage: 0 }))).toBeNull();
    expect(residualHourlyWageNote(form({ method: "hourly", hourly_wage: 250 }))).toBeNull();
  });

  it("讀取失敗：只有 404 當成還沒設定", () => {
    const err = (status?: number) => Object.assign(new Error("x"), { status });
    expect(isSalaryNotSet(err(404))).toBe(true);
    for (const e of [err(500), err(403), err(), new TypeError("Failed to fetch"), null]) expect(isSalaryNotSet(e)).toBe(false);
  });
});
