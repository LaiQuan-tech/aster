/** 請假單列上的法定假資訊（API services/statutory-request-info.ts 附的 statutory_info）→ 簽核卡、清單顯示的文字。 */

export interface StatutoryRequestInfo {
  /** 結婚登記日／往生日期／預產期或分娩日；這種假不用填 → null。 */
  eventLabel: string | null;
  eventDate: string | null;
  relation: string | null;
  relationLabel: string | null;
  /** 會怎麼拆、要確認什麼（已核准＝實際怎麼拆）。 */
  message: string | null;
  splitHours: number;
  /** 簽核中且要拆：員工確認了沒；不用拆 → null。 */
  employeeConfirmed: boolean | null;
  needsConsent: boolean;
  infos: string[];
}

type RowLike = { kind: string; status?: string; statutory_info?: StatutoryRequestInfo | null };

/** 喪假才要填與往生者的關係。 */
export const eventNeedsRelation = (info: Pick<StatutoryRequestInfo, "eventLabel">): boolean => info.eventLabel === "往生日期";

/** 員工要先按「確認拆分」主管才能核准。 */
export const needsSplitConfirm = (row: RowLike): boolean =>
  row.kind === "leave" && row.status === "pending" && row.statutory_info?.employeeConfirmed === false;

export function statutoryInfoLines(row: RowLike): string[] {
  const info = row.kind === "leave" ? row.statutory_info : null;
  if (!info) return [];
  const lines: string[] = [];
  if (info.eventLabel) lines.push(`${info.eventLabel}：${info.eventDate ?? "未填"}${info.relationLabel ? `（${info.relationLabel}）` : ""}`);
  lines.push(...info.infos);
  if (info.message) lines.push(info.message);
  if (info.employeeConfirmed === true) lines.push("員工已確認這個拆法");
  if (info.employeeConfirmed === false) lines.push("請假本人還沒確認這個拆法，確認後才能核准");
  return lines;
}
