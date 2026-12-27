import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { setPageSizeForTests } from "../lib/select-all-pages.js"
import { bonusRunsRouter } from "../routes/bonus-runs.js"
import { resetBillingBonusQuarterProbe } from "../services/billing-bonus.js"
import type { BonusGap } from "../services/bonus-gaps.js"
import { BID, EMP, FOREIGN_PROJECT, OTHER_TENANT, PID, seedBonusGaps, TOKEN, type GapCode } from "./helpers/bonus-gap-fixtures.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/** 「本季獎金待補」清單：a–g 正反例、權限、跨租戶、分頁、不寫資料。全部假資料。 */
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
const get = (path: string, token: string) => request(server).get(path).set("Authorization", `Bearer ${token}`)
const post = (path: string, body: object = {}) => request(server).post(path).set("Authorization", `Bearer ${TOKEN.hr}`).send(body)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T04:00:00.000Z") })
  resetBillingBonusQuarterProbe()
  seedBonusGaps()
})
afterEach(() => {
  vi.useRealTimers()
  setPageSizeForTests()
})

const load = async (path = "/bonus-runs/gaps", token: string = TOKEN.hr) => {
  const res = await get(path, token)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body as { quarter: Row; gaps: BonusGap[]; unsettled: Row[]; afterAsOf: Row[] }
}
const codes = (gaps: BonusGap[], kind: string) => gaps.filter((g) => g.kind === kind).map((g) => (g.code ?? "").replace(/^T-/, "")).sort()
const row = (table: string, id: string) => (fake.db[table] as Row[]).find((r) => r.id === id) as Row
const editProject = (code: GapCode, patch: Row) => Object.assign(row("projects", PID[code]), patch)

