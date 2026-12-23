import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。識別碼、名稱都是假值（repo 是公開的）。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { leaveTypesRouter } from "../routes/leave-types.js"
import { requestsRouter } from "../routes/requests.js"
import { leaveEntriesOf, leavePayContextFor, loadLeavePayRaw } from "../services/leave-pay-context.js"
import { listLeaveSettlement } from "../services/leave-settlement.js"
import { leaveDaysOf } from "../services/employee-statements.js"
import { withEmployeeLeaveLock } from "../services/leave-approval-lock.js"
import { ensureStatutoryLeaveTypes, forgetStatutorySync } from "../services/statutory-leave-sync.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(leaveTypesRouter)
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
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const HR = "bbbbbbbb-0000-4000-8000-000000000001"
const MGR = "bbbbbbbb-0000-4000-8000-000000000002"
const STAFF = "bbbbbbbb-0000-4000-8000-000000000004"
const lt = (n: number) => `cccccccc-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`
const LT = { personal: lt(1), family: lt(2), marriage: lt(3), sick: lt(4), childcare: lt(5), bereave: lt(6) } as const

const employee = (id: string, userId: string, role: string): Row => ({
  id, tenant_id: TENANT_ID, user_id: userId, role, name: `測試員工 ${userId}`, emp_no: null, dept_id: null, status: "active", hire_date: "2020-01-01",
})
const type = (id: string, code: string, name: string, rate: string): Row => ({
  id, tenant_id: TENANT_ID, code, name, paid: rate !== "1.00", deduct_rate: rate, special: false, requires_attachment: false, created_at: "2026-01-01T00:00:00Z",
})

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  forgetStatutorySync(TENANT_ID)
  forgetStatutorySync(OTHER_TENANT_ID)
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [employee(HR, "u-hr", "hr_admin"), employee(MGR, "u-mgr", "manager"), employee(STAFF, "u-staff", "employee")]
  fake.db.approval_flows = [{ tenant_id: TENANT_ID, applies_to: "leave", mode: "list", approver_emp_ids: [MGR] }]
  fake.db.leave_types = [
    type(LT.personal, "personal", "事假", "1.00"),
    type(LT.family, "family_care", "家庭照顧假", "1.00"),
    type(LT.marriage, "marriage", "婚假", "0.00"),
    type(LT.sick, "sick", "病假", "0.50"),
    type(LT.childcare, "childcare_leave", "育兒假", "1.00"),
    type(LT.bereave, "bereavement_3", "喪假（曾祖父母、兄弟姊妹、配偶之祖父母）", "0.00"),
  ]
  fake.db.leave_balances = []
  fake.db.leave_requests = []
})

