/**
 * 員工「薪資與勞健保」區表單（2026-11-17 修「儲存薪資資料」按了沒反應）：
 *   • salaryFormFromStructure：API 讀進來的薪資結構 → 表單字串。PostgREST 的 numeric 可能回數字，
 *     先前直接放進 state，存檔比對時對數字呼叫 .trim() 丟 TypeError，畫面沒有任何訊息就停住。
 *   • buildSalaryPutBody：表單 → PUT /salary/:id 的 body（純函式，測試用同一份）。
 *   • 約定每週工天數沒有任何計算會用，2026-12-27 起不在畫面、也不送（API 沒收到就不動資料庫既有值）。
 *   • 月薪制時薪 0／空白＝不另設，加班費與請假扣款依本薪自動換算（API 與引擎都不擋）。
 */
import { wageFieldsChanged, type WageFormValues } from "./salary-completeness";

/** 金額欄位 → 表單字串（null／undefined／非數字＝""）。 */
export function formStr(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  const s = String(v).trim();
  if (s === "") return "";
  const n = Number(s);
  return Number.isFinite(n) ? String(n) : s;
}

export interface SalaryStructureLike {
  method?: string | null;
  base_salary?: unknown;
  daily_wage?: unknown;
  hourly_wage?: unknown;
  agreed_hours_per_week?: unknown;
  labor_insured_salary?: unknown;
  health_insured_salary?: unknown;
  pension_voluntary_rate?: unknown;
  pension_wage?: unknown;
  pension_new_system?: boolean | null;
  labor_premium_override?: unknown;
  health_premium_override?: unknown;
  premium_override_reason?: string | null;
}

export type SalaryMethod = "monthly" | "by_attendance_days" | "hourly";

export interface SalaryFormState {
  method: SalaryMethod;
  baseSalary: string;
  dailyWage: string;
  hourlyWage: string;
  agreedHoursPerWeek: string;
  laborGrade: string;
  healthGrade: string;
  /** 勞退自提率（%）。 */
  pensionPct: string;
  pensionWage: string;
  pensionNewSystem: boolean;
  /** 手填每月自付額（空白＝系統計算；0＝不扣）；有手填一定要寫原因。 */
  laborPremium?: string;
  healthPremium?: string;
  premiumReason?: string;
}

export function salaryFormFromStructure(s: SalaryStructureLike): SalaryFormState {
  const method: SalaryMethod = s.method === "hourly" || s.method === "by_attendance_days" ? s.method : "monthly";
  const rate = s.pension_voluntary_rate;
  const rateNum = rate === null || rate === undefined || rate === "" ? null : Number(rate);
  const pw = Number(s.pension_wage);
  return {
    method,
    baseSalary: formStr(s.base_salary),
    dailyWage: formStr(s.daily_wage),
    hourlyWage: formStr(s.hourly_wage),
    agreedHoursPerWeek: formStr(s.agreed_hours_per_week),
    laborGrade: formStr(s.labor_insured_salary),
    healthGrade: formStr(s.health_insured_salary),
    pensionPct: rateNum !== null && Number.isFinite(rateNum) ? String(Math.round(rateNum * 10000) / 100) : "",
    pensionWage: s.pension_wage != null && Number.isFinite(pw) && pw > 0 ? String(pw) : "",
    pensionNewSystem: s.pension_new_system !== false,
    laborPremium: formStr(s.labor_premium_override),
    healthPremium: formStr(s.health_premium_override),
    premiumReason: s.premium_override_reason ?? "",
  };
}

export interface PremiumFormValues {
  labor: string;
  health: string;
  reason: string;
}

/** 手填勞健保自付額的檢查：只收 0 以上整數、有填就要寫原因。沒問題＝null。 */
export function premiumOverrideError(v: PremiumFormValues): string | null {
  for (const [name, raw] of [["勞保", v.labor], ["健保", v.health]] as const) {
    if (raw.trim() === "") continue;
    const n = Number(raw.trim());
    if (!Number.isInteger(n) || n < 0) return `手填${name}自付額請填 0 以上的整數，不手填就留空`;
  }
  if ((v.labor.trim() !== "" || v.health.trim() !== "") && v.reason.trim() === "") return "手填勞健保金額時，請寫原因";
  return null;
}

