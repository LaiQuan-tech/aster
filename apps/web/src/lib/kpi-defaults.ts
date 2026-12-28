/** 績效考核後台的自動帶入（純函式；2026-12-27）：項目代碼、考核者。 */
import { managerIdsOf, type ManagerFields } from "./manager-order";

/**
 * 新考核項目的代碼。分數是照代碼存的，所以既有項目的代碼絕不改；
 * 新的用隨機值而不是流水號，刪掉再新增的項目才不會接到舊項目的分數。
 */
export function newItemKey(random: () => string = () => crypto.randomUUID()): string {
  return `item_${random().replace(/-/g, "").slice(0, 12)}`;
}

/** 權重合計：四捨五入到 2 位，小數權重（33.3＋33.3＋33.4）才不會因浮點誤差判成不是 100。 */
export function kpiWeightTotal(items: ReadonlyArray<{ weight: number | string }>): number {
  return Math.round(items.reduce((sum, item) => sum + (Number(item.weight) || 0), 0) * 100) / 100;
}

type Dept = ManagerFields & { id: string; parent_id: string | null };

/**
 * 預設考核者＝部門主管：部門第 1 位主管起依序找，跳過本人與離職者，沒有就往上層單位找；都沒有 → null。
 * 與簽核鏈同一個順序（API middleware/scope managerChainFromDepartments）。
 */
export function defaultReviewerOf(
  employee: { id: string; dept_id: string | null },
  departments: readonly Dept[],
  isActive: (id: string) => boolean,
): string | null {
  const byId = new Map(departments.map((d) => [d.id, d]));
  const seen = new Set<string>();
  for (let dept = byId.get(employee.dept_id ?? ""); dept && !seen.has(dept.id); dept = byId.get(dept.parent_id ?? "")) {
    seen.add(dept.id);
    const found = managerIdsOf(dept).find((id) => id !== employee.id && isActive(id));
    if (found) return found;
  }
  return null;
}
