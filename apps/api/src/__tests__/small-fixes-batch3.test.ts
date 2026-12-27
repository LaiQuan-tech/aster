import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 修正清單第三批：I-12（超過月上限要寫原因）、I-14（手填勞健保、眷屬備註、開票／入帳狀態、下包比例、預支標示、代刷車票）。
 * ⚠️ 全是假資料（repo 公開）。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import type { PayslipBreakdown } from "@hr/rules"
import { computePayslip as engine } from "@hr/rules"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { clearTenantTimezoneCache } from "../lib/tenant-tz.js"
import { payrollTaxRouter } from "../routes/payroll-tax.js"
import { requestsRouter } from "../routes/requests.js"
import { salaryRouter } from "../routes/salary.js"
import { depositStatusOf, invoiceStatusOf } from "../services/billing-status.js"
import { overtimeFreeReason } from "../services/overtime-cap.js"
import { applyPremiumOverride, computePayslip, premiumOverrideOf } from "../services/premium-override.js"
import { subcontractProgress } from "../services/project-application-store.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(requestsRouter)
app.use(salaryRouter)
app.use(payrollTaxRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const HR = "bbbbbbbb-0000-4000-8000-000000000001"
const MGR = "bbbbbbbb-0000-4000-8000-000000000002"
const BOSS = "bbbbbbbb-0000-4000-8000-000000000003"
const EMP = "bbbbbbbb-0000-4000-8000-000000000004"
const DEPT = "dddddddd-0000-4000-8000-000000000001"
const emp = (id: string, user: string, role: string, name: string, dept: string | null = null): Row => ({ id, tenant_id: TENANT_ID, user_id: user, role, name, emp_no: null, dept_id: dept, status: "active", nhi_dependents_override: null })

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  clearTenantTimezoneCache()
  fake.db.employees = [emp(HR, "hr", "hr_admin", "測試人資"), emp(MGR, "mgr", "manager", "測試主管", DEPT), emp(BOSS, "boss", "employee", "測試老闆"), emp(EMP, "emp", "employee", "測試員工", DEPT)]
  fake.db.departments = [{ id: DEPT, tenant_id: TENANT_ID, parent_id: null, name: "測試部", manager_emp_id: MGR, manager_emp_ids: [MGR], created_at: "2026-01-01T00:00:00.000Z" }]
  fake.db.tenants = [{ id: TENANT_ID, name: "測試公司", timezone: "Asia/Taipei", features: { approval: { fallbackApproverEmpId: BOSS } } }]
  for (const t of ["approval_flows", "leave_requests", "approval_steps", "advances", "expense_settings", "audit_logs", "nhi_dependents", "rule_configs", "salary_structures", "salary_adjustments", "insured_salary_changes", "salary_raises"]) fake.db[t] = []
})
const as = (user: string, t: request.Test) => t.set("Authorization", `Bearer ${user}`)

describe("I-12 加班超過月上限（40 小時）一定要寫原因", () => {
  const prior = (hours: number): Row => ({ id: `99999999-0000-4000-8000-0000000000${hours}`, tenant_id: TENANT_ID, employee_id: EMP, kind: "ot", status: "approved", hours: String(hours), start_at: "2027-06-01T11:00:00.000Z", end_at: "2027-06-01T13:00:00.000Z", deleted_at: null })
  // 2027-06-12（六）台北 10:00–13:00
  const OT = { kind: "ot", startAt: "2027-06-12T02:00:00.000Z", endAt: "2027-06-12T05:00:00.000Z", hours: 3, payout: "pay" }
  const send = (reason?: string) => as("emp", request(app).post("/requests")).send({ ...OT, ...(reason === undefined ? {} : { reason }) })

  it("累計 39＋3 小時、沒寫原因 → 400 帶上限；表單自動帶的「給付方式」不算原因", async () => {
    fake.db.leave_requests = [prior(39)]
    for (const reason of [undefined, "給付方式：加班費｜休息扣除：30 分鐘"]) {
      const res = await send(reason)
      expect([res.status, res.body.error], JSON.stringify(res.body)).toEqual([400, "overtime_cap_reason_required"])
      expect(res.body.message).toContain("40 小時")
    }
    expect(fake.db.leave_requests).toHaveLength(1)
  })

  it("寫了原因 → 照收，標超過上限待確認（不鎖卡、不擋單）", async () => {
    fake.db.leave_requests = [prior(39)]
    const res = await send("給付方式：加班費｜送審前趕圖")
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(fake.db.leave_requests!.at(-1)).toMatchObject({ kind: "ot", beyond_cap: true })
  })

  it("沒超過 → 不寫原因也能送", async () => {
    fake.db.leave_requests = [prior(30)]
    expect((await send()).status).toBe(201)
  })

  it("overtimeFreeReason 只留員工寫的字", () => {
    expect(overtimeFreeReason("給付方式：補休｜休息扣除：30 分鐘｜趕圖")).toBe("趕圖")
    expect(overtimeFreeReason("  ")).toBe("")
    expect(overtimeFreeReason(null)).toBe("")
  })
})

