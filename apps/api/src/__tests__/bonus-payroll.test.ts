import { beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import {
  bonusRunPayrollSummary,
  buildBonusPayrollRows,
  nextPeriod,
  postBonusRunToPayroll,
  removeBonusRunFromPayroll,
} from "../services/bonus-payroll.js"
import { billingShareChangeRows, type BillingShareSet } from "../services/billing-shares.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/**
 * 季獎金撥入當月薪資（2026-12-27 業主政策）＋每期款分潤變更史。
 * 驗：同人同案合併一列（季獎金＋每期款、label 帶專案來源）、發放月歸屬、
 * 該月鎖定／定稿順延下月、唯一鍵防重複撥入、沖銷批次寫負數列；
 * 每期分潤 diff 只記有變的舊→新。
 * ⚠️ 識別碼、名稱都是明顯的假值。
 */

const RUN = { id: "cccccccc-0000-4000-8000-000000000001", label: "2026-Q3", kind: "regular" }
const E1 = "bbbbbbbb-0000-4000-8000-000000000001"
const E2 = "bbbbbbbb-0000-4000-8000-000000000002"
const P1 = "aaaaaaaa-0000-4000-8000-000000000001"
const P2 = "aaaaaaaa-0000-4000-8000-000000000002"

const items = [
  { projectId: P1, employeeId: E1, amount: 30_000, projectCode: "P-001", projectName: "假專案一", source: "pool" as const },
  { projectId: P1, employeeId: E1, amount: 5_000, projectCode: "P-001", projectName: "假專案一", source: "billing" as const },
  { projectId: P2, employeeId: E1, amount: 12_000, projectCode: "P-002", projectName: "假專案二", source: "pool" as const },
  { projectId: P1, employeeId: E2, amount: 20_000, projectCode: "P-001", projectName: "假專案一", source: "pool" as const },
  { projectId: P2, employeeId: E2, amount: 0, projectCode: "P-002", projectName: "假專案二", source: "pool" as const },
]

beforeEach(() => {
  fake.reset()
  fake.db.payroll_adjustments = []
  fake.db.period_closes = []
  fake.db.payslips = []
  // 仿 sql/0208 唯一鍵
  fake.uniques.payroll_adjustments = [["bonus_run_id", "employee_id", "project_id"]]
})

describe("buildBonusPayrollRows", () => {
  it("同人同案合併一列，label 帶季別與專案來源，0 元不寫", () => {
    const rows = buildBonusPayrollRows(RUN, items, "2026-10", "2026-10")
    expect(rows).toHaveLength(3)
    const merged = rows.find((r) => r.employeeId === E1 && r.projectId === P1)
    expect(merged?.amount).toBe(35_000)
    expect(merged?.label).toBe("專案獎金（2026-Q3）· P-001 假專案一")
    expect(merged?.note).toContain("季獎金分潤 30000")
    expect(merged?.note).toContain("每期款獎金 5000")
  })

  it("nextPeriod 跨年", () => {
    expect(nextPeriod("2026-12")).toBe("2027-01")
    expect(nextPeriod("2026-10")).toBe("2026-11")
  })
})

describe("postBonusRunToPayroll", () => {
  it("寫入發放日當月薪資加減項（課稅、帶批次與專案來源）", async () => {
    const result = await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", E2)
    expect(result).toMatchObject({ period: "2026-10", paidPeriod: "2026-10", rowCount: 3, employeeCount: 2, total: 67_000 })
    const rows = fake.db.payroll_adjustments
    expect(rows).toHaveLength(3)
    expect(rows.every((r) => r.period === "2026-10" && r.taxable === true && r.bonus_run_id === RUN.id)).toBe(true)
    expect(rows.map((r) => r.project_id).sort()).toEqual([P1, P1, P2].sort())
  })

  it("重複撥入被唯一鍵擋住：第二次寫入不產生新列", async () => {
    await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", E2)
    await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", E2)
    expect(fake.db.payroll_adjustments).toHaveLength(3)
    const summary = await bonusRunPayrollSummary(TENANT_ID, RUN.id)
    expect(summary).toMatchObject({ periods: ["2026-10"], rowCount: 3, total: 67_000 })
  })

  it("發放月已鎖定 → 整批順延下月，note 寫明", async () => {
    fake.db.period_closes = [{ id: "pc-1", tenant_id: TENANT_ID, period: "2026-10", status: "closed" }]
    const result = await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", E2)
    expect(result.period).toBe("2026-11")
    expect(fake.db.payroll_adjustments.every((r) => r.period === "2026-11")).toBe(true)
    expect(String(fake.db.payroll_adjustments[0]?.note)).toContain("順延至 2026-11")
  })

  it("受款人該月薪資單已定稿 → 順延下月", async () => {
    fake.db.payslips = [{ id: "ps-1", tenant_id: TENANT_ID, employee_id: E1, period: "2026-10", status: "finalized" }]
    const result = await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", E2)
    expect(result.period).toBe("2026-11")
  })

  it("沖銷批次寫負數扣回列", async () => {
    const reversal = { id: "cccccccc-0000-4000-8000-000000000002", label: "2026-Q3-沖銷", kind: "reversal" }
    const neg = items.map((i) => ({ ...i, amount: -i.amount }))
    const result = await postBonusRunToPayroll(TENANT_ID, reversal, neg, "2026-11-10", E2)
    expect(result.total).toBe(-67_000)
    expect(fake.db.payroll_adjustments[0]?.label).toContain("專案獎金沖銷")
  })

  it("本批全 0 元 → 不寫列", async () => {
    const result = await postBonusRunToPayroll(TENANT_ID, RUN, [{ ...items[0]!, amount: 0 }], "2026-10-15", E2)
    expect(result.rowCount).toBe(0)
    expect(fake.db.payroll_adjustments).toHaveLength(0)
  })
})

describe("重發：以最新批次為準（2026-12-28）", () => {
  const amounts = () => fake.db.payroll_adjustments.map((r) => [r.employee_id, r.project_id, Number(r.amount)]).sort()

  it("上次發放中斷、金額重算後再發 → 舊列改成新金額，新批次沒有的舊列移除", async () => {
    await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", E2)
    const next = [{ ...items[0]!, amount: 41_000 }, items[3]!] // E1×P2 沒了，E1×P1 改額
    const result = await postBonusRunToPayroll(TENANT_ID, RUN, next, "2026-11-02", E2)
    expect(result).toMatchObject({ period: "2026-11", rowCount: 2, total: 61_000 })
    expect(amounts()).toEqual([[E1, P1, 41_000], [E2, P1, 20_000]])
    expect(fake.db.payroll_adjustments.every((r) => r.period === "2026-11")).toBe(true)
  })

  it("新批次全部 0 元 → 舊列全部移除", async () => {
    await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", E2)
    await postBonusRunToPayroll(TENANT_ID, RUN, [{ ...items[0]!, amount: 0 }], "2026-10-15", E2)
    expect(fake.db.payroll_adjustments).toHaveLength(0)
  })

  it("舊列已進定稿薪資單：金額相同就沿用不重寫；金額不同就整批擋下、一列都不動", async () => {
    await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", E2)
    fake.db.payslips = [{ id: "ps-1", tenant_id: TENANT_ID, employee_id: E1, period: "2026-10", status: "finalized" }]
    const same = await postBonusRunToPayroll(TENANT_ID, RUN, [...items.slice(0, 3), { ...items[3]!, amount: 21_000 }], "2026-10-20", E2)
    expect(same).toMatchObject({ period: "2026-10", total: 68_000 })
    expect(fake.db.payroll_adjustments.filter((r) => r.employee_id === E1).every((r) => r.period === "2026-10")).toBe(true)

    const before = JSON.stringify(fake.db.payroll_adjustments)
    await expect(postBonusRunToPayroll(TENANT_ID, RUN, [{ ...items[0]!, amount: 1 }], "2026-10-20", E2)).rejects.toThrow(/2026-10 的薪資.*已定稿/)
    expect(JSON.stringify(fake.db.payroll_adjustments)).toBe(before)
  })

  it("清除：未鎖定的刪掉；刪除失敗或已鎖定都會丟錯，不是默默記 log", async () => {
    await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", E2)
    fake.injectError({ table: "payroll_adjustments", action: "delete", error: { message: "假的連線中斷" } })
    await expect(removeBonusRunFromPayroll(TENANT_ID, RUN.id)).rejects.toThrow(/沒有清掉/)
    fake.db.payslips = [{ id: "ps-1", tenant_id: TENANT_ID, employee_id: E1, period: "2026-10", status: "finalized" }]
    await expect(removeBonusRunFromPayroll(TENANT_ID, RUN.id)).rejects.toThrow(/2026-10/)
    expect(fake.db.payroll_adjustments.map((r) => r.employee_id)).toEqual([E1, E1])
  })
})

describe("發放結果提醒（2026-12-28）", () => {
  const E3 = "bbbbbbbb-0000-4000-8000-000000000003"
  beforeEach(() => {
    fake.db.employees = [
      { id: E1, tenant_id: TENANT_ID, name: "假員工一", status: "active", hire_date: "2020-01-01", terminated_at: null },
      { id: E2, tenant_id: TENANT_ID, name: "假員工二", status: "terminated", hire_date: "2020-01-01", terminated_at: "2026-09-30" },
      { id: E3, tenant_id: TENANT_ID, name: "假員工三", status: "terminated", hire_date: "2020-01-01", terminated_at: "2026-10-05" },
    ]
    fake.db.salary_structures = [E1, E2, E3].map((employee_id) => ({ tenant_id: TENANT_ID, employee_id }))
  })

  it("上個月就離職的人列入「該月沒有薪資單」；當月才離職的不列", async () => {
    const result = await postBonusRunToPayroll(TENANT_ID, RUN, [...items, { ...items[0]!, employeeId: E3 }], "2026-10-15", null)
    expect(result.noPayslip).toEqual([{ employeeId: E2, name: "假員工二", reason: "left" }])
    expect((await bonusRunPayrollSummary(TENANT_ID, RUN.id))?.noPayslip).toEqual(result.noPayslip)
  })

  it("有人定稿造成整批順延：訊息說明是誰、實際落在哪個月", async () => {
    fake.db.payslips = [{ id: "ps-1", tenant_id: TENANT_ID, employee_id: E1, period: "2026-10", status: "finalized" }]
    const result = await postBonusRunToPayroll(TENANT_ID, RUN, items, "2026-10-15", null)
    expect(result.message).toBe("2026-10 已有人的薪資單定稿（假員工一），整批獎金改進 2026-11 薪資")
  })
})

describe("billingShareChangeRows（每期款分潤變更史）", () => {
  const set = (shares: Array<{ employeeId: string; amount: number }>, bonusAmount: number | null = null): BillingShareSet => ({
    billingId: "dddddddd-0000-4000-8000-000000000001",
    kind: "installment",
    billingAmount: 1_000_000,
    bonusPaidOn: null,
    bonusAmount,
    formulaNote: null,
    shares: shares.map((s, i) => ({ id: `s-${i}`, employeeName: null, note: null, ...s })),
    total: shares.reduce((sum, s) => sum + s.amount, 0),
    overLimit: false,
    paid: false,
    paidAmount: 0,
  } as BillingShareSet)

  it("只記有變的：改額、新增、移除、本期獎金", () => {
    const current = [set([{ employeeId: E1, amount: 10_000 }, { employeeId: E2, amount: 5_000 }], 20_000)]
    const rows = billingShareChangeRows(current, [
      {
        billingId: current[0]!.billingId,
        bonusPaidOn: null,
        shares: [{ employeeId: E1, amount: 12_000 }],
        bonusAmount: 25_000,
      },
    ])
    expect(rows).toContainEqual({ employeeId: E1, field: "billing_share", oldValue: 10_000, newValue: 12_000 })
    expect(rows).toContainEqual({ employeeId: E2, field: "billing_share", oldValue: 5_000, newValue: null })
    expect(rows).toContainEqual({ employeeId: null, field: "billing_bonus_amount", oldValue: 20_000, newValue: 25_000 })
    expect(rows).toHaveLength(3)
  })

  it("沒變不寫", () => {
    const current = [set([{ employeeId: E1, amount: 10_000 }])]
    const rows = billingShareChangeRows(current, [
      { billingId: current[0]!.billingId, bonusPaidOn: null, shares: [{ employeeId: E1, amount: 10_000 }] },
    ])
    expect(rows).toHaveLength(0)
  })
})
