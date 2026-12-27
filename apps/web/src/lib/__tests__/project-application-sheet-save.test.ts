import { describe, expect, it, vi } from "vitest"
import {
  applicationSheetDraftOf,
  applicationStageRows,
  applicationSubcontractRows,
  billingRowTag,
  rebaseApplicationSheetDraft,
  salesAmounts,
  stageRowKey,
  moveStageRow,
  quotationNotLatestHint,
  type ApplicationSheetDraft,
} from "../project-application-sheet"
import {
  applicationSheetPlan,
  changeOrderTotal,
  clientSheetPatch,
  reportForProject,
  resolveSheetClient,
  runApplicationSheetSave,
  sheetStageRows,
  stageAmountChanges,
  stageContractTotal,
  stageLocks,
  BILLING_UPDATE_FAILED_NOTICE,
  billingUpdateFailedIds,
  keepFailedBillingDraftRows,
  type SheetSaveApi,
  type SheetSaveContext,
} from "../project-application-sheet-save"
import type { Contract } from "../projects-api"
import { amountFromPct } from "../project-application-stage-amounts"
// 後端尾差規則本尊（純函式、無 import）：前端預警要跟它算出的結果一致。
import { computeInstallments } from "../../../../api/src/services/billing-schedule"
// 後端分母規則本尊（summarizeContracts：主約＋追加減／報價單＋追加減／只有報價單＝null）。
import { summarizeContracts, switchQuotationSignedOn } from "../../../../api/src/services/project-money"
import type { BillingExt, Client, InstallmentInputExt, ProjectDetail, ProjectMoney, Subcontract } from "../projects-ext-api"

/* 假資料：與任何真實客戶、廠商、金額無關。 */

function fakeClient(over: Partial<Client> = {}): Client {
  return {
    id: "c1",
    name: "測試客戶甲",
    category: null,
    taxId: "12345675",
    phone: "02-0000-0001",
    fax: null,
    invoiceAddress: "測試市測試路 1 號",
    contactName: "王測試",
    contactPhone: "0900-000-001",
    email: null,
    invoiceType: null,
    paymentMethod: null,
    closingDay: null,
    paymentDay: null,
    note: null,
    ...over,
  }
}

function fakeProject(over: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    id: "p1",
    name: "測試工程",
    code: "T-115-001",
    fiscalYear: 2026,
    description: null,
    status: "active",
    statusReason: null,
    statusEffectiveOn: null,
    statusChangedAt: null,
    archivedAt: null,
    openedOn: "2026-10-01",
    deptId: null,
    leadEmpId: null,
    shareMode: "pool_pct",
    bonusPool: null,
    createdAt: "2026-10-01T00:00:00Z",
    clientId: "c1",
    parentProjectId: null,
    kind: "main",
    reservedAt: null,
    siteAddress: null,
    siteAreaM2: null,
    designScope: [],
    invoiceType: null,
    paymentMethod: null,
    closingDay: null,
    paymentDay: null,
    otherExpenses: 0,
    engineers: {},
    client: fakeClient(),
    companyId: null,
    ...over,
  } as ProjectDetail
}

function fakeMoney(over: Partial<ProjectMoney> = {}): ProjectMoney {
  return {
    amountUntaxed: null,
    amountSource: null,
    vatRate: 0.05,
    taxAmount: null,
    amountTotal: null,
    billedTotal: 0,
    invoicedTotal: 0,
    receivedTotal: 0,
    unreceived: null,
    billingProgressPct: null,
    receiptProgressPct: null,
    subcontractTotal: 0,
    technicianTotal: 0,
    otherExpenses: 0,
    profit: null,
    grossMarginPct: null,
    ...over,
  }
}

function fakeContract(over: Partial<Contract>): Contract {
  return {
    id: "k1",
    projectId: "p1",
    docType: "contract",
    ourRole: "contractor",
    title: "主合約",
    counterparty: null,
    amount: 100000,
    isPrimary: true,
    signedOn: "2026-10-02",
    version: 1,
    supersedesId: null,
    copies: 1,
    stampDutyRequired: "auto",
    stampDutyRate: 0.001,
    stampDutyAmount: 100,
    stampDutyPaidOn: null,
    stampDutyNote: null,
    createdAt: "2026-10-02T00:00:00Z",
    dutiable: true,
    ...over,
  } as Contract
}

function fakeBilling(over: Partial<BillingExt>): BillingExt {
  return {
    id: "b1",
    installmentNo: 1,
    percentage: 30,
    milestone: "簽約款",
    plannedOn: "2026-11-01",
    calculatedAmount: 30000,
    residueApplied: 0,
    overrideAmount: null,
    overrideReason: null,
    billedOn: null,
    billedAmount: null,
    note: null,
    effectiveAmount: 30000,
    kind: "installment",
    invoiceNo: null,
    invoicedOn: null,
    receivedOn: null,
    receivedAmount: null,
    ...over,
  }
}

function fakeSub(over: Partial<Subcontract>): Subcontract {
  return {
    id: "s1",
    kind: "subcontract",
    discipline: "電機",
    vendorId: "v1",
    vendorName: "測試工程行",
    contact: "02-0000-0002",
    item: "配電",
    amount: 20000,
    billingBasis: "完工",
    orderType: "contract",
    contractId: "k9",
    withholdingRate: 0.1,
    withholdingThreshold: 20000,
    sortOrder: 0,
    note: null,
    ...over,
  }
}

function ctxOf(over: Partial<SheetSaveContext> = {}): SheetSaveContext {
  const project = over.project ?? fakeProject()
  return {
    project,
    canFinance: true,
    disciplines: [],
    client: project.client ?? null,
    money: fakeMoney(),
    contracts: [],
    billings: [],
    subcontracts: [],
    vendors: [{ id: "v2", name: "名冊廠商乙" }],
    ...over,
  }
}

function draftOf(ctx: SheetSaveContext, over: Partial<ApplicationSheetDraft> = {}): ApplicationSheetDraft {
  return { ...applicationSheetDraftOf(ctx.project, ctx.disciplines), ...over }
}

describe("沒改任何格子", () => {
  it("dirtyCount 0、各來源都不送", () => {
    const ctx = ctxOf({ billings: [fakeBilling({})], subcontracts: [fakeSub({})], contracts: [fakeContract({})], money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }) })
    const plan = applicationSheetPlan(ctx, draftOf(ctx))
    expect(plan).toMatchObject({ project: null, client: null, contract: null, subcontracts: null, dirtyCount: 0, errors: [] })
    expect(plan.stages.installments).toBeNull()
  })

  it("沒有財務權限＝整張不送（即使草稿有東西）", () => {
    const ctx = ctxOf({ canFinance: false })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { clientEdits: { phone: "x" }, amountUntaxed: "5" }))
    expect(plan.dirtyCount).toBe(0)
    expect(plan.client).toBeNull()
    expect(plan.contract).toBeNull()
  })
})

describe("客戶名冊欄位", () => {
  it("只送有變的欄位、空字串轉 null、跟原值一樣不算", () => {
    const client = fakeClient()
    expect(clientSheetPatch(client, { phone: " 02-0000-0001 ", fax: "02-0000-0009", invoiceAddress: "" })).toEqual({ fax: "02-0000-0009", invoiceAddress: null })
    expect(clientSheetPatch(client, { phone: "02-0000-0001" })).toBeNull()
    expect(clientSheetPatch(null, { phone: "x" })).toBeNull()
  })

  it("沒有客戶名冊寫入權（本案經理／主辦／部門主管）：客戶修改不進計畫、不擋存檔", () => {
    const ctx = ctxOf({ canEditClient: false })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { clientEdits: { phone: "x", taxId: "1" }, siteAddress: "新地點" }))
    expect(plan.client).toBeNull()
    expect(plan.errors).toEqual([])
    expect(plan.dirtyCount).toBe(1)
  })

  it("計畫帶出客戶 id／名稱，統編格式不對擋下來", () => {
    const ctx = ctxOf()
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { clientEdits: { contactName: "李測試", taxId: "123" } }))
    expect(plan.client).toEqual({ id: "c1", name: "測試客戶甲", body: { contactName: "李測試", taxId: "123" } })
    expect(plan.dirtyCount).toBe(2)
    expect(plan.errors.map((e) => e.message)).toContain("統一編號須為 8 碼數字。")
    expect(plan.errors.find((e) => e.message.includes("統一編號"))?.field).toBe("taxId")
  })

  it("resolveSheetClient：名冊優先，找不到才用本案帶的 client；沒選回 null", () => {
    const p = fakeProject()
    const fresh = fakeClient({ phone: "新電話" })
    expect(resolveSheetClient([fresh], p, "c1")?.phone).toBe("新電話")
    expect(resolveSheetClient([], p, "c1")?.phone).toBe("02-0000-0001")
    expect(resolveSheetClient([], p, "c2")).toBeNull()
    expect(resolveSheetClient([fresh], p, "")).toBeNull()
  })
})

describe("訂單與銷售金額", () => {
  it("營業稅＝未稅 × 稅率四捨五入，總額＝未稅＋稅", () => {
    expect(salesAmounts(100001, 0.05)).toEqual({ taxAmount: 5000, amountTotal: 105001 })
    expect(salesAmounts(10, 0.05)).toEqual({ taxAmount: 1, amountTotal: 11 })
    expect(salesAmounts(null, 0.05)).toEqual({ taxAmount: null, amountTotal: null })
  })

  it("已有合約：改未稅 → 主合約金額＝輸入 − 追加減", () => {
    const contracts = [fakeContract({}), fakeContract({ id: "k2", docType: "change_order", isPrimary: false, amount: 5000 }), fakeContract({ id: "k3", docType: "change_order", ourRole: "client", isPrimary: false, amount: 999 })]
    expect(changeOrderTotal(contracts)).toBe(5000)
    const ctx = ctxOf({ contracts, money: fakeMoney({ amountUntaxed: 105000, amountSource: "contract" }) })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "120000" }))
    expect(plan.contract).toEqual({ kind: "main", amount: 115000, created: false })
    expect(plan.dirtyCount).toBe(1)
    // 輸入跟現值一樣＝沒變
    expect(applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "105000" })).contract).toBeNull()
    // 不能清空、不能小於追加減
    expect(applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "" })).errors[0].message).toMatch(/合約金額不能清空/)
    expect(applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "" })).errors[0].field).toBe("amountUntaxed")
    expect(applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "100" })).errors[0].message).toMatch(/不能小於追加減/)
  })

  it("只有報價單：改未稅 → PATCH 那張報價單（不變成合約）", () => {
    const q = fakeContract({ id: "q1", docType: "quotation", isPrimary: false, amount: 80000 })
    const ctx = ctxOf({ contracts: [q], money: fakeMoney({ amountUntaxed: 80000, amountSource: "quotation" }) })
    expect(applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "90000" })).contract).toEqual({ kind: "quotation-update", id: "q1", amount: 90000 })
  })

  it("只有報價單、勾合約書 → 建主合約（金額沿用報價或輸入值）", () => {
    const q = fakeContract({ id: "q1", docType: "quotation", isPrimary: false, amount: 80000 })
    const ctx = ctxOf({ contracts: [q], money: fakeMoney({ amountUntaxed: 80000, amountSource: "quotation" }) })
    expect(applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "contract" })).contract).toEqual({ kind: "main", amount: 80000, created: true })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "contract", amountUntaxed: "85000" }))
    expect(plan.contract).toEqual({ kind: "main", amount: 85000, created: true })
    expect(plan.dirtyCount).toBe(2)
  })

  it("什麼文件都沒有：勾報價單 → 建報價單；勾合約書沒填金額擋下；只填金額沒勾擋下", () => {
    const ctx = ctxOf()
    expect(applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "quotation", amountUntaxed: "50000" })).contract).toEqual({ kind: "quotation-create", amount: 50000 })
    expect(applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "quotation" })).contract).toEqual({ kind: "quotation-create", amount: null })
    expect(applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "contract" })).errors[0].message).toMatch(/勾選「合約書」要一併填/)
    expect(applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "50000" })).errors[0].message).toMatch(/請先在「訂單」格勾選/)
    expect(applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "50000" })).errors.map((e) => e.field)).toEqual(["orderDocType", "amountUntaxed"])
    expect(applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "-1" })).errors[0].message).toMatch(/0 以上/)
  })

  it("已有合約時再勾合約書不算變更（不會重建）", () => {
    const ctx = ctxOf({ contracts: [fakeContract({})], money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }) })
    expect(applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "contract" })).dirtyCount).toBe(0)
  })
})

