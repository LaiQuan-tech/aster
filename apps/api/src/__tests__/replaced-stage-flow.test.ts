import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 2026-12-24 驗收後修正：舊階段（被新階段取代）的尾款、超發、未發待確認、再複製，走完整路由。
 * fake-supabase，不連 DB；姓名、編號、金額都是假的。每入帳 10 萬：池 10,500，甲 50%＝5,250、乙 20%＝2,100。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))
const gap = vi.hoisted(() => ({ missing: false }))
vi.mock("../lib/schema-compat.js", async (original) => {
  const real = await original<typeof import("../lib/schema-compat.js")>()
  return { ...real, columnsExist: async (t: string, c: string) => !(gap.missing && /replaced_unpaid|copied_from/.test(c)) && real.columnsExist(t, c) }
})

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { billingsRouter } from "../routes/billings.js"
import { bonusRunsRouter } from "../routes/bonus-runs.js"
import { projectDuplicateRouter } from "../routes/project-duplicate.js"
import { projectsAnnualRouter } from "../routes/projects-annual.js"
import { projectsRouter } from "../routes/projects.js"
import { resetBillingBonusQuarterProbe } from "../services/billing-bonus.js"
import { resetBillingSharesProbe } from "../services/billing-shares.js"
import { flushBonusRecompute } from "../services/bonus-run-store.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
for (const r of [bonusRunsRouter, projectsAnnualRouter, projectsRouter, billingsRouter, projectDuplicateRouter]) app.use(r)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const HR = "bbbbbbbb-0000-4000-8000-000000000001"
const BOSS = "bbbbbbbb-0000-4000-8000-000000000002"
const A = "bbbbbbbb-0000-4000-8000-00000000000a"
const B = "bbbbbbbb-0000-4000-8000-00000000000b"
const OLD = "aaaaaaaa-0000-4000-8000-000000000001"
const SHORT: Record<string, string> = { [A]: "甲", [B]: "乙" }

