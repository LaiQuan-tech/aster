import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。識別碼、名稱都是假值（repo 是公開的）。
vi.mock("../lib/supabase.js", async () =>
  (await import("./helpers/json-path-select.js")).withJsonPathSelect((await import("./helpers/fake-supabase.js")).fakeSupabaseModule()),
)
const built = vi.hoisted(() => ({ views: [] as Array<{ id: string; employeeNo: string | null }> }))
vi.mock("../lib/xlsx/index.js", async (original) => {
  const mod = await original<typeof import("../lib/xlsx/index.js")>()
  return {
    ...mod,
    buildAttendanceWorkbook: (views: never, letterhead: never) => {
      built.views = views
      return mod.buildAttendanceWorkbook(views, letterhead)
    },
  }
})

import { mapLimit } from "../lib/map-limit.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { attendanceSheetsRouter } from "../routes/attendance-sheets.js"
import { exportsRouter } from "../routes/exports.js"
import { generateSheets, getSheetView, listSheets, loadSheet, loadSheetLayoutContext, sheetViewFromRow } from "../services/attendance-sheets.js"
import { loadStatementData } from "../services/employee-statements.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"
import { DEPTS, HR, MGR, PEOPLE, PERIOD, seedSheets, SHEET_OF } from "./helpers/sheet-fixtures.js"

/** 2026-12-26 月表讀取並行化：畫面、清單、匯出、統計表的內容都不變，只少等幾趟。 */
const app = express()
app.use(express.json())
app.use(exportsRouter, attendanceSheetsRouter)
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

const get = (path: string, token: string) => request(server).get(path).set("Authorization", `Bearer ${token}`)
const sheetRow = (n: number) => fake.db.attendance_sheets!.find((s) => s.id === SHEET_OF(n)) as Row
const freeze = async (n: number, totals: Row = {}) => {
  const view = await getSheetView(TENANT_ID, SHEET_OF(n), { includeMoney: true })
  Object.assign(sheetRow(n), { status: "approved", approved_at: "2026-07-01T00:00:00.000Z", snapshot: { ...view, totals: { ...view.totals, ...totals }, payrollDays: [] } })
}

beforeEach(async () => {
  fake.reset()
  resetColumnProbeCache()
  seedSheets()
  await generateSheets({ tenantId: TENANT_ID, period: PERIOD })
})

describe("月表清單", () => {
  it("不讀整包快照；已核准的合計取快照裡的值，草稿照每日列算", async () => {
    await freeze(1, { otTotal: 2700, overtimeMonthlyAlert: "40" })
    // 退回後仍留著舊快照的列：不採用快照值。
    sheetRow(2).snapshot = { totals: { otTotal: 9999, overtimeMonthlyAlert: "46" } }
    // 很舊的快照沒有合計 → 照每日列算。
    Object.assign(sheetRow(3), { status: "locked", snapshot: { days: [] } })
    const selected: string[] = []
    const original = supabaseAdmin.from
    const spy = vi.spyOn(supabaseAdmin, "from").mockImplementation(((table: string) => {
      const builder = original(table) as unknown as { select: (c?: string) => unknown }
      const select = builder.select
      builder.select = (cols) => (table === "attendance_sheets" && selected.push(cols ?? "*"), select(cols))
      return builder
    }) as never)
    const items = new Map((await listSheets(TENANT_ID, { period: PERIOD })).map((i) => [i.id, i]))
    spy.mockRestore()
    expect(selected).toHaveLength(1)
    expect(selected[0]!.split(",").map((c) => c.trim())).not.toContain("snapshot")
    expect(items.get(SHEET_OF(1))).toMatchObject({ otTotalMinutes: 2700, overtimeMonthlyAlert: "40", status: "approved" })
    const daySum = (n: number) => fake.db.attendance_sheet_days!.filter((d) => d.sheet_id === SHEET_OF(n)).reduce((s, d) => s + Number(d.overtime_minutes_computed), 0)
    expect(items.get(SHEET_OF(2))).toMatchObject({ otTotalMinutes: daySum(2), overtimeMonthlyAlert: "none" })
    expect(daySum(3)).toBeGreaterThan(0)
    expect(items.get(SHEET_OF(3))!.otTotalMinutes).toBe(daySum(3))
  })

  it("篩部門只列該部門；沒有符合的回空；規則讀不到仍列得出來", async () => {
    const inB = await listSheets(TENANT_ID, { period: PERIOD, deptId: DEPTS.b })
    expect(inB.map((i) => i.employeeId)).toEqual([PEOPLE[2], PEOPLE[3]])
    const all = await listSheets(TENANT_ID, { period: PERIOD })
    expect(inB).toEqual(all.filter((i) => i.deptId === DEPTS.b))
    expect(await listSheets(TENANT_ID, { period: PERIOD, deptId: "d1000000-0000-4000-8000-000000000099" })).toEqual([])
    fake.injectError({ table: "rule_configs", action: "select", error: { message: "rules down" } })
    expect(await listSheets(TENANT_ID, { period: PERIOD })).toEqual(all)
  })

  it("員工與每日列都讀不到 → 回員工那個錯誤（原本的順序）", async () => {
    fake.injectError({ table: "attendance_sheet_days", action: "select", error: { message: "days down" } })
    fake.injectError({ table: "employees", action: "select", error: { message: "employees down" } })
    await expect(listSheets(TENANT_ID, { period: PERIOD })).rejects.toThrow("employees down")
  })
})

