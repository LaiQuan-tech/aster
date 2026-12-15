/**
 * 時薪制給薪假工資（含特休日出勤補足；2026-12-15 驗收 D／E）＋ 員工端加班單提示。假資料。
 *   D：工資清冊有人有給薪假 → 多一欄「給薪假」與合計；每列 本薪＋給薪假＋加班＋夜間＋全勤＋補貼＋固定津貼(應稅)(＋課稅補發)＝應發。
 *      沒人有 → 版面與以前相同（22 欄）。
 *   E：列印版薪資單在沒有給薪假時不多空白行（月薪／日薪逐字相同）。
 */
import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { PayslipLedgerTable, payslipPrintHtml, payslipTotalsOf, hourlyLeaveSplitOf, type PayslipRow } from "../payslip-bits"
import { OvertimeForm, PTO_WORK_COMP_HINT } from "@/app/ess/requests/_components/OvertimeForm"

const slip = (id: string, over: Partial<PayslipRow>, breakdown: Record<string, unknown>): PayslipRow =>
  ({
    id,
    employee_id: `emp-${id}`,
    period: "2026-12",
    base: "0",
    overtime_pay: "0",
    night_pay: "0",
    attendance_bonus: "0",
    gross: "0",
    status: "draft",
    sent_at: null,
    sent_to: null,
    breakdown: breakdown as PayslipRow["breakdown"],
    ...over,
  }) as PayslipRow

// 時薪 200：特休整天＋出勤 8h（沒設國定假日規則）→ 本薪 1,600、給薪假 3,200（特休 1,600＋補足 1,600）、應發 4,800。
const hourly = slip("h", { base: "1600", gross: "4800" }, { hourlyLeavePay: 3200, ptoWorkTopUp: 1600, allowances: 0, lines: [] })
const monthly = slip("m", { base: "48000", overtime_pay: "1000", gross: "49500" }, { allowances: 500, lines: [] })
const withAdj = slip("a", { base: "48000", gross: "50000" }, { allowances: 0, adjustmentEarnings: 2000, lines: [] })

const cellNumbers = (html: string): number[][] => {
  const rows = [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/g)].map((m) => m[1]!).filter((r) => !r.includes("<th"))
  return rows.map((r) => [...r.matchAll(/<t[dh][^>]*>(.*?)<\/t[dh]>/g)].map((c) => Number(c[1]!.replace(/<[^>]+>/g, "").replace(/[,$NT\s]/g, ""))))
}
const render = (rows: PayslipRow[]) =>
  renderToStaticMarkup(
    <PayslipLedgerTable rows={rows} totals={payslipTotalsOf(rows)} empName={(id) => id} busy={false} onFinalize={() => {}} onSend={() => {}} />,
  )
const headers = (html: string) => [...html.matchAll(/<th[^>]*>(.*?)<\/th>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, "").trim())

describe("工資清冊（PayslipLedgerTable）給薪假欄", () => {
  it("有時薪制給薪假 → 多「給薪假」欄；每列 本薪…應發前各欄加總＝應發；合計列同", () => {
    const html = render([hourly, monthly])
    const h = headers(html)
    expect(h).toContain("給薪假")
    const from = h.indexOf("本薪")
    const to = h.indexOf("應發")
    const nums = cellNumbers(html).filter((r) => r.length >= to + 1)
    // 2 人＋合計列
    expect(nums.length).toBe(3)
    for (const r of nums) {
      const parts = r.slice(from, to).reduce((a, b) => a + b, 0)
      expect(parts).toBeCloseTo(r[to]!, 2)
    }
    expect(nums[0]![h.indexOf("給薪假")]).toBe(3200)
    expect(nums[2]![h.indexOf("給薪假")]).toBe(3200)
  })

  it("沒有人有給薪假／課稅補發 → 22 欄，和以前相同", () => {
    const h = headers(render([monthly]))
    expect(h).not.toContain("給薪假")
    expect(h).not.toContain("課稅補發")
    expect(h.length).toBe(22)
  })

  it("有課稅補發 → 多「課稅補發」欄，每列加總＝應發", () => {
    const html = render([withAdj, monthly])
    const h = headers(html)
    expect(h).toContain("課稅補發")
    const from = h.indexOf("本薪")
    const to = h.indexOf("應發")
    for (const r of cellNumbers(html).filter((x) => x.length >= to + 1)) {
      expect(r.slice(from, to).reduce((a, b) => a + b, 0)).toBeCloseTo(r[to]!, 2)
    }
  })
})

describe("列印版薪資單（payslipPrintHtml）", () => {
  it("月薪：沒有給薪假列，也不多空白行（本薪列下一行直接是加班費）", () => {
    const html = payslipPrintHtml(monthly, "員工甲")
    expect(html).not.toContain("給薪假工資")
    expect(html).not.toMatch(/\n\s*\n<tr><td>加班費/)
    expect(html).toMatch(/<\/tr>\n<tr><td>加班費/)
  })
  it("時薪：給薪假工資 1,600、特休日出勤補足 1,600 各一列", () => {
    const html = payslipPrintHtml(hourly, "工讀生甲")
    expect(html).toContain("<tr><td>給薪假工資</td>")
    expect(html).toContain("<tr><td>特休日出勤補足</td>")
    expect(hourlyLeaveSplitOf(hourly.breakdown as never)).toEqual({ total: 3200, leave: 1600, topUp: 1600 })
  })
})

describe("員工端加班單：選補休時提示特休日不轉補休", () => {
  it("提示文字", () => {
    expect(PTO_WORK_COMP_HINT).toContain("特休日出勤依法給付工資，不轉補休")
  })
  it("預設給付方式為加班費 → 不顯示提示", () => {
    const html = renderToStaticMarkup(<OvertimeForm initialDate="2026-12-15" submitting={false} submitError={null} onSubmit={async () => {}} />)
    expect(html).not.toContain(PTO_WORK_COMP_HINT)
  })
})
