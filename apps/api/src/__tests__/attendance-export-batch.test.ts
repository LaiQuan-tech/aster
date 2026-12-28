import { appendFileSync } from "node:fs"
import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：記憶體版 supabase，不連任何 DB。識別碼、名稱都是假值（repo 是公開的）。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/latency-supabase.js")).latencySupabaseModule())
const built = vi.hoisted(() => ({ views: [] as unknown[] }))
vi.mock("../lib/xlsx/index.js", async (original) => {
  const mod = await original<typeof import("../lib/xlsx/index.js")>()
  return { ...mod, buildAttendanceWorkbook: (views: never, letterhead: never) => ((built.views = views), mod.buildAttendanceWorkbook(views, letterhead)) }
})

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { exportsRouter } from "../routes/exports.js"
import { generateSheets, getSheetView, listSheets, loadSheetExportContext, loadSheetLayoutContext } from "../services/attendance-sheets.js"
import { employeePayrollInputsOf } from "../services/payroll-inputs-batch.js"
import { buildPayrollInputs, loadPayrollInputs } from "../services/payroll-inputs.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"
import { latency } from "./helpers/latency-supabase.js"
import { PEOPLE, PERIOD, seedSheets, SHEET_OF } from "./helpers/sheet-fixtures.js"

/** 2026-12-28 匯出全員出勤：整批讀一次與逐張讀，每人每個欄位（含金額）完全相同。設 GOLDEN_OUT 可和改動前的程式比對。 */
const app = express()
app.use(exportsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
let server: Server
beforeAll(async () => {
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s))
  })
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

const person = (i: number) => ({ tenant_id: TENANT_ID, employee_id: PEOPLE[i], deleted_at: null, created_at: "2026-06-01T00:00:00Z" })
/** 每個人的錢都不一樣：津貼、固定津貼、加減項、報銷、預支、眷屬、扶養、請假。 */
function seedMoney(): void {
  fake.db.expense_claims = [
    { id: "x1", ...person(0), period: PERIOD, status: "settled", nature: "expense", amount: "1200", advance_id: null },
    { id: "x2", ...person(1), period: PERIOD, status: "settled", nature: "allowance", amount: "350", advance_id: null },
    { id: "x3", ...person(0), period: PERIOD, status: "settled", nature: "expense", amount: "999", advance_id: "a1" },
    { id: "x4", ...person(3), period: PERIOD, status: "draft", nature: "expense", amount: "777", advance_id: null },
  ]
  fake.db.advances = [
    { id: "a1", ...person(0), status: "settled", balance_handling: "payroll", recovery_period: PERIOD, balance: "-500" },
    { id: "a2", ...person(2), status: "settled", balance_handling: "payroll", recovery_period: PERIOD, balance: "260" },
  ]
  fake.db.payroll_adjustments = [
    { id: "d1", ...person(2), period: PERIOD, label: "補發", amount: "1500", taxable: true, related_period: null },
    { id: "d2", ...person(3), period: PERIOD, label: "扣回", amount: "-300", taxable: false, related_period: "2026-05" },
  ]
  fake.db.employee_fixed_allowances = [
    { id: "f1", ...person(0), name: "伙食", amount: "3000", insurable: true, tax_type: "meal_exempt", effective_from: "2026-01-01", effective_to: null },
    { id: "f2", ...person(3), name: "職務", amount: "2000", insurable: true, tax_type: "taxable", effective_from: "2026-06-10", effective_to: null },
  ]
  fake.db.nhi_dependents = [
    { id: "n1", ...person(0), insured: true, enrolled_on: "2025-01-01", withdrawn_on: null },
    { id: "n2", ...person(6), insured: true, enrolled_on: "2025-01-01", withdrawn_on: null },
  ]
  fake.db.income_tax_dependents = [{ id: "i1", ...person(3) }]
  fake.db.leave_requests = [
    {
      id: "l1", ...person(3), kind: "leave", leave_type_id: "lt1", status: "approved", start_at: "2026-06-04T01:00:00Z", end_at: "2026-06-04T10:00:00Z", hours: 8,
      segments: [{ date: "2026-06-04", startTime: "09:00", endTime: "18:00", hours: 8 }], settled_period: null,
    },
    { id: "l2", ...person(0), kind: "ot", leave_type_id: null, status: "approved", start_at: "2026-06-01T10:00:00Z", end_at: "2026-06-01T13:00:00Z", hours: 3, segments: null, payout: "pay", settled_period: null },
  ]
  fake.db.attendance_days = PEOPLE.flatMap((employeeId, i) =>
    [1, 2, 3].map((d) => ({
      id: `ad-${i}-${d}`, tenant_id: TENANT_ID, employee_id: employeeId, work_date: `2026-06-0${d}`, day_type: "workday", worked_minutes: 480 + i * 30, overtime_minutes: i * 30,
      late_minutes: i === 2 ? 15 : 0, night_minutes: 0, leave_minutes: 0, leave_breakdown: {}, outing_minutes: 0, early_leave_minutes: 0, dinner_taken: false,
    })),
  )
}

