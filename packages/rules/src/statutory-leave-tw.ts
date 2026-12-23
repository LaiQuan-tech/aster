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

/** 額度怎麼累計：year 曆年；event 每次事件（結婚、喪事、分娩、妊娠）；child 每名子女；as_needed 依實際需要。 */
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
 * 喪假名稱看得出哪一種親屬關係 → 8／6／3；泛用「喪假」（看不出來）→ null。
 */
export function bereavementDaysOfName(name: string): 8 | 6 | 3 | null {
  if (!/喪假/.test(name)) return null;
  if (/曾祖|兄弟|姊妹|姐妹|(^|[^0-9])3\s*日|三日/.test(name)) return 3;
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
    matches: (n, c) => /^特休|特別休假|年假/.test(n) || /^(annual(_leave)?|pto)$/i.test(c),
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
    matches: (n, c) => /^(普通)?(傷)?病假|^住院/.test(n) || /^sick$/i.test(c),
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
    matches: (n, c) => /生理假/.test(n) || /^menstrual/i.test(c),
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
    matches: (n, c) => (/^事假/.test(n) && !/家庭照顧/.test(n)) || /^personal(_leave)?$/i.test(c),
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
    matches: (n, c) => /家庭照顧/.test(n) || /^family_care$/i.test(c),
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
    matches: (n, c) => /婚假/.test(n) || /^marriage(_leave)?$/i.test(c),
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
    matches: (n, c) => /^公假/.test(n) || /^official(_leave)?$/i.test(c),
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
    matches: (n, c) => /公傷/.test(n) || /^occupational_injury$/i.test(c),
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
    matches: (n, c) =>
      (/^產假|分娩/.test(n) && !/陪產|產檢/.test(n)) || /^maternity(_leave)?$/i.test(c),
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
      /^miscarriage(_4w)?$/i.test(c) || (/流產/.test(n) && !/未滿/.test(n) && !/1週|一週|5日|五日/.test(n)),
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
    matches: (n, c) => /^miscarriage_short$/i.test(c) || (/流產/.test(n) && /未滿|1週|一週|5日|五日/.test(n)),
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
    matches: (n, c) => /安胎/.test(n) || /^pregnancy_rest$/i.test(c),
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
    matches: (n, c) => /^產檢/.test(n) || /^prenatal(_leave)?$/i.test(c),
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
    matches: (n, c) => /陪產/.test(n) || /^paternity(_leave)?$/i.test(c),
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
    matches: (n, c) => /育兒假/.test(n) || (/^childcare(_leave)?$/i.test(c) && !/育嬰/.test(n)),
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
    matches: (n, c) => (/育嬰|育兒/.test(n) && !/育兒假/.test(n)) || /^parental(_leave)?$/i.test(c),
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
 * 順序：主檔標記（sick／menstrual）→ code 完全相同 → 名稱／代碼相近。泛用「喪假」看不出親屬關係 → 以最寬的 8 日。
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
  return /喪假/.test(name) ? "bereavement_8" : null;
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

/** 事件型假別往前看幾天算同一次事件（沒有填事件日期的單用；填了事件日期就只認同一天的）。 */
export const EVENT_LOOKBACK_DAYS: Partial<Record<StatutoryLeaveKind, number>> = {
  marriage: 365,
  bereavement_8: 100,
  bereavement_6: 100,
  bereavement_3: 100,
  prenatal: 300,
  paternity: 300,
};

/** 超額要自動轉事假的種類。 */
export function splitsToPersonal(kind: StatutoryLeaveKind | null): kind is StatutoryCapKind {
  return !!kind && statutoryLeaveDef(kind).overLimit === "to_personal";
}

/**
 * 本單逐日時數中，超過法定額度的部分（日期 → 小時）。依日期先後吃額度。
 *   • 曆年型（家庭照顧假、事假）：各年分開算；used 只看同一年。
 *   • 事件型：used 由呼叫端先篩成同一次事件；額度依請假日選版。切點前已把舊額度請完的，切點後不再多給（過渡規定）。
 */
export function overLimitHoursByDate(input: {
  kind: StatutoryCapKind;
  mine: HoursByDate;
  used: HoursByDate;
  hoursPerDay: number;
  factor?: number;
}): Map<string, number> {
  const { kind, mine, used, hoursPerDay, factor = 1 } = input;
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
    // 額度內已用：同年（曆年型）或同一次事件（全部）；本單前面幾天只算「額度內」的部分。
    const usedHours = byYear ? sum((d) => d.slice(0, 4) === date.slice(0, 4)) : sum(() => true);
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
 * 公司比例低於系統預設值（自動建立假別時寫入的法定值）＝公司特別優待 → 與法定取低；等於或高於預設 → 直接用法定
 * （所以年資未滿 6 個月的產假會是減半、超過 30 日的病假會是不給薪，不會被主檔的一般比例蓋掉）。
 */
export function favorableDeductRate(kind: StatutoryLeaveKind, companyRate: number, statutoryRate: number): number {
  const preset = statutoryLeaveDef(kind).versions[0]!.deductRate;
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
 * 病假＋住院＋安胎＋第 4 日起生理假，曆年合計超過 30 日半薪額度的時數（`日期|code` → 小時）。
 * 依日期先後吃額度；生理假前 3 日不佔。生理假本身超過後仍維持半薪，所以不列在結果裡，但會佔掉額度。
 */
export function sickPoolOverHours(entries: readonly SickPoolEntry[], hoursPerDay: number, factor = 1): Map<string, number> {
  const hpd = hoursPerDay > 0 ? hoursPerDay : 8;
  const cap = round2(statutoryLeaveVersion("sick", "9999-12-31").days! * hpd * factor);
  const menstrualFree = round2(statutoryLeaveVersion("menstrual", "9999-12-31").days! * hpd);
  const pool = new Map<string, number>();
  const menstrual = new Map<string, number>();
  const out = new Map<string, number>();
  const sorted = entries.filter((e) => inSickPool(e.kind) && e.hours > 0).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  for (const e of sorted) {
    const year = e.date.slice(0, 4);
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
  const rate = favorableDeductRate(kind, company, statutoryDeductRate(kind, date, junior));
  const over = Math.min(minutes, Math.round((ctx.sickOver?.get(`${date}|${code}`) ?? 0) * 60));
  if (over <= 0) return [{ minutes, deductRate: rate }];
  const overRate = favorableDeductRate(kind, company, 1);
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
