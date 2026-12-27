/**
 * 台灣法定假別（唯一資料來源；純函式、無 IO）。API、web、薪資都讀這一份，不要在別處再寫一套數字。
 *
 * 每個假別依「生效日」分版（versions，由舊到新）；一律以**請假那一天**選版本（statutoryLeaveVersion），不是今天。
 * 切點：2026-01-01（勞工請假規則修正）、2026-10-01（婚假 14 日）、2027-01-01（性平法、勞基法 §50：產假 14 週、
 * 陪產檢及陪產假 14 日、育兒假 60 日）。
 *
 * 來源：勞工請假規則（N0030006）、性別平等工作法（N0030014）與施行細則、勞動基準法（N0030001）；2027-01-01 施行日＝
 * 行政院 2026-12-16 院臺勞字第 1151033284 號；細則／實施辦法＝勞動部 2026-12-23 勞動條 4 字第 1150149343、1150149340 號；
 * 請假扣薪基礎＝勞動條 2 字第 1140149454 號（2026-01-09）。查不到明文的項目寫在 unverified，畫面照樣列出。
 */
import { calendarLeaveYear, type LeaveYearOf } from "./leave-year.js";

const LAW_LEAVE_RULE = "勞工請假規則";
const LAW_GENDER = "性別平等工作法";
const LAW_LABOR = "勞動基準法";

export const LAW_FROM_2026 = "2026-01-01";
export const MARRIAGE_LEAVE_NEW_FROM = "2026-10-01";
export const GENDER_LAW_2027_FROM = "2027-01-01";

export type StatutoryLeaveKind =
  | "annual"
  | "sick"
  | "menstrual"
  | "personal"
  | "family_care"
  | "marriage"
  | "bereavement_8"
  | "bereavement_6"
  | "bereavement_3"
  | "official"
  | "occupational_injury"
  | "maternity"
  | "miscarriage_4w"
  | "miscarriage_short"
  | "pregnancy_rest"
  | "prenatal"
  | "paternity"
  | "parental"
  | "childcare_leave";

/** 額度怎麼累計：year 一個假別年度（leave-year.ts）；event 每次事件（結婚、喪事、分娩、妊娠）；child 每名子女；as_needed 依實際需要。 */
export type StatutoryLeavePeriod = "year" | "event" | "child" | "as_needed" | "seniority";

export interface StatutoryLeaveVersion {
  /** 生效日（含）。 */
  from: string;
  /** 法定日數；null＝依實際需要／依年資。 */
  days: number | null;
  period: StatutoryLeavePeriod;
  /** 可請的最小單位（畫面說明）。 */
  unit: string;
  /** 扣薪比例：0 全薪、0.5 半薪、1 不給薪（額度內、年資滿 6 個月）。 */
  deductRate: number;
  /** 到職未滿 6 個月的扣薪比例（沒有差別就省略）。 */
  deductRateUnderSixMonths?: number;
  /** 工作日計（false）或依曆連續計、含假日（true）。 */
  includesHolidays: boolean;
  /** 資格與請假期限。 */
  eligibility?: string;
  /** 規則一句話（畫面說明）。 */
  rule: string;
}

export type OverLimitPolicy =
  /** 超過的部分轉事假（不給薪）。 */
  | "to_personal"
  /** 超過的部分併入病假。 */
  | "to_sick"
  /** 超過要主管明確同意，建議改特休。 */
  | "needs_consent"
  /** 超過不給薪（病假 30 日後）。 */
  | "unpaid"
  /** 只提示。 */
  | "hint"
  | "none";

export interface StatutoryLeaveDef {
  kind: StatutoryLeaveKind;
  /** 自動建立假別時用的 code（與 kind 相同）。 */
  code: string;
  name: string;
  special: boolean;
  /** 雇主可要求證明的假別 → 預設要附件。 */
  requiresAttachment: boolean;
  proof?: string;
  law: string;
  overLimit: OverLimitPolicy;
  /** 對全勤獎金的影響（法規）。 */
  attendanceBonus: string;
  /** 查不到明文、以對員工有利或保守方式處理的地方。 */
  unverified?: string[];
  /** 這個假別最早可請的日期（省略＝一直都有）。 */
  availableFrom?: string;
  versions: readonly StatutoryLeaveVersion[];
  /** 既有假別是不是這一種（name 已去空白）。 */
  matches: (name: string, code: string) => boolean;
}

const NO_BONUS_IMPACT = "不得影響全勤獎金";

/**
 * 自動套用法定只認三種依據（2026-12-24 驗收）：主檔 statutory_kind、系統內建代碼、下列精確名稱（只忽略「法定」二字與全半形括號）。
 * 其他名稱（過年假、週年假、子女婚假、半薪病假、工傷假…）一律保留公司設定；可能相關的由 suggestStatutoryKind 列給 HR 指定。
 */
const canonicalName = (n: string): string => n.replace(/^法定/, "").replace(/（/g, "(").replace(/）/g, ")");
const named = (names: string, codes: RegExp) => {
  const set = new Set(names.split(" "));
  return (n: string, c: string): boolean => set.has(canonicalName(n)) || codes.test(c);
};
/** 流產假：清單以外的寫法多半是妊娠月數，整個名稱只由「流產假」與月數／日數組成才算。 */
const isMiscarriageName = (n: string): boolean =>
  /^流產假?(?:[（(\-－]?(?:妊娠|懷孕|未滿|滿|以上|以內|不足|至|到|\d+|[一二三四五六七八九十兩]+|個月|月|週|日|天|[、，,～~\-])*[）)]?)$/.test(n);