describe("付款階段", () => {
  const billings = [
    fakeBilling({ id: "b1", installmentNo: 1 }),
    fakeBilling({ id: "b2", installmentNo: 2, milestone: "完工款", percentage: 70, calculatedAmount: 70000, effectiveAmount: 70000, billedOn: "2026-10-20", billedAmount: 70000, invoiceNo: "AA00000001", invoicedOn: "2026-10-21", receivedOn: "2026-10-25", receivedAmount: 70000 }),
  ]

  it("鎖定規則：已入帳不能改%/金額/入帳日，已開票不能改發票，公會代墊那格是審迄還款", () => {
    const rows = applicationStageRows(billings)
    expect(stageLocks(rows[0])).toEqual({ milestone: false, percentage: false, amount: false, confirmAmount: false, receivedOn: false, invoiceNo: false, invoicedOn: false })
    expect(stageLocks(rows[1])).toEqual({ milestone: false, percentage: true, amount: true, confirmAmount: false, receivedOn: true, invoiceNo: true, invoicedOn: true })
    expect(stageLocks(rows[rows.length - 1]).invoiceNo).toBe(true)
  })

  it("改說明／%／金額 → 整批 PUT 含全部既有期別（預定日原值帶回）；金額＝人工指定，理由由使用者填", () => {
    const ctx = ctxOf({ billings })
    const noReason = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { amount: "41000" } } }))
    expect(noReason.errors.map((e) => e.message)).toContain("付款階段第 1 列改了金額（人工指定），請在該列金額下方的「指定理由」填寫。")
    expect(noReason.errors[0].field).toBe("stage:b1:overrideReason")
    expect(noReason.stages.needsReason).toEqual([{ key: "b1", label: "第 1 列" }])
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { milestone: " 訂金 ", percentage: "40", amount: "41000", overrideReason: " 業主議價 " } } }))
    expect(plan.errors).toEqual([])
    expect(plan.dirtyCount).toBe(3)
    expect(plan.stages.installments).toHaveLength(2)
    expect(plan.stages.installments?.[0]).toMatchObject({ id: "b1", milestone: "訂金", percentage: 40, overrideAmount: 41000, overrideReason: "業主議價", plannedOn: "2026-11-01" })
    expect(plan.stages.installments?.[1]).toMatchObject({ id: "b2", percentage: 70, overrideAmount: null })
  })

  it("清空金額＝取消人工指定（回到試算）；已有理由沿用", () => {
    const ctx = ctxOf({ billings: [fakeBilling({ overrideAmount: 1234, overrideReason: "談定", effectiveAmount: 1234 })] })
    expect(applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { amount: "" } } })).stages.installments?.[0]).toMatchObject({ overrideAmount: null, overrideReason: null })
    expect(applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { amount: "2000" } } })).stages.installments?.[0]).toMatchObject({ overrideAmount: 2000, overrideReason: "談定" })
  })

  it("鎖定的格子就算草稿有值也不送", () => {
    const ctx = ctxOf({ billings })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b2: { percentage: "50", amount: "1", receivedOn: "2026-10-30", invoiceNo: "BB" } } }))
    expect(plan.dirtyCount).toBe(0)
    expect(plan.stages.installments).toBeNull()
  })

  it("只填發票號碼／入帳日 → 不動期程，直接登記開票／入帳", () => {
    const ctx = ctxOf({ billings })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { invoiceNo: " AB12345678 ", invoicedOn: "2026-10-27", receivedOn: "2026-10-28" } } }))
    expect(plan.stages.installments).toBeNull()
    // amount＝畫面上的該期金額（開票時給後端比對，期間被改過 → 409 invoiced_amount_mismatch）。
    expect(plan.stages.invoices).toEqual([{ key: "b1", label: "第 1 列", invoiceNo: "AB12345678", invoicedOn: "2026-10-27", amount: 30000 }])
    expect(plan.dirtyCount).toBe(2)
  })

  it("發票日期格式錯擋存；只填發票日期沒號碼不擋也不送", () => {
    const ctx = ctxOf({ billings })
    const bad = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { invoiceNo: "AB1", invoicedOn: "2026/10/27" } } }))
    expect(bad.errors.map((e) => e.message).join()).toContain("發票日期格式不對")
    expect(bad.errors[0].field).toBe("stage:b1:invoicedOn")
    const lone = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { invoicedOn: "2026-10-27" } } }))
    expect(lone.errors).toEqual([])
    expect(lone.stages.invoices).toEqual([])
  })

  it("開票日期與入帳日同送", () => {
    const ctx = ctxOf({ billings })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { invoiceNo: " AB12345678 ", invoicedOn: "2026-10-27", receivedOn: "2026-10-28" } } }))
    expect(plan.stages.receipts).toEqual([{ key: "b1", label: "第 1 列", receivedOn: "2026-10-28" }])
    expect(plan.dirtyCount).toBe(2)
  })

  it("空白列填了就新增一期，編號接在最大期別後；公會代墊空白列不自動塞名稱", () => {
    const ctx = ctxOf({ billings })
    const rows = applicationStageRows(billings)
    expect(stageRowKey(rows[2])).toBe("new-installment-3")
    expect(stageRowKey(rows[rows.length - 1])).toBe("new-guild")
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { "new-installment-3": { milestone: "保留款", percentage: "10" }, "new-guild": { amount: "5000", overrideReason: "公會核定" } } }))
    expect(plan.stages.installments).toHaveLength(4)
    expect(plan.stages.installments?.[2]).toMatchObject({ installmentNo: 3, kind: "installment", milestone: "保留款", percentage: 10, overrideAmount: null })
    expect(plan.stages.installments?.[3]).toMatchObject({ installmentNo: 4, kind: "guild_advance", milestone: null, overrideAmount: 5000, overrideReason: "公會核定" })
    expect(plan.stages.created).toEqual([
      { key: "new-installment-3", installmentNo: 3, label: "第 3 列" },
      { key: "new-guild", installmentNo: 4, label: "技師公會代墊" },
    ])
  })

  it("驗證：百分比超過 100、入帳卻算不出金額", () => {
    const ctx = ctxOf({ billings })
    expect(applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { percentage: "120" } } })).errors[0].message).toMatch(/0～100/)
    expect(applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { percentage: "120" } } })).errors[0].field).toBe("stage:b1:percentage")
    expect(applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { "new-installment-3": { receivedOn: "2026-10-28" } } })).errors[0].message).toMatch(/還沒有金額也沒有 %/)
  })
})

describe("發包單位", () => {
  const subs = [fakeSub({}), fakeSub({ id: "s2", vendorName: "測試技師事務所", kind: "technician", sortOrder: 1 })]

  it("列與既有副委託依序對應；空列 key 為 new-<序號>；新增一列", () => {
    const rows = applicationSubcontractRows(subs)
    expect(rows.map((s) => s.key)).toEqual(["s1", "s2", "new-2"])
    expect(applicationSubcontractRows(subs, 1)).toHaveLength(4)
    // 草稿裡已填的新列一定畫得出來
    expect(applicationSubcontractRows(subs, 0, { "new-4": { item: "x" } })).toHaveLength(5)
  })

  it("移除既有列：整批 PUT 不帶那筆、帶理由；沒填理由擋存檔；已付款的擋存檔；改了的格子不送", () => {
    const ctx = ctxOf({ subcontracts: subs })
    const noReason = applicationSheetPlan(ctx, draftOf(ctx, { subRemovedIds: ["s2"] }))
    expect(noReason.errors.map((e) => e.field)).toContain("subDeleteReason")
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { subRemovedIds: ["s2"], subDeleteReason: " 改自辦 ", subEdits: { s2: { item: "不送" } } }))
    expect(plan.errors).toEqual([])
    expect(plan.dirtyCount).toBe(1)
    expect(plan.subcontracts?.map((s) => s.id)).toEqual(["s1"])
    expect(plan.subDeleteReason).toBe("改自辦")
    const paidSubs = [subs[0], { ...subs[1], payments: [{ installmentNo: 1, percentage: 100, paidOn: "2026-10-01" }] }]
    const paidCtx = ctxOf({ subcontracts: paidSubs })
    const paid = applicationSheetPlan(paidCtx, draftOf(paidCtx, { subRemovedIds: ["s2"], subDeleteReason: "x" }))
    expect(paid.errors[0]).toMatchObject({ field: "sub:s2:remove" })
    expect(paid.errors[0].message).toMatch(/發包第 2 列已有付款紀錄/)
  })

  it("移除既有列：存檔時 putSubcontracts 帶 deleteReason，成功後清掉移除標記", async () => {
    const ctx = ctxOf({ subcontracts: subs })
    const draft = draftOf(ctx, { subRemovedIds: ["s2"], subDeleteReason: "改自辦" })
    const plan = applicationSheetPlan(ctx, draft)
    const api = fakeApi()
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(api.putSubcontracts).toHaveBeenCalledWith([expect.objectContaining({ id: "s1" })], "改自辦")
    expect(res.residual).toMatchObject({ subRemovedIds: [], subDeleteReason: "" })
  })

  it("改既有一筆：整批 PUT 帶回全部列、保留 contractId／科別／訂單類型；單位名稱對到名冊才掛廠商", () => {
    const ctx = ctxOf({ subcontracts: subs })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { subEdits: { s1: { vendorName: "名冊廠商乙", amount: "25000" }, s2: { vendorName: "自由輸入" } } }))
    expect(plan.dirtyCount).toBe(3)
    expect(plan.subcontracts).toHaveLength(2)
    expect(plan.subcontracts?.[0]).toMatchObject({ id: "s1", vendorId: "v2", vendorName: "名冊廠商乙", amount: 25000, contractId: "k9", discipline: "電機", orderType: "contract" })
    expect(plan.subcontracts?.[1]).toMatchObject({ id: "s2", vendorId: null, vendorName: "自由輸入", kind: "technician" })
  })

  it("空欄填了 → 新增一筆（預設下包、不代扣 0）；金額格式錯擋下", () => {
    const ctx = ctxOf({ subcontracts: subs })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { subEdits: { "new-2": { vendorName: "新廠商", item: "空調", amount: "3000", billingBasis: "驗收" } } }))
    expect(plan.subcontracts?.[2]).toMatchObject({ kind: "subcontract", vendorName: "新廠商", item: "空調", amount: 3000, billingBasis: "驗收", withholdingRate: 0, withholdingThreshold: 20000, sortOrder: 2 })
    expect(plan.subcontracts?.[2].id).toBeUndefined()
    expect(applicationSheetPlan(ctx, draftOf(ctx, { subEdits: { s1: { amount: "abc" } } })).errors[0].message).toMatch(/發包金額/)
    expect(applicationSheetPlan(ctx, draftOf(ctx, { subEdits: { s1: { amount: "abc" } } })).errors[0].field).toBe("sub:s1:amount")
  })

  it("名冊同名兩筆：改單位名稱不自動綁第一筆（vendorId null，避免匯錯人）", () => {
    const ctx = ctxOf({ subcontracts: subs, vendors: [{ id: "v2", name: "測試同名廠商" }, { id: "v3", name: "測試同名廠商" }] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { subEdits: { s1: { vendorName: "測試同名廠商" }, "new-2": { vendorName: "測試同名廠商", amount: "100" } } }))
    expect(plan.subcontracts?.[0]).toMatchObject({ id: "s1", vendorId: null, vendorName: "測試同名廠商" })
    expect(plan.subcontracts?.[2]).toMatchObject({ vendorId: null, vendorName: "測試同名廠商" })
  })

  it("既有綁定：名冊有同名另一筆排在前面，名稱改成該廠商名冊名稱時保留原 vendorId", () => {
    // s1 綁 v1、存的名稱是舊名；名冊 v1 已改名，且另有同名 v4 排在前面
    const ctx = ctxOf({ subcontracts: subs, vendors: [{ id: "v4", name: "測試改名後廠商" }, { id: "v1", name: "測試改名後廠商" }] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { subEdits: { s1: { vendorName: "測試改名後廠商" } } }))
    expect(plan.subcontracts?.[0]).toMatchObject({ id: "s1", vendorId: "v1", vendorName: "測試改名後廠商" })
  })

  it("既有列原樣存檔（只改別的格子）不會改掉原本的 vendorId，即使名冊沒有那筆", () => {
    const ctx = ctxOf({ subcontracts: subs, vendors: [{ id: "v2", name: "測試工程行" }] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { subEdits: { s1: { amount: "25000" } } }))
    expect(plan.subcontracts?.[0]).toMatchObject({ id: "s1", vendorId: "v1", vendorName: "測試工程行", amount: 25000 })
    expect(plan.subcontracts?.[1]).toMatchObject({ id: "s2", vendorId: "v1", vendorName: "測試技師事務所" })
  })

  it("填回原值不算變更", () => {
    const ctx = ctxOf({ subcontracts: subs })
    expect(applicationSheetPlan(ctx, draftOf(ctx, { subEdits: { s1: { vendorName: "測試工程行 ", amount: "20000" } } })).dirtyCount).toBe(0)
  })
})

describe("對不到列的修改", () => {
  it("付款階段／發包單位的修改對不到任何列 → 不送、不算未儲存、給提醒", () => {
    const ctx = ctxOf({ billings: [fakeBilling({})], subcontracts: [fakeSub({})] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { "gone-id": { milestone: "x" } }, subEdits: { "gone-sub": { item: "y" } } }))
    expect(plan.dirtyCount).toBe(0)
    expect(plan.warnings).toHaveLength(2)
    expect(plan.warnings[0]).toMatch(/付款階段有 1 列/)
    expect(plan.warnings[1]).toMatch(/發包有 1 列/)
  })
})

describe("重新載入時保留疊加層", () => {
  it("客戶／付款階段／發包單位的修改在 rebase 後都還在", () => {
    const ctx = ctxOf()
    const base = draftOf(ctx)
    const draft = { ...base, clientEdits: { phone: "x" }, stageEdits: { b1: { milestone: "y" } }, subEdits: { s1: { item: "z" } }, amountUntaxed: "1" }
    const rebased = rebaseApplicationSheetDraft(base, draftOf(ctx), draft)
    expect(rebased).toMatchObject({ clientEdits: { phone: "x" }, stageEdits: { b1: { milestone: "y" } }, subEdits: { s1: { item: "z" } }, amountUntaxed: "1" })
  })
})

function fakeApi(over: Partial<SheetSaveApi> = {}): SheetSaveApi & { calls: string[] } {
  const calls: string[] = []
  const api = {
    calls,
    updateProject: vi.fn(async () => { calls.push("project") }),
    updateClient: vi.fn(async () => { calls.push("client"); return null }),
    upsertMainContract: vi.fn(async () => { calls.push("main") }),
    updateContract: vi.fn(async () => { calls.push("quotation-update") }),
    createQuotation: vi.fn(async () => { calls.push("quotation-create") }),
    saveBillingSchedule: vi.fn(async (inst: InstallmentInputExt[]) => {
      calls.push("billings")
      return { installments: inst.map((i, n) => ({ id: i.id ?? `created-${n}`, installmentNo: i.installmentNo })) }
    }),
    invoiceBilling: vi.fn(async (id: string) => { calls.push(`invoice:${id}`) }),
    receiveBilling: vi.fn(async (id: string) => { calls.push(`receive:${id}`) }),
    putSubcontracts: vi.fn(async () => { calls.push("subs") }),
    humanize: (_s: string, err: unknown) => (err instanceof Error ? err.message : "錯誤"),
    ...over,
  }
  return api as SheetSaveApi & { calls: string[] }
}

