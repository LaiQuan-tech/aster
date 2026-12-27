/**
 * 規則版本歷史檢視／比對（M9）＋ 2026-09-23 需求補齊新增的規則鍵型別。
 *
 * 對應後端：
 *   apps/api/src/routes/rule-config.ts   GET /rule-config/versions?full=1
 *   packages/rules/src/rules-schema.ts   overtime.basis / monthlyCapHours / beyondCap、
 *                                        leave.annualLeave*、insurance.brackets
 *
 * 為什麼另開一支而不是塞進 `lib/admin-api.ts`：admin-api 的 `RuleConfig` 是 2026-08
 * 就定形的鏡射型別，多個工作包同時在動它；新鍵一律在這裡用「擴充型別」疊上去
 * （`RuleConfigExt`），admin-api 的 `saveRuleConfig(config)` 照收（結構相容），
 * 兩邊不必同時改。型別同樣是手抄 @hr/rules 的 zod schema（web 不吃 @hr/rules）。
 */
import { apiFetch } from "./api-client";
import type { RuleConfig, RuleConfigOvertime, RuleConfigVersion } from "./admin-api";

/* ---------------------------------------------------------------- 新規則鍵 --- */

/** 加班起算基準：法定每日正常工時（8 小時）／班表淨工時。 */
export type OvertimeBasis = "regularHours" | "shift";
/** 月加班超過上限後：超額另行給付（不進薪資單）／只警示。 */
export type OvertimeBeyondCap = "settle_separately" | "warn" | "pay_in_month";
/** 例假出勤加發：只算法定／max(法定, 休息日規則同分鐘)。省略 = max_rest_day。 */
export type RegularLeavePay = "statutory" | "max_rest_day";
/** 國定假日出勤加發：做 1 給 8／max(做 1 給 8, 平日倍率 × 整段工時)。省略 = statutory。 */
export type FixedHolidayPay = "statutory" | "max_weekday";
/** 假別年度：到職日週年制／曆年制。 */
export type AnnualLeaveBasis = "anniversary" | "calendar";

export interface AnnualLeaveTier {
  /** 年資滿幾個月。 */
  minMonths: number;
  /** 給幾天（發放時 × payroll.dailyRegularHours 轉小時）。 */
  days: number;
}

export interface AnnualLeaveIncrement {
  afterMonths: number;
  perYearDays: number;
  maxDays: number;
}

export interface RuleConfigLeave {
  annualLeaveBasis?: AnnualLeaveBasis;
  annualLeaveTable?: AnnualLeaveTier[];
  annualLeaveIncrement?: AnnualLeaveIncrement;
  /** 特休對應的 leave_types.code。 */
  annualLeaveTypeCode?: string;
}

/** 一組投保級距（含生效日）；labor／health 各一串由小到大的投保薪資。 */
export interface InsuranceBracketSet {
  effectiveFrom: string;
  labor: number[];
  health: number[];
}

export interface RuleConfigInsurance {
  labor: { rate: number; employeeShare: number };
  health: { rate: number; employeeShare: number };
  brackets?: InsuranceBracketSet[];
}

export interface RuleConfigOvertimeExt extends RuleConfigOvertime {
  /** 省略 = regularHours。 */
  basis?: OvertimeBasis;
  /** 月加班上限（小時）；省略 = 40（法定 46）。 */
  monthlyCapHours?: number;
  /** 省略 = settle_separately。 */
  beyondCap?: OvertimeBeyondCap;
  /** 省略 = max_rest_day（2026-10-17 驗收修正）。 */
  regularLeavePay?: RegularLeavePay;
  /** 省略 = statutory。 */
  fixedHolidayPay?: FixedHolidayPay;
  /** 國定假日計價來源：legal（省略）＝法定、rule＝照規則設定。表單沒有這一欄，存檔時原樣保留。 */
  holidayPricing?: "legal" | "rule";
  /** 2026-11 加班事前核准制：未核准的假日／延長工時出勤列為異常（overtime_unapproved）。省略 = false。 */
  requirePreApproval?: boolean;
  /** 2026-12-24 未核准的加班不計入薪資（有勞動法風險）。省略 = false。 */
  excludeUnapproved?: boolean;
  /** 2026-11-11 全勤獎金計入月薪制加班費基數（當月實發淨額）。省略 = true。 */
  includeAttendanceBonus?: boolean;
}

