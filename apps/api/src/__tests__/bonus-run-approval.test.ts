import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { bonusRunsRouter } from "../routes/bonus-runs.js"
import { estimateProjectBonus } from "../services/bonus-estimate.js"
import {
  flushBonusRecompute,
  myBonusHistory,
  previewRun,
  recomputeDraftRegularRuns,
  recomputeDraftRunsForProject,
  scheduleBonusRecompute,
  tenantToday,
} from "../services/bonus-run-store.js"
import { amountFingerprint, statusAfterRecompute, transitionOf } from "../services/bonus-run.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 獎金批次核准（#7）＋毛利制試算（業主決定 8）＋封存規則（#4）——路由／store 接線。
 * 純計算見 bonus-gross-profit.test.ts；這裡驗：送審→核准→發放、退回需原因、非老闆 403、
 * 發放只收已核准、重算後金額變動退回草稿、估算服務與試算同數字。
 * ⚠️ 識別碼、名稱都是明顯的假值。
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

const HR_TOKEN = "user-hr"
const BOSS_TOKEN = "user-boss"
const STAFF_TOKEN = "user-staff"
const HR_ID = "bbbbbbbb-0000-4000-8000-000000000001"
const BOSS_ID = "bbbbbbbb-0000-4000-8000-000000000002"
const STAFF_ID = "bbbbbbbb-0000-4000-8000-000000000003"
const P1 = "aaaaaaaa-0000-4000-8000-000000000001"
const P_DUP = "aaaaaaaa-0000-4000-8000-000000000002"
const P_TAIL = "aaaaaaaa-0000-4000-8000-000000000003"
const P_QUIET = "aaaaaaaa-0000-4000-8000-000000000004"
const DISB = "dddddddd-0000-4000-8000-000000000001"

const req = (method: "get" | "post" | "patch", path: string, token: string) =>
  request(server)[method](path).set("Authorization", `Bearer ${token}`)

const employee = (id: string, userId: string, role: string, name: string): Row => ({
  id, tenant_id: TENANT_ID, user_id: userId, role, name, emp_no: null, status: "active",
})

const project = (id: string, code: string, over: Row = {}): Row => ({
  id, tenant_id: TENANT_ID, code, name: `測試案 ${code}`, description: null, share_mode: "pool_pct",
  bonus_pool: null, bonus_rate_pct: "10", archived_at: null, archive_reason: null, ...over,
})

const member = (projectId: string, employeeId: string, pct: number, n: number): Row => ({
  id: `m-${projectId}-${n}`, tenant_id: TENANT_ID, project_id: projectId, employee_id: employeeId,
  role_in_project: "member", share_pct: String(pct), share_amount: null,
})

const contract = (projectId: string, amount: number): Row => ({
  id: `c-${projectId}`, tenant_id: TENANT_ID, project_id: projectId, our_role: "contractor",
  doc_type: "contract", amount: String(amount), deleted_at: null,
})

let billingSeq = 0
const billing = (projectId: string, amount: number, on: string | null): Row => ({
  id: `b-${++billingSeq}`, tenant_id: TENANT_ID, project_id: projectId, received_amount: String(amount),
  received_on: on, deleted_at: null,
})

beforeEach(() => {
  fake.reset()
  billingSeq = 0
  fake.db.employees = [
    employee(HR_ID, HR_TOKEN, "hr_admin", "HR 小花"),
    employee(BOSS_ID, BOSS_TOKEN, "employee", "老闆大頭"),
    employee(STAFF_ID, STAFF_TOKEN, "employee", "員工甲"),
  ]
  // 這支的金額案例以毛利制寫成（features.bonus.poolBasis='gross_profit'）；Excel 制的接線另見 bonus-excel-basis.test.ts。
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: BOSS_ID }, bonus: { poolBasis: "gross_profit" } } }]
  fake.db.projects = [
    project(P1, "T-001"),
    // 複製取代的原案：封存後沒有新入帳 → 不列（封存後才入帳的尾款另見 bonus-replaced-stage.test.ts）
    project(P_DUP, "T-002", { archived_at: "2026-05-01T02:00:00.000Z", archive_reason: "已由 T-002-1 取代：合約變更" }),
    // 結案自動封存，封存後進了尾款 → 納入
    project(P_TAIL, "T-003", { archived_at: "2026-05-01T02:00:00.000Z" }),
    // 結案自動封存，沒有任何入帳（累計應得 0＝已發 0，已結清）→ 不列
    project(P_QUIET, "T-004", { archived_at: "2026-05-01T02:00:00.000Z" }),
  ]
  fake.db.project_members = [
    member(P1, STAFF_ID, 30, 1), member(P1, HR_ID, 70, 2),
    member(P_DUP, STAFF_ID, 50, 3), member(P_TAIL, STAFF_ID, 50, 4), member(P_QUIET, STAFF_ID, 50, 5),
  ]
  fake.db.contracts = [contract(P1, 10_000_000), contract(P_DUP, 1_000_000), contract(P_TAIL, 1_000_000), contract(P_QUIET, 1_000_000)]
  fake.db.project_billings = [
    billing(P1, 4_000_000, "2026-03-01"),
    billing(P_DUP, 500_000, "2026-04-01"),
    billing(P_TAIL, 800_000, "2026-03-01"),
    billing(P_TAIL, 200_000, "2026-07-01"),
  ]
  // 已匯款放款分攤到 P1：毛額 100 萬
  fake.db.disbursements = [{ id: DISB, tenant_id: TENANT_ID, status: "paid", paid_on: "2026-04-01" }]
  fake.db.disbursement_allocations = [{ id: "al-1", tenant_id: TENANT_ID, project_id: P1, disbursement_id: DISB, amount: "1000000" }]
  fake.db.project_subcontracts = []
  fake.db.project_subcontract_payments = []
  fake.db.bonus_runs = []
  fake.db.bonus_run_items = []
  fake.db.notifications = []
})