describe("開票帶畫面金額（2026-11-18）", () => {
  it("這次沒動期程、沒改銷售金額：開票帶畫面上的該期金額；有改期程或銷售金額：不帶（金額本來就會照新期程變）", async () => {
    const ctx = ctxOf({ billings: [fakeBilling({})], contracts: [fakeContract({})], money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }) })
    const onlyInvoice = draftOf(ctx, { stageEdits: { b1: { invoiceNo: "AB00000009" } } })
    const api = fakeApi()
    await runApplicationSheetSave(applicationSheetPlan(ctx, onlyInvoice), onlyInvoice, api)
    expect(api.invoiceBilling).toHaveBeenCalledWith("b1", "AB00000009", undefined, 30000)

    const withTotal = draftOf(ctx, { amountUntaxed: "110000", stageEdits: { b1: { invoiceNo: "AB00000010" } } })
    const api2 = fakeApi()
    await runApplicationSheetSave(applicationSheetPlan(ctx, withTotal), withTotal, api2)
    expect(api2.invoiceBilling).toHaveBeenCalledWith("b1", "AB00000010", undefined, undefined)
  })
})

describe("依序儲存與失敗回報", () => {
  const ctx = ctxOf({
    billings: [fakeBilling({})],
    subcontracts: [fakeSub({})],
    contracts: [fakeContract({})],
    money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }),
  })
  const fullDraft = draftOf(ctx, {
    siteAddress: "新地點",
    clientEdits: { fax: "02-0000-0003" },
    amountUntaxed: "110000",
    stageEdits: { b1: { milestone: "訂金", invoiceNo: "AB00000001" }, "new-installment-2": { percentage: "70", receivedOn: "2026-10-28" } },
    subExtraRows: 0,
    subEdits: { s1: { item: "弱電" } },
  })

  it("全部成功：順序 專案→客戶→合約→期程→開票→入帳→副委託，新建期別的入帳掛到新 id，剩下的草稿是空的", async () => {
    const plan = applicationSheetPlan(ctx, fullDraft)
    expect(plan.errors).toEqual([])
    const api = fakeApi()
    const res = await runApplicationSheetSave(plan, fullDraft, api)
    expect(api.calls).toEqual(["project", "client", "main", "billings", "invoice:b1", "receive:created-1", "subs"])
    expect(res.steps.every((s) => s.status === "ok")).toBe(true)
    expect(res.residual).toMatchObject({ clientEdits: {}, amountUntaxed: null, orderDocType: "", stageEdits: {}, subEdits: {}, subExtraRows: 0 })
    expect(api.updateProject).toHaveBeenCalledWith({ siteAddress: "新地點" })
    expect(api.updateClient).toHaveBeenCalledWith("c1", { fax: "02-0000-0003" })
    expect(api.upsertMainContract).toHaveBeenCalledWith({ amount: 110000 })
  })

  it("客戶名冊沒權限：其他照存，客戶那步標失敗、草稿留著客戶修改", async () => {
    const plan = applicationSheetPlan(ctx, fullDraft)
    const api = fakeApi({ updateClient: vi.fn(async () => { throw new Error("[403] forbidden") }) })
    const res = await runApplicationSheetSave(plan, fullDraft, api)
    const failed = res.steps.filter((s) => s.status !== "ok")
    expect(failed).toEqual([{ section: "client", label: "客戶名冊「測試客戶甲」", status: "failed", message: "[403] forbidden" }])
    expect(res.residual.clientEdits).toEqual({ fax: "02-0000-0003" })
    expect(res.residual.subEdits).toEqual({})
    expect(api.putSubcontracts).toHaveBeenCalled()
  })

  it("期程沒存成：開票／入帳標成未送出、不呼叫；期程與事件的修改都留在草稿（下次才會重送）", async () => {
    const plan = applicationSheetPlan(ctx, fullDraft)
    const api = fakeApi({ saveBillingSchedule: vi.fn(async () => { throw new Error("[409] received") }) })
    const res = await runApplicationSheetSave(plan, fullDraft, api)
    expect(api.invoiceBilling).not.toHaveBeenCalled()
    expect(api.receiveBilling).not.toHaveBeenCalled()
    expect(res.steps.filter((s) => s.status === "skipped").map((s) => s.section)).toEqual(["invoice", "receipt"])
    expect(res.residual.stageEdits).toEqual(fullDraft.stageEdits)
    // 其他已存成的部分已從草稿拿掉，不會重送
    expect(res.residual.amountUntaxed).toBeNull()
    expect(res.residual.clientEdits).toEqual({})
  })

  it("銷售金額（合約）沒存成：同次的開票／入帳不送（入帳金額取當下應收，會用舊合約算錯），草稿留著", async () => {
    const plan = applicationSheetPlan(ctx, fullDraft)
    const api = fakeApi({ upsertMainContract: vi.fn(async () => { throw new Error("[500] boom") }) })
    const res = await runApplicationSheetSave(plan, fullDraft, api)
    expect(api.invoiceBilling).not.toHaveBeenCalled()
    expect(api.receiveBilling).not.toHaveBeenCalled()
    // 付款階段（依未稅換算 %）也一併不送（2026-11-09 審查）。
    expect(api.saveBillingSchedule).not.toHaveBeenCalled()
    expect(res.steps.filter((s) => s.status === "skipped").map((s) => s.section)).toEqual(["billings", "invoice", "receipt"])
    expect(res.residual.amountUntaxed).toBe("110000")
    const left = Object.values(res.residual.stageEdits)
    expect(left.some((e) => e.invoiceNo === "AB00000001")).toBe(true)
    expect(left.some((e) => e.receivedOn === "2026-10-28")).toBe(true)
  })

  it("新建期別的入帳失敗：期程已存成，剩下的入帳日改掛到新期別 id 上", async () => {
    const plan = applicationSheetPlan(ctx, fullDraft)
    const api = fakeApi({ receiveBilling: vi.fn(async () => { throw new Error("[400] amount_unknown") }) })
    const res = await runApplicationSheetSave(plan, fullDraft, api)
    expect(res.residual.stageEdits).toEqual({ "created-1": { receivedOn: "2026-10-28" } })
    expect(res.steps.find((s) => s.section === "receipt")).toMatchObject({ status: "failed", label: "付款階段第 2 列入帳日期" })
  })

  it("客戶存檔提示（同統編）收進 notices", async () => {
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { clientEdits: { taxId: "87654321" } }))
    const api = fakeApi({ updateClient: vi.fn(async () => "已儲存。統一編號 87654321 與「測試客戶丙」相同") })
    const res = await runApplicationSheetSave(plan, draftOf(ctx, { clientEdits: { taxId: "87654321" } }), api)
    expect(res.notices).toEqual(["已儲存。統一編號 87654321 與「測試客戶丙」相同"])
    expect(api.updateClient).toHaveBeenCalledTimes(1)
    expect(api.calls).toEqual([])
  })

  it("整批 PUT 前重抓最新期程：別人剛新增的期別會一起帶回，不會被軟刪除", async () => {
    const plan = applicationSheetPlan(ctx, fullDraft)
    const othersRow = fakeBilling({ id: "b-other", installmentNo: 5, milestone: "別人加的" })
    const api = fakeApi({ fetchBillings: vi.fn(async () => [fakeBilling({}), othersRow]) })
    const res = await runApplicationSheetSave(plan, fullDraft, api, ctx)
    const sent = (api.saveBillingSchedule as ReturnType<typeof vi.fn>).mock.calls[0][0] as Array<{ id?: string; installmentNo: number }>
    expect(sent.map((r) => r.id)).toEqual(["b1", "b-other"])
    // 原本要填的第 2 列已被別人的期別佔走：不送、明講，草稿留著讓使用者決定
    expect(api.receiveBilling).not.toHaveBeenCalled()
    expect(res.notices.some((n) => n.includes("對不到期別"))).toBe(true)
    expect(res.residual.stageEdits["new-installment-2"]).toEqual({ receivedOn: "2026-10-28" })
  })

  it("整批 PUT 前重抓最新副委託：別人剛改的欄位不被舊值蓋回", async () => {
    const plan = applicationSheetPlan(ctx, fullDraft)
    const api = fakeApi({ fetchSubcontracts: vi.fn(async () => [fakeSub({ contact: "別人改的電話" })]) })
    await runApplicationSheetSave(plan, fullDraft, api, ctx)
    const sent = (api.putSubcontracts as ReturnType<typeof vi.fn>).mock.calls[0][0] as Subcontract[]
    expect(sent[0]).toMatchObject({ id: "s1", item: "弱電", contact: "別人改的電話" })
  })

  it("重抓副委託時空欄已被別人新增的副委託佔走：對得到的照存，對不到的不送、該步標失敗並保留草稿", async () => {
    const draft = draftOf(ctx, { subEdits: { s1: { item: "弱電" }, "new-1": { vendorName: "新廠商", amount: "3000" } }, subExtraRows: 0 })
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.subcontracts).not.toBeNull()
    const othersSub = fakeSub({ id: "s-other", vendorName: "別人加的", sortOrder: 1 })
    const api = fakeApi({ fetchSubcontracts: vi.fn(async () => [fakeSub({}), othersSub]) })
    const res = await runApplicationSheetSave(plan, draft, api, ctx)
    const sent = (api.putSubcontracts as ReturnType<typeof vi.fn>).mock.calls[0][0] as Subcontract[]
    // 別人加的那筆原樣帶回、不被「新廠商」蓋掉，也不另外多建一筆
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({ id: "s1", item: "弱電" })
    expect(sent[1]).toMatchObject({ id: "s-other", vendorName: "別人加的" })
    const step = res.steps.find((s) => s.section === "subcontracts")
    expect(step).toMatchObject({ status: "failed", label: "發包單位" })
    expect(step?.message).toMatch(/1 列的修改對不到副委託.*草稿已保留/)
    expect(res.residual.subEdits).toEqual({ "new-1": { vendorName: "新廠商", amount: "3000" } })
  })

  it("重抓後只剩對不到的修改：不送 PUT，但也不標成功、草稿保留", async () => {
    const draft = draftOf(ctx, { subEdits: { "new-1": { item: "空調" } } })
    const plan = applicationSheetPlan(ctx, draft)
    const api = fakeApi({ fetchSubcontracts: vi.fn(async () => [fakeSub({}), fakeSub({ id: "s-other", sortOrder: 1 })]) })
    const res = await runApplicationSheetSave(plan, draft, api, ctx)
    expect(api.putSubcontracts).not.toHaveBeenCalled()
    expect(res.steps.find((s) => s.section === "subcontracts")?.status).toBe("failed")
    expect(res.residual.subEdits).toEqual({ "new-1": { item: "空調" } })
  })

  it("重抓期程失敗：期程與開票／入帳都不送，清楚標出", async () => {
    const plan = applicationSheetPlan(ctx, fullDraft)
    const api = fakeApi({ fetchBillings: vi.fn(async () => { throw new Error("網路錯誤") }) })
    const res = await runApplicationSheetSave(plan, fullDraft, api, ctx)
    expect(api.saveBillingSchedule).not.toHaveBeenCalled()
    expect(res.steps.filter((s) => s.section === "billings" || s.section === "invoice" || s.section === "receipt").map((s) => s.status)).toEqual(["failed", "skipped", "skipped"])
    expect(res.residual.stageEdits).toEqual(fullDraft.stageEdits)
  })
})

describe("存檔結果歸屬到專案（換專案時清掉上一案的結果）", () => {
  const stored = { projectId: "p1", report: { steps: [], notices: ["x"] } }
  it("同一案 → 回傳結果；換到別案 → null；沒有結果 → null", () => {
    expect(reportForProject(stored, "p1")).toBe(stored.report)
    expect(reportForProject(stored, "p2")).toBeNull()
    expect(reportForProject(null, "p1")).toBeNull()
  })
})

/**
 * 業主回報（2026-11-09）：付款階段第 8 列「技師公會代墊」清空名稱、儲存、重新整理後又跑回來。
 * 重現：清空名稱 → 存檔計畫送 milestone null → 模擬後端照存 → 重新載入的列應保持空白。
 */
