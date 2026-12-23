/**
 * statutory-tw — 台灣勞健保／就保法定數值 (依生效日分版)。純資料＋純函式、零相依 (web 直接 import 這支原始檔)。
 *
 * 2026-12-24 業主:費率與級距直接跟法規走,管理員不必設定。薪資月份 ≥ 2026-01 一律用這裡的數值
 * (services/payroll-inputs loadRuleConfigFor 注入),租戶規則裡舊的 insurance／勞退分級表不再採用。
 *
 * 每年更新:勞動部、健保署約 10～12 月公告次年數值 → 在 STATUTORY_TW 加一版 (不可改舊版),並清掉該版 pending。
 * 勞退月提繳分級表在 pension-wage-levels DEFAULT_PENSION_WAGE_BRACKETS,同時要加一版。
 */

export interface StatutorySource {
  label: string;
  url: string;
}

export interface StatutoryTwVersion {
  /** 'YYYY-MM-DD'。 */
  effectiveFrom: string;
  labor: {
    /** 勞保普通事故保險費率。 */
    ordinaryRate: number;
    /** 就業保險費率。 */
    employmentRate: number;
    /** 勞工自付比例 (勞保、就保同)。 */
    employeeShare: number;
    /** 勞保投保薪資分級表 (第 1 級 = 最低工資)。 */
    levels: readonly number[];
    /** 部分工時 (薪資未達最低工資) 級距。 */
    partTimeLevels: readonly number[];
    /** 庇護性就業者另有的低級距 (不自動選,只認 HR 申報值)。 */
    shelteredLevels: readonly number[];
    /** 就保投保薪資分級表 (2027 起與勞保脫鉤,上限 50,600)。 */
    employmentLevels: readonly number[];
  };
  health: { rate: number; employeeShare: number; levels: readonly number[] };
  minimumWage: { monthly: number; hourly: number };
  sources: readonly StatutorySource[];
  /** 尚待正式公告的項目 (目前用草案或現行值);空 = 全部已公告。 */
  pending: readonly string[];
}

const LABOR_UPPER = [31800, 33300, 34800, 36300, 38200, 40100, 42000, 43900, 45800] as const;
const HEALTH_UPPER = [
  ...LABOR_UPPER, 48200, 50600, 53000, 55400, 57800, 60800, 63800, 66800, 69800, 72800, 76500, 80200, 83900, 87600,
  92100, 96600, 101100, 105600, 110100, 115500, 120900, 126300, 131700, 137100, 142500, 147900, 150000, 156400, 162800,
  169200, 175600, 182000, 189500, 197000, 204500, 212000, 219500, 228200, 236900, 245600, 254300, 263000, 273000, 283000,
  293000, 303000, 313000,
] as const;
const PART_TIME_2026 = [
  11100, 12540, 13500, 15840, 16500, 17280, 17880, 19047, 20008, 21009, 22000, 23100, 24000, 25250, 26400, 27600, 28590,
] as const;
const SHELTERED = [6000, 7500, 8700, 9900] as const;

