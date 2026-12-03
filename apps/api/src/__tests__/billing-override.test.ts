import { describe, it, expect } from "vitest"
import { AMOUNT_ONLY_REASON, withAmountOnlyReason } from "../services/billing-override"

describe("指定金額的理由（2026-12-03）", () => {
  it("% 沒填、只填金額、沒寫理由 → 自動補理由", () => {
    expect(withAmountOnlyReason({ percentage: null, overrideAmount: 15000, overrideReason: null }).overrideReason).toBe(AMOUNT_ONLY_REASON)
    expect(withAmountOnlyReason({ overrideAmount: 15000, overrideReason: "  " }).overrideReason).toBe(AMOUNT_ONLY_REASON)
  })

  it("有填 % 又另指定金額 → 不代填（偏離比例要使用者自己說明）", () => {
    expect(withAmountOnlyReason({ percentage: 20, overrideAmount: 15000, overrideReason: null }).overrideReason).toBeNull()
  })

  it("使用者自己寫的理由不覆蓋；沒有指定金額不動", () => {
    expect(withAmountOnlyReason({ percentage: null, overrideAmount: 15000, overrideReason: "業主議價" }).overrideReason).toBe("業主議價")
    expect(withAmountOnlyReason({ percentage: null, overrideAmount: null, overrideReason: null }).overrideReason).toBeNull()
  })
})