describe("付款階段清空名稱／整列清空", () => {
  const guild = fakeBilling({ id: "g1", installmentNo: 8, kind: "guild_advance", milestone: "技師公會代墊", percentage: null, calculatedAmount: null, overrideAmount: 5000, overrideReason: "公會核定", effectiveAmount: 5000 })
  const inst = fakeBilling({ id: "b1", installmentNo: 1, milestone: "訂金款", percentage: 10, calculatedAmount: 10000, effectiveAmount: 10000 })

  /** 模擬後端 PUT /billings：照 payload 存（milestone ?? null，不回填預設），不在 payload 的軟刪除。 */
  function saved(before: BillingExt[], payload: InstallmentInputExt[]): BillingExt[] {
    return payload.map((p) => {
      const old = before.find((b) => b.id === p.id)
      return fakeBilling({ ...(old ?? {}), id: p.id ?? `new-${p.installmentNo}`, installmentNo: p.installmentNo, kind: p.kind ?? old?.kind ?? "installment", milestone: p.milestone ?? null, percentage: p.percentage ?? null })
    })
  }

  it("第 8 列（技師公會代墊）清空名稱：送 null，重新載入仍空白、不回填預設", () => {
    const billings = [inst, guild]
    const ctx = ctxOf({ billings })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { g1: { milestone: "" } } }))
    expect(plan.errors).toEqual([])
    const g = plan.stages.installments?.find((p) => p.id === "g1")
    expect(g).toMatchObject({ kind: "guild_advance", milestone: null })
    const rows = applicationStageRows(saved(billings, plan.stages.installments ?? []))
    expect(rows[rows.length - 1]).toMatchObject({ kind: "guild_advance", milestone: "", exists: true })
  })

  it("第 1～7 列清空名稱：重新載入仍空白", () => {
    const billings = [inst, guild]
    const ctx = ctxOf({ billings })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { milestone: "  " } } }))
    expect(plan.stages.installments?.find((p) => p.id === "b1")).toMatchObject({ milestone: null, percentage: 10 })
    expect(applicationStageRows(saved(billings, plan.stages.installments ?? []))[0].milestone).toBe("")
  })

  it("公會代墊列不存在時顯示空白（placeholder），不自動塞名稱", () => {
    const rows = applicationStageRows([inst])
    expect(rows[rows.length - 1]).toMatchObject({ kind: "guild_advance", milestone: "", exists: false })
  })

  it("整列清空（名稱、%、金額都空，未請款／開票／入帳）→ 該期從整批 PUT 移除", () => {
    const billings = [inst, guild]
    const ctx = ctxOf({ billings })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { milestone: "", percentage: "", amount: "" } } }))
    expect(plan.errors).toEqual([])
    expect(plan.stages.installments?.map((p) => p.id)).toEqual(["g1"])
    expect(plan.stages.removed).toEqual([{ key: "b1", label: "第 1 列" }])
    // 公會代墊列名稱＋金額都清空 → 移除；重新載入後第 8 列是空白列、名稱空白（審迄還款照常）。
    const gAll = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { g1: { milestone: "", amount: "" } } }))
    expect(gAll.stages.installments?.map((p) => p.id)).toEqual(["b1"])
    const rows = applicationStageRows(saved(billings, gAll.stages.installments ?? []))
    expect(rows[rows.length - 1]).toMatchObject({ kind: "guild_advance", milestone: "", exists: false })
  })

  it("已開票／已入帳的期別整列清空：不移除，名稱照存空白，畫面提示原因", () => {
    const done = fakeBilling({ id: "b1", installmentNo: 1, milestone: "訂金款", billedOn: "2026-10-20", billedAmount: 30000, invoiceNo: "AA00000001", invoicedOn: "2026-10-21" })
    const ctx = ctxOf({ billings: [done] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { milestone: "", percentage: "" } } }))
    expect(plan.stages.removed).toEqual([])
    // 2026-11-19：已開票的期別 % 可以改（存檔時要確認）；整列清空但已請款／開票 → 不移除，名稱存空白並提示。
    expect(plan.stages.installments?.[0]).toMatchObject({ id: "b1", milestone: null })
    expect(plan.warnings.join()).toMatch(/第 1 列.*不能整列移除/)
  })

  it("已入帳（未開票）的期別整列清空：不移除，名稱照存空白，畫面提示原因", () => {
    const done = fakeBilling({ id: "b1", installmentNo: 1, milestone: "訂金款", billedOn: "2026-10-20", billedAmount: 30000, percentage: null, overrideAmount: null })
    const ctx = ctxOf({ billings: [{ ...done, receivedOn: "2026-10-25", receivedAmount: 30000 }] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { milestone: "" } } }))
    expect(plan.stages.removed).toEqual([])
    expect(plan.stages.installments?.[0]).toMatchObject({ id: "b1", milestone: null })
    expect(plan.warnings.join()).toMatch(/第 1 列.*不能整列移除/)
  })
})

/**
 * 業主回報（2026-11-09 第二次）：申請單第 8 列已清空並儲存，下方「分期請款期程」仍有「第 8 期」＋紫色「技師公會代墊」。
 * 根因：舊版前端清空名稱只把 milestone 存成 null、沒移除這一期，留下「名稱／%／金額全空」的空殼期別；
 * 新版申請單第 8 列顯示空白＝跟空殼一樣，使用者再清空也沒有差異可送，空殼永遠刪不掉。
 */
describe("申請單已是空白、系統裡卻還有空殼期別（舊版留下）", () => {
  const inst = fakeBilling({ id: "b1", installmentNo: 1, milestone: "訂金款", percentage: 10, calculatedAmount: 10000, effectiveAmount: 10000 })
  const ghost = fakeBilling({ id: "g1", installmentNo: 8, kind: "guild_advance", milestone: null, percentage: null, plannedOn: null, calculatedAmount: null, effectiveAmount: null })

  it("沒動任何格子：空殼列入移除、算一個未儲存變更並提示，整批 PUT 不含它", () => {
    const ctx = ctxOf({ billings: [inst, ghost] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx))
    expect(plan.errors).toEqual([])
    expect(plan.stages.removed.map((r) => r.key)).toEqual(["g1"])
    expect(plan.stages.installments?.map((p) => p.id)).toEqual(["b1"])
    expect(plan.dirtyCount).toBe(1)
    expect(plan.warnings.join()).toMatch(/下方「分期請款期程」.*移除/)
  })

  it("使用者在那列打字又清空（說明仍空白）：同樣移除，不重複計數", () => {
    const ctx = ctxOf({ billings: [inst, ghost] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { g1: { milestone: "", amount: "" } } }))
    expect(plan.stages.removed.map((r) => r.key)).toEqual(["g1"])
    expect(plan.dirtyCount).toBe(1)
  })

  it("那列這次填了內容：不移除，照一般修改送出", () => {
    const ctx = ctxOf({ billings: [inst, ghost] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { g1: { milestone: "公會代墊款" } } }))
    expect(plan.stages.removed).toEqual([])
    expect(plan.stages.installments?.find((p) => p.id === "g1")).toMatchObject({ milestone: "公會代墊款" })
  })

  it("已請款／開票／入帳，或有預定日／備註的空白期別：不當空殼、不移除", () => {
    for (const over of [{ billedOn: "2026-10-20", billedAmount: 0 }, { invoiceNo: "AA00000001", invoicedOn: "2026-10-21" }, { receivedOn: "2026-10-25" }, { plannedOn: "2026-12-01" }, { note: "待公會核定" }]) {
      const ctx = ctxOf({ billings: [inst, { ...ghost, ...over }] })
      const plan = applicationSheetPlan(ctx, draftOf(ctx))
      expect(plan.stages.removed).toEqual([])
      expect(plan.stages.installments).toBeNull()
      expect(plan.dirtyCount).toBe(0)
    }
  })

  it("存檔：整批 PUT 不帶空殼（後端軟刪除），重新載入後第 8 列回到 placeholder", async () => {
    const ctx = ctxOf({ billings: [inst, ghost] })
    const draft = draftOf(ctx)
    const plan = applicationSheetPlan(ctx, draft)
    const putCalls: InstallmentInputExt[][] = []
    const api = {
      updateProject: vi.fn(), updateClient: vi.fn(), upsertMainContract: vi.fn(), updateContract: vi.fn(), createQuotation: vi.fn(),
      saveBillingSchedule: vi.fn(async (list: InstallmentInputExt[]) => { putCalls.push(list); return { installments: list.map((p) => ({ id: p.id ?? "x", installmentNo: p.installmentNo })) } }),
      invoiceBilling: vi.fn(), receiveBilling: vi.fn(), putSubcontracts: vi.fn(),
      fetchBillings: vi.fn(async () => [inst, ghost]),
      humanize: () => "x",
    } as unknown as SheetSaveApi
    const res = await runApplicationSheetSave(plan, draft, api, ctx)
    expect(putCalls.map((l) => l.map((p) => p.id))).toEqual([["b1"]])
    expect(res.steps.find((st) => st.section === "billings")?.status).toBe("ok")
    const rows = applicationStageRows([inst])
    expect(rows[rows.length - 1]).toMatchObject({ kind: "guild_advance", exists: false })
  })
})

describe("下方期程的期別標籤：文字來自期別名稱，類型只用顏色區分", () => {
  it("公會代墊列有名稱 → 紫色標籤顯示名稱；名稱空白 → 不顯示固定「技師公會代墊」字樣", () => {
    expect(billingRowTag(fakeBilling({ kind: "guild_advance", milestone: "審迄還款" }))).toEqual({ text: "審迄還款", tone: "guild" })
    expect(billingRowTag(fakeBilling({ kind: "guild_advance", milestone: null }))).toBeNull()
    expect(billingRowTag(fakeBilling({ kind: "guild_advance", milestone: "  " }))).toBeNull()
    expect(billingRowTag(fakeBilling({ kind: "installment", milestone: "訂金款" }))).toEqual({ text: "訂金款", tone: "plain" })
  })
})

/** 付款階段金額為主：存後各期金額＝畫面金額（獨立審查 2026-11-09 回報的情境）。 */
describe("付款階段金額為主：存後金額＝畫面金額", () => {
  /** 前端鏡像後端 computeInstallments（無請款、無人工指定時）：round(總額 × %)，尾差落最後一期。 */
  function amountsAfterSave(inst: InstallmentInputExt[], total: number, withResidue = true): number[] {
    const list = inst.filter((i) => i.kind !== "guild_advance").sort((a, b) => a.installmentNo - b.installmentNo)
    const out = list.map((i) => (i.overrideAmount != null ? i.overrideAmount : Math.round(total * ((i.percentage ?? 0) / 100))))
    if (!withResidue) return out
    const residue = total - out.reduce((a, b) => a + b, 0)
    const last = list.map((i) => i.overrideAmount == null).lastIndexOf(true)
    if (residue !== 0 && last >= 0) out[last] += residue
    return out
  }
  const contract = fakeContract({ amount: 1000000 })
  const mk = (id: string, no: number, pct: number, eff: number, over: Partial<BillingExt> = {}) =>
    fakeBilling({ id, installmentNo: no, percentage: pct, calculatedAmount: eff, effectiveAmount: eff, plannedOn: null, ...over })

  it("未稅 100 萬→200 萬、只改第 3 期為 100 萬：合約先存、重抓期程後仍存 40 萬／30 萬／100 萬", async () => {
    const old = [mk("a", 1, 40, 400000), mk("b", 2, 30, 300000), mk("c", 3, 30, 300000)]
    const fresh = [mk("a", 1, 40, 800000), mk("b", 2, 30, 600000), mk("c", 3, 30, 600000)]
    const ctx = ctxOf({ billings: old, contracts: [contract], money: fakeMoney({ amountUntaxed: 1000000, amountSource: "contract" }) })
    const draft = draftOf(ctx, { amountUntaxed: "2000000", stageEdits: { c: { amount: "1000000" } } })
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    // 各期 % 算回的金額＝畫面金額；合計 170 萬 ≠ 200 萬，差 30 萬不塞進最後一期（I-14），直接警示。
    expect(amountsAfterSave(plan.stages.installments ?? [], 2000000, false)).toEqual([400000, 300000, 1000000])
    expect(plan.warnings.join()).toMatch(/仍差 300,000，系統不會自動加到最後一期/)
    expect(amountsAfterSave(plan.stages.installments ?? [], 2000000, false)[2]).toBe(1000000)
    const api = fakeApi({ fetchBillings: vi.fn(async () => fresh) })
    await runApplicationSheetSave(plan, draft, api, ctx)
    const sent = vi.mocked(api.saveBillingSchedule).mock.calls[0][0]
    // 重抓到的期程金額已依新總額變成 80 萬／60 萬／60 萬，仍以畫面金額換算（不是 120%）。
    expect(amountsAfterSave(sent, 2000000, false)).toEqual([400000, 300000, 1000000])
    expect(Math.round(sent.reduce((a, i) => a + (i.percentage ?? 0), 0) * 1000) / 1000).toBe(85)
  })

  it("吸收尾差的期別換人：所有期別以畫面金額換算 % 一起送，第 3 期維持 1,000,200", () => {
    const rows = [mk("a", 1, 33.33, 999900), mk("b", 2, 33.33, 999900), mk("c", 3, 33.33, 1000200, { residueApplied: 300 })]
    const ctx = ctxOf({ billings: rows, money: fakeMoney({ amountUntaxed: 3000000, amountSource: "contract" }) })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { "new-installment-4": { milestone: "保留款", amount: "0" } } }))
    expect(plan.errors).toEqual([])
    expect(amountsAfterSave(plan.stages.installments ?? [], 3000000)).toEqual([999900, 999900, 1000200, 0])
    expect(plan.warnings).toEqual([])
  })

  it("沒改任何期別也沒改未稅：不送期程（舊人工指定資料原封不動）", () => {
    const legacy = [mk("a", 1, 33.33, 999900), mk("b", 2, 33.33, 1000000, { overrideAmount: 1000000, overrideReason: "談定" }), mk("c", 3, 33.34, 1000100)]
    const ctx = ctxOf({ billings: legacy, money: fakeMoney({ amountUntaxed: 3000000, amountSource: "contract" }) })
    expect(applicationSheetPlan(ctx, draftOf(ctx)).stages.installments).toBeNull()
  })

  it("未稅變動：沒被編輯的人工指定列保留指定金額與理由", () => {
    const rows = [mk("a", 1, 50, 50000), mk("b", 2, 50, 45000, { overrideAmount: 45000, overrideReason: "談定" })]
    const ctx = ctxOf({ billings: rows, money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }) })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "200000" }))
    expect(plan.stages.installments?.[1]).toMatchObject({ id: "b", overrideAmount: 45000, overrideReason: "談定" })
    expect(plan.stages.installments?.[0]).toMatchObject({ id: "a", percentage: 25 })
  })

  it("期程原本超額配置（人工指定 70 萬＋兩期各 50%，末期 -20 萬）：改一期後仍超額 → 擋存並指出超額原因，不指向沒碰的列", () => {
    const rows = [mk("a", 1, 50, 500000), mk("b", 2, 0, 700000, { percentage: null, overrideAmount: 700000, overrideReason: "談定" }), mk("c", 3, 50, -200000, { residueApplied: -700000 })]
    const ctx = ctxOf({ billings: rows, money: fakeMoney({ amountUntaxed: 1000000, amountSource: "contract" }) })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { a: { amount: "400000" } } }))
    expect(plan.errors).toHaveLength(1)
    expect(plan.errors[0].field).toBe("stage:a:amount")
    expect(plan.errors[0].message).toMatch(/超額配置 100,000 元.*人工指定金額：第 2 列/)
  })

  it("超額配置的負數列沒動、其他期調整後不再超額：負數列不重送，後端吸收成 0 以上（存後＝畫面＋尾差）", async () => {
    const rows = [mk("a", 1, 50, 500000), mk("b", 2, 0, 700000, { percentage: null, overrideAmount: 700000, overrideReason: "談定" }), mk("c", 3, 50, -200000, { residueApplied: -700000 })]
    const ctx = ctxOf({ billings: rows, money: fakeMoney({ amountUntaxed: 1000000, amountSource: "contract" }) })
    const draft = draftOf(ctx, { stageEdits: { a: { amount: "200000" } } })
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    const sent = plan.stages.installments ?? []
    expect(sent.every((i) => (i.percentage ?? 0) >= 0)).toBe(true)
    expect(sent.find((i) => i.id === "c")).toMatchObject({ percentage: 50 })
    expect(amountsAfterSave(sent, 1000000)).toEqual([200000, 700000, 100000])
    const api = fakeApi({ fetchBillings: vi.fn(async () => rows) })
    await runApplicationSheetSave(plan, draft, api, ctx)
    expect(amountsAfterSave(vi.mocked(api.saveBillingSchedule).mock.calls[0][0], 1000000)).toEqual([200000, 700000, 100000])
  })

  it("負數列後面新增一期（負數列不再是最後吸收尾差者）→ 擋存並指出該列", () => {
    const rows = [mk("a", 1, 50, 500000), mk("b", 2, 0, 700000, { percentage: null, overrideAmount: 700000, overrideReason: "談定" }), mk("c", 3, 50, -200000)]
    const ctx = ctxOf({ billings: rows, money: fakeMoney({ amountUntaxed: 1000000, amountSource: "contract" }) })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { a: { amount: "100000" }, "new-installment-4": { milestone: "保留款", amount: "0" } } }))
    expect(plan.errors.map((e) => e.field)).toEqual(["stage:c:amount"])
    expect(plan.errors[0].message).toMatch(/第 3 列目前是負數/)
  })

  it("未稅變動且有已入帳未請款的期別：提示其金額會依新未稅重算", () => {
    const rows = [mk("a", 1, 30, 300000, { receivedOn: "2026-10-25" }), mk("b", 2, 70, 700000)]
    const ctx = ctxOf({ billings: rows, money: fakeMoney({ amountUntaxed: 1000000, amountSource: "contract" }) })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { amountUntaxed: "1500000" }))
    expect(plan.warnings.join()).toMatch(/第 1 列已入帳但未請款.*30%.*重算/)
  })

  it("合約金額存失敗：付款階段不送、標示跳過", async () => {
    const old = [mk("a", 1, 40, 400000), mk("b", 2, 60, 600000)]
    const ctx = ctxOf({ billings: old, contracts: [contract], money: fakeMoney({ amountUntaxed: 1000000, amountSource: "contract" }) })
    const draft = draftOf(ctx, { amountUntaxed: "2000000", stageEdits: { a: { amount: "500000" } } })
    const plan = applicationSheetPlan(ctx, draft)
    const api = fakeApi({ upsertMainContract: vi.fn(async () => { throw new Error("boom") }), fetchBillings: vi.fn(async () => old) })
    const res = await runApplicationSheetSave(plan, draft, api, ctx)
    expect(api.saveBillingSchedule).not.toHaveBeenCalled()
    expect(res.steps.find((s) => s.section === "billings")).toMatchObject({ status: "skipped" })
    expect(res.residual.stageEdits.a).toMatchObject({ amount: "500000" })
  })
})

