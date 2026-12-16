import { createHash } from "node:crypto"

/**
 * access token → 使用者的短期快取（requireAuth 與 ESS 分頁守門共用同一份，見 lib/supabase.ts getUserFromToken）。
 *
 * 為什麼是快取而不是本地驗簽（getClaims／JWKS）：
 *   • repo 與部署設定都看不出專案的 JWT 金鑰是非對稱（ES256／RS256）還是舊的 HS256 共用密鑰；HS256 時
 *     getClaims 仍會退回打 Auth 伺服器，省不到。
 *   • 本地驗簽只看簽章與 exp，**看不到登出、停權、刪帳號**——那些要等 token 自然過期（Supabase 預設 1 小時）
 *     才生效，超過「最多延遲 30 秒」的要求。快取則每 30 秒一定回 Auth 伺服器重新驗一次。
 *
 * 安全取捨（⚠️ 改 TTL 前先讀）：
 *   • **帳號被停權、登出或刪除，最多延遲 30 秒（TTL）才在本程序被拒**；serverless 多個執行個體各自快取，
 *     每個都最多 30 秒。員工停用／改角色不受影響：requireRole／resolveSelf 每個請求都即時讀 employees.status。
 *   • **過期的 token 一律拒絕**：先解 JWT payload 的 `exp`，已過期直接回 null（不查快取、不打網路）；
 *     快取項目的有效期限也不超過 token 自己的 exp。
 *   • key 是 token 的 SHA-256（不在記憶體裡留原 token），不同 token 永遠是不同 key，不會共用結果。
 *   • 只快取「驗證成功」的結果；驗證失敗（無效 token、Auth 暫時連不上）不快取，下一次照樣重新驗。
 *   • LRU，上限 1000 筆：超過就丟最久沒用的那筆，長跑的程序不會無限長大。
 */

export const AUTH_TOKEN_CACHE_TTL_MS = 30_000
export const AUTH_TOKEN_CACHE_MAX = 1000

/** JWT payload 的 exp（毫秒）；不是 JWT、解不開或沒有 exp → null（交給 Auth 伺服器判斷）。 */
export function jwtExpiresAtMs(token: string): number | null {
  const parts = token.split(".")
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { exp?: unknown }
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : null
  } catch {
    return null
  }
}

export interface AuthTokenCacheOptions {
  ttlMs?: number
  max?: number
  /** 測試用時鐘。 */
  now?: () => number
}

export interface AuthTokenCache<T> {
  get(token: string): Promise<T | null>
  clear(): void
  readonly size: number
}

export function createAuthTokenCache<T>(
  verify: (token: string) => Promise<T | null>,
  opts: AuthTokenCacheOptions = {},
): AuthTokenCache<T> {
  const ttlMs = opts.ttlMs ?? AUTH_TOKEN_CACHE_TTL_MS
  const max = opts.max ?? AUTH_TOKEN_CACHE_MAX
  const now = opts.now ?? Date.now
  // Map 依插入順序迭代：命中時刪掉重插＝移到最新；超過上限丟第一筆＝最久沒用的。
  const entries = new Map<string, { value: T; expiresAt: number }>()
  // 同一個 token 同時多個請求 → 只驗一次。
  const inflight = new Map<string, Promise<T | null>>()

  return {
    async get(token: string): Promise<T | null> {
      if (!token) return null
      const t = now()
      const exp = jwtExpiresAtMs(token)
      const key = createHash("sha256").update(token).digest("hex")
      if (exp !== null && exp <= t) {
        entries.delete(key)
        return null
      }
      const hit = entries.get(key)
      if (hit) {
        entries.delete(key)
        if (hit.expiresAt > t) {
          entries.set(key, hit)
          return hit.value
        }
      }
      const pending = inflight.get(key)
      if (pending) return pending
      const p = (async () => {
        try {
          const value = await verify(token)
          if (value !== null) {
            const stored = now()
            entries.set(key, { value, expiresAt: Math.min(stored + ttlMs, exp ?? Number.POSITIVE_INFINITY) })
            while (entries.size > max) {
              const oldest = entries.keys().next().value as string
              entries.delete(oldest)
            }
          }
          return value
        } finally {
          inflight.delete(key)
        }
      })()
      inflight.set(key, p)
      return p
    },
    clear() {
      entries.clear()
      inflight.clear()
    },
    get size() {
      return entries.size
    },
  }
}
