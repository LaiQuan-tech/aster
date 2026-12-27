/**
 * ESS 請假表單的法定假別說明：選了假別就在下拉選單下方顯示「可請幾日、給不給薪、要附什麼證明」。
 * 內容全部來自 @hr/rules statutory-leave-tw.ts，並依**請假日期**選當時的版本（跟薪資、API 同一份）。
 */

import {
  STATUTORY_LEAVES,
  favorableDeductRate,
  statutoryDeductRate,
  statutoryEventLabel,
  statutoryLeaveAvailable,
  statutoryLeaveDef,
  statutoryLeaveKindOf,
  statutoryLeaveVersion,
  type StatutoryLeaveKind,
} from "@hr/rules";
import { todayKey } from "./ess-format";

export interface StatutoryLeaveHint {
  /** 一行說明：天數與給薪（開頭帶假別名稱）。 */
  text: string;
  /** 同 text 但不帶假別名稱（清單已另列名稱時用）。 */
  detail: string;
  /** 喪假：這一種的親屬與日數，note＝三種共通的說明（清單合併成一項時用）。 */
  bereavement?: { days: number; relations: string; note: string };
  /** 建議附的證明（需憑證的假別用在附件欄的提示）。 */
  proof?: string;
  /** 這個假別在請假日還沒生效 → 生效日。 */
  notBefore?: string;
}

type TypeLike = {
  code?: string | null;
  name?: string | null;
  statutoryKind?: string | null;
  statutory_kind?: string | null;
  /** 假別設定的扣薪比例（PostgREST numeric 回字串）；空＝依 paid。 */
  deduct_rate?: string | number | null;
  paid?: boolean | null;
};

const kindOf = (type: TypeLike | null | undefined) =>
  type ? statutoryLeaveKindOf({ ...type, statutory_kind: type.statutory_kind ?? type.statutoryKind }) : null;

const bereavementRelations = (name: string) => name.replace(/^喪假（|）$/g, "");

/** 喪假三項的親屬關係（選單旁說明用）。 */
export const BEREAVEMENT_RELATIONS: ReadonlyArray<{ days: number; relations: string }> = STATUTORY_LEAVES.filter((d) =>
  d.kind.startsWith("bereavement_"),
).map((d) => ({ days: d.versions[0]!.days!, relations: bereavementRelations(d.name) }));

export function isBereavementLeaveType(type: TypeLike | null | undefined): boolean {
  return kindOf(type)?.startsWith("bereavement_") ?? false;
}

/** 事件型假別的日期欄位名稱；不需要 → null。 */
export function statutoryEventDateLabel(type: TypeLike | null | undefined): string | null {
  const kind = kindOf(type);
  return kind ? statutoryEventLabel(kind) : null;
}

/** 公司設定的扣薪比例（deduct_rate；空＝依「支薪」：支薪 0、不支薪 1）；讀不到 → null。 */
function companyRateOf(type: TypeLike): number | null {
  const raw = type.deduct_rate;
  if (raw !== null && raw !== undefined && raw !== "" && Number.isFinite(Number(raw))) return Number(raw);
  if (type.paid === undefined || type.paid === null) return null;
  return type.paid ? 0 : 1;
}

function rateText(rate: number): string {
  if (rate <= 0) return "工資照給";
  if (rate >= 1) return "不給薪";
  if (Math.abs(rate - 0.5) < 0.001) return "工資減半";
  return `扣薪比例 ${rate}`;
}

/** 實際給薪：公司設定與法定（請假日版本）對員工較有利者，與計薪一致。 */
function payText(type: TypeLike, kind: StatutoryLeaveKind, dateKey: string): string {
  const legal = statutoryDeductRate(kind, dateKey);
  const company = companyRateOf(type);
  const rate = company === null ? legal : favorableDeductRate(kind, company, legal, dateKey);
  const text = rateText(rate);
  if (rate === 0.5 && (kind === "sick" || kind === "pregnancy_rest")) return `一年 30 日內${text}，超過不給薪`;
  const junior = statutoryDeductRate(kind, dateKey, true);
  return rate < junior ? `${text}（產假開始時到職未滿 6 個月減半）` : text;
}

export function statutoryLeaveHint(type: TypeLike | null | undefined, dateKey: string = todayKey()): StatutoryLeaveHint | null {
  const kind = kindOf(type);
  if (!type || !kind) return null;
  const def = statutoryLeaveDef(kind);
  const proof = def.proof ? { proof: def.proof } : {};
  if (!statutoryLeaveAvailable(kind, dateKey)) {
    const detail = `自 ${def.availableFrom} 起才能請，請改選其他假別或日期。`;
    return { text: `${def.name}${detail}`, detail, notBefore: def.availableFrom, ...proof };
  }
  const v = statutoryLeaveVersion(kind, dateKey);
  const pay = `本公司${payText(type, kind, dateKey)}`;
  const line = (...parts: Array<string | undefined>) => `${parts.filter(Boolean).join("；")}。`;
  if (kind.startsWith("bereavement_")) {
    const detail = line(`可請 ${v.days} 日，可分次請`, pay, v.eligibility);
    const relations = bereavementRelations(def.name);
    return {
      text: `${def.name}：${detail}`,
      detail,
      bereavement: { days: v.days!, relations, note: line("可分次請", pay, v.eligibility) },
      ...proof,
    };
  }
  // 給薪另由 payText 寫（含未滿 6 個月減半），規則句裡的給薪字樣先拿掉，免得重複或剩半句。
  const rule = v.rule.replace(/；到職滿 6 個月工資照給，未滿減半/g, "").replace(/；?(，)?工資照給(?=[；，]|$)/g, "");
  const detail = line(rule, pay, v.eligibility);
  return { text: `${def.name}：${detail}`, detail, ...proof };
}