export interface SalaryPutBody {
  method?: SalaryMethod;
  baseSalary?: number | null;
  dailyWage?: number | null;
  hourlyWage?: number;
  agreedHoursPerWeek: number | null;
  laborInsuredSalary?: number | null;
  healthInsuredSalary?: number | null;
  pensionVoluntaryRate: number | null;
  pensionWage?: number | null;
  pensionNewSystem?: boolean;
  premiumOverride?: { labor: number | null; health: number | null; reason: string | null };
  change?: { effectiveDate: string; reason: string | null; note: string | null };
}

const num = (v: string): number | null => {
  const t = v.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

/**
 * 表單 → PUT body。計薪方式與三個薪資欄位沒改就不送這四欄（舊資料不完整時只改投保／勞退照樣存）。
 * 時薪空白送 0（月薪制＝依本薪自動換算）。投保薪資：空白＝null（依法定級距自動算）、0＝不在本公司投保、有值＝申報值；沒改就不送。
 */
export function buildSalaryPutBody(
  form: SalaryFormState,
  loaded: { wage: WageFormValues | null; pension: { wage: string; newSystem: boolean }; insured: { labor: string; health: string }; premium?: PremiumFormValues },
  change?: { effectiveDate: string; reason: string | null; note: string | null },
): SalaryPutBody {
  const wageChanged = wageFieldsChanged(loaded.wage, {
    method: form.method,
    baseSalary: form.baseSalary,
    dailyWage: form.dailyWage,
    hourlyWage: form.hourlyWage,
  });
  const labor = num(form.laborGrade);
  const health = num(form.healthGrade);
  const pct = num(form.pensionPct);
  const pensionWage = form.pensionWage.trim();
  const pensionWageNum = num(pensionWage);
  const premium = { labor: num(form.laborPremium ?? ""), health: num(form.healthPremium ?? ""), reason: (form.premiumReason ?? "").trim() };
  const before = loaded.premium ?? { labor: "", health: "", reason: "" };
  // 沒改就不送：migration 0221 未套用的環境存其他欄位才不會被擋。兩格都清空時原因一併清掉。
  const cleared = premium.labor === null && premium.health === null;
  const premiumChanged =
    premium.labor !== num(before.labor) || premium.health !== num(before.health) || (!cleared && premium.reason !== before.reason.trim());
  return {
    ...(wageChanged
      ? {
          method: form.method,
          baseSalary: num(form.baseSalary),
          dailyWage: num(form.dailyWage),
          hourlyWage: num(form.hourlyWage) ?? 0,
        }
      : {}),
    agreedHoursPerWeek: num(form.agreedHoursPerWeek),
    ...(labor !== num(loaded.insured.labor) ? { laborInsuredSalary: labor } : {}),
    ...(health !== num(loaded.insured.health) ? { healthInsuredSalary: health } : {}),
    pensionVoluntaryRate: pct === null ? null : pct / 100,
    ...(pensionWage !== loaded.pension.wage ? { pensionWage: pensionWageNum === null ? null : Math.round(pensionWageNum) } : {}),
    ...(form.pensionNewSystem !== loaded.pension.newSystem ? { pensionNewSystem: form.pensionNewSystem } : {}),
    ...(premiumChanged ? { premiumOverride: { labor: premium.labor, health: premium.health, reason: cleared ? null : premium.reason } } : {}),
    ...(change ? { change } : {}),
  };
}

/** 表單上會依計薪方式決定擺哪裡的欄位。 */
export type SalaryField =
  | "baseSalary"
  | "dailyWage"
  | "hourlyWage"
  | "agreedHoursPerWeek"
  | "laborGrade"
  | "healthGrade"
  | "pensionWage"
  | "pensionNewSystem";

type WageField = "baseSalary" | "dailyWage" | "hourlyWage" | "agreedHoursPerWeek";
const WAGE_FIELDS: readonly WageField[] = ["baseSalary", "dailyWage", "hourlyWage", "agreedHoursPerWeek"];

/** 各計薪方式一定要看到的欄位（出勤天數制的本薪／時薪是加班與請假扣款的基準）。 */
const MAIN_FIELDS: Record<SalaryMethod, readonly WageField[]> = {
  monthly: ["baseSalary"],
  by_attendance_days: ["dailyWage", "hourlyWage", "baseSalary"],
  hourly: ["hourlyWage", "agreedHoursPerWeek"],
};

const positive = (v: string): boolean => (num(v) ?? 0) > 0;

/**
 * 薪資表單的欄位擺放（2026-12-27）：main＝直接顯示；advanced＝收在「進階」。
 * 這個計薪方式用不到、但裡面有值的欄位一律列在 advanced（不清掉、看得到）；沒值的不出現。
 * `loaded`＝剛讀進來的表單：原本有值的欄位，編輯到一半清空時不會突然消失。
 */
export function salaryFieldLayout(form: SalaryFormState, loaded?: SalaryFormState | null): { main: SalaryField[]; advanced: SalaryField[] } {
  const main = MAIN_FIELDS[form.method];
  const extra = WAGE_FIELDS.filter(
    (f) =>
      !main.includes(f) &&
      ((form.method === "monthly" && f === "hourlyWage") || positive(form[f]) || (loaded ? positive(loaded[f]) : false)),
  );
  return { main: [...main], advanced: [...extra, "laborGrade", "healthGrade", "pensionWage", "pensionNewSystem"] };
}

/** 「進階」裡有幾項已填（> 0 就自動展開）。投保薪資填 0＝不在本公司投保，也算已填。 */
export function advancedFilledCount(form: SalaryFormState): number {
  const premiums = [form.laborPremium, form.healthPremium].filter((v) => (v ?? "").trim() !== "").length;
  return premiums + salaryFieldLayout(form).advanced.filter((f) => {
    if (f === "pensionNewSystem") return !form.pensionNewSystem;
    if (f === "laborGrade" || f === "healthGrade" || f === "pensionWage") return form[f].trim() !== "";
    return positive(form[f]);
  }).length;
}

/**
 * 投保薪資留空＝自動，但基數（時薪制＝時薪×約定每週工時，其他＝本薪）沒填就算不出來，計薪時投保薪資是 0。
 * 規則同 packages/rules 的 insuredBaseFor。算得出來、或兩項都自己填了＝null。只提示，不擋存檔。
 */
export function insuredBasisNote(form: SalaryFormState): string | null {
  const blank = [...(form.laborGrade.trim() === "" ? ["勞"] : []), ...(form.healthGrade.trim() === "" ? ["健"] : [])];
  if (blank.length === 0) return null;
  const hourly = form.method === "hourly";
  if (hourly ? positive(form.hourlyWage) && positive(form.agreedHoursPerWeek) : positive(form.baseSalary)) return null;
  const missing = hourly ? "時薪與約定每週工時" : "本薪（月）";
  return `${missing}沒填，算不出投保薪資，${blank.join("")}保會是 0。請補上${missing}，或在「進階」自己填投保薪資。`;
}

/** 非時薪制卻留著「約定每週工時」：假別額度照樣會看它（packages/rules 的 partTimeFactor，未滿 40 小時按比例）。 */
export function residualHoursNote(form: SalaryFormState): string | null {
  if (form.method === "hourly" || !positive(form.agreedHoursPerWeek)) return null;
  return (num(form.agreedHoursPerWeek) ?? 0) < 40
    ? `假別額度仍會按 ${form.agreedHoursPerWeek.trim()}/40 小時的比例折算；全職請清空。`
    : "未滿 40 小時才會按比例折算假別額度；全職請清空。";
}

/** 月薪制卻留著時薪：加班費與請假扣款會用這個時薪，不是由本薪換算。 */
export function residualHourlyWageNote(form: SalaryFormState): string | null {
  return form.method === "monthly" && positive(form.hourlyWage) ? "加班費與請假扣款會用這個時薪計算，不是由本薪換算；沒有另訂時薪請清空。" : null;
}

/** GET /salary/:id 失敗時：只有 404＝確定還沒設定過薪資（可用空白表單）；其他錯誤（斷線、500、權限）都是「沒讀到」。 */
export function isSalaryNotSet(err: unknown): boolean {
  return (err as { status?: unknown } | null | undefined)?.status === 404;
}
