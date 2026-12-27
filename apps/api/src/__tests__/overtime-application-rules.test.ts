import { describe, expect, it } from "vitest"
import { checkOvertimeApplicationRules, overtimeMealOverCap } from "../services/compliance.js"

describe("加班申請單 11 條自動檢查", () => {
  it("超過 2 小時無申請單、連續第 3 日、假日加班未經老闆", () => {
    const hits = checkOvertimeApplicationRules([
      { date: "2026-11-15", overtimeMinutes: 330, dayType: "rest_day", hasApprovedRequest: true },
      { date: "2026-11-16", overtimeMinutes: 60, dayType: "workday", hasApprovedRequest: false },
      { date: "2026-11-17", overtimeMinutes: 60, dayType: "workday", hasApprovedRequest: false },
      { date: "2026-11-30", overtimeMinutes: 180, dayType: "workday", hasApprovedRequest: false },
    ])
    expect(hits.map((h) => h.rule)).toContain(10)
    expect(hits.map((h) => h.rule)).toContain(2)
    expect(hits.filter((h) => h.rule === 1)).toHaveLength(1)
  })
  it("月上限與餐費上限", () => {
    const days = Array.from({ length: 20 }, (_, i) => ({
      date: `2026-11-${String(i + 1).padStart(2, "0")}`,
      overtimeMinutes: 150, dayType: "workday", hasApprovedRequest: true, bossApproved: true,
    }))
    expect(checkOvertimeApplicationRules(days).some((h) => h.rule === 5)).toBe(true)
    expect(overtimeMealOverCap(251)).toBe(true)
    expect(overtimeMealOverCap(250)).toBe(false)
  })
})
