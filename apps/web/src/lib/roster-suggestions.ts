/** 名冊少輸入：從既有資料挑建議值、找出統編重複的客戶（純函式）。 */

/** 既有值去重，常用的排前面；空白不列。給 <datalist> 用，仍可自己填新的。 */
export function existingValues<T>(rows: readonly T[], pick: (row: T) => string | null | undefined): string[] {
  const count = new Map<string, number>();
  for (const row of rows) {
    const value = (pick(row) ?? "").trim();
    if (value) count.set(value, (count.get(value) ?? 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hant")).map(([value]) => value);
}

/** 統編（8 碼填滿才比）和名冊其他客戶相同的那幾筆；`selfId`＝正在編輯的這一筆，不算。 */
export function clientsWithTaxId<T extends { id: string; taxId?: string | null }>(clients: readonly T[], taxId: string, selfId?: string | null): T[] {
  const key = taxId.trim();
  if (!/^\d{8}$/.test(key)) return [];
  return clients.filter((c) => c.id !== selfId && (c.taxId ?? "").trim() === key);
}