describe("待補清單 a–g", () => {
  it("整份清單逐項對照：該列的列、不該列的（正常、封存已結清、舊階段、預留號、已刪、別的租戶）都不在", async () => {
    const { gaps, quarter } = await load()
    expect(quarter).toEqual({ label: "2026-Q4", start: "2026-10-01", end: "2026-12-31" })
    const byKind = Object.fromEntries([...new Set(gaps.map((g) => g.kind))].map((k) => [k, codes(gaps, k)]))
    expect(byKind).toEqual({
      no_members: ["ARCH-DUE", "NOMEM"],
      no_rate: ["NORATE"],
      no_contract: ["NOCONTRACT"],
      pct_under: ["UNDER"],
      pct_over: ["OVER"],
      inactive_member: ["LEFT"],
      billing_no_people: ["NOPEOPLE"],
      billing_no_date: ["UNDATED"],
      dual_source: ["DUAL"],
      partial_receipt: ["PARTIAL"],
    })
  })

  it("文字寫得出缺什麼：未分配多少、超過多少、兩邊金額、應收與實收", async () => {
    const { gaps } = await load("/bonus-runs/gaps", TOKEN.boss)
    const text = (kind: string) => gaps.find((g) => g.kind === kind)?.text
    expect(text("pct_under")).toContain("還有 20% 沒分配")
    expect(text("pct_over")).toContain("110%")
    expect(text("inactive_member")).toBe("測試離職者已離職或停用，本季仍會發 $5,250 給他")
    expect(text("dual_source")).toContain("比例制 $10,500、每期款 $2,000")
    expect(text("partial_receipt")).toContain("應收 $100,000、只收到 $60,000，獎金仍會發整筆 $3,000")
  })

  it("I-1：看不到趴數的 HR，趴數合計提示不帶數字；其他提示照舊", async () => {
    const { gaps } = await load()
    const text = (kind: string) => gaps.find((g) => g.kind === kind)?.text
    expect(text("pct_under")).toBe("成員分潤合計不到 100%，還有沒分配的比例，請老闆確認")
    expect(text("pct_over")).toBe("成員分潤合計超過 100%，會多發，請老闆確認")
    expect(text("partial_receipt")).toContain("應收 $100,000、只收到 $60,000")
  })

  it("a 反例：補上成員就消失；成員移除但獎金已發完的不列", async () => {
    fake.db.project_members.push({ id: "m-x", tenant_id: TENANT_ID, project_id: PID.NOMEM, employee_id: EMP.a, role_in_project: "member", share_pct: "100", share_amount: null })
    const { gaps } = await load()
    expect(codes(gaps, "no_members")).toEqual(["ARCH-DUE"])
  })

  it("a：沒成員又沒設比例，兩項都列；沒入帳的不列", async () => {
    editProject("NOMEM", { bonus_rate_pct: null })
    fake.db.project_members = fake.db.project_members.filter((m) => m.project_id !== PID["NO-RECEIPT"])
    const { gaps } = await load()
    expect(codes(gaps, "no_members")).toContain("NOMEM")
    expect(codes(gaps, "no_rate")).toEqual(["NOMEM", "NORATE"])
    expect(gaps.some((g) => g.code === "T-NO-RECEIPT")).toBe(false)
  })

  it("b 反例：設了比例就消失", async () => {
    editProject("NORATE", { bonus_rate_pct: "5" })
    editProject("NOCONTRACT", { bonus_rate_pct: "5" }) // 比例制不需要合約
    const { gaps } = await load()
    expect([...codes(gaps, "no_rate"), ...codes(gaps, "no_contract")]).toEqual([])
  })

  it("d：狀態還是在職、但離職日已過也列；離職日在未來不列", async () => {
    Object.assign(row("employees", EMP.left), { status: "active", terminated_at: "2026-11-30" })
    expect(codes((await load()).gaps, "inactive_member")).toEqual(["LEFT"])
    Object.assign(row("employees", EMP.left), { terminated_at: "2027-01-31" })
    expect(codes((await load()).gaps, "inactive_member")).toEqual([])
  })

  it("e 反例：填好人與日期就消失；填 0 代表不發；整期沒設只提醒每期款案", async () => {
    const dates = fake.db.project_billing_bonus_dates as Row[]
    Object.assign(dates.find((d) => d.billing_id === BID("UNDATED", 1))!, { bonus_paid_on: "2026-12-01" })
    Object.assign(dates.find((d) => d.billing_id === BID("NOPEOPLE", 1))!, { bonus_amount: "0" })
    Object.assign(row("project_billings", BID("BILLING-ONLY", 2)), { received_amount: "100000", received_on: "2026-11-11" })
    fake.db.project_billing_bonus_dates = dates.filter((d) => d.billing_id !== BID("BILLING-ONLY", 2))
    fake.db.project_billing_shares = (fake.db.project_billing_shares as Row[]).filter((s) => s.billing_id !== BID("BILLING-ONLY", 2))
    const { gaps } = await load()
    expect([...codes(gaps, "billing_no_date"), ...codes(gaps, "billing_no_people")]).toEqual([])
    expect(codes(gaps, "billing_not_set")).toEqual(["BILLING-ONLY"])
    // 公會代墊款不發獎金
    Object.assign(row("project_billings", BID("BILLING-ONLY", 2)), { kind: "guild_advance" })
    expect(codes((await load()).gaps, "billing_not_set")).toEqual([])
  })

  it("f 反例：只剩一種來源就消失", async () => {
    fake.db.project_members = fake.db.project_members.filter((m) => m.project_id !== PID.DUAL)
    expect(codes((await load()).gaps, "dual_source")).toEqual([])
  })

  it("g 反例：收足就消失", async () => {
    Object.assign(row("project_billings", BID("PARTIAL", 1)), { received_amount: "100000" })
    expect(codes((await load()).gaps, "partial_receipt")).toEqual([])
  })
})