describe("期程 PUT 回 update_failed（2026-11-11）：該期草稿保留、提示重試", () => {
  const ctx = ctxOf({
    billings: [fakeBilling({}), fakeBilling({ id: "b2", installmentNo: 2, milestone: "第二期" })],
    subcontracts: [],
    contracts: [fakeContract({})],
    money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }),
  })
  const draft = draftOf(ctx, { stageEdits: { b1: { milestone: "訂金改" }, b2: { milestone: "尾款改" } } })

  it("b1 寫入失敗：b1 草稿整個留著、b2 已存成的拿掉，notices 有「部分期別未儲存成功，請重試」", async () => {
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    const api = fakeApi({
      saveBillingSchedule: vi.fn(async (inst: InstallmentInputExt[]) => ({
        installments: inst.map((i, n) => ({ id: i.id ?? `created-${n}`, installmentNo: i.installmentNo })),
        warnings: [{ billingId: "B1", code: "update_failed" }],
      })),
    })
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(api.saveBillingSchedule).toHaveBeenCalled()
    expect(res.residual.stageEdits).toEqual({ b1: { milestone: "訂金改" } })
    expect(res.notices).toContain(BILLING_UPDATE_FAILED_NOTICE)
    expect(BILLING_UPDATE_FAILED_NOTICE).toBe("部分期別未儲存成功，請重試")
    // 步驟不標 ok：沒有「部分成功」狀態 → 標 failed 並帶訊息。
    const step = res.steps.find((st) => st.section === "billings")
    expect(step).toMatchObject({ status: "failed", message: "部分期別未儲存成功，請重試" })
    expect(res.steps.filter((st) => st.section === "billings")).toHaveLength(1)
  })

  it("沒有 update_failed：草稿照常清掉、不提示", async () => {
    const plan = applicationSheetPlan(ctx, draft)
    const api = fakeApi({
      saveBillingSchedule: vi.fn(async (inst: InstallmentInputExt[]) => ({
        installments: inst.map((i) => ({ id: i.id ?? "x", installmentNo: i.installmentNo })),
        warnings: [{ billingId: "b1", code: "shares_exceed_amount" }],
      })),
    })
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(res.residual.stageEdits).toEqual({})
    expect(res.notices).not.toContain(BILLING_UPDATE_FAILED_NOTICE)
    expect(res.steps.find((st) => st.section === "billings")).toMatchObject({ status: "ok" })
  })

  it("billingUpdateFailedIds 只挑 update_failed、id 轉小寫；keepFailedBillingDraftRows 只把失敗那幾期換回送出的值（期程卡）", () => {
    const ids = billingUpdateFailedIds(["invoiced_before_billed", { billingId: "B1", code: "update_failed" }, { billingId: "b2", code: "shares_exceed_amount" }])
    expect([...ids]).toEqual(["b1"])
    expect(billingUpdateFailedIds(undefined).size).toBe(0)
    const fresh = [
      { id: "b1", installmentNo: 1, overrideAmount: null, overrideReason: null },
      { id: "b2", installmentNo: 2, overrideAmount: 5000, overrideReason: "已存" },
    ]
    const sent = [
      { id: "b1", installmentNo: 1, overrideAmount: 1234, overrideReason: "談價" },
      { id: "b2", installmentNo: 2, overrideAmount: 5000, overrideReason: "已存" },
    ]
    expect(keepFailedBillingDraftRows(fresh, sent, ids)).toEqual([sent[0], fresh[1]])
    expect(keepFailedBillingDraftRows(fresh, sent, new Set())).toEqual(fresh)
  })
})

describe("期程 PUT 回 row_gone（2026-11-12 刪除專案驗收）", () => {
  const ctx = ctxOf({
    billings: [fakeBilling({}), fakeBilling({ id: "b2", installmentNo: 2, milestone: "第二期" })],
    subcontracts: [],
    contracts: [fakeContract({})],
    money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }),
  })
  const draft = draftOf(ctx, { stageEdits: { b1: { milestone: "訂金改" }, b2: { milestone: "尾款改" } } })

  it("hasBillingRowGone／billingSaveNotices：只有 row_gone 一個提示；兩種都有時兩個提示都要", async () => {
    const { hasBillingRowGone, billingSaveNotices, BILLING_ROW_GONE_NOTICE } = await import("../project-application-sheet-save")
    expect(hasBillingRowGone([{ billingId: "b1", code: "row_gone" }])).toBe(true)
    expect(hasBillingRowGone([{ billingId: "b1", code: "update_failed" }, "invoiced_before_billed"])).toBe(false)
    expect(hasBillingRowGone(undefined)).toBe(false)
    expect(BILLING_ROW_GONE_NOTICE).toContain("重新整理")
    expect(billingSaveNotices([{ billingId: "b1", code: "row_gone" }])).toEqual([BILLING_ROW_GONE_NOTICE])
    expect(billingSaveNotices([{ billingId: "b1", code: "row_gone" }, { billingId: "b2", code: "update_failed" }])).toEqual([
      BILLING_UPDATE_FAILED_NOTICE,
      BILLING_ROW_GONE_NOTICE,
    ])
    expect(billingSaveNotices([])).toEqual([])
  })

  it("申請單儲存只有 row_gone：付款階段這一步標成 warning（黃），不是 ok", async () => {
    const { BILLING_ROW_GONE_NOTICE } = await import("../project-application-sheet-save")
    const plan = applicationSheetPlan(ctx, draft)
    const api = fakeApi({
      saveBillingSchedule: vi.fn(async (inst: InstallmentInputExt[]) => ({
        installments: inst.map((i, n) => ({ id: i.id ?? `created-${n}`, installmentNo: i.installmentNo })),
        warnings: [{ billingId: "b2", code: "row_gone" }],
      })),
    })
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(res.steps.find((st) => st.section === "billings")).toMatchObject({ status: "warning", message: BILLING_ROW_GONE_NOTICE })
  })

  it("update_failed 與 row_gone 同時：步驟 failed（update_failed 優先），row_gone 另以 notice 提示", async () => {
    const { BILLING_ROW_GONE_NOTICE } = await import("../project-application-sheet-save")
    const plan = applicationSheetPlan(ctx, draft)
    const api = fakeApi({
      saveBillingSchedule: vi.fn(async (inst: InstallmentInputExt[]) => ({
        installments: inst.map((i, n) => ({ id: i.id ?? `created-${n}`, installmentNo: i.installmentNo })),
        warnings: [{ billingId: "b1", code: "update_failed" }, { billingId: "b2", code: "row_gone" }],
      })),
    })
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(res.steps.find((st) => st.section === "billings")).toMatchObject({ status: "failed", message: BILLING_UPDATE_FAILED_NOTICE })
    expect(res.notices).toContain(BILLING_UPDATE_FAILED_NOTICE)
    expect(res.notices).toContain(BILLING_ROW_GONE_NOTICE)
  })
})

describe("付款階段拖曳排序（2026-12-03）", () => {
  const billings = [
    fakeBilling({ id: "b1", installmentNo: 1, milestone: "使用需求", percentage: 20 }),
    fakeBilling({ id: "b2", installmentNo: 2, milestone: "概念設計", percentage: 20 }),
    fakeBilling({ id: "b3", installmentNo: 3, milestone: "建照核准", percentage: 60 }),
    fakeBilling({ id: "g1", installmentNo: 4, milestone: "技師公會代墊", kind: "guild_advance", percentage: null }),
  ]

  it("沒有排序＝照期別編號；技師公會代墊固定最後", () => {
    const rows = sheetStageRows(billings, { stageExtraRows: 0 })
    const installments = rows.filter((r) => r.kind === "installment" && r.id)
    expect(installments.map((r) => r.id)).toEqual(["b1", "b2", "b3"])
    expect(rows[rows.length - 1].kind).toBe("guild_advance")
  })

  it("moveStageRow：把第 3 期拖到第 1 期的位置", () => {
    const rows = sheetStageRows(billings, { stageExtraRows: 0 })
    const order = moveStageRow(rows, "b3", "b1")
    expect(order.slice(0, 3)).toEqual(["b3", "b1", "b2"])
    const reordered = sheetStageRows(billings, { stageExtraRows: 0, stageOrder: order })
    expect(reordered.slice(0, 3).map((r) => [r.id, r.no])).toEqual([["b3", 1], ["b1", 2], ["b2", 3]])
    // key 不隨位置改變（草稿修改不會跑到別列）
    expect(reordered.slice(0, 3).map(stageRowKey)).toEqual(["b3", "b1", "b2"])
  })

  it("存檔：既有期別依畫面順序重新編號，公會代墊接在最後", () => {
    const ctx = ctxOf({ billings })
    const rows = sheetStageRows(billings, { stageExtraRows: 0 })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageOrder: moveStageRow(rows, "b3", "b1") }))
    expect(plan.errors).toEqual([])
    const byId = new Map((plan.stages.installments ?? []).map((p) => [p.id, p.installmentNo]))
    expect([byId.get("b3"), byId.get("b1"), byId.get("b2"), byId.get("g1")]).toEqual([1, 2, 3, 4])
  })

  it("新增一期拖到中間：新列插在指定位置，後面的既有期別往後順移", () => {
    const ctx = ctxOf({ billings })
    const base = draftOf(ctx, { stageExtraRows: 1 })
    const rows = sheetStageRows(billings, base)
    const newRow = rows.filter((r) => r.kind === "installment" && !r.id).pop()!
    const newKey = stageRowKey(newRow)
    const draft = {
      ...base,
      stageOrder: moveStageRow(rows, newKey, "b2"),
      stageEdits: { [newKey]: { milestone: "詳細設計圖", percentage: "10" } },
    }
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    const items = plan.stages.installments ?? []
    const created = items.find((p) => !p.id)
    const byId = new Map(items.filter((p) => p.id).map((p) => [p.id, p.installmentNo]))
    expect(byId.get("b1")).toBe(1)
    expect(created?.milestone).toBe("詳細設計圖")
    expect(created?.installmentNo).toBe(2)
    expect(byId.get("b2")).toBe(3)
    expect(byId.get("b3")).toBe(4)
    expect(byId.get("g1")).toBe(5)
    // 編號不重複（後端 duplicate_installment_no）
    const nos = items.map((p) => p.installmentNo)
    expect(new Set(nos).size).toBe(nos.length)
  })

  it("順序沒變（拖回原位）不送 PUT", () => {
    const ctx = ctxOf({ billings })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageOrder: ["b1", "b2", "b3"] }))
    expect(plan.stages.installments).toBeNull()
  })

  it("已開票的期別換號要提醒", () => {
    const invoiced = billings.map((b) => (b.id === "b3" ? { ...b, invoiceNo: "AA00000003", invoicedOn: "2026-11-01" } : b))
    const ctx = ctxOf({ billings: invoiced })
    const rows = sheetStageRows(invoiced, { stageExtraRows: 0 })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageOrder: moveStageRow(rows, "b3", "b1") }))
    expect(plan.warnings.join("\n")).toContain("由第 3 期改成第 1 期")
  })
})