let n = 0
const uid = (prefix: string) => `${prefix}0000000-0000-4000-8000-${String(++n).padStart(12, "0")}`
const billId = (k: number) => `f0000000-0000-4000-8000-${String(k).padStart(12, "0")}`
const bill = (k: number, amount: number, billedOn: string | null, over: Row = {}): Row => ({
  id: billId(k), tenant_id: TENANT_ID, project_id: OLD, installment_no: k, kind: "installment", percentage: null, milestone: null, planned_on: null,
  calculated_amount: String(amount), residue_applied: null, override_amount: null, override_reason: null, billed_on: billedOn, billed_amount: billedOn ? String(amount) : null,
  invoice_no: null, invoiced_on: null, received_on: null, received_amount: null, note: null, created_at: "2026-01-05T00:00:00Z", deleted_at: null, ...over,
})
const at = (day: string) => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date(`${day}T04:00:00Z`))
}
const call = (method: "get" | "post" | "patch" | "put", path: string, who: string, body?: object) => {
  const r = request(app)[method](path).set("Authorization", `Bearer ${who}`)
  return body ? r.send(body) : r
}
const ok = async (r: request.Test, status = 200) => {
  const res = await r
  expect(res.status, JSON.stringify(res.body)).toBe(status)
  await flushBonusRecompute()
  return res.body as Row
}
/** 每人應發；超發寫成負數；每期款獎金用「期N:姓名」。 */
const sum = (body: Row): Row => {
  const out: Row = {}
  for (const i of body.items as Row[]) if (i.projectId === OLD && (i.amount || i.overpaid)) out[SHORT[i.employeeId]!] = i.overpaid ? -i.overpaidBy : i.amount
  for (const i of (body.billingItems ?? []) as Row[]) out[`期${Number(i.billingId.slice(-3))}:${SHORT[i.employeeId]}`] = i.amount
  return out
}
const preview = (asOf: string, label: string) => ok(call("post", "/bonus-runs/preview", "hr", { asOf, label }))
async function approve(id: string) {
  await ok(call("post", `/bonus-runs/${id}/submit`, "hr", {}))
  await ok(call("post", `/bonus-runs/${id}/approve`, "boss", {}))
}
async function payQuarter(label: string, asOf: string, on: string) {
  at(on)
  const created = await ok(call("post", "/bonus-runs", "hr", { asOf, label }), 201)
  await approve(created.run.id)
  return sum(await ok(call("post", `/bonus-runs/${created.run.id}/pay`, "hr", { paidOn: on })))
}
const receive = (k: number, on: string, loggedOn = on) => {
  at(loggedOn)
  return ok(call("post", `/billings/${billId(k)}/receive`, "hr", { receivedOn: on }))
}
const unreceive = (k: number, on: string) => {
  at(on)
  return ok(call("post", `/billings/${billId(k)}/unreceive`, "hr", { reason: "退票" }))
}
const duplicate = (on: string, extra: object = {}, who = "boss") => {
  at(on)
  return call("post", `/projects/${OLD}/duplicate`, who, { kind: "change", amount: 300_000, reason: "測試變更", ...extra })
}
const archive = (on: string, archived: boolean, who = "boss") => {
  at(on)
  return ok(call("patch", `/projects/${OLD}`, who, { archived }))
}
const old = () => fake.db.projects!.find((p) => p.id === OLD)!
/** Q1 已發完，5/10 建新階段並封存。 */
async function replaced(): Promise<string> {
  await receive(1, "2026-03-10")
  await payQuarter("2026-Q1", "2026-03-31", "2026-04-05")
  return (await ok(duplicate("2026-05-10"), 201)).project.id as string
}
/** 每期款獎金：甲分到 amount，發獎金日 on（null＝沒填）。 */
function billingShare(k: number, on: string | null, amount: number) {
  fake.db.project_billing_bonus_dates!.push({ billing_id: billId(k), tenant_id: TENANT_ID, project_id: OLD, bonus_paid_on: on, bonus_amount: null, formula_note: null })
  fake.db.project_billing_shares!.push({ id: `s${k}`, tenant_id: TENANT_ID, project_id: OLD, billing_id: billId(k), employee_id: A, amount: String(amount), note: null })
}

beforeEach(() => {
  gap.missing = false
  fake.reset()
  resetBillingBonusQuarterProbe()
  resetBillingSharesProbe()
  resetColumnProbeCache()
  n = 0
  const emp = (id: string, user: string, role: string): Row => ({ id, tenant_id: TENANT_ID, user_id: user, role, dept_id: null, name: `測試${SHORT[id] ?? user}`, emp_no: null, status: "active" })
  fake.db.employees = [emp(HR, "hr", "hr_admin"), emp(BOSS, "boss", "employee"), emp(A, "ua", "employee"), emp(B, "ub", "employee")]
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: BOSS } } }]
  fake.db.project_settings = [{ tenant_id: TENANT_ID, vat_rate: "0.05", disciplines: ["電機"], default_share_pct_by_role: {}, stamp_duty_rate: "0.001", stamp_duty_lookback_years: 7 }]
  fake.db.projects = [{
    id: OLD, tenant_id: TENANT_ID, code: "T-1", name: "測試案", fiscal_year: 2026, description: null, status: "active", archived_at: null, archive_reason: null,
    replaced_by_project_id: null, opened_on: "2026-01-01", dept_id: null, lead_emp_id: null, share_mode: "pool_pct", bonus_pool: null, bonus_rate_pct: "10",
    created_at: "2026-01-01T00:00:00Z", client_id: null, parent_project_id: null, kind: "main", reserved_at: null, design_scope: [], other_expenses: "0", engineers: {}, company_id: null, deleted_at: null, project_no: null,
  }]
  const member = (e: string, pct: number): Row => ({ id: uid("a"), tenant_id: TENANT_ID, project_id: OLD, employee_id: e, role_in_project: "member", share_pct: String(pct), share_amount: null, created_at: "2026-01-01T00:00:00Z", deleted_at: null })
  fake.db.project_members = [member(A, 50), member(B, 20)]
  fake.db.contracts = [{ id: uid("c"), tenant_id: TENANT_ID, project_id: OLD, our_role: "contractor", doc_type: "contract", amount: "1000000", is_primary: true, deleted_at: null, signed_on: null, created_at: "2026-01-01T00:00:00Z" }]
  fake.db.project_billings = [bill(1, 400_000, "2026-02-01"), bill(2, 200_000, "2026-04-01"), bill(3, 100_000, "2026-04-02"), bill(4, 300_000, null)]
  for (const t of ["disbursements", "disbursement_allocations", "project_subcontracts", "project_subcontract_payments", "bonus_runs", "bonus_run_items", "bonus_run_billing_items", "project_billing_shares", "project_billing_bonus_dates", "project_billing_bonus_caps", "notifications", "audit_logs", "project_share_adjustments"]) fake.db[t] = []
  fake.rpcHandlers.replace_bonus_run_billing_items = (a: Row) => {
    fake.db.bonus_run_billing_items = fake.db.bonus_run_billing_items!.filter((r) => r.run_id !== a.p_run_id)
    for (const i of a.p_items as Row[]) fake.db.bonus_run_billing_items!.push({ id: uid("d"), tenant_id: TENANT_ID, run_id: a.p_run_id, ...i, amount: String(i.amount) })
    return { data: (a.p_items as Row[]).length, error: null }
  }
})
afterEach(() => vi.useRealTimers())

