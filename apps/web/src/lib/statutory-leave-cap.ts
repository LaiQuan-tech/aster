/**
 * 法定假別額度（2026-12-08 業主：事假、家庭照顧假、育嬰假、婚假依法有上限，簽核卡／員工假勤餘額／後台都要看得到
 * 「已請／剩餘」，超過只提示、不擋）。API 端 apps/api/src/services/statutory-leave-cap.ts 是同一套規則（各自的 build 邊界，各寫一份）。
 *
 * ── 適用條件 ────────────────────────────────────────────────────────
 * 只在該假別「沒有 HR 設定的額度桶」時套用（桶 entitled＋deferred ≤ 0，即 leave-balance-cap 的「不限額」）。
 * HR 若已在 leave_balances 給了額度（entitled > 0），沿用既有「有額度一律擋」的規則（HR 明確設定為準）。
 * 法定額度**只提示不擋**：送單／核准都不回 400／409（法規允許勞資協商、以特休抵充等）。
 *
 * ── 假別判斷 ────────────────────────────────────────────────────────
 *   1. 先看 leave_types.statutory_kind（migration 0102）：有值就以它為準——是本檔四種之一 → 該種；
 *      是其他值（sick／menstrual）→ 不是法定額度假別，不再比對名稱。
 *   2. 沒有值才用名稱／code 推斷（fallback）。名稱含「留職停薪」「留停」「津貼」→ 不算（育嬰留停、津貼不是請假額度）。
 *      • 家庭照顧假 family_care：名稱含「家庭照顧」，或 code＝family_care（不認 code family、「家庭日」）。
 *        名稱同時含「事假」與「家庭照顧」→ 判為家庭照顧假。
 *      • 事假 personal：名稱（去空白）以「事假」開頭，或 code＝personal／personal_leave。
 *      • 育嬰假 parental：名稱含「育嬰」或「育兒」，或 code＝parental／childcare（_leave）。
 *      • 婚假 marriage：名稱含「婚假」，或 code＝marriage（_leave）。
 *
 * ── 育嬰假「整日」──────────────────────────────────────────────────────
 * 以**班別整天工時**為準（與 ESS 請假表單「整天」同一來源：租戶最早建立的班別的 (下班−上班−休息)/60，
 * 見 API services/full-day-hours.ts；web 用 lib/leave-hours.shiftWorkHours(defaultShift)）；取不到班別才退回 payroll.dailyRegularHours。
 * 每一段時數 ≥ 整天工時才算整日（7.5h 班請 7.5h ＝整日；9h 班請 8h ＝不是）。
 *
 * ── 額度（日 × 每日工時 payroll.dailyRegularHours；年度＝曆年，與事假等記帳桶的曆年桶一致）──
 *   • 事假：勞工請假規則第 7 條，一年 14 日；家庭照顧假（性平法第 20 條）併入事假計算——事假的已請／簽核中
 *     含家庭照顧假的時數。
 *   • 家庭照顧假：自身一年 7 日，同時吃事假 14 日；剩餘取兩者較緊的那一個。可按小時請（請假規則第 7 條第 2 項，
 *     2026/1/1 起）；全勤只看遲到（payroll-engine attendance_bonus），請假本來就不扣全勤。
 *   • 育嬰假：請假日期 ≤ 2026-12-31「以日申請上限 30 日」；2027-01-01 起「育兒假 60 日」（性平法新制，每名子女 60 日）。
 *     系統沒有子女資料 → 依員工曆年合計、不分子女；多子女由 HR 人工判斷。最小單位是「日」：送單非整日 → 400
 *     parental_leave_whole_days（見 checkParentalWholeDays）；既有非整日紀錄不改，只在簽核卡標「單位不合規」。
 *   • 婚假：勞工請假規則第 2 條，2026-10-01 起 14 日（之前 8 日），依請假起日判斷。系統沒有「每次結婚」的事件資料，
 *     以曆年累計近似。
 *   • 喪假（2026-12-11）：勞工請假規則第 3 條依親屬關係分三項假別（bereavement_8／_6／_3，見 API
 *     services/statutory-leave-presets.ts）：父母、養父母、繼父母、配偶 8 日；祖父母、子女、配偶之父母 6 日；
 *     曾祖父母、兄弟姊妹、配偶之祖父母 3 日。法定是「每次喪事」，系統沒有事件資料 → 以曆年累計近似（同年兩次喪事會超過，只提示）。
 *     名稱判斷：含「喪假」→ 名稱含 曾祖／兄弟／姊妹／姐妹 或「3日」→ 3 日；含 祖父母／子女／配偶之父母 或「6日」→ 6 日；其他 → 8 日。
 *   • 產檢假（性平法第 15 條）7 日、陪產檢及陪產假 7 日（2026-12-02 修正公布改 14 日，施行日未定，未改）。
 *     公假、公傷病假依實際需要、產假 8 週依曆連續計算 → 不設額度。
 */

