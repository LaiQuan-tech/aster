/**
 * 值日／總機輪播：從過去的排班推回「上次的名單與順序」和「下一位是誰」（純函式；2026-12-27）。
 * 後端沒有存名單，只有每天排到誰，所以由最近一批（同一次產生）的結果推：先找重複的週期，
 * 偶爾幾天被換人不影響；看不出週期（天數太少、換人太多）就照第一次出現的順序。
 */
export interface RosterDay {
  work_date: string;
  employee_id: string;
  batch_id: string | null;
}

export interface NextRotation {
  /** 有序名單（只含 `isActive` 的人）。 */
  participants: string[];
  /** 從誰開始；沒有名單 → ""。 */
  startEmpId: string;
}

/** 最近一次「產生輪播」的那一批；單日指派（一批只有一天）不算。都沒有整批的 → 用全部。 */
function latestBatch(rows: readonly RosterDay[]): RosterDay[] {
  const sorted = [...rows].sort((a, b) => a.work_date.localeCompare(b.work_date));
  const size = new Map<string | null, number>();
  for (const r of sorted) size.set(r.batch_id, (size.get(r.batch_id) ?? 0) + 1);
  const last = sorted.filter((r) => r.batch_id !== null && size.get(r.batch_id)! > 1).at(-1);
  return last ? sorted.filter((r) => r.batch_id === last.batch_id) : sorted;
}

function mostCommon(ids: readonly string[]): string {
  const count = new Map<string, number>();
  for (const id of ids) count.set(id, (count.get(id) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}

/** 至少輪滿兩圈、最多兩成的日子對不上，才算找到週期。 */
function rotationOf(ids: readonly string[]): string[] | null {
  for (let n = 1; n * 2 <= ids.length; n++) {
    const order = Array.from({ length: n }, (_, k) => mostCommon(ids.filter((_, i) => i % n === k)));
    const off = ids.filter((id, i) => id !== order[i % n]).length;
    if (new Set(order).size === n && off * 5 <= ids.length) return order;
  }
  return null;
}

export function nextRotation(rows: readonly RosterDay[], isActive: (id: string) => boolean): NextRotation {
  const ids = latestBatch(rows).map((r) => r.employee_id);
  if (ids.length === 0) return { participants: [], startEmpId: "" };
  const rotation = rotationOf(ids);
  const order = rotation ?? [...new Set(ids)];
  const next = rotation ? ids.length % rotation.length : (order.indexOf(ids.at(-1)!) + 1) % order.length;
  // 下一位離職了就再往後找第一位在職的。
  const startEmpId = [...order.slice(next), ...order.slice(0, next)].find(isActive) ?? "";
  return { participants: order.filter(isActive), startEmpId };
}
