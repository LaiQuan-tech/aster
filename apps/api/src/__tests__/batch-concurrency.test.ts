import { appendFileSync } from "node:fs"
import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：記憶體版 supabase（每個查詢延遲不同），不連任何 DB。識別碼、名稱都是假值（repo 是公開的）。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/latency-supabase.js")).latencySupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { attendanceSheetsRouter } from "../routes/attendance-sheets.js"
import { requestsRouter } from "../routes/requests.js"
import { resetVendorSchemaCompatForTests, vendorsRouter } from "../routes/vendors.js"
import { generateSheets } from "../services/attendance-sheets.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"
import { latency } from "./helpers/latency-supabase.js"
import { EMP, leave, REQ, seedRequests, step, TOKEN, TYPE } from "./helpers/request-fixtures.js"
import { PEOPLE, PERIOD, seedSheets, SHEET_OF } from "./helpers/sheet-fixtures.js"

/**
 * 2026-12-28 批次並行化：回應內容、回應順序、寫進資料庫的結果都與逐筆處理相同。
 * 設 GOLDEN_OUT=/某個/檔案 會把每個情境的回應與資料寫出來，拿去和改動前的程式比對。
 */
const app = express()
app.use(express.json())
app.use(attendanceSheetsRouter, requestsRouter, vendorsRouter)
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
beforeEach(() => {
  fake.reset()
  latency.reset()
  resetColumnProbeCache()
  resetVendorSchemaCompatForTests()
})

const post = (path: string, token: string, body: object) => request(server).post(path).set("Authorization", `Bearer ${token}`).send(body)
const get = (path: string, token: string) => request(server).get(path).set("Authorization", `Bearer ${token}`)

