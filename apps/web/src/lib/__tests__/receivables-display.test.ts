/** I-5／I-6：催款狀態標籤、查詢參數；I-2／I-3 錯誤訊息。假資料。 */
import { beforeEach, describe, expect, it, vi } from "vitest"

const calls: string[] = []
let response: unknown = {}
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  apiFetch: async (path: string) => {
    calls.push(path)
    return response
  },
}))

import { SHARE_LOCKED_HINT, getReceivables, humanizeBonusEditError, humanizeSubcontractError, receivableBadges, receivableStageOf } from "../projects-ext-api"

beforeEach(() => {
  calls.length = 0
  response = { receivables: [] }
})

describe("I-5 已開票與逾期分開顯示", () => {
  it("已開票又逾期 → 兩個標籤都在，不會只剩逾期", () => {
    expect(receivableBadges({ state: "overdue", stage: "invoiced", overdueDays: 12 }).map((b) => b.key)).toEqual(["invoiced", "overdue"])
    expect(receivableBadges({ state: "overdue", stage: "invoiced", overdueDays: 12 })[1]!.label).toBe("逾期 12 天")
  })
  it("已開票未逾期 → 只有已開票", () => {
    expect(receivableBadges({ state: "invoiced", stage: "invoiced" }).map((b) => b.key)).toEqual(["invoiced"])
  })
  it("舊版 API 沒回 stage：由發票號碼、開票日、請款日推", () => {
    expect(receivableStageOf({ state: "overdue", invoiceNo: "AB00000000" })).toBe("invoiced")
    expect(receivableStageOf({ state: "overdue", invoicedOn: "2026-10-01" })).toBe("invoiced")
    expect(receivableStageOf({ state: "overdue", billedOn: "2026-10-01" })).toBe("billed")
    expect(receivableStageOf({ state: "overdue" })).toBe("unbilled")
  })
})

describe("I-6 催款查詢", () => {
  it("排序、方向、年度、沒建期款案都帶給 API；沒選就不帶", async () => {
    await getReceivables("open", "all", null, { sort: "name", dir: "asc", year: 2026, includeNoBillings: true })
    await getReceivables()
    expect(calls).toEqual(["/projects/receivables?status=open&sort=name&dir=asc&year=2026&includeNoBillings=1", "/projects/receivables?status=open"])
  })
  it("沒建期款的案 billingId null → 空字串", async () => {
    response = { receivables: [{ billingId: null, noBillings: true }, { billingId: "b1" }] }
    expect((await getReceivables()).receivables.map((r) => r.billingId)).toEqual(["", "b1"])
  })
})

describe("錯誤訊息", () => {
  it("I-2 已有入帳 → 請複製新階段；I-3 直接填放款日 → 請走放款單", () => {
    expect(humanizeBonusEditError("409 share_change_requires_new_stage")).toBe(SHARE_LOCKED_HINT)
    expect(humanizeSubcontractError(new Error("409 payment_requires_disbursement"), "儲存失敗")).toContain("再開放款單送簽核")
  })
})
