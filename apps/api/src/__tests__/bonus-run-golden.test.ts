import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { bonusRunsRouter } from "../routes/bonus-runs.js"
import { resetBillingBonusQuarterProbe } from "../services/billing-bonus.js"
import { seedBonusGaps, TOKEN } from "./helpers/bonus-gap-fixtures.js"

/**
 * 獎金計算／建批次／送審／核准／發放／沖銷的完整輸出逐欄比對。
 * 快照檔是在「待補清單」上線**之前**的程式（7b788a84）產生的：這裡一變，就代表金額或發放流程被改到了。
 * 不要用 -u 更新，除非業主確認要改算法。
 */
const app = express()
app.use(express.json())
app.use(bonusRunsRouter)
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
const call = (method: "get" | "post", path: string, token: string, body: object = {}) =>
  method === "get" ? request(server).get(path).set("Authorization", `Bearer ${token}`) : request(server).post(path).set("Authorization", `Bearer ${token}`).send(body)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T04:00:00.000Z") })
  resetBillingBonusQuarterProbe()
  seedBonusGaps()
})
afterEach(() => vi.useRealTimers())

it("試算 → 建立 → 送審 → 核准 → 發放 → 沖銷 → 沖銷發放，每一步輸出與改前逐欄相同", async () => {
  const steps: Record<string, unknown> = {}
  const step = async (name: string, res: request.Test, status: number) => {
    const r = await res
    expect(r.status, `${name}: ${JSON.stringify(r.body).slice(0, 300)}`).toBe(status)
    steps[name] = r.body
    return r.body
  }
  await step("preview", call("post", "/bonus-runs/preview", TOKEN.pa, { asOf: "2026-12-27" }), 200)
  await step("preview-hr", call("post", "/bonus-runs/preview", TOKEN.hr, { asOf: "2026-12-27" }), 200)
  const created = await step("create", call("post", "/bonus-runs", TOKEN.hr, { asOf: "2026-12-27", label: "2026-Q4" }), 201)
  const id = created.run.id as string
  await step("submit", call("post", `/bonus-runs/${id}/submit`, TOKEN.hr), 200)
  await step("approve", call("post", `/bonus-runs/${id}/approve`, TOKEN.boss), 200)
  await step("pay", call("post", `/bonus-runs/${id}/pay`, TOKEN.hr, { paidOn: "2026-12-27" }), 200)
  const rev = await step("reverse", call("post", `/bonus-runs/${id}/reverse`, TOKEN.hr, { reason: "測試沖銷" }), 201)
  await step("reverse-submit", call("post", `/bonus-runs/${rev.run.id}/submit`, TOKEN.hr), 200)
  await step("reverse-approve", call("post", `/bonus-runs/${rev.run.id}/approve`, TOKEN.boss), 200)
  await step("reverse-pay", call("post", `/bonus-runs/${rev.run.id}/pay`, TOKEN.hr, { paidOn: "2026-12-27" }), 200)
  await step("preview-after", call("post", "/bonus-runs/preview", TOKEN.pa, { asOf: "2026-12-27" }), 200)
  await expect(`${JSON.stringify(steps, null, 1)}\n`).toMatchFileSnapshot("./__snapshots__/bonus-run-golden.json")
})