/**
 * `RuleConfig` 加上本次新增的鍵。可以直接餵給 `saveRuleConfig`（欄位是 schema 認得的
 * optional 鍵，後端 parseRuleConfig 會驗）。
 */
/** 雇主勞退提撥（2026-11-08）：employerRate 以比例儲存（0.06＝6%），允許 0.06–1；省略＝6%。 */
export interface RuleConfigPension {
  employerRate?: number;
  /** 勞退月提繳分級表（含生效日）；2026-12-24 起由系統依薪資月份套用內建版，這裡的值不再採用。 */
  wageBrackets?: { effectiveFrom: string; levels: number[] }[];
  /** 勞工自提基數（2026-12-11）：省略／pension_wage＝月提繳工資；labor_insured＝勞保投保薪資。 */
  selfContribBase?: "pension_wage" | "labor_insured";
}

/** 固定津貼課稅（2026-11-08）：伙食費每月免稅額（整數元）；省略＝3,000。 */
export interface RuleConfigAllowance {
  mealTaxFreeMonthly?: number;
}

/**
 * 出勤設定（attendance）。表單只編「時薪制出勤口徑」兩個鍵（2026-12-11），其餘（defaultLunch／flex）原樣保留。
 * 兩個鍵都只對薪資結構為時薪制的員工生效。
 */
export interface RuleConfigAttendance {
  defaultLunch?: { start: string; minutes: number };
  flex?: { startFrom: string; startUntil: string; workMinutes: number; effectiveFrom?: string } | null;
  /** 省略＝overlap（扣在班區間與午休的重疊）；full_span_only＝跨過整段午休才扣整段。 */
  hourlyLunchDeductMode?: "overlap" | "full_span_only";
  /** true＝彈性上班 08:00 前的打卡照實計入工時（午休照扣）；省略＝false。 */
  hourlyIgnoreFlexStartCutoff?: boolean;
  /** 休息日／例假／國定假日連續工作滿 N 分後扣休息（只扣超過的部分）（2026-12-24）；省略＝240／30、2027-01-01 起；null＝關閉。 */
  offDayBreak?: { everyMinutes: number; breakMinutes: number; effectiveFrom: string } | null;
}

/** 時薪制本俸逐日取整（payroll.hourlyDailyRounding，2026-12-11）；省略＝照分鐘計。 */
export interface RuleConfigHourlyDailyRounding {
  unitMinutes: number;
  mode: "floor" | "ceil" | "round";
}

export interface RuleConfigExt extends Omit<RuleConfig, "overtime" | "insurance" | "payroll"> {
  overtime: RuleConfigOvertimeExt;
  payroll: RuleConfig["payroll"] & {
    hourlyDailyRounding?: RuleConfigHourlyDailyRounding;
    /** Excel 計算口徑與出勤統計表版型的套用範圍：'hourly'（省略）＝時薪制、'all'＝全部員工。 */
    excelCalcAppliesTo?: "hourly" | "all";
    /** 出勤統計表「給付日期」＝次月幾日（2026-12-11）；省略＝不顯示。 */
    payDay?: { hourly?: number; monthly?: number };
  };
  attendance?: RuleConfigAttendance;
  insurance?: RuleConfigInsurance;
  leave?: RuleConfigLeave;
  pension?: RuleConfigPension;
  allowance?: RuleConfigAllowance;
}

/** 把 admin-api 的 `RuleConfig` 當成擴充型別看（執行期同一個物件，只是型別收窄）。 */
export function asExtConfig(config: RuleConfig): RuleConfigExt {
  return config as unknown as RuleConfigExt;
}

/* ------------------------------------------------- 版本歷史（?full=1） --- */

