import { beforeEach, describe, expect, it, vi } from "vitest"

/** 欄位／資料表探測的快取：只記明確結果，連線錯誤不可被記成「存在」。 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { columnsExist, resetColumnProbeCache, tablesExist } from "../lib/schema-compat.js"
import { fake } from "./helpers/fake-supabase.js"

const CONNECTION = { code: "", message: "TypeError: fetch failed" }
const NO_COLUMN = { code: "42703", message: 'column "x" does not exist' }
const NO_TABLE = { code: "PGRST205", message: "Could not find the table 'public.t' in the schema cache" }
const fail = (error: { code: string; message: string }) => fake.injectError({ table: "t", action: "select", error })

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  fake.db.t = []
})

describe.each([
  ["columnsExist", () => columnsExist("t", "x"), NO_COLUMN],
  ["tablesExist", () => tablesExist("t"), NO_TABLE],
] as const)("%s", (_name, probe, missing) => {
  it("連線錯誤後重新探測，不沿用「存在」", async () => {
    fail(CONNECTION)
    expect(await probe()).toBe(true)
    fail(missing)
    expect(await probe()).toBe(false)
  })

  it("明確結果才快取：確定存在後不再探測；確定不存在在期限內沿用", async () => {
    expect(await probe()).toBe(true)
    fail(missing)
    expect(await probe()).toBe(true)
    resetColumnProbeCache()
    expect(await probe()).toBe(false)
    expect(await probe()).toBe(false)
  })
})
