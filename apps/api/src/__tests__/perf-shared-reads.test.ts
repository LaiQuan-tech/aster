import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：記憶體版 supabase（每個查詢延遲不同），不連任何 DB、不真的寄信。識別碼、名稱都是假值（repo 是公開的）。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/latency-supabase.js")).latencySupabaseModule())

import { breakdownCols, withBreakdown } from "../lib/payslip-breakdown.js"
import { runWithRequestContext } from "../lib/request-context.js"
import { sendMail } from "../lib/resend.js"
import { columnsExist, resetColumnProbeCache, WARM_PROBES, warmColumnProbes } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { forgetDepartments, loadDepartments, managerOfEmployee, managersOfEmployees } from "../middleware/scope.js"
import { deliverPendingNotifications } from "../services/notification-delivery.js"
import { netOf } from "../services/payslip-html.js"
import { sendPayslipBatch } from "../services/payslip-mail.js"
import { findClosedPeriods, forgetPeriodLocks, getPeriodLockState } from "../services/period-lock.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"
import { latency } from "./helpers/latency-supabase.js"

const id = (n: number) => `a7000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const inRequest = <T>(run: () => Promise<T>) => runWithRequestContext({ route: () => "GET /test" }, run)
const readsOf = (table: string) => fake.reads.filter((t) => t === table).length

/** 記下每封信；同時在寄的最高數。 */
const mail = { sent: [] as Array<{ to: string; subject: string }>, running: 0, peak: 0, reply: (_to: string, _n: number): Response | null => null }
beforeEach(() => {
  fake.reset()
  latency.reset()
  resetColumnProbeCache()
  Object.assign(mail, { sent: [], running: 0, peak: 0, reply: () => null })
  vi.stubEnv("RESEND_API_KEY", "fake-key")
  vi.stubEnv("NOTIFICATION_EMAIL_FROM", "hr@example.test")
  vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "")
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const { to, subject } = JSON.parse(init.body) as { to: string; subject: string }
    mail.peak = Math.max(mail.peak, ++mail.running)
    await new Promise((r) => setTimeout(r, 3))
    mail.running -= 1
    const special = mail.reply(to, mail.sent.filter((m) => m.to === to).length)
    if (special) return special
    mail.sent.push({ to, subject })
    return new Response(JSON.stringify({ id: "fake" }), { status: 200 })
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const people = (n: number) => {
  fake.db.tenants = [{ id: TENANT_ID, name: "測試公司", features: {} }]
  fake.db.employees = Array.from({ length: n }, (_, i): Row => ({ id: id(i), tenant_id: TENANT_ID, user_id: null, name: `測試${i}`, emp_no: `T${i}`, dept_id: null, status: "active" }))
  fake.db.employee_profiles = fake.db.employees.map((e, i) => ({ tenant_id: TENANT_ID, employee_id: e.id, company_email: `p${i}@example.test`, personal_email: null, line_user_id: null }))
  fake.db.user_preferences = []
}

describe("通知派送：同時 5 則", () => {
  const queue = (count: number, employees: number) => {
    people(employees)
    fake.db.notifications = Array.from({ length: count }, (_, i): Row => ({
      id: id(100 + i), tenant_id: TENANT_ID, employee_id: id(i % employees), type: "approval", title: `通知${i}`, body: null, channel: "email", status: "pending", payload: {},
      created_at: `2026-06-01T00:00:${String(i).padStart(2, "0")}Z`,
    }))
  }

  it("每則只寄一次、全部離開佇列；同一位收件人照順序收到；結果照佇列順序", async () => {
    queue(24, 6)
    mail.reply = (to) => (to === "p2@example.test" ? new Response("壞掉", { status: 500 }) : null)
    const out = await deliverPendingNotifications(50)
    expect(out.results.map((r) => r.id)).toEqual(Array.from({ length: 24 }, (_, i) => id(100 + i)))
    expect(out).toMatchObject({ scanned: 24, delivered: 20, failed: 4 })
    const subjects = mail.sent.map((m) => m.subject)
    expect(new Set(subjects).size).toBe(20)
    expect(subjects).toHaveLength(20)
    for (let p = 0; p < 6; p++) {
      const mine = mail.sent.filter((m) => m.to === `p${p}@example.test`).map((m) => Number(/通知(\d+)/.exec(m.subject)![1]))
      expect(mine).toEqual([...mine].sort((a, b) => a - b))
    }
    expect(mail.peak).toBeGreaterThan(1)
    expect(mail.peak).toBeLessThanOrEqual(5)
    expect(fake.db.notifications!.filter((n) => n.status === "pending")).toHaveLength(0)
    // 再跑一輪什麼都不寄。
    await deliverPendingNotifications(50)
    expect(mail.sent).toHaveLength(20)
  })

  it("回寫失敗：已寄出的其他則都有寫回，下一輪不會重寄", async () => {
    queue(12, 12)
    fake.checks.notifications = (row) => (row.id === id(102) && row.status !== "pending" ? "寫不進去" : null)
    await expect(deliverPendingNotifications(50)).rejects.toThrow("寫不進去")
    const pending = new Set(fake.db.notifications!.filter((n) => n.status === "pending").map((n) => n.title))
    const unrecorded = mail.sent.filter((m) => [...pending].some((t) => m.subject.endsWith(String(t))))
    // 只有回寫失敗的那一則沒記到（逐則處理時也是如此）。
    expect(unrecorded.map((m) => m.to)).toEqual(["p2@example.test"])
  })
})

describe("薪資條寄送：同時 3 封", () => {
  it("每張只寄一次；失敗與沒信箱的照原順序列在略過", async () => {
    people(8)
    fake.db.employee_profiles![4]!.company_email = null
    fake.db.payslips = fake.db.employees!.map((e, i) => ({ id: id(200 + i), tenant_id: TENANT_ID, employee_id: e.id, period: "2026-06", status: i === 7 ? "draft" : "finalized", gross: "100", breakdown: { net: 100 }, sent_at: null, sent_to: null, updated_at: "2026-06-30T00:00:00Z" }))
    mail.reply = (to) => (to === "p1@example.test" ? new Response("壞掉", { status: 500 }) : null)
    const out = await sendPayslipBatch(TENANT_ID, { period: "2026-06" })
    expect(out.sentIds).toEqual([0, 2, 3, 5, 6].map((i) => id(200 + i)))
    expect(out.skipped.map((s) => [s.id, s.reason])).toEqual([[id(207), "not_finalized"], [id(201), "send_failed"], [id(204), "no_recipient"]])
    expect(mail.sent.map((m) => m.to).sort()).toEqual([0, 2, 3, 5, 6].map((i) => `p${i}@example.test`))
    expect(mail.peak).toBeLessThanOrEqual(3)
    mail.reply = () => null
    expect((await sendPayslipBatch(TENANT_ID, { period: "2026-06", onlyUnsent: true })).sentIds).toEqual([id(201)])
  })

  it("Resend 每秒上限（429）等一下重送、只送成一封；額度用完與其他錯誤不重試", async () => {
    let calls = 0
    mail.reply = () => (++calls === 1 ? new Response("too many", { status: 429, headers: { "retry-after": "0.01" } }) : null)
    await sendMail({ to: "x@example.test", subject: "s", text: "t" })
    expect([calls, mail.sent.length]).toEqual([2, 1])
    calls = 0
    mail.reply = () => (calls++, new Response("daily_quota_exceeded", { status: 429 }))
    await expect(sendMail({ to: "x@example.test", subject: "s", text: "t" })).rejects.toThrow("Resend 429: daily_quota_exceeded")
    expect(calls).toBe(1)
    calls = 0
    mail.reply = () => (calls++, new Response("壞掉", { status: 500 }))
    await expect(sendMail({ to: "x@example.test", subject: "s", text: "t" })).rejects.toThrow("Resend 500")
    expect(calls).toBe(1)
  })
})

describe("薪資單只取需要的 breakdown 鍵", () => {
  it("實發與整包讀的算法相同：有值、0、字串、沒有鍵、null、空物件、陣列", async () => {
    const shapes = [{ net: 41234.5, gross: 9, days: [1, 2] }, { net: 0 }, { net: "500" }, { other: 1 }, null, {}, []]
    fake.db.payslips = shapes.map((breakdown, i) => ({ id: id(i), tenant_id: TENANT_ID, gross: `${1000 + i}`, breakdown }))
    const { data } = await supabaseAdmin.from("payslips").select(`id, gross, ${breakdownCols(["net"])}`).order("id")
    const rows = (data as unknown as Row[]).map((r) => withBreakdown(r, ["net"]) as Row)
    expect(rows).toHaveLength(shapes.length)
    for (const [i, r] of rows.entries()) {
      const full = fake.db.payslips[i]!
      expect(netOf(r as never, r.breakdown)).toBe(netOf(full as never, full.breakdown ?? {}))
      expect(Object.keys(r).sort()).toEqual(["breakdown", "gross", "id"])
    }
  })
})

describe("部門與主管", () => {
  const seed = () => {
    people(6)
    const dept = (n: number, parent: number | null, managers: number[]): Row => ({ id: id(300 + n), tenant_id: TENANT_ID, name: `部${n}`, parent_id: parent === null ? null : id(300 + parent), manager_emp_id: managers.length ? id(managers[0]!) : null, manager_emp_ids: managers.map(id) })
    fake.db.departments = [dept(0, null, [0]), dept(1, 0, [1, 2]), dept(2, 1, [])]
    // 0 頂層主管、1 二層主管、3 在二層、4 在沒有主管的三層、5 沒部門。
    ;[0, 1, 1, 1, 2, null].forEach((d, i) => (fake.db.employees![i]!.dept_id = d === null ? null : id(300 + d)))
  }

  it("批次找主管＝逐人找，查詢只有兩次", async () => {
    seed()
    const ids = [...fake.db.employees!.map((e) => e.id as string), id(999)]
    const single = await Promise.all(ids.map((e) => managerOfEmployee(TENANT_ID, e)))
    await loadDepartments(TENANT_ID)
    fake.reads.length = 0
    const batch = await managersOfEmployees(TENANT_ID, ids)
    expect(ids.map((e) => batch.get(e))).toEqual(single)
    expect(single.filter(Boolean).length).toBeGreaterThan(2)
    expect(fake.reads).toEqual(["employees", "departments"])
  })

  it("同一請求只查一次部門；改寫後重查；改到拿到的列不影響別人", async () => {
    seed()
    await loadDepartments(TENANT_ID)
    await inRequest(async () => {
      fake.reads.length = 0
      const first = await loadDepartments(TENANT_ID)
      first[0]!.manager_emp_ids.push("改掉")
      expect((await loadDepartments(TENANT_ID))[0]!.manager_emp_ids).toEqual([id(0)])
      expect(readsOf("departments")).toBe(1)
      fake.db.departments![0]!.name = "新名字"
      forgetDepartments(TENANT_ID)
      await loadDepartments(TENANT_ID)
      expect(readsOf("departments")).toBe(2)
    })
  })
})

describe("發薪鎖定", () => {
  it("同時問只查一次；查完再問會重查（長批次中途月結仍擋得到）", async () => {
    fake.db.period_closes = []
    await inRequest(async () => {
      const ask = () => findClosedPeriods(TENANT_ID, { months: ["2026-06"] })
      expect(await Promise.all([ask(), ask(), ask()])).toEqual([[], [], []])
      expect(readsOf("period_closes")).toBe(1)
      expect(await Promise.all([1, 2].map(() => getPeriodLockState(TENANT_ID, "2026-06")))).toEqual(["open", "open"])
      expect(readsOf("period_closes")).toBe(2)
      // 寫入前發出、還沒回來的查詢，寫入後不可沿用。
      const stale = ask()
      fake.db.period_closes = [{ id: "pc", tenant_id: TENANT_ID, period: "2026-06", status: "closed" }]
      forgetPeriodLocks(TENANT_ID)
      expect(await ask()).toEqual(["2026-06"])
      await stale
      expect(await getPeriodLockState(TENANT_ID, "2026-06")).toBe("closed")
    })
  })
})

describe("欄位探測預熱", () => {
  it("一張表查一次；之後不再探測", async () => {
    await warmColumnProbes()
    expect([...fake.reads].sort()).toEqual(Object.keys(WARM_PROBES).sort())
    expect(latency.peak).toBeLessThanOrEqual(5)
    fake.reads.length = 0
    for (const [table, all] of Object.entries(WARM_PROBES)) for (const cols of all) expect(await columnsExist(table, cols)).toBe(true)
    expect(fake.reads).toEqual([])
  })

  it("缺一欄：同表其他欄位仍是「有」；「沒有」60 秒後重新探測，套完遷移自動生效", async () => {
    latency.missing.add("vendors.contacts")
    // 預熱途中就有請求來問：等同一次結果。
    const warming = warmColumnProbes({ vendors: ["sort_order", "contacts"] })
    expect(await columnsExist("vendors", "contacts")).toBe(false)
    await warming
    expect(await columnsExist("vendors", "sort_order")).toBe(true)
    latency.missing.clear()
    const now = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 59_000)
    expect(await columnsExist("vendors", "contacts")).toBe(false)
    clock.mockReturnValue(now + 62_000)
    expect(await columnsExist("vendors", "contacts")).toBe(true)
    clock.mockRestore()
  })
})
