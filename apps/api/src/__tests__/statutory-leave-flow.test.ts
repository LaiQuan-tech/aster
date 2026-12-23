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
import { buildLeaveRegister } from "../services/leave-register.js"
import { settleAttendance } from "../services/settlement.js"
import { planStatutoryLeave, reverseStatutorySplit } from "../services/statutory-leave-split.js"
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

describe("法定假別自動建立", () => {
  const codes = (tenant: string) => (fake.db.leave_types ?? []).filter((t) => t.tenant_id === tenant).map((t) => t.code)

  it("讀假別就補齊；同時觸發、重複觸發都不重複；公司自訂不覆寫；別的租戶不受影響", async () => {
    fake.uniques.leave_types = [["tenant_id", "code"]]
    fake.db.leave_types = [{ ...type(LT.marriage, "option_x", "婚假", "0.00"), requires_attachment: false }]
    const before = structuredClone(fake.db.leave_types[0])
    await Promise.all([ensureStatutoryLeaveTypes(TENANT_ID), ensureStatutoryLeaveTypes(TENANT_ID), ensureStatutoryLeaveTypes(TENANT_ID)])
    const once = codes(TENANT_ID)
    expect(new Set(once).size).toBe(once.length)
    expect(once).toEqual(expect.arrayContaining(["family_care", "bereavement_8", "bereavement_6", "bereavement_3", "maternity", "paternity"]))
    expect(once).not.toContain("marriage")
    expect(fake.db.leave_types[0]).toEqual(before)
    forgetStatutorySync(TENANT_ID)
    expect(await ensureStatutoryLeaveTypes(TENANT_ID)).toBe(0)
    expect(codes(OTHER_TENANT_ID)).toEqual([])
  })

  it("育兒假 2026-12-31 不建立、2027-01-01 才建立", async () => {
    fake.db.leave_types = []
    await ensureStatutoryLeaveTypes(TENANT_ID, "2026-12-31")
    expect(codes(TENANT_ID)).not.toContain("childcare_leave")
    expect(await ensureStatutoryLeaveTypes(TENANT_ID, "2027-01-01")).toBe(1)
    expect(codes(TENANT_ID)).toContain("childcare_leave")
  })

  it("一般員工 GET /leave-types 也會看到補齊的假別", async () => {
    fake.db.leave_types = []
    const res = await request(server).get("/leave-types").set(auth("u-staff"))
    expect(res.status).toBe(200)
    expect((res.body.leaveTypes as Row[]).map((t) => t.name)).toContain("家庭照顧假")
  })
})

describe("扣薪比例不能存得比法定差", () => {
  it("新增、修改都擋（帶中文原因）；比法定好可以存；自訂假別不限制", async () => {
    const patch = (id: string, b: Row) => request(server).patch(`/leave-types/${id}`).set(auth("u-hr")).send(b)
    const bad = await patch(LT.marriage, { deductRate: 0.5 })
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: "deduct_rate_below_statutory", expected: 0 })
    expect(bad.body.message).toMatch(/[\u4e00-\u9fff]/)
    expect((await patch(LT.sick, { deductRate: 0.3 })).status).toBe(200)
    const post = (b: Row) => request(server).post("/leave-types").set(auth("u-hr")).send(b)
    expect((await post({ name: "產檢假", deductRate: 1 })).status).toBe(400)
    expect((await post({ name: "生日假", deductRate: 1 })).status).toBe(201)
  })
})