/** 喪假：名稱只由「喪假」與法定親屬（可加日數）組成才算；寵物喪假、同事喪假等不算。 */
const REL = "(?:外?曾?祖父母?|外?曾?祖母|養父母|繼父母|父母|父親?|母親?|兄弟姊妹|兄弟姐妹|兄弟|姊妹|姐妹|子女|配偶|之|的|及|與|或|等|[、，,／/]|\\d+[日天]|[三六八][日天])+";
const BEREAVEMENT_NAME = new RegExp(`^(?:喪假|喪假\\(${REL}\\)|喪假[-－]?${REL}|${REL}喪假)$`);
export const isBereavementName = (name: string): boolean => BEREAVEMENT_NAME.test(canonicalName(name));

/**
 * 喪假名稱看得出哪一種親屬關係 → 8／6／3；泛用「喪假」（看不出來）→ null。
 */
export function bereavementDaysOfName(name: string): 8 | 6 | 3 | null {
  if (!isBereavementName(name)) return null;
  if (/曾祖|兄弟|姊妹|姐妹|配偶之?的?祖父母|(^|[^0-9])3\s*日|三日/.test(name)) return 3;
  if (/祖父母|子女|配偶之父母|(^|[^0-9])6\s*日|六日/.test(name)) return 6;
  if (/父母|配偶|(^|[^0-9])8\s*日|八日/.test(name)) return 8;
  return null;
}

function bereavement(days: 8 | 6 | 3, relations: string, clause: number): StatutoryLeaveDef {
  return {
    kind: `bereavement_${days}`,
    code: `bereavement_${days}`,
    name: `喪假（${relations}）`,
    special: true,
    requiresAttachment: true,
    proof: "訃聞、死亡證明或除戶謄本",
    law: `${LAW_LEAVE_RULE} §3 第 ${clause} 款`,
    overLimit: "to_personal",
    attendanceBonus: NO_BONUS_IMPACT,
    unverified: ["可否以小時請、請畢期限（常見為百日內）沒有查到法條明文"],
    versions: [
      {
        from: "1900-01-01",
        days,
        period: "event",
        unit: "日，可分次",
        deductRate: 0,
        includesHolidays: false,
        rule: `每次喪事 ${days} 日，工資照給，可分次請`,
      },
    ],
    matches: (n, c) => new RegExp(`^bereavement_${days}$`, "i").test(c) || bereavementDaysOfName(n) === days,
  };
}