export interface RuleConfigVersionFull extends RuleConfigVersion {
  /** 該版的規則內容；`configValid: false` 代表舊版 DSL 已不合現行 schema，內容原樣回傳。 */
  config: RuleConfig | null;
  configValid: boolean;
  /**
   * v0（系統預設）：2026-09-23 起後端在清單最前面多回一筆
   * `{ version: 0, isDefault: true, effectiveFrom: null, createdAt: null, active: <沒有任何版本時 true>, config: <系統預設規則> }`，
   * 讓只有 v1 的租戶也比對得出「改了什麼」。舊回應沒有這個欄位（normalizeRuleVersions 會補）。
   */
  isDefault?: boolean;
}

/** v0（系統預設）判定：後端標 isDefault，或 version 是 0（舊回應不會有 0 版）。 */
export function isDefaultRuleVersion(v: Pick<RuleConfigVersionFull, "version" | "isDefault">): boolean {
  return v.isDefault === true || v.version === 0;
}

/** 清單／下拉的版本標籤：`v3`；系統預設是 `v0（系統預設）`。 */
export function ruleVersionLabel(v: Pick<RuleConfigVersionFull, "version" | "isDefault">): string {
  return isDefaultRuleVersion(v) ? "v0（系統預設）" : `v${v.version}`;
}

/**
 * 整理版本清單：一律新版在前（v0 系統預設排最後，不管後端把它放在陣列哪裡）、補 isDefault、
 * v0 沒帶 configValid 時視為有效（有 config 就能檢視／比對）。對沒有 v0 的舊回應也同樣適用。
 */
export function normalizeRuleVersions(rows: RuleConfigVersionFull[]): RuleConfigVersionFull[] {
  return rows
    .map((row) => ({
      ...row,
      isDefault: isDefaultRuleVersion(row),
      configValid: typeof row.configValid === "boolean" ? row.configValid : row.config != null,
    }))
    .sort((a, b) => b.version - a.version);
}

/**
 * 版本歷史＋每一版的內容（M9）。後端預設不帶 config（版本一多會很肥），要比對才加 full。
 * 回傳已經過 normalizeRuleVersions（新版在前、v0 在最後）。
 */
export async function getRuleConfigVersionsFull() {
  const rows = await apiFetch<RuleConfigVersionFull[]>("/rule-config/versions?full=1");
  return normalizeRuleVersions(Array.isArray(rows) ? rows : []);
}

/* ---------------------------------------------------------- 存檔底稿 --- */

/** 有版本號的生效日；沒有（舊資料）＝很久以前，與後端選版相同。 */
const effectiveOf = (v: Pick<RuleConfigVersionFull, "effectiveFrom">) => v.effectiveFrom ?? "1900-01-01";

/**
 * `date`（YYYY-MM-DD）所屬月份實際生效的那一版——與後端 services/payroll-inputs pickRuleConfigVersion 同一條規則：
 * 生效日在該月底以前的取最晚一筆，同日取版本號最大；都沒有、或那一版內容已不合格式 → v0（系統預設）。
 * 畫面存檔以這一版為底、只改動過的欄位，已排定、還沒生效的其他修改才不會被蓋掉。
 */
export function ruleVersionInForce(versions: readonly RuleConfigVersionFull[], date: string): RuleConfigVersionFull | null {
  const month = date.slice(0, 7);
  const picked = versions
    .filter((v) => !isDefaultRuleVersion(v) && effectiveOf(v).slice(0, 7) <= month)
    .sort((a, b) => effectiveOf(b).localeCompare(effectiveOf(a)) || b.version - a.version)[0];
  if (picked?.config && picked.configValid) return picked;
  return versions.find((v) => isDefaultRuleVersion(v) && v.config) ?? null;
}

/**
 * `date` 所屬月份之後，每個月會換上的版本（由近到遠；同月只留實際採用的那一筆）。
 * 選版以月為單位：生效日在本月稍晚的版本，這個月就已經採用，不算「之後」。
 */
