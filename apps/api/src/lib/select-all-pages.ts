/**
 * PostgREST 每次最多回 max-rows（Supabase 預設 1000）列，超過的部分**靜默截斷**、不報錯。
 * 可能超過的查詢一律用 `.range()` 分頁撈完（比照 boss-summary.selectAllPages）。
 *
 * `build(from, to)` 必須帶穩定的 `.order()`（最好含唯一鍵），否則頁與頁之間可能重複或漏列。
 */
/**
 * PostgREST 的 max-rows。正式庫沒有在 role 層另設（2026-12 確認），用 Supabase 預設 1000。
 * 伺服器實際上限若被調小（Supabase「API settings → Max rows」），fetchAllPages 靠第一頁的 exact count 仍能讀完，
 * 不會因「回傳不足一頁」而提早停（2026-12-17 修）。
 */
export const POSTGREST_MAX_ROWS = 1000
/** 每頁要求的列數（`.range()` 的寬度）。 */
export const PAGE_SIZE = Math.min(1000, POSTGREST_MAX_ROWS)
/** 防無限迴圈的上限（200 頁）；超過就丟錯，絕不靜默截斷。 */
export const MAX_PAGES = 200

let pageSize = PAGE_SIZE
/**
 * 測試用：把頁大小調成假 DB 的 max-rows（fake-supabase `limits.maxRows`），用很少的假資料就能驗「跨頁讀完」。
 * 不帶參數＝還原成 PAGE_SIZE。正式程式碼不得呼叫。
 */
export function setPageSizeForTests(size?: number): void {
  pageSize = size ?? PAGE_SIZE
}

type PageResult = { data: unknown; error: { message: string; code?: string } | null; count?: number | null }

/** supabase-js 的查詢 builder 有 `setHeader`（postgrest-js ≥ 2）；純函式測試替身沒有。 */
type HeaderSettable = { setHeader?: (name: string, value: string) => unknown; headers?: { get?: (name: string) => string | null } }

/**
 * 第一頁要求 exact count（`Prefer: count=exact`，只在第一頁，之後的頁不再算）。
 * 已帶 count 的查詢不動；其他 Prefer 值保留。
 */
function requestExactCount(query: PromiseLike<PageResult>): void {
  const q = query as unknown as HeaderSettable
  if (typeof q.setHeader !== "function") return
  const prefer = typeof q.headers?.get === "function" ? q.headers.get("Prefer") : null
  if (prefer && /count=/.test(prefer)) return
  q.setHeader("Prefer", prefer ? `${prefer},count=exact` : "count=exact")
}

/**
 * 分頁撈完，回傳 `{ data, error }`（第一個錯誤原樣交回，呼叫端可自行判斷缺欄位／缺表後退回）。
 *
 * 停頁條件：
 *   • 第一頁帶 exact count → 讀到 count 列（或某頁回 0 列）就停。伺服器 max-rows 比 PAGE_SIZE 小時，
 *     每頁只回 max-rows 列也會照 count 繼續翻，不會靜默只拿到第一頁；也不會多打一次「空頁」確認。
 *   • 拿不到 count（測試替身、舊 client）→ 退回舊規則：回傳不足一頁就停、剛好整頁才讀下一頁。
 */
export async function fetchAllPages<T>(
  build: (from: number, to: number) => PromiseLike<PageResult>,
  label: string,
): Promise<{ data: T[]; error: null } | { data: null; error: { message: string; code?: string } }> {
  const out: T[] = []
  let from = 0
  let total: number | null = null
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = build(from, from + pageSize - 1)
    if (page === 0) requestExactCount(query)
    const { data, error, count } = await query
    if (error) return { data: null, error }
    const rows = (data ?? []) as T[]
    out.push(...rows)
    if (page === 0 && typeof count === "number" && Number.isFinite(count)) total = count
    if (total !== null) {
      if (out.length >= total || rows.length === 0) return { data: out, error: null }
    } else if (rows.length < pageSize) {
      return { data: out, error: null }
    }
    from += rows.length
  }
  throw new Error(`${label}: 超過分頁上限 ${MAX_PAGES} 頁（${out.length} 列），中止以免無限迴圈`)
}

export async function selectAllPages<T>(
  build: (from: number, to: number) => PromiseLike<PageResult>,
  label: string,
): Promise<T[]> {
  const res = await fetchAllPages<T>(build, label)
  if (res.error) throw new Error(`${label}: ${res.error.message}`)
  return res.data
}

/** `.in(column, ids)` 分批（URL 長度；每批 ≤ size）。 */
export function chunk<T>(items: T[], size = 100): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
