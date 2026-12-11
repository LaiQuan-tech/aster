/**
 * 2026-12-11：GET /projects 列表依「專案單號」（code）或「合約編號」（project_no）排序。
 *
 * 這兩欄不交給 DB 排，原因：
 * - Postgres `order by ... desc` 預設 NULLS FIRST——沒有單號的案子遞減時會跑到最前面；
 * - 字串比較是逐字比：AT-115-2 會排在 AT-115-10 後面（只有剛好補零才看起來對）。
 * 改在 API 端用自然排序（數字段按數值比），空值（null／空白）不論遞增遞減一律排最後。
 * 有 ?limit= 時要先排好再截，不能讓 DB 先截。
 */

// numeric：數字段按數值比（2 < 10）；locale 固定 "en"，排序結果不隨伺服器語系變。
// 標點（例如【測試】）排在英數字前面，與 DB 的 en_US 定序一致。
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "variant" })

/** 空值（null／undefined／只有空白）視為「沒有編號」。 */
function normalized(v: string | null | undefined): string | null {
  if (v == null) return null
  const t = v.trim()
  return t === "" ? null : t
}

/** 編號自然排序（遞增）：AT-115-002 < AT-115-010、AT-115-2 < AT-115-10；空值排最後。 */
export function compareNaturalCode(a: string | null | undefined, b: string | null | undefined): number {
  const x = normalized(a)
  const y = normalized(b)
  if (x === null && y === null) return 0
  if (x === null) return 1
  if (y === null) return -1
  return collator.compare(x, y)
}

/**
 * 依某個編號欄位排序（回傳新陣列，不動原陣列）。
 * 空值不論方向一律排最後；同值（含都沒有編號）時依 id 遞增，結果穩定可測。
 */
export function sortByNaturalCode<T extends { id: string }>(
  rows: readonly T[],
  pick: (row: T) => string | null | undefined,
  ascending: boolean,
): T[] {
  return [...rows].sort((ra, rb) => {
    const a = normalized(pick(ra))
    const b = normalized(pick(rb))
    let c: number
    if (a === null || b === null) {
      // 空值排最後，不受方向影響。
      c = compareNaturalCode(a, b)
    } else {
      c = collator.compare(a, b)
      if (!ascending) c = -c
    }
    if (c !== 0) return c
    return ra.id < rb.id ? -1 : ra.id > rb.id ? 1 : 0
  })
}
