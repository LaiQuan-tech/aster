import { describe, expect, it, vi } from "vitest"
import { fetchAllPages, PAGE_SIZE, POSTGREST_MAX_ROWS, selectAllPages } from "../lib/select-all-pages.js"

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
