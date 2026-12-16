/**
 * PostgREST 每次最多回 max-rows（Supabase 預設 1000）列，超過的部分**靜默截斷**、不報錯。
 * 可能超過的查詢一律用 `.range()` 分頁撈完（比照 boss-summary.selectAllPages）。
 *
 * `build(from, to)` 必須帶穩定的 `.order()`（最好含唯一鍵），否則頁與頁之間可能重複或漏列。
 */
/**
 * PostgREST 的 max-rows。正式庫沒有在 role 層另設（2026-12 確認），用 Supabase 預設 1000。
 * ⚠️ 若之後在 Supabase「API settings → Max rows」調小，這裡要一起調成同一個值，否則下面「回傳不足一頁＝最後一頁」
 * 的判斷會提早停而截斷。
 */
export const POSTGREST_MAX_ROWS = 1000
/** 每頁列數：不得大於 max-rows（大於的話伺服器回的列數永遠不足一頁，會被誤判成最後一頁）。 */
export const PAGE_SIZE = Math.min(1000, POSTGREST_MAX_ROWS)
/** 防無限迴圈的上限（200 頁 × 1000 ＝ 20 萬列）；超過就丟錯，絕不靜默截斷。 */
export const MAX_PAGES = 200

let pageSize = PAGE_SIZE
/**
 * 測試用：把頁大小調成假 DB 的 max-rows（fake-supabase `limits.maxRows`），用很少的假資料就能驗「跨頁讀完」。
 * 不帶參數＝還原成 PAGE_SIZE。正式程式碼不得呼叫。
 */
export function setPageSizeForTests(size?: number): void {
  pageSize = size ?? PAGE_SIZE
}

type PageResult = { data: unknown; error: { message: string; code?: string } | null }

/**
 * 分頁撈完，回傳 `{ data, error }`（第一個錯誤原樣交回，呼叫端可自行判斷缺欄位／缺表後退回）。
 *
 * 回傳列數**不足一頁**（< PAGE_SIZE）就是最後一頁，直接停——不再多打一次「空頁」確認（PAGE_SIZE ≤ max-rows
 * 才成立，見上）。剛好整頁時才讀下一頁；空表只打一次。
 */
export async function fetchAllPages<T>(
  build: (from: number, to: number) => PromiseLike<PageResult>,
  label: string,
): Promise<{ data: T[]; error: null } | { data: null; error: { message: string; code?: string } }> {
  const out: T[] = []
  let from = 0
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await build(from, from + pageSize - 1)
    if (error) return { data: null, error }
    const rows = (data ?? []) as T[]
    out.push(...rows)
    if (rows.length < pageSize) return { data: out, error: null }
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
