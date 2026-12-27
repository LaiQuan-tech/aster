import { describe, it, expect } from "vitest"
import { buildNotebook, type NotebookInput } from "../services/project-notebook"
import { backupPeriodOf, projectBackupDir, summarizeBackupSnapshot } from "../services/project-backup"

/**
 * 專案筆記本＋專案明細每月備份（sql/0207）的純函式：
 * 時間軸彙整（合約／請款收款／撥款／分潤／記事）與權限遮蔽、
 * 備份調出檢視的專案摘要。打 DB／Storage 的部分不在這裡。
 */

function input(over: Partial<NotebookInput> = {}): NotebookInput {
  return {
    project: { status: "active", status_reason: "開工", status_effective_on: "2026-01-05", status_changed_at: "2026-01-05T02:00:00Z", status_changed_by_emp_id: "e1" },
    contracts: [
      { id: "c1", doc_type: "contract", our_role: "contractor", title: "主合約", counterparty: "客戶A", content_note: "含保固", amount: "1000000", is_primary: true, signed_on: "2026-01-10", created_by_emp_id: "e1", created_at: "2026-01-10T02:00:00Z", deleted_at: null },
      { id: "c2", doc_type: "quotation", our_role: "contractor", title: "報價", amount: "1200000", signed_on: null, created_at: "2026-01-02T02:00:00Z", deleted_at: null },
      { id: "c3", doc_type: "contract", our_role: "subcontractor", title: "副委託合約", amount: "300000", signed_on: "2026-02-01", created_at: "2026-02-01T02:00:00Z", deleted_at: null },
    ],
    billings: [
      { id: "b1", installment_no: 1, milestone: "簽約", billed_on: "2026-01-15", billed_amount: "300000", invoiced_on: "2026-01-16", invoice_no: "AB123", received_on: "2026-02-01", received_amount: "300000", deleted_at: null },
      { id: "b2", installment_no: 2, milestone: "完工", billed_on: "2026-03-01", billed_amount: "700000", invoiced_on: null, received_on: null, deleted_at: null },
    ],
    disbursements: [
      { id: "a1", disbursement_no: "D-1", payee_name: "協力廠商", method: "匯款", paid_on: "2026-02-10", purpose: "副委託第1期", amount: "100000", paid_by_emp_id: "e2", created_at: "2026-02-10T02:00:00Z" },
    ],
    subcontracts: [{ id: "s1", amount: "300000", deleted_at: null }],
    subcontractPayments: [{ id: "p1", paid_amount: "100000" }],
    shareAdjustments: [
      { id: "sa1", employee_id: "e2", field: "pct", old_value: "10", new_value: "15", reason: "主辦加碼", changed_by_emp_id: "e1", created_at: "2026-02-15T02:00:00Z" },
    ],
    notes: [{ id: "n1", body: "客戶確認追加", createdByEmpId: "e1", createdByName: "老闆", createdAt: "2026-02-20T02:00:00Z" }],
    documents: [{ id: "d1", contract_id: "c1", file_name: "合約掃描.pdf" }],
    employeeNames: new Map([["e1", "老闆"], ["e2", "主辦"]]),
    canBonus: true,
    canSharePct: true,
    canSeeContractDocs: true,
    ...over,
  }
}

describe("buildNotebook", () => {
  it("摘要數字：合約額只算我方承攬合約書、未收款＝已請款－已收款", () => {
    const { summary } = buildNotebook(input())
    expect(summary.contractTotal).toBe(1_000_000)
    expect(summary.billedTotal).toBe(1_000_000)
    expect(summary.invoicedTotal).toBe(300_000)
    expect(summary.receivedTotal).toBe(300_000)
    expect(summary.unreceivedTotal).toBe(700_000)
    expect(summary.disbursedTotal).toBe(100_000)
    expect(summary.subcontractTotal).toBe(300_000)
    expect(summary.subcontractPaidTotal).toBe(100_000)
    expect(summary.noteCount).toBe(1)
  })

  it("時間軸新到舊，含合約附件／請款／開票／收款／撥款／分潤／記事／狀態", () => {
    const { events } = buildNotebook(input())
    const kinds = events.map((e) => e.kind)
    expect(kinds).toContain("contract")
    expect(kinds).toContain("billed")
    expect(kinds).toContain("invoiced")
    expect(kinds).toContain("received")
    expect(kinds).toContain("disbursement")
    expect(kinds).toContain("share")
    expect(kinds).toContain("note")
    expect(kinds).toContain("status")
    const dates = events.map((e) => e.date)
    expect([...dates].sort().reverse()).toEqual(dates)
    const main = events.find((e) => e.key === "contract:c1")
    expect(main?.detail).toContain("合約掃描.pdf")
    expect(main?.detail).toContain("含保固")
    const share = events.find((e) => e.kind === "share")
    expect(share?.title).toContain("主辦")
    expect(share?.detail).toBe("主辦加碼")
  })

  it("會計（無 bonus）看不到分潤事件；無合約附件權限看不到內容與附件檔名", () => {
    const { events } = buildNotebook(input({ canBonus: false, canSeeContractDocs: false }))
    expect(events.some((e) => e.kind === "share")).toBe(false)
    const main = events.find((e) => e.key === "contract:c1")
    expect(main?.detail).not.toContain("合約掃描.pdf")
    expect(main?.detail).not.toContain("含保固")
    expect(main?.amount).toBe(1_000_000) // 金額仍看得到（finance）
  })
})

describe("project backup helpers", () => {
  it("period 與儲存路徑", () => {
    expect(backupPeriodOf("2026-12-01")).toBe("2026-12")
    expect(projectBackupDir("t1", "2026-12", "r1")).toBe("t1/project-backups/2026-12/r1")
  })

  it("調出檢視：由 JSON 快照整理每案合約／請款／收款／撥款／記事數", () => {
    const projects = summarizeBackupSnapshot({
      projects: [
        { id: "p1", code: "A001", name: "甲案", fiscal_year: 2026, status: "active", deleted_at: null },
        { id: "p2", code: "A002", name: "乙案", fiscal_year: 2026, status: "closed", deleted_at: null },
        { id: "p3", code: "A003", name: "已刪", fiscal_year: 2026, status: "active", deleted_at: "2026-01-01" },
      ],
      contracts: [
        { project_id: "p1", doc_type: "contract", our_role: "contractor", amount: "500000", deleted_at: null },
        { project_id: "p1", doc_type: "quotation", our_role: "contractor", amount: "600000", deleted_at: null },
      ],
      project_billings: [
        { project_id: "p1", billed_on: "2026-02-01", billed_amount: "200000", received_on: "2026-03-01", received_amount: "200000", deleted_at: null },
      ],
      disbursement_allocations: [{ project_id: "p1", amount: "50000" }],
      project_notes: [{ project_id: "p1", deleted_at: null }, { project_id: "p1", deleted_at: "2026-01-01" }],
    })
    expect(projects).toHaveLength(2)
    expect(projects[0]).toMatchObject({
      name: "甲案", contractTotal: 500_000, billedTotal: 200_000,
      receivedTotal: 200_000, disbursedTotal: 50_000, noteCount: 1,
    })
    expect(projects[1]).toMatchObject({ name: "乙案", contractTotal: 0 })
  })
})
