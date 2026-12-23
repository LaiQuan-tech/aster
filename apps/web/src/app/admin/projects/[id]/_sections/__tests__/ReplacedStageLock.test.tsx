/** 舊階段鎖定的畫面：橫幅與新階段連結；副委託卡鎖定時不能移除。假資料。 */
import { expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { ReplacedStageBanner } from "../ReplacedStageLock"
import { SubcontractsCard } from "../SubcontractsCard"
import type { SubRow } from "../shared"

vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))

it("橫幅說明已鎖定並連到新階段", () => {
  const html = renderToStaticMarkup(<ReplacedStageBanner replacedByProjectId="p2" />)
  expect(html).toContain("已鎖定")
  expect(html).toContain('href="/admin/projects/p2"')
})

it("副委託卡：鎖定時沒有「移除」，未鎖定照舊", () => {
  const noop = () => {}
  const row = { _key: "k", id: "s1", kind: "subcontract", discipline: "已停用科目", vendorName: "測試單位", amount: 1, withholdingRate: 0, withholdingThreshold: 20000 } as unknown as SubRow
  const render = (projectLocked: boolean) =>
    renderToStaticMarkup(
      <SubcontractsCard
        projectId="p1" subDraft={[row]} setSubDraft={noop} originalSubIds={[]} setOriginalSubIds={noop} savingSubs={false} setSavingSubs={noop}
        subsSavedAt={null} setSubsSavedAt={noop} expandedSub={null} setExpandedSub={noop} paymentsDraft={{}} setPaymentsDraft={noop}
        originalPayments={{}} setOriginalPayments={noop} savingPayments={null} setSavingPayments={noop} companies={[]} firmSupported
        error={null} setError={noop} load={async () => {}} projectLocked={projectLocked}
      />,
    )
  expect(render(false)).toContain("移除")
  expect(render(true)).not.toContain(">移除<")
  expect(render(false)).toContain("已停用科目")
})
