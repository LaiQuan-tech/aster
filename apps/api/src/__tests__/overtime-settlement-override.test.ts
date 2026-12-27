import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { zonedTimeToUtc } from "../lib/tz.js"
import { periodClosedErrorHandler } from "../middleware/period-closed.js"
import { overtimeSettlementsRouter } from "../routes/overtime-settlements.js"
import { approveSheet, BEYOND_CAP_VOID_NOTE, generateSheets, reopenSheet, type SheetRow } from "../services/attendance-sheets.js"
import { overtimeSettlementsHaveOverride } from "../services/overtime-override.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

/**
 * 加班超額另計：系統金額與手改金額分開存（sql/0213）。月表重開、重新核准只更新系統金額，手改的保留。
 * 情境同 beyond-cap-reopen.test.ts：2026-06 的 22 個平日每天加班 2h，月上限 40h → 另計 4h；月薪 36,000 → 800.40 元。
 * ⚠️ 識別碼、名稱、金額都是假值。
 */
const TPE = "Asia/Taipei"
const HR = "a0000000-0000-4000-8000-0000000000e1"
const EMP = "a0000000-0000-4000-8000-0000000000e2"
const EMP2 = "a0000000-0000-4000-8000-0000000000e3"
const PERIOD = "2026-06"
const sid = (n: number) => `c0000000-0000-4000-8000-${String(n).padStart(12, "0")}`

const app = express()
app.use(express.json())
app.use(overtimeSettlementsRouter)
app.use(periodClosedErrorHandler)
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
const api = (method: "get" | "post" | "patch", path: string, user = "u-hr-ov") => request(server)[method](path).set("Authorization", `Bearer ${user}`)

const WEEKDAYS = Array.from({ length: 30 }, (_, i) => `2026-06-${String(i + 1).padStart(2, "0")}`).filter((d) => {
  const wd = new Date(`${d}T00:00:00Z`).getUTCDay()
  return wd !== 0 && wd !== 6
})
const at = (date: string, hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number)
  return zonedTimeToUtc(date, h!, m!, TPE).toISOString()
}
const person = (id: string, user: string, role: string, name: string): Row => ({ id, tenant_id: TENANT_ID, user_id: user, role, name, status: "active", features: {}, dept_id: null })
const salary = (id: string, emp: string): Row => ({ id, tenant_id: TENANT_ID, employee_id: emp, method: "monthly", base_salary: "36000", daily_wage: null, hourly_wage: null, labor_insured_salary: null, health_insured_salary: null, pension_voluntary_rate: null })
const punches = (emp: string): Row[] =>
  WEEKDAYS.flatMap((d) => [
    { tenant_id: TENANT_ID, employee_id: emp, type: "in", punch_at: at(d, "09:00"), source: "web" },
    { tenant_id: TENANT_ID, employee_id: emp, type: "out", punch_at: at(d, "20:00"), source: "web" },
  ])

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  clearTenantTimezoneCache()
  fake.db.tenants = [{ id: TENANT_ID, timezone: TPE, features: {} }]
  fake.db.employees = [person(HR, "u-hr-ov", "hr_admin", "人資甲"), person(EMP, "u-emp-ov", "employee", "員工甲"), person(EMP2, "u-emp2-ov", "employee", "員工乙")]
  fake.db.salary_structures = [salary("s-ov-1", EMP), salary("s-ov-2", EMP2)]
  fake.db.rule_configs = [
    { tenant_id: TENANT_ID, version: 1, effective_from: "1900-01-01", active: true, config: { ...DEFAULT_RULE_CONFIG, payroll: { ...DEFAULT_RULE_CONFIG.payroll, requireAnomalyAck: false } } },
  ]
  fake.db.punch_records = [...punches(EMP), ...punches(EMP2)]
  fake.db.overtime_settlements = []
})