describe("超額拆段", () => {
  it("家庭照顧假超過 7 日：先告知 → 確認後建單 → 核准時拆到事假、各自記帳 → 可沖回、重複沖回不會多減", async () => {
    fake.db.leave_requests = [approved("old", LT.family, "2027-03-01", 6)]
    fake.db.leave_balances = [
      { id: "b-fam", tenant_id: TENANT_ID, employee_id: STAFF, leave_type_id: LT.family, year: 2027, period_start: "2027-01-01", period_end: "2027-12-31", source: "ledger", entitled: 0, used: 48, deferred: 0 },
    ]
    const b = body(LT.family, "2027-06-01", 3)
    const ask = await send(b)
    expect(ask.status).toBe(409)
    expect(ask.body.error).toBe("statutory_split_confirm_required")
    expect(ask.body.message).toContain("分成兩段")
    expect(ask.body.message).toContain("事假 2 天")
    expect(fake.db.leave_requests).toHaveLength(1)

    const id = await file({ ...b, acknowledgeStatutorySplit: true })
    expect(row(id).statutory_split.confirmed).toMatchObject({ byEmpId: STAFF, toLeaveTypeId: LT.personal, hours: 16 })
    expect((await approve(id)).status).toBe(200)
    expect(row(id).statutory_split).toMatchObject({ kind: "family_care", toLeaveTypeId: LT.personal, hours: 16 })
    expect(row(id).statutory_split.entries).toEqual([{ date: "2027-06-02", hours: 8 }, { date: "2027-06-03", hours: 8 }])
    expect([usedOf(LT.family), usedOf(LT.personal)]).toEqual([56, 16])

    const reg = buildLeaveRegister({
      year: 2027,
      dailyRegularHours: 8,
      leaveTypes: [{ id: LT.family, code: "family_care", name: "家庭照顧假" }, { id: LT.personal, code: "personal", name: "事假" }],
      requests: [row(id)] as unknown as Parameters<typeof buildLeaveRegister>[0]["requests"],
    })
    expect(reg.totals.hoursByType).toEqual({ [LT.family]: 8, [LT.personal]: 16 })

    expect(await reverseStatutorySplit(TENANT_ID, id)).toBe(16)
    expect(usedOf(LT.personal)).toBe(0)
    expect(await reverseStatutorySplit(TENANT_ID, id)).toBe(0)
  })

  it("喪假 3 日請 5 日 → 2 日轉事假；另一次喪事（不同往生日期）額度重新算", async () => {
    const dead = (d: string) => ({ statutoryEventDate: d, bereavementRelation: "sibling" })
    const ask = await send(body(LT.bereave, "2027-06-01", 5, dead("2027-05-30")))
    expect(ask.body.split?.hours ?? ask.body.message).toBeTruthy()
    expect(ask.status).toBe(409)
    fake.db.leave_requests = [approved("old", LT.bereave, "2027-06-01", 3, { statutory_event_date: "2027-05-30", statutory_split: { relation: "sibling" } })]
    expect((await send(body(LT.bereave, "2027-06-20", 1, dead("2027-05-30")))).status).toBe(409)
    expect((await send(body(LT.bereave, "2027-06-20", 3, dead("2027-06-18")))).status).toBe(201)
  })

  it("HR 自設額度的假別不足 → 照現行 400 擋，不拆", async () => {
    fake.db.leave_balances = [
      { id: "b-m", tenant_id: TENANT_ID, employee_id: STAFF, leave_type_id: LT.marriage, year: 2027, period_start: "2027-01-01", period_end: "2027-12-31", source: "manual", entitled: 16, used: 0, deferred: 0 },
    ]
    const res = await send(body(LT.marriage, "2027-06-01", 3, { acknowledgeStatutorySplit: true }))
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("leave_balance_insufficient")
  })

  it("migration 0150 還沒套 → 不拆、可照舊送出與核准", async () => {
    fake.injectError({ table: "leave_requests", action: "select" as never, error: { message: 'column leave_requests.statutory_split does not exist', code: "42703" } } as never)
    const plan = await planStatutoryLeave(
      { tenantId: TENANT_ID, employeeId: STAFF, leaveTypeId: LT.bereave, startAt: "2027-06-01T01:00:00Z", endAt: "2027-06-05T09:00:00Z", hours: 40 },
      { statuses: ["approved"] },
    )
    expect(plan).toBeNull()
  })

  it("兩張單同時核准：沒確認過的拆段不套用；員工確認後才拆，合計只有超過的 2 日", async () => {
    fake.uniques.leave_approval_locks = [["tenant_id", "employee_id"]]
    const [a, b] = [await file(body(LT.family, "2027-06-01", 5)), await file(body(LT.family, "2027-07-01", 4, { acknowledgeStatutorySplit: true }))]
    row(b).statutory_split = null // 相當於上線前送出、沒有確認紀錄的單
    const res = await Promise.all([approve(a), approve(b)])
    expect(res.map((r) => r.status).sort()).toEqual([200, 409])
    expect(res.find((r) => r.status === 409)!.body.error).toBe("statutory_split_employee_confirm_required")
    expect(usedOf(LT.personal)).toBe(0)
    const waiting = row(a).status === "pending" ? a : b
    await confirmSplit(waiting)
    expect((await approve(waiting)).status).toBe(200)
    expect(row(waiting).statutory_split.hours).toBe(16)
    expect([usedOf(LT.family), usedOf(LT.personal)]).toEqual([56, 16])
    expect(fake.db.leave_approval_locks ?? []).toEqual([])
  })

  it("最終核准時事假記帳失敗 → 退回待簽核，已拆去事假的時數一併沖回", async () => {
    fake.db.leave_requests = [approved("old", LT.family, "2027-03-01", 7)]
    fake.db.leave_balances = [
      { id: "b-fam", tenant_id: TENANT_ID, employee_id: STAFF, leave_type_id: LT.family, year: 2027, period_start: "2027-01-01", period_end: "2027-12-31", source: "ledger", entitled: 0, used: 48, deferred: 0 },
    ]
    // 只有 6 日記在餘額、假單 7 日 → 這張 2 日全拆。
    const id = await file(body(LT.family, "2027-06-01", 2, { acknowledgeStatutorySplit: true }))
    fake.checks.leave_balances = (r: Row) => (r.leave_type_id === LT.personal ? "blocked" : null)
    const res = await approve(id)
    expect(res.status).toBe(503)
    expect(row(id).status).toBe("pending")
    expect(row(id).statutory_split.toLeaveTypeId).toBeUndefined()
    expect(row(id).statutory_split.confirmed.hours).toBe(16)
    expect(usedOf(LT.personal)).toBe(0)
    expect(usedOf(LT.family)).toBe(48)
  })

  it("別的員工、別的租戶的假單不算進來", async () => {
    fake.db.leave_requests = [
      approved("x", LT.family, "2027-03-01", 7, { employee_id: MGR }),
      approved("y", LT.family, "2027-03-01", 7, { tenant_id: OTHER_TENANT_ID }),
    ]
    await file(body(LT.family, "2027-06-01", 7))
  })
})