describe("I-14 手填勞健保自付額", () => {
  const RULES = DEFAULT_RULE_CONFIG
  const salary = { method: "monthly" as const, baseSalary: 42000, laborInsuredSalary: 42000, healthInsuredSalary: 42000 }
  const sum = (b: PayslipBreakdown) => Math.round(b.lines.reduce((s, l) => s + l.amount, 0) * 100) / 100

  it("沒手填 → 與引擎完全相同", () => {
    expect(computePayslip([], salary, RULES)).toEqual(engine([], salary, RULES))
  })

  it("兩項都手填 → 保費、扣款合計、實發、明細列一起換；應發不變", () => {
    const auto = engine([], salary, RULES)
    const out = computePayslip([], { ...salary, premiumOverride: { labor: 1000, health: 700 } } as typeof salary, RULES)
    expect([out.laborInsurance, out.healthInsurance, out.gross]).toEqual([1000, 700, auto.gross])
    expect(out.net).toBeCloseTo(auto.net + auto.laborInsurance + auto.healthInsurance - 1700, 2)
    expect(out.totalDeductions).toBeCloseTo(auto.totalDeductions - auto.laborInsurance - auto.healthInsurance + 1700, 2)
    expect(out.lines.filter((l) => /手填/.test(l.label))).toEqual([{ label: "勞保費(手填)", amount: -1000 }, { label: "健保費(手填)", amount: -700 }])
    expect(sum(out) - sum(auto)).toBeCloseTo(out.net - auto.net, 2)
  })

  it("只填一項 → 另一項照系統；填 0 → 不扣、不出現那一列", () => {
    const auto = engine([], salary, RULES)
    const out = computePayslip([], { ...salary, premiumOverride: { labor: null, health: 0 } } as typeof salary, RULES)
    expect([out.laborInsurance, out.healthInsurance]).toEqual([auto.laborInsurance, 0])
    expect(out.lines.some((l) => l.label.startsWith("健保費"))).toBe(false)
  })

  it("當月不在保 → 手填也不扣", () => {
    const auto = { ...engine([], salary, RULES), insuredSalary: { laborDays: 0, healthCharged: false } } as unknown as PayslipBreakdown
    expect(applyPremiumOverride(auto, { labor: 1000, health: 700 })).toBe(auto)
  })

  it("premiumOverrideOf：兩格都空＝沒有手填；0 是有效值", () => {
    expect(premiumOverrideOf({ labor_premium_override: null, health_premium_override: null })).toBeNull()
    expect(premiumOverrideOf({ labor_premium_override: "0", health_premium_override: null })).toEqual({ labor: 0, health: null })
  })

  it("PUT /salary：沒寫原因 → 400；有原因 → 存檔並留前後值稽核", async () => {
    fake.db.salary_structures = [{ id: "s1", tenant_id: TENANT_ID, employee_id: EMP, method: "monthly", base_salary: "42000", daily_wage: null, hourly_wage: "0", labor_insured_salary: null, health_insured_salary: null, pension_voluntary_rate: "0", labor_premium_override: null, health_premium_override: null, premium_override_reason: null }]
    const put = (premiumOverride: Row) => as("hr", request(app).put(`/salary/${EMP}`)).send({ premiumOverride })
    const bad = await put({ labor: 900, health: null, reason: null })
    expect([bad.status, bad.body.error], JSON.stringify(bad.body)).toEqual([400, "premium_reason_required"])
    const ok = await put({ labor: 900, health: null, reason: "依繳款單" })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(fake.db.salary_structures![0]).toMatchObject({ labor_premium_override: 900, premium_override_reason: "依繳款單" })
    expect(JSON.stringify(fake.db.audit_logs)).toContain("依繳款單")
    // 清空＝回到系統計算，原因一併清掉
    expect((await put({ labor: null, health: null, reason: null })).status).toBe(200)
    expect(fake.db.salary_structures![0]).toMatchObject({ labor_premium_override: null, premium_override_reason: null })
  })
})

