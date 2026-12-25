import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。識別碼、名稱都是假值（repo 是公開的）。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { requestsRouter } from "../routes/requests.js"
import { attachLeaveBalances } from "../services/leave-balance-summary.js"
import { enrichRequestRows } from "../services/request-enrich.js"
import { withRequestExtras } from "../services/request-list-extras.js"
import { loadStatutoryInfo, mergeStatutoryInfo } from "../services/statutory-request-info.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"
import { EMP, leave, REQ, seedRequests, step, TOKEN, TYPE } from "./helpers/request-fixtures.js"

/** 2026-12-26 申請單讀取並行化：回應、錯誤優先序、扣款次數都要跟逐步讀的版本一樣。 */
const app = express()
app.use(express.json())
app.use(requestsRouter)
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
  resetColumnProbeCache()
  seedRequests()
})

const get = (path: string, token: string) => request(server).get(path).set("Authorization", `Bearer ${token}`)
const approve = (n: number, token: string, body: Row = {}) => request(server).post(`/requests/${REQ(n)}/approve`).set("Authorization", `Bearer ${token}`).send(body)
const requestRow = (n: number) => fake.db.leave_requests!.find((r) => r.id === REQ(n)) as Row
const annualUsed = () => Number(fake.db.leave_balances!.find((b) => b.leave_type_id === TYPE.annual)!.used)

describe("GET /requests/pending-approvals?countOnly=1", () => {
  const PATH = "/requests/pending-approvals"

  it.each([
    ["員工（沒有要簽的）", TOKEN.staff, []],
    // 自己的單（3）不算；只輪到主管那關的單算。
    ["主管", TOKEN.mgr, [1, 5, 6]],
    ["HR 覆核關候選（第一候選）", TOKEN.hr, [2]],
    ["HR 覆核關候選（不是第一候選）", TOKEN.hr2, [2]],
    ["設定的老闆（老闆關＋沒有老闆關的舊單）", TOKEN.boss, [4, 5, 9]],
    ["平台管理員代老闆（自己的單不算）", TOKEN.pa, [4, 5]],
    ["離職帳號", TOKEN.left, []],
    ["沒有員工資料的帳號", "u-nobody", []],
  ])("%s：count＝清單長度", async (_who, token, expected) => {
    const full = await get(PATH, token)
    const count = await get(`${PATH}?countOnly=1`, token)
    expect((full.body.requests as Row[]).map((r) => r.id)).toEqual(expected.map(REQ))
    expect(count.status).toBe(200)
    expect(count.body).toEqual({ requests: [], count: expected.length })
    // 沒帶參數的回應不多欄位。
    expect(Object.keys(full.body)).toEqual(["requests"])
  })

  it("改派候選人後兩邊一起變；只有 countOnly=1 才是計數", async () => {
    fake.db.approval_steps!.find((s) => s.request_id === REQ(1))!.candidate_emp_ids = [EMP.staff2]
    expect((await get(PATH, TOKEN.staff2)).body.requests).toHaveLength(1)
    expect((await get(`${PATH}?countOnly=1`, TOKEN.staff2)).body.count).toBe(1)
    expect(Object.keys((await get(`${PATH}?countOnly=0`, TOKEN.staff2)).body)).toEqual(["requests"])
  })

  it("計數不補齊顯示欄位；讀取失敗跟清單一樣回 500，不回 0", async () => {
    fake.reads.length = 0
    await get(`${PATH}?countOnly=1`, TOKEN.mgr)
    expect(fake.reads).not.toEqual(expect.arrayContaining(["request_attachments"]))
    expect(fake.reads).not.toEqual(expect.arrayContaining(["leave_balances"]))
    for (const q of ["", "?countOnly=1"]) {
      await get(PATH, TOKEN.mgr) // 欄位探測先跑完，錯誤才會落在真正的查詢上
      fake.injectError({ table: "approval_steps", action: "select", error: { message: "steps down" } })
      const res = await get(`${PATH}${q}`, TOKEN.pa)
      expect(res.status).toBe(500)
      expect(res.body.error).toContain("steps down")
    }
  })
})