export function scheduledVersions(versions: readonly RuleConfigVersionFull[], date: string): RuleConfigVersionFull[] {
  const months = new Set(versions.filter((v) => !isDefaultRuleVersion(v) && v.effectiveFrom).map((v) => v.effectiveFrom!.slice(0, 7)));
  return [...months]
    .filter((m) => m > date.slice(0, 7))
    .sort()
    .map((m) => ruleVersionInForce(versions, `${m}-01`))
    .filter((v): v is RuleConfigVersionFull => v !== null && !isDefaultRuleVersion(v));
}

/**
 * 要讓 `month`（YYYY-MM）整個月採用新版，生效日該填哪一天：平常是 1 日；同月已有較晚生效日的版本時，
 * 填 1 日會輸給它，要填同一天（同日取版號大的）。`after`＝那個版本。
 */
export function effectiveDateForMonth(versions: readonly RuleConfigVersionFull[], month: string): { date: string; after: RuleConfigVersionFull | null } {
  const first = `${month}-01`;
  const after = versions
    .filter((v) => !isDefaultRuleVersion(v) && v.effectiveFrom?.slice(0, 7) === month && v.effectiveFrom > first)
    .sort((a, b) => b.effectiveFrom!.localeCompare(a.effectiveFrom!) || b.version - a.version)[0];
  return { date: after?.effectiveFrom ?? first, after: after ?? null };
}

/* ---------------------------------------------------------- 版本比對 --- */

/** 攤平後的一列：`overtime.rules[0].multiplier` → `1.334`。 */
export type FlatConfig = Record<string, string>;

function formatLeaf(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/**
 * 把規則物件攤平成 `路徑 → 值`。陣列用 `[i]`，物件用 `.key`；葉節點（純值、null、
 * 空物件／空陣列）直接轉字串。比對兩版時只要比同一組 key 的字串值就好，不必遞迴 diff。
 */
export function flattenConfig(value: unknown, prefix = ""): FlatConfig {
  const out: FlatConfig = {};
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out[prefix || "(root)"] = "[]";
      return out;
    }
    value.forEach((item, i) => Object.assign(out, flattenConfig(item, `${prefix}[${i}]`)));
    return out;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      out[prefix || "(root)"] = "{}";
      return out;
    }
    for (const [k, v] of entries) Object.assign(out, flattenConfig(v, prefix ? `${prefix}.${k}` : k));
    return out;
  }
  out[prefix || "(root)"] = formatLeaf(value);
  return out;
}

export interface ConfigDiffRow {
  path: string;
  /** 基準版的值；`null` ＝ 這個鍵在基準版不存在。 */
  a: string | null;
  /** 比較版的值；`null` ＝ 這個鍵在比較版不存在。 */
  b: string | null;
  kind: "changed" | "added" | "removed";
}

export interface ConfigDiff {
  rows: ConfigDiffRow[];
  /** 兩邊相同的鍵數（畫面上只列差異，這個數字用來說「其餘 N 項相同」）。 */
  sameCount: number;
}

/**
 * 兩版規則的差異（只回不一樣的鍵，依路徑排序）。「不存在」與「值是 null」是兩件事，
 * 所以用 `null` 代表缺鍵、字串 `"null"` 代表值就是 null。
 */
export function diffConfigs(a: unknown, b: unknown): ConfigDiff {
  const fa = flattenConfig(a);
  const fb = flattenConfig(b);
  const paths = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort();
  const rows: ConfigDiffRow[] = [];
  let sameCount = 0;
  for (const path of paths) {
    const inA = Object.prototype.hasOwnProperty.call(fa, path);
    const inB = Object.prototype.hasOwnProperty.call(fb, path);
    if (inA && inB && fa[path] === fb[path]) {
      sameCount += 1;
      continue;
    }
    rows.push({
      path,
      a: inA ? fa[path] : null,
      b: inB ? fb[path] : null,
      kind: !inA ? "added" : !inB ? "removed" : "changed",
    });
  }
  return { rows, sameCount };
}
