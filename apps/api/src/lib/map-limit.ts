/**
 * 逐項執行 `fn`，同時最多 `limit` 個；結果照輸入順序回傳。給讀取，或**各自寫自己的資料、互不影響**的寫入用
 * （例：不同人的月表）；會互相影響的寫入照原順序序列執行，見 lib/parallel.ts。
 *
 * 有一項失敗就不再開新的，等已開始的都結束後，丟出**輸入順序最前面**那個錯誤——與逐項 await 的迴圈一致。
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const failures: Array<{ index: number; error: unknown }> = []
  const worker = async (): Promise<void> => {
    while (failures.length === 0 && next < items.length) {
      const index = next++
      try {
        out[index] = await fn(items[index] as T, index)
      } catch (error) {
        failures.push({ index, error })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker))
  if (failures.length > 0) throw failures.reduce((a, b) => (b.index < a.index ? b : a)).error
  return out
}
