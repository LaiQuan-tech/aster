import { describe, expect, it } from "vitest"
import { planBatchApprove } from "../routes/attendance-sheets.js"

/**
 * 一鍵核准無異常月表的挑選規則：只挑主管已審且完全無異常（error＋warn 皆 0）；
 * 狀態不對、有異常、找不到的逐張略過並回原因，不整批失敗。
 * 實際核准逐張走 approveSheet（快照／通知／audit trigger 同單張），不在此測。
 */
describe("planBatchApprove", () => {
  const items = [
    { id: "a", status: "manager_reviewed" as const, anomalyCount: { error: 0, warn: 0 } },
    { id: "b", status: "manager_reviewed" as const, anomalyCount: { error: 1, warn: 0 } },
    { id: "c", status: "manager_reviewed" as const, anomalyCount: { error: 0, warn: 2 } },
    { id: "d", status: "submitted" as const, anomalyCount: { error: 0, warn: 0 } },
    { id: "e", status: "locked" as const, anomalyCount: { error: 0, warn: 0 } },
  ]

  it("只挑無異常的待核准，其餘回略過原因", () => {
    const plan = planBatchApprove(items, ["a", "b", "c", "d", "e", "missing"])
    expect(plan.readyIds).toEqual(["a"])
    expect(plan.skipped).toEqual([
      { id: "b", reason: "has_anomaly", status: "manager_reviewed" },
      { id: "c", reason: "has_anomaly", status: "manager_reviewed" },
      { id: "d", reason: "not_ready", status: "submitted" },
      { id: "e", reason: "not_ready", status: "locked" },
      { id: "missing", reason: "not_found" },
    ])
  })

  it("重複 id 只處理一次", () => {
    expect(planBatchApprove(items, ["a", "a"])).toEqual({ readyIds: ["a"], skipped: [] })
  })
})
