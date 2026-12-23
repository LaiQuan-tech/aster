import { describe, expect, it } from "vitest"
import {
  APPLICATION_SHEET_COLUMNS,
  APPLICATION_SHEET_COLUMN_COUNT,
  APPLICATION_SHEET_TOP_ROWS,
  APPLICATION_STAGE_SPANS,
  APPLICATION_SUBCONTRACT_HEADERS,
  applicationSheetDraftOf,
  applicationSheetDirtyCount,
  applicationSheetErrors,
  applicationSheetPatch,
  applicationStageRows,
  applicationSubcontractRows,
  removeNewSubcontractRow,
  subcontractHasPaid,
  designScopeText,
  latestOrderDocument,
  orderDocumentCells,
  rocDateParts,
  rocDots,
  rebaseApplicationSheetDraft,
  PRINT_BLOCKS,
  SHEET_FIELD_PRINT_BLOCK,
  receiptSummaryText,
} from "../project-application-sheet"
import type { Contract } from "../projects-api"
import type { BillingExt, ProjectDetail, Subcontract } from "../projects-ext-api"

/** 假資料：與任何真實客戶、金額無關。 */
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
    siteAddress: "測試市測試路 1 號",
    siteAreaM2: 100,
    designScope: [{ discipline: "電機", item: "設計", amount: 1000 }],
    invoiceType: "triplicate",
    paymentMethod: "transfer",
    closingDay: "每月 5 日",
    paymentDay: null,
    otherExpenses: 0,
    engineers: { 電機: { vendorId: "v1", name: "甲廠商" }, 空調: null },
    client: null,
    companyId: null,
    ...over,
  }
}

const disciplines = ["電機", "空調", "消防"]
const opts = { disciplines, canFinance: true }

describe("申請單版面定義（對照 Word 專案申請單）", () => {
  it("16 欄，與 Word gridCol 相同", () => {
    expect(APPLICATION_SHEET_COLUMN_COUNT).toBe(16)
    expect(APPLICATION_SHEET_COLUMNS.reduce((a, b) => a + b, 0)).toBe(10833)
  })

  it("上半部每一列跨欄加總都是 16（含被合併的備註格）", () => {
    for (const row of APPLICATION_SHEET_TOP_ROWS) {
      expect(row.reduce((sum, cell) => sum + cell.span, 0)).toBe(16)
    }
    expect(APPLICATION_STAGE_SPANS.reduce((a, b) => a + b, 0)).toBe(16)
    expect(APPLICATION_SUBCONTRACT_HEADERS).toEqual(["#", "發包單位", "聯絡資料", "項目", "發包金額", "請款依據"])
  })

  it("標題格文字與順序照 Word 原檔", () => {
    const labels = APPLICATION_SHEET_TOP_ROWS.flat().filter((c) => c.label).map((c) => c.label)
    expect(labels).toEqual([
      "專 案 明 細",
      "設計地點：", "設計面積：", "設計內容：",
      "客戶名稱:", "電話:", "備  註:",
      "發票地址:", "訂單:",
      "採購承辦:", "傳真:",
      "統一編號:", "發票:",
      "銷售金額:", "未稅:", "營業稅:", "銷售總額:",
      "付款方式：", "結帳日", "付款", "付款方式：",
    ])
  })

  it("備註格往下合併三列（Word vMerge）", () => {
    const remarks = APPLICATION_SHEET_TOP_ROWS.flat().find((c) => c.field === "remarks")
    expect(remarks?.rowSpan).toBe(3)
    expect(APPLICATION_SHEET_TOP_ROWS.flat().filter((c) => c.covered)).toHaveLength(2)
  })
})

