import { describe, expect, it, vi } from "vitest"
import { fetchAllPages, PAGE_SIZE, POSTGREST_MAX_ROWS, selectAllPages } from "../lib/select-all-pages.js"
import { fake } from "./helpers/fake-supabase.js"

/**
 * selectAllPages／fetchAllPages 的停頁條件（2026-12）：回傳不足一頁就停，不再多打一次「空頁」。
 * 前提是 PAGE_SIZE ≤ PostgREST max-rows（正式庫沒另設，Supabase 預設 1000）。
 */

function source(total: number) {
  const rows = Array.from({ length: total }, (_, i) => ({ i }))
  const build = vi.fn(async (from: number, to: number) => ({ data: rows.slice(from, to + 1), error: null }))
  return { rows, build }
}

describe("fetchAllPages 停頁條件", () => {
  it("頁大小不大於 PostgREST max-rows（否則「不足一頁」會誤判成最後一頁）", () => {
    expect(POSTGREST_MAX_ROWS).toBe(1000)
    expect(PAGE_SIZE).toBeLessThanOrEqual(POSTGREST_MAX_ROWS)
  })

  it("空表：只打一次", async () => {
    const { build } = source(0)
    expect(await selectAllPages(build, "t")).toEqual([])
    expect(build).toHaveBeenCalledTimes(1)
  })

  it("不足一頁：只打一次", async () => {
    const { rows, build } = source(30)
    expect(await selectAllPages(build, "t")).toEqual(rows)
    expect(build).toHaveBeenCalledTimes(1)
    expect(build).toHaveBeenCalledWith(0, PAGE_SIZE - 1)
  })

  it("剛好整頁：多讀一頁確認（第二頁是空的）", async () => {
    const { rows, build } = source(PAGE_SIZE)
    expect(await selectAllPages(build, "t")).toEqual(rows)
    expect(build).toHaveBeenCalledTimes(2)
    expect(build).toHaveBeenNthCalledWith(2, PAGE_SIZE, 2 * PAGE_SIZE - 1)
  })

  it("剛好兩整頁：三次", async () => {
    const { rows, build } = source(2 * PAGE_SIZE)
    expect(await selectAllPages(build, "t")).toEqual(rows)
    expect(build).toHaveBeenCalledTimes(3)
  })

  it("超過一頁不是整頁倍數：讀全、最後一頁不足就停", async () => {
    const { rows, build } = source(2 * PAGE_SIZE + 345)
    const got = await selectAllPages(build, "t")
    expect(got).toHaveLength(rows.length)
    expect(got).toEqual(rows)
    expect(build).toHaveBeenCalledTimes(3)
  })

  it("錯誤原樣交回（fetchAllPages）／丟錯（selectAllPages）", async () => {
    const build = async () => ({ data: null, error: { message: "boom", code: "42P01" } })
    expect(await fetchAllPages(build, "t")).toEqual({ data: null, error: { message: "boom", code: "42P01" } })
    await expect(selectAllPages(build, "label")).rejects.toThrow("label: boom")
  })
})

/**
 * 伺服器 max-rows 比 PAGE_SIZE 小（2026-12-17 修）：舊規則「回傳不足一頁就停」會靜默只拿到第一頁。
 * 現在第一頁帶 `Prefer: count=exact`，依總列數翻頁。這裡用仿 postgrest-js 的 builder（有 setHeader、count 只在要求時才回）。
 */
function cappedServer(total: number, maxRows: number) {
  const rows = Array.from({ length: total }, (_, i) => ({ i }))
  const calls: Array<{ from: number; to: number; prefer: string | null }> = []
  type Res = { data: unknown; error: null; count: number | null }
  const build = (from: number, to: number): PromiseLike<Res> => {
    let prefer: string | null = null
    const q = {
      setHeader(name: string, value: string) {
        if (name === "Prefer") prefer = value
        return q
      },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        calls.push({ from, to, prefer })
        const page = rows.slice(from, Math.min(to + 1, from + maxRows))
        const count = prefer && /count=exact/.test(prefer) ? total : null
        return Promise.resolve({ data: page, error: null, count }).then(resolve, reject)
      },
    }
    return q as unknown as PromiseLike<Res>
  }
  return { rows, build, calls }
}

describe("fetchAllPages：伺服器 max-rows 小於頁大小", () => {
  it("max-rows 500、共 1200 列：全部讀到（3 次，不多打空頁）", async () => {
    const { rows, build, calls } = cappedServer(1200, 500)
    const got = await selectAllPages(build, "t")
    expect(got).toHaveLength(1200)
    expect(got).toEqual(rows)
    expect(calls.map((c) => c.from)).toEqual([0, 500, 1000])
    // 只有第一頁要 count
    expect(calls[0]!.prefer).toBe("count=exact")
    expect(calls.slice(1).every((c) => c.prefer === null)).toBe(true)
  })

  it("max-rows 500、共 1000 列（剛好兩個伺服器頁）：2 次就停", async () => {
    const { rows, build, calls } = cappedServer(1000, 500)
    expect(await selectAllPages(build, "t")).toEqual(rows)
    expect(calls).toHaveLength(2)
  })

  it("有 count 時剛好整頁也不多讀空頁", async () => {
    const { rows, build, calls } = cappedServer(PAGE_SIZE, PAGE_SIZE)
    expect(await selectAllPages(build, "t")).toEqual(rows)
    expect(calls).toHaveLength(1)
  })

  it("空表：只打一次", async () => {
    const { build, calls } = cappedServer(0, 500)
    expect(await selectAllPages(build, "t")).toEqual([])
    expect(calls).toHaveLength(1)
  })

  it("呼叫端已帶 count 的 Prefer 不覆蓋；其他 Prefer 值保留", async () => {
    const set = vi.fn()
    const mk = (prefer: string | null) => {
      const q = {
        headers: { get: (n: string) => (n === "Prefer" ? prefer : null) },
        setHeader: (n: string, v: string) => (set(n, v), q),
        then: (r: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null, count: 0 }).then(r),
      }
      return q as unknown as PromiseLike<{ data: unknown[]; error: null; count: number }>
    }
    await selectAllPages(() => mk("count=planned"), "t")
    expect(set).not.toHaveBeenCalled()
    await selectAllPages(() => mk("tx=rollback"), "t")
    expect(set).toHaveBeenCalledWith("Prefer", "tx=rollback,count=exact")
  })
})

describe("fetchAllPages × fake-supabase（limits.maxRows＝500）", () => {
  it("共 1200 列、頁大小 1000：照 count 翻頁全部讀到", async () => {
    fake.reset()
    fake.db.items = Array.from({ length: 1200 }, (_, i) => ({ id: `id-${String(i).padStart(5, "0")}`, n: i }))
    fake.limits.maxRows = 500
    try {
      const got = await selectAllPages<{ n: number }>(
        (from, to) => fake.from("items").select("n").order("id").range(from, to),
        "items",
      )
      expect(got.map((r) => r.n)).toEqual(Array.from({ length: 1200 }, (_, i) => i))
      expect(fake.reads.filter((t) => t === "items")).toHaveLength(3)
    } finally {
      fake.reset()
    }
  })
})