describe("尾款判斷基準是第一次被取代的時間", () => {
  it("尾款入帳後取消封存再封存 → 尾款照列、下一季也不漏，且只發一次", async () => {
    await replaced()
    await receive(2, "2026-06-20")
    await archive("2026-06-22", false)
    await archive("2026-06-23", true, "hr")
    expect(sum(await preview("2026-06-30", "2026-Q2"))).toEqual({ 甲: 10_500, 乙: 4_200 })
    expect(await payQuarter("2026-Q3", "2026-09-30", "2026-10-05")).toEqual({ 甲: 10_500, 乙: 4_200 })
    expect(sum(await preview("2026-12-31", "2026-Q4"))).toEqual({})
  })

  it("封存當天入帳、封存前收款但封存後才登錄 → 沒算過就列入尾款", async () => {
    await replaced()
    await receive(2, "2026-05-10")
    await receive(3, "2026-05-09", "2026-05-12")
    expect(sum(await preview("2026-06-30", "2026-Q2"))).toEqual({ 甲: 15_750, 乙: 6_300 })
    await payQuarter("2026-Q2", "2026-06-30", "2026-07-05")
    expect(sum(await preview("2026-09-30", "2026-Q3"))).toEqual({})
  })
})

describe("超發與一般案一致", () => {
  it("尾款發放後退款 → 顯示超發；之後另一筆尾款入帳先抵超發", async () => {
    await replaced()
    await receive(2, "2026-06-20")
    await payQuarter("2026-Q2", "2026-06-30", "2026-07-05")
    await unreceive(2, "2026-07-10")
    expect(sum(await preview("2026-09-30", "2026-Q3"))).toEqual({ 甲: -10_500, 乙: -4_200 })
    await receive(3, "2026-08-10")
    expect(sum(await preview("2026-09-30", "2026-Q3"))).toEqual({ 甲: -5_250, 乙: -2_100 })
  })

  it("每期款獎金發放後撤銷入帳 → 列超發提醒，金額不動；重新入帳後不再列也不重發", async () => {
    old().bonus_rate_pct = null
    billingShare(1, "2026-03-20", 111)
    await receive(1, "2026-03-10")
    expect(await payQuarter("2026-Q1", "2026-03-31", "2026-04-05")).toEqual({ "期1:甲": 111 })
    await unreceive(1, "2026-04-10")
    const p = await preview("2026-06-30", "2026-Q2")
    expect(p.snapshot.overpaidBillingItems).toMatchObject([{ billingId: billId(1), employeeId: A, amount: 111 }])
    expect(sum(p)).toEqual({})
    await receive(1, "2026-05-01")
    const again = await preview("2026-06-30", "2026-Q2")
    expect(again.snapshot).not.toHaveProperty("overpaidBillingItems")
    expect(sum(again)).toEqual({})
  })
})