export const STATUTORY_LEAVES: readonly StatutoryLeaveDef[] = [
  {
    kind: "annual",
    code: "annual",
    name: "特休",
    special: false,
    requiresAttachment: false,
    law: `${LAW_LABOR} §38`,
    overLimit: "none",
    attendanceBonus: NO_BONUS_IMPACT,
    versions: [
      {
        from: "1900-01-01",
        days: null,
        period: "seniority",
        unit: "依公司設定（日、半日或小時）",
        deductRate: 0,
        includesHolidays: false,
        eligibility: "到職滿 6 個月",
        rule: "滿 6 個月 3 日、1 年 7 日、2 年 10 日、3 年 14 日、5 年 15 日、10 年起每年加 1 日至 30 日；工資照給，未休折發工資",
      },
    ],
    matches: named("特休 特休假 特別休假 年假 年休假", /^annual(_leave)?$/i),
  },
  {
    kind: "sick",
    code: "sick",
    name: "病假",
    special: false,
    requiresAttachment: true,
    proof: "診斷證明或就診收據",
    law: `${LAW_LEAVE_RULE} §4、§5`,
    overLimit: "unpaid",
    attendanceBonus: "只能按請假時數比例扣（每小時最多全勤的 1/240）；系統不因請假扣全勤",
    unverified: ["連續超過 30 個工作日後的例假日是否扣薪，交由 HR 確認"],
    versions: [
      {
        from: "1900-01-01",
        days: 30,
        period: "year",
        unit: "日或小時",
        deductRate: 0.5,
        includesHolidays: false,
        rule: "未住院一年 30 日，住院二年內合計 1 年；一年內合計 30 日（含住院、安胎、第 4 日起生理假）工資減半，超過不給薪",
      },
    ],
    matches: named("病假 普通病假 傷病假 普通傷病假 住院傷病假", /^sick(_leave)?$/i),
  },
  {
    kind: "menstrual",
    code: "menstrual",
    name: "生理假",
    special: true,
    requiresAttachment: false,
    law: `${LAW_GENDER} §14`,
    overLimit: "to_sick",
    attendanceBonus: NO_BONUS_IMPACT,
    unverified: ["併入後超過病假 30 日的薪資：性平法寫減半，勞動部令釋曾允許不給；系統採對員工有利的減半"],
    versions: [
      {
        from: "1900-01-01",
        days: 3,
        period: "year",
        unit: "每月 1 日",
        deductRate: 0.5,
        includesHolidays: false,
        rule: "每月 1 日；全年 3 日內不併入病假，第 4 日起併入病假；工資減半，不需證明",
      },
    ],
    matches: named("生理假", /^menstrual(_leave)?$/i),
  },
  {
    kind: "personal",
    code: "personal",
    name: "事假",
    special: false,
    requiresAttachment: false,
    law: `${LAW_LEAVE_RULE} §7`,
    overLimit: "needs_consent",
    attendanceBonus: "依勞資約定；為照顧家人請的事假不得扣",
    versions: [
      {
        from: "1900-01-01",
        days: 14,
        period: "year",
        unit: "日或小時",
        deductRate: 1,
        includesHolidays: false,
        rule: "一年 14 日（含家庭照顧假），不給薪；超過請改特休或由主管明確同意",
      },
    ],
    matches: named("事假 普通事假", /^personal(_leave)?$/i),
  },
  {
    kind: "family_care",
    code: "family_care",
    name: "家庭照顧假",
    special: true,
    requiresAttachment: false,
    law: `${LAW_GENDER} §20、${LAW_LEAVE_RULE} §7`,
    overLimit: "to_personal",
    attendanceBonus: NO_BONUS_IMPACT,
    versions: [
      {
        from: "1900-01-01",
        days: 7,
        period: "year",
        unit: "日",
        deductRate: 1,
        includesHolidays: false,
        rule: "一年 7 日，併入事假 14 日計算；不給薪；超過 7 日改以事假計",
      },
      {
        from: LAW_FROM_2026,
        days: 7,
        period: "year",
        unit: "日或小時",
        deductRate: 1,
        includesHolidays: false,
        rule: "一年 7 日（56 小時），可按小時請，併入事假 14 日計算；不給薪；超過 7 日改以事假計",
      },
    ],
    matches: named("家庭照顧假 事假(家庭照顧) 事假(家庭照顧假) 事假-家庭照顧", /^family_care(_leave)?$/i),
  },
  {
    kind: "marriage",
    code: "marriage",
    name: "婚假",
    special: true,
    requiresAttachment: true,
    proof: "結婚證書或戶籍謄本",
    law: `${LAW_LEAVE_RULE} §2`,
    overLimit: "to_personal",
    attendanceBonus: NO_BONUS_IMPACT,
    versions: [
      {
        from: "1900-01-01",
        days: 8,
        period: "event",
        unit: "日，可分次",
        deductRate: 0,
        includesHolidays: false,
        eligibility: "結婚登記前 10 日起 3 個月內請畢（雇主同意可延至 1 年）",
        rule: "8 日，工資照給",
      },
      {
        from: MARRIAGE_LEAVE_NEW_FROM,
        days: 14,
        period: "event",
        unit: "日，可分次",
        deductRate: 0,
        includesHolidays: false,
        eligibility: "結婚登記前 10 日起 3 個月內請畢（雇主同意可延至 1 年）",
        rule: "14 日，工資照給；2026-10-01 前已請完 8 日的不適用",
      },
    ],
    matches: named("婚假 結婚假 本人婚假", /^marriage(_leave)?$/i),
  },
  bereavement(8, "父母、養父母、繼父母、配偶", 1),
  bereavement(6, "祖父母、子女、配偶之父母／養父母／繼父母", 2),
  bereavement(3, "曾祖父母、兄弟姊妹、配偶之祖父母", 3),
  {
    kind: "official",
    code: "official",
    name: "公假",
    special: true,
    requiresAttachment: true,
    proof: "召集令、開會或出席通知",
    law: `${LAW_LEAVE_RULE} §8`,
    overLimit: "none",
    attendanceBonus: NO_BONUS_IMPACT,
    versions: [
      {
        from: "1900-01-01",
        days: null,
        period: "as_needed",
        unit: "依實際需要",
        deductRate: 0,
        includesHolidays: false,
        rule: "依實際需要（兵役召集、依法令應給公假者），工資照給",
      },
    ],
    matches: named("公假", /^official(_leave)?$/i),
  },
  {
    kind: "occupational_injury",
    code: "occupational_injury",
    name: "公傷病假",
    special: true,
    requiresAttachment: true,
    proof: "診斷證明與職災相關證明",
    law: `${LAW_LEAVE_RULE} §6、${LAW_LABOR} §59`,
    overLimit: "none",
    attendanceBonus: NO_BONUS_IMPACT,
    unverified: ["原領工資補償以不扣薪處理；時薪制的原領工資（正常工時一日工資）由 HR 核對"],
    versions: [
      {
        from: "1900-01-01",
        days: null,
        period: "as_needed",
        unit: "依實際需要",
        deductRate: 0,
        includesHolidays: true,
        rule: "職業災害醫療期間依實際需要，雇主按原領工資補償",
      },
    ],
    matches: named("公傷假 公傷病假", /^occupational_injury$/i),
  },
  {
    kind: "maternity",
    code: "maternity",
    name: "產假",
    special: true,
    requiresAttachment: true,
    proof: "子女出生證明或醫師診斷證明",
    law: `${LAW_LABOR} §50、${LAW_GENDER} §15`,
    overLimit: "hint",
    attendanceBonus: NO_BONUS_IMPACT,
    unverified: ["到職未滿 6 個月者第 9～14 週的工資以比照前 8 週減半處理"],
    versions: [
      {
        from: "1900-01-01",
        days: 56,
        period: "event",
        unit: "依曆連續",
        deductRate: 0,
        deductRateUnderSixMonths: 0.5,
        includesHolidays: true,
        rule: "分娩前後 8 週（依曆連續計算）；到職滿 6 個月工資照給，未滿減半",
      },
      {
        from: GENDER_LAW_2027_FROM,
        days: 98,
        period: "event",
        unit: "依曆連續（第 9～14 週可提前復職）",
        deductRate: 0,
        deductRateUnderSixMonths: 0.5,
        includesHolidays: true,
        rule: "分娩前後 14 週（依曆連續計算）；到職滿 6 個月工資照給，未滿減半；2027-01-01 仍在 8 週產假中的適用",
      },
    ],
    matches: named("產假 分娩假", /^maternity(_leave)?$/i),
  },
  {
    kind: "miscarriage_4w",
    code: "miscarriage_4w",
    name: "流產假（妊娠 3 個月以上）",
    special: true,
    requiresAttachment: true,
    proof: "醫師診斷證明",
    law: `${LAW_LABOR} §50、${LAW_GENDER} §15`,
    overLimit: "hint",
    attendanceBonus: NO_BONUS_IMPACT,
    versions: [
      {
        from: "1900-01-01",
        days: 28,
        period: "event",
        unit: "依曆連續",
        deductRate: 0,
        deductRateUnderSixMonths: 0.5,
        includesHolidays: true,
        rule: "4 週；到職滿 6 個月工資照給，未滿減半",
      },
    ],
    matches: (n, c) =>
      /^miscarriage(_4w)?$/i.test(c) || (isMiscarriageName(n) && !/未滿/.test(n) && !/1週|一週|5日|五日/.test(n)),
  },
  {
    kind: "miscarriage_short",
    code: "miscarriage_short",
    name: "流產假（妊娠未滿 3 個月）",
    special: true,
    requiresAttachment: true,
    proof: "醫師診斷證明",
    law: `${LAW_GENDER} §15、${LAW_LABOR} §50`,
    overLimit: "hint",
    attendanceBonus: NO_BONUS_IMPACT,
    unverified: ["跨 2027-01-01 的流產假是否補足新日數沒有查到過渡規定，只依請假日套用當時給薪"],
    versions: [
      {
        from: "1900-01-01",
        days: 7,
        period: "event",
        unit: "依曆連續",
        deductRate: 1,
        includesHolidays: true,
        rule: "妊娠 2～3 個月 1 週、未滿 2 個月 5 日；法律沒有給薪義務（可改請病假領半薪）",
      },
      {
        from: GENDER_LAW_2027_FROM,
        days: 14,
        period: "event",
        unit: "依曆連續",
        deductRate: 0,
        deductRateUnderSixMonths: 0.5,
        includesHolidays: true,
        rule: "妊娠 2～3 個月 2 週、未滿 2 個月 10 日；工資比照產假（滿 6 個月照給，未滿減半）",
      },
    ],
    matches: (n, c) => /^miscarriage_short$/i.test(c) || (isMiscarriageName(n) && /未滿|1週|一週|5日|五日/.test(n)),
  },
  {
    kind: "pregnancy_rest",
    code: "pregnancy_rest",
    name: "安胎休養",
    special: true,
    requiresAttachment: true,
    proof: "醫師診斷證明（註明需安胎休養）",
    law: `${LAW_GENDER} §15、${LAW_LEAVE_RULE} §4、§5`,
    overLimit: "unpaid",
    attendanceBonus: NO_BONUS_IMPACT,
    versions: [
      {
        from: "1900-01-01",
        days: null,
        period: "as_needed",
        unit: "依醫囑",
        deductRate: 0.5,
        includesHolidays: true,
        rule: "依醫囑，併入住院病假；與病假合計一年 30 日內工資減半，超過不給薪",
      },
    ],
    matches: named("安胎假 安胎休養 安胎休養假", /^pregnancy_rest$/i),
  },
  {
    kind: "prenatal",
    code: "prenatal",
    name: "產檢假",
    special: true,
    requiresAttachment: true,
    proof: "孕婦健康手冊產檢紀錄或診斷證明",
    law: `${LAW_GENDER} §15`,
    overLimit: "to_personal",
    attendanceBonus: NO_BONUS_IMPACT,
    versions: [
      {
        from: "1900-01-01",
        days: 7,
        period: "event",
        unit: "日、半日或小時",
        deductRate: 0,
        includesHolidays: false,
        rule: "妊娠期間 7 日，工資照給",
      },
      {
        from: GENDER_LAW_2027_FROM,
        days: 7,
        period: "event",
        unit: "日、半日或小時",
        deductRate: 0,
        includesHolidays: false,
        rule: "妊娠期間 7 日，工資照給；未請完可於產假後續請",
      },
    ],
    matches: named("產檢假 產前檢查假", /^prenatal(_leave)?$/i),
  },
  {
    kind: "paternity",
    code: "paternity",
    name: "陪產檢及陪產假",
    special: true,
    requiresAttachment: true,
    proof: "配偶產檢紀錄或子女出生證明",
    law: `${LAW_GENDER} §15、施行細則 §7`,
    overLimit: "to_personal",
    attendanceBonus: NO_BONUS_IMPACT,
    unverified: ["2027 年起 14 日以每日 8 小時換算（112 小時）為推算"],
    versions: [
      {
        from: "1900-01-01",
        days: 7,
        period: "event",
        unit: "日、半日或小時",
        deductRate: 0,
        includesHolidays: false,
        eligibility: "陪產假於分娩當日及前後合計 15 日內請",
        rule: "合計 7 日，工資照給",
      },
      {
        from: GENDER_LAW_2027_FROM,
        days: 14,
        period: "event",
        unit: "日、半日或小時",
        deductRate: 0,
        includesHolidays: false,
        eligibility: "分娩前後合計 60 日內請，含配偶流產",
        rule: "合計 14 日，工資照給；2027-01-01 前已請完 7 日的不適用",
      },
    ],
    matches: named("陪產假 陪產檢假 陪產檢及陪產假 陪產檢與陪產假 陪產檢假及陪產假 陪產(檢)假", /^paternity(_leave)?$/i),
  },
  {
    kind: "childcare_leave",
    code: "childcare_leave",
    name: "育兒假",
    special: true,
    requiresAttachment: false,
    law: `${LAW_GENDER} §16-1`,
    overLimit: "hint",
    attendanceBonus: NO_BONUS_IMPACT,
    unverified: ["是否只計工作日沒有查到明文；系統以申請的日期計"],
    availableFrom: GENDER_LAW_2027_FROM,
    versions: [
      {
        from: GENDER_LAW_2027_FROM,
        days: 60,
        period: "child",
        unit: "整日",
        deductRate: 1,
        includesHolidays: false,
        eligibility: "到職滿 6 個月，子女 8 歲以下",
        rule: "每名子女 60 日（滿 3 歲前最多 30 日），以整日請；雇主得不給薪，可申請津貼",
      },
    ],
    matches: (n, c) => canonicalName(n) === "育兒假" || (/^childcare(_leave)?$/i.test(c) && !/育嬰/.test(n)),
  },
  {
    kind: "parental",
    code: "parental",
    name: "育嬰假",
    special: true,
    requiresAttachment: false,
    law: `${LAW_GENDER} §16`,
    overLimit: "hint",
    attendanceBonus: "留職停薪期間不發",
    versions: [
      {
        from: "1900-01-01",
        days: 30,
        period: "child",
        unit: "整日",
        deductRate: 1,
        includesHolidays: true,
        eligibility: "到職滿 6 個月，子女滿 3 歲前",
        rule: "育嬰留職停薪最長 2 年，可以日申請（上限 30 日）；不給薪，可申請津貼",
      },
      {
        from: GENDER_LAW_2027_FROM,
        days: 60,
        period: "child",
        unit: "整日",
        deductRate: 1,
        includesHolidays: true,
        eligibility: "到職滿 6 個月，子女滿 9 歲前",
        rule: "2027 年起改稱育兒留職停薪，最長 2 年；以日請的部分改為育兒假 60 日；不給薪，可申請津貼",
      },
    ],
    matches: named("育嬰假 育嬰留職停薪 育嬰留停 育兒留職停薪", /^parental(_leave)?$/i),
  },
];