async function createDraft(): Promise<string> {
  const res = await req("post", "/bonus-runs", HR_TOKEN).send({ asOf: "2026-09-30", label: "2026-Q3" })
  expect(res.status).toBe(201)
  return res.body.run.id as string
}

describe("毛利制試算＋封存規則（store 接線）", () => {
  it("P1：入帳 400 萬－放款 100 萬＝毛利 300 萬 × 10% × 趴數；複製取代原案與已結清的封存案不列、還有沒發的封存案納入", async () => {
    const preview = await previewRun(TENANT_ID, "2026-09-30")
    const p1 = preview.items.filter((i) => i.projectId === P1)
    expect(p1.map((i) => [i.employeeId, i.entitledCumulative])).toEqual(
      expect.arrayContaining([[STAFF_ID, 90_000], [HR_ID, 210_000]]),
    )
    expect(p1[0]).toMatchObject({ basis: "gross_profit", revenue: 4_000_000, cost: 1_000_000, grossProfit: 3_000_000, bonusPool: 300_000 })
    const projects = new Set(preview.items.map((i) => i.projectId))
    expect(projects.has(P_DUP)).toBe(false)
    expect(projects.has(P_QUIET)).toBe(false)
    expect(projects.has(P_TAIL)).toBe(true)
    const excluded = (preview.snapshot.excludedArchived as Array<{ projectId: string; reason: string }>).map((e) => [e.projectId, e.reason])
    expect(excluded).toEqual(expect.arrayContaining([[P_DUP, "duplicate_replaced"], [P_QUIET, "archived_settled"]]))
  })

  it("估算服務與試算同數字（含已封存的指定專案也照算）", async () => {
    const preview = await previewRun(TENANT_ID, await tenantToday(TENANT_ID))
    const est = await estimateProjectBonus(TENANT_ID, [P1, P_DUP])
    expect(est.map((e) => e.projectId)).toEqual([P1, P_DUP])
    const p1 = est[0]!
    expect(p1).toMatchObject({ basis: "gross_profit", pool: 300_000, revenue: 4_000_000, cost: 1_000_000, grossProfit: 3_000_000 })
    for (const m of p1.members) {
      const it = preview.items.find((i) => i.projectId === P1 && i.employeeId === m.employeeId)!
      expect(m.estimatedAmount).toBe(it.entitledCumulative)
      expect(m.paidAmount).toBe(it.paidBefore)
    }
    // 複製取代的原案：試算不列，估算仍回數字（P2 問哪個算哪個）
    expect(est[1]).toMatchObject({ pool: 50_000, revenue: 500_000 })
  })
})