/** 去掉每次都不同的流水號與時間，列照內容排序（寫入先後不影響比對）。 */
const VOLATILE = /"(id|\w+_at|updated_at|computed_at|computedAt|\w+At)":("[^"]*"|null),?/g
const rowsOf = (table: string) => (fake.db[table] ?? []).map((r) => JSON.stringify(r).replace(VOLATILE, "").replace(/00000000-0000-4000-8000-\d{12}/g, "#")).sort()
function golden(label: string, body: unknown, tables: string[] = []): void {
  const out = { label, body: JSON.stringify(body).replace(/"(computedAt|computed_at)":"[^"]*",?/g, ""), db: Object.fromEntries(tables.map((t) => [t, rowsOf(t)])) }
  if (process.env.GOLDEN_OUT) appendFileSync(process.env.GOLDEN_OUT, `${JSON.stringify(out)}\n`)
}
const SHEET_TABLES = ["attendance_sheets", "attendance_sheet_days", "attendance_sheet_snapshots", "beyond_cap_settlements", "overtime_beyond_cap_settlements", "notifications"]
const sheet = (n: number) => fake.db.attendance_sheets!.find((s) => s.id === SHEET_OF(n)) as Row

describe("產生月表", () => {
  it("每個人都算好，結果與重跑一次相同", async () => {
    seedSheets()
    fake.db.attendance_sheets = []
    const res = await post("/attendance-sheets/generate", "u-hr", { period: PERIOD })
    expect(res.status).toBe(200)
    const employees = new Set(fake.db.attendance_sheets!.map((s) => s.employee_id))
    for (const p of PEOPLE) expect(employees.has(p)).toBe(true)
    // 每張剛好 30 天、沒有重複。
    for (const s of fake.db.attendance_sheets!) {
      const days = fake.db.attendance_sheet_days!.filter((d) => d.sheet_id === s.id).map((d) => d.work_date)
      expect(new Set(days).size).toBe(30)
      expect(days).toHaveLength(30)
    }
    golden("generate", { status: res.status, keys: Object.keys(res.body) }, SHEET_TABLES)
    const before = rowsOf("attendance_sheet_days")
    expect((await post("/attendance-sheets/generate", "u-hr", { period: PERIOD })).status).toBe(200)
    expect(rowsOf("attendance_sheet_days")).toEqual(before)
  })

  it("已送出的略過、順序不變", async () => {
    seedSheets()
    for (const n of [2, 5, 6]) sheet(n).status = "submitted"
    const res = await post("/attendance-sheets/generate", "u-hr", { period: PERIOD })
    golden("generate-skip", res.body, SHEET_TABLES)
    expect(res.status).toBe(200)
  })

  it("其中一張寫入失敗：回報那個錯誤；排除後重跑補齊", async () => {
    seedSheets()
    fake.checks.attendance_sheet_days = (row) => (row.sheet_id === SHEET_OF(4) ? "第四張故障" : null)
    await expect(generateSheets({ tenantId: TENANT_ID, period: PERIOD })).rejects.toThrow("第四張故障")
    delete fake.checks.attendance_sheet_days
    await generateSheets({ tenantId: TENANT_ID, period: PERIOD })
    const recovered = rowsOf("attendance_sheet_days")
    fake.reset()
    seedSheets()
    await generateSheets({ tenantId: TENANT_ID, period: PERIOD })
    expect(recovered).toEqual(rowsOf("attendance_sheet_days"))
  })
})

describe("月表批次核准／代送", () => {
  /** 大家都準時上下班，沒有異常。 */
  const cleanMonth = async () => {
    seedSheets()
    fake.db.punch_records = []
    fake.db.employees!.forEach((e) => (e.hire_date = "2026-07-01"))
    await generateSheets({ tenantId: TENANT_ID, period: PERIOD })
    fake.db.employees!.forEach((e) => (e.hire_date = "2021-01-01"))
    for (const d of fake.db.attendance_sheet_days!) Object.assign(d, { anomalies: [] })
    for (const s of fake.db.attendance_sheets!) s.month_anomalies = []
  }
  const order = [7, 3, 1, 6, 2, 5, 4]

  it("批次核准：回應照送出順序；一張寫入失敗、一張狀態不對，其他照常", async () => {
    await cleanMonth()
    for (const n of order) if (n !== 5) sheet(n).status = "manager_reviewed"
    fake.checks.attendance_sheets = (row) => (row.id === SHEET_OF(6) && row.status === "approved" ? "第六張故障" : null)
    const res = await post("/attendance-sheets/batch-approve", "u-hr", { period: PERIOD, sheetIds: order.map(SHEET_OF) })
    expect(res.status).toBe(200)
    golden("batch-approve", res.body, SHEET_TABLES)
    expect(res.body.approved.map((a: { id: string }) => a.id)).toEqual([7, 3, 1, 2, 4].map(SHEET_OF))
    expect(res.body.skipped.map((s: { id: string }) => s.id)).toEqual([5, 6].map(SHEET_OF))
    expect(fake.db.attendance_sheets!.filter((s) => s.status === "approved")).toHaveLength(5)
    expect(sheet(6).status).toBe("manager_reviewed")
    // 每張各自一份快照，序號從 1 起。
    const snaps = fake.db.attendance_sheet_snapshots ?? []
    expect(new Set(snaps.map((s) => `${s.sheet_id}|${s.seq}`)).size).toBe(snaps.length)
  })

  it("批次代送＋自動核准：與逐張處理相同", async () => {
    await cleanMonth()
    sheet(2).status = "manager_reviewed"
    sheet(3).status = "submitted"
    fake.checks.attendance_sheets = (row) => (row.id === SHEET_OF(1) && row.status !== "draft" ? "第一張故障" : null)
    const res = await post("/attendance-sheets/batch-submit", "u-hr", { period: PERIOD, sheetIds: order.map(SHEET_OF), autoApprove: true })
    expect(res.status).toBe(200)
    golden("batch-submit", res.body, SHEET_TABLES)
    expect(sheet(1).status).toBe("draft")
    expect(sheet(7).status).not.toBe("draft")
  })
})

describe("假單批次簽核", () => {
  it("不同申請人交錯、一張丟錯、一張不是自己的關卡：回應照送出順序，同一申請人照順序處理", async () => {
    seedRequests()
    // 三位申請人各兩張，都在主管關。
    const people = [EMP.staff, EMP.staff2, EMP.hr2]
    fake.db.leave_requests = [11, 12, 13, 14, 15, 16].map((n) => leave(n, people[(n - 11) % 3]!, TYPE.personal))
    fake.db.approval_steps = [11, 12, 13, 14, 15, 16].map((n) => step(n, 1, n === 13 ? EMP.boss : EMP.mgr, n === 13 ? { candidate_emp_ids: [EMP.boss] } : {}))
    fake.db.request_attachments = []
    fake.checks.leave_requests = (row) => (row.id === REQ(12) && row.status === "approved" ? "這張故障" : null)
    const ids = [15, 11, 13, 12, 16, 14].map(REQ)
    const started: string[] = []
    const track = fake.checks.leave_requests
    fake.checks.leave_requests = (row) => (row.status === "approved" && !started.includes(row.id) && started.push(row.id), track(row))
    const res = await post("/requests/batch-decision", TOKEN.mgr, { action: "approve", ids })
    expect(res.status).toBe(200)
    golden("batch-decision", res.body, ["leave_requests", "approval_steps", "leave_balances", "notifications"])
    expect(res.body.results.map((r: { id: string }) => r.id)).toEqual(ids)
    expect(res.body.results.map((r: { ok: boolean }) => r.ok)).toEqual([true, true, false, false, true, true])
    // 同一人的 11、14：照送出順序 11 先。
    expect(started.indexOf(REQ(11))).toBeLessThan(started.indexOf(REQ(14)))
  })

  it("申請人查不到（讀取失敗）→ 整批照順序逐張處理", async () => {
    seedRequests()
    fake.injectError({ table: "leave_requests", action: "select", error: { code: "XX000", message: "暫時讀不到" } })
    const res = await post("/requests/batch-decision", TOKEN.mgr, { action: "reject", comment: "測試", ids: [REQ(6), REQ(1)] })
    expect(res.body).toMatchObject({ ok: 2, failed: 0 })
  })
})

describe("送單前置檢查：同時違反幾項時，先回的錯誤不變", () => {
  const day = (d: number, h = "01") => `2027-06-${String(d).padStart(2, "0")}T${h}:00:00.000Z`
  const days = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ date: day(from + i).slice(0, 10), startTime: "09:00", endTime: "17:00", hours: 8 }))
  const cases: Array<[string, Row]> = [
    ["跨日沒有逐日時段", { kind: "leave", leaveTypeId: TYPE.annual, startAt: day(1), endAt: day(20, "09"), hours: 160, reason: "測試" }],
    ["特休額度不足＋重疊", { kind: "leave", leaveTypeId: TYPE.annual, startAt: day(1), endAt: day(14, "09"), hours: 112, reason: "測試", segments: days(1, 14) }],
    ["特休額度不足", { kind: "leave", leaveTypeId: TYPE.annual, startAt: day(10), endAt: day(23, "09"), hours: 112, reason: "測試", segments: days(10, 23) }],
    ["特休正常", { kind: "leave", leaveTypeId: TYPE.annual, startAt: day(21), endAt: day(21, "09"), hours: 8, reason: "測試" }],
    ["沒有假別", { kind: "leave", startAt: day(21), endAt: day(21, "09"), hours: 8 }],
    ["假別不存在", { kind: "leave", leaveTypeId: REQ(99), startAt: day(21), endAt: day(21, "09"), hours: 8 }],
    ["家庭照顧假", { kind: "leave", leaveTypeId: TYPE.family, startAt: day(22), endAt: day(22, "09"), hours: 8, reason: "測試" }],
    ["加班超過上限", { kind: "ot", startAt: day(23, "10"), endAt: day(23, "16"), hours: 6, payout: "pay", reason: "測試" }],
    ["加班正常", { kind: "ot", startAt: day(23, "10"), endAt: day(23, "12"), hours: 2, payout: "pay", reason: "測試" }],
    ["加班時數不符", { kind: "ot", startAt: day(23, "10"), endAt: day(23, "12"), hours: 9, payout: "pay" }],
    ["加班月累計超過＋重疊", { kind: "ot", startAt: day(25, "10"), endAt: day(25, "14"), hours: 4, payout: "pay", reason: "測試" }],
    ["加班重疊", { kind: "ot", startAt: day(25, "10"), endAt: day(25, "13"), hours: 3, payout: "comp_time", reason: "測試" }],
  ]
  for (const closed of [false, true]) {
    for (const [name, body] of cases) {
      it(`${name}${closed ? "＋已結算月" : ""}`, async () => {
        seedRequests()
        fake.db.leave_requests!.push(leave(25, EMP.staff, null, { kind: "ot", status: "approved", start_at: day(25, "10"), end_at: day(25, "13"), hours: 3, segments: null, payout: "pay" }))
        if (name.includes("月累計"))
          for (const d of [1, 2, 3, 4, 7, 8, 9, 10, 11, 14, 15, 16]) fake.db.leave_requests!.push({ ...leave(d, EMP.staff, null, { kind: "ot", status: "approved", start_at: day(d, "10"), end_at: day(d, "14"), hours: 4, segments: null, payout: "pay" }), id: REQ(100 + d) })
        if (closed) fake.db.period_closes = [{ id: "pc", tenant_id: TENANT_ID, period: "2027-06", status: "closed" }]
        const res = await post("/requests", TOKEN.staff, body)
        golden(`submit ${name} ${closed}`, { status: res.status, body: JSON.parse(JSON.stringify(res.body).replace(/00000000-0000-4000-8000-\d{12}/g, "#")) }, ["leave_requests", "approval_steps", "notifications"])
        // 測試用的 app 沒有掛正式的錯誤處理，已結算月以例外訊息呈現。
        if (res.status === 500) expect(res.body.error).toBe("period_closed: 2027-06")
        if (closed) expect(res.status).not.toBe(201)
      })
    }
  }
})

