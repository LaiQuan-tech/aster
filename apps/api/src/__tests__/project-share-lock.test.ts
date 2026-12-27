import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * I-2（2026-12-27）中途加人／改趴數防追溯：已有入帳且設過分潤的案，不能直接改分潤（老闆也一樣），
 * 要複製新階段。fake-supabase，不連 DB；全部假資料。OK＝已入帳＋甲 60／乙 40；NO-RECEIPT＝還沒入帳。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../services/project-bonus-recompute.js", () => ({ recomputeDraftRunsAfterWrite: async () => {} }))

import { projectsRouter } from "../routes/projects.js"
import { shareChangeLocked, shareConfigured } from "../services/project-share-lock.js"
import { BID, EMP, PID, seedBonusGaps, TOKEN, type GapCode } from "./helpers/bonus-gap-fixtures.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(projectsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
const call = (method: "get" | "post" | "put" | "patch" | "delete", path: string, body?: object, token: string = TOKEN.boss) => {
  const r = request(app)[method](path).set("Authorization", `Bearer ${token}`)
  return body ? r.send(body) : r
}
const members = (code: GapCode) => (fake.db.project_members as Row[]).filter((m) => m.project_id === PID[code])
const memberOf = (code: GapCode, emp: string) => members(code).find((m) => m.employee_id === emp) as Row
const LOCKED = [409, "share_change_requires_new_stage"]
const rpcs = () => fake.rpcCalls.filter((c) => c.name === "apply_project_share_revision").length
// 路由檢查成員 id 是 uuid；假資料的 id 是字串，整批版本改用 employeeId 對人（不帶 memberId）。
const revision = (code: GapCode, rows: Array<[string, number]>, bonusRatePct = 10) =>
  call("put", `/projects/${PID[code]}/share-revision`, {
    reason: "測試", bonusRatePct, members: rows.map(([employeeId, sharePct]) => ({ employeeId, roleInProject: "member", sharePct })),
  })

beforeEach(() => {
  seedBonusGaps()
  fake.rpcHandlers.apply_project_share_revision = (args) => ({
    data: { change_set_id: "cs-1", bonus_rate_pct: args.p_bonus_rate_pct, member_count: (args.p_members as unknown[]).length }, error: null,
  })
})

describe("shareConfigured", () => {
  const p = { id: "p", share_mode: "pool_pct", bonus_pool: null, bonus_rate_pct: "10" }
  it("有人有份而且有獎金可分才算設定過", () => {
    expect(shareConfigured(p, [{ share_pct: "10", share_amount: null }])).toBe(true)
    expect(shareConfigured(p, [{ share_pct: "0", share_amount: null }])).toBe(false)
    expect(shareConfigured({ ...p, bonus_rate_pct: null }, [{ share_pct: "10", share_amount: null }])).toBe(false)
    expect(shareConfigured({ ...p, bonus_rate_pct: null, bonus_pool: "500" }, [{ share_pct: "10", share_amount: null }])).toBe(true)
    expect(shareConfigured({ ...p, share_mode: "fixed_amount" }, [{ share_pct: null, share_amount: "500" }])).toBe(true)
  })
})

describe("已有入帳且設過分潤：直接改一律 409，資料不動", () => {
  it("加有趴數的人、改趴數、移除有趴數的人", async () => {
    const before = structuredClone(members("UNDER"))
    const id = memberOf("UNDER", EMP.a).id as string
    const results = [
      await call("post", `/projects/${PID.UNDER}/members`, { employeeId: EMP.mgr, sharePct: 10 }),
      await call("patch", `/projects/${PID.UNDER}/members/${id}`, { sharePct: 40 }),
      await call("delete", `/projects/${PID.UNDER}/members/${id}`),
    ]
    expect(results.map((r) => [r.status, r.body.error])).toEqual([LOCKED, LOCKED, LOCKED])
    expect(results[0]!.body.message).toContain("複製新階段")
    expect(members("UNDER")).toEqual(before)
  })

  it("整批改（趴數、加人、獎金比例）與改獎金池", async () => {
    const results = [
      await revision("UNDER", [[EMP.a, 40], [EMP.b, 30]]),
      await revision("UNDER", [[EMP.a, 50], [EMP.b, 30], [EMP.mgr, 10]]),
      await revision("UNDER", [[EMP.a, 50], [EMP.b, 30]], 12),
      await call("patch", `/projects/${PID.UNDER}`, { bonusPool: 99_999 }),
    ]
    expect(results.map((r) => [r.status, r.body.error])).toEqual([LOCKED, LOCKED, LOCKED, LOCKED])
    expect(rpcs()).toBe(0)
  })
})

describe("不影響金額的維護照常", () => {
  it("加 0% 的人、換角色、整批送回原值", async () => {
    expect((await call("post", `/projects/${PID.UNDER}/members`, { employeeId: EMP.mgr, sharePct: 0 })).status).toBe(201)
    const patched = await call("patch", `/projects/${PID.UNDER}/members/${memberOf("UNDER", EMP.a).id}`, { roleInProject: "lead", sharePct: 50 })
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    const same = await revision("OK", [[EMP.a, 60], [EMP.b, 40]])
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    expect(rpcs()).toBe(1)
  })
})

describe("什麼時候不鎖", () => {
  const lockedOf = (code: GapCode) => shareChangeLocked(TENANT_ID, fake.db.projects!.find((p) => p.id === PID[code]) as never)

  it("還沒入帳 → 可以直接改", async () => {
    expect(await lockedOf("NO-RECEIPT")).toBe(false)
    const id = memberOf("NO-RECEIPT", EMP.a).id
    expect((await call("patch", `/projects/${PID["NO-RECEIPT"]}/members/${id}`, { sharePct: 40 })).status).toBe(200)
  })

  it("已入帳但從沒設過分潤（初次設定）→ 可以；設完就鎖", async () => {
    expect(await lockedOf("NOMEM")).toBe(false)
    expect((await call("post", `/projects/${PID.NOMEM}/members`, { employeeId: EMP.a, sharePct: 40 })).status).toBe(201)
    expect(await lockedOf("NOMEM")).toBe(true)
  })

  it("入帳撤銷、刪除或金額 0 → 不算有入帳；別的租戶的入帳不算；沒填金額的舊資料保守算有", async () => {
    const bill = fake.db.project_billings!.find((b) => b.id === BID("UNDER", 1))!
    const original = { ...bill }
    expect(await lockedOf("UNDER")).toBe(true)
    for (const over of [{ received_on: null, received_amount: null }, { deleted_at: "2026-11-01T00:00:00Z" }, { received_amount: "0" }, { tenant_id: "99999999-0000-4000-8000-000000000009" }]) {
      Object.assign(bill, original, over)
      expect(await lockedOf("UNDER"), JSON.stringify(over)).toBe(false)
    }
    Object.assign(bill, original, { received_amount: null })
    expect(await lockedOf("UNDER")).toBe(true)
  })

  it("GET members 回 shareLocked 給前端鎖欄位；看不到分潤的會計一律 false", async () => {
    const locked = async (code: GapCode, token: string) => (await call("get", `/projects/${PID[code]}/members`, undefined, token)).body.shareLocked
    expect(await locked("UNDER", TOKEN.boss)).toBe(true)
    expect(await locked("NO-RECEIPT", TOKEN.boss)).toBe(false)
    expect(await locked("UNDER", TOKEN.acct)).toBe(false)
  })
})
