/**
 * 測試資料庫防護：live 整合測試**永遠不准**連正式庫。
 *
 * 規則（setup.ts 每個測試檔載入前、global-setup.ts 整輪開跑前各檢查一次）：
 * - live 測試只讀專用變數 TEST_SUPABASE_URL / TEST_SUPABASE_SERVICE_ROLE_KEY /
 *   TEST_SUPABASE_ANON_KEY；api 正式執行用的 SUPABASE_URL 等變數一律被覆寫掉。
 * - 沒設 TEST_SUPABASE_URL → 全部 live 測試 skip（lib/supabase 指向不會通的 127.0.0.1:9）。
 * - 設了 TEST_SUPABASE_URL：
 *     · URL 含正式庫 project ref、或與 .env 的 SUPABASE_URL 同主機 → 直接 throw（還沒發任何請求）。
 *     · 本機（localhost／127.0.0.1／[::1]）或其他 project → 允許，但兩把 key 都要有，缺就 throw。
 * - ASTER_LIVE_TESTS=1（npm run test:live 會設）卻沒有 TEST_SUPABASE_URL → throw，不默默 skip。
 * - 另外包一層 globalThis.fetch：任何打到正式庫 ref 的請求一律拒絕（第二道網）。
 *
 * 這個檔只讀變數名稱與 URL 主機，從不印出 key。
 */

/** 正式庫 project ref。測試絕不可連到這裡。 */
export const PROD_SUPABASE_REF = "jpbtwvxwjrjspkiinrvy"

/** skip 模式下給 lib/supabase 的假位址：port 9（discard），連線立即被拒，不會出網。 */
export const OFFLINE_SUPABASE_URL = "http://127.0.0.1:9"

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])

export type TestDbDecision =
  | { mode: "skip"; reason: string }
  | { mode: "live"; url: string; host: string; local: boolean; serviceRoleKey: string; anonKey: string }

type Env = Record<string, string | undefined>

function hostOf(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase()
  } catch {
    return null
  }
}

export function pointsAtProd(raw: string, prodUrl?: string): boolean {
  if (raw.toLowerCase().includes(PROD_SUPABASE_REF)) return true
  const host = hostOf(raw)
  const prodHost = prodUrl ? hostOf(prodUrl) : null
  return !!host && !!prodHost && host === prodHost && !LOCAL_HOSTS.has(host)
}

/**
 * 決定這一輪測試要不要跑 live。`prodUrl` = .env 裡 api 正式執行用的 SUPABASE_URL（只拿來比主機）。
 * 指向正式庫或設定不完整就 throw。
 */
export function resolveTestDb(env: Env, prodUrl?: string): TestDbDecision {
  const url = (env.TEST_SUPABASE_URL ?? "").trim()
  const wantLive = env.ASTER_LIVE_TESTS === "1"

  if (!url) {
    if (wantLive) {
      throw new Error("[test-db-guard] ASTER_LIVE_TESTS=1 但沒設 TEST_SUPABASE_URL；請用 npm run test:live（本機 supabase）")
    }
    return { mode: "skip", reason: "未設 TEST_SUPABASE_URL，live 測試全部 skip（不會連任何資料庫）" }
  }

  if (pointsAtProd(url, prodUrl)) {
    throw new Error("[test-db-guard] TEST_SUPABASE_URL 指向正式庫，拒絕執行（測試只准連本機或測試專用庫）")
  }
  const host = hostOf(url)
  if (!host) throw new Error("[test-db-guard] TEST_SUPABASE_URL 不是合法 URL")

  const serviceRoleKey = (env.TEST_SUPABASE_SERVICE_ROLE_KEY ?? "").trim()
  const anonKey = (env.TEST_SUPABASE_ANON_KEY ?? "").trim()
  if (!serviceRoleKey || !anonKey) {
    throw new Error("[test-db-guard] 設了 TEST_SUPABASE_URL 但缺 TEST_SUPABASE_SERVICE_ROLE_KEY 或 TEST_SUPABASE_ANON_KEY")
  }
  return { mode: "live", url, host, local: LOCAL_HOSTS.has(host), serviceRoleKey, anonKey }
}

/**
 * 依決定覆寫 process.env：api 程式碼（lib/supabase 等）讀的 SUPABASE_* 只會是測試庫或離線假位址，
 * 永遠不會是 .env 裡的正式值。DATABASE_URL 也一併移除（需要的單元測試會自己設假值）。
 */
export function applyTestDbEnv(env: Env, d: TestDbDecision): void {
  delete env.DATABASE_URL
  if (d.mode === "live") {
    env.SUPABASE_URL = d.url
    env.SUPABASE_SERVICE_ROLE_KEY = d.serviceRoleKey
    env.SUPABASE_ANON_KEY = d.anonKey
    env.TEST_SUPABASE_URL = d.url
    env.TEST_SUPABASE_SERVICE_ROLE_KEY = d.serviceRoleKey
    env.TEST_SUPABASE_ANON_KEY = d.anonKey
    env.ASTER_LIVE_DB = "1"
  } else {
    env.SUPABASE_URL = OFFLINE_SUPABASE_URL
    env.SUPABASE_SERVICE_ROLE_KEY = "placeholder"
    env.SUPABASE_ANON_KEY = "placeholder"
    delete env.TEST_SUPABASE_URL
    delete env.TEST_SUPABASE_SERVICE_ROLE_KEY
    delete env.TEST_SUPABASE_ANON_KEY
    env.ASTER_LIVE_DB = "0"
  }
}

const GUARD_MARK = Symbol.for("aster.testDbFetchGuard")

/** 包住 globalThis.fetch：目標含正式庫 ref 的請求直接拒絕（在送出之前）。可重複呼叫。 */
export function installProdFetchGuard(): void {
  const g = globalThis as typeof globalThis & { [GUARD_MARK]?: boolean }
  if (g[GUARD_MARK]) return
  const original = globalThis.fetch
  const guarded: typeof fetch = (input, init) => {
    const target =
      typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url
    if (target && target.toLowerCase().includes(PROD_SUPABASE_REF)) {
      return Promise.reject(new Error("[test-db-guard] 測試企圖連正式庫，已攔下"))
    }
    return original(input, init)
  }
  globalThis.fetch = guarded
  g[GUARD_MARK] = true
}
