import { describe, expect, it } from "vitest"

import {
  isWholeDayLeave,
  shiftFullDayHours,
  statutoryCapDays,
  statutoryCapHours,
  statutoryCapKindOf,
  statutoryCapLabel,
} from "../services/statutory-leave-cap.js"
import { applyStatutoryCaps, buildLeaveOverview, type OverviewCell } from "../services/leave-overview.js"
import { buildLeaveOverviewWorkbook } from "../lib/xlsx/leave-overview.js"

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

  it("statutory_kind 有值優先；sick／menstrual → 不是法定額度假別（不再比對名稱）", () => {
    expect(statutoryCapKindOf({ code: "x", name: "特別假", statutory_kind: "personal" })).toBe("personal")
    expect(statutoryCapKindOf({ code: "x", name: "事假", statutory_kind: "sick" })).toBeNull()
    expect(statutoryCapKindOf({ code: "x", name: "婚假", statutoryKind: "menstrual" })).toBeNull()
    expect(statutoryCapKindOf({ code: "x", name: "事假", statutory_kind: null })).toBe("personal")
  })

  it("名稱排除留職停薪／留停／津貼；家庭照顧只認字樣與 code family_care；事假＋家庭照顧 → 家庭照顧假", () => {
    expect(statutoryCapKindOf({ code: "x", name: "育嬰留職停薪" })).toBeNull()
    expect(statutoryCapKindOf({ code: "x", name: "育嬰留停" })).toBeNull()
    expect(statutoryCapKindOf({ code: "x", name: "育嬰津貼" })).toBeNull()
    expect(statutoryCapKindOf({ code: "family", name: "家庭日" })).toBeNull()
    expect(statutoryCapKindOf({ code: "family_leave", name: "家庭日" })).toBeNull()
    expect(statutoryCapKindOf({ code: "x", name: "事假（家庭照顧）" })).toBe("family_care")
  })
})