describe("事假一年超過 14 日", () => {
  it("沒有主管明確同意 → 409 帶說明、單子仍待簽；多張批次也不放行；同意後核准", async () => {
    fake.db.leave_requests = [approved("old", LT.personal, "2027-02-01", 14)]
    const id = await file(body(LT.personal, "2027-06-01", 1, { acknowledgeStatutorySplit: true }))
    const other = await file(body(LT.sick, "2027-08-01", 1))
    const res = await approve(id)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe("personal_over_limit_consent_required")
    expect(res.body.message).toContain("建議改請特休")
    expect(row(id).status).toBe("pending")
    const batch = await request(server).post("/requests/batch-decision").set(auth("u-mgr")).send({ ids: [id, other], action: "approve", overLimitConsent: true })
    expect(batch.body).toMatchObject({ ok: 1, failed: 1 })
    expect(row(id).status).toBe("pending")
    expect((await approve(id, { overLimitConsent: true })).status).toBe(200)
    expect(row(id).status).toBe("approved")
  })

  it("家庭照顧假併入 14 日計算；跨年各自算", async () => {
    fake.db.leave_requests = [approved("old", LT.personal, "2026-12-01", 14)]
    await file(body(LT.family, "2027-01-04", 2))
    expect((await send(body(LT.family, "2026-12-28", 1))).status).toBe(409)
  })
})

describe("依請假日期套用", () => {
  it("育兒假 2026-12-31 不能請、2027-01-01 可以", async () => {
    const early = await send(body(LT.childcare, "2026-12-31", 1))
    expect(early.status).toBe(400)
    expect(early.body.error).toBe("leave_type_not_effective")
    expect(early.body.message).toContain("2027-01-01")
    await file(body(LT.childcare, "2027-01-01", 1))
  })

  it("婚假切點前已請完 8 日 → 之後再請全部轉事假；只請 7 日 → 補到 14 日", async () => {
    const plan = () =>
      planStatutoryLeave(
        { tenantId: TENANT_ID, employeeId: STAFF, leaveTypeId: LT.marriage, startAt: "2026-10-05T01:00:00Z", endAt: "2026-10-06T09:00:00Z", hours: 16, segments: body(LT.marriage, "2026-10-05", 2).segments },
        { statuses: ["approved"] },
      )
    fake.db.leave_requests = [approved("old", LT.marriage, "2026-09-01", 8)]
    expect((await plan())?.split?.hours).toBe(16)
    fake.db.leave_requests = [approved("old", LT.marriage, "2026-09-01", 7)]
    expect((await plan())?.split).toBeNull()
  })
})

