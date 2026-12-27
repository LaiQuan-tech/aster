import { describe, expect, it } from "vitest"
import { planBatchAck, planBatchSubmit, type UnackedItem } from "../routes/attendance-sheets.js"

/** 月結簡化批次挑選：所有類別可勾選批次填說明；代送只挑草稿／退回，自動核准只挑無異常待核准。 */
const item = (sheetId: string, date: string, code: string, status: UnackedItem["status"] = "draft"): UnackedItem => ({
  sheetId, employeeId: `e-${sheetId}`, employeeName: sheetId, date, code, message: code, status,
})

describe("planBatchAck", () => {
  const current = [
    item("a", "2026-11-03", "overtime_unapproved"),
    item("b", "2026-11-04", "overtime_unapproved", "locked"),
    item("c", "2026-11-05", "missing_out"),
  ]
  it("加班類：未填說明的入選，已鎖定與已處理的略過並回原因", () => {
    const plan = planBatchAck(current, "overtime_unapproved", [
      { sheetId: "a", date: "2026-11-03" },
      { sheetId: "b", date: "2026-11-04" },
      { sheetId: "a", date: "2026-11-03" },
      { sheetId: "z", date: "2026-11-03" },
    ])
    expect(plan.ready.map((i) => i.sheetId)).toEqual(["a"])
    expect(plan.skipped).toEqual([
      { sheetId: "b", date: "2026-11-04", reason: "locked" },
      { sheetId: "z", date: "2026-11-03", reason: "already_done_or_not_found" },
    ])
  })
  it("缺卡等非加班類勾選後也可批次", () => {
    const plan = planBatchAck(current, "missing_out", [{ sheetId: "c", date: "2026-11-05" }])
    expect(plan.ready.map((i) => i.sheetId)).toEqual(["c"])
    expect(plan.skipped).toEqual([])
  })
})

describe("planBatchSubmit", () => {
  const items = [
    { id: "d1", status: "draft" as const, anomalyCount: { error: 0, warn: 0 } },
    { id: "r1", status: "returned" as const, anomalyCount: { error: 1, warn: 0 } },
    { id: "m1", status: "manager_reviewed" as const, anomalyCount: { error: 0, warn: 0 } },
    { id: "m2", status: "manager_reviewed" as const, anomalyCount: { error: 0, warn: 1 } },
    { id: "s1", status: "submitted" as const, anomalyCount: { error: 0, warn: 0 } },
  ]
  it("autoApprove：草稿／退回代送、無異常待核准直接核准、有異常與等主管的略過", () => {
    const plan = planBatchSubmit(items, ["d1", "r1", "m1", "m2", "s1", "x"], true)
    expect(plan.submitIds).toEqual(["d1", "r1"])
    expect(plan.approveIds).toEqual(["m1"])
    expect(plan.skipped.map((s) => s.reason)).toEqual(["has_anomaly", "not_ready", "not_found"])
  })
  it("不自動核准：待核准的不動", () => {
    const plan = planBatchSubmit(items, ["m1"], false)
    expect(plan.approveIds).toEqual([])
    expect(plan.skipped[0].reason).toBe("has_anomaly")
  })
})
