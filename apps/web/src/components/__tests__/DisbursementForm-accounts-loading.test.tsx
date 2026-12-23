/** 廠商單的收款帳號清單還沒載到時不能送出；「其他」收款不受影響。假資料。 */
import { expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import type { Vendor } from "@/lib/company-api"
import DisbursementForm, { type DisbursementFormInitial } from "../DisbursementForm"

const vendor = { id: "v1", name: "測試廠商", bankName: "測試銀行", bankCode: "999", bankAccount: "0000111", accountHolder: "測試廠商" } as Vendor
const base = { payingCompanyId: "c1", method: "transfer", amount: 0, status: "draft" }
const render = (initial: object) =>
  renderToStaticMarkup(
    <DisbursementForm vendors={[vendor]} companies={[{ id: "c1", name: "測試公司" } as never]} projects={[]} payables={[]} initial={{ ...base, ...initial } as DisbursementFormInitial} submitLabel="送出測試" onSubmit={() => {}} />,
  )
const submitDisabled = (html: string) => /<button[^>]*disabled=""[^>]*>送出測試</.test(html)

it("載入中 → 顯示提示並鎖送出", () => {
  const html = render({ payeeKind: "vendor", vendorId: "v1", payeeName: "測試廠商" })
  expect(html).toContain("正在載入這家廠商的收款帳號")
  expect(submitDisabled(html)).toBe(true)
  const other = render({ payeeKind: "other", payeeName: "測試收款人" })
  expect(other).not.toContain("正在載入")
  expect(submitDisabled(other)).toBe(false)
})
