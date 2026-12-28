import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { permissionsRouter } from "../routes/permissions.js"
import { announcementsRouter } from "../routes/announcements.js"
import { disbursementsRouter } from "../routes/disbursements.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/**
 * 權限總覽（2026-12-27）：矩陣單一來源、總務行政角色、會計／HR 最小權限、防鎖死。
 * 名稱與 id 都是明顯的假值。
 */
const app = express()
app.use(express.json())
app.use(permissionsRouter)
app.use(announcementsRouter)
app.use(disbursementsRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const TOK = { hr: "user-hr", ga: "user-ga", acc: "user-acc", boss: "user-boss" }
const as = (t: string) => (req: request.Test) => req.set("Authorization", `Bearer ${t}`)
const emp = (id: string, user: string, role: string) => ({
  id, tenant_id: TENANT_ID, user_id: user, role, dept_id: null, status: "active", name: `測試${role}`,
})

beforeEach(() => {
  fake.reset()
  fake.db.employees = [
    emp("bbbbbbbb-0000-4000-8000-000000000001", TOK.hr, "hr_admin"),
    emp("bbbbbbbb-0000-4000-8000-000000000002", TOK.ga, "general_affairs"),
    emp("bbbbbbbb-0000-4000-8000-000000000003", TOK.acc, "accountant"),
    emp("bbbbbbbb-0000-4000-8000-000000000004", TOK.boss, "platform_admin"),
  ]
  fake.db.tenants = [{ id: TENANT_ID, features: {} }]
  fake.db.audit_logs = []
  fake.db.announcements = []
  fake.db.disbursements = []
})

describe("GET /permissions", () => {
  it("HR 看得到矩陣與各角色人數；總務／會計看不到", async () => {
    const res = await as(TOK.hr)(request(app).get("/permissions"))
    expect(res.status).toBe(200)
    expect(res.body.canEdit).toBe(true)
    expect(res.body.roles.find((r: { role: string }) => r.role === "general_affairs").activeCount).toBe(1)
    const gaRow = res.body.matrix.find((r: { capability: string }) => r.capability === "general.vehicles")
    expect(gaRow.cells.general_affairs.level).toBe("edit")
    expect(gaRow.cells.platform_admin.locked).toBe(true)
    expect((await as(TOK.ga)(request(app).get("/permissions"))).status).toBe(403)
    expect((await as(TOK.acc)(request(app).get("/permissions"))).status).toBe(403)
  })
})

describe("PUT /permissions/cell", () => {
  it("改一格即時生效並留稽核；改回預設移除覆寫", async () => {
    const res = await as(TOK.boss)(request(app).put("/permissions/cell")).send({
      capability: "finance.disbursements", role: "hr_admin", level: "view",
    })
    expect(res.status).toBe(200)
    expect(fake.db.tenants[0].features.permissionMatrix["finance.disbursements"].hr_admin).toBe("view")
    expect(fake.db.audit_logs).toHaveLength(1)
    await as(TOK.boss)(request(app).put("/permissions/cell")).send({
      capability: "finance.disbursements", role: "hr_admin", level: "approve",
    })
    expect(fake.db.tenants[0].features.permissionMatrix).toBeUndefined()
  })
  it("老闆列鎖定；HR 不能動改權限這一列（也就不能把自己鎖死）；改權限不能外放給會計", async () => {
    expect((await as(TOK.boss)(request(app).put("/permissions/cell")).send({
      capability: "hr.payroll", role: "platform_admin", level: "none",
    })).status).toBe(409)
    expect((await as(TOK.hr)(request(app).put("/permissions/cell")).send({
      capability: "admin.permissions", role: "hr_admin", level: "none",
    })).body.error).toBe("boss_only")
    expect((await as(TOK.boss)(request(app).put("/permissions/cell")).send({
      capability: "admin.permissions", role: "accountant", level: "edit",
    })).status).toBe(409)
  })
})

describe("金流格子只有老闆能改；鎖定格子不能改（2026-12-28）", () => {
  const put = (t: string, capability: string, role: string, level: string) =>
    as(t)(request(app).put("/permissions/cell")).send({ capability, role, level })
  it("HR 改薪資／放款／費用／名冊／分潤／考核獎金 → 403 並說明；其他格子照樣能改", async () => {
    for (const cap of ["hr.payroll", "hr.kpi", "finance.disbursements", "finance.expenses", "finance.directory", "projects.profitShare", "admin.permissions"]) {
      const res = await put(TOK.hr, cap, "hr_admin", "view")
      expect(res.status).toBe(403)
      expect(res.body.message).toContain("老闆")
    }
    expect(fake.db.tenants[0].features.permissionMatrix).toBeUndefined()
    expect((await put(TOK.hr, "general.vehicles", "accountant", "edit")).status).toBe(200)
  })
  it("尚未開放調整的格子、那一格沒有的等級 → 409，不寫入", async () => {
    const locked = await put(TOK.boss, "hr.payroll", "accountant", "view")
    expect(locked.status).toBe(409)
    expect(locked.body.message).toContain("尚未開放調整")
    expect((await put(TOK.boss, "review.approve", "manager", "none")).status).toBe(409)
    expect((await put(TOK.boss, "hr.payroll", "hr_admin", "approve")).body.error).toBe("level_not_available")
    expect(fake.db.tenants[0].features.permissionMatrix).toBeUndefined()
  })
  it("GET 附上每列能不能改與原因", async () => {
    const row = (body: { matrix: Array<{ capability: string }> }, cap: string) => body.matrix.find((r) => r.capability === cap)
    const hr = (await as(TOK.hr)(request(app).get("/permissions"))).body
    expect(row(hr, "hr.payroll")).toMatchObject({ editable: false, cells: { accountant: { locked: true, lockReason: "尚未開放調整" } } })
    expect(row(hr, "general.vehicles")).toMatchObject({ editable: true, readOnlyReason: null })
    const boss = (await as(TOK.boss)(request(app).get("/permissions"))).body
    expect(row(boss, "hr.payroll")).toMatchObject({ editable: true, readOnlyReason: null })
  })
  it("老闆已停用 → 老闆捷徑失效", async () => {
    fake.db.employees.push({ ...emp("bbbbbbbb-0000-4000-8000-000000000005", "user-x", "employee"), status: "inactive" })
    fake.db.tenants[0].features = { approval: { fallbackApproverEmpId: "bbbbbbbb-0000-4000-8000-000000000005" } }
    expect((await as("user-x")(request(app).get("/disbursements"))).status).toBe(403)
    expect((await put("user-x", "general.vehicles", "accountant", "edit")).status).toBe(403)
    fake.db.employees[4].status = "active"
    expect((await as("user-x")(request(app).get("/disbursements"))).status).not.toBe(403)
  })
})

describe("總務行政與會計／HR 範圍（API 層）", () => {
  it("總務可發公告；會計不可", async () => {
    const body = { title: "測試公告", body: "內容" }
    const ga = await as(TOK.ga)(request(app).post("/announcements")).send(body)
    expect(ga.status).not.toBe(403)
    const acc = await as(TOK.acc)(request(app).post("/announcements")).send(body)
    expect(acc.status).toBe(403)
  })
  it("管理員（HR）預設全看放款明細；會計可以；矩陣改成看不到後 HR 才 403", async () => {
    expect((await as(TOK.hr)(request(app).get("/disbursements"))).status).not.toBe(403)
    expect((await as(TOK.acc)(request(app).get("/disbursements"))).status).not.toBe(403)
    await as(TOK.boss)(request(app).put("/permissions/cell")).send({
      capability: "finance.disbursements", role: "hr_admin", level: "none",
    })
    expect((await as(TOK.hr)(request(app).get("/disbursements"))).status).toBe(403)
  })
})
