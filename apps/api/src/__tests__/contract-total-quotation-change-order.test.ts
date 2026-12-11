import { describe, expect, it } from "vitest"
import { summarizeContracts, resolveAmountUntaxed, computeSchedule, type ContractLite } from "../services/project-money.js"
import { sumContractTotal } from "../services/invoiced-guard.js"

/** 假資料：與任何真實專案無關。 */
function doc(over: Partial<ContractLite> & Pick<ContractLite, "doc_type" | "amount">): ContractLite {
  return { id: `${over.doc_type}-${String(over.amount)}`, our_role: "contractor", is_primary: false, signed_on: null, created_at: "2026-06-01T00:00:00Z", deleted_at: null, ...over }
}

describe("合約總額：沒有主約、只有報價單＋追加減（2026-12-11 業主）", () => {
  const q = doc({ doc_type: "quotation", amount: 159000, created_at: "2026-06-01T00:00:00Z" })
  const qOld = doc({ id: "q-old", doc_type: "quotation", amount: 999000, created_at: "2026-01-01T00:00:00Z" })
  const co = doc({ doc_type: "change_order", amount: 10000 })

  it("分母＝最新有效報價單＋追加減；申請單銷售金額（未稅）同值、來源 contract", () => {
    const s = summarizeContracts([qOld, q, co])
    expect(s).toMatchObject({ total: 169000, base: 159000, baseFromQuotation: true, changeOrders: 10000, latestQuotation: 159000 })
    expect(resolveAmountUntaxed(s.total, s.latestQuotation)).toEqual({ amountUntaxed: 169000, amountSource: "contract" })
  })

  it("報價單作廢不算；追減讓總額變小", () => {
    expect(summarizeContracts([{ ...q, deleted_at: "2026-07-01T00:00:00Z" }, qOld, co]).total).toBe(1009000)
    expect(summarizeContracts([q, doc({ doc_type: "change_order", amount: -30000 })]).total).toBe(129000)
  })

  it("有主約：維持主約＋追加減（報價單不算）", () => {
    const s = summarizeContracts([q, co, doc({ doc_type: "contract", amount: 80000, is_primary: true })])
    expect(s).toMatchObject({ total: 90000, base: 80000, baseFromQuotation: false })
  })

  it("只有報價單（沒有追加減）：維持 null，金額只當預估（來源 quotation）", () => {
    const s = summarizeContracts([qOld, q])
    expect(s.total).toBeNull()
    expect(resolveAmountUntaxed(s.total, s.latestQuotation)).toEqual({ amountUntaxed: 159000, amountSource: "quotation" })
  })

  it("只有追加減、沒有報價單：維持只算追加減", () => {
    expect(summarizeContracts([co]).total).toBe(10000)
  })

  it("定作人（our_role=client）的報價單不算", () => {
    expect(summarizeContracts([{ ...q, our_role: "client" }, co]).total).toBe(10000)
  })

  it("已開票守門的分母預測（sumContractTotal）同規則；新插入的報價單視為最新", () => {
    const rows = [q, co].map((r) => ({ id: r.id!, doc_type: r.doc_type, our_role: r.our_role, amount: r.amount, is_primary: false, signed_on: r.signed_on, created_at: r.created_at }))
    expect(sumContractTotal(rows)).toBe(169000)
    expect(sumContractTotal([...rows, { id: "__new__", doc_type: "quotation", our_role: "contractor", amount: 200000, is_primary: false }])).toBe(210000)
    expect(sumContractTotal(rows.filter((r) => r.doc_type === "quotation"))).toBeNull()
  })

  it("期程試算用新分母：30%／70% → 50,700／118,300", () => {
    const total = summarizeContracts([q, co]).total
    const result = computeSchedule(
      [
        { installmentNo: 1, kind: "installment", percentage: 30, overrideAmount: null, billed: false, billedAmount: null },
        { installmentNo: 2, kind: "installment", percentage: 70, overrideAmount: null, billed: false, billedAmount: null },
      ] as Parameters<typeof computeSchedule>[0],
      total,
    )
    expect(result.rows.map((r) => r.effectiveAmount)).toEqual([50700, 118300])
  })
})