describe("核准狀態機（#7）", () => {
  it("送審 → 老闆核准 → 發放；草稿／送審中直接發放 409 not_approved；通知老闆與送審人", async () => {
    const id = await createDraft()
    expect((await req("post", `/bonus-runs/${id}/pay`, HR_TOKEN).send({})).body.error).toBe("not_approved")

    const sub = await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect(sub.status).toBe(200)
    expect(sub.body.run).toMatchObject({ status: "pending_approval", submittedByEmpId: HR_ID })
    expect(fake.db.notifications.filter((n) => n.employee_id === BOSS_ID && n.type === "bonus_run")).toHaveLength(1)
    expect((await req("post", `/bonus-runs/${id}/pay`, HR_TOKEN).send({})).body.error).toBe("not_approved")
    // 送審中不能刪
    expect((await request(server).delete(`/bonus-runs/${id}`).set("Authorization", `Bearer ${HR_TOKEN}`).send({ reason: "x" })).status).toBe(409)

    const mine = await req("get", "/my/bonus-approvals", BOSS_TOKEN)
    expect(mine.body.canApprove).toBe(true)
    expect(mine.body.runs.map((r: { run: { id: string } }) => r.run.id)).toEqual([id])
    expect((await req("get", "/my/bonus-approvals", STAFF_TOKEN)).body).toEqual({ canApprove: false, runs: [] })

    const ok = await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})
    expect(ok.status).toBe(200)
    expect(ok.body.run).toMatchObject({ status: "approved", approvedByEmpId: BOSS_ID })
    expect(fake.db.notifications.some((n) => n.employee_id === HR_ID && /已核准/.test(n.title))).toBe(true)

    const paid = await req("post", `/bonus-runs/${id}/pay`, HR_TOKEN).send({ paidOn: "2026-10-01" })
    expect(paid.status).toBe(200)
    expect(paid.body.run.status).toBe("paid")
  })

  it("非老闆核准／退回 → 403 not_approver（HR 也不行）", async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    for (const token of [HR_TOKEN, STAFF_TOKEN]) {
      const a = await req("post", `/bonus-runs/${id}/approve`, token).send({})
      expect([a.status, a.body.error]).toEqual([403, "not_approver"])
      const r = await req("post", `/bonus-runs/${id}/return`, token).send({ reason: "不行" })
      expect([r.status, r.body.error]).toEqual([403, "not_approver"])
    }
  })

  it("退回需填原因；退回後回到草稿、通知送審人，可再送審", async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect((await req("post", `/bonus-runs/${id}/return`, BOSS_TOKEN).send({})).status).toBe(400)
    const r = await req("post", `/bonus-runs/${id}/return`, BOSS_TOKEN).send({ reason: "比例要再確認" })
    expect(r.status).toBe(200)
    expect(r.body.run).toMatchObject({ status: "draft", returnReason: "比例要再確認", returnedByEmpId: BOSS_ID, submittedAt: null })
    expect(fake.db.notifications.some((n) => n.employee_id === HR_ID && /已退回/.test(n.title) && /比例要再確認/.test(n.body))).toBe(true)
    expect((await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})).body.run.status).toBe("pending_approval")
  })

  it("送審前自動用最新資料重算：草稿建立後新入帳，送審的金額是新的", async () => {
    const id = await createDraft()
    const before = fake.db.bonus_runs.find((r) => r.id === id)!.totals.amount as number
    fake.db.project_billings.push(billing(P1, 1_000_000, "2026-09-01"))
    const sub = await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect(sub.status).toBe(200)
    // P1 毛利多 100 萬 × 10% ＝ 池多 10 萬，全數分給兩位成員
    expect(sub.body.run.totals.amount).toBe(before + 100_000)
    expect(sub.body.run.approvedAmount).toBe(before + 100_000)
    // 核准時指紋與明細一致
    expect((await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})).status).toBe(200)
  })

  it("HR 撤回：送審中可撤回（需原因、通知老闆）；已核准後 409 not_withdrawable；非 HR 403", async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect((await req("post", `/bonus-runs/${id}/withdraw`, HR_TOKEN).send({})).status).toBe(400)
    expect((await req("post", `/bonus-runs/${id}/withdraw`, STAFF_TOKEN).send({ reason: "x" })).status).toBe(403)
    const w = await req("post", `/bonus-runs/${id}/withdraw`, HR_TOKEN).send({ reason: "漏了一案" })
    expect(w.status).toBe(200)
    expect(w.body.run).toMatchObject({ status: "draft", returnedByEmpId: HR_ID, submittedAt: null })
    expect(w.body.run.returnReason).toMatch(/漏了一案/)
    expect(fake.db.notifications.some((n) => n.employee_id === BOSS_ID && n.payload?.event === "withdrawn" && /撤回/.test(n.title))).toBe(true)

    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})
    const late = await req("post", `/bonus-runs/${id}/withdraw`, HR_TOKEN).send({ reason: "想改" })
    expect([late.status, late.body.error]).toEqual([409, "not_withdrawable"])
    expect(fake.db.bonus_runs.find((r) => r.id === id)?.status).toBe("approved")
  })

  it("發放前用最新資料重算：核准後成本變了 → 409 amount_changed、退回草稿、通知送審人與老闆，不以舊金額發放", async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})
    // 核准後才付了一筆放款（還沒有任何排程跑過）
    fake.db.disbursements.push({ id: "dddddddd-0000-4000-8000-000000000002", tenant_id: TENANT_ID, status: "paid", paid_on: "2026-09-01" })
    fake.db.disbursement_allocations.push({ id: "al-2", tenant_id: TENANT_ID, project_id: P1, disbursement_id: "dddddddd-0000-4000-8000-000000000002", amount: "500000" })
    const pay = await req("post", `/bonus-runs/${id}/pay`, HR_TOKEN).send({ paidOn: "2026-10-01" })
    expect([pay.status, pay.body.error, pay.body.returnedToDraft]).toEqual([409, "amount_changed", true])
    expect(fake.db.bonus_runs.find((r) => r.id === id)?.status).toBe("draft")
    expect(fake.db.notifications.filter((n) => /退回草稿/.test(n.title)).map((n) => n.employee_id).sort()).toEqual([HR_ID, BOSS_ID].sort())
  })

  it("核准前用最新資料重算：送審後新入帳 → 409 amount_changed、退回草稿、通知送審人，老闆不會核准過期金額", async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    fake.db.project_billings.push(billing(P1, 1_000_000, "2026-09-15"))
    const res = await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})
    expect([res.status, res.body.error, res.body.returnedToDraft]).toEqual([409, "amount_changed", true])
    const row = fake.db.bonus_runs.find((r) => r.id === id)!
    expect(row).toMatchObject({ status: "draft", approved_at: null })
    expect(fake.db.notifications.some((n) => n.employee_id === HR_ID && /退回草稿/.test(n.title))).toBe(true)
    // 資料沒變時核准照常
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect((await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})).body.run.status).toBe("approved")
  })

  it("自動重算排程：同租戶多次觸發合併成一次", async () => {
    const id = await createDraft()
    const before = fake.writes.filter((w) => w.table === "bonus_runs" && w.action === "update").length
    scheduleBonusRecompute(TENANT_ID, "a")
    scheduleBonusRecompute(TENANT_ID, "b")
    await recomputeDraftRunsForProject(TENANT_ID, P1)
    await flushBonusRecompute()
    const after = fake.writes.filter((w) => w.table === "bonus_runs" && w.action === "update").length
    expect(after - before).toBe(1)
    expect(fake.db.bonus_runs.find((r) => r.id === id)?.status).toBe("draft")
  })

  it("老闆兼 HR 自己送審 → 沒有別人能核准（沒有 platform_admin）→ 送審 409 no_other_approver（2026-10-27 追加 F）；老闆設定大寫 uuid 也認得", async () => {
    fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: HR_ID.toUpperCase() }, bonus: { poolBasis: "gross_profit" } } }]
    const id = await createDraft()
    const sub = await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect([sub.status, sub.body.error]).toEqual([409, "no_other_approver"])
  })

  it("platform_admin（不是老闆）可以核准／退回；列表、明細、ESS 簽核頁 canApprove=true；稽核記實際操作者（2026-10-27）", async () => {
    const PA_ID = "bbbbbbbb-0000-4000-8000-0000000000aa"
    fake.db.employees.push(employee(PA_ID, "user-pa", "platform_admin", "平台管理員"))
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    // 待核准通知：老闆＋platform_admin（2026-10-27 平台管理員視同老闆），HR 不收
    const pending = fake.db.notifications.filter((n) => n.type === "bonus_run" && /待核准/.test(String(n.title)))
    expect(pending.map((n) => n.employee_id).sort()).toEqual([BOSS_ID, PA_ID].sort())

    expect((await req("get", "/bonus-runs", "user-pa")).body.canApprove).toBe(true)
    expect((await req("get", `/bonus-runs/${id}`, "user-pa")).body.canApprove).toBe(true)
    expect((await req("get", "/bonus-runs", HR_TOKEN)).body.canApprove).toBe(false)
    expect((await req("get", `/bonus-runs/${id}`, HR_TOKEN)).body.canApprove).toBe(false)
    const mine = await req("get", "/my/bonus-approvals", "user-pa")
    expect(mine.body.canApprove).toBe(true)
    expect(mine.body.runs.map((r: { run: { id: string } }) => r.run.id)).toEqual([id])

    const back = await req("post", `/bonus-runs/${id}/return`, "user-pa").send({ reason: "請補附件" })
    expect(back.status, JSON.stringify(back.body)).toBe(200)
    expect(back.body.run.status).toBe("draft")
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    const ok = await req("post", `/bonus-runs/${id}/approve`, "user-pa").send({})
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.run).toMatchObject({ status: "approved", approvedByEmpId: PA_ID })
    const audits = (fake.db.audit_logs ?? []).filter((a) => a.table_name === "bonus_runs" && a.record_id === id)
    expect(audits.some((a) => a.actor_emp_id === PA_ID && (a.new_row as Row)?.status === "approved" && (a.new_row as Row)?.approved_by_emp_id === PA_ID)).toBe(true)
    expect(audits.some((a) => a.actor_emp_id === PA_ID && (a.new_row as Row)?.status === "draft")).toBe(true)
  })

  it("送審人不能核准／退回自己送審的批次（追加 F）：platform_admin 自己送審 → 自己核准／退回 403 self_approval_forbidden，明細 selfSubmitted；老闆照舊可核准", async () => {
    const PA_ID = "bbbbbbbb-0000-4000-8000-0000000000aa"
    fake.db.employees.push(employee(PA_ID, "user-pa", "platform_admin", "平台管理員"))
    const id = await createDraft()
    const sub = await req("post", `/bonus-runs/${id}/submit`, "user-pa").send({})
    expect(sub.status, JSON.stringify(sub.body)).toBe(200)
    // 送審通知不寄給操作者本人（追加 H）：只有老闆收到。
    const pending = fake.db.notifications.filter((n) => n.type === "bonus_run" && /待核准/.test(String(n.title)))
    expect(pending.map((n) => n.employee_id)).toEqual([BOSS_ID])

    const self = await req("post", `/bonus-runs/${id}/approve`, "user-pa").send({})
    expect([self.status, self.body.error]).toEqual([403, "self_approval_forbidden"])
    const selfBack = await req("post", `/bonus-runs/${id}/return`, "user-pa").send({ reason: "自己退" })
    expect([selfBack.status, selfBack.body.error]).toEqual([403, "self_approval_forbidden"])
    const detail = await req("get", `/bonus-runs/${id}`, "user-pa")
    expect(detail.body).toMatchObject({ canApprove: true, selfSubmitted: true })
    const ess = await req("get", "/my/bonus-approvals", "user-pa")
    expect(ess.body.runs.map((r: { selfSubmitted: boolean }) => r.selfSubmitted)).toEqual([true])
    const bossEss = await req("get", "/my/bonus-approvals", BOSS_TOKEN)
    expect(bossEss.body.runs.map((r: { selfSubmitted: boolean }) => r.selfSubmitted)).toEqual([false])

    const ok = await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.run).toMatchObject({ status: "approved", approvedByEmpId: BOSS_ID, selfApproved: false })
  })

  it("撤回通知不寄給操作者本人（追加 H）：platform_admin 撤回 HR 送審的批次 → 只通知老闆", async () => {
    const PA_ID = "bbbbbbbb-0000-4000-8000-0000000000aa"
    fake.db.employees.push(employee(PA_ID, "user-pa", "platform_admin", "平台管理員"))
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    const w = await req("post", `/bonus-runs/${id}/withdraw`, "user-pa").send({ reason: "資料要補" })
    expect(w.status, JSON.stringify(w.body)).toBe(200)
    const withdrawn = fake.db.notifications.filter((n) => n.payload?.event === "withdrawn")
    expect(withdrawn.map((n) => n.employee_id)).toEqual([BOSS_ID])
  })

  it("老闆沒設定時 platform_admin 仍可核准（HR 送審），HR 仍 409/403", async () => {
    const PA_ID = "bbbbbbbb-0000-4000-8000-0000000000aa"
    fake.db.employees.push(employee(PA_ID, "user-pa", "platform_admin", "平台管理員"))
    const id = await createDraft()
    const sub = await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect(sub.status, JSON.stringify(sub.body)).toBe(200)
    fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { bonus: { poolBasis: "gross_profit" } } }]
    const hr = await req("post", `/bonus-runs/${id}/approve`, HR_TOKEN).send({})
    expect([hr.status, hr.body.error]).toEqual([409, "boss_not_configured"])
    expect((await req("get", "/my/bonus-approvals", HR_TOKEN)).body).toEqual({ canApprove: false, runs: [] })
    const ok = await req("post", `/bonus-runs/${id}/approve`, "user-pa").send({})
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.run).toMatchObject({ status: "approved", approvedByEmpId: PA_ID, selfApproved: false })
    // 追加 H：platform_admin 核准的通知不寫「老闆已核准」，寫實際核准人。
    const approvedNotice = fake.db.notifications.find((n) => n.type === "bonus_run" && /已核准/.test(String(n.title)))
    expect(String(approvedNotice?.body)).toBe("平台管理員已核准，可以發放。")
    expect(String(approvedNotice?.body)).not.toContain("老闆")
  })

  it("老闆沒設定但有在職 platform_admin → 可以送審（通知 platform_admin）；沒有 platform_admin 才 409", async () => {
    const PA_ID = "bbbbbbbb-0000-4000-8000-0000000000aa"
    fake.db.employees.push(employee(PA_ID, "user-pa", "platform_admin", "平台管理員"))
    fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { bonus: { poolBasis: "gross_profit" } } }]
    const id = await createDraft()
    const res = await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(fake.db.notifications.filter((n) => n.type === "bonus_run").map((n) => n.employee_id)).toEqual([PA_ID])
  })

  it("老闆沒設定 → 送審 409 boss_not_configured", async () => {
    fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { bonus: { poolBasis: "gross_profit" } } }]
    const id = await createDraft()
    const res = await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect([res.status, res.body.error]).toEqual([409, "boss_not_configured"])
  })

  it("核准後資料變動使金額改變 → 自動重算退回草稿；金額沒變 → 維持已核准", async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})

    // 金額沒變：重算後仍是 approved
    const same = await recomputeDraftRegularRuns(TENANT_ID)
    expect(same.recomputed).toEqual([id])
    expect(same.returnedToDraft).toEqual([])
    expect(fake.db.bonus_runs.find((r) => r.id === id)?.status).toBe("approved")

    // 新增一筆成本（舊路徑複委託付款）→ 毛利下降 → 金額變 → 退回草稿
    fake.db.project_subcontracts = [{ id: "s-1", tenant_id: TENANT_ID, project_id: P1, deleted_at: null }]
    fake.db.project_subcontract_payments = [
      { id: "sp-1", tenant_id: TENANT_ID, subcontract_id: "s-1", paid_amount: "90000", withheld_amount: "10000", paid_on: "2026-08-01", disbursement_id: null },
    ]
    // 自動重算是非同步排程：呼叫立刻返回，flush 後才真的跑完
    const scheduled = await recomputeDraftRunsForProject(TENANT_ID, P1)
    expect(scheduled).toMatchObject({ scheduled: true, recomputed: [] })
    await flushBonusRecompute()
    const changed = { returnedToDraft: fake.db.bonus_runs.filter((r) => r.id === id && r.status === "draft").map((r) => r.id as string) }
    expect(changed.returnedToDraft).toEqual([id])
    const row = fake.db.bonus_runs.find((r) => r.id === id)!
    expect(row).toMatchObject({ status: "draft", approved_at: null, approved_fingerprint: null })
    expect(row.return_reason).toMatch(/金額/)
    expect(fake.db.notifications.some((n) => n.employee_id === HR_ID && /退回草稿/.test(n.title))).toBe(true)
    // 已核准被自動退回也通知老闆（audience=boss → 前端連到 ESS 簽核頁）
    expect(fake.db.notifications.some((n) => n.employee_id === BOSS_ID && n.payload?.audience === "boss" && /退回草稿/.test(n.title))).toBe(true)
    // 退回後發放 409
    expect((await req("post", `/bonus-runs/${id}/pay`, HR_TOKEN).send({})).body.error).toBe("not_approved")
  })

  it("送審中被 HR 手動重算且金額改變 → 退回草稿", async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    fake.db.project_billings.push(billing(P1, 1_000_000, "2026-09-01"))
    const res = await req("patch", `/bonus-runs/${id}`, HR_TOKEN).send({ recompute: true })
    expect(res.status).toBe(200)
    expect(res.body.returnedToDraft).toBe(true)
    expect(res.body.run.status).toBe("draft")
  })

  it("沖銷批次同樣走送審核准才能發放", async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})
    await req("post", `/bonus-runs/${id}/pay`, HR_TOKEN).send({ paidOn: "2026-10-01" })
    const rev = await req("post", `/bonus-runs/${id}/reverse`, HR_TOKEN).send({ reason: "發錯了" })
    expect(rev.status).toBe(201)
    const revId = rev.body.run.id as string
    expect((await req("post", `/bonus-runs/${revId}/pay`, HR_TOKEN).send({})).body.error).toBe("not_approved")
    await req("post", `/bonus-runs/${revId}/submit`, HR_TOKEN).send({})
    await req("post", `/bonus-runs/${revId}/approve`, BOSS_TOKEN).send({})
    const paid = await req("post", `/bonus-runs/${revId}/pay`, HR_TOKEN).send({ paidOn: "2026-10-02" })
    expect(paid.body.run).toMatchObject({ status: "paid", kind: "reversal" })
  })
})