describe("清單附加資訊", () => {
  const rows = () => fake.db.leave_requests as Parameters<typeof withRequestExtras>[1]

  it.each([
    ["HR", { hr: true }],
    ["主管（自己的單不附餘額）", { hr: false, only: (r: Row) => r.employee_id !== EMP.mgr }],
    ["不附餘額", undefined],
  ])("%s：與逐步補齊逐字相同（含鍵的順序）", async (_who, balances) => {
    const enriched = await enrichRequestRows(TENANT_ID, rows())
    const balanced = balances ? await attachLeaveBalances(TENANT_ID, enriched, balances as never) : enriched
    const expected = mergeStatutoryInfo(balanced, await loadStatutoryInfo(TENANT_ID, balanced))
    const actual = await withRequestExtras(TENANT_ID, rows(), balances as never)
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
    expect(JSON.stringify(actual)).not.toContain("statutory_split")
  })

  it("餘額、法定假讀不到 → 清單照回；顯示欄位讀不到 → 丟錯", async () => {
    fake.injectError({ table: "leave_balances", action: "select", error: { message: "balances down" } })
    const out = (await withRequestExtras(TENANT_ID, rows(), { hr: true })) as Row[]
    expect(out).toHaveLength(rows().length)
    expect(out[0]!.employee_name).toBe("測試staff")
    fake.injectError({ table: "departments", action: "select", error: { message: "departments down" } })
    await expect(withRequestExtras(TENANT_ID, rows(), { hr: true })).rejects.toThrow("departments down")
  })
})

