import { createHash } from "node:crypto"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { app } from "../app.js"
import { runProjectTaskReminders } from "../services/project-task-reminders.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/** 專案任務的範圍與公開連結（2026-12-28）。名稱與 id 都是明顯的假值。 */
const E = (n: number) => `eeeeeeee-0000-4000-8000-00000000000${n}`
const P = (n: number) => `aaaaaaaa-1111-4000-8000-00000000000${n}`
const T = (n: number) => `ffffffff-0000-4000-8000-00000000000${n}`
const HR = 1, ACC = 2, MEMBER = 3, OUTSIDER = 4, ASSIGNEE = 5, LEFT = 6
const emp = (n: number, role: string, status = "active", tenant = TENANT_ID) => ({ id: E(n), tenant_id: tenant, user_id: `u${n}`, role, dept_id: null, status, name: `測試${n}` })
const project = (n: number, extra: Record<string, unknown> = {}) => ({
  id: P(n), tenant_id: TENANT_ID, name: `測試專案${n}`, dept_id: null, lead_emp_id: null, archived_at: null, deleted_at: null, replaced_by_project_id: null, client_id: null, code: null, ...extra,
})
const task = (n: number, extra: Record<string, unknown> = {}) => ({
  id: T(n), tenant_id: TENANT_ID, project_id: P(1), parent_id: null, title: `任務${n}`, assignee_emp_id: null, due_on: null, status: "todo",
  is_milestone: false, client_visible: false, client_confirmed_at: null, client_confirmed_name: null, waiting_since: null, completed_at: null,
  sort_order: n, created_at: "2026-12-01T00:00:00Z", deleted_at: null, ...extra,
})
const TOKEN = "fake-client-token"
const call = (method: "get" | "post" | "patch" | "delete", path: string, who?: number, body?: object) => {
  const r = request(app)[method](path)
  if (who) r.set("Authorization", `Bearer u${who}`)
  return body ? r.send(body) : r
}

beforeEach(() => {
  fake.reset()
  fake.db.tenants = [{ id: TENANT_ID, status: "active", features: {} }]
  fake.db.employees = [emp(HR, "hr_admin"), emp(ACC, "accountant"), emp(MEMBER, "manager"), emp(OUTSIDER, "manager"), emp(ASSIGNEE, "employee"), emp(LEFT, "employee", "inactive")]
  fake.db.projects = [project(1), project(2)]
  fake.db.project_members = [{ id: "m1", tenant_id: TENANT_ID, project_id: P(1), employee_id: E(MEMBER), role_in_project: "member" }]
  fake.db.project_tasks = [
    task(1), task(2, { assignee_emp_id: E(ASSIGNEE) }), task(3, { is_milestone: true, client_visible: true }),
    task(4, { client_visible: true, parent_id: T(1) }), task(5, { project_id: P(2) }),
  ]
  fake.db.project_task_comments = []
  fake.db.project_templates = []
  fake.db.project_client_links = [{ id: "l1", tenant_id: TENANT_ID, project_id: P(1), token_hash: createHash("sha256").update(TOKEN).digest("hex"), expires_at: null, revoked_at: null }]
  fake.db.project_billings = [{ id: "b1", tenant_id: TENANT_ID, project_id: P(1), installment_no: 1, planned_on: "2027-03-31", note: null, billed_on: null, received_on: null, deleted_at: null, kind: "installment", billed_amount: 1000 }]
  fake.db.project_contracts = []
  fake.db.contracts = []
  fake.db.notifications = []
  fake.db.audit_logs = []
})

describe("範圍：不是成員一律 404", () => {
  it("讀取與每一支寫入，非成員 404、什麼都沒寫；成員、HR、會計、被指派人看得到", async () => {
    for (const [method, path, body] of [
      ["get", "/tasks"], ["post", "/tasks", { title: "x" }], ["patch", `/tasks/${T(1)}`, { title: "x" }], ["delete", `/tasks/${T(1)}`],
      ["post", "/task-comments", { body: "x" }], ["post", "/tasks/apply-template", { templateId: T(1), startOn: "2027-01-01" }],
      ["post", "/client-link", {}], ["delete", "/client-link/l1"], ["post", "/close-check", {}],
    ] as const) {
      expect((await call(method, `/projects/${P(1)}${path}`, OUTSIDER, body)).status, `${method} ${path}`).toBe(404)
      expect((await call(method, `/projects/${P(9)}${path}`, HR, body)).status, `不存在 ${method} ${path}`).toBe(404)
    }
    expect(fake.writes).toHaveLength(0)
    for (const who of [HR, ACC, MEMBER, ASSIGNEE]) expect((await call("get", `/projects/${P(1)}/tasks`, who)).status, String(who)).toBe(200)
  })

  it("已刪除的專案 404；留言查詢失敗回錯，不假裝沒有留言", async () => {
    fake.injectError({ table: "project_task_comments", action: "select", error: { message: "boom" } })
    expect((await call("get", `/projects/${P(1)}/tasks`, HR)).status).toBe(500)
    fake.db.projects[0].deleted_at = "2026-12-01"
    expect((await call("post", `/projects/${P(1)}/tasks`, HR, { title: "x" })).status).toBe(404)
  })
})