describe("月結依拆段分開記假別", () => {
  it("額度內記原假別、超過的記事假；舊單（沒有 statutory_split）不變", async () => {
    fake.db.leave_requests = [
      approved("new", LT.family, "2027-06-01", 2, { statutory_split: { kind: "family_care", toLeaveTypeId: LT.personal, entries: [{ date: "2027-06-02", hours: 3 }], hours: 3, debits: [] } }),
      approved("old", LT.family, "2027-06-03", 1),
    ]
    await settleAttendance({ tenantId: TENANT_ID, from: "2027-06-01", to: "2027-06-03", employeeId: STAFF })
    const byDate = Object.fromEntries((fake.db.attendance_days ?? []).map((d) => [d.work_date, d.leave_breakdown]))
    expect(byDate).toEqual({
      "2027-06-01": { family_care: 480 },
      "2027-06-02": { family_care: 300, personal: 180 },
      "2027-06-03": { family_care: 480 },
    })
  })
})

describe("計薪背景", () => {
  const ctxOf = async (period: string, over: { agreed?: number; sickRate?: number } = {}) =>
    leavePayContextFor(await loadLeavePayRaw(TENANT_ID, period, [STAFF]), STAFF, {
      companyRateByCode: new Map([["sick", over.sickRate ?? 0.5], ["marriage", 1]]),
      hoursPerDay: 8,
      agreedHoursPerWeek: over.agreed ?? null,
    })

  it("病假一年第 31 日起不給薪；部分工時依比例；跨年重算", async () => {
    fake.db.leave_requests = [approved("s1", LT.sick, "2026-11-01", 30), approved("s2", LT.sick, "2026-12-01", 1), approved("s3", LT.sick, "2027-01-04", 1)]
    const dec = await ctxOf("2026-12")
    expect(leaveEntriesOf("2026-12-01", { sick: 480 }, dec)).toEqual([{ code: "sick", minutes: 480, deductRate: 1, wageBase: "monthly_total" }])
    expect(leaveEntriesOf("2026-11-30", { sick: 480 }, dec)[0]!.deductRate).toBe(0.5)
    expect(leaveEntriesOf("2027-01-04", { sick: 480 }, await ctxOf("2027-01"))[0]!.deductRate).toBe(0.5)
    expect(leaveEntriesOf("2026-11-16", { sick: 480 }, await ctxOf("2026-12", { agreed: 20 }))[0]!.deductRate).toBe(1)
  })

  it("公司設得比法定差 → 計薪用法定", async () => {
    expect(leaveEntriesOf("2026-12-01", { marriage: 480 }, await ctxOf("2026-12"))[0]!.deductRate).toBe(0)
    expect(leaveEntriesOf("2026-12-01", { sick: 480 }, await ctxOf("2026-12", { sickRate: 1 }))[0]!.deductRate).toBe(0.5)
  })

  it("單純比例表（已核准快照重組）→ 不標新的時薪基數", () => {
    expect(leaveEntriesOf("2026-12-01", { sick: 60 }, new Map([["sick", 0.5]]))).toEqual([{ code: "sick", minutes: 60, deductRate: 0.5 }])
  })
})

describe("拆分目標與確認的鎖", () => {
  it("公司有兩個「事假」：不管資料庫回傳順序，都拆到內建的事假", async () => {
    const extra = { ...type("70000000-0000-4000-8000-0000000000aa", "aa_paid_personal", "有薪事假", "0.00"), statutory_kind: "personal" }
    fake.db.leave_types = [extra, ...fake.db.leave_types!]
    const names = async () => {
      const id = await file(body(LT.family, "2026-11-02", 9, { acknowledgeStatutorySplit: true }))
      const res = await request(server).post(`/requests/${id}/confirm-statutory-split`).set(auth("u-staff")).send({})
      return res.body.split.personalName as string
    }
    const first = await names()
    fake.db.leave_requests = []
    fake.db.leave_types = [...fake.db.leave_types!].reverse()
    expect([first, await names()]).toEqual(["事假", "事假"])
  })
})
