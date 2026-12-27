/**
 * 放款單狀態的中文，畫面（apps/web/src/lib/disbursements-api.ts）與放款紀錄 Excel
 * （apps/api/src/lib/xlsx/disbursements.ts）共用同一份，新增狀態只改這裡。
 */
export const DISBURSEMENT_STATUS_LABELS = {
  draft: "草稿",
  pending_approval: "待簽核",
  approved: "已核准",
  paid: "已匯款",
  void: "作廢",
} as const;