describe("I-14 健保眷屬備註", () => {
  it("員工自己新增、修改、清掉備註", async () => {
    const add = await as("emp", request(app).post("/my/nhi-dependents")).send({ name: "測試眷屬", note: "已在別家加保" })
    expect(add.status, JSON.stringify(add.body)).toBe(201)
    expect(add.body.noteAvailable).toBe(true)
    expect(add.body.dependents[0].note).toBe("已在別家加保")
    const url = `/my/nhi-dependents/${add.body.id}`
    expect((await as("emp", request(app).patch(url)).send({ note: "改過" })).body.dependents[0].note).toBe("改過")
    expect((await as("emp", request(app).patch(url)).send({ note: null })).body.dependents[0].note).toBeNull()
  })
})

describe("I-14 開票／入帳狀態、下包比例", () => {
  const row = { kind: "installment", invoice_no: null, invoiced_on: null, received_on: null, received_amount: null, billed_on: null, billed_amount: null, override_amount: null, calculated_amount: "1000" }
  it("發票：號碼或日期有一個就是已開；公會代墊不開票", () => {
    expect(invoiceStatusOf(row)).toBe("pending")
    expect(invoiceStatusOf({ ...row, invoice_no: "ZZ00000001" })).toBe("issued")
    expect(invoiceStatusOf({ ...row, invoiced_on: "2026-12-01" })).toBe("issued")
    expect(invoiceStatusOf({ ...row, kind: "guild_advance" })).toBe("not_required")
  })
  it("入帳：沒日期＝未入帳、收不足＝部分、沒填金額或收足＝已入帳", () => {
    const at = { ...row, received_on: "2026-12-02" }
    expect(depositStatusOf(row as never)).toBe("pending")
    expect(depositStatusOf({ ...at, received_amount: "400" } as never)).toBe("partial")
    expect(depositStatusOf({ ...at, received_amount: "1000" } as never)).toBe("received")
    expect(depositStatusOf(at as never)).toBe("received")
  })
  it("下包：已付／剩餘 %（含代扣）；沒有發包金額不算比例；超付照實", () => {
    expect(subcontractProgress(3000, 1000)).toEqual({ paidGross: 1000, remainingAmount: 2000, paidPercent: 33.3, remainingPercent: 66.7 })
    expect(subcontractProgress(0, 0)).toMatchObject({ paidPercent: null, remainingPercent: null })
    expect(subcontractProgress(1000, 1200)).toMatchObject({ remainingAmount: -200, paidPercent: 120, remainingPercent: -20 })
  })
})

describe("I-14 預支低於門檻標示、代刷車票", () => {
  const TRIP = { kind: "business_trip", tripType: "business_trip", tripScope: "domestic_intercity", location: "台中", startAt: "2027-06-10T00:00:00.000Z", endAt: "2027-06-11T15:59:00.000Z" }
  const pending = async () => (await as("mgr", request(app).get("/requests/pending-approvals"))).body.requests as Row[]

  it("預支 3,000 < 門檻 5,000 → 待簽列標門檻；預支 6,000、自行墊付不標", async () => {
    for (const advanceRequested of [3000, 6000, undefined]) {
      const res = await as("emp", request(app).post("/requests")).send({ ...TRIP, advanceRequested })
      expect(res.status, JSON.stringify(res.body)).toBe(201)
    }
    const rows = await pending()
    const flag = (n: number | null) => rows.find((r) => (r.advance_requested === null ? null : Number(r.advance_requested)) === n)?.advance_below_threshold ?? null
    expect([flag(3000), flag(6000), flag(null)]).toEqual([5000, null, null])
  })

  it("代刷車票：出差單存註記並帶到待簽列", async () => {
    const res = await as("emp", request(app).post("/requests")).send({ ...TRIP, companyPaidTicket: "高鐵台北－台中" })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect((await pending())[0]).toMatchObject({ company_paid_ticket: "高鐵台北－台中" })
  })
})