describe("草稿與只送變更欄位", () => {
  it("沒改任何東西 → 空 patch", () => {
    const p = fakeProject()
    expect(applicationSheetPatch(p, applicationSheetDraftOf(p, disciplines), opts)).toEqual({})
    expect(applicationSheetDirtyCount(p, applicationSheetDraftOf(p, disciplines), opts)).toBe(0)
  })

  it("只回有變的欄位，字串去頭尾空白、空字串轉 null", () => {
    const p = fakeProject()
    const d = { ...applicationSheetDraftOf(p, disciplines), siteAddress: "  ", closingDay: " 每月 5 日 ", paymentDay: "次月 10 日", name: " 新名稱 " }
    expect(applicationSheetPatch(p, d, opts)).toEqual({ siteAddress: null, paymentDay: "次月 10 日", name: "新名稱" })
  })

  it("承接公司、客戶 \"\" ↔ null；開案日期清空送 null", () => {
    const p = fakeProject({ companyId: "co1" })
    const d = { ...applicationSheetDraftOf(p, disciplines), companyId: "", clientId: "", openedOn: "" }
    expect(applicationSheetPatch(p, d, opts)).toEqual({ companyId: null, clientId: null, openedOn: null })
  })

  it("其他支出 null 與 0 視為同值；改了才送", () => {
    const p = fakeProject({ otherExpenses: 0 })
    expect(applicationSheetPatch(p, { ...applicationSheetDraftOf(p, disciplines), otherExpenses: "" }, opts)).toEqual({})
    expect(applicationSheetPatch(p, { ...applicationSheetDraftOf(p, disciplines), otherExpenses: "500" }, opts)).toEqual({ otherExpenses: 500 })
  })

  it("設計內容整份比較；空科別列不送", () => {
    const p = fakeProject()
    const d = applicationSheetDraftOf(p, disciplines)
    d.designScope = [...d.designScope, { discipline: " ", item: null, amount: null }]
    expect(applicationSheetPatch(p, d, opts)).toEqual({})
    d.designScope = [{ discipline: "電機", item: " 設計 ", amount: 1000 }, { discipline: "空調", item: "", amount: null }]
    expect(applicationSheetPatch(p, d, opts)).toEqual({
      designScope: [{ discipline: "電機", item: "設計", amount: 1000 }, { discipline: "空調", item: null, amount: null }],
    })
  })

  it("協力技師：有變才整份送，已停用科別的技師原樣帶回", () => {
    const p = fakeProject({ engineers: { 電機: { vendorId: "v1", name: "甲廠商" }, 舊科別: { vendorId: null, name: "乙" } } })
    const d = applicationSheetDraftOf(p, disciplines)
    expect(Object.keys(d.engineers)).toEqual(["電機", "空調", "消防", "舊科別"])
    expect(applicationSheetPatch(p, d, opts)).toEqual({})
    d.engineers = { ...d.engineers, 消防: { vendorId: null, name: " 丙 " } }
    expect(applicationSheetPatch(p, d, opts)).toEqual({
      engineers: { 電機: { vendorId: "v1", name: "甲廠商" }, 空調: null, 消防: { vendorId: null, name: "丙" }, 舊科別: { vendorId: null, name: "乙" } },
    })
  })

  it("清除已停用科別 → 該科別送 null", () => {
    const p = fakeProject({ engineers: { 電機: { vendorId: "v1", name: "甲廠商" }, 舊科別: { vendorId: null, name: "乙" } } })
    const d = applicationSheetDraftOf(p, disciplines)
    d.engineers = { ...d.engineers, 舊科別: { vendorId: null, name: null } }
    expect(applicationSheetPatch(p, d, opts)).toEqual({
      engineers: { 電機: { vendorId: "v1", name: "甲廠商" }, 空調: null, 消防: null, 舊科別: null },
    })
  })

  it("審迄還款：改了才送、空白送 null、超過 200 字報錯", () => {
    const p = fakeProject({ guildRepaymentNote: "115.9.30 已還" })
    const d = applicationSheetDraftOf(p, disciplines)
    expect(d.guildRepaymentNote).toBe("115.9.30 已還")
    expect(applicationSheetPatch(p, d, opts)).toEqual({})
    expect(applicationSheetPatch(p, { ...d, guildRepaymentNote: " 115.10.1 還 " }, opts)).toEqual({ guildRepaymentNote: "115.10.1 還" })
    expect(applicationSheetPatch(p, { ...d, guildRepaymentNote: "  " }, opts)).toEqual({ guildRepaymentNote: null })
    // 舊後端沒有這個鍵（undefined）＝沒填，空草稿不送
    const old = fakeProject()
    expect(applicationSheetPatch(old, applicationSheetDraftOf(old, disciplines), opts)).toEqual({})
    expect(applicationSheetErrors({ ...d, guildRepaymentNote: "字".repeat(201) }, { canFinance: true })).toEqual([{ field: "guildRepaymentNote", message: "審迄還款最多 200 字。" }])
  })

  it("看不到錢的人（非 finance）一律不送任何欄位", () => {
    const p = fakeProject()
    const d = { ...applicationSheetDraftOf(p, disciplines), siteAddress: "改了" }
    expect(applicationSheetPatch(p, d, { disciplines, canFinance: false })).toEqual({})
  })

  it("數字格不合法時不送、並回錯誤", () => {
    const p = fakeProject()
    const d = { ...applicationSheetDraftOf(p, disciplines), siteAreaM2: "-3", name: "" }
    expect(applicationSheetPatch(p, d, opts)).toEqual({})
    expect(applicationSheetErrors(d, { canFinance: true })).toEqual([
      { field: "name", message: "工程名稱不可空白。" },
      { field: "siteAreaM2", message: "設計面積必須是 0 以上的數字。" },
    ])
    expect(applicationSheetErrors({ ...d, name: "x", siteAreaM2: "", otherExpenses: "-1" }, { canFinance: true }).map((e) => e.field)).toEqual(["otherExpenses"])
  })

  it("設計內容只填項目沒填科別 → 錯誤", () => {
    const d = { ...applicationSheetDraftOf(fakeProject(), disciplines), designScope: [{ discipline: "", item: "x", amount: null }] }
    expect(applicationSheetErrors(d, { canFinance: true })).toEqual([{ field: "designScope:0", message: expect.stringContaining("科別") }])
  })
})

