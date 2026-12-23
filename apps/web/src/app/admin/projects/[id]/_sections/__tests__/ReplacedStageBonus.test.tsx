/** 舊階段未發獎金的決定面板、獎金比例提示、複製對話框、季獎金批次的待處理清單。假資料。 */
import { describe, expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import type { ProjectDetail } from "@/lib/projects-ext-api"
import { humanizeDuplicateError } from "@/lib/projects-ext-api"
import type { BonusRunSnapshot } from "@/lib/bonus-api"
import { BonusAttentionLists } from "../../../../bonus-runs/_components"
import { DuplicateProjectDialog } from "../LineageCard"
import { LockedBonusDatesCard, ReplacedUnpaidView, missingBonusRate } from "../ReplacedStageLock"

vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))

describe("ReplacedUnpaidView", () => {
  const unpaid = { replacedOn: "2026-05-10", total: 29400, decision: null, members: [{ employeeId: "a", name: "測試甲", amount: 21000 }, { employeeId: "b", name: "測試乙", amount: 8400 }] }
  const view = (over: object) => renderToStaticMarkup(<ReplacedUnpaidView unpaid={unpaid} canDecide saving={false} error={null} onDecide={() => {}} {...over} />)

  it("列出每人金額；老闆有納入／不納入，其他人只看得到說明", () => {
    const boss = view({})
    for (const text of ["29,400", "測試甲", "21,000", "待老闆確認", "納入季獎金", "不納入"]) expect(boss).toContain(text)
    const hr = view({ canDecide: false })
    expect(hr).not.toContain("<button")
    expect(hr).toContain("只有老闆能決定")
  })

  it("已決定納入 → 可改成不納入或取消決定", () => {
    const html = view({ unpaid: { ...unpaid, decision: "include" } })
    expect(html).toContain("老闆已決定納入季獎金")
    expect(html).toContain("取消決定")
    expect(html).not.toContain(">納入季獎金<")
  })
})

it("missingBonusRate：新階段沒有獎金比例才提示；看不到比例的人、主案、固定金額不提示", () => {
  const p = { kind: "change", shareMode: "pool_pct", bonusRatePct: null, legacyBonusPool: null, profitHidden: false }
  expect(missingBonusRate(p)).toBe(true)
  expect(missingBonusRate({ ...p, kind: "addition" })).toBe(true)
  for (const over of [{ bonusRatePct: 10 }, { bonusRatePct: 0 }, { legacyBonusPool: 1 }, { profitHidden: true }, { kind: "main" }, { shareMode: "fixed_amount" }]) expect(missingBonusRate({ ...p, ...over }), JSON.stringify(over)).toBe(false)
})

it("複製對話框：提示新案沒有獎金比例，內容過長可捲動", () => {
  const html = renderToStaticMarkup(<DuplicateProjectDialog open project={{ id: "p1", code: "T-1", name: "測試案" } as ProjectDetail} onClose={() => {}} onDone={() => {}} />)
  expect(html).toContain("尚未設定獎金比例")
  expect(html).toMatch(/max-h-\[calc\(100dvh-2rem\)\][^"]*overflow-y-auto/)
  expect(humanizeDuplicateError(new Error("project_already_replaced"), "x")).toContain("到新階段")
})

it("LockedBonusDatesCard 的日期欄有寬度上限", () => {
  expect(LockedBonusDatesCard.toString()).toContain("max-w-44")
})

describe("BonusAttentionLists", () => {
  const item = { projectId: "p1", billingId: "b1", employeeId: "a", employeeName: "測試甲", amount: 333, receivedOn: "2026-03-10", sourceLabel: "T-1 第 1 期" }
  const render = (snapshot: object) => renderToStaticMarkup(<BonusAttentionLists snapshot={snapshot as BonusRunSnapshot} />)
  it("三種清單分開列並連到專案；沒有就不顯示", () => {
    const html = render({
      replacedUnpaid: [{ projectId: "p1", code: "T-1", name: "測試案", replacedOn: "2026-05-10", total: 29400, decision: null, members: [{ employeeId: "a", name: "測試甲", amount: 29400 }] }],
      undatedBillingItems: [item],
      overpaidBillingItems: [{ ...item, receivedOn: null }],
    })
    for (const text of ["待老闆確認", "已入帳但沒填發獎金日", "每期款獎金超發", 'href="/admin/projects/p1"', "2026-03-10 入帳"]) expect(html).toContain(text)
    expect(render({})).toBe("")
  })

  it("老闆決定不納入的也列出金額與原因；舊快照沒有原因就用決定文字", () => {
    const base = { projectId: "p1", code: "T-1", name: "測試案", replacedOn: "2026-05-10", total: 29400, decision: "exclude", members: [{ employeeId: "a", name: "測試甲", amount: 29400 }] }
    const html = render({ replacedUnpaid: [{ ...base, reason: "老闆已決定不納入，本批不發" }] })
    for (const text of ["29,400", "測試甲", "老闆已決定不納入，本批不發"]) expect(html).toContain(text)
    expect(render({ replacedUnpaid: [base] })).toContain("已決定不納入")
  })
})
