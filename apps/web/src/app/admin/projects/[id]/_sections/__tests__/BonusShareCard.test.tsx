/** 獎金分潤卡靜態渲染：I-1 趴數遮罩、I-2 已有入帳鎖定。假資料。 */
import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import type { ComponentProps } from "react"
import { BonusShareCard } from "../BonusShareCard"

type Props = ComponentProps<typeof BonusShareCard>

function render(over: Partial<Props>) {
  const members = [{ id: "m1", employeeId: "e1", roleInProject: "manager", sharePct: 37, name: "測試甲", empNo: "T01", estimatedAmount: 1234 }]
  return renderToStaticMarkup(
    <BonusShareCard
      projectId="p1" shareMode="pool_pct" members={members as unknown as Props["members"]} emps={[]} canBonus canEditBonus bossConfigured
      defaultSharePctByRole={{ manager: 30, lead: 20, support: 5, member: 10 } as Props["defaultSharePctByRole"]}
      contractAmount={100000} estimate={null} bonusRatePct={8} legacyBonusPool={null} profitHidden={false} reasonRequired={false}
      setError={() => {}} load={async () => {}} {...over}
    />,
  )
}
const pctInput = (html: string) => (html.match(/<input[^>]*分潤比例[^>]*>/g) ?? [])

describe("BonusShareCard", () => {
  it("看得到趴數：有％欄、合計，可編輯", () => {
    const html = render({})
    expect(html).toContain("比例合計 37%")
    expect(pctInput(html)).toHaveLength(1)
    expect(pctInput(html)[0]).not.toContain("disabled=\"\"")
    expect(html).not.toContain("share-locked-notice")
  })

  it("I-1 趴數遮罩：沒有％欄與合計，估算金額仍在", () => {
    const html = render({ pctHidden: true, profitHidden: true, canEditBonus: false, bonusRatePct: null })
    expect(pctInput(html)).toEqual([])
    expect(html).not.toContain("比例合計")
    expect(html).not.toContain("37")
    expect(html).toContain("1,234")
    expect(html).toContain("各成員分潤比例僅老闆與算獎金的人可見")
  })

  it("I-2 已有入帳：老闆也不能直接改％，並提示複製新階段", () => {
    const html = render({ shareLocked: true })
    expect(html).toContain("share-locked-notice")
    expect(html).toContain("複製新階段")
    expect(pctInput(html)[0]).toContain("disabled=\"\"")
  })
})
