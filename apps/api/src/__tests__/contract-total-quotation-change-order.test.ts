import { describe, expect, it, vi } from "vitest"

// 佔位 env：避免本機有 .env 時建出連正式庫的 client（比照 invoiced-amount-guard.test.ts）。
vi.hoisted(() => {
  process.env.SUPABASE_URL = "http://127.0.0.1:9"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "placeholder"
  process.env.SUPABASE_ANON_KEY = "placeholder"
  process.env.DATABASE_URL = "postgres://x@127.0.0.1:9/x"
})
import { summarizeContracts, resolveAmountUntaxed, computeSchedule, switchQuotationSignedOn, type ContractLite } from "../services/project-money.js"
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

  it("只有報價單（沒有追加減）：分母＝最新有效報價單（2026-12-11 業主），來源仍標 quotation", () => {
    const s = summarizeContracts([qOld, q])
    expect(s).toMatchObject({ total: 159000, base: 159000, baseFromQuotation: true, quotationOnly: true })
    expect(resolveAmountUntaxed(s.total, s.latestQuotation, s.quotationOnly)).toEqual({ amountUntaxed: 159000, amountSource: "quotation" })
  })

  it("只有報價單、最新那張沒金額：維持 null（不依 % 試算）", () => {
    const s = summarizeContracts([qOld, { ...q, amount: null }])
    expect(s.total).toBeNull()
    expect(s.baseFromQuotation).toBe(false)
  })

  it("報價單＋追加減：來源標 contract（不是只有報價單，行為不變）", () => {
    const s = summarizeContracts([q, co])
    expect(s.quotationOnly).toBe(false)
    expect(resolveAmountUntaxed(s.total, s.latestQuotation, s.quotationOnly).amountSource).toBe("contract")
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
    expect(sumContractTotal(rows.filter((r) => r.doc_type === "quotation"))).toBe(159000)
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

  it("合約書改報價單的新報價單簽訂日：原合約日（沒有＝今天），且不早於現有報價單 → 一定是最新報價單", () => {
    expect(switchQuotationSignedOn("2026-03-01", ["2026-01-01", null], "2026-12-11")).toBe("2026-03-01")
    expect(switchQuotationSignedOn(null, [], "2026-12-11")).toBe("2026-12-11")
    expect(switchQuotationSignedOn("2026-03-01", ["2026-05-01"], "2026-12-11")).toBe("2026-05-01")
    const signed = switchQuotationSignedOn("2026-03-01", ["2026-05-01"], "2026-12-11")
    const s = summarizeContracts([
      doc({ id: "q-old", doc_type: "quotation", amount: 100000, signed_on: "2026-05-01", created_at: "2026-05-01T00:00:00Z" }),
      doc({ id: "q-new", doc_type: "quotation", amount: 180000, signed_on: signed, created_at: "2026-12-11T00:00:00Z" }),
      doc({ doc_type: "change_order", amount: 20000 }),
    ])
    expect(s.total).toBe(200000)
  })
})