describe("訂單改類型：合約書⇄報價單（2026-12-03）", () => {
  const contract = fakeContract({ id: "k1", docType: "contract", amount: 100000 })
  const quotation = fakeContract({ id: "q1", docType: "quotation", title: "報價單", amount: 80000, signedOn: null, isPrimary: false } as Partial<Contract>)

  it("合約書改報價單：沒填理由擋下", () => {
    const ctx = ctxOf({ contracts: [contract] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "quotation" }))
    expect(plan.errors.map((e) => e.message).join()).toContain("要填改類型的理由")
    expect(plan.contract).toBeNull()
  })

  it("合約書改報價單：單一端點建報價單＋作廢合約，並提醒付款階段改以報價單金額試算", async () => {
    const ctx = ctxOf({ contracts: [contract] })
    const draft = draftOf(ctx, { orderDocType: "quotation", orderSwitchReason: "業主尚未用印，先回報價單" })
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    expect(plan.contract).toMatchObject({ kind: "switch", voidId: "k1", from: "contract", to: "quotation", reason: "業主尚未用印，先回報價單" })
    expect(plan.warnings.join()).toContain("改以「報價單金額」為總額依 % 試算")
    // 單一端點（2026-12-11）：後端一個請求建報價單＋作廢合約，主約也可以、失敗會撤銷剛建的報價單。
    const switchToQuotation = vi.fn(async () => { api.calls.push("switch") })
    const api = fakeApi({ switchToQuotation })
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(api.calls[0]).toBe("switch")
    expect(api.calls).not.toContain("quotation-create")
    expect(switchToQuotation).toHaveBeenCalledWith("k1", { reason: "業主尚未用印，先回報價單", amount: (plan.contract as { amount: number | null }).amount })
    expect(res.residual).toMatchObject({ orderDocType: "", orderSwitchReason: "" })
  })

  it("改報價單時簽訂日被系統調整 → 提示「簽訂日已調整為 X 以保持最新」", async () => {
    const ctx = ctxOf({ contracts: [contract] })
    const draft = draftOf(ctx, { orderDocType: "quotation", orderSwitchReason: "業主尚未用印" })
    const plan = applicationSheetPlan(ctx, draft)
    const api = fakeApi({ switchToQuotation: vi.fn(async () => ({ signedOn: "2026-05-01", signedOnAdjusted: true })) })
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(res.notices.join()).toContain("簽訂日已調整為 2026-05-01")
  })

  it("改報價單失敗 → 錯誤定位在「訂單」格（orderDocType），不是銷售金額", async () => {
    const ctx = ctxOf({ contracts: [contract] })
    const draft = draftOf(ctx, { orderDocType: "quotation", orderSwitchReason: "業主尚未用印" })
    const plan = applicationSheetPlan(ctx, draft)
    const api = fakeApi({ switchToQuotation: vi.fn(async () => { throw new Error("[409] other_contracts_remain") }) })
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(res.steps.find((s) => s.section === "contract")).toMatchObject({ status: "failed", field: "orderDocType" })
  })

  it("驗收重現：主約＋另一份有效合約書 → 計畫階段就擋（同後端 other_contracts_remain），不送", () => {
    const main = fakeContract({ id: "k1", docType: "contract", amount: 200000, signedOn: "2026-01-01" })
    const extra = fakeContract({ id: "k2", docType: "contract", isPrimary: false, title: "附約", amount: 50000, signedOn: "2026-06-01" })
    const ctx = ctxOf({ contracts: [main, extra] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "quotation", orderSwitchReason: "業主尚未用印" }))
    expect(plan.contract).toBeNull()
    const err = plan.errors.find((e) => e.field === "orderDocType")
    expect(err?.message).toContain("還有其他有效的合約書")
    expect(err?.message).toMatch(/「(主合約|附約)」/)
  })

  it("報價單改合約書：照原本得標流程建主合約，報價單保留不作廢", async () => {
    const ctx = ctxOf({ contracts: [quotation] })
    const draft = draftOf(ctx, { orderDocType: "contract", amountUntaxed: "120000" })
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    expect(plan.contract).toMatchObject({ kind: "main", created: true })
    const switchToQuotation = vi.fn(async () => {})
    const api = fakeApi({ switchToQuotation })
    await runApplicationSheetSave(plan, draft, api)
    expect(api.calls[0]).toBe("main")
    expect(switchToQuotation).not.toHaveBeenCalled()
  })

  it("已登記貼印花稅的合約不能直接改成報價單", () => {
    const paid = { ...contract, stampDutyPaidOn: "2026-10-05" }
    const ctx = ctxOf({ contracts: [paid] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "quotation", orderSwitchReason: "x" }))
    expect(plan.errors.map((e) => e.message).join()).toContain("已登記貼印花稅")
  })

  it("勾回原本的類型＝沒有變更", () => {
    const ctx = ctxOf({ contracts: [contract] })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { orderDocType: "contract" }))
    expect(plan.contract).toBeNull()
    expect(plan.errors).toEqual([])
  })
})

describe("指定理由：% 沒填只填金額不必填（2026-12-03）", () => {
  it("空白列只填名稱與金額 → 不擋存，自動記「依金額直接指定」", () => {
    const ctx = ctxOf({ billings: [], contracts: [] })
    const rows = sheetStageRows([], { stageExtraRows: 0 })
    const key = stageRowKey(rows[0])
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { [key]: { milestone: "避雷針技師簽證", amount: "15000" } } }))
    expect(plan.errors).toEqual([])
    const created = (plan.stages.installments ?? []).find((p) => !p.id)
    expect(created).toMatchObject({ overrideAmount: 15000, overrideReason: "依金額直接指定（未填 %）" })
  })
})

describe("只有報價單、各期只有 %：登記入帳（2026-12-10 業主回報存不了；2026-12-11 改成依報價單 × % 試算）", () => {
  // 假資料：報價單 159,000；第 1 期 20%、第 2 期 80%，都已開票、舊資料試算金額是空的。
  const quotation = fakeContract({ id: "q1", docType: "quotation", isPrimary: false, amount: 159000, title: "報價單" })
  const billings = [
    fakeBilling({ id: "b1", installmentNo: 1, milestone: "預付款", percentage: 20, calculatedAmount: null, effectiveAmount: null, invoiceNo: "ZZ00000001", invoicedOn: "2026-06-17" }),
    fakeBilling({ id: "b2", installmentNo: 2, milestone: "簽證完成", percentage: 80, calculatedAmount: null, effectiveAmount: null, invoiceNo: "ZZ00000002", invoicedOn: "2026-07-17" }),
  ]
  const ctx = ctxOf({ billings, contracts: [quotation], money: fakeMoney({ amountUntaxed: 159000, amountSource: "quotation" }) })
  const receipts = { b1: { receivedOn: "2026-07-10" }, b2: { receivedOn: "2026-08-10" } }

  it("截圖情境：沒勾合約書、第 2 期填入帳日期 → 不擋存、入帳照送；分母＝報價單 159,000，第 2 期＝127,200", async () => {
    const draft = draftOf(ctx, { stageEdits: { b2: { receivedOn: "2026-08-10" } } })
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    expect(stageContractTotal(ctx.money, ctx.contracts, draft)).toBe(159000)
    expect(amountFromPct(80, 159000)).toBe(127200)
    expect(plan.stages.receipts.map((r) => r.key)).toEqual(["b2"])
    // 後端入帳會先重算（第 2 期已開票、空 → 127,200 要確認），申請單的入帳走確認視窗後重送。
    const receiveBilling = vi.fn(async () => { api.calls.push("receive") })
    const api = fakeApi({ receiveBilling })
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(receiveBilling).toHaveBeenCalledWith("b2", "2026-08-10")
    expect(res.steps.every((st) => st.status === "ok")).toBe(true)
  })

  it("最新報價單沒金額：維持原本的提示（算不出金額、不能登記入帳）", () => {
    const noAmount = ctxOf({ billings, contracts: [{ ...quotation, amount: null }], money: fakeMoney({ amountUntaxed: null, amountSource: null }) })
    const plan = applicationSheetPlan(noAmount, draftOf(noAmount, { stageEdits: receipts }))
    const msgs = plan.errors.filter((e) => e.field === "stage:b1:receivedOn").map((e) => e.message)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatch(/算不出金額、不能登記入帳/)
    expect(msgs[0]).not.toMatch(/要先有金額或百分比/)
  })

  it("沒勾合約書、在金額格填 31,800（＝報價單 × 20%）：金額為主換回 %，可以存、入帳照送", () => {
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { receivedOn: "2026-07-10", amount: "31800" } } }))
    expect(plan.errors).toEqual([])
    expect(plan.stages.receipts.map((r) => r.key)).toEqual(["b1"])
  })

  it("勾合約書（銷售金額 159,000 成為合約金額）同時填入帳日：% 不被清掉、不擋存、不誤報合計差額", () => {
    const draft = draftOf(ctx, { orderDocType: "contract", stageEdits: receipts })
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    for (const i of plan.stages.installments ?? []) expect([20, 80]).toContain(i.percentage)
    expect(plan.stages.receipts.map((r) => r.key)).toEqual(["b1", "b2"])
    expect(plan.warnings.join("")).not.toMatch(/差 159,000/)
  })

  it("勾合約書＋入帳日整份存檔：先建合約、再登記兩期入帳；期程 % 不變", async () => {
    const draft = draftOf(ctx, { orderDocType: "contract", stageEdits: receipts })
    const plan = applicationSheetPlan(ctx, draft)
    const fresh = [
      { ...billings[0], calculatedAmount: 31800, effectiveAmount: 31800 },
      { ...billings[1], calculatedAmount: 127200, effectiveAmount: 127200 },
    ]
    const api = fakeApi({ fetchBillings: vi.fn(async () => fresh) })
    const res = await runApplicationSheetSave(plan, draft, api, ctx)
    expect(api.calls.filter((c) => c !== "billings")).toEqual(["main", "receive:b1", "receive:b2"])
    for (const [inst] of (api.saveBillingSchedule as ReturnType<typeof vi.fn>).mock.calls) {
      for (const i of inst as InstallmentInputExt[]) expect([20, 80]).toContain(i.percentage)
    }
    expect(res.steps.every((st) => st.status === "ok")).toBe(true)
  })
})

describe("部分存檔：失敗步驟帶畫面欄位（2026-12-10）", () => {
  it("入帳失敗／未送出的步驟帶 stage:key:receivedOn；銷售金額失敗帶 amountUntaxed", async () => {
    const ctx = ctxOf({ billings: [fakeBilling({})], contracts: [fakeContract({})], money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }) })
    const draft = draftOf(ctx, { stageEdits: { b1: { receivedOn: "2026-10-28" } } })
    const api = fakeApi({ receiveBilling: vi.fn(async () => { throw new Error("[400] amount_unknown") }) })
    const res = await runApplicationSheetSave(applicationSheetPlan(ctx, draft), draft, api)
    expect(res.steps.find((st) => st.section === "receipt")).toMatchObject({ status: "failed", field: "stage:b1:receivedOn" })

    const withTotal = draftOf(ctx, { amountUntaxed: "120000", stageEdits: { b1: { receivedOn: "2026-10-28" } } })
    const api2 = fakeApi({ upsertMainContract: vi.fn(async () => { throw new Error("[500] boom") }) })
    const res2 = await runApplicationSheetSave(applicationSheetPlan(ctx, withTotal), withTotal, api2)
    expect(res2.steps.find((st) => st.section === "contract")).toMatchObject({ status: "failed", field: "amountUntaxed" })
    expect(res2.steps.find((st) => st.section === "receipt")).toMatchObject({ status: "skipped", field: "stage:b1:receivedOn" })
  })
})

describe("編輯頁預計日（2026-12-10）", () => {
  it("改預計日送 plannedOn；格式錯擋下；只清名稱等欄位時舊預計日不妨礙整列移除", () => {
    const ctx = ctxOf({ billings: [fakeBilling({}), fakeBilling({ id: "b2", installmentNo: 2, percentage: 70, milestone: "完工款" })], contracts: [fakeContract({})], money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }) })
    const plan = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { plannedOn: "2026-12-31" } } }))
    expect(plan.errors).toEqual([])
    expect(plan.stages.installments?.find((i) => i.id === "b1")).toMatchObject({ plannedOn: "2026-12-31", percentage: 30 })
    const bad = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { plannedOn: "12/31" } } }))
    expect(bad.errors[0]).toMatchObject({ field: "stage:b1:plannedOn" })
    const same = applicationSheetPlan(ctx, draftOf(ctx, { stageEdits: { b1: { plannedOn: "2026-11-01" } } }))
    expect(same.stages.installments).toBeNull()
  })
})


describe("驗收修正（2026-12-10 第二輪）", () => {
  // 假資料：報價單 159,000；三期 33.333／33.333／33.334%，後端算不出金額（沒有合約）。
  const quotation = fakeContract({ id: "q1", docType: "quotation", isPrimary: false, amount: 159000, title: "報價單" })
  const thirds = [
    fakeBilling({ id: "t1", installmentNo: 1, milestone: "一", percentage: 33.333, calculatedAmount: null, effectiveAmount: null }),
    fakeBilling({ id: "t2", installmentNo: 2, milestone: "二", percentage: 33.333, calculatedAmount: null, effectiveAmount: null }),
    fakeBilling({ id: "t3", installmentNo: 3, milestone: "三", percentage: 33.334, calculatedAmount: null, effectiveAmount: null }),
  ]
  const qctx = ctxOf({ billings: thirds, contracts: [quotation], money: fakeMoney({ amountUntaxed: 159000, amountSource: "quotation" }) })

  it("勾合約書、後端金額是空的：沿用已存 %（不反算成多位小數）", () => {
    const plan = applicationSheetPlan(qctx, draftOf(qctx, { orderDocType: "contract", stageEdits: { t1: { receivedOn: "2026-07-10" } } }))
    expect(plan.errors).toEqual([])
    for (const i of plan.stages.installments ?? []) expect([33.333, 33.334]).toContain(i.percentage)
  })

  it("報價單改勾合約書、尾差會被某一列吸收：存前黃字講清楚哪一列由多少變多少", () => {
    // 52,999 + 52,999 + 53,001 = 158,999 → 尾差 +1 由第 3 列吸收（同後端 computeInstallments）。
    const plan = applicationSheetPlan(qctx, draftOf(qctx, { orderDocType: "contract" }))
    expect(plan.errors).toEqual([])
    const w = plan.warnings.find((m) => m.includes("尾差"))
    expect(w).toMatch(/第 3 列 53,001 → 53,002/)
  })

  it("新增列的入帳失敗：欄位指向存後的期別 id（紅框、「前往該格」找得到）", async () => {
    const ctx = ctxOf({ billings: [fakeBilling({})], contracts: [fakeContract({})], money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }) })
    const rows = sheetStageRows(ctx.billings, { stageExtraRows: 1 })
    const blank = rows.find((r) => !r.exists && r.kind === "installment")!
    const key = stageRowKey(blank)
    const draft = draftOf(ctx, { stageExtraRows: 1, stageEdits: { [key]: { milestone: "完工款", amount: "70000", receivedOn: "2026-10-28" } } })
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    const api = fakeApi({
      saveBillingSchedule: vi.fn(async (inst: InstallmentInputExt[]) => ({ installments: inst.map((i) => ({ id: i.id ?? "nb-1", installmentNo: i.installmentNo })) })),
      receiveBilling: vi.fn(async () => { throw new Error("[400] amount_unknown") }),
    })
    const res = await runApplicationSheetSave(plan, draft, api)
    expect(res.steps.find((st) => st.section === "receipt")).toMatchObject({ status: "failed", field: "stage:nb-1:receivedOn" })
  })
})