it("期款已入帳但沒填發獎金日 → 待發提示列出，不進金額；填了就不列", async () => {
  old().bonus_rate_pct = null
  billingShare(1, null, 333)
  expect((await preview("2026-03-31", "2026-Q1")).snapshot).not.toHaveProperty("undatedBillingItems")
  await receive(1, "2026-03-10")
  const p = await preview("2026-03-31", "2026-Q1")
  expect(p.snapshot.undatedBillingItems).toMatchObject([{ billingId: billId(1), employeeId: A, amount: 333, receivedOn: "2026-03-10" }])
  expect(sum(p)).toEqual({})
  fake.db.project_billing_bonus_dates![0]!.bonus_paid_on = "2026-03-20"
  const dated = await preview("2026-03-31", "2026-Q1")
  expect(dated.snapshot).not.toHaveProperty("undatedBillingItems")
  expect(sum(dated)).toEqual({ "期1:甲": 333 })
})

describe("被取代前沒發的獎金：老闆決定", () => {
  const url = `/projects/${OLD}/replaced-unpaid-bonus`
  /** 期1（40 萬）入帳但沒發就強制封存；之後期2 尾款入帳。未發：甲 21,000＋乙 8,400。 */
  async function forced() {
    await receive(1, "2026-03-10")
    await ok(duplicate("2026-05-10", { force: true }), 201)
    await receive(2, "2026-06-20")
  }

  it("沒決定前只發尾款並列警示；HR 看得到但不能決定，一般員工看不到", async () => {
    await forced()
    const p = await preview("2026-06-30", "2026-Q2")
    expect(sum(p)).toEqual({ 甲: 10_500, 乙: 4_200 })
    expect(p.snapshot.replacedUnpaid).toMatchObject([{ projectId: OLD, total: 29_400, decision: null }])
    expect(await ok(call("get", url, "hr"))).toMatchObject({ unpaid: { total: 29_400, decision: null }, canDecide: false })
    expect((await call("get", url, "ua")).status).toBe(403)
    expect((await call("put", url, "hr", { decision: "include", expectedTotal: 29_400 })).status).toBe(403)
    expect(old().replaced_unpaid_decision ?? null).toBeNull()
  })

  it("納入 → 連同尾款發一次，不重複；寫稽核", async () => {
    await forced()
    expect((await call("put", url, "boss", { decision: "include", expectedTotal: 1 })).body).toMatchObject({ error: "amount_changed", total: 29_400 })
    expect(await ok(call("put", url, "boss", { decision: "include", expectedTotal: 29_400 }))).toMatchObject({ unpaid: { decision: "include" }, canDecide: true })
    expect(fake.db.audit_logs!.find((r) => r.context === "PUT /projects/:id/replaced-unpaid-bonus")).toMatchObject({ actor_emp_id: BOSS, record_id: OLD })
    expect(await payQuarter("2026-Q2", "2026-06-30", "2026-07-05")).toEqual({ 甲: 31_500, 乙: 12_600 })
    expect(sum(await preview("2026-09-30", "2026-Q3"))).toEqual({})
  })

  it("不納入 → 只發尾款；取消決定回到待確認", async () => {
    await forced()
    await ok(call("put", url, "boss", { decision: "exclude", expectedTotal: 29_400 }))
    expect(sum(await preview("2026-06-30", "2026-Q2"))).toEqual({ 甲: 10_500, 乙: 4_200 })
    expect(await ok(call("put", url, "boss", { decision: null, expectedTotal: 29_400 }))).toMatchObject({ unpaid: { decision: null } })
  })

  it("已發清 → 沒有清單、不能決定；migration 0128 未套用 → 409", async () => {
    await replaced()
    expect(await ok(call("get", url, "boss"))).toMatchObject({ unpaid: null })
    expect((await call("put", url, "boss", { decision: "include", expectedTotal: 0 })).body.error).toBe("no_replaced_unpaid_bonus")
    gap.missing = true
    expect((await call("put", url, "boss", { decision: "include", expectedTotal: 0 })).body.error).toBe("migration_required")
    expect(await ok(call("get", url, "boss"))).toMatchObject({ canDecide: false })
  })

  it("封存前那批在封存後沖銷 → 列待確認，不會無聲消失", async () => {
    await replaced()
    const q1 = fake.db.bonus_runs![0]!
    at("2026-05-12")
    const reversal = await ok(call("post", `/bonus-runs/${q1.id}/reverse`, "hr", { reason: "發錯" }), 201)
    await approve(reversal.run.id)
    await ok(call("post", `/bonus-runs/${reversal.run.id}/pay`, "hr", { paidOn: "2026-05-13" }))
    expect((await preview("2026-06-30", "2026-Q2")).snapshot.replacedUnpaid).toMatchObject([{ projectId: OLD, total: 29_400, decision: null }])
  })
})