const DEF_BY_KIND = new Map(STATUTORY_LEAVES.map((d) => [d.kind, d]));

export function statutoryLeaveDef(kind: StatutoryLeaveKind): StatutoryLeaveDef {
  return DEF_BY_KIND.get(kind)!;
}

/** 請假日當時適用的版本。早於第一版（育兒假 2027 之前）→ 回第一版；能不能請用 statutoryLeaveAvailable 判斷。 */
export function statutoryLeaveVersion(kind: StatutoryLeaveKind, dateKey: string): StatutoryLeaveVersion {
  const versions = statutoryLeaveDef(kind).versions;
  let cur = versions[0]!;
  for (const v of versions) if (v.from <= dateKey) cur = v;
  return cur;
}

export function statutoryLeaveAvailable(kind: StatutoryLeaveKind, dateKey: string): boolean {
  const from = statutoryLeaveDef(kind).availableFrom;
  return !from || dateKey >= from;
}

export interface LeaveTypeLike {
  code?: string | null;
  name?: string | null;
  statutory_kind?: string | null;
  statutoryKind?: string | null;
}

export const normLeaveName = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, "");

/**
 * 假別 → 法定種類；公司自訂假別 → null。
 * 順序：主檔標記 → 內建代碼 → 精確名稱。泛用「喪假」看不出親屬關係 → 以最寬的 8 日（實際日數依申請單填的關係）。
 */