describe("月表明細", () => {
  it("月表只讀一次；與 getSheetView 相同；看不到的人 404 而且不組表", async () => {
    const expected = await getSheetView(TENANT_ID, SHEET_OF(1), { includeMoney: true, hourlyLayout: true })
    fake.reads.length = 0
    const res = await get(`/attendance-sheets/${SHEET_OF(1)}`, "u-hr")
    expect(res.status).toBe(200)
    expect(JSON.stringify(res.body.sheet)).toBe(JSON.stringify(expected))
    expect(fake.reads.filter((t) => t === "attendance_sheets")).toHaveLength(1)
    fake.reads.length = 0
    expect((await get(`/attendance-sheets/${SHEET_OF(1)}`, "p2")).status).toBe(404)
    expect(fake.reads).not.toContain("attendance_sheet_days")
  })

  it("時薪、兼職標示照舊；看不到金額的視圖不查薪資制度", async () => {
    const view = (n: number, includeMoney: boolean) => getSheetView(TENANT_ID, SHEET_OF(n), { includeMoney })
    expect((await view(1, true)).sparseDays).toBeUndefined()
    expect((await view(2, false)).sparseDays).toBe(true) // 兼職
    expect((await view(6, true)).sparseDays).toBe(true) // 時薪
    fake.reads.length = 0
    expect((await view(6, false)).sparseDays).toBeUndefined()
    expect(fake.reads).not.toContain("salary_structures")
  })

  it("紙本支出明細（expenseItems）：看得到金額的視圖與本人查自己的月表才帶；讀不到就不帶、不丟錯", async () => {
    const claim = (id: string, amount: number, day: string, note: string, status: string, extra: Row = {}) => ({
      id, tenant_id: TENANT_ID, employee_id: PEOPLE[0], category_id: null, nature: "reimbursement", amount: String(amount),
      incurred_on: `${PERIOD}-${day}`, period: PERIOD, note, status, advance_id: null, ...extra,
    })
    fake.db.expense_claims = [
      claim("x1", 300, "12", "停車費", "settled"),
      claim("x2", 50, "05", "油資", "submitted"),
      claim("x3", 999, "06", "被退回", "rejected"),
      claim("x4", 500, "07", "定額補貼", "settled", { nature: "allowance" }),
      claim("x5", 800, "08", "預支沖銷", "settled", { advance_id: "adv-1" }),
      claim("x6", 70, "09", "別人的", "settled", { employee_id: PEOPLE[1] }),
    ]
    const sheet = await loadSheet(TENANT_ID, SHEET_OF(1))
    const expected = [
      { date: `${PERIOD}-05`, amount: 50, description: "油資", project: null, pending: true },
      { date: `${PERIOD}-12`, amount: 300, description: "停車費", project: null, pending: false },
    ]
    expect((await sheetViewFromRow(TENANT_ID, sheet, { includeMoney: true })).expenseItems).toEqual(expected)
    // 主管審核／會計（看不到金額）不帶、也不查報銷；本人查自己的月表（路由 includeExpenses）才帶。
    fake.reads.length = 0
    expect(await sheetViewFromRow(TENANT_ID, sheet, { includeMoney: false })).not.toHaveProperty("expenseItems")
    expect(fake.reads).not.toContain("expense_claims")
    expect((await sheetViewFromRow(TENANT_ID, sheet, { includeMoney: false, includeExpenses: true })).expenseItems).toEqual(expected)
    const mine = await get(`/attendance-sheets/${SHEET_OF(1)}`, "u-hr")
    expect(mine.body.sheet.expenseItems).toEqual(expected)
    fake.injectError({ table: "expense_claims", action: "select", error: { message: "claims down" } })
    const degraded = await sheetViewFromRow(TENANT_ID, sheet, { includeMoney: true })
    expect(degraded).not.toHaveProperty("expenseItems")
    expect(degraded.days.length).toBeGreaterThan(0)
  })

  it("個人開關、薪資制度、身分類別讀不到 → 照公司規則，不丟錯", async () => {
    const sheet = await loadSheet(TENANT_ID, SHEET_OF(1))
    const normal = await sheetViewFromRow(TENANT_ID, sheet, { includeMoney: false })
    for (let i = 0; i < 3; i += 1) fake.injectError({ table: "employees", action: "select", error: { message: "employees down" }, skip: 1 })
    const degraded = await sheetViewFromRow(TENANT_ID, sheet, { includeMoney: false })
    expect(degraded).toEqual(normal)
  })
})