describe("核准：讀取提早發出，錯誤優先序不變", () => {
  const closeJune = () => (fake.db.period_closes = [{ id: "pc1", tenant_id: TENANT_ID, period: "2027-06", status: "closed" }])
  const drain = () => (fake.db.leave_balances!.find((b) => b.leave_type_id === TYPE.annual)!.used = 80)

  it("自己的單 > 不是簽核人 > 已結算 > 額度不足", async () => {
    closeJune()
    drain()
    fake.db.leave_requests!.push(leave(10, EMP.mgr, TYPE.annual))
    fake.db.approval_steps!.push(step(10, 1, EMP.mgr))
    expect((await approve(10, TOKEN.mgr)).body).toEqual({ error: "own_request" })
    expect((await approve(1, TOKEN.staff2)).body).toEqual({ error: "not_current_approver" })
    const closed = await approve(1, TOKEN.mgr)
    expect([closed.status, closed.body]).toEqual([409, { error: "period_closed", period: "2027-06" }])
    fake.db.period_closes = []
    const short = await approve(1, TOKEN.mgr)
    expect([short.status, short.body.error]).toEqual([409, "leave_balance_insufficient"])
    expect(requestRow(1).status).toBe("pending")
    expect(fake.writes.filter((w) => w.table === "approval_steps")).toEqual([])
  })

  it("額度不足 > 缺附件；只剩缺附件才回 attachment_required", async () => {
    fake.db.leave_requests!.push(leave(11, EMP.staff, TYPE.proof))
    fake.db.approval_steps!.push(step(11, 1, EMP.mgr))
    fake.db.leave_balances!.push({ id: "b-p", tenant_id: TENANT_ID, employee_id: EMP.staff, leave_type_id: TYPE.proof, year: 2027, period_start: "2027-01-01", period_end: "2027-12-31", source: "manual", entitled: 4, used: 0, deferred: 0 })
    expect((await approve(11, TOKEN.mgr)).body.error).toBe("leave_balance_insufficient")
    fake.db.leave_balances!.find((b) => b.id === "b-p")!.entitled = 40
    expect((await approve(11, TOKEN.mgr)).body.error).toBe("attachment_required")
    fake.db.request_attachments!.push({ id: "att", tenant_id: TENANT_ID, request_id: REQ(11) })
    expect((await approve(11, TOKEN.mgr)).status).toBe(200)
  })

  it("後面的讀取都失敗，仍先回前面的錯誤（沒有未處理的 rejection）", async () => {
    for (const table of ["period_closes", "leave_balances", "salary_structures"]) {
      fake.injectError({ table, action: "select", error: { message: `${table} down` } })
    }
    expect((await approve(1, TOKEN.staff2)).body).toEqual({ error: "not_current_approver" })
    fake.reset()
    seedRequests()
    fake.injectError({ table: "period_closes", action: "select", error: { message: "period_closes down" } })
    fake.injectError({ table: "leave_balances", action: "select", error: { message: "balances down" } })
    const res = await approve(1, TOKEN.mgr)
    expect(res.status).toBe(500)
    expect(res.body.error).toContain("period_closes down")
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  it("現行關卡不存在 → 409；同一關兩列 → 500，不挑其中一列", async () => {
    requestRow(1).current_step = 3
    expect((await approve(1, TOKEN.mgr)).body).toEqual({ error: "current_step_not_found" })
    requestRow(1).current_step = 1
    fake.db.approval_steps!.push({ ...step(1, 1, EMP.mgr), id: "dup" })
    expect((await approve(1, TOKEN.mgr)).status).toBe(500)
    expect(requestRow(1).status).toBe("pending")
  })

  it("acted_by_emp_id 欄位還沒套用 → 退回看 approver_emp_id，仍擋同一人簽兩關", async () => {
    fake.db.approval_steps!.find((s) => s.request_id === REQ(2) && s.step_order === 1)!.approver_emp_id = EMP.hr
    fake.db.approval_steps!.find((s) => s.request_id === REQ(2) && s.step_order === 1)!.acted_by_emp_id = null
    await approve(1, TOKEN.staff2) // 欄位探測先跑完
    fake.injectError({ table: "approval_steps", action: "select", error: { message: "column approval_steps.acted_by_emp_id does not exist", code: "42703" } })
    expect((await approve(2, TOKEN.hr)).body).toEqual({ error: "already_signed_step" })
    expect((await approve(2, TOKEN.hr2)).status).toBe(200)
  })

  it("關卡在讀到申請單之後才讀（已推進時前一關的簽核人一定看得到）", async () => {
    const order: string[] = []
    const original = supabaseAdmin.from.bind(supabaseAdmin)
    const spy = vi.spyOn(supabaseAdmin, "from").mockImplementation(((table: string) => {
      const builder = original(table) as unknown as { maybeSingle: () => Promise<unknown> }
      if (table === "approval_steps") order.push("steps")
      if (table === "leave_requests") {
        const maybeSingle = builder.maybeSingle
        builder.maybeSingle = async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
          const out = await maybeSingle()
          order.push("request")
          return out
        }
      }
      return builder
    }) as never)
    const res = await approve(2, TOKEN.hr)
    spy.mockRestore()
    expect(res.status).toBe(200)
    // 鎖外一次、鎖內重讀一次，之後才讀關卡（最前面的 steps 是欄位探測）。
    expect(order.filter((x, i) => x === "request" || i > 0).slice(0, 3)).toEqual(["request", "request", "steps"])
  })
})

describe("重複核准只扣一次", () => {
  it("先後按兩次", async () => {
    expect((await approve(1, TOKEN.mgr)).body).toMatchObject({ status: "approved" })
    const again = await approve(1, TOKEN.mgr)
    expect([again.status, again.body]).toEqual([409, { error: "not_pending" }])
    expect(annualUsed()).toBe(16)
  })

  it("同時按三次", async () => {
    fake.uniques.leave_approval_locks = [["tenant_id", "employee_id"]]
    const res = await Promise.all([approve(1, TOKEN.mgr), approve(1, TOKEN.mgr), approve(1, TOKEN.mgr)])
    expect(res.map((r) => r.status).sort()).toEqual([200, 409, 409])
    expect(annualUsed()).toBe(16)
    expect((fake.db.notifications ?? []).filter((n) => n.employee_id === EMP.staff)).toHaveLength(1)
    expect(fake.db.leave_approval_locks ?? []).toEqual([])
  })
})