import { balanceBucketFor, type BalanceBucketLike } from "./request-forms";
import { formatLeaveDuration, formatLeaveRemaining } from "./leave-duration";

export type StatutoryCapKind =
  | "personal"
  | "family_care"
  | "parental"
  | "marriage"
  | "bereavement_8"
  | "bereavement_6"
  | "bereavement_3"
  | "prenatal"
  | "paternity";

export const PERSONAL_LEAVE_DAYS = 14;
export const FAMILY_CARE_LEAVE_DAYS = 7;
export const PARENTAL_LEAVE_DAYS_BY_DAY = 30;
export const PARENTAL_LEAVE_DAYS_2027 = 60;
export const PARENTAL_LEAVE_2027_FROM = "2027-01-01";
export const MARRIAGE_LEAVE_DAYS_OLD = 8;
export const MARRIAGE_LEAVE_DAYS_NEW = 14;
export const MARRIAGE_LEAVE_NEW_FROM = "2026-10-01";
export const PRENATAL_LEAVE_DAYS = 7;
export const PATERNITY_LEAVE_DAYS = 7;

export const PARENTAL_LEAVE_WHOLE_DAYS = "parental_leave_whole_days";
export const PARENTAL_LEAVE_WHOLE_DAYS_MESSAGE = "育嬰假須以日申請；臨時照顧小孩請改請家庭照顧假（可按小時）";

const KINDS: ReadonlySet<string> = new Set([
  "personal",
  "family_care",
  "parental",
  "marriage",
  "bereavement_8",
  "bereavement_6",
  "bereavement_3",
  "prenatal",
  "paternity",
]);


/**
 * 喪假名稱看得出哪一種親屬關係 → 8／6／3；泛用「喪假」（看不出來）→ null。
 * 法定假別一鍵補齊（API statutory-leave-presets）用同一套判斷：null 的泛用喪假視為三項都已存在、不再新增；
 * 上限提醒對泛用喪假用最寬的 8 日（只提醒、不擋）。
 */
export function bereavementDaysOfName(name: string): 8 | 6 | 3 | null {
  if (!/喪假/.test(name)) return null
  if (/曾祖|兄弟|姊妹|姐妹|(^|[^0-9])3\s*日|三日/.test(name)) return 3
  if (/祖父母|子女|配偶之父母|(^|[^0-9])6\s*日|六日/.test(name)) return 6
  if (/父母|配偶|(^|[^0-9])8\s*日|八日/.test(name)) return 8
  return null
}
/** 假別 → 法定額度種類；不是這四種 → null（規則見檔頭「假別判斷」）。 */
export function statutoryCapKindOf(
  type:
    | { code?: string | null; name?: string | null; statutory_kind?: string | null; statutoryKind?: string | null }
    | null
    | undefined,
): StatutoryCapKind | null {
  if (!type) return null;
  const declared = (type.statutory_kind ?? type.statutoryKind ?? "").trim();
  if (declared) return KINDS.has(declared) ? (declared as StatutoryCapKind) : null;
  const name = (type.name ?? "").replace(/\s+/g, "");
  const code = (type.code ?? "").trim();
  if (/留職停薪|留停|津貼/.test(name)) return null;
  if (/家庭照顧/.test(name) || /^family_care$/i.test(code)) return "family_care";
  if (/^事假/.test(name) || /^personal(_leave)?$/i.test(code)) return "personal";
  if (/育嬰|育兒/.test(name) || /^(parental|childcare)(_leave)?$/i.test(code)) return "parental";
  if (/婚假/.test(name) || /^marriage(_leave)?$/i.test(code)) return "marriage";
  const bereavementCode = /^bereavement_([863])$/i.exec(code);
  if (bereavementCode) return `bereavement_${bereavementCode[1]}` as StatutoryCapKind;
  if (/喪假/.test(name)) return `bereavement_${bereavementDaysOfName(name) ?? 8}` as StatutoryCapKind
  if (/陪產/.test(name) || /^paternity(_leave)?$/i.test(code)) return "paternity";
  if (/^產檢/.test(name) || /^prenatal(_leave)?$/i.test(code)) return "prenatal";
  return null;
}

