import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/** I-9 發薪紀錄＋I-10 發放後自動寄薪資條（2026-12-27）。寄信一律 mock，不連 DB、不寄信；人名與金額為假值。 */

const mail = vi.hoisted(() => ({ configured: true, sent: [] as string[], failFor: new Set<string>() }))
vi.mock("../lib/resend.js", () => ({
  isMailConfigured: () => mail.configured,
  sendMail: async ({ to }: { to: string }) => {
    if (mail.failFor.has(to)) throw new Error("Resend 500")
    mail.sent.push(to)
    return { id: "x" }
  },
}))
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { buildAnnualPayrollWorkbook } from "../lib/xlsx/payroll-annual.js"
import { payrollPaymentsRouter } from "../routes/payroll-payments.js"
import { payrollRouter } from "../routes/payroll.js"
import { tenantSettingsSchema } from "../routes/tenant.js"
import { buildAnnualReport, planConfirm } from "../services/payroll-payments.js"
import { autoEmailEnabled, sentLatest } from "../services/payslip-mail.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(payrollRouter, payrollPaymentsRouter)
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err.message })
})
const as = (token: string, req: request.Test) => req.set("Authorization", `Bearer ${token}`)
const id = (n: number) => `c1000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const [HR, A, B, C] = [id(1), id(2), id(3), id(4)]
const P = "2026-11"
const slip = (n: number, employee: string, net: number, over: Row = {}): Row => ({
  id: id(n), tenant_id: TENANT_ID, employee_id: employee, period: P, base: "0", overtime_pay: "0", night_pay: "0", attendance_bonus: "0",
  gross: String(net + 1000), breakdown: { net, incomeTax: 100, laborInsurance: 500 }, status: "finalized", sent_at: null, sent_to: null, updated_at: "2026-12-01T00:00:00Z", ...over,
})
const confirm = (body: object = {}) =>
  as("u-hr", request(app).post("/payroll-payments/confirm").send({ period: P, paidOn: "2026-12-05", entries: [{ employeeId: A, method: "transfer" }, { employeeId: B, method: "cash" }], ...body }))
const view = async () => (await as("u-hr", request(app).get(`/payroll-payments?period=${P}`))).body
const personOf = async (employee: string) => (await view()).employees.find((e: { employeeId: string }) => e.employeeId === employee)

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  mail.configured = true
  mail.sent.length = 0
  mail.failFor.clear()
  fake.db.tenants = [{ id: TENANT_ID, name: "測試公司", features: {} }]
  fake.db.employees = [
    { id: HR, tenant_id: TENANT_ID, user_id: "u-hr", role: "hr_admin", status: "active", name: "測試人資", emp_no: "1" },
    { id: A, tenant_id: TENANT_ID, user_id: "u-a", role: "employee", status: "active", name: "測試甲", emp_no: "2" },
    { id: B, tenant_id: TENANT_ID, user_id: null, role: "employee", status: "active", name: "測試乙", emp_no: "10" },
    { id: C, tenant_id: TENANT_ID, user_id: null, role: "employee", status: "active", name: "測試丙", emp_no: "11" },
  ]
  fake.db.employee_profiles = [
    { employee_id: A, tenant_id: TENANT_ID, company_email: "a@example.test", personal_email: null },
    { employee_id: B, tenant_id: TENANT_ID, company_email: null, personal_email: "b@example.test" },
  ]
  fake.db.payslips = [slip(20, A, 30000), slip(21, B, 25000.5), slip(22, C, 20000, { status: "draft" })]
  fake.db.payroll_payments = []
  fake.db.festival_bonuses = []
  fake.db.overtime_settlements = []
  fake.uniques.payroll_payments = [["tenant_id", "employee_id", "period", "method", "paid_on"]]
})

describe("planConfirm", () => {
  const slips = [{ id: "s", employee_id: "a", status: "finalized", gross: "0", breakdown: { net: 100 } }]
  it("省略金額＝付剩下的；現金＋匯款可拆，累計不超過實發", () => {
    expect(planConfirm([{ employeeId: "a", method: "cash", amount: 30 }, { employeeId: "a", method: "transfer" }], slips, []).inserts.map((i) => i.amount)).toEqual([30, 70])
    expect(planConfirm([{ employeeId: "a", method: "cash", amount: 71 }], slips, [{ employee_id: "a", amount: "30" }]).skipped).toEqual([{ employeeId: "a", reason: "exceeds_net" }])
    expect(planConfirm([{ employeeId: "a", method: "cash" }], slips, [{ employee_id: "a", amount: "100" }]).skipped[0]!.reason).toBe("already_paid")
    expect(planConfirm([{ employeeId: "x", method: "cash" }], slips, []).skipped[0]!.reason).toBe("no_payslip")
  })
})

describe("發放確認", () => {
  it("記發薪日、方式、金額並自動寄薪資條；草稿不能發；不改薪資單狀態與金額", async () => {
    const res = await confirm({ entries: [{ employeeId: A, method: "transfer" }, { employeeId: B, method: "cash" }, { employeeId: C, method: "cash" }] })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ recorded: 2, skipped: [{ employeeId: C, reason: "not_finalized" }], email: { status: "sent", sent: 2, skipped: [] } })
    expect(fake.db.payroll_payments).toMatchObject([
      { employee_id: A, paid_on: "2026-12-05", method: "transfer", amount: 30000, payslip_id: id(20), created_by_emp_id: HR },
      { employee_id: B, method: "cash", amount: 25000.5 },
    ])
    expect(mail.sent.sort()).toEqual(["a@example.test", "b@example.test"])
    expect(fake.db.payslips![0]).toMatchObject({ status: "finalized", gross: "31000", sent_to: "a@example.test" })
    expect(await personOf(A)).toMatchObject({ net: 30000, paid: 30000, remaining: 0, emailed: true })
  })

  it("再按一次不會重複付款、也不重寄", async () => {
    await confirm()
    const again = await confirm({ paidOn: "2026-12-06" })
    expect(again.body).toMatchObject({ recorded: 0, email: { status: "off" } })
    expect(fake.db.payroll_payments).toHaveLength(2)
    expect(mail.sent).toHaveLength(2)
  })

  it("寄送失敗／沒信箱不擋：付款與定稿都成立，之後可只補寄未寄出的", async () => {
    mail.failFor.add("b@example.test")
    const res = await confirm()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ recorded: 2, email: { status: "sent", sent: 1, skipped: [{ employeeId: B, reason: "send_failed" }] } })
    expect(fake.db.payslips![1]!.status).toBe("finalized")

    mail.failFor.clear()
    const retry = await as("u-hr", request(app).post("/payslips/send-batch").send({ period: P, onlyUnsent: true }))
    expect(retry.body.sentIds).toEqual([id(21)])
    expect(retry.body.skipped.map((s: { reason: string }) => s.reason).sort()).toEqual(["already_sent", "not_finalized"])
    expect(mail.sent).toEqual(["a@example.test", "b@example.test"])
  })

  it("整批寄送出錯也只回報 failed；沒設定寄信回 not_configured", async () => {
    fake.injectError({ table: "employee_profiles", action: "select", error: { code: "XX000", message: "boom" } })
    expect((await confirm()).body).toMatchObject({ recorded: 2, email: { status: "failed" } })
    fake.db.payroll_payments = []
    mail.configured = false
    expect((await confirm()).body).toMatchObject({ recorded: 2, email: { status: "not_configured" } })
  })

  it("自動寄送可關：租戶設定關閉、或這次不寄；設定預設開", async () => {
    expect(autoEmailEnabled({})).toBe(true)
    expect(autoEmailEnabled({ payroll: { autoEmailPayslips: false } })).toBe(false)
    expect(tenantSettingsSchema.safeParse({ features: { payroll: { autoEmailPayslips: false } } }).success).toBe(true)
    expect((await confirm({ sendEmail: false })).body.email.status).toBe("off")
    fake.db.payroll_payments = []
    fake.db.tenants![0]!.features = { payroll: { autoEmailPayslips: false } }
    expect((await confirm()).body.email.status).toBe("off")
    expect(mail.sent).toEqual([])
  })

  it("薪資單寄出後又改過 → 視為沒寄過最新內容", () => {
    expect(sentLatest({ sent_at: "2026-12-05T00:00:00Z", updated_at: "2026-12-05T00:00:00Z" })).toBe(true)
    expect(sentLatest({ sent_at: "2026-12-05T00:00:00Z", updated_at: "2026-12-06T00:00:00Z" })).toBe(false)
    expect(sentLatest({ sent_at: null })).toBe(false)
  })

  it("一般員工 403；日期不合法、同人同方式兩筆 400", async () => {
    expect((await as("u-a", request(app).get(`/payroll-payments?period=${P}`))).status).toBe(403)
    expect((await as("u-a", request(app).get("/payroll-payments/annual.xlsx?year=2026"))).status).toBe(403)
    expect((await confirm({ paidOn: "2026-02-30" })).status).toBe(400)
    expect((await confirm({ entries: [{ employeeId: A, method: "cash" }, { employeeId: A, method: "cash" }] })).status).toBe(400)
  })
})

describe("修改與作廢", () => {
  it("可改日期與方式；作廢後可重記，作廢的不算進已付", async () => {
    await confirm({ sendEmail: false })
    const pay = (await personOf(A)).payments[0]
    const patched = await as("u-hr", request(app).patch(`/payroll-payments/${pay.id}`).send({ paidOn: "2026-12-10", method: "cash" }))
    expect(patched.body.payment).toMatchObject({ paidOn: "2026-12-10", method: "cash", amount: 30000 })
    expect((await as("u-hr", request(app).post(`/payroll-payments/${pay.id}/void`).send({}))).status).toBe(400)
    expect((await as("u-hr", request(app).post(`/payroll-payments/${pay.id}/void`).send({ reason: "記錯人" }))).status).toBe(200)
    expect(await personOf(A)).toMatchObject({ paid: 0, remaining: 30000 })
    expect(fake.db.payroll_payments!.find((p) => p.id === pay.id)).toMatchObject({ void_reason: "記錯人", voided_by_emp_id: HR })
    expect((await as("u-hr", request(app).patch(`/payroll-payments/${pay.id}`).send({ method: "cash" }))).status).toBe(404)
  })
})

describe("全年加總", () => {
  beforeEach(() => {
    const pay = (n: number, employee: string, slipNo: number, period: string, paidOn: string, method: string, amount: number, over: Row = {}): Row =>
      ({ id: id(n), tenant_id: TENANT_ID, employee_id: employee, period, payslip_id: id(slipNo), paid_on: paidOn, method, amount: String(amount), voided_at: null, ...over })
    fake.db.payslips = [
      slip(30, A, 30000, { period: "2025-12" }), // 去年 12 月、今年 1 月發 → 算今年
      slip(31, A, 31000, { period: "2026-11" }),
      slip(32, A, 32000, { period: "2026-12" }), // 明年 1 月才發 → 不算今年、也不是漏記
      slip(33, B, 25000, { period: "2026-11" }), // 沒記發薪
    ]
    fake.db.payroll_payments = [
      pay(40, A, 30, "2025-12", "2026-01-05", "transfer", 30000),
      pay(41, A, 31, "2026-11", "2026-12-05", "transfer", 21000),
      pay(42, A, 31, "2026-11", "2026-12-05", "cash", 10000),
      pay(43, A, 31, "2026-11", "2026-12-06", "cash", 9999, { voided_at: "2026-12-07T00:00:00Z" }),
      pay(44, A, 32, "2026-12", "2027-01-05", "transfer", 32000),
    ]
    fake.db.festival_bonuses = [
      { id: id(50), tenant_id: TENANT_ID, employee_id: A, festival: "mid_autumn", year: 2026, final_amount: "15000", status: "paid", paid_on: "2026-09-20" },
      { id: id(51), tenant_id: TENANT_ID, employee_id: A, festival: "lunar_new_year", year: 2027, final_amount: "9", status: "draft", paid_on: null },
    ]
    fake.db.overtime_settlements = [
      { id: id(60), tenant_id: TENANT_ID, employee_id: A, period: "2026-10", amount: "1200", status: "paid", channel: "cash", paid_on: "2026-11-05" },
      { id: id(61), tenant_id: TENANT_ID, employee_id: A, period: "2026-10", amount: "777", status: "paid", channel: "payroll", paid_on: "2026-11-05" },
    ]
  })

  it("以給付日歸年，匯款與現金分開，作廢與併入薪資的不重複算；漏記的列出來", async () => {
    const r = await buildAnnualReport(TENANT_ID, 2026)
    expect(r.people).toHaveLength(1)
    expect(r.people[0]).toMatchObject({
      name: "測試甲", salaryTransfer: 51000, salaryCash: 10000, salaryPaid: 61000, festivalCash: 15000, overtimeCash: 1200, totalPaid: 77200,
      gross: 63000, incomeTax: 200, laborInsurance: 1000,
    })
    expect(r.lines).toHaveLength(5)
    expect(r.missing).toEqual([{ employeeId: B, empNo: "10", name: "測試乙", period: "2026-11", remaining: 25000 }])
  })

  it("匯出 xlsx：每人加總、逐筆明細、未記發薪三張；端點回檔案", async () => {
    const wb = await buildAnnualPayrollWorkbook(await buildAnnualReport(TENANT_ID, 2026))
    expect(wb.worksheets.map((w) => w.name)).toEqual(["每人加總", "逐筆明細", "未記發薪"])
    expect(wb.worksheets[0]!.getRow(4).getCell(8).value).toBe(77200)
    expect(wb.worksheets[0]!.getRow(5).getCell(8).value).toBe(77200)
    const res = await as("u-hr", request(app).get("/payroll-payments/annual.xlsx?year=2026"))
    expect(res.status).toBe(200)
    expect(decodeURIComponent(res.headers["content-disposition"]!)).toContain("全年薪資給付-2026.xlsx")
  })

  it("三節、加班另計的表不存在：略過，不報錯", async () => {
    for (const table of ["festival_bonuses", "overtime_settlements"]) fake.injectError({ table, action: "select", error: { code: "PGRST205", message: "no table" } })
    expect((await buildAnnualReport(TENANT_ID, 2026)).people[0]!.totalPaid).toBe(61000)
  })
})

it("0219 未套用：讀取回 available=false、寫入與年報回 409，批次寄送照常", async () => {
  fake.injectError({ table: "payroll_payments", action: "select", error: { code: "PGRST205", message: "no table" } })
  expect(await view()).toMatchObject({ available: false, autoEmail: true, employees: [] })
  expect((await confirm()).body).toMatchObject({ error: "migration_required", migration: "0219" })
  expect((await as("u-hr", request(app).get("/payroll-payments/annual?year=2026"))).status).toBe(409)
  expect(mail.sent).toEqual([])
  expect((await as("u-hr", request(app).post("/payslips/send-batch").send({ period: P }))).body.sent).toBe(2)
})