export function statutoryLeaveKindOf(type: LeaveTypeLike | null | undefined): StatutoryLeaveKind | null {
  if (!type) return null;
  const declared = (type.statutory_kind ?? type.statutoryKind ?? "").trim();
  if (DEF_BY_KIND.has(declared as StatutoryLeaveKind)) return declared as StatutoryLeaveKind;
  const name = normLeaveName(type.name);
  const code = (type.code ?? "").trim();
  if (/津貼/.test(name)) return null;
  const exact = STATUTORY_LEAVES.find((d) => d.code === code.toLowerCase());
  if (exact) return exact.kind;
  const similar = STATUTORY_LEAVES.find((d) => d.matches(name, code));
  if (similar) return similar.kind;
  return isBereavementName(name) ? "bereavement_8" : null;
}

const LOOSE_NAMES: ReadonlyArray<[RegExp, StatutoryLeaveKind]> = [
  [/生理/, "menstrual"],
  [/安胎/, "pregnancy_rest"],
  [/流產.*未滿/, "miscarriage_short"],
  [/流產/, "miscarriage_4w"],
  [/陪產/, "paternity"],
  [/產檢|產前檢查/, "prenatal"],
  [/產假|分娩|娩假/, "maternity"],
  [/育嬰|留職停薪|留停/, "parental"],
  [/育兒/, "childcare_leave"],
  [/家庭照顧|照顧假|陪伴假/, "family_care"],
  [/公傷|工傷|職災|職業災害|職業傷病/, "occupational_injury"],
  [/病假|住院/, "sick"],
  [/婚/, "marriage"],
  [/喪/, "bereavement_8"],
  [/公假/, "official"],
  [/事假/, "personal"],
  [/特休|特別休假|年假|年休/, "annual"],
];

/**
 * 自訂假別「可能」是哪一種法定假別：只給後台列出、由 HR 指定，不參與任何計算。已認得出來的、看不出關聯的 → null。
 */
export function suggestStatutoryKind(type: LeaveTypeLike | null | undefined): StatutoryLeaveKind | null {
  if (!type || statutoryLeaveKindOf(type)) return null;
  const name = normLeaveName(type.name);
  if (/津貼|補休/.test(name)) return null;
  const byName = LOOSE_NAMES.find(([re]) => re.test(name))?.[1];
  return byName ?? (/^pto$/i.test((type.code ?? "").trim()) ? "annual" : null);
}

/* ───────────────────────── 額度 ───────────────────────── */

/** 有日數額度、畫面要顯示「已請／剩餘」的種類。 */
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