describe("ESS /my/bonus-history 精簡輸出", () => {
  it("只回白名單欄位：不含入帳／成本／毛利／獎金池／比例／累計應得／入帳比例", async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})
    await req("post", `/bonus-runs/${id}/pay`, HR_TOKEN).send({ paidOn: "2026-10-01" })
    const res = await req("get", "/my/bonus-history", STAFF_TOKEN)
    expect(res.status).toBe(200)
    const row = res.body.rows.find((r: { projectId: string }) => r.projectId === P1)
    expect(Object.keys(row).sort()).toEqual(
      ["amount", "asOf", "basis", "id", "kind", "label", "paidCumulative", "paidOn", "projectCode", "projectId", "projectName", "roleInProject", "runId", "shareAmount", "shareMode"].sort(),
    )
    expect(row).toMatchObject({ amount: 90_000, paidCumulative: 90_000, label: "2026-Q3" })
    // I-1（2026-12-27）：成員看自己的金額，不看趴數
    expect(res.body.canSeeSharePct).toBe(false)
    const forbidden = ["revenue", "cost", "disbursementCost", "subcontractCost", "grossProfit", "bonusPool", "bonusRatePct", "entitledCumulative", "receivedTotal", "receivedPct", "contractTotal", "paidBefore"]
    for (const r of res.body.rows) for (const k of forbidden) expect(r).not.toHaveProperty(k)
    const svc = await myBonusHistory(TENANT_ID, STAFF_ID)
    expect(svc.total).toBe(res.body.total)
  })
})