const auth = (t: string) => ({ Authorization: `Bearer ${t}` })
const dates = (from: string, n: number) =>
  Array.from({ length: n }, (_, i) => {
    const d = new Date(`${from}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() + i)
    return d.toISOString().slice(0, 10)
  })
const body = (leaveTypeId: string, from: string, n: number, extra: Row = {}) => {
  const ds = dates(from, n)
  return {
    kind: "leave",
    leaveTypeId,
    startAt: `${ds[0]}T01:00:00.000Z`,
    endAt: `${ds[n - 1]}T09:00:00.000Z`,
    hours: 8 * n,
    segments: ds.map((date) => ({ date, startTime: "09:00", endTime: "17:00", hours: 8 })),
    ...extra,
  }
}
/** 直接放一張已核准的單（以前的紀錄）。 */
const approved = (id: string, leaveTypeId: string, from: string, n: number, extra: Row = {}): Row => {
  const b = body(leaveTypeId, from, n)
  return {
    id, tenant_id: TENANT_ID, employee_id: STAFF, kind: "leave", leave_type_id: leaveTypeId, status: "approved", deleted_at: null,
    start_at: b.startAt, end_at: b.endAt, hours: b.hours, segments: b.segments, statutory_split: null, statutory_event_date: null, ...extra,
  }
}
const send = (b: Row) => request(server).post("/requests").set(auth("u-staff")).send(b)
const approve = (id: string, b: Row = {}) => request(server).post(`/requests/${id}/approve`).set(auth("u-mgr")).send(b)
const row = (id: string) => fake.db.leave_requests!.find((r) => r.id === id) as Row
const usedOf = (typeId: string) =>
  (fake.db.leave_balances ?? []).filter((b) => b.leave_type_id === typeId && b.employee_id === STAFF).reduce((s, b) => s + Number(b.used), 0)
const file = async (b: Row): Promise<string> => {
  const res = await send(b)
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return res.body.requestId as string
}

/** 員工在「我的申請」確認：先看說明（409），再確認。 */
const confirmSplit = async (id: string) => {
  const post = (b: Row) => request(server).post(`/requests/${id}/confirm-statutory-split`).set(auth("u-staff")).send(b)
  const ask = await post({})
  expect(ask.status, JSON.stringify(ask.body)).toBe(409)
  const ok = await post({ acknowledgeStatutorySplit: true, acknowledgedSplitHours: ask.body.split.hours })
  expect(ok.status, JSON.stringify(ok.body)).toBe(200)
}


const as = (token: string) => ({
  get: (path: string) => request(server).get(path).set(auth(token)),
  post: (path: string, b: Row = {}) => request(server).post(path).set(auth(token)).send(b),
  patch: (path: string, b: Row) => request(server).patch(path).set(auth(token)).send(b),
  del: (path: string) => request(server).delete(path).set(auth(token)),
})
const bucket = (leaveTypeId: string, used: number, over: Row = {}): Row => ({
  id: `b-${leaveTypeId.slice(-2)}`, tenant_id: TENANT_ID, employee_id: STAFF, leave_type_id: leaveTypeId, year: 2027,
  period_start: "2027-01-01", period_end: "2027-12-31", source: "ledger", entitled: 0, used, deferred: 0, ...over,
})
const card = async (token: string, id: string): Promise<Row> => {
  const res = await as(token).get("/requests/pending-approvals")
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return (res.body.requests as Row[]).find((r) => r.id === id)!
}
const notified = (employeeId: string) => (fake.db.notifications ?? []).filter((n) => n.employee_id === employeeId && JSON.stringify(n).includes("split_confirm"))

describe("喪假：是不是同一次喪事", () => {
  const dead = (d: string, relation = "sibling") => ({ statutoryEventDate: d, bereavementRelation: relation })

  it("缺往生日期或關係 → 不能送單", async () => {
    for (const extra of [{}, { statutoryEventDate: "2027-05-30" }, { bereavementRelation: "sibling" }]) {
      const res = await send(body(LT.bereave, "2027-06-01", 1, extra))
      expect(res.status).toBe(400)
      expect(res.body.error).toBe("statutory_event_required")
      expect(res.body.message).toMatch(/往生/)
    }
  })

  it("日數依關係決定，不看選了哪一項喪假：父母 8 日", async () => {
    await file(body(LT.bereave, "2027-06-01", 8, dead("2027-05-30", "father")))
  })

  it("100 日內的兩次喪事不合併，簽核卡標「視為另一次事件」", async () => {
    fake.db.leave_requests = [approved("old", LT.bereave, "2027-04-01", 3, { statutory_event_date: "2027-03-30", statutory_split: { relation: "sibling" } })]
    const id = await file(body(LT.bereave, "2027-06-01", 3, dead("2027-05-30")))
    const info = (await card("u-mgr", id)).statutory_info
    expect(info).toMatchObject({ eventLabel: "往生日期", eventDate: "2027-05-30", relationLabel: "兄弟姊妹", splitHours: 0 })
    expect(info.infos.join()).toContain("視為另一次事件")
  })

  it("舊單缺資料 → 不自動拆、要簽核人確認；HR 補上後照同一次喪事計算，已核准的單不變", async () => {
    fake.db.leave_requests = [approved("old", LT.bereave, "2027-05-20", 3)]
    const b = body(LT.bereave, "2027-06-01", 2, dead("2027-05-18"))
    const ask = await send(b)
    expect(ask.status).toBe(409)
    expect(ask.body.split).toBeNull()
    expect(ask.body.message).toContain("人資補上資料")
    const id = await file({ ...b, acknowledgeStatutorySplit: true })
    expect((await approve(id)).body.error).toBe("statutory_leave_review_required")

    const event = { eventDate: "2027-05-18", relation: "sibling" }
    expect((await as("u-staff").patch("/requests/old/statutory-event", event)).status).toBe(403)
    expect((await as("u-hr").patch("/requests/old/statutory-event", { eventDate: "2027-05-18" })).status).toBe(400)
    const before = structuredClone(row("old"))
    expect((await as("u-hr").patch("/requests/old/statutory-event", event)).status).toBe(200)
    expect(row("old")).toMatchObject({ status: "approved", hours: before.hours, statutory_event_date: "2027-05-18", statutory_split: { relation: "sibling" } })
    expect((fake.db.audit_logs ?? []).some((a) => String(a.context).includes("補登法定假事件"))).toBe(true)
    // 補完後認得出是同一次：3 日已用完，這 2 日要改成事假 → 要員工確認
    expect((await approve(id)).body.error).toBe("statutory_split_employee_confirm_required")
  })
})

describe("員工確認拆分", () => {
  const old7 = () => [approved("old", LT.family, "2027-03-01", 7)]

  it("沒確認的待簽單：核准擋下、只發一次站內通知、簽核人看得到會拆多少；本人確認後才拆", async () => {
    const id = await file(body(LT.family, "2027-06-01", 2))
    fake.db.leave_requests!.push(...old7())
    const info = (await card("u-mgr", id)).statutory_info
    expect(info).toMatchObject({ splitHours: 16, employeeConfirmed: false })
    expect(info.message).toContain("事假 2 天")
    expect((await card("u-mgr", id)).statutory_split).toBeUndefined()

    for (let i = 0; i < 2; i += 1) {
      const res = await approve(id, { overLimitConsent: true })
      expect(res.status).toBe(409)
      expect(res.body.error).toBe("statutory_split_employee_confirm_required")
    }
    expect(row(id).status).toBe("pending")
    expect(usedOf(LT.personal)).toBe(0)
    expect(notified(STAFF)).toHaveLength(1)

    expect((await as("u-mgr").post(`/requests/${id}/confirm-statutory-split`, { acknowledgeStatutorySplit: true })).status).toBe(404)
    expect((await as("u-staff").post(`/requests/${id}/confirm-statutory-split`, { acknowledgeStatutorySplit: true, acknowledgedSplitHours: 8 })).status).toBe(409)
    await confirmSplit(id)
    expect((await card("u-mgr", id)).statutory_info.employeeConfirmed).toBe(true)
    expect((await approve(id)).status).toBe(200)
    expect(row(id).statutory_split).toMatchObject({ hours: 16, confirmed: { byEmpId: STAFF, hours: 16 } })
  })

  it("確認後實際要拆的時數變了 → 擋下重新確認；變成不用拆 → 直接核准、不拆", async () => {
    fake.db.leave_requests = [approved("old", LT.family, "2027-03-01", 6)]
    const id = await file(body(LT.family, "2027-06-01", 2, { acknowledgeStatutorySplit: true }))
    fake.db.leave_requests!.push(approved("more", LT.family, "2027-04-01", 1))
    expect((await approve(id)).body.error).toBe("statutory_split_employee_confirm_required")
    fake.db.leave_requests = [row(id)]
    expect((await approve(id)).status).toBe(200)
    expect(row(id).statutory_split.toLeaveTypeId).toBeUndefined()
    expect([usedOf(LT.family), usedOf(LT.personal)]).toEqual([16, 0])
  })
})

describe("同時核准", () => {
  beforeEach(() => {
    fake.uniques.leave_approval_locks = [["tenant_id", "employee_id"]]
  })

  it("兩張各 8 日事假同時核准：第二張一定要主管同意", async () => {
    const [a, b] = [await file(body(LT.personal, "2027-06-01", 8)), await file(body(LT.personal, "2027-07-01", 8, { acknowledgeStatutorySplit: true }))]
    const res = await Promise.all([approve(a), approve(b)])
    expect(res.map((r) => r.status).sort()).toEqual([200, 409])
    expect(res.find((r) => r.status === 409)!.body.error).toBe("personal_over_limit_consent_required")
    expect(usedOf(LT.personal)).toBe(64)
  })

  it("鎖的表還沒套用：兩張同時核准仍不會兩張都過（寫入後重查）", async () => {
    fake.injectError({ table: "leave_approval_locks", action: "insert", error: { message: "relation does not exist", code: "42P01" } } as never)
    fake.injectError({ table: "leave_approval_locks", action: "insert", error: { message: "relation does not exist", code: "42P01" } } as never)
    const [a, b] = [await file(body(LT.personal, "2027-06-01", 8)), await file(body(LT.personal, "2027-07-01", 8, { acknowledgeStatutorySplit: true }))]
    const res = await Promise.all([approve(a), approve(b)])
    expect(res.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1)
    expect(usedOf(LT.personal)).toBe(res.filter((r) => r.status === 200).length * 64)
  })

  it("過期的鎖可以接手；用完就刪", async () => {
    fake.db.leave_approval_locks = [{ tenant_id: TENANT_ID, employee_id: STAFF, token: "x", expires_at: "2020-01-01T00:00:00Z" }]
    expect(await withEmployeeLeaveLock(TENANT_ID, STAFF, async () => "ok")).toBe("ok")
    expect(fake.db.leave_approval_locks).toEqual([])
  })

  it("HR 代簽超過 14 日可以，稽核記「HR 代主管同意」", async () => {
    fake.db.leave_requests = [approved("old", LT.personal, "2027-02-01", 14)]
    const id = await file(body(LT.personal, "2027-06-01", 1, { acknowledgeStatutorySplit: true }))
    expect((await as("u-hr").post(`/requests/${id}/approve`, { overLimitConsent: true })).status).toBe(200)
    expect((fake.db.audit_logs ?? []).filter((a) => a.record_id === id).map((a) => String(a.context)).join()).toContain("HR 代主管同意")
  })
})

describe("期限與跨年", () => {
  it("婚假過了一年期限：送單與核准都提示，簽核人同意才過，日數不變", async () => {
    const b = body(LT.marriage, "2028-08-01", 2, { statutoryEventDate: "2027-01-10" })
    const ask = await send(b)
    expect(ask.status).toBe(409)
    expect(ask.body.notices).toHaveLength(1)
    const id = await file({ ...b, acknowledgeStatutorySplit: true })
    expect((await approve(id)).body.error).toBe("statutory_leave_review_required")
    expect((await approve(id, { overLimitConsent: true })).status).toBe(200)
    expect(usedOf(LT.marriage)).toBe(16)
  })

  it("跨年假單依實際日期分年記；舊的整張記在起日那年的不重複算", async () => {
    const id = await file(body(LT.personal, "2026-12-28", 11))
    expect((await approve(id)).status).toBe(200)
    expect(fake.db.leave_balances!.map((b) => [b.year, Number(b.used)]).sort()).toEqual([[2026, 32], [2027, 56]])
    await file(body(LT.personal, "2026-11-02", 5))
    await file(body(LT.personal, "2027-06-01", 7))
    fake.db.leave_balances = [bucket(LT.personal, 88, { year: 2026, period_start: "2026-01-01", period_end: "2026-12-31" })]
    fake.db.leave_requests = [row(id)]
    await file(body(LT.personal, "2026-11-02", 5))
  })
})

describe("記帳失敗不可回 200", () => {
  it.each([["insert", []], ["update", [bucket(LT.family, 0), bucket(LT.personal, 0)]]] as const)("leave_balances %s 失敗 → 503、退回待簽、餘額不變；重試成功", async (action, buckets) => {
    fake.db.leave_balances = structuredClone(buckets) as unknown as Row[]
    const id = await file(body(LT.family, "2027-06-01", 9, { acknowledgeStatutorySplit: true }))
    for (let skip = 0; skip < 2; skip += 1) {
      fake.injectError({ table: "leave_balances", action, error: { message: "boom" }, skip } as never)
      const res = await approve(id)
      expect(res.status, `${action}#${skip}`).toBe(503)
      expect(row(id).status).toBe("pending")
      expect([usedOf(LT.family), usedOf(LT.personal)]).toEqual([0, 0])
    }
    expect((await approve(id)).status).toBe(200)
    expect([usedOf(LT.family), usedOf(LT.personal)]).toEqual([56, 16])
  })
})