const sheetRow = (emp = EMP): SheetRow => (fake.db.attendance_sheets ?? []).find((s) => s.employee_id === emp) as unknown as SheetRow
const settlement = (emp = EMP): Row => (fake.db.overtime_settlements ?? []).find((r) => r.employee_id === emp && r.source === "beyond_cap") as Row
const readyForApproval = (emp = EMP) => {
  const row = (fake.db.attendance_sheets ?? []).find((s) => s.employee_id === emp) as Row
  row.status = "manager_reviewed"
  if (typeof row.version !== "number" || Number.isNaN(row.version)) row.version = 1
}
/** 月表核准 → 產生一列另計草稿；fake 不補 DB 預設值，這裡補上 id。 */
async function approve(emp = EMP) {
  await generateSheets({ tenantId: TENANT_ID, period: PERIOD, employeeId: emp })
  readyForApproval(emp)
  const res = await approveSheet(TENANT_ID, sheetRow(emp).id, HR)
  const row = settlement(emp)
  if (row && !row.id) row.id = sid(emp === EMP ? 1 : 2)
  if (row && !row.channel) row.channel = "cash"
  return res
}
const patch = (emp: string, body: Row, user?: string) => api("patch", `/overtime-settlements/${settlement(emp).id}`, user).send(body)
/** 模擬「資料庫更新 0213 還沒套用」。 */
async function columnsMissing() {
  fake.injectError({ table: "overtime_settlements", action: "select", error: { message: "column overtime_settlements.calculated_amount does not exist", code: "42703" } })
  expect(await overtimeSettlementsHaveOverride()).toBe(false)
}

describe("手改金額：系統數字留著、必填原因、可還原", () => {
  it("核准時系統金額同時記在 calculated_amount；兩位員工各一列，只改指定那一列", async () => {
    await approve(EMP)
    await approve(EMP2)
    expect(settlement(EMP)).toMatchObject({ minutes: 240, amount: 800.4, calculated_amount: 800.4 })
    // 沒寫原因 → 擋下
    const noReason = await patch(EMP, { amount: 1000 })
    expect([noReason.status, noReason.body.error]).toEqual([400, "override_reason_required"])
    expect(settlement(EMP).amount).toBe(800.4)
    // 員工不能改
    expect((await patch(EMP, { amount: 1000, overrideReason: "x" }, "u-emp-ov")).status).toBe(403)
    const res = await patch(EMP, { amount: 1000, overrideReason: "老闆同意湊整數" })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.settlement).toMatchObject({ amount: 1000, calculated_amount: 800.4, override_amount: 1000, override_reason: "老闆同意湊整數" })
    expect(settlement(EMP)).toMatchObject({ amount: 1000, calculated_amount: 800.4, override_amount: 1000, override_reason: "老闆同意湊整數", overridden_by_emp_id: HR })
    expect(settlement(EMP2)).toMatchObject({ amount: 800.4, calculated_amount: 800.4 })
    expect(settlement(EMP2).override_amount ?? null).toBeNull()
    // 清單同時帶兩個數字
    const list = await api("get", `/overtime-settlements?period=${PERIOD}`)
    expect(list.body.overrideEnabled).toBe(true)
    expect(list.body.settlements.map((r: Row) => [r.employee_id, r.amount, r.calculated_amount, r.override_amount]).sort()).toEqual(
      [[EMP, 1000, 800.4, 1000], [EMP2, 800.4, 800.4, null]].sort(),
    )
    // 一鍵還原（amount: null）
    const back = await patch(EMP, { amount: null })
    expect(back.body.settlement).toMatchObject({ amount: 800.4, calculated_amount: 800.4, override_amount: null, override_reason: null })
    expect(settlement(EMP)).toMatchObject({ amount: 800.4, override_amount: null, override_reason: null })
  })

  it("只改給付方式或備註不需要原因，也不動金額；手動補登的列（沒有系統金額）照舊直接改", async () => {
    await approve()
    expect((await patch(EMP, { channel: "payroll", note: "併 7 月薪資" })).status).toBe(200)
    expect(settlement()).toMatchObject({ amount: 800.4, channel: "payroll", note: "併 7 月薪資" })
    fake.db.overtime_settlements!.push({ id: sid(9), tenant_id: TENANT_ID, employee_id: EMP2, period: PERIOD, source: "manual", minutes: 60, amount: 300, channel: "cash", status: "draft", note: null })
    const res = await api("patch", `/overtime-settlements/${sid(9)}`).send({ amount: 450 })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.settlement).toMatchObject({ amount: 450, calculated_amount: null, override_amount: null })
  })

  it("已付款：不能改金額、不能還原，數字不動", async () => {
    await approve()
    await patch(EMP, { amount: 1000, overrideReason: "老闆同意" })
    const paid = await api("post", `/overtime-settlements/${settlement().id}/pay`).send({ paidOn: "2026-07-05", amount: 1000 })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    expect(settlement()).toMatchObject({ status: "paid", amount: 1000, calculated_amount: 800.4, override_amount: 1000 })
    for (const body of [{ amount: 500, overrideReason: "想改" }, { amount: null }]) {
      const res = await patch(EMP, body)
      expect([res.status, res.body.error]).toEqual([409, "settlement_paid"])
    }
    expect(settlement()).toMatchObject({ amount: 1000, override_amount: 1000, calculated_amount: 800.4 })
  })

  it("標記付款時帶了不同的金額：一樣要寫原因，並留下系統數字", async () => {
    await approve()
    const noReason = await api("post", `/overtime-settlements/${settlement().id}/pay`).send({ paidOn: "2026-07-05", amount: 900 })
    expect([noReason.status, noReason.body.error]).toEqual([400, "override_reason_required"])
    expect(settlement().status).toBe("draft")
    const res = await api("post", `/overtime-settlements/${settlement().id}/pay`).send({ paidOn: "2026-07-05", amount: 900, overrideReason: "實付現金" })
    expect(res.status).toBe(200)
    expect(settlement()).toMatchObject({ status: "paid", amount: 900, calculated_amount: 800.4, override_amount: 900, override_reason: "實付現金" })
  })
})