describe("狀態機純函式", () => {
  it("transitionOf：每個動作只收對應狀態", () => {
    expect(transitionOf("draft", "submit")).toEqual({ ok: true, next: "pending_approval" })
    expect(transitionOf("approved", "submit")).toEqual({ ok: false, code: "not_draft" })
    expect(transitionOf("pending_approval", "approve")).toEqual({ ok: true, next: "approved" })
    expect(transitionOf("draft", "approve")).toEqual({ ok: false, code: "not_pending" })
    expect(transitionOf("approved", "return")).toEqual({ ok: true, next: "draft" })
    expect(transitionOf("draft", "return")).toEqual({ ok: false, code: "not_returnable" })
    expect(transitionOf("pending_approval", "withdraw")).toEqual({ ok: true, next: "draft" })
    expect(transitionOf("approved", "withdraw")).toEqual({ ok: false, code: "not_withdrawable" })
    expect(transitionOf("approved", "pay")).toEqual({ ok: true, next: "paid" })
    expect(transitionOf("pending_approval", "pay")).toEqual({ ok: false, code: "not_approved" })
    expect(transitionOf("paid", "pay")).toEqual({ ok: false, code: "not_draft" })
    expect(transitionOf("approved", "delete")).toEqual({ ok: false, code: "not_draft" })
  })

  it("amountFingerprint 與順序無關、金額一變就不同；statusAfterRecompute 只退回送審中／已核准", () => {
    const a = amountFingerprint([{ projectId: "p", employeeId: "a", amount: 1 }, { projectId: "p", employeeId: "b", amount: 2 }])
    const b = amountFingerprint([{ projectId: "p", employeeId: "b", amount: 2 }, { projectId: "p", employeeId: "a", amount: 1 }])
    const c = amountFingerprint([{ projectId: "p", employeeId: "b", amount: 3 }, { projectId: "p", employeeId: "a", amount: 1 }])
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(statusAfterRecompute("approved", a, a)).toEqual({ status: "approved", returned: false })
    expect(statusAfterRecompute("approved", a, c)).toEqual({ status: "draft", returned: true })
    expect(statusAfterRecompute("pending_approval", a, c)).toEqual({ status: "draft", returned: true })
    expect(statusAfterRecompute("draft", a, c)).toEqual({ status: "draft", returned: false })
    // 金額 0 的列不影響指紋
    expect(amountFingerprint([{ projectId: "p", employeeId: "a", amount: 1 }, { projectId: "p", employeeId: "b", amount: 2 }, { projectId: "q", employeeId: "z", amount: 0 }])).toBe(a)
  })
})

