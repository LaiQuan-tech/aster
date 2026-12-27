/**
 * 「我的假別額度」頁下方的「其他可請的假」：額度表沒列出的假別，各可請幾天、給不給薪、要附什麼證明。
 * 天數與給薪一律取自 statutoryLeaveHint（與請假表單同一份），這裡只負責挑選、合併喪假與排序。
 * 停用的假別 GET /leave-types 本來就不回，不必再濾。
 */
import type { LeaveType } from "./ess-api";
import { isCompLeaveType } from "./leave-balance-cap";
import { statutoryLeaveHint } from "./statutory-leave-hints";
import { quotaLabel } from "./custom-leave";
import { payLabel } from "./leave-pay-option";

export interface OtherLeave {
  key: string;
  name: string;
  detail: string;
  /** 喪假：各親屬關係可請幾日。 */
  relations?: Array<{ days: number; relations: string }>;
  /** 必附的證明；不必附 → 缺席。 */
  proof?: string;
  /** 還沒生效 → 生效日；detail 是生效後的內容。 */
  notBefore?: string;
}

type LeaveTypeLike = Pick<LeaveType, "id" | "code" | "name" | "paid" | "requiresAttachment" | "statutoryKind" | "isCustom" | "quotaPeriod" | "quotaDays" | "note" | "deduct_rate">;

export const CUSTOM_LEAVE_DETAIL = "天數與給薪依公司規定，請洽人資。";
export const COMP_LEAVE_DETAIL = "用加班換來的補休時數請假，剩餘時數在請假頁選「補休」就會顯示。";

export function otherLeaves(
  types: readonly LeaveTypeLike[],
  balances: ReadonlyArray<{ leave_type_id: string }>,
  dateKey: string,
): OtherLeave[] {
  const listed = new Set(balances.map((b) => b.leave_type_id));
  const items: OtherLeave[] = [];
  for (const type of types) {
    if (listed.has(type.id)) continue;
    const now = statutoryLeaveHint(type, dateKey);
    const notBefore = now?.notBefore;
    const hint = notBefore ? statutoryLeaveHint(type, notBefore) : now;
    const proof = type.requiresAttachment ? { proof: hint?.proof ?? "相關憑證" } : {};
    if (hint?.bereavement) {
      const { note, ...relation } = hint.bereavement;
      // 三種喪假合成一項；要不要附證明設得不同的才分開列。
      const key = `bereavement-${type.requiresAttachment === true}`;
      const group = items.find((i) => i.key === key);
      if (!group) items.push({ key, name: "喪假", detail: note, relations: [relation], ...proof });
      else if (!group.relations!.some((r) => r.days === relation.days)) {
        group.relations!.push(relation);
        group.relations!.sort((a, b) => b.days - a.days);
      }
      continue;
    }
    // 公司自訂假別：直接寫額度與給薪（薪資依給薪比例連動），不再叫員工去問人資。
    const customDetail = type.isCustom
      ? `公司假別：${quotaLabel(type)}、${payLabel({ paid: type.paid, deduct_rate: type.deduct_rate ?? null })}${type.note ? `。${type.note}` : ""}`
      : CUSTOM_LEAVE_DETAIL;
    const detail = hint?.detail ?? (isCompLeaveType(type) ? COMP_LEAVE_DETAIL : customDetail);
    items.push({ key: type.id, name: type.name, detail, ...proof, ...(notBefore ? { notBefore } : {}) });
  }
  // 現在就能請的在前，還沒生效的排最後。
  return [...items.filter((i) => !i.notBefore), ...items.filter((i) => i.notBefore)];
}