/** 把某幾天改成準時下班（沒有加班）：每天少 2 小時加班。 */
const noOvertimeOn = (emp: string, days: string[]) => {
  for (const day of days) {
    const out = fake.db.punch_records!.find((r) => r.employee_id === emp && r.type === "out" && r.punch_at === at(day, "20:00"))!
    out.punch_at = at(day, "18:00")
  }
}
/** 重開 →（改打卡）→ 重新產生月表 → 重新核准。 */
async function reopenAndReapprove(change?: () => void) {
  await reopenSheet(TENANT_ID, sheetRow().id, HR, "測試重開")
  if (change) {
    change()
    await generateSheets({ tenantId: TENANT_ID, period: PERIOD, employeeId: EMP })
  }
  readyForApproval()
  return approveSheet(TENANT_ID, sheetRow().id, HR)
}
const NO_OVERRIDE = { override_amount: null, override_reason: null, overridden_by_emp_id: null, overridden_at: null }

describe("月表重開／重新核准：系統金額沒變才帶回手改；變了或已無超額就不套用", () => {
  it("系統金額沒變：手改 → 重開（作廢：金額歸 0、手改留著）→ 重新核准 → 手改金額自動帶回", async () => {
    await approve(EMP)
    await approve(EMP2)
    await patch(EMP, { amount: 1000, overrideReason: "老闆同意湊整數" })
    await reopenSheet(TENANT_ID, sheetRow().id, HR, "測試重開")
    // 作廢期間：最終金額 0（不會和薪資重複給付），手改金額、原因與當時的系統金額都還在
    expect(settlement()).toMatchObject({ minutes: 0, amount: 0, calculated_amount: 800.4, note: BEYOND_CAP_VOID_NOTE, override_amount: 1000, override_reason: "老闆同意湊整數" })
    // 另一位員工的列不受影響
    expect(settlement(EMP2)).toMatchObject({ minutes: 240, amount: 800.4 })
    readyForApproval()
    const again = await approveSheet(TENANT_ID, sheetRow().id, HR)
    expect(settlement()).toMatchObject({ minutes: 240, amount: 1000, calculated_amount: 800.4, override_amount: 1000, override_reason: "老闆同意湊整數", status: "draft" })
    expect(again.warnings.join("")).toContain("手改的金額已保留")
    expect(fake.db.overtime_settlements!.filter((r) => r.source === "beyond_cap")).toHaveLength(2)
    // 還原後回到系統金額
    expect((await patch(EMP, { amount: null })).body.settlement).toMatchObject({ amount: 800.4, override_amount: null })
  })

  it("分鐘變動後重新核准：超額 4 小時手改 1000 → 重開後剩 2 小時 → 金額回到新的系統金額 400.2、手改清掉，並提醒（回應＋通知）", async () => {
    await approve()
    await patch(EMP, { amount: 1000, overrideReason: "老闆同意湊整數" })
    const again = await reopenAndReapprove(() => noOvertimeOn(EMP, [WEEKDAYS[0]!]))
    expect(settlement()).toMatchObject({ minutes: 120, amount: 400.2, calculated_amount: 400.2, status: "draft", ...NO_OVERRIDE })
    expect(again.warnings.join("")).toContain("原本手改的 1,000 元沒有套用，因為超額時數變了，請重新確認")
    expect((fake.db.notifications ?? []).some((n) => n.employee_id === HR && String(n.body).includes("原本手改的 1,000 元沒有套用"))).toBe(true)
    expect(String(settlement().note)).not.toContain(BEYOND_CAP_VOID_NOTE)
  })

  it("分鐘沒變但算法／薪資變了（系統金額不同）：一樣不套用舊的手改", async () => {
    await approve()
    await patch(EMP, { amount: 1000, overrideReason: "老闆同意湊整數" })
    fake.db.salary_structures![0]!.base_salary = "72000"
    const again = await reopenAndReapprove()
    expect(settlement()).toMatchObject({ minutes: 240, amount: 1600.8, calculated_amount: 1600.8, ...NO_OVERRIDE })
    expect(again.warnings.join("")).toContain("原本手改的 1,000 元沒有套用")
  })

  it("重新核准後零超額：金額 0、手改清掉並提醒", async () => {
    await approve()
    await patch(EMP, { amount: 1000, overrideReason: "老闆同意湊整數" })
    const again = await reopenAndReapprove(() => noOvertimeOn(EMP, [WEEKDAYS[0]!, WEEKDAYS[1]!]))
    expect(settlement()).toMatchObject({ minutes: 0, amount: 0, ...NO_OVERRIDE })
    expect(again.warnings.join("")).toContain("原本手改的 1,000 元沒有套用，因為重新核准後已經沒有超額時數")
  })

  it("沒手改的列：重開 → 重新核准照舊重算成系統金額", async () => {
    await approve()
    await reopenSheet(TENANT_ID, sheetRow().id, HR, "測試重開")
    expect(settlement()).toMatchObject({ minutes: 0, amount: 0 })
    readyForApproval()
    await approveSheet(TENANT_ID, sheetRow().id, HR)
    expect(settlement()).toMatchObject({ minutes: 240, amount: 800.4, calculated_amount: 800.4 })
    expect(settlement().override_amount ?? null).toBeNull()
  })
})