describe("毛利欄位：只有老闆／platform_admin／授權 HR 看得到（2026-10-26 二修）", () => {
  const PROFIT_KEYS = ["grossProfit", "cost", "disbursementCost", "subcontractCost", "bonusRatePct", "bonusPool"]

  it("未授權 HR：試算／建立／明細／送審照常，毛利類欄位為 null、canSeeProfit=false，發放金額不變", async () => {
    const preview = await req("post", "/bonus-runs/preview", HR_TOKEN).send({ asOf: "2026-09-30" })
    expect(preview.status).toBe(200)
    expect(preview.body.canSeeProfit).toBe(false)
    const p1 = (preview.body.items as Array<Record<string, unknown>>).find((i) => i.projectId === P1 && i.employeeId === STAFF_ID)!
    for (const k of PROFIT_KEYS) expect(p1[k], k).toBeNull()
    expect(p1).toMatchObject({ revenue: 4_000_000, entitledCumulative: 90_000, amount: 90_000 })
    const snapP1 = (preview.body.snapshot.projects as Array<Record<string, unknown>>).find((p) => p.projectId === P1)!
    for (const k of [...PROFIT_KEYS, "effectivePool"]) expect(snapP1[k], k).toBeNull()

    const id = await createDraft()
    const detail = await req("get", `/bonus-runs/${id}`, HR_TOKEN)
    expect(detail.status).toBe(200)
    expect(detail.body.canSeeProfit).toBe(false)
    for (const item of detail.body.items as Array<Record<string, unknown>>) for (const k of PROFIT_KEYS) expect(item[k], k).toBeNull()
    expect(detail.body.run.totals.amount).toBeGreaterThan(0)

    const submitted = await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN)
    expect(submitted.status).toBe(200)
    expect(submitted.body.run.status).toBe("pending_approval")
    expect(submitted.body.items[0].grossProfit).toBeNull()

    // DB 裡的快照沒有被遮罩（遮罩只在回應）
    const stored = fake.db.bonus_run_items!.find((r) => r.project_id === P1) as Row & { snapshot: Record<string, unknown> }
    expect(stored.snapshot.grossProfit).toBe(3_000_000)
  })

  it("匯出 xlsx：未授權 HR 移除「%／總獎金」與成員趴數、尚未分配欄（18 欄）；授權 HR 完整 27 欄", async () => {
    const binaryParser = (res: request.Response, cb: (err: Error | null, body: unknown) => void) => {
      const chunks: Buffer[] = []
      const stream = res as unknown as NodeJS.ReadableStream
      stream.on("data", (c: Buffer) => chunks.push(c))
      stream.on("end", () => cb(null, Buffer.concat(chunks)))
    }
    const { default: ExcelJS } = await import("exceljs")
    const columnsOf = async () => {
      const res = await req("get", `/bonus-runs/${id}/export.xlsx`, HR_TOKEN).buffer(true).parse(binaryParser)
      expect(res.status).toBe(200)
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(res.body as unknown as ArrayBuffer)
      const ws = wb.worksheets[0]!
      return { count: ws.columnCount, row1: Array.from({ length: ws.columnCount }, (_, i) => ws.getRow(1).getCell(i + 1).value), row2: Array.from({ length: ws.columnCount }, (_, i) => ws.getRow(2).getCell(i + 1).value) }
    }
    const id = await createDraft()
    const plain = await columnsOf()
    expect(plain.count).toBe(18)
    expect(plain.row2).not.toContain("總獎金")
    expect(plain.row1).not.toContain("尚未分配")
    fake.db.employees = fake.db.employees!.map((e) => (e.id === HR_ID ? { ...e, features: { seeGroupFinancials: true } } : e))
    const granted = await columnsOf()
    expect(granted.count).toBe(27)
    expect(granted.row2).toContain("總獎金")
    expect(granted.row1).toContain("尚未分配")
  })

  it("授權 HR（features.seeGroupFinancials）：看得到毛利", async () => {
    fake.db.employees = fake.db.employees!.map((e) => (e.id === HR_ID ? { ...e, features: { seeGroupFinancials: true } } : e))
    const id = await createDraft()
    const detail = await req("get", `/bonus-runs/${id}`, HR_TOKEN)
    expect(detail.body.canSeeProfit).toBe(true)
    const p1 = (detail.body.items as Array<Record<string, unknown>>).find((i) => i.projectId === P1)!
    expect(p1).toMatchObject({ grossProfit: 3_000_000, cost: 1_000_000, bonusPool: 300_000, bonusRatePct: 10 })
  })

  it("老闆（HR 兼老闆）：看得到毛利", async () => {
    fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: HR_ID }, bonus: { poolBasis: "gross_profit" } } }]
    const preview = await req("post", "/bonus-runs/preview", HR_TOKEN).send({ asOf: "2026-09-30" })
    expect(preview.body.canSeeProfit).toBe(true)
    expect((preview.body.items as Array<Record<string, unknown>>).find((i) => i.projectId === P1)!.grossProfit).toBe(3_000_000)
  })
})