describe("廠商名冊", () => {
  const V = (n: number) => `f1000000-0000-4000-8000-${String(n).padStart(12, "0")}`
  const vendor = (n: number, name: string, over: Row = {}): Row => ({
    id: V(n), tenant_id: TENANT_ID, name, short_name: null, contact_name: null, category: null, tax_id: null, phone: null, mobile: null, sub_category: null, roster_kind: "supplier",
    deleted_at: null, bank_account: `000${n}`, sort_order: null, contacts: null, bank_verified_at: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...over,
  })
  const seed = () => {
    seedSheets()
    fake.db.vendors = [
      vendor(1, "丙測試", { sort_order: 2, bank_verified_at: "2026-02-01T00:00:00Z" }),
      vendor(2, "甲測試", { contacts: [{ name: "第一窗口" }, { name: "特殊窗口" }] }),
      vendor(3, "乙測試", { sort_order: 1 }),
      vendor(4, "丁特殊"),
      vendor(5, "已刪除", { deleted_at: "2026-03-01T00:00:00Z" }),
    ]
    fake.db.vendor_bank_change_requests = [{ id: "vb1", tenant_id: TENANT_ID, vendor_id: V(3), status: "pending" }]
  }
  const paths = ["/vendors", "/vendors?bankVerified=1", `/vendors?q=${encodeURIComponent("特殊")}`, `/vendors?bankVerified=1&q=${encodeURIComponent("特殊")}`]
  const gaps: Record<string, string[]> = {
    全部欄位都有: [],
    "0200 沒套": ["vendors.sort_order"],
    "0201 沒套": ["vendors.contacts"],
    "0104 沒套": ["vendors.bank_verified_at"],
    "0076 沒套": ["vendors.roster_kind"],
    "0041、0076 都沒套": ["vendors.roster_kind", "vendors.bank_name"],
  }
  for (const [gap, missing] of Object.entries(gaps)) {
    for (const path of paths) {
      for (const token of ["u-hr", "p1"]) {
        it(`${gap} ${decodeURIComponent(path)} ${token}`, async () => {
          seed()
          for (const c of missing) latency.missing.add(c)
          const res = await get(path, token)
          expect(res.status).toBe(200)
          golden(`vendors ${gap} ${path} ${token}`, res.body)
          const ids = res.body.vendors.map((v: { id: string }) => v.id)
          expect(ids).not.toContain(V(5))
          if (!path.includes("q=")) expect(ids.slice(0, 2)).toEqual(missing.includes("vendors.sort_order") ? expect.anything() : [V(3), V(1)])
          else if (!missing.includes("vendors.contacts")) expect(ids).toEqual([V(4), V(2)])
        })
      }
    }
  }

  it("一般名冊：廠商表只查一次（探測除外）；其他錯誤照樣 500", async () => {
    seed()
    await get("/vendors?bankVerified=1", "u-hr")
    fake.reads.length = 0
    await get("/vendors?bankVerified=1", "u-hr")
    expect(fake.reads.filter((t) => t === "vendors")).toHaveLength(1)
    fake.injectError({ table: "vendors", action: "select", error: { code: "XX000", message: "壞了" } })
    const res = await get("/vendors", "u-hr")
    expect(res.status).toBe(500)
    expect(res.body.error).toContain("壞了")
  })
})