beforeEach(async () => {
  fake.reset()
  latency.reset()
  resetColumnProbeCache()
  seedSheets()
  seedMoney()
  await generateSheets({ tenantId: TENANT_ID, period: PERIOD })
})

/** sparseDays 是畫面專用的旗標，批次匯出（帶 layoutContext）本來就沒有。 */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === "sparseDays" ? undefined : x)))

describe("薪資輸入：整批取一人＝單人版", () => {
  for (const period of [PERIOD, "2025-06", "2026-07"]) {
    it(`${period} 每人每個欄位相同`, async () => {
      const batch = await loadPayrollInputs(TENANT_ID, period, PEOPLE)
      for (const p of PEOPLE) {
        const single = await buildPayrollInputs(TENANT_ID, p, period)
        const fromBatch = employeePayrollInputsOf(batch, p, period)
        expect(Object.keys(fromBatch).sort()).toEqual(Object.keys(single).sort())
        expect(fromBatch).toEqual(single)
      }
    })
  }
  it("假資料真的有錢（不是兩邊都 0）", async () => {
    const batch = await loadPayrollInputs(TENANT_ID, PERIOD, PEOPLE)
    const of = (i: number) => employeePayrollInputsOf(batch, PEOPLE[i]!, PERIOD)
    expect(of(0).expenses + of(0).allowances).toBe(1200)
    expect(of(1).expenses + of(1).allowances).toBe(350)
    expect(of(2).adjustments).toHaveLength(1)
    expect(of(0).fixedAllowances).toHaveLength(1)
    expect((of(0).salary as { advance?: number }).advance).toBe(500)
    expect(of(4).salary).toBeNull()
  })
})

describe("匯出全員出勤", () => {
  it("每張月表：整批讀與逐張讀完全相同（含金額、沒有薪資結構的人）", async () => {
    const items = await listSheets(TENANT_ID, { period: PERIOD })
    for (const includeMoney of [true, false]) {
      const ctx = await loadSheetExportContext(TENANT_ID, PERIOD, items, includeMoney)
      // 改動前的匯出：只帶版型資料，其餘逐張讀。
      const before = await loadSheetLayoutContext(TENANT_ID, PERIOD, items.map((i) => i.employeeId), includeMoney)
      let money = 0
      for (const item of items) {
        const batch = plain(await getSheetView(TENANT_ID, item.id, { includeMoney, layoutContext: ctx }))
        expect(batch).toEqual(plain(await getSheetView(TENANT_ID, item.id, { includeMoney, layoutContext: before })))
        // 單人版（一張一張下載）：除了批次匯出原本就另外判斷的版型種類，其餘相同。
        const single = plain(await getSheetView(TENANT_ID, item.id, { includeMoney }))
        expect({ ...batch, layoutKind: null }).toEqual({ ...single, layoutKind: null })
        if (JSON.stringify(batch).match(/"\w*([pP]ay|[aA]mount|[eE]xpenses|[dD]eduction)\w*":[1-9]/)) money += 1
      }
      if (includeMoney) expect(money).toBeGreaterThan(2)
    }
  })

  it("整批讀好之後才變動的月表（不在批次裡）照舊逐張讀", async () => {
    const items = await listSheets(TENANT_ID, { period: PERIOD })
    // 清單讀到的是「已核准」（不讀每日列等），組表前被退回成草稿。
    const ctx = await loadSheetExportContext(TENANT_ID, PERIOD, items.map((i) => (i.id === SHEET_OF(3) ? { ...i, status: "approved" as const } : i)), true)
    expect(ctx.days!.has(SHEET_OF(3))).toBe(false)
    const got = plain(await getSheetView(TENANT_ID, SHEET_OF(3), { includeMoney: true, layoutContext: ctx }))
    expect(got).toEqual(plain(await getSheetView(TENANT_ID, SHEET_OF(3), { includeMoney: true })))
  })

  it("下載：薪資與每日列整批讀，不隨人數增加", async () => {
    fake.reads.length = 0
    const res = await request(server).get(`/attendance-sheets/export.xlsx?period=${PERIOD}`).set("Authorization", "Bearer u-hr")
    expect(res.status).toBe(200)
    const count = (t: string) => fake.reads.filter((r) => r === t).length
    if (process.env.GOLDEN_OUT) appendFileSync(process.env.GOLDEN_OUT, `${JSON.stringify({ label: "export", body: plain(built.views) })}\n`)
    if (process.env.GOLDEN_OUT) appendFileSync(`${process.env.GOLDEN_OUT}.reads`, `export reads=${fake.reads.length} salary=${count("salary_structures")} expense=${count("expense_claims")} days=${count("attendance_days")}\n`)
    expect(built.views).toHaveLength(9)
    expect(count("advances")).toBe(1)
    expect(count("payroll_adjustments")).toBe(1)
    expect(count("attendance_days")).toBeLessThanOrEqual(3)
  })
})
