import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { Server } from "node:http"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../services/mcp/config.js", async (orig) => ({ ...(await orig<object>()), isMcpConfigured: () => true }))
vi.mock("../services/mcp/identity.js", () => ({
  resolveMcpIdentity: async (bearer: string) => (bearer === "good" ? { clientName: "測試", user: { userId: "u1" } } : null),
}))
// 記錄 SDK 何時被載入，並可讓載入失敗（之後放行）。
const sdk = vi.hoisted(() => ({ loads: 0, fail: false }))
vi.mock("../services/mcp/sdk.js", async (orig) => {
  const real = await orig<typeof import("../services/mcp/sdk.js")>()
  return {
    ...real,
    loadMcpSdk: real.retryableOnce(async () => {
      sdk.loads += 1
      if (sdk.fail) throw new Error("sdk load failed")
      return real.loadMcpSdk()
    }),
  }
})

import { app } from "../app.js"
import { retryableOnce } from "../services/mcp/sdk.js"

/** 2026-12-26 效能：MCP SDK 延後到第一個通過認證的 MCP 請求才載入；全站 CORS 預檢快取 2 小時。 */
const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }
let server: Server
beforeAll(async () => {
  server = await new Promise<Server>((ok) => {
    const s = app.listen(0, "127.0.0.1", () => ok(s))
  })
})
afterAll(async () => {
  await new Promise<void>((ok) => server.close(() => ok()))
})
const mcp = (token?: string) => {
  const r = request(server).post("/mcp").set("Accept", "application/json, text/event-stream")
  return (token ? r.set("Authorization", `Bearer ${token}`) : r).send(init)
}

beforeEach(() => {
  sdk.fail = false
})

describe("MCP SDK 延後載入", () => {
  it("沒帶或無效 token → 401，不載入 SDK；載入失敗 → 500 internal_error，下一個請求重試成功且只載入一次", async () => {
    expect((await mcp()).status).toBe(401)
    expect((await mcp("bad")).status).toBe(401)
    expect(sdk.loads).toBe(0)

    sdk.fail = true
    const failed = await mcp("good")
    expect(failed.status).toBe(500)
    expect(failed.body).toEqual({ jsonrpc: "2.0", error: { code: -32603, message: "internal_error" }, id: null })

    sdk.fail = false
    const [a, b] = await Promise.all([mcp("good"), mcp("good")])
    for (const res of [a, b]) {
      expect(res.status).toBe(200)
      expect(res.body.result.serverInfo).toMatchObject({ name: "aster-hr" })
    }
    expect(sdk.loads).toBe(2)
  })

  it("retryableOnce：成功共用、失敗重試", async () => {
    let n = 0
    const load = retryableOnce(async () => {
      n += 1
      if (n === 1) throw new Error("first")
      return n
    })
    await expect(load()).rejects.toThrow("first")
    expect(await Promise.all([load(), load()])).toEqual([2, 2])
    expect(await load()).toBe(2)
  })

  it("src 裡沒有任何檔案靜態 import SDK 的值", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((f) =>
        f.isDirectory() ? (f.name === "__tests__" ? [] : files(join(dir, f.name))) : f.name.endsWith(".ts") ? [join(dir, f.name)] : [],
      )
    const offenders = files(root).filter((f) => /^import (?!type )[^\n]*from "@modelcontextprotocol\//m.test(readFileSync(f, "utf8")))
    expect(offenders).toEqual([])
  })
})

describe("CORS 預檢", () => {
  const preflight = (origin: string) =>
    request(server).options("/me").set("Origin", origin).set("Access-Control-Request-Method", "GET").set("Access-Control-Request-Headers", "authorization")

  it("回 max-age 7200，其他標頭不變", async () => {
    const res = await preflight("http://localhost:3000")
    expect(res.status).toBe(204)
    expect(res.headers["access-control-max-age"]).toBe("7200")
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:3000")
    expect(res.headers["access-control-allow-credentials"]).toBe("true")
    expect(res.headers["access-control-allow-headers"]).toBe("authorization")
  })

  it("不在清單的來源照舊不放行", async () => {
    expect((await preflight("https://evil.example.test")).headers["access-control-allow-origin"]).toBeUndefined()
  })
})
