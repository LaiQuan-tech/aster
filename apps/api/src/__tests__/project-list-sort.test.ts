import { describe, it, expect } from "vitest"
import { compareNaturalCode, sortByNaturalCode } from "../services/project-list-sort"

describe("compareNaturalCode（專案單號／合約編號自然排序）", () => {
  it("數字段按數值比：AT-115-002 < AT-115-010、AT-115-2 < AT-115-10", () => {
    expect(compareNaturalCode("AT-115-002", "AT-115-010")).toBeLessThan(0)
    expect(compareNaturalCode("AT-115-2", "AT-115-10")).toBeLessThan(0)
    expect(compareNaturalCode("AT-114-999", "AT-115-001")).toBeLessThan(0)
  })

  it("合約編號格式（AT合-115-001）同樣按數值比", () => {
    const codes = ["AT合-115-010", "AT合-115-2", "AT合-114-030", "AT合-115-001"]
    expect([...codes].sort(compareNaturalCode)).toEqual(["AT合-114-030", "AT合-115-001", "AT合-115-2", "AT合-115-010"])
  })

  it("null／空字串／只有空白都當沒有編號，排最後", () => {
    expect(compareNaturalCode(null, "AT-115-001")).toBeGreaterThan(0)
    expect(compareNaturalCode("AT-115-001", "")).toBeLessThan(0)
    expect(compareNaturalCode("   ", undefined)).toBe(0)
  })
})

describe("sortByNaturalCode", () => {
  const rows = [
    { id: "a", code: "AT-115-010" },
    { id: "b", code: null },
    { id: "c", code: "AT-115-002" },
    { id: "d", code: "AT-115-2" },
    { id: "e", code: "" },
    { id: "f", code: "AT-114-032" },
    { id: "g", code: "AT-115-011" },
  ]

  it("遞增：自然排序、沒有單號的排最後（同值依 id）", () => {
    const out = sortByNaturalCode(rows, (r) => r.code, true).map((r) => r.id)
    // AT-115-002 與 AT-115-2 數值相同 → 依 id（c 在 d 前）
    expect(out).toEqual(["f", "c", "d", "a", "g", "b", "e"])
  })

  it("遞減：自然排序反過來，但沒有單號的仍排最後", () => {
    const out = sortByNaturalCode(rows, (r) => r.code, false).map((r) => r.id)
    expect(out).toEqual(["g", "a", "c", "d", "f", "b", "e"])
  })

  it("不動原陣列", () => {
    const before = rows.map((r) => r.id)
    sortByNaturalCode(rows, (r) => r.code, false)
    expect(rows.map((r) => r.id)).toEqual(before)
  })
})