describe("修改任務", () => {
  it("被指派人沒有編輯權：只能改狀態", async () => {
    const path = `/projects/${P(1)}/tasks/${T(2)}`
    const ok = await call("patch", path, ASSIGNEE, { status: "done" })
    expect(ok.status).toBe(200)
    expect(ok.body.task.completed_at).toBeTruthy()
    const denied = await call("patch", path, ASSIGNEE, { status: "todo", dueOn: "2027-01-01" })
    expect(denied.status).toBe(403)
    expect(denied.body.error).toBe("status_only")
    expect((await call("patch", `/projects/${P(1)}/tasks/${T(1)}`, ASSIGNEE, { status: "done" })).status).toBe(403)
  })

  it("用別的專案的網址改不到這個任務；已刪除的回 404 不是 500", async () => {
    expect((await call("patch", `/projects/${P(1)}/tasks/${T(5)}`, HR, { title: "x" })).status).toBe(404)
    fake.db.project_tasks[0].deleted_at = "2026-12-01"
    expect((await call("patch", `/projects/${P(1)}/tasks/${T(1)}`, HR, { title: "x" })).status).toBe(404)
    expect((await call("delete", `/projects/${P(1)}/tasks/${T(1)}`, HR)).status).toBe(404)
  })

  it("上層任務要同專案且不能繞圈；負責人要是本公司在職同仁；留言的任務要同專案", async () => {
    const patch = (body: object) => call("patch", `/projects/${P(1)}/tasks/${T(1)}`, MEMBER, body)
    expect((await patch({ parentId: T(5) })).body.error).toBe("invalid_parent")
    expect((await patch({ parentId: T(1) })).body.error).toBe("invalid_parent")
    expect((await patch({ parentId: T(4) })).body.error).toBe("invalid_parent") // T4 在 T1 底下
    expect((await patch({ assigneeEmpId: E(LEFT) })).body.error).toBe("invalid_assignee")
    expect((await patch({ assigneeEmpId: E(9) })).body.error).toBe("invalid_assignee")
    expect((await patch({ parentId: T(2), assigneeEmpId: E(MEMBER) })).status).toBe(200)
    expect((await call("post", `/projects/${P(1)}/task-comments`, MEMBER, { body: "x", taskId: T(5) })).status).toBe(404)
  })
})

