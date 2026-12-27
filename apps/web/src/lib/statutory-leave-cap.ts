/**
 * 法定假別額度（web 端入口）。數字、分版、假別判斷全部在 @hr/rules statutory-leave-tw.ts（與 API、薪資同一份），
 * 這裡只轉出，另加「從員工自己的餘額桶算法定額度」的顯示用函式。
 * 只在該假別沒有 HR 設定的額度桶（entitled＋deferred ≤ 0）時顯示；HR 有設額度就以 HR 為準。
 */

import { statutoryCapHours, statutoryCapKindOf, statutoryCapLabel, type StatutoryCapKind } from "@hr/rules";
import { balanceBucketFor, type BalanceBucketLike } from "./request-forms";
import { formatLeaveDuration, formatLeaveRemaining } from "./leave-duration";

export {
  bereavementDaysOfName,
  isWholeDayLeave,
  statutoryCapDays,
  statutoryCapHours,
  statutoryCapKindOf,
  statutoryCapLabel,
  type StatutoryCapKind,
} from "@hr/rules";

export const PARENTAL_LEAVE_WHOLE_DAYS_MESSAGE = "育嬰假、育兒假須以日申請；臨時照顧小孩請改請家庭照顧假（可按小時）";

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

/** 送單提示（超過法定額度時系統怎麼處理；實際時數送出時由 API 算給員工確認）。 */
export function statutoryOverText(kind: StatutoryCapKind, dateKey: string): string {
  const label = statutoryCapLabel(kind, dateKey);
  if (kind === "personal") return "要確認：事假已達法定 14 日上限，建議改請特休；仍要請事假需主管明確同意";
  if (kind === "parental") return `超過育嬰假額度（${label}），多名子女等情形由 HR 確認`;
  return `要確認：已達${label}上限，超過的部分改以事假計（不給薪）`;
}
