/**
 * 下包「專業科目」下拉（2026-12-10 會議）。清單在 設定 → 選項清單 → 下包專業科目，租戶自訂、最多 100 項。
 * 下包上存的是科目**文字**（project_subcontracts.discipline），清單改名或刪除不影響既有下包。
 */
import type { OptionItem } from "./option-lists-api";

export const SUBCONTRACT_DISCIPLINE_LIST_KEY = "subcontract_discipline";

/** 啟用中的科目（依排序）；這一列目前存的科目不在清單裡（已停用、改名或舊資料）就補在最後，存檔才不會被清掉。 */
export function subcontractDisciplineOptions(items: readonly OptionItem[], current?: string | null): string[] {
  const labels = items.filter((item) => item.isActive !== false).map((item) => item.label);
  const cur = current?.trim();
  return cur && !labels.includes(cur) ? [...labels, cur] : labels;
}