describe("2026-12-28 獎金修正（發放與計算接線）", () => {
  const approved = async () => {
    const id = await createDraft()
    await req("post", `/bonus-runs/${id}/submit`, HR_TOKEN).send({})
    expect((await req("post", `/bonus-runs/${id}/approve`, BOSS_TOKEN).send({})).status).toBe(200)
    return id
  }
  const pay = (id: string) => req("post", `/bonus-runs/${id}/pay`, HR_TOKEN).send({ paidOn: "2026-10-01" })
  beforeEach(() => {
    fake.db.payroll_adjustments = []
    fake.db.payslips = []
    fake.db.period_closes = []
    fake.uniques.payroll_adjustments = [["bonus_run_id", "employee_id", "project_id"]]
  })

  it("發放回應帶實際月份與沒有薪資單的人", async () => {
    fake.db.salary_structures = [{ tenant_id: TENANT_ID, employee_id: HR_ID }, { tenant_id: TENANT_ID, employee_id: STAFF_ID }]
    fake.db.employees.find((e) => e.id === STAFF_ID)!.status = "terminated"
    const res = await pay(await approved())
    expect(res.status).toBe(200)
    expect(res.body.payroll).toMatchObject({ period: "2026-10", message: "獎金已寫入 2026-10 薪資", noPayslip: [{ name: "員工甲", reason: "inactive" }] })
  })

  it("狀態更新失敗 → 薪資列清掉、批次仍是已核准；清除也失敗 → 409 payroll_cleanup_failed", async () => {
    const id = await approved()
    fake.injectError({ table: "bonus_runs", action: "update", error: { message: "假的更新失敗" }, skip: 1 })
    const first = await pay(id)
    expect([first.status, first.body.error]).toEqual([500, expect.stringContaining("payRun")])
    expect(fake.db.payroll_adjustments).toHaveLength(0)

    fake.injectError({ table: "bonus_runs", action: "update", error: { message: "假的更新失敗" }, skip: 1 })
    fake.injectError({ table: "payroll_adjustments", action: "delete", error: { message: "假的刪除失敗" } })
    const res = await pay(id)
    expect([res.status, res.body.error]).toEqual([409, "payroll_cleanup_failed"])
    expect(res.body.message).toContain("沒有清掉")

    // 再按一次：以最新金額覆寫，成功
    const again = await pay(id)
    expect(again.status).toBe(200)
    expect(fake.db.payroll_adjustments.length).toBe(again.body.payroll.rowCount)
  })

  it("公會代墊款入帳不算獎金收入", async () => {
    fake.db.project_billings.push({ ...billing(P1, 900_000, "2026-03-02"), kind: "guild_advance" })
    const p1 = (await previewRun(TENANT_ID, "2026-09-30")).items.find((i) => i.projectId === P1)
    expect(p1).toMatchObject({ revenue: 4_000_000, grossProfit: 3_000_000 })
  })

  it("有主約時，獎金的合約分母只算主約", async () => {
    fake.db.contracts.find((c) => c.project_id === P1)!.is_primary = true
    fake.db.contracts.push({ ...contract(P1, 2_000_000), id: "c-other", is_primary: false })
    const p1 = (await previewRun(TENANT_ID, "2026-09-30")).items.find((i) => i.projectId === P1)
    expect(p1?.contractTotal).toBe(10_000_000)
  })

  it("Vercel：重算交給請求的 waitUntil，不必靠計時器也會等到跑完，多次觸發合併", async () => {
    const key = Symbol.for("@vercel/request-context")
    const store = globalThis as Record<symbol, unknown>
    const waits: Promise<unknown>[] = []
    store[key] = { get: () => ({ waitUntil: (p: Promise<unknown>) => waits.push(p) }) }
    try {
      const id = await createDraft()
      fake.db.project_billings.push(billing(P1, 1_000_000, "2026-05-01"))
      scheduleBonusRecompute(TENANT_ID, "test-1")
      scheduleBonusRecompute(TENANT_ID, "test-2")
      expect(waits.length).toBeGreaterThan(0)
      await Promise.all(waits) // 不呼叫 flush：靠 waitUntil 自己跑完
      const staff = fake.db.bonus_run_items.find((i) => i.run_id === id && i.project_id === P1 && i.employee_id === STAFF_ID)
      expect(Number(staff?.entitled_cumulative)).toBe(120_000)
    } finally {
      delete store[key]
    }
  })
})
