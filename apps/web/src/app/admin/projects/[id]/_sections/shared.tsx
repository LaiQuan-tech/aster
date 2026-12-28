/**
 * 專案詳情頁（/admin/projects/[id]）各 section 共用的型別與純函式。
 * B0 拆檔時自 page.tsx 原封搬出，內容不變。
 */
import { apiErrorMessage } from "@/lib/api-client";
import type { Dispatch, SetStateAction } from "react";
import { TAIPEI_TZ, todayKey as essTodayKey } from "@/lib/ess-format";
/** 專案各卡片的金額顯示（最多 3 位小數），共用 lib/money 的 formatMoney3。 */
export { formatMoney3 as fmtMoney } from "@/lib/money";
import { conflictMessageOf } from "@/lib/invoiced-ack";
import {
  PROJECT_REPLACED_LOCKED_TEXT,
  lookupErrorCode,
  type Subcontract,
  type SubcontractsResponse,
  type BillingScheduleExt,
} from "@/lib/projects-ext-api";

/** useState 的 setter 型別，各 section 以 props 接收 page.tsx 的共用 state。 */
export type Setter<T> = Dispatch<SetStateAction<T>>;

/** 後端的錯誤碼翻成人看得懂的話（既有：合約／狀態／成員這些流程用）。 */
export const STATUS_ERRORS: Record<string, string> = {
  project_replaced_locked: PROJECT_REPLACED_LOCKED_TEXT,
  project_unlock_boss_only: "此專案已被新階段取代並封存，只有老闆或平台管理員可以取消封存。",
  status_reason_required: "變更案情狀態必須填理由。",
  archive_requires_non_active: "「進行中」的專案不能封存。要收起來請先改成暫停、結案或已解約。",
  invalid_status: "狀態值不合法。",
  override_reason_required: "人工指定金額必須填理由——偏離期程的金額是談出來的，要留得下痕跡。",
  billed_installment_not_removable: "已請款的期別不能移除。帳已經出去了，移掉那筆應收會憑空消失。",
  invoiced_installment_not_removable: "已開發票的期別不能移除。請先撤銷開票再移除。",
  conflict_retry: "資料已被他人更新，請重新整理後再試。",
  invoiced_amount_mismatch: "此期金額已變動，請重新整理確認後再開票。",
  invoiced_frozen: "已開發票的期別金額已凍結，不能改百分比／金額；要改請先撤銷開票或用「修正」換發票。",
  invoiced_change_reason_required: "確認已開票期別金額變動時必須填理由。",
  invoiced_amount_would_change: "這次修改會讓已開發票的期別金額變動（例如它在吸收尾差），請調整其他期別讓該期金額不變，或先撤銷該期開票。",
  advance_not_invoiceable: "技師公會代墊（代墊款）不開發票。",
  duplicate_installment_no: "期別編號重複。",
  duplicate_billing_id: "同一期別在期程裡出現兩次，請重新整理後再存。",
  installment_no_taken: "期別編號已存在。",
  amount_unknown: "算不出這期金額：本案還沒有合約金額（只有報價單時 % 不會換算成金額），或這期沒有 % 也沒有金額。請在「訂單」勾選合約書並填銷售金額（未稅），或在這期金額欄直接填金額（人工指定，要填理由）。",
  already_billed: "這期已經標記請款過了。",
  not_billed: "這期還沒標記請款。",
  forbidden_contract_content: "合約內容／說明只有該案經理、承辦與 HR 能填寫。",
  primary_contract_requires_main_endpoint: "主合約要在申請單的「銷售金額（未稅）」格修改（或到下方「合約與報價單」改主合約），不能用一般合約的方式改。",
  stamp_duty_paid: "這份合約已登記貼印花稅，不能直接改成報價單；請先到下方「合約與報價單」處理。",
  not_a_contract: "這份文件不是我方承攬的合約書，不能「改成報價單」；請重新整理後再操作。",
  other_contracts_remain: "本案還有其他有效的合約書，只作廢一份訂單類型不會變成報價單；請先到下方「合約與報價單」處理那些合約，再改訂單類型。",
  switch_rollback_failed: "改報價單失敗，且已建立的報價單沒能自動撤銷——已建立的報價單需人工作廢（下方「合約與報價單」）。",
  already_deleted: "這份合約／報價單已經被作廢或刪除，請重新整理後再操作。",
  reason_required: "這個動作要填理由，請填寫後再存。",
  already_received: "這期已經登記入帳過了（可能別人剛存過），請重新整理確認。",
  received: "這期已入帳，金額與 % 已凍結、也不能移除；要改請先到下方「分期請款期程」撤銷入帳（要填理由）。",
  not_received: "這期還沒入帳，不必撤銷入帳；請重新整理確認。",
  not_invoiced: "這期還沒開票，請重新整理確認。",
  already_invoiced: "這期已經開過發票了（可能別人剛存過），請重新整理確認；要換發票請用發票格旁的「修正」。",
  reorder_unavailable: "系統尚未開通期別拖曳排序（資料庫待更新）：請先把期別順序改回原樣再存，其他修改不受影響。",
  stale_schedule: "期程已被別人改過，請按「還原」重新整理後再改一次。",
};

/** 今天（台北）'YYYY-MM-DD'。以前用 UTC 切片，台北 00:00–08:00 會拿到昨天。 */
export const todayKey = (): string => essTodayKey(TAIPEI_TZ);

export type SubRow = Subcontract & { _key: string; _origKind?: Subcontract["kind"] | null; _origRate?: number | null };
let subSeq = 0;
export const newSubKey = () => `newsub-${Date.now()}-${subSeq++}`;
export function toSubRows(list: Subcontract[]): SubRow[] {
  return list.map((s) => ({ ...s, _key: s.id ?? newSubKey(), ...(s.id ? { _origKind: s.kind, _origRate: s.withholdingRate } : {}) }));
}
export function emptySubcontractsResponse(): SubcontractsResponse {
  return { subcontracts: [], summary: { subcontractTotal: 0, technicianTotal: 0, total: 0, paidTotal: 0, withheldTotal: 0 } };
}
export function emptyBillingSchedule(): BillingScheduleExt {
  return {
    contract: { total: null, base: 0, changeOrders: 0 },
    installments: [],
    summary: {
      percentageTotal: 0, effectiveTotal: 0, unallocatedResidue: 0, guildAdvanceTotal: 0,
      billedTotal: 0, unbilledTotal: 0, invoicedTotal: 0, receivedTotal: 0, unreceivedTotal: 0,
    },
    warnings: [],
  };
}

export function humanError(err: unknown, fallback: string): string {
  // conflict_retry 依 committed 分兩種：已存檔（勿重送，請核對發票）／沒存（請重新整理後再試）。
  const conflict = conflictMessageOf(err);
  if (conflict) return conflict;
  const msg = err instanceof Error ? err.message : fallback;
  // 錯誤碼完全相同才算（2026-12-10）：子字串比對會讓 not_received 對到 received、*_reason_required 對到 reason_required。
  const text = lookupErrorCode(err, STATUS_ERRORS, msg);
  if (text) return text;
  if (lookupErrorCode(err, { code_immutable: "專案序號不可變更。" }, msg)) return "專案序號不可變更。";
  return apiErrorMessage(err, fallback);
}
