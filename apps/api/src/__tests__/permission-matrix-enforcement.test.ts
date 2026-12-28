import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { app } from "../app.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/** 權限總覽真的擋得住（2026-12-28）：跑真的 app。名稱與 id 都是明顯的假值。 */
const ID = (n: number) => `cccccccc-0000-4000-8000-00000000000${n}`
const emp = (n: number, user: string, role: string) => ({
  id: ID(n), tenant_id: TENANT_ID, user_id: user, role, dept_id: null, status: "active", name: `測試${role}`,
})
const get = (token: string, path: string) => request(app).get(path).set("Authorization", `Bearer ${token}`)
const setMatrix = (permissionMatrix: Record<string, Record<string, string>>, extra: Record<string, unknown> = {}) => {
  fake.db.tenants = [{ id: TENANT_ID, features: { permissionMatrix, ...extra } }]
}
const advance = (n: number, employee: number) => ({
  id: `dddddddd-0000-4000-8000-00000000000${n}`, tenant_id: TENANT_ID, employee_id: ID(employee), amount: 100, status: "requested",
  request_id: null, created_at: `2026-12-0${n}T00:00:00Z`,
})

beforeEach(() => {
  fake.reset()
  fake.db.employees = [emp(1, "user-hr", "hr_admin"), emp(2, "user-acc", "accountant"), emp(3, "user-emp", "employee"), emp(4, "user-boss", "platform_admin")]
  fake.db.tenants = [{ id: TENANT_ID, status: "active", features: {} }]
  fake.db.advances = [advance(1, 1), advance(2, 3)]
  fake.db.audit_logs = []
})

describe("矩陣疊在角色守門之上", () => {
  it("沒有覆寫：HR、會計照舊，一般員工照舊被擋", async () => {
    expect((await get("user-hr", "/audit-logs")).status).not.toBe(403)
    expect((await get("user-hr", "/payroll-adjustments")).status).not.toBe(403)
    expect((await get("user-acc", "/advances/outstanding")).status).toBe(200)
    expect((await get("user-acc", "/payroll-adjustments")).status).toBe(403)
    expect((await get("user-emp", "/advances/outstanding")).status).toBe(403)
  })

  it("把某格調成看不到 → 對應端點 403 並說明原因；老闆不受影響", async () => {
    setMatrix({ "hr.payroll": { hr_admin: "none" }, "admin.audit": { hr_admin: "none" }, "finance.expenses": { accountant: "none" } })
    for (const [token, path] of [["user-hr", "/payroll-adjustments"], ["user-hr", "/audit-logs"], ["user-acc", "/advances/outstanding"]] as const) {
      const res = await get(token, path)
      expect(res.status, path).toBe(403)
      expect(res.body.message, path).toContain("權限總覽")
    }
    expect((await get("user-boss", "/payroll-adjustments")).status).not.toBe(403)
    // 沒被動到的格子不受影響。
    expect((await get("user-hr", "/advances/outstanding")).status).toBe(200)
  })

  it("只能看 → 讀得到、不能寫", async () => {
    setMatrix({ "finance.expenses": { accountant: "view" } })
    expect((await get("user-acc", "/advances/outstanding")).status).toBe(200)
    const res = await request(app).post(`/advances/${advance(2, 3).id}/pay`).set("Authorization", "Bearer user-acc").send({ payoutChannel: "cash" })
    expect(res.status).toBe(403)
    expect(fake.db.advances[1].status).toBe("requested")
  })

  it("員工自助共用的端點不會被擋：被收緊的會計仍看得到自己的，看不到別人的", async () => {
    fake.db.advances = [advance(1, 2), advance(2, 3)]
    expect((await get("user-acc", "/advances")).body.advances).toHaveLength(2)
    setMatrix({ "finance.expenses": { accountant: "none" } })
    const res = await get("user-acc", "/advances")
    expect(res.status).toBe(200)
    expect(res.body.advances.map((a: { employee_id: string }) => a.employee_id)).toEqual([ID(2)])
  })

  it("老闆本人（一般角色）不受矩陣限制；讀不到設定時不放行", async () => {
    setMatrix({ "hr.payroll": { hr_admin: "none" } }, { approval: { fallbackApproverEmpId: ID(1) } })
    expect((await get("user-hr", "/payroll-adjustments")).status).not.toBe(403)
    fake.injectError({ table: "tenants", action: "select", error: { message: "db down" } })
    expect((await get("user-hr", "/payroll-adjustments")).status).toBe(500)
  })
})
