import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { employeesRouter } from "../routes/employees.js"
import { recruitmentRouter } from "../routes/recruitment.js"
import { employeeMailboxesRouter } from "../routes/employee-mailboxes.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

// 2026-12-27 員工生命週期簡化：
//   • GET /employees 附推導欄位 employment_state（不存 DB）
//   • PATCH /employees/:id 的 status 收斂成 active/inactive、認不得的值 400
//   • offers 狀態同步投影到 candidates（sent→offered、accepted→hired、只往前推）
//   • 信箱回 planned／重新 active 時清掉不一致的日期
// 識別碼、名稱都是假值。日期用遠過去／遠未來，不依賴執行當天。

const app = express()
app.use(express.json())
app.use(employeesRouter)
app.use(recruitmentRouter)
app.use(employeeMailboxesRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const HR_USER = "aaaaaaaa-0000-4000-8000-0000000000aa"
const HR_ID = "bbbbbbbb-0000-4000-8000-0000000000aa"
const EMP_ID = "bbbbbbbb-0000-4000-8000-000000000001"
const CAND_ID = "cccccccc-0000-4000-8000-000000000001"
const CAND2_ID = "cccccccc-0000-4000-8000-000000000002"
const OFFER_ID = "dddddddd-0000-4000-8000-000000000001"

const asHr = (req: request.Test) => req.set("Authorization", `Bearer ${HR_USER}`)

function emp(id: string, over: Record<string, unknown> = {}) {
  return {
    id, tenant_id: TENANT_ID, user_id: null, name: `測試員工${id.slice(-1)}`, role: "employee",
    dept_id: null, emp_no: null, status: "active", employment_type: "regular",
    hire_date: "2020-01-01", terminated_at: null, must_change_password: false,
    features: {}, default_shift_id: null, company_id: null,
    created_at: "2020-01-01T00:00:00.000Z", ...over,
  }
}

function seed() {
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    emp(HR_ID, { user_id: HR_USER, role: "hr_admin" }),
    emp(EMP_ID),
    emp("bbbbbbbb-0000-4000-8000-000000000002", { hire_date: "2099-01-01" }),
    emp("bbbbbbbb-0000-4000-8000-000000000003", { terminated_at: "2099-12-31" }),
    emp("bbbbbbbb-0000-4000-8000-000000000004", { status: "inactive", terminated_at: "2099-12-31" }),
    emp("bbbbbbbb-0000-4000-8000-000000000005", { hire_date: "2019-01-01", terminated_at: "2020-06-30" }),
    emp("bbbbbbbb-0000-4000-8000-000000000006", { status: "inactive" }),
  ]
  fake.db.candidates = [
    { id: CAND_ID, tenant_id: TENANT_ID, requisition_id: null, name: "候選甲", status: "interviewing", created_at: "2026-01-01T00:00:00.000Z" },
    { id: CAND2_ID, tenant_id: TENANT_ID, requisition_id: null, name: "候選乙", status: "rejected", created_at: "2026-01-01T00:00:00.000Z" },
  ]
  fake.db.offers = [
    { id: OFFER_ID, tenant_id: TENANT_ID, candidate_id: CAND_ID, salary: 50000, start_date: null, status: "draft", note: null, created_at: "2026-01-01T00:00:00.000Z" },
  ]
  fake.db.employee_mailboxes = [
    {
      id: "eeeeeeee-0000-4000-8000-000000000001", tenant_id: TENANT_ID, employee_id: EMP_ID,
      address: "emp@example.test", status: "suspended", provider: null,
      activated_on: "2020-01-02", suspended_on: "2026-01-01", note: null,
      created_by_emp_id: HR_ID, created_at: "2020-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    },
  ]
  fake.db.companies = []
  fake.db.departments = []
  fake.db.shifts = []
}

beforeEach(() => {
  fake.reset()
  seed()
})

describe("GET /employees — employment_state 推導欄位", () => {
  it("五個階段都推導得出來，原欄位保留", async () => {
    const res = await asHr(request(app).get("/employees"))
    expect(res.status).toBe(200)
    const byId = new Map((res.body.employees as Array<Record<string, unknown>>).map((e) => [e.id, e]))
    expect(byId.get(EMP_ID)?.employment_state).toBe("active")
    expect(byId.get("bbbbbbbb-0000-4000-8000-000000000002")?.employment_state).toBe("pre_hire")
    expect(byId.get("bbbbbbbb-0000-4000-8000-000000000003")?.employment_state).toBe("leaving")
    expect(byId.get("bbbbbbbb-0000-4000-8000-000000000004")?.employment_state).toBe("deactivated")
    expect(byId.get("bbbbbbbb-0000-4000-8000-000000000005")?.employment_state).toBe("terminated")
    expect(byId.get("bbbbbbbb-0000-4000-8000-000000000006")?.employment_state).toBe("deactivated")
    // 原欄位不動（相容）
    expect(byId.get(EMP_ID)?.status).toBe("active")
    expect(byId.get(EMP_ID)?.hire_date).toBe("2020-01-01")
  })
})

describe("PATCH /employees/:id — status 收斂", () => {
  it("舊同義字 terminated 收斂成 inactive 存入", async () => {
    const res = await asHr(request(app).patch(`/employees/${EMP_ID}`)).send({ status: "terminated" })
    expect(res.status).toBe(200)
    expect(fake.db.employees!.find((e) => e.id === EMP_ID)?.status).toBe("inactive")
  })

  it("大小寫變體 Active 收斂成 active", async () => {
    const res = await asHr(request(app).patch(`/employees/${EMP_ID}`)).send({ status: "Active" })
    expect(res.status).toBe(200)
    expect(fake.db.employees!.find((e) => e.id === EMP_ID)?.status).toBe("active")
  })

  it("認不得的 status → 400，不寫入（以前會存進去默默收權限）", async () => {
    const res = await asHr(request(app).patch(`/employees/${EMP_ID}`)).send({ status: "on_leave" })
    expect(res.status).toBe(400)
    expect(fake.db.employees!.find((e) => e.id === EMP_ID)?.status).toBe("active")
    expect(fake.writes.filter((w) => w.table === "employees" && w.action === "update")).toHaveLength(0)
  })
})

describe("offers → candidates 投影同步", () => {
  it("offer sent → 候選人 offered；accepted → hired", async () => {
    const sent = await asHr(request(app).patch(`/offers/${OFFER_ID}`)).send({ status: "sent" })
    expect(sent.status).toBe(200)
    expect(fake.db.candidates!.find((c) => c.id === CAND_ID)?.status).toBe("offered")

    const accepted = await asHr(request(app).patch(`/offers/${OFFER_ID}`)).send({ status: "accepted" })
    expect(accepted.status).toBe(200)
    expect(fake.db.candidates!.find((c) => c.id === CAND_ID)?.status).toBe("hired")
  })

  it("直接建 accepted offer → 候選人 hired；rejected 候選人不被覆寫", async () => {
    const created = await asHr(request(app).post("/offers")).send({ candidateId: CAND2_ID, status: "accepted" })
    expect(created.status).toBe(201)
    expect(fake.db.candidates!.find((c) => c.id === CAND2_ID)?.status).toBe("rejected")
  })

  it("offer declined 不倒退候選人狀態", async () => {
    await asHr(request(app).patch(`/offers/${OFFER_ID}`)).send({ status: "sent" })
    const declined = await asHr(request(app).patch(`/offers/${OFFER_ID}`)).send({ status: "declined" })
    expect(declined.status).toBe(200)
    expect(fake.db.candidates!.find((c) => c.id === CAND_ID)?.status).toBe("offered")
  })
})

describe("PUT /employee-mailboxes/:employeeId — 狀態與日期對齊", () => {
  it("重新 active 清掉舊停用日", async () => {
    const res = await asHr(request(app).put(`/employee-mailboxes/${EMP_ID}`)).send({
      address: "emp@example.test", status: "active",
    })
    expect(res.status).toBe(200)
    expect(res.body.mailbox.status).toBe("active")
    expect(res.body.mailbox.suspendedOn).toBeNull()
  })

  it("回 planned 清掉啟用日與停用日", async () => {
    const res = await asHr(request(app).put(`/employee-mailboxes/${EMP_ID}`)).send({
      address: "emp@example.test", status: "planned",
    })
    expect(res.status).toBe(200)
    expect(res.body.mailbox.activatedOn).toBeNull()
    expect(res.body.mailbox.suspendedOn).toBeNull()
  })
})