/** 依生效日由舊到新。 */
export const STATUTORY_TW: readonly StatutoryTwVersion[] = [
  {
    effectiveFrom: "2026-01-01",
    labor: {
      ordinaryRate: 0.115,
      employmentRate: 0.01,
      employeeShare: 0.2,
      levels: [29500, 30300, ...LABOR_UPPER],
      partTimeLevels: PART_TIME_2026,
      shelteredLevels: SHELTERED,
      employmentLevels: [29500, 30300, ...LABOR_UPPER],
    },
    health: { rate: 0.0517, employeeShare: 0.3, levels: [29500, 30300, ...HEALTH_UPPER] },
    minimumWage: { monthly: 29500, hourly: 196 },
    sources: [
      { label: "勞保、就保保險費合計表（115 年）", url: "https://www.bli.gov.tw/Files/25696" },
      { label: "勞保投保薪資分級表（勞動保2字第1140091863號）", url: "https://www.bli.gov.tw/Files/25661" },
      { label: "健保投保金額分級表（115-01-01 施行，114-12-12 發布）", url: "https://www.mohw.gov.tw/dl-98420-ec7a34cc-eb53-400d-9610-ac2001b76ea7.html" },
      { label: "健保法第 18、27 條（自付 30%、眷屬最多 3 口）", url: "https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=L0060001" },
      { label: "最低工資", url: "https://www.mol.gov.tw/1607/28162/28166/28180/99861/28184/29016/" },
    ],
    pending: [],
  },
  {
    effectiveFrom: "2027-01-01",
    labor: {
      ordinaryRate: 0.12,
      employmentRate: 0.01,
      employeeShare: 0.2,
      levels: [30900, ...LABOR_UPPER],
      partTimeLevels: [...PART_TIME_2026, 29500],
      shelteredLevels: SHELTERED,
      employmentLevels: [30900, ...LABOR_UPPER, 48200, 50600],
    },
    health: { rate: 0.0517, employeeShare: 0.3, levels: [30900, ...HEALTH_UPPER] },
    minimumWage: { monthly: 30900, hourly: 205 },
    sources: [
      { label: "勞保、就保保險費合計表（116 年）", url: "https://www.bli.gov.tw/Files/26671" },
      { label: "勞保投保薪資分級表（勞動保2字第1150092891號）", url: "https://www.bli.gov.tw/Files/26684" },
      { label: "就保投保薪資上限 50,600（勞動部說明）", url: "https://www.mol.gov.tw/1607/1632/1633/102791/" },
      { label: "就保投保薪資分級表（草案，勞動保1字第1150157821號預告）", url: "https://gazette.nat.gov.tw/EG_FileManager/eguploadpub/eg032224/ch08/type3/gov82/num19/Eg.pdf" },
      { label: "健保投保金額分級表（草案，衛部保字第1151260596號預告）", url: "https://gazette.nat.gov.tw/EG_FileManager/eguploadpub/eg032222/ch08/type3/gov70/num34/Eg.pdf" },
      { label: "最低工資", url: "https://www.mol.gov.tw/1607/28162/28166/28180/99861/28184/29016/" },
    ],
    pending: ["健保費率（暫用現行 5.17%）", "健保投保金額分級表（暫用預告草案）", "就業保險投保薪資分級表（暫用預告草案）"],
  },
];

/** 內建法定數值涵蓋的第一個月份;更早的月份維持租戶規則的舊行為。 */
export const STATUTORY_TW_FIRST_PERIOD = "2026-01";

/** 某月份 ('YYYY-MM') 適用的版本:生效日 ≤ 該月 1 日的最新一版;早於 2026-01 → null。 */
export function statutoryTwFor(period: string): StatutoryTwVersion | null {
  const date = `${period}-01`;
  let picked: StatutoryTwVersion | null = null;
  for (const v of STATUTORY_TW) if (v.effectiveFrom <= date && (!picked || v.effectiveFrom > picked.effectiveFrom)) picked = v;
  return picked;
}

/** 某月份之後的下一版 (設定頁預告用);沒有 → null。 */
export function nextStatutoryTw(period: string): StatutoryTwVersion | null {
  const date = `${period}-01`;
  return STATUTORY_TW.find((v) => v.effectiveFrom > date) ?? null;
}

/** 依生效日取版本 (規則裡的 insurance.statutory.effectiveFrom 標記)。 */
export function statutoryTwByEffectiveFrom(effectiveFrom: string): StatutoryTwVersion | null {
  return STATUTORY_TW.find((v) => v.effectiveFrom === effectiveFrom) ?? null;
}

/** 執行薪資時要提醒的事:該年度尚未內建 (沿用舊版)、部分數值待正式公告。沒有 = []。 */
export function statutoryTwWarnings(period: string): string[] {
  const v = statutoryTwFor(period);
  if (!v) return [];
  const out: string[] = [];
  const year = period.slice(0, 4);
  const builtin = v.effectiveFrom.slice(0, 4);
  if (builtin < year) out.push(`系統尚未內建 ${year} 年勞健保法定費率與級距，目前沿用 ${builtin} 年數值，請先聯絡系統維護人員更新再定案`);
  if (v.pending.length > 0) out.push(`${builtin} 年勞健保尚待政府正式公告：${v.pending.join("、")}；公告後若有不同需重算`);
  return out;
}