describe("存後金額預警＝後端 computeInstallments（2026-12-10 第三輪驗收 S3／S7／S9b／S10／S11）", () => {
  /** 後端實際結果：拿這次要送的期程（沒送就用已存期程）跑 computeInstallments。回 期別編號 → 有效金額。 */
  function backendAfter(ctx: SheetSaveContext, plan: ReturnType<typeof applicationSheetPlan>, total: number): Map<number, number | null> {
    const byId = new Map(ctx.billings.map((b) => [b.id, b]))
    const inst = plan.stages.installments ?? ctx.billings.map((b) => ({ id: b.id, installmentNo: b.installmentNo, kind: b.kind, percentage: b.percentage, overrideAmount: b.overrideAmount }) as InstallmentInputExt)
    const rows = inst
      .filter((i) => (i.kind ?? (i.id ? byId.get(i.id)?.kind : undefined) ?? "installment") !== "guild_advance")
      .map((i) => {
        const saved = i.id ? byId.get(i.id) : undefined
        return { installmentNo: i.installmentNo, percentage: i.percentage ?? null, overrideAmount: i.overrideAmount ?? null, billed: !!saved?.billedOn, billedAmount: saved?.billedAmount ?? null }
      })
    return new Map(computeInstallments(rows, total).rows.map((r) => [r.installmentNo, r.effectiveAmount]))
  }
  /** 預警的每一列都要等於後端結果；沒列出的列＝後端金額＝畫面金額。 */
  function crossCheck(ctx: SheetSaveContext, draft: ApplicationSheetDraft, total: number) {
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    const res = stageAmountChanges(ctx, draft, plan.stages)
    const backend = backendAfter(ctx, plan, total)
    const noOf = (key: string) =>
      plan.stages.created.find((c) => c.key === key)?.installmentNo ??
      plan.stages.installments?.find((i) => i.id === key)?.installmentNo ??
      ctx.billings.find((b) => b.id === key)!.installmentNo
    for (const c of res.changes) expect(backend.get(noOf(c.key))).toBe(c.to)
    return { plan, res, warning: plan.warnings.find((m) => m.includes("尾差")) ?? "" }
  }
  const money100k = fakeMoney({ amountUntaxed: 100000, amountSource: "contract" })

  it("S3：人工指定列在最後、沒動它，只改其他期 → 差額不補到第 2 列，警示差 5,000", () => {
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "b1", installmentNo: 1, percentage: 25, calculatedAmount: 25000, effectiveAmount: 25000 }),
        fakeBilling({ id: "b2", installmentNo: 2, percentage: 30, calculatedAmount: 30000, effectiveAmount: 30000 }),
        fakeBilling({ id: "b3", installmentNo: 3, percentage: null, calculatedAmount: null, overrideAmount: 45000, overrideReason: "議價", effectiveAmount: 45000 }),
      ],
      contracts: [fakeContract({})],
      money: money100k,
    })
    const { res, warning } = crossCheck(ctx, draftOf(ctx, { stageEdits: { b1: { amount: "20000" } } }), 100000)
    expect(res.changes.map((c) => [c.label, c.from, c.to])).toEqual([])
    expect(res.unallocated).toBe(5000)
    expect(warning).toBe("")
  })

  it("S7：報價單改勾合約書、最後一列人工指定 → 第 2 列 52,999 → 53,001", () => {
    const quotation = fakeContract({ id: "q1", docType: "quotation", isPrimary: false, amount: 159000, title: "報價單" })
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "t1", installmentNo: 1, percentage: 33.333, calculatedAmount: null, effectiveAmount: null }),
        fakeBilling({ id: "t2", installmentNo: 2, percentage: 33.333, calculatedAmount: null, effectiveAmount: null }),
        fakeBilling({ id: "t3", installmentNo: 3, percentage: null, calculatedAmount: null, overrideAmount: 53000, overrideReason: "議價", effectiveAmount: 53000 }),
      ],
      contracts: [quotation],
      money: fakeMoney({ amountUntaxed: 159000, amountSource: "quotation" }),
    })
    const { res, warning } = crossCheck(ctx, draftOf(ctx, { orderDocType: "contract" }), 159000)
    expect(res.changes.map((c) => [c.label, c.from, c.to])).toEqual([["第 2 列", 52999, 53001]])
    expect(warning).toMatch(/第 2 列 52,999 → 53,001/)
  })

  it("S9b：未稅 10 萬→20 萬、已入帳未請款的列不在最後 → 該列依 % 重算，與後端一致", () => {
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "b1", installmentNo: 1, percentage: 30, receivedOn: "2026-10-01", calculatedAmount: 30000, effectiveAmount: 30000 }),
        fakeBilling({ id: "b2", installmentNo: 2, percentage: 70, calculatedAmount: 70000, effectiveAmount: 70000 }),
      ],
      contracts: [fakeContract({})],
      money: money100k,
    })
    const { res } = crossCheck(ctx, draftOf(ctx, { amountUntaxed: "200000" }), 200000)
    expect(res.changes.find((c) => c.key === "b1")).toMatchObject({ from: 30000, to: 60000 })
    expect(res.unallocated).toBe(70000)
  })

  it("S10：最後一列整列清空（存檔移除）→ 前一列金額不變，警示還有 40,000 沒排進任何一期", () => {
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "b1", installmentNo: 1, percentage: 30, calculatedAmount: 30000, effectiveAmount: 30000 }),
        fakeBilling({ id: "b2", installmentNo: 2, percentage: 30, calculatedAmount: 30000, effectiveAmount: 30000 }),
        fakeBilling({ id: "b3", installmentNo: 3, milestone: "尾款", percentage: 40, calculatedAmount: 40000, effectiveAmount: 40000 }),
      ],
      contracts: [fakeContract({})],
      money: money100k,
    })
    const { plan, res, warning } = crossCheck(ctx, draftOf(ctx, { stageEdits: { b3: { milestone: "", percentage: "", amount: "" } } }), 100000)
    expect(plan.stages.removed.map((r) => r.key)).toEqual(["b3"])
    expect(res.changes.map((c) => [c.label, c.from, c.to])).toEqual([])
    expect(res.unallocated).toBe(40000)
    expect(warning).toBe("")
  })

  it("S11：沒進金額模式、只新增一列 → 尾差從原本的列移到新列，存前就預警", () => {
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "b1", installmentNo: 1, percentage: 33.333, calculatedAmount: 33333, effectiveAmount: 33333 }),
        fakeBilling({ id: "b2", installmentNo: 2, percentage: 66.666, calculatedAmount: 66667, residueApplied: 1, effectiveAmount: 66667 }),
      ],
      contracts: [fakeContract({})],
      money: money100k,
    })
    const rows = sheetStageRows(ctx.billings, { stageExtraRows: 1 })
    const key = stageRowKey(rows.find((r) => !r.exists && r.kind === "installment")!)
    const { res, warning } = crossCheck(ctx, draftOf(ctx, { stageExtraRows: 1, stageEdits: { [key]: { milestone: "保固" } } }), 100000)
    expect(res.changes.map((c) => [c.label, c.from, c.to])).toEqual([["第 2 列", 66667, 66666], ["第 3 列", null, 1]])
    expect(warning).toMatch(/第 2 列 66,667 → 66,666/)
  })
})

describe("有追加減帳時存後金額預警的分母＝存後主約＋追加減（2026-12-11）", () => {
  // 口徑：申請單「銷售金額（未稅）」＝合約總額（主約＋追加減，同後端 summarizeContracts／billing-store contractTotal）；
  // 存檔時主約寫回「輸入值 − 追加減」→ 存後分母＝輸入值。這裡用「存後主約＋追加減」獨立算後端分母，再跟 computeInstallments 比。
  function check(ctx: SheetSaveContext, draft: ApplicationSheetDraft) {
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    const step = plan.contract as { kind: string; amount: number } | null
    const co = changeOrderTotal(ctx.contracts)
    const backendTotal = step?.kind === "main" ? step.amount + co : ctx.money!.amountUntaxed!
    const byId = new Map(ctx.billings.map((b) => [b.id, b]))
    const inst = plan.stages.installments ?? ctx.billings.map((b) => ({ id: b.id, installmentNo: b.installmentNo, kind: b.kind, percentage: b.percentage, overrideAmount: b.overrideAmount }) as InstallmentInputExt)
    const backend = new Map(
      computeInstallments(
        inst.filter((i) => (i.kind ?? "installment") !== "guild_advance").map((i) => {
          const saved = i.id ? byId.get(i.id) : undefined
          return { installmentNo: i.installmentNo, percentage: i.percentage ?? null, overrideAmount: i.overrideAmount ?? null, billed: !!saved?.billedOn, billedAmount: saved?.billedAmount ?? null }
        }),
        backendTotal,
      ).rows.map((r) => [r.installmentNo, r.effectiveAmount]),
    )
    const res = stageAmountChanges(ctx, draft, plan.stages)
    const noOf = (key: string) => inst.find((i) => i.id === key)?.installmentNo ?? ctx.billings.find((b) => b.id === key)!.installmentNo
    for (const c of res.changes) expect(backend.get(noOf(c.key))).toBe(c.to)
    // 沒列出的列：後端金額＝畫面金額。
    for (const r of sheetStageRows(ctx.billings, draft)) {
      if (!r.id || r.kind !== "installment" || res.changes.some((c) => c.key === r.id)) continue
      const e = draft.stageEdits[r.id]
      const screen = e?.amount !== undefined ? Number(e.amount) : (r.amount ?? Math.round((backendTotal * (r.percentage ?? 0)) / 100))
      expect(backend.get(noOf(r.id))).toBe(screen)
    }
    return { plan, res, backendTotal }
  }
  const main = fakeContract({ id: "k1", amount: 80000 })
  const co = (amount: number) => fakeContract({ id: "co1", docType: "change_order", isPrimary: false, amount, title: "追加減" })

  it("有追加 2 萬、未稅 10 萬 → 15 萬：主約寫回 13 萬，存後分母 15 萬，預警金額與後端一致", () => {
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "b1", installmentNo: 1, percentage: 30, calculatedAmount: 30000, effectiveAmount: 30000 }),
        fakeBilling({ id: "b2", installmentNo: 2, percentage: 70, calculatedAmount: 70000, effectiveAmount: 70000 }),
      ],
      contracts: [main, co(20000)],
      money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }),
    })
    const { plan, res, backendTotal } = check(ctx, draftOf(ctx, { amountUntaxed: "150000", stageEdits: { b1: { amount: "50000" } } }))
    expect(plan.contract).toMatchObject({ kind: "main", amount: 130000 })
    expect(backendTotal).toBe(150000)
    expect(res.changes.map((c) => [c.key, c.from, c.to])).toEqual([])
    expect(res.unallocated).toBe(30000)
  })

  it("只有報價單＋追加 1 萬、勾合約書填 16.9 萬：主約 15.9 萬，存後分母 16.9 萬", () => {
    const quotation = fakeContract({ id: "q1", docType: "quotation", isPrimary: false, amount: 159000, title: "報價單" })
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "t1", installmentNo: 1, percentage: 33.333, calculatedAmount: 3333, effectiveAmount: 3333 }),
        fakeBilling({ id: "t2", installmentNo: 2, percentage: 33.333, calculatedAmount: 3333, effectiveAmount: 3333 }),
        fakeBilling({ id: "t3", installmentNo: 3, percentage: 33.334, calculatedAmount: 3334, effectiveAmount: 3334 }),
      ],
      contracts: [quotation, co(10000)],
      // 後端：有追加減就有合約總額（summarizeContracts hasContract），分母＝追加減 1 萬。
      money: fakeMoney({ amountUntaxed: 10000, amountSource: "contract" }),
    })
    const { plan, backendTotal, res } = check(ctx, draftOf(ctx, { orderDocType: "contract", amountUntaxed: "169000" }))
    expect(plan.contract).toMatchObject({ kind: "main", amount: 159000, created: true })
    expect(backendTotal).toBe(169000)
    expect(res.unallocated).toBe(159000)
  })

  it("追減 3 萬讓總額變小（主約 10 萬 − 3 萬＝7 萬）：改第 1 期金額，差額 1,000 不補到第 2 期", () => {
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "b1", installmentNo: 1, percentage: 30, calculatedAmount: 21000, effectiveAmount: 21000 }),
        fakeBilling({ id: "b2", installmentNo: 2, percentage: 70, calculatedAmount: 49000, effectiveAmount: 49000 }),
      ],
      contracts: [fakeContract({ id: "k1", amount: 100000 }), co(-30000)],
      money: fakeMoney({ amountUntaxed: 70000, amountSource: "contract" }),
    })
    const { plan, res, backendTotal } = check(ctx, draftOf(ctx, { stageEdits: { b1: { amount: "20000" } } }))
    expect(plan.contract).toBeNull()
    expect(backendTotal).toBe(70000)
    expect(res.changes.map((c) => [c.key, c.from, c.to])).toEqual([])
    expect(res.unallocated).toBe(1000)
    // 追減後未稅再改小：主約寫回＝輸入值 − 追加減（−3 萬）。
    const smaller = check(ctx, draftOf(ctx, { amountUntaxed: "60000" }))
    expect(smaller.plan.contract).toMatchObject({ kind: "main", amount: 90000 })
    expect(smaller.backendTotal).toBe(60000)
  })
})