describe("鎖：作廢中整列不能動；已發薪鎖定的月份不擋；金額格式", () => {
  it("作廢中：改備註、改分鐘、改給付方式、改金額、標記付款全部 409，列不變（先改備註再改金額再付款也擋）", async () => {
    await approve()
    await patch(EMP, { amount: 1000, overrideReason: "老闆同意湊整數" })
    await reopenSheet(TENANT_ID, sheetRow().id, HR, "測試重開")
    const before = { ...settlement() }
    for (const body of [{ note: "先改備註" }, { minutes: 240 }, { channel: "payroll" }, { amount: 1200, overrideReason: "想改" }, { amount: null }]) {
      const res = await patch(EMP, body)
      expect([res.status, res.body.error], JSON.stringify(body)).toEqual([409, "settlement_voided"])
    }
    const pay = await api("post", `/overtime-settlements/${settlement().id}/pay`).send({ paidOn: "2026-07-05", amount: 1000 })
    expect([pay.status, pay.body.error]).toEqual([409, "settlement_voided"])
    expect(settlement()).toEqual(before)
    expect(settlement()).toMatchObject({ status: "draft", minutes: 0, amount: 0, note: BEYOND_CAP_VOID_NOTE })
  })

  it("資料庫欄位還沒套用時，作廢中一樣不能改備註、不能付款", async () => {
    await columnsMissing()
    await approve()
    await reopenSheet(TENANT_ID, sheetRow().id, HR, "測試重開")
    expect((await patch(EMP, { note: "先改備註" })).body.error).toBe("settlement_voided")
    expect((await api("post", `/overtime-settlements/${settlement().id}/pay`).send({ paidOn: "2026-07-05" })).body.error).toBe("settlement_voided")
  })

  it("已發薪鎖定的月份不擋：另計是月結後才付現，草稿仍可改金額、標記付款", async () => {
    await approve()
    fake.db.period_closes = [{ id: sid(50), tenant_id: TENANT_ID, period: PERIOD, status: "closed" }]
    const res = await patch(EMP, { amount: 1000, overrideReason: "老闆同意湊整數" })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(settlement()).toMatchObject({ amount: 1000, calculated_amount: 800.4 })
    const pay = await api("post", `/overtime-settlements/${settlement().id}/pay`).send({ paidOn: "2026-07-05" })
    expect(pay.status, JSON.stringify(pay.body)).toBe(200)
    expect(settlement()).toMatchObject({ status: "paid", amount: 1000 })
  })

  it("金額格式：負數、超過上限、超過兩位小數 → 400，不寫入", async () => {
    await approve()
    for (const amount of [-1, 100_000_000, 1000.123]) {
      expect((await patch(EMP, { amount, overrideReason: "x" })).status, String(amount)).toBe(400)
      expect((await api("post", `/overtime-settlements/${settlement().id}/pay`).send({ paidOn: "2026-07-05", amount, overrideReason: "x" })).status).toBe(400)
    }
    expect((await api("post", "/overtime-settlements").send({ employeeId: EMP2, period: PERIOD, minutes: 60, amount: 1.005 })).status).toBe(400)
    expect(settlement()).toMatchObject({ status: "draft", amount: 800.4 })
    expect((await patch(EMP, { amount: 900.25, overrideReason: "實付" })).status).toBe(200)
  })
})

describe("資料庫欄位還沒套用（0213 未跑）→ 照舊只用 amount", () => {
  it("核准、改金額、重開、重新核准都不碰新欄位", async () => {
    await columnsMissing()
    await approve()
    expect(settlement()).toMatchObject({ minutes: 240, amount: 800.4 })
    const res = await patch(EMP, { amount: 1000 })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.settlement).toMatchObject({ amount: 1000, override_amount: null })
    expect((await api("get", `/overtime-settlements?period=${PERIOD}`)).body.overrideEnabled).toBe(false)
    await reopenSheet(TENANT_ID, sheetRow().id, HR, "測試重開")
    readyForApproval()
    await approveSheet(TENANT_ID, sheetRow().id, HR)
    expect(settlement()).toMatchObject({ minutes: 240, amount: 800.4 })
    const touched = fake.writes.filter((w) => w.table === "overtime_settlements").flatMap((w) => Object.keys(w.payload as Row))
    for (const col of ["calculated_amount", "override_amount", "override_reason", "overridden_at"]) expect(touched).not.toContain(col)
  })
})