describe("全員匯出", () => {
  it("一人一 sheet 的順序照清單；內容與逐張組表逐字相同；沒有金額的人也一樣", async () => {
    await freeze(4)
    const order = (await listSheets(TENANT_ID, { period: PERIOD })).map((i) => i.id)
    const layoutContext = await loadSheetLayoutContext(TENANT_ID, PERIOD, [...PEOPLE, HR, MGR], true)
    const expected = []
    for (const id of order) expected.push(await getSheetView(TENANT_ID, id, { includeMoney: true, layoutContext }))
    // 每次讀月表的延遲不同：先開始的不一定先完成。
    const original = supabaseAdmin.from
    let n = 0
    const spy = vi.spyOn(supabaseAdmin, "from").mockImplementation(((table: string) => {
      const builder = original(table) as unknown as { maybeSingle: () => Promise<unknown> }
      if (table === "attendance_sheets") {
        const maybeSingle = builder.maybeSingle
        const wait = (7 - (n++ % 7)) * 3
        builder.maybeSingle = async () => (await new Promise((r) => setTimeout(r, wait)), maybeSingle())
      }
      return builder
    }) as never)
    const res = await get(`/attendance-sheets/export.xlsx?period=${PERIOD}`, "u-hr")
    spy.mockRestore()
    expect(res.status).toBe(200)
    expect(order).toHaveLength(9) // 7 人＋HR、主管本人
    expect(built.views.map((v) => v.id)).toEqual(order)
    expect(JSON.stringify(built.views)).toBe(JSON.stringify(expected))
  })

  it("mapLimit：同時不超過上限、照輸入順序回傳、丟最前面那個錯誤、失敗後不再開新的", async () => {
    let running = 0
    let peak = 0
    const out = await mapLimit([5, 1, 4, 2, 3, 0], 3, async (ms, i) => {
      peak = Math.max(peak, ++running)
      await new Promise((r) => setTimeout(r, ms * 3))
      running -= 1
      return i
    })
    expect([out, peak]).toEqual([[0, 1, 2, 3, 4, 5], 3])
    const started: number[] = []
    const failing = mapLimit([20, 1, 1, 1, 1], 2, async (ms, i) => {
      started.push(i)
      await new Promise((r) => setTimeout(r, ms))
      if (i < 2) throw new Error(`e${i}`)
    })
    await expect(failing).rejects.toThrow("e0")
    expect(started).toEqual([0, 1])
    expect(await mapLimit([], 5, async () => 1)).toEqual([])
  })
})

describe("出勤統計表資料", () => {
  const load = (n: number, includeMoney = true) => loadStatementData(TENANT_ID, PEOPLE[n - 1]!, PERIOD, { includeMoney })

  it("員工不存在 → null；員工列讀取失敗 → 丟錯；個人加班門檻照個人值", async () => {
    expect(await loadStatementData(TENANT_ID, "b1000000-0000-4000-8000-000000000999", PERIOD, { includeMoney: true })).toBeNull()
    const data = (await load(3))!
    expect(data.employee.name).toBe("測試p3")
    expect(data.rules!.overtime.rounding!.minimumMinutes).toBe(60)
    expect((await load(1))!.rules!.overtime.rounding?.minimumMinutes).not.toBe(60)
    // 員工列、個人設定、欄位探測同時讀同一張表：全部失敗，才確定員工列那一次也失敗。
    for (let i = 0; i < 6; i += 1) fake.injectError({ table: "employees", action: "select", error: { message: "employees down" } })
    await expect(load(1)).rejects.toThrow("employees down")
  })
})
