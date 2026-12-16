import { describe, expect, it } from "vitest"
import { applyTestDbEnv, OFFLINE_SUPABASE_URL, PROD_SUPABASE_REF, resolveTestDb } from "./helpers/test-db-guard"

const PROD = `https://${PROD_SUPABASE_REF}.supabase.co`

describe("test-db-guard — live 測試永遠不准連正式庫", () => {
  it("沒設 TEST_SUPABASE_URL → skip", () => {
    expect(resolveTestDb({}, PROD).mode).toBe("skip")
  })

  it("沒設 TEST_SUPABASE_URL 但 ASTER_LIVE_TESTS=1 → throw", () => {
    expect(() => resolveTestDb({ ASTER_LIVE_TESTS: "1" }, PROD)).toThrow(/TEST_SUPABASE_URL/)
  })

  it("TEST_SUPABASE_URL 指正式庫（不帶 key 也一樣）→ throw", () => {
    expect(() => resolveTestDb({ TEST_SUPABASE_URL: PROD })).toThrow(/正式庫/)
    expect(() => resolveTestDb({ TEST_SUPABASE_URL: `${PROD}/rest/v1`, TEST_SUPABASE_SERVICE_ROLE_KEY: "k", TEST_SUPABASE_ANON_KEY: "a" })).toThrow(/正式庫/)
  })

  it("TEST_SUPABASE_URL 與 .env 的正式 SUPABASE_URL 同主機 → throw", () => {
    const env = { TEST_SUPABASE_URL: "https://other-prod.example.com", TEST_SUPABASE_SERVICE_ROLE_KEY: "k", TEST_SUPABASE_ANON_KEY: "a" }
    expect(() => resolveTestDb(env, "https://other-prod.example.com")).toThrow(/正式庫/)
  })

  it("本機 URL ＋兩把 key → live", () => {
    const d = resolveTestDb({ TEST_SUPABASE_URL: "http://127.0.0.1:54321", TEST_SUPABASE_SERVICE_ROLE_KEY: "k", TEST_SUPABASE_ANON_KEY: "a" }, PROD)
    expect(d).toMatchObject({ mode: "live", local: true, host: "127.0.0.1" })
  })

  it("本機 URL 但缺 key → throw", () => {
    expect(() => resolveTestDb({ TEST_SUPABASE_URL: "http://localhost:54321" })).toThrow(/KEY/)
  })

  it("skip 模式把 .env 的正式值全部覆寫掉", () => {
    const env: Record<string, string | undefined> = { SUPABASE_URL: PROD, SUPABASE_SERVICE_ROLE_KEY: "real", SUPABASE_ANON_KEY: "real", DATABASE_URL: "postgres://prod" }
    applyTestDbEnv(env, resolveTestDb(env, env.SUPABASE_URL))
    expect(env).toMatchObject({ SUPABASE_URL: OFFLINE_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: "placeholder", SUPABASE_ANON_KEY: "placeholder", ASTER_LIVE_DB: "0" })
    expect(env.DATABASE_URL).toBeUndefined()
    expect(env.TEST_SUPABASE_URL).toBeUndefined()
  })

  it("測試程序裡打正式庫的 fetch 會被攔下", async () => {
    await expect(fetch(`${PROD}/rest/v1/tenants`)).rejects.toThrow(/正式庫/)
  })
})