const CAP_KINDS: ReadonlySet<string> = new Set<StatutoryCapKind>([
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

/** 假別 → 額度種類。留職停薪、津貼不是請假額度 → null；育兒假與育嬰假的以日請共用同一種。 */
export function statutoryCapKindOf(type: LeaveTypeLike | null | undefined): StatutoryCapKind | null {
  if (!type || /留職停薪|留停|津貼/.test(normLeaveName(type.name))) return null;
  const declared = (type.statutory_kind ?? type.statutoryKind ?? "").trim();
  if (declared && !CAP_KINDS.has(declared) && declared !== "childcare_leave") return null;
  const kind = statutoryLeaveKindOf(type);
  if (kind === "childcare_leave") return "parental";
  return kind && CAP_KINDS.has(kind) ? (kind as StatutoryCapKind) : null;
}

/** 法定日數（dateKey＝請假日 YYYY-MM-DD）。 */
export function statutoryCapDays(kind: StatutoryCapKind, dateKey: string): number {
  return statutoryLeaveVersion(kind, dateKey).days!;
}

/** 額度說明文字。 */
export function statutoryCapLabel(kind: StatutoryCapKind, dateKey: string): string {
  const days = statutoryCapDays(kind, dateKey);
  switch (kind) {
    case "personal":
      return `法定事假一年 ${days} 日，含家庭照顧假`;
    case "family_care":
      return `法定家庭照顧假一年 ${days} 日，併入事假 14 日計算`;
    case "parental":
      return dateKey >= GENDER_LAW_2027_FROM ? `育兒假 ${days} 日` : `以日申請上限 ${days} 日`;
    case "marriage":
      return `法定婚假 ${days} 日`;
    case "bereavement_8":
    case "bereavement_6":
    case "bereavement_3":
      return `法定喪假 ${days} 日（依親屬關係）`;
    case "prenatal":
      return `法定產檢假 ${days} 日`;
    case "paternity":
      return `法定陪產檢及陪產假 ${days} 日`;
  }
}

/** 部分工時的時數比例：約定週工時 ÷ 40（最多 1）；沒填 → 1。產假、安胎、育嬰依曆計，不套用。 */
export function partTimeFactor(agreedHoursPerWeek: number | null | undefined): number {
  const h = Number(agreedHoursPerWeek ?? 0);
  return Number.isFinite(h) && h > 0 && h < 40 ? h / 40 : 1;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const EPS = 0.001;

/** 法定額度（小時）。 */
export function statutoryCapHours(kind: StatutoryCapKind, dateKey: string, hoursPerDay: number, factor = 1): number {
  const hpd = hoursPerDay > 0 ? hoursPerDay : 8;
  return round2(statutoryCapDays(kind, dateKey) * hpd * (kind === "parental" ? 1 : factor));
}

/**
 * 是否「以日」請（育嬰假、育兒假用）：有 segments → 每一段時數都 ≥ 整天工時；沒有 → 總時數是正的整日倍數。0.01 小時容差。
 */
export function isWholeDayLeave(input: { hours?: number | string | null; segments?: unknown }, fullDayHours: number): boolean {
  const hpd = fullDayHours > 0 ? fullDayHours : 8;
  const eps = 0.01;
  if (Array.isArray(input.segments) && input.segments.length > 0) {
    return input.segments.every((s) => {
      const h = Number((s as { hours?: unknown } | null)?.hours);
      return Number.isFinite(h) && h >= hpd - eps;
    });
  }
  const total = Number(input.hours);
  if (!Number.isFinite(total) || total <= 0) return false;
  const days = total / hpd;
  return Math.abs(days - Math.round(days)) * hpd <= eps && Math.round(days) >= 1;
}

/* ───────────────────────── 超額拆段 ───────────────────────── */

/** 逐日時數（YYYY-MM-DD → 小時）。 */
export type HoursByDate = ReadonlyMap<string, number>;

/** 事件型假別往前看幾天算同一次事件（婚假、產檢、陪產沒有填事件日期的單用；喪假是「多久以內的單要一起看」）。 */
export const EVENT_LOOKBACK_DAYS: Partial<Record<StatutoryLeaveKind, number>> = {
  marriage: 365,
  bereavement_8: 100,
  bereavement_6: 100,
  bereavement_3: 100,
  prenatal: 300,
  paternity: 300,
};

/** 往生者與員工的關係 → 喪假日數（勞工請假規則 §3）。分得越細，越不會把同一天的兩次喪事算成一次。 */
export const BEREAVEMENT_RELATION_OPTIONS = [
  { value: "father", label: "父親", days: 8 },
  { value: "mother", label: "母親", days: 8 },
  { value: "adoptive_father", label: "養父", days: 8 },
  { value: "adoptive_mother", label: "養母", days: 8 },
  { value: "step_father", label: "繼父", days: 8 },
  { value: "step_mother", label: "繼母", days: 8 },
  { value: "spouse", label: "配偶", days: 8 },
  { value: "grandfather", label: "祖父", days: 6 },
  { value: "grandmother", label: "祖母", days: 6 },
  { value: "maternal_grandfather", label: "外祖父", days: 6 },
  { value: "maternal_grandmother", label: "外祖母", days: 6 },
  { value: "child", label: "子女", days: 6 },
  { value: "spouse_father", label: "配偶之父（含養父、繼父）", days: 6 },
  { value: "spouse_mother", label: "配偶之母（含養母、繼母）", days: 6 },
  { value: "great_grandparent", label: "曾祖父母（含外曾祖父母）", days: 3 },
  { value: "sibling", label: "兄弟姊妹", days: 3 },
  { value: "spouse_grandparent", label: "配偶之祖父母（含外祖父母）", days: 3 },
] as const satisfies ReadonlyArray<{ value: string; label: string; days: 8 | 6 | 3 }>;
export type BereavementRelation = (typeof BEREAVEMENT_RELATION_OPTIONS)[number]["value"];

export function bereavementRelation(value: unknown): { value: BereavementRelation; label: string; days: 8 | 6 | 3 } | null {
  return BEREAVEMENT_RELATION_OPTIONS.find((o) => o.value === value) ?? null;
}

export const isBereavementKind = (kind: StatutoryLeaveKind | null | undefined): boolean => !!kind && kind.startsWith("bereavement_");

/** 事件型假別要填的日期名稱；不需要 → null。 */
export function statutoryEventLabel(kind: StatutoryLeaveKind | null | undefined): string | null {
  if (kind === "marriage") return "結婚登記日";
  if (isBereavementKind(kind)) return "往生日期";
  if (kind === "prenatal" || kind === "paternity") return "預產期或分娩日";
  return null;
}

/**
 * 產檢／陪產：兩張單填的日期差幾天。預產期與實際分娩日通常差一個月內 → 同一次；
 * 差 1～5 個月（早產、流產後再孕都可能）→ 不能自動判斷，要人確認；更久 → 不同次。
 */
export function sameBirth(a: string, b: string): "same" | "unsure" | "different" {
  const days = Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
  return days <= 30 ? "same" : days <= 150 ? "unsure" : "different";
}

/**
 * 婚假、陪產假的請假期限（只提示，由簽核人決定）：有請假日超過期限 → 說明；沒有問題或不適用 → null。
 *   • 婚假：結婚登記日前 10 日起 3 個月內；雇主同意可延至 1 年。
 *   • 陪產：分娩日與前後合計 15 日（2027-01-01 起 60 日）；分娩日以前可能是陪產檢，不檢查。
 *     過渡：2027-01-01 時 15 日已經過完的（2026-12-17 以前分娩）不適用 60 日 https://www.mol.gov.tw/1607/28162/28166/90735/102471/
 */
export function leaveDeadlineNotice(kind: StatutoryLeaveKind, eventDate: string | null | undefined, dates: readonly string[]): string | null {
  if ((kind !== "marriage" && kind !== "paternity") || dates.length === 0) return null;
  const sorted = [...dates].sort();
  const last = sorted[sorted.length - 1]!;
  if (!eventDate) return `沒有填${statutoryEventLabel(kind)}，系統無法判斷是否在法定請假期限內。`;
  if (kind === "marriage") {
    const start = addDaysKey(eventDate, -10);
    const end = addDaysKey(addMonthsKey(start, 3), -1);
    if (sorted[0]! < start) return `婚假最早從結婚登記日前 10 日（${start}）起才能請，這張單有 ${sorted[0]} 的假。`;
    if (last <= end) return null;
    const yearEnd = addDaysKey(addMonthsKey(eventDate, 12), -1);
    return last <= yearEnd
      ? `婚假應在 ${end} 以前請完（結婚登記日 ${eventDate} 前 10 日起 3 個月內），這張單請到 ${last}，要雇主同意才能延到 1 年內。`
      : `婚假已超過結婚登記日 ${eventDate} 起 1 年的最長期限，這張單請到 ${last}。`;
  }
  for (const d of sorted) {
    const window = d >= GENDER_LAW_2027_FROM && addDaysKey(eventDate, 14) >= GENDER_LAW_2027_FROM ? 60 : 15;
    if (d > addDaysKey(eventDate, window - 1)) {
      return `陪產假應在分娩日與前後合計 ${window} 日內請，這張單有 ${d} 的假，已超過（填的預產期或分娩日是 ${eventDate}）。`;
    }
  }
  return null;
}

/** 超額要自動轉事假的種類。 */
export function splitsToPersonal(kind: StatutoryLeaveKind | null): kind is StatutoryCapKind {
  return !!kind && statutoryLeaveDef(kind).overLimit === "to_personal";
}

/**
 * 本單逐日時數中，超過法定額度的部分（日期 → 小時）。依日期先後吃額度。
 *   • 年度型（家庭照顧假、事假）：各假別年度分開算；used 只看同一年度。
 *   • 事件型：used 由呼叫端先篩成同一次事件；額度依請假日選版。切點前已把舊額度請完的，切點後不再多給（過渡規定）。
 */
export function overLimitHoursByDate(input: {
  kind: StatutoryCapKind;
  mine: HoursByDate;
  used: HoursByDate;
  hoursPerDay: number;
  factor?: number;
  /** 假別年度；省略＝曆年。 */
  yearOf?: LeaveYearOf;
}): Map<string, number> {
  const { kind, mine, used, hoursPerDay, factor = 1, yearOf = calendarLeaveYear } = input;
  const byYear = statutoryLeaveVersion(kind, "9999-12-31").period === "year";
  const versions = statutoryLeaveDef(kind).versions;
  const out = new Map<string, number>();
  const taken = new Map<string, number>(used);
  const sum = (pred: (d: string) => boolean) => {
    let t = 0;
    for (const [d, h] of taken) if (pred(d)) t += Math.max(0, h);
    return t;
  };
  for (const date of [...mine.keys()].sort()) {
    const hours = Math.max(0, mine.get(date) ?? 0);
    if (hours <= 0) continue;
    let cap = statutoryCapHours(kind, date, hoursPerDay, factor);
    if (!byYear) {
      // 過渡：切點前已用滿舊額度 → 維持舊額度。
      for (const v of versions) {
        if (v.from > date || v === versions[0]) continue;
        const before = statutoryCapHours(kind, prevDay(v.from), hoursPerDay, factor);
        const now = round2(v.days! * (hoursPerDay > 0 ? hoursPerDay : 8) * factor);
        if (now > before && sum((d) => d < v.from) >= before - EPS) {
          cap = before;
          break;
        }
      }
    }
    // 額度內已用：同年度（年度型）或同一次事件（全部）；本單前面幾天只算「額度內」的部分。
    const usedHours = byYear ? sum((d) => yearOf(d).start === yearOf(date).start) : sum(() => true);
    const over = round2(hours - Math.min(hours, Math.max(0, cap - usedHours)));
    if (over > EPS) out.set(date, over);
    taken.set(date, (taken.get(date) ?? 0) + round2(hours - over));
  }
  return out;
}

function prevDay(dateKey: string): string {
  return addDaysKey(dateKey, -1);
}

function addDaysKey(dateKey: string, delta: number): string {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** 加幾個月；當月沒有那一天 → 月底。 */
function addMonthsKey(dateKey: string, months: number): string {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

/** 產假日數（依曆）：產假起日的 8 週內跨到 2027-01-01（含最後一日）→ 14 週；在那之前已請完 → 8 週。 */
export function maternityEntitlementDays(startDateKey: string): number {
  const old = statutoryLeaveDef("maternity").versions[0]!.days!;
  return statutoryLeaveVersion("maternity", addDaysKey(startDateKey, old - 1)).days!;
}

/* ───────────────────────── 給薪 ───────────────────────── */

/**
 * 到職是否未滿 6 個月（勞基法 §50）。asOf＝該次請假起日；滿 6 個月當天就算滿。hireDate 缺 → false（照給）。
 */
export function underSixMonths(hireDate: string | null | undefined, asOf: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(hireDate ?? "");
  if (!m) return false;
  let y = Number(m[1]);
  let mo = Number(m[2]) + 6;
  if (mo > 12) {
    mo -= 12;
    y += 1;
  }
  const d = Math.min(Number(m[3]), new Date(Date.UTC(y, mo, 0)).getUTCDate());
  return asOf < `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 法定扣薪比例（額度內）。 */
export function statutoryDeductRate(kind: StatutoryLeaveKind, dateKey: string, isUnderSixMonths = false): number {
  const v = statutoryLeaveVersion(kind, dateKey);
  return isUnderSixMonths && v.deductRateUnderSixMonths !== undefined ? v.deductRateUnderSixMonths : v.deductRate;
}

/**
 * 公司設定與法定取對員工有利者。
 * 公司比例低於「請假日以前各版本的法定比例」＝公司特別優待 → 與法定取低；等於其中任一版（系統自動建立假別時寫入的值）
 * 或更高 → 直接用法定（所以年資未滿 6 個月的產假、流產假會是減半、超過 30 日的病假會是不給薪，不會被主檔的一般比例蓋掉）。
 */
export function favorableDeductRate(kind: StatutoryLeaveKind, companyRate: number, statutoryRate: number, dateKey: string): number {
  const versions = statutoryLeaveDef(kind).versions;
  const preset = Math.min(...versions.filter((v, i) => i === 0 || v.from <= dateKey).map((v) => v.deductRate));
  return companyRate < preset - EPS ? Math.min(companyRate, statutoryRate) : statutoryRate;
}

/** 併入一年 30 日半薪額度的種類。 */
const SICK_POOL: ReadonlySet<StatutoryLeaveKind> = new Set(["sick", "pregnancy_rest", "menstrual"]);
export const inSickPool = (kind: StatutoryLeaveKind | null): boolean => !!kind && SICK_POOL.has(kind);

export interface SickPoolEntry {
  date: string;
  code: string;
  kind: StatutoryLeaveKind;
  hours: number;
}

/**
 * 病假＋住院＋安胎＋第 4 日起生理假，同一假別年度合計超過 30 日半薪額度的時數（`日期|code` → 小時）。
 * 依日期先後吃額度；生理假前 3 日不佔。生理假本身超過後仍維持半薪，所以不列在結果裡，但會佔掉額度。
 */
export function sickPoolOverHours(entries: readonly SickPoolEntry[], hoursPerDay: number, factor = 1, yearOf: LeaveYearOf = calendarLeaveYear): Map<string, number> {
  const hpd = hoursPerDay > 0 ? hoursPerDay : 8;
  const cap = round2(statutoryLeaveVersion("sick", "9999-12-31").days! * hpd * factor);
  const menstrualFree = round2(statutoryLeaveVersion("menstrual", "9999-12-31").days! * hpd);
  const pool = new Map<string, number>();
  const menstrual = new Map<string, number>();
  const out = new Map<string, number>();
  const sorted = entries.filter((e) => inSickPool(e.kind) && e.hours > 0).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  for (const e of sorted) {
    const year = yearOf(e.date).start;
    let counted = e.hours;
    if (e.kind === "menstrual") {
      const before = menstrual.get(year) ?? 0;
      menstrual.set(year, before + e.hours);
      counted = e.hours - Math.min(e.hours, Math.max(0, menstrualFree - before));
    }
    const before = pool.get(year) ?? 0;
    const within = Math.min(counted, Math.max(0, cap - before));
    pool.set(year, before + counted);
    const over = round2(counted - within);
    if (over > EPS && e.kind !== "menstrual") {
      const key = `${e.date}|${e.code}`;
      out.set(key, round2((out.get(key) ?? 0) + over));
    }
  }
  return out;
}

/** 某員工本期的請假給薪背景（API 組好；純資料）。 */
export interface LeavePayContext {
  /** code → 法定種類（公司自訂假別不列）。 */
  kindByCode: ReadonlyMap<string, StatutoryLeaveKind>;
  /** code → 公司設定的扣薪比例。 */
  companyRateByCode: ReadonlyMap<string, number>;
  hireDate?: string | null;
  /** code → 本次產假類請假起日（判斷年資）；沒有就用當天。 */
  leaveStartByCode?: ReadonlyMap<string, string>;
  /** `日期|code` → 超過病假 30 日半薪額度的小時。 */
  sickOver?: ReadonlyMap<string, number>;
}

/** 某天某假別的分鐘 → 各段（分鐘、扣薪比例）。查不到的 code → 比例 0。 */
export function leavePortions(ctx: LeavePayContext, date: string, code: string, minutes: number): Array<{ minutes: number; deductRate: number }> {
  const company = ctx.companyRateByCode.get(code) ?? 0;
  const kind = ctx.kindByCode.get(code);
  if (!kind || minutes <= 0) return [{ minutes, deductRate: company }];
  const junior = underSixMonths(ctx.hireDate, ctx.leaveStartByCode?.get(code) ?? date);
  const rate = favorableDeductRate(kind, company, statutoryDeductRate(kind, date, junior), date);
  const over = Math.min(minutes, Math.round((ctx.sickOver?.get(`${date}|${code}`) ?? 0) * 60));
  if (over <= 0) return [{ minutes, deductRate: rate }];
  const overRate = favorableDeductRate(kind, company, 1, date);
  if (over >= minutes || overRate === rate) return [{ minutes, deductRate: overRate }];
  return [
    { minutes: minutes - over, deductRate: rate },
    { minutes: over, deductRate: overRate },
  ];
}

/** 扣薪比例的中文。 */
export function deductRateText(rate: number): string {
  if (rate <= 0) return "工資照給";
  if (rate >= 1) return "不給薪";
  if (Math.abs(rate - 0.5) < 0.001) return "工資減半";
  return `扣薪比例 ${rate}`;
}
