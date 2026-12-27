/** 部門上層檢查純函式（拖曳改上層防循環）；路由層負責查本租戶部門後呼叫。 */
/**
 * 上層部門檢查：parentId 必須是本租戶部門，且不能是自己或自己的子孫（循環）。
 * 回錯誤 body；合法回 null。拖曳改上層與編輯表單共用這道後端防線（前端擋只是體驗）。
 */
export function departmentParentError(
  departments: readonly { id: string; parent_id: string | null }[],
  deptId: string | null,
  parentId: string | null | undefined,
): { error: string; message: string } | null {
  if (!parentId) return null
  const byId = new Map(departments.map((d) => [d.id, d]))
  if (!byId.has(parentId)) return { error: "parent_not_in_tenant", message: "上層部門不存在" }
  if (!deptId) return null
  // 從 parentId 往上走，碰到自己就是循環（含 parentId === 自己）。
  let cur: string | null = parentId
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    if (cur === deptId) return { error: "department_cycle", message: "部門不能移到自己或自己的子部門底下" }
    seen.add(cur)
    cur = byId.get(cur)?.parent_id ?? null
  }
  return null
}

