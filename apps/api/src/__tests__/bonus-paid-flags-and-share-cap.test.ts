import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../services/project-bonus-recompute.js", () => ({ recomputeDraftRunsAfterWrite: async () => {} }))

import { billingsRouter } from "../routes/billings.js"
import { projectsRouter } from "../routes/projects.js"
import { resetBillingBonusQuarterProbe } from "../services/billing-bonus.js"
import { BID, EMP, paidRun, PID, RUN_Q1, runItem, seedBonusGaps, TOKEN, type GapCode } from "./helpers/bonus-gap-fixtures.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/** 撤銷入帳前的「獎金已發」旗標；單一成員趴數合計上限。全部假資料。 */
const app = express()
app.use(express.json())
app.use(billingsRouter)
app.use(projectsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
let server: Server
beforeAll(async () => {
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s))
  })
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})
const call = (method: "get" | "post" | "patch", path: string, token: string, body: object = {}) => {
  const r = request(server)[method](path).set("Authorization", `Bearer ${token}`)
  return method === "get" ? r : r.send(body)
}

beforeEach(() => {
  resetBillingBonusQuarterProbe()
  seedBonusGaps()
})

describe("期程回應的 bonusPaid", () => {
  const schedule = async (code: GapCode, token: string = TOKEN.hr) => {
    const res = await call("get", `/projects/${PID[code]}/billings`, token)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    return res.body
  }

  it("比例制發過＝project true；沒發過＝false；沖銷後淨額 0＝false", async () => {
    expect((await schedule("FULLY-PAID")).bonusPaid).toEqual({ project: true, billingIds: [] })
    expect((await schedule("OK")).bonusPaid).toEqual({ project: false, billingIds: [] })
    fake.db.bonus_runs.push(paidRun("dd000000-0000-4000-8000-000000000002", "2026-Q1-沖銷", "2026-03-31", "2026-04-11", { kind: "reversal", reverses_run_id: RUN_Q1 }))
    fake.db.bonus_run_items.push(runItem("dd000000-0000-4000-8000-000000000002", "FULLY-PAID", EMP.a, -10_500, 100_000))
    expect((await schedule("FULLY-PAID")).bonusPaid.project).toBe(false)
  })

  it("每期款發過＝列出那一期；會計看得到旗標但沒有任何獎金金額", async () => {
    fake.db.bonus_run_billing_items.push({ id: "bi-1", tenant_id: TENANT_ID, run_id: RUN_Q1, project_id: PID.DUAL, billing_id: BID("DUAL", 1), employee_id: EMP.a, amount: "2345", bonus_paid_on: "2026-03-31", snapshot: null })
    const body = await schedule("DUAL", TOKEN.acct)
    expect(body.bonusPaid).toEqual({ project: false, billingIds: [BID("DUAL", 1)] })
    expect(JSON.stringify(body)).not.toContain("2345")
  })

  it("撤銷入帳的行為不變：照樣成功、欄位清空，只多回旗標", async () => {
    const res = await call("post", `/billings/${BID("FULLY-PAID", 1)}/unreceive`, TOKEN.hr, { reason: "測試" })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.bonusPaid.project).toBe(true)
    expect(fake.db.project_billings.find((b) => b.id === BID("FULLY-PAID", 1))).toMatchObject({ received_on: null, received_amount: null })
  })
})

describe("單一成員趴數合計上限 100%", () => {
  const members = (code: GapCode) => (fake.db.project_members as Row[]).filter((m) => m.project_id === PID[code])
  // 趴數上限與「已有入帳要複製新階段」（I-2，project-share-lock.test.ts）是兩件事：這裡用還沒入帳的案子測上限。
  beforeEach(() => {
    for (const b of fake.db.project_billings as Row[]) Object.assign(b, { received_on: null, received_amount: null })
  })
  // 路由以 uuid 之外的 id 也能比對：假資料的成員 id 是字串。
  const patch = (code: GapCode, id: string, body: object) => call("patch", `/projects/${PID[code]}/members/${id}`, TOKEN.boss, body)

  it("新增：合計剛好 100 可以；超過 400 且沒寫入；加 0% 不擋", async () => {
    const add = (employeeId: string, sharePct: number) => call("post", `/projects/${PID.UNDER}/members`, TOKEN.boss, { employeeId, sharePct })
    const over = await add(EMP.mgr, 21)
    expect([over.status, over.body.error]).toEqual([400, "share_pct_exceeds_100"])
    expect(members("UNDER")).toHaveLength(2)
    expect((await add(EMP.mgr, 20)).status).toBe(201)
    expect((await add(EMP.acct, 0)).status).toBe(201)
  })

  it("已超過的舊資料：調低、不變、改角色、加 0% 都放行；再調高才擋", async () => {
    const [a] = members("OVER") // 70＋40
    expect((await patch("OVER", a.id as string, { sharePct: 71 })).body.error).toBe("share_pct_exceeds_100")
    expect(a.share_pct).toBe("70")
    for (const body of [{ sharePct: 70 }, { roleInProject: "support" }, { sharePct: 65 }]) expect((await patch("OVER", a.id as string, body)).status, JSON.stringify(body)).toBe(200)
    // HR 維護名單要有「專案分潤」檢視權（權限總覽預設關閉）。
    const tenant = fake.db.tenants[0] as Row
    tenant.features = { ...tenant.features, permissionMatrix: { "projects.profitShare": { hr_admin: "view" } } }
    expect((await call("post", `/projects/${PID.OVER}/members`, TOKEN.hr, { employeeId: EMP.mgr })).status).toBe(201)
  })

  it("調整：不把自己的舊趴數重複算進去", async () => {
    const [a] = members("UNDER") // 50＋30
    expect((await patch("UNDER", a.id as string, { sharePct: 70 })).status).toBe(200)
    expect((await patch("UNDER", a.id as string, { sharePct: 70.5 })).status).toBe(400)
  })
})