function billing(over: Partial<BillingExt>): BillingExt {
  return {
    id: "b",
    installmentNo: 1,
    percentage: 10,
    milestone: "第一期",
    plannedOn: null,
    effectiveAmount: 100,
    kind: "installment",
    invoiceNo: null,
    invoicedOn: null,
    receivedOn: null,
    receivedAmount: null,
    ...over,
  } as BillingExt
}

describe("付款階段列", () => {
  it("不足 7 期補空白列，最後一列固定技師公會代墊（不存在時名稱空白，不回填預設）", () => {
    const rows = applicationStageRows([
      billing({ id: "b2", installmentNo: 2, milestone: "第二期", receivedOn: "2026-10-05", invoiceNo: "AB00000001", invoicedOn: "2026-10-01" }),
      billing({ id: "b1", installmentNo: 1 }),
    ])
    expect(rows).toHaveLength(8)
    expect(rows.map((r) => r.no)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(rows[0].milestone).toBe("第一期")
    expect(rows[1]).toMatchObject({ receivedOn: "2026-10-05", invoiceNo: "AB00000001", exists: true })
    expect(rows[2].exists).toBe(false)
    expect(rows[7]).toMatchObject({ kind: "guild_advance", milestone: "", exists: false })
  })

  it("超過 7 期全部列出，公會代墊接在最後", () => {
    const list = Array.from({ length: 9 }, (_, i) => billing({ id: `b${i}`, installmentNo: i + 1 }))
    list.push(billing({ id: "g", kind: "guild_advance", installmentNo: 99, milestone: null, effectiveAmount: 50 }))
    const rows = applicationStageRows(list)
    expect(rows).toHaveLength(10)
    expect(rows[9]).toMatchObject({ no: 10, kind: "guild_advance", amount: 50, exists: true })
  })
})

describe("發包列（每家一列）", () => {
  const sub = (id: string): Subcontract => ({
    id, kind: "subcontract", discipline: null, vendorName: id, contact: null, item: null, amount: 1,
    billingBasis: null, orderType: null, withholdingRate: 0, withholdingThreshold: 0, note: null,
  }) as Subcontract
  it("沒有下包 → 三列空白；既有依原順序一筆一列，空列 key 接續序號", () => {
    expect(applicationSubcontractRows([]).map((r) => r.key)).toEqual(["new-0", "new-1", "new-2"])
    const rows = applicationSubcontractRows(["a", "b", "c", "d"].map(sub))
    expect(rows.map((r) => r.key)).toEqual(["a", "b", "c", "d"])
    expect(rows.map((r) => r.sub?.id)).toEqual(["a", "b", "c", "d"])
    expect(applicationSubcontractRows(["a", "b", "c", "d"].map(sub), 2).map((r) => r.key)).toEqual(["a", "b", "c", "d", "new-4", "new-5"])
    // 草稿裡已填的新列一定畫得出來
    expect(applicationSubcontractRows([sub("a")], 0, { "new-5": { item: "x" } })).toHaveLength(6)
  })
  it("移除還沒存的新列：後面的新列往上補位、多開列數減一", () => {
    const draft = { ...applicationSheetDraftOf(fakeProject(), []), subExtraRows: 2, subEdits: { a: { item: "保留" }, "new-1": { item: "刪" }, "new-2": { item: "上移" } } }
    const next = removeNewSubcontractRow(draft, 1)
    expect(next.subEdits).toEqual({ a: { item: "保留" }, "new-1": { item: "上移" } })
    expect(next.subExtraRows).toBe(1)
    expect(removeNewSubcontractRow({ ...draft, subExtraRows: 0 }, 1).subExtraRows).toBe(0)
  })
  it("已付款判定", () => {
    expect(subcontractHasPaid(null)).toBe(false)
    expect(subcontractHasPaid(sub("a"))).toBe(false)
    expect(subcontractHasPaid({ ...sub("a"), payments: [{ installmentNo: 1, percentage: 100, paidOn: "2026-10-01" }] })).toBe(true)
  })
})

describe("帶入格", () => {
  it("民國日期", () => {
    expect(rocDots("2026-08-10")).toBe("115.8.10")
    expect(rocDots(null)).toBe("")
    expect(rocDateParts("2026-07-20")).toEqual({ year: 115, month: 7, day: 20 })
  })

  it("訂單格：合約優先於報價單，勾選並帶簽訂日", () => {
    const base = { projectId: "p1", title: null, counterparty: null, amount: 1, copies: 1, createdAt: "2026-01-01" }
    const list = [
      { ...base, id: "q", docType: "quotation", ourRole: "contractor", signedOn: "2026-09-01" },
      { ...base, id: "c", docType: "contract", ourRole: "contractor", signedOn: "2026-07-20" },
      { ...base, id: "x", docType: "contract", ourRole: "client", signedOn: "2026-12-01" },
    ] as unknown as Contract[]
    const doc = latestOrderDocument(list)
    expect(doc?.id).toBe("c")
    expect(orderDocumentCells(doc)).toEqual([
      { label: "合約書", checked: true, date: "115.7.20" },
      { label: "報價單", checked: false, date: "" },
    ])
    expect(orderDocumentCells(null).every((c) => !c.checked)).toBe(true)
  })

  it("設計內容唯讀文字", () => {
    expect(designScopeText([{ discipline: "電機", item: "設計", amount: 1000 }, { discipline: "空調", item: null, amount: null }])).toBe("電機－設計 1,000、空調")
  })
})

describe("重新載入時保留未儲存的草稿", () => {
  it("動過的欄位保留草稿、沒動的換新值", () => {
    const before = fakeProject()
    const oldBase = applicationSheetDraftOf(before, disciplines)
    const draft = { ...oldBase, siteAddress: "使用者改的地址" }
    // 下方別張卡片存檔後重抓：名稱被別人改了、地址沒變
    const after = fakeProject({ name: "別人改的名稱" })
    const newBase = applicationSheetDraftOf(after, disciplines)
    const rebased = rebaseApplicationSheetDraft(oldBase, newBase, draft)
    expect(rebased.siteAddress).toBe("使用者改的地址")
    expect(rebased.name).toBe("別人改的名稱")
    expect(applicationSheetPatch(after, rebased, opts)).toEqual({ siteAddress: "使用者改的地址" })
  })

  it("協力技師逐科合併", () => {
    const before = fakeProject()
    const oldBase = applicationSheetDraftOf(before, disciplines)
    const draft = { ...oldBase, engineers: { ...oldBase.engineers, 消防: { vendorId: null, name: "丙" } } }
    const after = fakeProject({ engineers: { 電機: { vendorId: "v2", name: "新廠商" }, 空調: null } })
    const rebased = rebaseApplicationSheetDraft(oldBase, applicationSheetDraftOf(after, disciplines), draft)
    expect(rebased.engineers.電機).toEqual({ vendorId: "v2", name: "新廠商" })
    expect(rebased.engineers.消防).toEqual({ vendorId: null, name: "丙" })
  })

  it("沒有任何修改 → 等於新值", () => {
    const oldBase = applicationSheetDraftOf(fakeProject(), disciplines)
    const newBase = applicationSheetDraftOf(fakeProject({ closingDay: "每月 1 日" }), disciplines)
    expect(rebaseApplicationSheetDraft(oldBase, newBase, oldBase)).toEqual(newBase)
  })
})

describe("列印區塊", () => {
  it("每個內容格都歸到一個列印區塊，且區塊都在勾選清單裡", () => {
    const fields = APPLICATION_SHEET_TOP_ROWS.flat().filter((c) => c.field).map((c) => c.field!)
    const keys = new Set(PRINT_BLOCKS.map((b) => b.key))
    for (const f of fields) expect(keys.has(SHEET_FIELD_PRINT_BLOCK[f])).toBe(true)
    expect(PRINT_BLOCKS.map((b) => b.key)).toEqual(["customer", "sales", "payment", "engineers", "subcontract", "contracts"])
  })
})

describe("收款彙總一行字（請款期程卡標題列）", () => {
  it("已收／未收／收款%（未稅口徑，千分位）", () => {
    expect(receiptSummaryText({ receivedTotal: 300000, unreceived: 700000, receiptProgressPct: 30 })).toBe("已收 300,000／未收 700,000（收款 30%）")
  })
  it("沒有合約金額：未收與進度顯示 —；沒有 money 回 null", () => {
    expect(receiptSummaryText({ receivedTotal: 0, unreceived: null, receiptProgressPct: null })).toBe("已收 0／未收 —（收款 —）")
    expect(receiptSummaryText(null)).toBeNull()
  })
})