describe("shiftFullDayHours（班別整天工時）", () => {
  it("08:30–17:00 休 60 分＝7.5；09:00–19:00 休 60 分＝9；跨日班；格式不對 → null", () => {
    expect(shiftFullDayHours({ start_time: "08:30", end_time: "17:00", break_minutes: 60 })).toBe(7.5)
    expect(shiftFullDayHours({ start_time: "09:00:00", end_time: "19:00:00", break_minutes: 60 })).toBe(9)
    expect(shiftFullDayHours({ start_time: "22:00", end_time: "06:00", break_minutes: 60 })).toBe(7)
    expect(shiftFullDayHours({ start_time: "", end_time: "17:00" })).toBeNull()
    expect(shiftFullDayHours(null)).toBeNull()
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
  it("以班別整天工時為準：7.5h 班請 7.5h＝整日；9h 班請 8h＝不是", () => {
    expect(isWholeDayLeave({ hours: 7.5, segments: [{ hours: 7.5 }] }, 7.5)).toBe(true)
    expect(isWholeDayLeave({ hours: 15, segments: [{ hours: 7.5 }, { hours: 7.5 }] }, 7.5)).toBe(true)
    expect(isWholeDayLeave({ hours: 8, segments: [{ hours: 8 }] }, 9)).toBe(false)
    expect(isWholeDayLeave({ hours: 9, segments: [{ hours: 9 }] }, 9)).toBe(true)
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
  it("總覽合計只算 HR 實際給的額度（不含法定額度）；育嬰假非整日筆數標在育嬰假格", () => {
    const bal = (id: string, leave_type_id: string, entitled: number, used: number) => ({
      id,
      employee_id: "emp-1",
      leave_type_id,
      year: 2026,
      entitled,
      used,
      deferred: 0,
      period_start: "2026-01-01",
      period_end: "2026-12-31",
    })
    const ov = buildLeaveOverview({
      year: 2026,
      today: "2026-11-01",
      employees: [{ id: "emp-1", name: "測試員工", emp_no: "T001", dept_id: null, status: "active" }],
      leaveTypes: [...types, { id: "t-parental", code: "parental", name: "育嬰假" }],
      balances: [bal("b1", "t-annual", 56, 8), bal("b2", "t-personal", 0, 16), bal("b3", "t-parental", 0, 4)],
      hoursPerDay: 8,
      parentalNonCompliant: new Map([["emp-1", 1]]),
    })
    // 特休 56／已用 8＋16＋4／剩餘 48−16−4（法定 112 不計）
    expect(ov.totals).toEqual({ total: 56, used: 28, remaining: 28 })
    expect(ov.rows[0]!.cells["t-personal"]).toMatchObject({ total: 112, remaining: 96 })
    expect(ov.rows[0]!.cells["t-parental"]!.unitNonCompliantCount).toBe(1)
    expect(ov.rows[0]!.cells["t-annual"]!.unitNonCompliantCount).toBeUndefined()
  })

  it("Excel 匯出：事假已用加註含家庭照顧假、總額加註法定額度、列 2 說明合計不含法定額度", async () => {
    const bal = (id: string, leave_type_id: string, used: number) => ({
      id,
      employee_id: "emp-1",
      leave_type_id,
      year: 2026,
      entitled: 0,
      used,
      deferred: 0,
      period_start: "2026-01-01",
      period_end: "2026-12-31",
    })
    const ov = buildLeaveOverview({
      year: 2026,
      today: "2026-11-01",
      employees: [{ id: "emp-1", name: "測試員工", emp_no: "T001", dept_id: null, status: "active" }],
      leaveTypes: types,
      balances: [bal("b1", "t-personal", 16), bal("b2", "t-family", 8)],
      hoursPerDay: 8,
    })
    const wb = await buildLeaveOverviewWorkbook(ov, 8)
    const ws = wb.worksheets[0]!
    expect(String(ws.getCell("A2").value)).toContain("不含法定額度")
    const idx = ov.columns.findIndex((c) => c.id === "t-personal")
    const c = 4 + idx * 3
    expect(String(ws.getRow(5).getCell(c + 1).note)).toContain("含家庭照顧假 8 小時")
    expect(String(ws.getRow(5).getCell(c + 2).note)).toContain("法定額度")
  })

  it("超過額度：remaining 為負", () => {
    const cells: Record<string, OverviewCell> = { "t-personal": cell(120) }
    applyStatutoryCaps(cells, types, "2026-11-01", 8)
    expect(cells["t-personal"]!.remaining).toBe(-8)
  })
})

describe("法定額度自動帶入（2026-12-28：沒有餘額桶也自動跳）", () => {
  it("病假/事假/生理假/家庭照顧假無桶也自動顯示法定額度", () => {
    const ov = buildLeaveOverview({
      year: 2026,
      today: "2026-11-01",
      employees: [{ id: "e1", name: "甲", emp_no: "A001", dept_id: null, status: "active" }],
      leaveTypes: [
        { id: "sick", code: "sick", name: "病假" },
        { id: "personal", code: "personal", name: "事假" },
        { id: "menstrual", code: "menstrual", name: "生理假" },
        { id: "family", code: "family_care", name: "家庭照顧假" },
        { id: "annual", code: "annual", name: "特休" },
      ],
      balances: [],
      hoursPerDay: 8,
    })
    const cells = ov.rows[0]!.cells
    expect(cells.sick).toMatchObject({ total: 240, used: 0, remaining: 240 })
    expect(cells.personal).toMatchObject({ total: 112, remaining: 112 })
    expect(cells.menstrual).toMatchObject({ total: 24, remaining: 24 })
    expect(cells.family).toMatchObject({ total: 56, remaining: 56 })
    expect(cells.annual).toBeUndefined()
    expect(ov.columns.map((c) => c.id)).toEqual(expect.arrayContaining(["sick", "personal", "menstrual", "family"]))
  })
})