describe("本季還沒結算／基準日之後的入帳", () => {
  it("沒有本季批次 → 列本季與上一季；建了本季批次 → 都不列", async () => {
    expect((await load()).unsettled).toEqual([
      { label: "2026-Q4", asOf: "2026-12-27", receiptCount: 13 },
      { label: "2026-Q3", asOf: "2026-09-30", receiptCount: 1 },
    ])
    expect((await post("/bonus-runs", { asOf: "2026-12-27", label: "2026-Q4" })).status).toBe(201)
    expect((await load()).unsettled).toEqual([])
  })

  it("基準日早於季末：只算之後到季末、比例制案的入帳；基準日等於季末不提示", async () => {
    const run = await post("/bonus-runs", { asOf: "2026-10-31", label: "2026-Q4" })
    const add = (code: GapCode, no: number, on: string) =>
      fake.db.project_billings.push({ id: BID(code, no), tenant_id: TENANT_ID, project_id: PID[code], installment_no: no, kind: "installment", received_amount: "1000", received_on: on, billed_on: null, override_amount: null, calculated_amount: "1000", deleted_at: null })
    add("OK", 2, "2026-11-05")
    add("UNDER", 2, "2026-12-20")
    add("NOPEOPLE", 2, "2026-12-20") // 沒走比例制
    const id = run.body.run.id as string
    expect((await load()).afterAsOf).toEqual([{ runId: id, label: "2026-Q4", asOf: "2026-10-31", count: 2 }])
    const detail = await load(`/bonus-runs/gaps?runId=${id}`)
    expect(detail.afterAsOf).toHaveLength(1)
    expect(detail.gaps.length).toBeGreaterThan(0)
    Object.assign(row("bonus_runs", id), { as_of: "2026-12-31" })
    expect((await load()).afterAsOf).toEqual([])
  })

  it("已發放的批次已定案，不列待補；查無批次 404；id 格式不對 400", async () => {
    Object.assign((fake.db.bonus_runs as Row[])[0], { tenant_id: TENANT_ID })
    const id = (fake.db.bonus_runs as Row[])[0].id as string
    expect((await load(`/bonus-runs/gaps?runId=${id}`)).gaps).toEqual([])
    expect((await get(`/bonus-runs/gaps?runId=${id.replace("dd", "ee")}`, TOKEN.hr)).status).toBe(404)
    expect((await get("/bonus-runs/gaps?runId=abc", TOKEN.hr)).status).toBe(400)
  })
})

describe("權限、租戶、唯讀、分頁", () => {
  it("HR、平台管理員、老闆看得到；會計、主管、一般員工 403 且不含任何金額", async () => {
    for (const t of [TOKEN.hr, TOKEN.pa, TOKEN.boss]) expect((await get("/bonus-runs/gaps", t)).status, t).toBe(200)
    for (const t of [TOKEN.acct, TOKEN.mgr, TOKEN.staff]) {
      const res = await get("/bonus-runs/gaps", t)
      expect(res.status, t).toBe(403)
      expect(res.body.gaps).toBeUndefined()
    }
    expect((await request(server).get("/bonus-runs/gaps")).status).toBe(401)
  })

  it("離職的人資不能看", async () => {
    Object.assign(row("employees", EMP.hr), { status: "inactive" })
    expect((await get("/bonus-runs/gaps", TOKEN.hr)).status).toBe(403)
  })

  it("別家公司的專案與批次不會出現", async () => {
    fake.db.bonus_runs.push({ ...(fake.db.bonus_runs as Row[])[0], id: "dd000000-0000-4000-8000-000000000099", tenant_id: OTHER_TENANT })
    const body = await load()
    expect(JSON.stringify(body)).not.toContain(FOREIGN_PROJECT)
    expect((await get("/bonus-runs/gaps?runId=dd000000-0000-4000-8000-000000000099", TOKEN.hr)).status).toBe(404)
  })

  it("只讀：資料庫內容前後完全相同；結果不含獎金比例、獎金池、毛利欄位", async () => {
    await load() // 先讀一次：替身查到沒種的表會補空陣列
    const before = JSON.stringify(fake.db)
    const body = await load()
    expect(JSON.stringify(fake.db)).toBe(before)
    expect(JSON.stringify(body)).not.toMatch(/bonusRatePct|bonusPool|grossProfit|cost/)
  })

  it("資料超過一頁：每頁 3 筆時結果與一次讀完相同", async () => {
    const full = await load()
    fake.limits.maxRows = 3
    setPageSizeForTests(3)
    expect(await load()).toEqual(full)
  })
})