describe("不納入與待確認的獎金，換任何方式試算都不會被發出去", () => {
  const url = `/projects/${OLD}/replaced-unpaid-bonus`
  const decide = (decision: string | null, expectedTotal: number) => ok(call("put", url, "boss", { decision, expectedTotal }))
  const U = [{ employeeId: A, amount: 21_000 }, { employeeId: B, amount: 8_400 }]
  /** 3/10 入帳 40 萬沒發，5/10 強制取代。 */
  async function forced(): Promise<string> {
    await receive(1, "2026-03-10")
    const id = (await ok(duplicate("2026-05-10", { force: true }), 201)).project.id as string
    at("2026-05-11")
    return id
  }
  const listed = (p: Row, decision: string | null, reason: string | null) => {
    expect(p.snapshot.replacedUnpaid).toMatchObject([{ projectId: OLD, total: 29_400, decision, members: U }])
    if (reason) expect(p.snapshot.replacedUnpaid[0].reason).toContain(reason)
    else expect(p.snapshot.replacedUnpaid[0].reason).toBeNull()
  }
  async function reverse(run: Row, on: string) {
    at(on)
    const r = await ok(call("post", `/bonus-runs/${run.id}/reverse`, "hr", { reason: "發錯" }), 201)
    await approve(r.run.id)
    await ok(call("post", `/bonus-runs/${r.run.id}/pay`, "hr", { paidOn: on }))
  }

  it("基準日早於取代日（補做 Q1）：待確認、不納入都不發但列出；納入照發一次", async () => {
    await forced()
    const pending = await preview("2026-03-31", "2026-Q1")
    expect(sum(pending)).toEqual({})
    listed(pending, null, "待老闆確認")
    await decide("exclude", 29_400)
    const excluded = await preview("2026-03-31", "2026-Q1")
    expect(sum(excluded)).toEqual({})
    listed(excluded, "exclude", "不納入")
    expect(await payQuarter("2026-Q1", "2026-03-31", "2026-05-12")).toEqual({})
    await decide("include", 29_400)
    expect(await payQuarter("2026-Q2", "2026-03-31", "2026-05-13")).toEqual({ 甲: 21_000, 乙: 8_400 })
    for (const asOf of ["2026-03-31", "2026-06-30"]) {
      const after = await preview(asOf, "2026-Q3")
      expect(sum(after), asOf).toEqual({})
      expect(after.snapshot).not.toHaveProperty("replacedUnpaid")
    }
  })

  it("取代前已送出的 Q1 草稿：取代後重算就不再含這筆", async () => {
    await receive(1, "2026-03-10")
    at("2026-04-05")
    const run = (await ok(call("post", "/bonus-runs", "hr", { asOf: "2026-03-31", label: "2026-Q1" }), 201)).run
    await ok(duplicate("2026-05-10", { force: true }), 201)
    expect(sum(await ok(call("get", `/bonus-runs/${run.id}`, "hr")))).toEqual({})
  })

  it.each([["exclude", "不納入"], [null, "待老闆確認"]] as const)("決定 %s：撤銷入帳後用較晚日期重登，仍不發並列出", async (decision, reason) => {
    await forced()
    if (decision) await decide(decision, 29_400)
    await unreceive(1, "2026-05-15")
    expect(sum(await preview("2026-06-30", "2026-Q2"))).toEqual({})
    await receive(1, "2026-05-20")
    const p = await preview("2026-06-30", "2026-Q2")
    expect(sum(p)).toEqual({})
    listed(p, decision, reason)
  })

  it.each([["exclude", "不納入"], [null, "待老闆確認"]] as const)("決定 %s：取消封存期間試算，仍不發並列出；尾款照發", async (decision, reason) => {
    await forced()
    if (decision) await decide(decision, 29_400)
    await receive(2, "2026-06-20")
    await archive("2026-06-21", false)
    const p = await preview("2026-06-30", "2026-Q2")
    expect(sum(p)).toEqual({ 甲: 10_500, 乙: 4_200 })
    listed(p, decision, reason)
    expect(await ok(call("get", url, "boss"))).toMatchObject({ unpaid: { total: 29_400, decision } })
    await payQuarter("2026-Q2", "2026-06-30", "2026-07-05")
    await archive("2026-07-06", true, "hr")
    const next = await preview("2026-09-30", "2026-Q3")
    expect(sum(next)).toEqual({})
    listed(next, decision, reason)
  })

  it("不納入之後把新階段刪掉、舊階段回到一般案：仍不發，取消決定才發", async () => {
    const successor = await forced()
    await decide("exclude", 29_400)
    fake.db.projects!.find((p) => p.id === successor)!.deleted_at = "2026-05-12T00:00:00Z"
    Object.assign(old(), { archived_at: null, archive_reason: null, replaced_by_project_id: null, status: "active" })
    const p = await preview("2026-06-30", "2026-Q2")
    expect(sum(p)).toEqual({})
    listed(p, "exclude", "不納入")
    await decide(null, 29_400)
    expect(sum(await preview("2026-06-30", "2026-Q2"))).toEqual({ 甲: 21_000, 乙: 8_400 })
  })

  it("沒有待決定的獎金不受影響：取代後才登錄的取代前收款，基準日早於取代日也照發", async () => {
    await replaced()
    await receive(2, "2026-04-20", "2026-05-12")
    const p = await preview("2026-04-30", "2026-Q2")
    expect(sum(p)).toEqual({ 甲: 10_500, 乙: 4_200 })
    expect(p.snapshot).not.toHaveProperty("replacedUnpaid")
  })

  it("納入的批次沖銷後回到待確認，不自動再發；重新納入才發", async () => {
    await forced()
    await decide("include", 29_400)
    expect(await payQuarter("2026-Q2", "2026-06-30", "2026-07-05")).toEqual({ 甲: 21_000, 乙: 8_400 })
    await reverse(fake.db.bonus_runs![0]!, "2026-07-10")
    const p = await preview("2026-09-30", "2026-Q3")
    expect(sum(p)).toEqual({})
    listed(p, null, "待老闆確認")
    await decide("include", 29_400)
    expect(await payQuarter("2026-Q3", "2026-09-30", "2026-10-05")).toEqual({ 甲: 21_000, 乙: 8_400 })
    expect(sum(await preview("2026-12-31", "2026-Q4"))).toEqual({})
  })

  it("只含尾款的批次沖銷，不影響「不納入」的決定", async () => {
    await forced()
    await decide("exclude", 29_400)
    await receive(2, "2026-06-20")
    await payQuarter("2026-Q2", "2026-06-30", "2026-07-05")
    await reverse(fake.db.bonus_runs![0]!, "2026-07-10")
    const p = await preview("2026-09-30", "2026-Q3")
    expect(sum(p)).toEqual({ 甲: 10_500, 乙: 4_200 })
    listed(p, "exclude", "不納入")
  })

  it("改趴數後總額相同但每人不同 → 決定失效，回到待確認", async () => {
    await forced()
    await decide("include", 29_400)
    for (const m of fake.db.project_members!.filter((m) => m.project_id === OLD)) m.share_pct = m.employee_id === A ? "40" : "30"
    const p = await preview("2026-06-30", "2026-Q2")
    expect(sum(p)).toEqual({})
    expect(p.snapshot.replacedUnpaid).toMatchObject([{ total: 29_400, decision: null, members: [{ employeeId: A, amount: 16_800 }, { employeeId: B, amount: 12_600 }] }])
  })

  it("migration 0128 未套用：一律待確認，照列不發", async () => {
    await forced()
    gap.missing = true
    const p = await preview("2026-03-31", "2026-Q1")
    expect(sum(p)).toEqual({})
    listed(p, null, "待老闆確認")
  })
})

