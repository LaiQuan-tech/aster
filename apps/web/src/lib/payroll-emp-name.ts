import type { Employee } from "@/lib/admin-api";
import { rosterLabel, type PeriodEmployeeRow } from "@/lib/payroll-month-api";

/**
 * 薪資頁的員工顯示名稱查詢（月結發薪頁、工資清冊、執行結果訊息共用）。
 *
 * 以前是每次呼叫各做一次 `employees.find` ＋ `roster.find`（O(n)），工資清冊排序與逐列顯示會呼叫上萬次；
 * 這裡一次建成 Map，查詢 O(1)。輸出規則逐字不變：
 *   1. 員工清單有這個人 → 「工號 · 姓名」（沒工號就只有姓名）——同 id 重複時取第一筆（同 Array.find）
 *   2. 否則逐人列表（PeriodEmployeeRow）有 → rosterLabel(r)
 *   3. 都沒有 → id 前 8 碼
 */
export function makeEmpNameLookup(
  employees: readonly Pick<Employee, "id" | "name" | "emp_no">[],
  roster: readonly Pick<PeriodEmployeeRow, "employeeId" | "empNo" | "employeeName">[] | null | undefined,
): (id: string) => string {
  const names = new Map<string, string>();
  for (const r of roster ?? []) if (!names.has(r.employeeId)) names.set(r.employeeId, rosterLabel(r));
  const fromEmployees = new Set<string>();
  for (const e of employees) {
    if (fromEmployees.has(e.id)) continue;
    fromEmployees.add(e.id);
    names.set(e.id, e.emp_no ? `${e.emp_no} · ${e.name}` : e.name);
  }
  return (id: string) => names.get(id) ?? id.slice(0, 8);
}

/** 依顯示名稱排序（localeCompare，與舊版 comparator 相同；Array.sort 穩定，同名維持原順序）。先算好 key 再排。 */
export function sortByEmpName<T extends { employee_id: string }>(rows: readonly T[], empName: (id: string) => string): T[] {
  const keyed = rows.map((row) => ({ row, key: empName(row.employee_id) }));
  keyed.sort((a, b) => a.key.localeCompare(b.key));
  return keyed.map((k) => k.row);
}
