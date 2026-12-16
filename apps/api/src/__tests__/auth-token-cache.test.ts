import { describe, expect, it, vi } from "vitest"
import { AUTH_TOKEN_CACHE_MAX, AUTH_TOKEN_CACHE_TTL_MS, createAuthTokenCache, jwtExpiresAtMs } from "../lib/auth-token-cache.js"

/**
 * token 驗證快取（lib/auth-token-cache.ts）：requireAuth 與 ESS 分頁守門共用。
 * 安全要求：過期一律拒絕、不同 token 不共用、TTL（30 秒）到期一定回 Auth 重新驗（停權／登出最多延遲 30 秒）。
 * ⚠️ token 都是測試自己組的假 JWT（簽章是假的；驗簽由被替換掉的 verify 負責）。
 */

const NOW = Date.parse("2026-12-16T00:00:00.000Z")

function fakeJwt(sub: string, expSec: number | null): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const payload: Record<string, unknown> = { sub }
  if (expSec !== null) payload.exp = expSec
  return `${enc({ alg: "ES256", typ: "JWT" })}.${enc(payload)}.fake-signature`
}

function setup(opts: { max?: number } = {}) {
  let now = NOW
  const verify = vi.fn(async (token: string) => {
    const sub = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub as string
    return sub === "invalid" ? null : { userId: sub }
  })
  const cache = createAuthTokenCache(verify, { now: () => now, max: opts.max })
  return { cache, verify, advance: (ms: number) => (now += ms), nowSec: () => Math.floor(now / 1000) }
}

describe("jwtExpiresAtMs", () => {
  it("解出 exp（毫秒）；不是 JWT／沒有 exp → null", () => {
    expect(jwtExpiresAtMs(fakeJwt("u", 1_800_000_000))).toBe(1_800_000_000_000)
    expect(jwtExpiresAtMs(fakeJwt("u", null))).toBeNull()
    expect(jwtExpiresAtMs("not-a-jwt")).toBeNull()
    expect(jwtExpiresAtMs("a.!!!.c")).toBeNull()
  })
})

describe("createAuthTokenCache", () => {
  it("30 秒內同一個 token 只驗一次", async () => {
    const { cache, verify, nowSec, advance } = setup()
    const token = fakeJwt("user-a", nowSec() + 3600)
    expect(await cache.get(token)).toEqual({ userId: "user-a" })
    advance(AUTH_TOKEN_CACHE_TTL_MS - 1)
    expect(await cache.get(token)).toEqual({ userId: "user-a" })
    expect(verify).toHaveBeenCalledTimes(1)
  })

  it("TTL 到期後重新驗證（停權／登出最多延遲 30 秒）", async () => {
    const { cache, verify, nowSec, advance } = setup()
    const token = fakeJwt("user-a", nowSec() + 3600)
    await cache.get(token)
    advance(AUTH_TOKEN_CACHE_TTL_MS)
    // Auth 伺服器這時說 token 已失效（例如帳號被停權、登出）→ 立刻拒絕，且不留快取。
    verify.mockResolvedValueOnce(null)
    expect(await cache.get(token)).toBeNull()
    expect(verify).toHaveBeenCalledTimes(2)
    expect(await cache.get(token)).toEqual({ userId: "user-a" })
    expect(verify).toHaveBeenCalledTimes(3)
  })

  it("過期 token 一律拒絕：不打 Auth；快取中的 token 過了 exp 也拒絕（不等 TTL）", async () => {
    const { cache, verify, nowSec, advance } = setup()
    expect(await cache.get(fakeJwt("user-a", nowSec() - 1))).toBeNull()
    expect(await cache.get(fakeJwt("user-a", nowSec()))).toBeNull()
    expect(verify).not.toHaveBeenCalled()

    const shortLived = fakeJwt("user-b", nowSec() + 10)
    expect(await cache.get(shortLived)).toEqual({ userId: "user-b" })
    advance(10_000)
    expect(await cache.get(shortLived)).toBeNull()
    expect(verify).toHaveBeenCalledTimes(1)
  })

  it("不同 token 不共用快取（即使屬於同一個使用者）", async () => {
    const { cache, verify, nowSec } = setup()
    const a = fakeJwt("user-a", nowSec() + 3600)
    const b = fakeJwt("user-b", nowSec() + 3600)
    const a2 = fakeJwt("user-a", nowSec() + 3601)
    expect(await cache.get(a)).toEqual({ userId: "user-a" })
    expect(await cache.get(b)).toEqual({ userId: "user-b" })
    expect(await cache.get(a2)).toEqual({ userId: "user-a" })
    expect(verify).toHaveBeenCalledTimes(3)
    expect(verify.mock.calls.map((c) => c[0])).toEqual([a, b, a2])
  })

  it("驗證失敗不快取（無效 token 每次都重新驗）", async () => {
    const { cache, verify, nowSec } = setup()
    const bad = fakeJwt("invalid", nowSec() + 3600)
    expect(await cache.get(bad)).toBeNull()
    expect(await cache.get(bad)).toBeNull()
    expect(verify).toHaveBeenCalledTimes(2)
    expect(cache.size).toBe(0)
  })

  it("空 token → null，不打 Auth", async () => {
    const { cache, verify } = setup()
    expect(await cache.get("")).toBeNull()
    expect(verify).not.toHaveBeenCalled()
  })

  it("同一個 token 同時多個請求 → 只驗一次", async () => {
    const { cache, verify, nowSec } = setup()
    const token = fakeJwt("user-a", nowSec() + 3600)
    const results = await Promise.all([cache.get(token), cache.get(token), cache.get(token)])
    expect(results).toEqual([{ userId: "user-a" }, { userId: "user-a" }, { userId: "user-a" }])
    expect(verify).toHaveBeenCalledTimes(1)
  })

  it(`LRU：上限（預設 ${AUTH_TOKEN_CACHE_MAX}）滿了丟最久沒用的那筆`, async () => {
    const { cache, verify, nowSec } = setup({ max: 3 })
    const t = (i: number) => fakeJwt(`user-${i}`, nowSec() + 3600)
    for (const i of [1, 2, 3]) await cache.get(t(i))
    await cache.get(t(1)) // 1 變成最近用過
    await cache.get(t(4)) // 擠掉最久沒用的 2
    expect(cache.size).toBe(3)
    verify.mockClear()
    await cache.get(t(1))
    await cache.get(t(3))
    await cache.get(t(4))
    expect(verify).not.toHaveBeenCalled()
    await cache.get(t(2))
    expect(verify).toHaveBeenCalledTimes(1)
  })
})