/** 法定日數（dateKey＝請假起日 YYYY-MM-DD）。 */
export function statutoryCapDays(kind: StatutoryCapKind, dateKey: string): number {
  switch (kind) {
    case "personal":
      return PERSONAL_LEAVE_DAYS
    case "family_care":
      return FAMILY_CARE_LEAVE_DAYS
    case "parental":
      return dateKey >= PARENTAL_LEAVE_2027_FROM ? PARENTAL_LEAVE_DAYS_2027 : PARENTAL_LEAVE_DAYS_BY_DAY
    case "marriage":
      return dateKey >= MARRIAGE_LEAVE_NEW_FROM ? MARRIAGE_LEAVE_DAYS_NEW : MARRIAGE_LEAVE_DAYS_OLD
    case "bereavement_8":
      return 8
    case "bereavement_6":
      return 6
    case "bereavement_3":
      return 3
    case "prenatal":
      return PRENATAL_LEAVE_DAYS
    case "paternity":
      return PATERNITY_LEAVE_DAYS
  }
}

/** 額度說明文字（畫面括號內）。 */
export function statutoryCapLabel(kind: StatutoryCapKind, dateKey: string): string {
  switch (kind) {
    case "personal":
      return "法定事假一年 14 日，含家庭照顧假"
    case "family_care":
      return "法定家庭照顧假一年 7 日，併入事假 14 日計算"
    case "parental":
      return dateKey >= PARENTAL_LEAVE_2027_FROM ? "育兒假 60 日" : "以日申請上限 30 日"
    case "marriage":
      return `法定婚假 ${statutoryCapDays("marriage", dateKey)} 日`
    case "bereavement_8":
    case "bereavement_6":
    case "bereavement_3":
      return `法定喪假 ${statutoryCapDays(kind, dateKey)} 日（依親屬關係）`
    case "prenatal":
      return `法定產檢假 ${PRENATAL_LEAVE_DAYS} 日`
    case "paternity":
      return `法定陪產檢及陪產假 ${PATERNITY_LEAVE_DAYS} 日`
  }
}

/** 法定額度（小時）。 */
export function statutoryCapHours(kind: StatutoryCapKind, dateKey: string, hoursPerDay: number): number {
  const hpd = hoursPerDay > 0 ? hoursPerDay : 8
  return Math.round(statutoryCapDays(kind, dateKey) * hpd * 100) / 100
}

/**
 * 是否「以日」請（育嬰假用）：有 segments → 每一段時數都 ≥ 整天工時；沒有 segments → 總時數是正的整日倍數。
 * fullDayHours＝班別整天工時（ESS：shiftWorkHours(defaultShift)；取不到班別才用每日工時）。0.01 小時容差。
 */
export function isWholeDayLeave(
  input: { hours?: number | string | null; segments?: unknown },
  fullDayHours: number,
): boolean {
  const hpd = fullDayHours > 0 ? fullDayHours : 8
  const EPS = 0.01
  if (Array.isArray(input.segments) && input.segments.length > 0) {
    return input.segments.every((s) => {
      const h = Number((s as { hours?: unknown } | null)?.hours)
      return Number.isFinite(h) && h >= hpd - EPS
    })
  }
  const total = Number(input.hours)
  if (!Number.isFinite(total) || total <= 0) return false
  const days = total / hpd
  return Math.abs(days - Math.round(days)) * hpd <= EPS && Math.round(days) >= 1
}

/* ─────────────── web：從員工自己的餘額桶算法定額度（ESS 送單提示、我的假別額度） ─────────────── */