describe("已被取代的舊階段不可再次複製", () => {
  it("封存中、取消封存後都 409 並告知新階段；新階段刪除後可再複製", async () => {
    const successor = await replaced()
    const again = await duplicate("2026-05-11")
    expect([again.status, again.body.error, again.body.replacedByProjectId]).toEqual([409, "project_already_replaced", successor])
    await archive("2026-05-12", false)
    expect((await duplicate("2026-05-12")).status).toBe(409)
    expect(fake.db.projects).toHaveLength(2)
    fake.db.projects!.find((p) => p.id === successor)!.deleted_at = "2026-05-13T00:00:00Z"
    expect((await duplicate("2026-05-13")).status).toBe(201)
  })
})

it("其他支出不影響獎金池（毛利制也一樣），所以鎖定後不用鎖", async () => {
  fake.db.tenants![0]!.features.bonus = { poolBasis: "gross_profit" }
  await receive(1, "2026-03-10")
  const before = sum(await preview("2026-03-31", "2026-Q1"))
  expect(Object.keys(before)).toHaveLength(2)
  old().other_expenses = "350000"
  expect(sum(await preview("2026-03-31", "2026-Q1"))).toEqual(before)
})

describe("總表與專案列表合計", () => {
  const annual = (q = "") => ok(call("get", `/projects/annual?year=2026${q}`, "hr"))
  const row = (t: Row, id: string) => (t.rows as Row[]).find((r) => r.projectId === id)

  it("新舊階段合計＝原合約，勾不勾「顯示已封存」都一樣；舊階段看得到應收與未收", async () => {
    const before = await annual()
    expect(before.totals.amountUntaxed).toBe(1_000_000)
    const successor = await replaced()
    for (const q of ["", "&includeArchived=1"]) {
      const t = await annual(q)
      expect(t.totals, q).toMatchObject({ count: 2, amountUntaxed: 1_000_000, billedTotal: 700_000 })
      expect(row(t, OLD), q).toMatchObject({ amountUntaxed: 700_000, unreceived: 300_000 })
      expect(row(t, successor), q).toMatchObject({ amountUntaxed: 300_000 })
    }
  })

  describe("下包成本新舊階段只計一次", () => {
    const S = (k: number) => `e0000000-0000-4000-8000-${String(k).padStart(12, "0")}`
    const cost = async () => (await annual()).totals.subcontractTotal
    beforeEach(() => {
      fake.db.vendors = []
      const base = { tenant_id: TENANT_ID, project_id: OLD, kind: "subcontract", discipline: "電機", vendor_id: null, contact: null, billing_basis: null, order_type: null, contract_id: null, withholding_rate: "0", withholding_threshold: "20000", note: null, deleted_at: null, created_at: "2026-01-01T00:00:00Z" }
      fake.db.project_subcontracts = [
        { ...base, id: S(1), vendor_name: "測試廠商甲", item: "配電", amount: "100000", sort_order: 1 },
        { ...base, id: S(2), vendor_name: "測試廠商乙", item: "照明", amount: "50000", sort_order: 2 },
      ]
    })
    const copies = (id: string) => fake.db.project_subcontracts!.filter((s) => s.project_id === id)

    it("新階段改了項目、廠商、科別 → 仍是同一筆；新階段另加的照計", async () => {
      expect(await cost()).toBe(150_000)
      const id = await replaced()
      expect(copies(id).map((s) => s.copied_from_subcontract_id)).toEqual([S(1), S(2)])
      expect(await cost()).toBe(150_000)
      Object.assign(copies(id)[0]!, { item: "改名項目", vendor_name: "測試廠商丙", discipline: "消防" })
      expect(await cost()).toBe(150_000)
      fake.db.project_subcontracts!.push({ ...copies(id)[0]!, id: S(9), copied_from_subcontract_id: null, item: "新增", amount: "7000" })
      expect(await cost()).toBe(157_000)
    })

    it("有來源標記的列改成跟另一筆舊階段項目同名，不會誤把那筆排除", async () => {
      const id = await replaced()
      copies(id)[1]!.deleted_at = "2026-05-11T00:00:00Z"
      Object.assign(copies(id)[0]!, { item: "照明", vendor_name: "測試廠商乙" })
      expect(await cost()).toBe(150_000)
    })

    it("欄位還沒套用：複製不寫標記，總表退回文字比對", async () => {
      gap.missing = true
      const id = await replaced()
      expect(copies(id)).toHaveLength(2)
      expect(copies(id)[0]).not.toHaveProperty("copied_from_subcontract_id")
      expect(await cost()).toBe(150_000)
      gap.missing = false
      resetColumnProbeCache()
      expect(await cost()).toBe(150_000)
    })
  })

  it("一般手動封存：結案的預設就列（I-4，年度總額才不會少算）；暫停的勾了才列；金額照合約", async () => {
    old().status = "closed"
    await archive("2026-05-10", true)
    expect(row(await annual(), OLD)).toMatchObject({ amountUntaxed: 1_000_000 })
    old().status = "suspended"
    expect((await annual()).rows).toEqual([])
    expect(row(await annual("&includeArchived=1"), OLD)).toMatchObject({ amountUntaxed: 1_000_000 })
  })

  it("應收清單：舊階段只列已請款未收的兩期，沒請款的已移到新階段", async () => {
    await replaced()
    const rows = (await ok(call("get", "/projects/receivables?state=all&status=open", "hr"))).receivables as Row[]
    expect(rows.filter((r) => r.projectId === OLD).map((r) => r.installmentNo)).toEqual([2, 3])
  })

  it("專案列表總表檢視預設列出舊階段；一般列表仍不列", async () => {
    await replaced()
    expect(((await ok(call("get", "/projects?view=register", "hr"))).projects as Row[]).map((p) => p.id)).toContain(OLD)
    expect(((await ok(call("get", "/projects", "hr"))).projects as Row[]).map((p) => p.id)).not.toContain(OLD)
  })
})

describe("技師科別", () => {
  it("移除科別後存其他欄位或別科，舊科別的技師保留；明確送 null 才清", async () => {
    old().engineers = { 消防: { name: "測試技師" }, 電機: null }
    await ok(call("patch", `/projects/${OLD}`, "hr", { engineers: { 電機: { name: "假技師" } } }))
    expect(old().engineers).toMatchObject({ 消防: { name: "測試技師" }, 電機: { name: "假技師" } })
    await ok(call("patch", `/projects/${OLD}`, "hr", { engineers: { 電機: null, 消防: null } }))
    expect(old().engineers.消防).toBeNull()
    expect((await call("patch", `/projects/${OLD}`, "hr", { engineers: { 沒有這科: { name: "x" } } })).status).toBe(400)
  })

  it("重複科別與空清單 → 400，不寫入", async () => {
    for (const disciplines of [["電機", "電機"], ["電機", " 電機 "], []]) {
      expect((await call("put", "/project-settings", "hr", { disciplines })).status, JSON.stringify(disciplines)).toBe(400)
    }
    expect(fake.db.project_settings![0]!.disciplines).toEqual(["電機"])
    await ok(call("put", "/project-settings", "hr", { disciplines: ["電機", "消防"] }))
  })
})
