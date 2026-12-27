import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。識別碼、名稱都是假值（repo 是公開的）。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { requestsRouter } from "../routes/requests.js"
import { leaveEntriesOf, leavePayContextFor, loadLeavePayRaw } from "../services/leave-pay-context.js"
import { realignLeaveYears } from "../services/leave-year.js"
import { loadMenstrualUsage } from "../services/menstrual-leave.js"
import { planStatutoryLeave } from "../services/statutory-leave-split.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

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
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const MGR = "bbbbbbbb-0000-4000-8000-000000000002"
/** 7/1 到職。 */
const JULY = "bbbbbbbb-0000-4000-8000-000000000004"
/** 3/10 到職。 */
const MARCH = "bbbbbbbb-0000-4000-8000-000000000005"
/** 沒填到職日。 */
const NO_HIRE = "bbbbbbbb-0000-4000-8000-000000000006"
const LT = { personal: "cccccccc-0000-4000-8000-000000000001", sick: "cccccccc-0000-4000-8000-000000000004", menstrual: "cccccccc-0000-4000-8000-000000000007", marriage: "cccccccc-0000-4000-8000-000000000003" } as const

const employee = (id: string, userId: string, role: string, hire: string | null): Row => ({
  id, tenant_id: TENANT_ID, user_id: userId, role, name: `測試員工 ${userId}`, emp_no: null, dept_id: null, status: "active", hire_date: hire,
})
const type = (id: string, code: string, name: string, rate: string): Row => ({
  id, tenant_id: TENANT_ID, code, name, paid: rate !== "1.00", deduct_rate: rate, special: false, requires_attachment: false, created_at: "2026-01-01T00:00:00Z",
})
const dates = (from: string, n: number) =>
  Array.from({ length: n }, (_, i) => {
    const d = new Date(`${from}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() + i)
    return d.toISOString().slice(0, 10)
  })
const body = (leaveTypeId: string, from: string, n: number) => {
  const ds = dates(from, n)
  return {
    kind: "leave",
    leaveTypeId,
    startAt: `${ds[0]}T01:00:00.000Z`,
    endAt: `${ds[n - 1]}T09:00:00.000Z`,
    hours: 8 * n,
    segments: ds.map((date) => ({ date, startTime: "09:00", endTime: "17:00", hours: 8 })),
  }
}
const approved = (id: string, employeeId: string, leaveTypeId: string, from: string, n: number): Row => {
  const b = body(leaveTypeId, from, n)
  return {
    id, tenant_id: TENANT_ID, employee_id: employeeId, kind: "leave", leave_type_id: leaveTypeId, status: "approved", deleted_at: null,
    start_at: b.startAt, end_at: b.endAt, hours: b.hours, segments: b.segments, statutory_split: null, statutory_event_date: null, menstrual_sick_merge: null,
  }
}
const bucket = (id: string, employeeId: string, leaveTypeId: string, start: string, end: string, used: number, entitled = 0): Row => ({
  id, tenant_id: TENANT_ID, employee_id: employeeId, leave_type_id: leaveTypeId, year: Number(start.slice(0, 4)), entitled, used, deferred: 0,
  period_start: start, period_end: end, source: "manual", note: null, created_at: "2026-01-01T00:00:00Z",
})
const periods = (employeeId: string, leaveTypeId: string) =>
  (fake.db.leave_balances ?? [])
    .filter((b) => b.employee_id === employeeId && b.leave_type_id === leaveTypeId)
    .map((b) => `${b.period_start}~${b.period_end}:${Number(b.used)}`)
    .sort()

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    employee(MGR, "u-mgr", "manager", "2020-01-01"),
    employee(JULY, "u-july", "employee", "2024-07-01"),
    employee(MARCH, "u-march", "employee", "2023-03-10"),
    employee(NO_HIRE, "u-nohire", "employee", null),
  ]
  fake.db.approval_flows = [{ tenant_id: TENANT_ID, applies_to: "leave", mode: "list", approver_emp_ids: [MGR] }]
  fake.db.leave_types = [
    type(LT.personal, "personal", "事假", "1.00"),
    type(LT.marriage, "marriage", "婚假", "0.00"),
    type(LT.sick, "sick", "病假", "0.50"),
    type(LT.menstrual, "menstrual", "生理假", "0.50"),
  ]
  fake.db.leave_balances = []
  fake.db.leave_requests = []
  // 同正式庫的唯一索引：同一人同假別同起日只能一個桶。
  fake.uniques.leave_balances = [["tenant_id", "employee_id", "leave_type_id", "period_start"]]
})

const target = (employeeId: string, from: string, n: number) => {
  const b = body(LT.personal, from, n)
  return { tenantId: TENANT_ID, employeeId, leaveTypeId: LT.personal, startAt: b.startAt, endAt: b.endAt, hours: b.hours, segments: b.segments }
}

describe("事假 14 日照每個人的年度", () => {
  beforeEach(() => {
    // 三個人都在 2026-03 請了 13 天事假。
    fake.db.leave_requests = [JULY, MARCH, NO_HIRE].map((id, i) => approved(`p${i}`, id, LT.personal, "2026-03-11", 13))
  })

  it("7/1 到職：8 月是新的年度，不算超過", async () => {
    expect((await planStatutoryLeave(target(JULY, "2026-08-03", 2), { statuses: ["approved"] }))?.personalOver).toBeNull()
  })

  it("3/10 到職：8 月跟 3 月同一年度，超過 1 天", async () => {
    expect((await planStatutoryLeave(target(MARCH, "2026-08-03", 2), { statuses: ["approved"] }))?.personalOver).toEqual({
      year: { start: "2026-03-10", end: "2027-03-09" }, hours: 8, capHours: 112,
    })
  })

  it("沒填到職日：照曆年", async () => {
    expect((await planStatutoryLeave(target(NO_HIRE, "2026-08-03", 2), { statuses: ["approved"] }))?.personalOver?.year).toEqual({ start: "2026-01-01", end: "2026-12-31" })
    expect((await planStatutoryLeave(target(NO_HIRE, "2027-01-04", 2), { statuses: ["approved"] }))?.personalOver).toBeNull()
  })
})

describe("病假半薪 30 日照每個人的年度", () => {
  const rateOf = async (employeeId: string, basis?: "calendar") =>
    leaveEntriesOf(
      "2026-08-03",
      { sick: 480 },
      leavePayContextFor(await loadLeavePayRaw(TENANT_ID, "2026-08", [JULY, MARCH, NO_HIRE]), employeeId, {
        companyRateByCode: new Map([["sick", 0.5]]), hoursPerDay: 8, annualLeaveBasis: basis,
      }),
    )[0]!.deductRate

  it("5 月請滿 30 日、8 月再請 1 日", async () => {
    fake.db.leave_requests = [JULY, MARCH, NO_HIRE].flatMap((id, i) => [approved(`a${i}`, id, LT.sick, "2026-05-04", 30), approved(`b${i}`, id, LT.sick, "2026-08-03", 1)])
    expect(await rateOf(JULY)).toBe(0.5)
    expect(await rateOf(MARCH)).toBe(1)
    expect(await rateOf(NO_HIRE)).toBe(1)
    expect(await rateOf(JULY, "calendar")).toBe(1)
  })

  it("去年 12 月到今年 1 月：同一個年度的人要合併算", async () => {
    fake.db.leave_requests = [JULY, NO_HIRE].flatMap((id, i) => [approved(`a${i}`, id, LT.sick, "2026-11-23", 30), approved(`b${i}`, id, LT.sick, "2027-01-11", 1)])
    const rate = async (employeeId: string) =>
      leaveEntriesOf("2027-01-11", { sick: 480 }, leavePayContextFor(await loadLeavePayRaw(TENANT_ID, "2027-01", [JULY, NO_HIRE]), employeeId, { companyRateByCode: new Map([["sick", 0.5]]), hoursPerDay: 8 }))[0]!.deductRate
    expect(await rate(JULY)).toBe(1)
    expect(await rate(NO_HIRE)).toBe(0.5)
  })
})

describe("核准後記到哪個年度", () => {
  const fileAndApprove = async (user: string, b: Row) => {
    const res = await request(server).post("/requests").set({ Authorization: `Bearer ${user}` }).send(b)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const ok = await request(server).post(`/requests/${res.body.requestId}/approve`).set({ Authorization: "Bearer u-mgr" }).send({})
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
  }

  it("事假、病假記在各自的到職日年度；沒到職日記曆年", async () => {
    await fileAndApprove("u-july", body(LT.personal, "2026-08-03", 1))
    await fileAndApprove("u-july", body(LT.personal, "2026-06-01", 1))
    await fileAndApprove("u-march", body(LT.sick, "2026-08-03", 1))
    await fileAndApprove("u-nohire", body(LT.personal, "2026-08-03", 1))
    expect(periods(JULY, LT.personal)).toEqual(["2025-07-01~2026-06-30:8", "2026-07-01~2027-06-30:8"])
    expect(periods(MARCH, LT.sick)).toEqual(["2026-03-10~2027-03-09:8"])
    expect(periods(NO_HIRE, LT.personal)).toEqual(["2026-01-01~2026-12-31:8"])
  })

  it("跨到職日的一張單分兩個年度記", async () => {
    await fileAndApprove("u-july", body(LT.personal, "2026-06-29", 4))
    expect(periods(JULY, LT.personal)).toEqual(["2025-07-01~2026-06-30:16", "2026-07-01~2027-06-30:16"])
  })

  it("舊年度的記帳桶不會被新年度拿來用", async () => {
    fake.db.leave_balances = [bucket("b-old", JULY, LT.personal, "2025-07-01", "2026-06-30", 16)]
    await fileAndApprove("u-july", body(LT.personal, "2026-12-01", 1))
    expect(periods(JULY, LT.personal)).toEqual(["2025-07-01~2026-06-30:16", "2026-07-01~2027-06-30:8"])
  })
})

describe("舊的曆年記帳桶換成到職日年度", () => {
  beforeEach(() => {
    fake.db.leave_requests = [
      approved("r1", JULY, LT.personal, "2026-03-02", 1),
      approved("r2", JULY, LT.personal, "2026-08-03", 2),
      approved("r3", MARCH, LT.sick, "2026-11-02", 1),
      approved("r4", NO_HIRE, LT.personal, "2026-11-02", 1),
    ]
    fake.db.leave_balances = [
      bucket("b1", JULY, LT.personal, "2026-01-01", "2026-12-31", 24),
      bucket("b2", MARCH, LT.sick, "2026-01-01", "2026-12-31", 8),
      bucket("b3", NO_HIRE, LT.personal, "2026-01-01", "2026-12-31", 8),
      // 人資設過額度 → 不動。
      bucket("b4", MARCH, LT.personal, "2026-01-01", "2026-12-31", 0, 112),
      // 已請時數跟假單對不起來（手動登記過）→ 不動。
      bucket("b5", JULY, LT.sick, "2026-01-01", "2026-12-31", 12),
      // 不是事假病假類 → 不動。
      bucket("b6", JULY, LT.marriage, "2026-01-01", "2026-12-31", 8),
    ]
  })

  it("依假單日期重新分；對不起來的不動；再跑一次不變", async () => {
    expect(await realignLeaveYears(TENANT_ID)).toEqual({ moved: 2, skipped: 1 })
    expect(periods(JULY, LT.personal)).toEqual(["2025-07-01~2026-06-30:8", "2026-07-01~2027-06-30:16"])
    expect(periods(MARCH, LT.sick)).toEqual(["2026-03-10~2027-03-09:8"])
    expect(periods(NO_HIRE, LT.personal)).toEqual(["2026-01-01~2026-12-31:8"])
    expect(periods(MARCH, LT.personal)).toEqual(["2026-01-01~2026-12-31:0"])
    expect(periods(JULY, LT.sick)).toEqual(["2026-01-01~2026-12-31:12"])
    expect(periods(JULY, LT.marriage)).toEqual(["2026-01-01~2026-12-31:8"])
    const total = (fake.db.leave_balances ?? []).reduce((s, b) => s + Number(b.used), 0)
    expect(total).toBe(24 + 8 + 8 + 0 + 12 + 8)
    expect(await realignLeaveYears(TENANT_ID)).toEqual({ moved: 0, skipped: 1 })
  })

  it("新年度已經有桶 → 併進去，舊桶刪掉", async () => {
    fake.db.leave_balances!.push(bucket("b7", MARCH, LT.sick, "2026-03-10", "2027-03-09", 0))
    await realignLeaveYears(TENANT_ID)
    expect(periods(MARCH, LT.sick)).toEqual(["2026-03-10~2027-03-09:8"])
  })

  it("連續兩個曆年都有記帳桶：一次換完，時數不多不少", async () => {
    fake.db.leave_requests = [
      approved("s1", JULY, LT.sick, "2025-03-03", 1),
      approved("s2", JULY, LT.sick, "2025-09-01", 1),
      approved("s3", JULY, LT.sick, "2026-03-02", 1),
      approved("s4", JULY, LT.sick, "2026-09-01", 1),
      approved("s5", MARCH, LT.sick, "2025-04-01", 1),
      approved("s6", MARCH, LT.sick, "2026-04-01", 2),
    ]
    fake.db.leave_balances = [
      bucket("c1", JULY, LT.sick, "2025-01-01", "2025-12-31", 16),
      bucket("c2", JULY, LT.sick, "2026-01-01", "2026-12-31", 16),
      bucket("c3", MARCH, LT.sick, "2025-01-01", "2025-12-31", 8),
      bucket("c4", MARCH, LT.sick, "2026-01-01", "2026-12-31", 16),
    ]
    expect(await realignLeaveYears(TENANT_ID)).toEqual({ moved: 2, skipped: 0 })
    expect(periods(JULY, LT.sick)).toEqual(["2024-07-01~2025-06-30:8", "2025-07-01~2026-06-30:16", "2026-07-01~2027-06-30:8"])
    expect(periods(MARCH, LT.sick)).toEqual(["2025-03-10~2026-03-09:8", "2026-03-10~2027-03-09:16"])
    expect(await realignLeaveYears(TENANT_ID)).toEqual({ moved: 0, skipped: 0 })
  })

  it("上次只換到一半（新舊桶並存）也接得起來", async () => {
    fake.db.leave_requests = [
      approved("s1", JULY, LT.sick, "2025-09-01", 1),
      approved("s3", JULY, LT.sick, "2026-03-02", 1),
      approved("s4", JULY, LT.sick, "2026-09-01", 1),
    ]
    fake.db.leave_balances = [
      bucket("c1", JULY, LT.sick, "2025-07-01", "2026-06-30", 8),
      bucket("c2", JULY, LT.sick, "2026-01-01", "2026-12-31", 16),
    ]
    expect(await realignLeaveYears(TENANT_ID)).toEqual({ moved: 1, skipped: 0 })
    expect(periods(JULY, LT.sick)).toEqual(["2025-07-01~2026-06-30:16", "2026-07-01~2027-06-30:8"])
  })

  it("今年到職的人：曆年桶換成從到職日起算", async () => {
    fake.db.employees!.find((e) => e.id === JULY)!.hire_date = "2026-07-01"
    fake.db.leave_requests = [approved("s1", JULY, LT.sick, "2026-09-01", 1), approved("s2", JULY, LT.sick, "2026-11-02", 1)]
    fake.db.leave_balances = [bucket("c1", JULY, LT.sick, "2026-01-01", "2026-12-31", 16)]
    expect(await realignLeaveYears(TENANT_ID)).toEqual({ moved: 1, skipped: 0 })
    expect(periods(JULY, LT.sick)).toEqual(["2026-07-01~2027-06-30:16"])
    expect(await realignLeaveYears(TENANT_ID)).toEqual({ moved: 0, skipped: 0 })
  })

  it("同一段時間另有人資設額度的桶 → 不動", async () => {
    fake.db.leave_requests = [approved("s1", JULY, LT.sick, "2026-09-01", 1)]
    fake.db.leave_balances = [
      bucket("c1", JULY, LT.sick, "2026-01-01", "2026-12-31", 8),
      bucket("c2", JULY, LT.sick, "2026-07-01", "2027-06-30", 0, 240),
    ]
    expect(await realignLeaveYears(TENANT_ID)).toEqual({ moved: 0, skipped: 1 })
    expect(periods(JULY, LT.sick)).toEqual(["2026-01-01~2026-12-31:8", "2026-07-01~2027-06-30:0"])
  })

  it("退回簽核中的單還引用著桶 → 不動", async () => {
    fake.db.leave_requests!.push({ ...approved("r9", MARCH, LT.menstrual, "2026-11-10", 1), status: "pending", menstrual_sick_merge: { bucketId: "b2", hours: 8, reversed: true } })
    await realignLeaveYears(TENANT_ID)
    expect(periods(MARCH, LT.sick)).toEqual(["2026-01-01~2026-12-31:8"])
  })
})

describe("人資設了額度的桶優先於系統記帳桶", () => {
  beforeEach(() => {
    fake.db.leave_balances = [bucket("q1", JULY, LT.personal, "2026-01-01", "2026-12-31", 104, 112)]
  })
  const post = (user: string, b: Row) => request(server).post("/requests").set({ Authorization: `Bearer ${user}` }).send(b)
  const approve = (id: string) => request(server).post(`/requests/${id}/approve`).set({ Authorization: "Bearer u-mgr" }).send({})

  it("先請明年 1 月（建出跨年的記帳桶），再補請 12 月：仍照額度擋下", async () => {
    const jan = await post("u-july", body(LT.personal, "2027-01-05", 1))
    expect(jan.status).toBe(201)
    expect((await approve(jan.body.requestId)).status).toBe(200)
    expect(periods(JULY, LT.personal)).toEqual(["2026-01-01~2026-12-31:104", "2026-07-01~2027-06-30:8"])
    const dec = await post("u-july", body(LT.personal, "2026-12-29", 2))
    expect(dec.status).toBe(400)
    const ok = await post("u-july", body(LT.personal, "2026-12-29", 1))
    expect(ok.status).toBe(201)
    expect((await approve(ok.body.requestId)).status).toBe(200)
    expect(periods(JULY, LT.personal)).toEqual(["2026-01-01~2026-12-31:112", "2026-07-01~2027-06-30:8"])
  })
})

describe("生理假 3 日照每個人的年度", () => {
  it("回年度起迄與年度內已用", async () => {
    fake.db.leave_requests = [approved("m1", JULY, LT.menstrual, "2026-05-04", 1), approved("m2", JULY, LT.menstrual, "2026-08-03", 1), approved("m3", MARCH, LT.menstrual, "2026-05-04", 1)]
    const july = await loadMenstrualUsage(TENANT_ID, JULY, "2026-08-10")
    expect([july.yearStart, july.yearEnd, july.yearUsedHours]).toEqual(["2026-07-01", "2027-06-30", 8])
    const march = await loadMenstrualUsage(TENANT_ID, MARCH, "2026-08-10")
    expect([march.yearStart, march.yearEnd, march.yearUsedHours]).toEqual(["2026-03-10", "2027-03-09", 8])
  })
})