const r2 = (n: number) => Math.round(n * 100) / 100;
const n0 = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

export interface StatutoryQuota {
  kind: StatutoryCapKind;
  /** 法定額度（小時；事假＝14 日池、家庭照顧假＝自身 7 日）。 */
  capHours: number;
  label: string;
  /** 已請（事假＝事假＋家庭照顧假合計）。 */
  usedHours: number;
  /** 剩餘（家庭照顧假取自身 7 日與事假 14 日較緊者）；負數＝超過額度。 */
  remainingHours: number;
  /** 事假：已請裡屬家庭照顧假的時數。 */
  familyCareHours: number;
}

/**
 * 某假別在 dateKey 的法定額度；不是法定假別、或該假別有 HR 設定的額度桶（entitled＋deferred > 0，走既有硬擋）→ null。
 * 只看已核准（桶的 used）；簽核中的單前端看不到，簽核卡（API）會另外算進簽核中。
 */
export function statutoryQuotaFor(
  balances: readonly BalanceBucketLike[],
  types: ReadonlyArray<{ id: string; code?: string | null; name?: string | null }>,
  leaveTypeId: string,
  dateKey: string,
  hoursPerDay?: number,
): StatutoryQuota | null {
  const type = types.find((t) => t.id === leaveTypeId);
  const kind = statutoryCapKindOf(type);
  if (!kind) return null;
  const hpd = hoursPerDay && hoursPerDay > 0 ? hoursPerDay : 8;
  const own = balanceBucketFor(balances, leaveTypeId, dateKey);
  if (own && n0(own.entitled) + n0(own.deferred) > 0.001) return null;
  const usedOf = (id: string) => n0(balanceBucketFor(balances, id, dateKey)?.used);
  const ownUsed = usedOf(leaveTypeId);
  const capOwn = statutoryCapHours(kind, dateKey, hpd);
  const label = statutoryCapLabel(kind, dateKey);
  if (kind === "personal" || kind === "family_care") {
    let poolUsed = 0;
    let famUsed = 0;
    for (const t of types) {
      const k = statutoryCapKindOf(t);
      if (k !== "personal" && k !== "family_care") continue;
      const u = usedOf(t.id);
      poolUsed += u;
      if (k === "family_care") famUsed += u;
    }
    const poolCap = statutoryCapHours("personal", dateKey, hpd);
    if (kind === "personal") {
      return { kind, capHours: poolCap, label, usedHours: r2(poolUsed), remainingHours: r2(poolCap - poolUsed), familyCareHours: r2(famUsed) };
    }
    return {
      kind,
      capHours: capOwn,
      label,
      usedHours: r2(ownUsed),
      remainingHours: r2(Math.min(capOwn - ownUsed, poolCap - poolUsed)),
      familyCareHours: 0,
    };
  }
  return { kind, capHours: capOwn, label, usedHours: r2(ownUsed), remainingHours: r2(capOwn - ownUsed), familyCareHours: 0 };
}

/** 法定額度的剩餘文字：負數寫「超過額度 X」（不擋，與 HR 額度的「超用」區分）。 */
export function statutoryRemainingText(hours: number, hoursPerDay?: number): string {
  return Math.round(hours * 60) < 0 ? `超過額度 ${formatLeaveDuration(-hours, hoursPerDay)}` : formatLeaveRemaining(hours, hoursPerDay);
}

/** 送單提示（超過法定額度，不擋）。 */
export function statutoryOverText(kind: StatutoryCapKind, dateKey: string): string {
  switch (kind) {
    case "personal":
      return "超過法定事假 14 日上限，超出部分需主管同意或改請特休";
    case "family_care":
      return "超過法定家庭照顧假 7 日（或併入後的事假 14 日）上限，超出部分需主管同意或改請特休";
    case "parental":
      return `超過育嬰假額度（${statutoryCapLabel("parental", dateKey)}），多名子女等情形由 HR 確認`;
    case "marriage":
    case "bereavement_8":
    case "bereavement_6":
    case "bereavement_3":
    case "prenatal":
    case "paternity":
      return `超過${statutoryCapLabel(kind, dateKey)}上限，超出部分需主管同意或改請其他假別`;
  }
}
