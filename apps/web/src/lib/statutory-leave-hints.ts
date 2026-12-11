/**
 * ESS 請假表單的法定假別說明（2026-12-11 法定假別補齊）：選了假別就在下拉選單下方顯示
 * 「可請幾日、給不給薪、要附什麼證明」。假別清單與給薪規則見 API services/statutory-leave-presets.ts，
 * 這裡只負責顯示文字（認假別的規則與 statutory-leave-cap 相同：先看 code，再看名稱）。
 */

import { statutoryCapKindOf } from "./statutory-leave-cap";

export interface StatutoryLeaveHint {
  /** 一行說明：天數與給薪。 */
  text: string;
  /** 建議附的證明（需憑證的假別用在附件欄的提示）。 */
  proof?: string;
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

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, "");

/** 喪假三項的親屬關係（選單旁說明用）。 */
export const BEREAVEMENT_RELATIONS: ReadonlyArray<{ days: number; relations: string }> = [
  { days: 8, relations: "父母、養父母、繼父母、配偶" },
  { days: 6, relations: "祖父母、子女、配偶之父母／養父母／繼父母" },
  { days: 3, relations: "曾祖父母、兄弟姊妹、配偶之祖父母" },
];

export function isBereavementLeaveType(type: TypeLike | null | undefined): boolean {
  const k = statutoryCapKindOf(type);
  return k === "bereavement_8" || k === "bereavement_6" || k === "bereavement_3";
}

/**
 * 這個假別實際的給薪說法：依假別設定的扣薪比例（deduct_rate；空＝依「支薪」：支薪 0、不支薪 1）組字，
 * 不寫死「工資照給」——公司若把法定全薪的假改成扣薪，畫面要跟著顯示實際規則。
 */
export function leavePayText(type: TypeLike | null | undefined): string | null {
  if (!type) return null;
  const raw = type.deduct_rate;
  let rate: number | null = null;
  if (raw !== null && raw !== undefined && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) rate = n;
  }
  if (rate === null) {
    if (type.paid === undefined || type.paid === null) return null;
    rate = type.paid ? 0 : 1;
  }
  if (rate <= 0) return "工資照給";
  if (rate >= 1) return "不給薪";
  if (Math.abs(rate - 0.5) < 0.001) return "工資減半";
  return `扣薪比例 ${rate}`;
}

interface HintParts {
  /** 「婚假：14 日」這種前段。 */
  head: string;
  /** 法定給薪（讀不到假別設定時才用）。 */
  lawPay: string;
  /** 補充說明（放在給薪之後）。 */
  tail?: string;
  proof?: string;
}

function hintParts(type: TypeLike): HintParts | null {
  const name = norm(type.name);
  const code = (type.code ?? "").trim();
  const declared = (type.statutoryKind ?? type.statutory_kind ?? "").trim();
  const kind = statutoryCapKindOf(type);
  switch (kind) {
    case "bereavement_8":
    case "bereavement_6":
    case "bereavement_3": {
      const days = Number(kind.slice(-1));
      const rel = BEREAVEMENT_RELATIONS.find((r) => r.days === days)!;
      return { head: `喪假（${rel.relations}）：可請 ${days} 日`, lawPay: "工資照給", proof: "訃聞、死亡證明或除戶謄本" };
    }
    case "marriage":
      return { head: "婚假：14 日（2026-10-01 起）", lawPay: "工資照給", tail: "結婚登記前 10 日起 3 個月內請畢", proof: "結婚證書或戶籍謄本" };
    case "prenatal":
      return { head: "產檢假：妊娠期間 7 日，可按半日或小時請", lawPay: "工資照給", proof: "孕婦健康手冊產檢紀錄或診斷證明" };
    case "paternity":
      return { head: "陪產檢及陪產假：合計 7 日", lawPay: "工資照給", tail: "陪產假須在配偶分娩當日及前後合計 15 日內請", proof: "配偶產檢紀錄或子女出生證明" };
    case "family_care":
      return { head: "家庭照顧假：一年 7 日，併入事假 14 日計算，可按小時請", lawPay: "不給薪", tail: "不影響全勤與考績" };
    case "personal":
      return { head: "事假：一年 14 日（含家庭照顧假）", lawPay: "不給薪" };
    case "parental":
      return { head: "育嬰假（育嬰留職停薪）：以日申請", lawPay: "不給薪", tail: "可另向勞保局申請育嬰留停津貼" };
    default:
      break;
  }
  if (declared === "menstrual" || /生理假/.test(name))
    return { head: "生理假：每月 1 日，全年 3 日內不併入病假，超過併入病假", lawPay: "工資減半" };
  if (declared === "sick" || /^(普通)?(傷)?病假/.test(name) || /^sick$/i.test(code))
    return { head: "病假：未住院一年 30 日", lawPay: "30 日內工資減半", proof: "診斷證明或就診收據" };
  if (/公傷/.test(name) || /^occupational_injury$/i.test(code))
    return { head: "公傷病假：職業災害醫療期間依實際需要", lawPay: "公司按原領工資補償", proof: "診斷證明與職災相關證明" };
  if (/^公假/.test(name) || /^official(_leave)?$/i.test(code))
    return { head: "公假：依實際需要（兵役召集、依法令出席等）", lawPay: "工資照給", proof: "召集令、開會或出席通知" };
  if (/^miscarriage_short$/i.test(code) || (/流產/.test(name) && /未滿/.test(name)))
    return { head: "流產假（妊娠未滿 3 個月）：2～3 個月 1 週、未滿 2 個月 5 日", lawPay: "法律沒有規定要給薪，依公司規定", proof: "醫師診斷證明" };
  if (/流產/.test(name) || /^miscarriage(_4w)?$/i.test(code))
    return { head: "流產假（妊娠 3 個月以上）：4 週", lawPay: "工資比照產假", tail: "到職未滿 6 個月減半", proof: "醫師診斷證明" };
  if (/安胎/.test(name) || /^pregnancy_rest$/i.test(code))
    return { head: "安胎休養：依醫囑，併入住院病假計算", lawPay: "一年 30 日內工資減半", proof: "醫師診斷證明（註明需安胎休養）" };
  if ((/^產假|分娩/.test(name) && !/陪產|產檢/.test(name)) || /^maternity(_leave)?$/i.test(code))
    return { head: "產假：分娩前後 8 週（依曆連續計算）", lawPay: "工資照給", tail: "產假開始時到職未滿 6 個月減半", proof: "子女出生證明或醫師診斷證明" };
  if (/^特休|特別休假|年假/.test(name) || /^(annual(_leave)?|pto)$/i.test(code)) return { head: "特休：依年資計算天數", lawPay: "工資照給" };
  return null;
}

export function statutoryLeaveHint(type: TypeLike | null | undefined): StatutoryLeaveHint | null {
  if (!type) return null;
  const parts = hintParts(type);
  if (!parts) return null;
  const pay = leavePayText(type) ?? parts.lawPay;
  return { text: `${parts.head}；${pay}${parts.tail ? `；${parts.tail}` : ""}。`, ...(parts.proof ? { proof: parts.proof } : {}) };
}