describe("敏感假別", () => {
  it("主管簽別的假單看不到安胎、流產、產檢、生理假；簽該張單時只看到那一種；HR 全部看得到", async () => {
    const names: Array<[number, string, string]> = [[30, "miscarriage_4w", "流產假（妊娠 3 個月以上）"], [31, "pregnancy_rest", "安胎休養"], [32, "prenatal", "產檢假"], [33, "x1", "生理假"], [34, "x2", "公司安胎關懷假"]]
    fake.db.leave_types!.push(...names.map(([n, code, name]) => type(lt(n), code, name, "0.50")))
    fake.db.leave_balances = [bucket(LT.sick, 8), ...names.map(([n]) => bucket(lt(n), 8))]
    const sensitive = /流產|安胎|產檢|生理/
    const seen = (r: Row) => (r.leaveBalancesByType as Row[]).map((b) => String(b.name)).filter((n) => sensitive.test(n))
    const a = await file(body(LT.sick, "2027-06-01", 1))
    const b = await file(body(lt(32), "2027-07-01", 1, { statutoryEventDate: "2027-12-01" }))
    expect(seen(await card("u-mgr", a))).toEqual([])
    expect(seen(await card("u-mgr", b))).toEqual(["產檢假"])
    const all = await as("u-hr").get("/requests?status=pending")
    expect(seen((all.body.requests as Row[]).find((r) => r.id === a)!).length).toBeGreaterThanOrEqual(3)
  })
})