describe("公開進度連結", () => {
  const confirm = (t: string, prefix = "") => call("post", `${prefix}/public/project-progress/${TOKEN}/confirm/${t}`, undefined, { name: "測試客戶" })

  it("確認里程碑：任務完成、通知會計與老闆，請款資料完全不動；重複確認不重發", async () => {
    fake.db.employees.push(emp(7, "platform_admin"))
    const before = JSON.stringify(fake.db.project_billings)
    expect((await confirm(T(3))).body).toEqual({ confirmed: true })
    expect((await confirm(T(3), "/api")).body).toEqual({ confirmed: true, already: true })
    expect(JSON.stringify(fake.db.project_billings)).toBe(before)
    expect(fake.db.project_tasks[2]).toMatchObject({ status: "done", client_confirmed_name: "測試客戶" })
    expect(fake.db.notifications.map((n) => [String(n.employee_id), String(n.type)]).sort()).toEqual([
      [E(ACC), "project_milestone_confirmed"], [E(7), "project_milestone_confirmed"],
    ])
  })

  it("不是里程碑、內部任務、別的專案、已刪除 → 404；已完成 → 409", async () => {
    for (const t of [T(4), T(1), T(5), "not-a-uuid"]) expect((await confirm(t)).status, t).toBe(404)
    fake.db.project_tasks[2].status = "done"
    expect((await confirm(T(3))).status).toBe(409)
    fake.db.project_tasks[2] = { ...fake.db.project_tasks[2], status: "todo", deleted_at: "2026-12-01" }
    expect((await confirm(T(3))).status).toBe(404)
    expect(fake.db.notifications).toHaveLength(0)
  })

  it("更新失敗回錯，不假裝確認成功", async () => {
    fake.injectError({ table: "project_tasks", action: "update", error: { message: "boom" } })
    expect((await confirm(T(3))).status).toBe(500)
    expect(fake.db.notifications).toHaveLength(0)
  })

  it("專案封存、刪除、連結撤銷或過期 → GET 與確認都 404", async () => {
    const both = async () => [(await call("get", `/public/project-progress/${TOKEN}`)).status, (await confirm(T(3))).status]
    fake.db.projects[0].archived_at = "2026-12-01"
    expect(await both()).toEqual([404, 404])
    fake.db.projects[0] = project(1, { deleted_at: "2026-12-01" })
    expect(await both()).toEqual([404, 404])
    fake.db.projects[0] = project(1)
    fake.db.project_client_links[0].expires_at = "2020-01-01T00:00:00Z"
    expect(await both()).toEqual([404, 404])
    fake.db.project_client_links[0] = { ...fake.db.project_client_links[0], expires_at: null, revoked_at: "2026-12-01" }
    expect(await both()).toEqual([404, 404])
  })

  it("GET 不外洩內部留言、內部任務 id、金額與同仁資料", async () => {
    const c = (id: string, task_id: string | null, client_visible: boolean) => ({ id, tenant_id: TENANT_ID, project_id: P(1), task_id, body: id, author_emp_id: E(HR), attachment_name: null, attachment_path: "secret/path", client_visible, created_at: "2026-12-01", deleted_at: null })
    fake.db.project_task_comments = [c("ok", T(3), true), c("internal", T(3), false), c("on-internal-task", T(1), true)]
    const res = await call("get", `/api/public/project-progress/${TOKEN}`)
    expect(res.status).toBe(200)
    expect(res.body.project).toEqual({ name: "測試專案1" })
    expect(res.body.tasks.map((t: { id: string }) => t.id)).toEqual([T(3), T(4)])
    expect(res.body.comments.map((x: { id: string }) => x.id)).toEqual(["ok"])
    const text = JSON.stringify(res.body)
    for (const leak of [T(1), E(HR), "secret/path", "2027-03-31", "1000", "internal"]) expect(text).not.toContain(leak)
  })
})

describe("結案檢查與到期提醒", () => {
  it("公會代墊不算、部分入帳仍算未收；查詢失敗回錯", async () => {
    const b = (id: string, extra: object) => ({ ...fake.db.project_billings[0], id, planned_on: null, ...extra })
    fake.db.project_tasks = []
    fake.db.project_billings = [
      b("b1", { billed_on: "2026-11-01", received_on: "2026-11-20", received_amount: 1000 }),
      b("b2", { installment_no: 2, billed_on: "2026-11-01", received_on: "2026-11-20", received_amount: 400 }),
      b("b3", { installment_no: 3, kind: "guild_advance" }),
    ]
    const res = await call("post", `/projects/${P(1)}/close-check`, HR, {})
    expect(res.body).toMatchObject({ ready: false, openTasks: 0, unbilled: 0, unreceived: 1 })
    fake.injectError({ table: "project_billings", action: "select", error: { message: "boom" } })
    expect((await call("post", `/projects/${P(1)}/close-check`, HR, {})).status).toBe(500)
  })

  it("停用的負責人、封存或刪除的專案不提醒；同一天只發一次", async () => {
    const due = { due_on: "2026-01-01" }
    fake.db.projects.push(project(3, { archived_at: "2026-12-01" }))
    fake.db.project_tasks = [
      task(1, { ...due, assignee_emp_id: E(ASSIGNEE) }), task(2, { ...due, assignee_emp_id: E(LEFT) }),
      task(3, { ...due, assignee_emp_id: E(ASSIGNEE), project_id: P(3) }),
    ]
    expect(await runProjectTaskReminders(TENANT_ID)).toMatchObject({ scanned: 3, hits: 1, queued: 1 })
    fake.db.notifications[0].created_at = new Date().toISOString()
    expect(await runProjectTaskReminders(TENANT_ID)).toMatchObject({ queued: 0 })
  })
})
