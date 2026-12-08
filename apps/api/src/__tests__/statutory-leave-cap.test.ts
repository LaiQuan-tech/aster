import { describe, expect, it } from "vitest"

import {
  isWholeDayLeave,
  statutoryCapDays,
  statutoryCapHours,
  statutoryCapKindOf,
  statutoryCapLabel,
} from "../services/statutory-leave-cap.js"
import { applyStatutoryCaps, type OverviewCell } from "../services/leave-overview.js"

// 純函式測試；識別碼都是假值（repo 公開）。

describe("statutoryCapKindOf", () => {
  it("依名稱／code 判斷四種法定假別", () => {
    expect(statutoryCapKindOf({ code: "x1", name: "事假" })).toBe("personal")
    expect(statutoryCapKindOf({ code: "personal", name: "私事" })).toBe("personal")
    expect(statutoryCapKindOf({ code: "x2", name: "家庭照顧假" })).toBe("family_care")
    expect(statutoryCapKindOf({ code: "family_care", name: "照顧" })).toBe("family_care")
    expect(statutoryCapKindOf({ code: "x3", name: "育嬰假" })).toBe("parental")
    expect(statutoryCapKindOf({ code: "x4", name: "婚假" })).toBe("marriage")
    expect(statutoryCapKindOf({ code: "annual", name: "特休" })).toBeNull()
    expect(statutoryCapKindOf({ code: "sick", name: "病假" })).toBeNull()
    expect(statutoryCapKindOf(null)).toBeNull()
  })
})

describe("法定額度日數", () => {
  it("事假 14、家庭照顧假 7", () => {
    expect(statutoryCapDays("personal", "2026-05-01")).toBe(14)
    expect(statutoryCapDays("family_care", "2026-05-01")).toBe(7)
    expect(statutoryCapHours("personal", "2026-05-01", 8)).toBe(112)
    expect(statutoryCapHours("family_care", "2026-05-01", 8)).toBe(56)
  })
  it("育嬰假：2026-12-31 以前 30 日（以日申請上限）；2027 起育兒假 60 日", () => {
    expect(statutoryCapDays("parental", "2026-12-31")).toBe(30)
    expect(statutoryCapLabel("parental", "2026-12-31")).toBe("以日申請上限 30 日")
    expect(statutoryCapDays("parental", "2027-01-01")).toBe(60)
    expect(statutoryCapLabel("parental", "2027-01-01")).toBe("育兒假 60 日")
  })
  it("婚假：2026-10-01 起 14 日，之前 8 日", () => {
    expect(statutoryCapDays("marriage", "2026-09-30")).toBe(8)
    expect(statutoryCapDays("marriage", "2026-10-01")).toBe(14)
    expect(statutoryCapLabel("marriage", "2026-10-01")).toBe("法定婚假 14 日")
  })
})

describe("isWholeDayLeave（育嬰假以日計）", () => {
  it("每段都 ≥ 1 日 → 整日；有一段半天 → 不是", () => {
    expect(isWholeDayLeave({ hours: 16, segments: [{ hours: 8 }, { hours: 8 }] }, 8)).toBe(true)
    expect(isWholeDayLeave({ hours: 12, segments: [{ hours: 8 }, { hours: 4 }] }, 8)).toBe(false)
    expect(isWholeDayLeave({ hours: 3, segments: [{ hours: 3 }] }, 8)).toBe(false)
  })
  it("沒有 segments：總時數須為整日倍數", () => {
    expect(isWholeDayLeave({ hours: 24 }, 8)).toBe(true)
    expect(isWholeDayLeave({ hours: 20 }, 8)).toBe(false)
    expect(isWholeDayLeave({ hours: 0 }, 8)).toBe(false)
  })
})

describe("applyStatutoryCaps（後台假別總覽）", () => {
  const cell = (used: number, total = 0): OverviewCell => ({
    total,
    used,
    remaining: total - used,
    balanceIds: [],
    periodStart: null,
    periodEnd: null,
    expiring: null,
  })
  const types = [
    { id: "t-personal", code: "personal", name: "事假" },
    { id: "t-family", code: "family_care", name: "家庭照顧假" },
    { id: "t-marriage", code: "marriage", name: "婚假" },
    { id: "t-annual", code: "annual", name: "特休" },
  ]
  it("事假含家庭照顧假、家庭照顧假取較緊者；有 HR 額度的格子不動", () => {
    const cells: Record<string, OverviewCell> = {
      "t-personal": cell(100),
      "t-family": cell(8),
      "t-marriage": cell(0, 64),
      "t-annual": cell(8, 56),
    }
    applyStatutoryCaps(cells, types, "2026-11-01", 8)
    expect(cells["t-personal"]).toMatchObject({ total: 112, used: 108, remaining: 4 })
    expect(cells["t-personal"]!.statutory).toMatchObject({ kind: "personal", capHours: 112, familyCareHours: 8 })
    // 自身 56−8＝48，事假池 112−108＝4 → 4
    expect(cells["t-family"]).toMatchObject({ total: 56, used: 8, remaining: 4 })
    // HR 已設 8 日婚假額度 → 照 HR（不套法定）
    expect(cells["t-marriage"]!.statutory).toBeUndefined()
    expect(cells["t-annual"]!.statutory).toBeUndefined()
  })
  it("超過額度：remaining 為負", () => {
    const cells: Record<string, OverviewCell> = { "t-personal": cell(120) }
    applyStatutoryCaps(cells, types, "2026-11-01", 8)
    expect(cells["t-personal"]!.remaining).toBe(-8)
  })
})
