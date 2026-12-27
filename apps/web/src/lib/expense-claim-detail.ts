/** 後台報銷單明細要列的內容（報銷區塊展開列與右側處理面板共用）；有資料才列。純函式。 */
import type { ExpenseClaim } from "./admin-api";
import { advanceDate, advanceStatusLabel, advanceSubject } from "./advance-view";
import { fmtDateShort, fmtMoney } from "./ess-format";
import { tripTypeText } from "./request-forms";

export interface ClaimDetailRow {
  label: string;
  value: string;
}

type ClaimLike = Pick<ExpenseClaim, "note" | "status" | "status_reason" | "trip_request_id" | "advance_id" | "trip" | "advance">;

/** 「10/12–10/14 出差（跨縣市）・台中」；API 沒帶摘要（讀不到、舊版）→「已綁定」。 */
function tripText(claim: ClaimLike): string {
  const t = claim.trip;
  if (!t) return "已綁定";
  const from = fmtDateShort(t.start_at);
  const to = fmtDateShort(t.end_at);
  const place = t.location?.trim();
  return `${from === to ? from : `${from}–${to}`} ${tripTypeText(t) ?? "公出／出差"}${place ? `・${place}` : ""}`;
}

function advanceText(claim: ClaimLike): string {
  const a = claim.advance;
  if (!a) return "已綁定";
  return `${advanceDate(a)} ${advanceSubject(a)}，預支 ${fmtMoney(a.amount)}（${advanceStatusLabel(a.status)}）`;
}

export function claimDetailRows(claim: ClaimLike): ClaimDetailRow[] {
  const rows: ClaimDetailRow[] = [];
  const reason = claim.status_reason?.trim();
  if (reason) rows.push({ label: claim.status === "cancelled" ? "撤回理由" : claim.status === "rejected" ? "退件理由" : "處理說明", value: reason });
  const note = claim.note?.trim();
  if (note) rows.push({ label: "備註", value: note });
  if (claim.trip_request_id) rows.push({ label: "綁定出差單", value: tripText(claim) });
  if (claim.advance_id) rows.push({ label: "綁定預支", value: advanceText(claim) });
  return rows;
}