describe("假別停用與種類指定", () => {
  it("刪除法定假別＝停用：清單不顯示、不能請、不會自動建回；可以恢復", async () => {
    fake.db.leave_requests = []
    const del = await as("u-hr").del(`/leave-types/${LT.family}`)
    expect([del.status, del.body.disabled]).toEqual([200, true])
    forgetStatutorySync(TENANT_ID)
    await ensureStatutoryLeaveTypes(TENANT_ID)
    expect(fake.db.leave_types!.filter((t) => t.code === "family_care")).toHaveLength(1)
    const names = async (q = "") => ((await as("u-hr").get(`/leave-types${q}`)).body.leaveTypes as Row[]).map((t) => t.name)
    expect(await names()).not.toContain("家庭照顧假")
    expect(await names("?includeDisabled=true")).toContain("家庭照顧假")
    expect((await send(body(LT.family, "2027-06-01", 1))).body.error).toBe("leave_type_disabled")
    expect((await as("u-hr").patch(`/leave-types/${LT.family}`, { disabled: false })).status).toBe(200)
    await file(body(LT.family, "2027-06-01", 1))
  })

  it("公司自訂的相近名稱不佔法定名額、保留公司設定；列為可能對應，HR 指定後才照法定", async () => {
    const custom = ["週年假", "過年假", "寵物喪假", "住院陪伴假", "子女婚假", "兄弟姊妹婚假", "育兒彈性工時", "半薪病假", "無薪事假", "工傷假"]
    fake.db.leave_types = custom.map((name, i) => type(lt(40 + i), `c${i}`, name, "1.00"))
    const before = structuredClone(fake.db.leave_types)
    await ensureStatutoryLeaveTypes(TENANT_ID)
    expect(fake.db.leave_types.slice(0, custom.length)).toEqual(before)
    expect(fake.db.leave_types.map((t) => t.code)).toEqual(expect.arrayContaining(["annual", "sick", "personal", "marriage", "bereavement_8", "family_care"]))
    const preset = await as("u-hr").get("/leave-types/statutory-presets")
    expect((preset.body.possibleMatches as Row[]).map((m) => m.name)).toEqual(expect.arrayContaining(["半薪病假", "無薪事假", "工傷假"]))
    const half = fake.db.leave_types.find((t) => t.name === "半薪病假")!
    expect((await as("u-hr").patch(`/leave-types/${half.id}`, { statutoryKind: "sick", deductRate: 0.5 })).status).toBe(200)
    expect((await loadLeavePayRaw(TENANT_ID, "2026-12", [STAFF])).kindByCode.get(half.code as string)).toBe("sick")
  })

  it("HR 標成病假的自訂假別：計薪套病假 30 日上限", async () => {
    fake.db.leave_types = [{ ...type(lt(50), "zz", "身心調適假", "0.50"), statutory_kind: "sick" }]
    fake.db.leave_requests = [approved("s1", lt(50), "2026-11-01", 30), approved("s2", lt(50), "2026-12-01", 1)]
    const ctx = leavePayContextFor(await loadLeavePayRaw(TENANT_ID, "2026-12", [STAFF]), STAFF, { companyRateByCode: new Map([["zz", 0.5]]), hoursPerDay: 8, agreedHoursPerWeek: null })
    expect(leaveEntriesOf("2026-12-01", { zz: 480 }, ctx)[0]!.deductRate).toBe(1)
  })
})