describe("沒有主約、只有報價單＋追加減：分母＝最新報價單＋追加減（2026-12-11 業主）", () => {
  /** 把這次的訂單步驟套到合約清單上（模擬存後 DB），交給後端 summarizeContracts 算存後分母。 */
  function contractsAfter(ctx: SheetSaveContext, plan: ReturnType<typeof applicationSheetPlan>): Contract[] {
    let list = [...ctx.contracts]
    const step = plan.contract
    if (!step) return list
    if (step.kind === "main") {
      const primary = list.find((c) => c.docType === "contract" && c.isPrimary)
      list = primary ? list.map((c) => (c === primary ? { ...c, amount: step.amount } : c)) : [...list, fakeContract({ id: "new-main", docType: "contract", isPrimary: true, amount: step.amount, createdAt: "2026-12-31T00:00:00Z" })]
    } else if (step.kind === "quotation-update") list = list.map((c) => (c.id === step.id ? { ...c, amount: step.amount } : c))
    // 跟真實 API 一樣：申請單建報價單（POST /projects/:id/contracts）不帶簽訂日；
    // 合約書改報價單（POST /contracts/:id/switch-to-quotation）簽訂日＝switchQuotationSignedOn（後端同一個函式）。
    else if (step.kind === "quotation-create") list = [...list, fakeContract({ id: "new-q", docType: "quotation", isPrimary: false, amount: step.amount, signedOn: null, createdAt: "2026-12-31T00:00:00Z" })]
    else if (step.kind === "switch") {
      const voided = list.find((c) => c.id === step.voidId)!
      const signedOn = switchQuotationSignedOn(voided.signedOn ?? null, list.filter((c) => c.docType === "quotation").map((c) => c.signedOn ?? null), "2026-12-11")
      list = [...list.filter((c) => c.id !== step.voidId), fakeContract({ id: "new-q", docType: "quotation", isPrimary: false, amount: step.amount, signedOn, createdAt: "2026-12-31T00:00:00Z" })]
    }
    return list
  }
  function backendTotalOf(list: Contract[]): number | null {
    return summarizeContracts(
      list.map((c) => ({ id: c.id, doc_type: c.docType, our_role: c.ourRole, amount: c.amount, is_primary: !!c.isPrimary, signed_on: c.signedOn ?? null, created_at: c.createdAt ?? "" })),
    ).total
  }
  /** 前端分母＝存後後端分母；預警列出的每一列＝computeInstallments；沒列出的列後端金額＝畫面金額。 */
  function check(ctx: SheetSaveContext, draft: ApplicationSheetDraft) {
    const plan = applicationSheetPlan(ctx, draft)
    expect(plan.errors).toEqual([])
    const after = contractsAfter(ctx, plan)
    const backendTotal = backendTotalOf(after)
    expect(stageContractTotal(ctx.money, ctx.contracts, draft)).toBe(backendTotal)
    const res = stageAmountChanges(ctx, draft, plan.stages)
    if (backendTotal === null) {
      expect(res).toEqual({ changes: [], unallocated: null })
      return { plan, res, backendTotal, after }
    }
    const byId = new Map(ctx.billings.map((b) => [b.id, b]))
    const inst = plan.stages.installments ?? ctx.billings.map((b) => ({ id: b.id, installmentNo: b.installmentNo, kind: b.kind, percentage: b.percentage, overrideAmount: b.overrideAmount }) as InstallmentInputExt)
    const backend = new Map(
      computeInstallments(
        inst.filter((i) => (i.kind ?? "installment") !== "guild_advance").map((i) => {
          const saved = i.id ? byId.get(i.id) : undefined
          return { installmentNo: i.installmentNo, percentage: i.percentage ?? null, overrideAmount: i.overrideAmount ?? null, billed: !!saved?.billedOn, billedAmount: saved?.billedAmount ?? null }
        }),
        backendTotal,
      ).rows.map((r) => [r.installmentNo, r.effectiveAmount]),
    )
    const noOf = (key: string) => inst.find((i) => i.id === key)?.installmentNo ?? ctx.billings.find((b) => b.id === key)!.installmentNo
    for (const c of res.changes) expect(backend.get(noOf(c.key))).toBe(c.to)
    for (const r of sheetStageRows(ctx.billings, draft)) {
      if (!r.id || r.kind !== "installment" || res.changes.some((c) => c.key === r.id)) continue
      const e = draft.stageEdits[r.id]
      const screen = e?.amount !== undefined ? Number(e.amount) : (r.amount ?? Math.round((backendTotal * (r.percentage ?? 0)) / 100))
      expect(backend.get(noOf(r.id))).toBe(screen)
    }
    return { plan, res, backendTotal, after }
  }
  const quotation = fakeContract({ id: "q1", docType: "quotation", isPrimary: false, amount: 159000, title: "報價單", createdAt: "2026-06-01T00:00:00Z" })
  const oldQuotation = fakeContract({ id: "q0", docType: "quotation", isPrimary: false, amount: 999000, title: "舊報價單", createdAt: "2026-01-01T00:00:00Z" })
  const co = fakeContract({ id: "co1", docType: "change_order", isPrimary: false, amount: 10000, title: "追加", createdAt: "2026-07-01T00:00:00Z" })
  // 後端新口徑：money.amountUntaxed＝最新報價單 15.9 萬＋追加 1 萬＝16.9 萬，來源 contract（有合約總額）。
  const qcoMoney = fakeMoney({ amountUntaxed: 169000, amountSource: "contract" })
  const qcoBillings = [
    fakeBilling({ id: "b1", installmentNo: 1, percentage: 30, calculatedAmount: 50700, effectiveAmount: 50700 }),
    fakeBilling({ id: "b2", installmentNo: 2, percentage: 70, calculatedAmount: 118300, effectiveAmount: 118300 }),
  ]

  it("後端 summarizeContracts：報價單＋追加減＝最新報價單＋追加減；只有報價單＝最新報價單；有主約＝主約＋追加減", () => {
    expect(backendTotalOf([oldQuotation, quotation, co])).toBe(169000)
    expect(backendTotalOf([quotation])).toBe(159000)
    expect(backendTotalOf([{ ...quotation, amount: null }])).toBeNull()
    expect(backendTotalOf([quotation, co, fakeContract({ id: "k1", amount: 80000 })])).toBe(90000)
  })

  it("報價單＋追加減、只改第 1 期金額：分母 16.9 萬、第 2 期不變並回報多出 9,300", () => {
    const ctx = ctxOf({ billings: qcoBillings, contracts: [oldQuotation, quotation, co], money: qcoMoney })
    const { res, backendTotal } = check(ctx, draftOf(ctx, { stageEdits: { b1: { amount: "60000" } } }))
    expect(backendTotal).toBe(169000)
    expect(res.changes.map((c) => [c.key, c.from, c.to])).toEqual([])
    expect(res.unallocated).toBe(-9300)
  })

  it("報價單＋追加減、改銷售金額 17.9 萬：寫回報價單 16.9 萬（不建主約），分母 17.9 萬", () => {
    const ctx = ctxOf({ billings: qcoBillings, contracts: [oldQuotation, quotation, co], money: qcoMoney })
    const { plan, backendTotal } = check(ctx, draftOf(ctx, { amountUntaxed: "179000" }))
    expect(plan.contract).toEqual({ kind: "quotation-update", id: "q1", amount: 169000 })
    expect(backendTotal).toBe(179000)
  })

  it("報價單＋追加減、勾合約書填 20 萬：主約 19 萬，分母 20 萬", () => {
    const ctx = ctxOf({ billings: qcoBillings, contracts: [oldQuotation, quotation, co], money: qcoMoney })
    const { plan, backendTotal } = check(ctx, draftOf(ctx, { orderDocType: "contract", amountUntaxed: "200000" }))
    expect(plan.contract).toMatchObject({ kind: "main", amount: 190000, created: true })
    expect(backendTotal).toBe(200000)
  })

  it("有主約（行為不變）：主約 8 萬＋追加 2 萬＝10 萬，改第 1 期金額", () => {
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "b1", installmentNo: 1, percentage: 30, calculatedAmount: 30000, effectiveAmount: 30000 }),
        fakeBilling({ id: "b2", installmentNo: 2, percentage: 70, calculatedAmount: 70000, effectiveAmount: 70000 }),
      ],
      contracts: [quotation, fakeContract({ id: "k1", amount: 80000 }), fakeContract({ id: "co2", docType: "change_order", isPrimary: false, amount: 20000 })],
      money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }),
    })
    const { backendTotal, res } = check(ctx, draftOf(ctx, { stageEdits: { b1: { amount: "40000" } } }))
    expect(backendTotal).toBe(100000)
    expect(res.changes.map((c) => [c.key, c.to])).toEqual([])
    expect(res.unallocated).toBe(-10000)
  })

  it("只有報價單（2026-12-11）：分母＝報價單，改銷售金額 16 萬 → 寫回報價單、前端預測＝後端", () => {
    const ctx = ctxOf({
      billings: [fakeBilling({ id: "b1", installmentNo: 1, percentage: 30, calculatedAmount: null, effectiveAmount: null })],
      contracts: [quotation],
      money: fakeMoney({ amountUntaxed: 159000, amountSource: "quotation" }),
    })
    const { backendTotal, plan, res } = check(ctx, draftOf(ctx, { amountUntaxed: "160000" }))
    expect(backendTotal).toBe(160000)
    expect(plan.contract).toEqual({ kind: "quotation-update", id: "q1", amount: 160000 })
    expect(res.changes.map((c) => [c.key, c.to])).toEqual([])
    expect(res.unallocated).toBe(112000)
  })

  it("有主約＋追加減改成報價單：報價單寫「銷售金額 − 追加減」，存後分母仍＝銷售金額", () => {
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "b1", installmentNo: 1, percentage: 30, calculatedAmount: 30000, effectiveAmount: 30000 }),
        fakeBilling({ id: "b2", installmentNo: 2, percentage: 70, calculatedAmount: 70000, effectiveAmount: 70000 }),
      ],
      contracts: [fakeContract({ id: "k1", amount: 80000 }), fakeContract({ id: "co2", docType: "change_order", isPrimary: false, amount: 20000 })],
      money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }),
    })
    const { plan, backendTotal } = check(ctx, draftOf(ctx, { orderDocType: "quotation", orderSwitchReason: "改回報價" }))
    expect(plan.contract).toMatchObject({ kind: "switch", amount: 80000 })
    expect(backendTotal).toBe(100000)
    expect(plan.warnings.join()).toContain("報價單＋追加減")
  })

  it("驗收重現：舊報價單 10 萬（有簽訂日）＋非主約合約 18 萬＋追加 2 萬 → 改報價單：新報價單是最新，前端分母＝後端 20 萬", () => {
    const ctx = ctxOf({
      billings: [
        fakeBilling({ id: "b1", installmentNo: 1, percentage: 50, calculatedAmount: 100000, effectiveAmount: 100000 }),
        fakeBilling({ id: "b2", installmentNo: 2, percentage: 50, calculatedAmount: 100000, effectiveAmount: 100000 }),
      ],
      contracts: [
        fakeContract({ id: "q-old", docType: "quotation", isPrimary: false, amount: 100000, signedOn: "2026-05-01", createdAt: "2026-05-01T00:00:00Z" }),
        fakeContract({ id: "k9", docType: "contract", isPrimary: false, amount: 180000, signedOn: "2026-03-01" }),
        fakeContract({ id: "co9", docType: "change_order", isPrimary: false, amount: 20000 }),
      ],
      money: fakeMoney({ amountUntaxed: 200000, amountSource: "contract" }),
    })
    const { plan, backendTotal, res } = check(ctx, draftOf(ctx, { orderDocType: "quotation", orderSwitchReason: "業主尚未用印" }))
    expect(plan.contract).toMatchObject({ kind: "switch", voidId: "k9", amount: 180000 })
    expect(backendTotal).toBe(200000)
    expect(res.changes).toEqual([])
  })

  it("有主約、沒有追加減改成報價單：存後分母＝新報價單金額（2026-12-11）", () => {
    const ctx = ctxOf({
      billings: [fakeBilling({ id: "b1", installmentNo: 1, percentage: 100, calculatedAmount: 100000, effectiveAmount: 100000 })],
      contracts: [fakeContract({ id: "k1", amount: 100000 })],
      money: fakeMoney({ amountUntaxed: 100000, amountSource: "contract" }),
    })
    const { backendTotal } = check(ctx, draftOf(ctx, { orderDocType: "quotation", orderSwitchReason: "改回報價" }))
    expect(backendTotal).toBe(100000)
  })
})

describe("合約卡新增報價單沒填簽訂日的提示（2026-12-11）", () => {
  const signedQ = fakeContract({ id: "q1", docType: "quotation", isPrimary: false, title: "報價單甲", amount: 100000, signedOn: "2026-05-01" })
  it("已有一張有簽訂日的報價單、沒有合約書 → 提示不會成為最新、金額仍以那張計", () => {
    const hint = quotationNotLatestHint([signedQ], "quotation", "")
    expect(hint).toContain("不會被當成最新報價單")
    expect(hint).toContain("報價單甲")
    expect(hint).toContain("100,000")
  })
  it("填了比現有最新報價單還早的簽訂日 → 也提示", () => {
    const hint = quotationNotLatestHint([signedQ], "quotation", "2026-04-30")
    expect(hint).toContain("簽訂日 2026-04-30 早於現有最新報價單，這張不會被當成最新")
    expect(hint).toContain("2026-05-01")
  })
  it("填了不早於最新報價單的簽訂日、不是報價單、已有合約書、或現有報價單都沒簽訂日 → 不提示", () => {
    expect(quotationNotLatestHint([signedQ], "quotation", "2026-06-01")).toBeNull()
    expect(quotationNotLatestHint([signedQ], "quotation", "2026-05-01")).toBeNull()
    expect(quotationNotLatestHint([signedQ], "change_order", "")).toBeNull()
    expect(quotationNotLatestHint([signedQ, fakeContract({ id: "k1" })], "quotation", "")).toBeNull()
    expect(quotationNotLatestHint([{ ...signedQ, signedOn: null }], "quotation", "")).toBeNull()
  })
})