describe("產假年資、時數顯示", () => {
  it("產假分兩張單：年資以整段的起日判斷", async () => {
    fake.db.leave_types!.push(type(lt(60), "maternity", "產假", "0.00"))
    fake.db.employees!.find((e) => e.id === STAFF)!.hire_date = "2026-07-01"
    const ctxOf = async () => leavePayContextFor(await loadLeavePayRaw(TENANT_ID, "2027-01", [STAFF]), STAFF, { companyRateByCode: new Map([["maternity", 0]]), hoursPerDay: 8, agreedHoursPerWeek: null })
    // 第一張 12/10 起（到職未滿 6 個月）、第二張 1/5 起（單看這張已滿）
    fake.db.leave_requests = [approved("m1", lt(60), "2026-12-10", 26), approved("m2", lt(60), "2027-01-05", 20)]
    expect(leaveEntriesOf("2027-01-11", { maternity: 480 }, await ctxOf())[0]!.deductRate).toBe(0.5)
    fake.db.leave_requests = [approved("m2", lt(60), "2027-01-05", 20)]
    expect(leaveEntriesOf("2027-01-11", { maternity: 480 }, await ctxOf())[0]!.deductRate).toBe(0)
  })

  it("核銷頁與員工請假單：拆去事假的時數分開列、跨月只計當月", async () => {
    const split = { kind: "family_care", toLeaveTypeId: LT.personal, entries: [{ date: "2027-07-01", hours: 8 }, { date: "2027-07-02", hours: 3 }], hours: 11, debits: [] }
    fake.db.leave_requests = [approved("x", LT.family, "2027-06-30", 3, { statutory_split: split })]
    const july = await listLeaveSettlement(TENANT_ID, { period: "2027-07", status: "all" })
    expect(Object.fromEntries(july.summary.hoursByLeaveType.map((h) => [h.leaveTypeName, h.totalHours]))).toEqual({ 家庭照顧假: 5, 事假: 11 })
    expect(july.items[0]).toMatchObject({ hours: 24, periodHours: 16, split: { leaveTypeName: "事假", hours: 11 } })
    const days = leaveDaysOf(fake.db.leave_requests as never, new Map([[LT.family, "家庭照顧假"], [LT.personal, "事假"]]), "Asia/Taipei", "2027-07")
    expect(days["2027-07-01"]!.map((d) => [d.name, d.hours])).toEqual([["事假", 8]])
    expect(days["2027-07-02"]!.map((d) => [d.name, d.hours])).toEqual([["家庭照顧假", 5], ["事假", 3]])
  })
})
