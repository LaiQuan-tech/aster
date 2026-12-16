import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireFinance, requireHrAdmin } from "../middleware/role.js"
import { essTabGuard } from "../middleware/ess-tab-guard.js"
import { resolveSelf } from "../middleware/scope.js"
import { getRequestContext, runWithRequestContext } from "../lib/request-context.js"
import { loadGroupOverviewAccess } from "../services/financial-visibility.js"
import { loadRuleConfigFor } from "../services/payroll-inputs.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/**
 * 請求內 memo（2026-12）：呼叫者的 employees 列、租戶設定、規則版本在同一個請求內只查一次。
 * 權限判斷的語意不變：停用帳號降成 employee、查無員工列 403、不同請求一定重查（改了設定下一個請求就生效）。
 * ⚠️ 識別碼都是明顯的假值。
 */

const HR = "user-hr"
const STAFF = "user-staff"
const INACTIVE_HR = "user-inactive-hr"

function makeApp(handler: (req: Request, res: Response) => Promise<void>, guards: Array<(req: Request, res: Response, next: NextFunction) => unknown>) {
  const app = express()
  app.use(express.json())
  app.use((_req, _res, next) => runWithRequestContext({}, () => next()))
  app.use(essTabGuard)
  app.get("/probe", requireAuth, requireTenant, ...guards, async (req, res, next) => {
    try {
      await handler(req, res)
    } catch (err) {
      next(err)
    }
  })
  return app
}

const employeeReads = () => fake.reads.filter((t) => t === "employees").length

beforeEach(() => {
  fake.reset()
  fake.db.tenants = [{ id: TENANT_ID, features: { approval: { fallbackApproverEmpId: "e-hr" } } }]
  fake.db.employees = [
    { id: "e-hr", tenant_id: TENANT_ID, user_id: HR, role: "platform_admin", status: "active", dept_id: null, employment_type: "regular" },
    { id: "e-staff", tenant_id: TENANT_ID, user_id: STAFF, role: "employee", status: "active", dept_id: "d1", employment_type: "regular" },
    { id: "e-off", tenant_id: TENANT_ID, user_id: INACTIVE_HR, role: "hr_admin", status: "inactive", dept_id: null, employment_type: "regular" },
  ]
})

describe("requireRole＋resolveSelf：同一個請求只查一次呼叫者", () => {
  it("requireFinance → resolveSelf → loadGroupOverviewAccess（以前 3 次）→ employees 只讀 1 次", async () => {
    const app = makeApp(async (req, res) => {
      const self = await resolveSelf(res.locals.tenantId, req.auth!.userId)
      const again = await resolveSelf(res.locals.tenantId, req.auth!.userId)
      const overview = await loadGroupOverviewAccess(res.locals.tenantId, req.auth!.userId)
      res.json({ self, same: JSON.stringify(self) === JSON.stringify(again), overview, actor: getRequestContext()?.actorEmpId })
    }, [requireFinance])
    const res = await request(app).get("/probe").set("Authorization", `Bearer ${HR}`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ self: { id: "e-hr", role: "platform_admin", deptId: null, active: true }, same: true, overview: true, actor: "e-hr" })
    expect(employeeReads()).toBe(1)
  })

  it("不同請求各查一次（不跨請求快取：改角色下一個請求立即生效）", async () => {
    const app = makeApp(async (req, res) => {
      res.json(await resolveSelf(res.locals.tenantId, req.auth!.userId))
    }, [requireHrAdmin])
    expect((await request(app).get("/probe").set("Authorization", `Bearer ${HR}`)).status).toBe(200)
    fake.db.employees[0]!.role = "employee"
    expect((await request(app).get("/probe").set("Authorization", `Bearer ${HR}`)).status).toBe(403)
    expect(employeeReads()).toBe(2)
  })

  it("語意不變：停用的 HR 降成 employee → requireHrAdmin 403；一般員工 403；查無員工列 403", async () => {
    const app = makeApp(async (_req, res) => {
      res.json({ ok: true })
    }, [requireHrAdmin])
    expect((await request(app).get("/probe").set("Authorization", `Bearer ${INACTIVE_HR}`)).status).toBe(403)
    expect((await request(app).get("/probe").set("Authorization", `Bearer ${STAFF}`)).status).toBe(403)
    expect((await request(app).get("/probe").set("Authorization", `Bearer user-nobody`)).status).toBe(403)
  })

  it("停用帳號經 resolveSelf：role=employee、active=false，並標記本請求的非在職呼叫者", async () => {
    const app = makeApp(async (req, res) => {
      const self = await resolveSelf(res.locals.tenantId, req.auth!.userId)
      res.json({ self, inactive: getRequestContext()?.inactiveActorEmpIds ?? [] })
    }, [])
    const res = await request(app).get("/probe").set("Authorization", `Bearer ${INACTIVE_HR}`)
    expect(res.body).toEqual({ self: { id: "e-off", role: "employee", deptId: null, active: false }, inactive: ["e-off"] })
  })

  it("查詢錯誤：requireRole 403；錯誤不留在 memo（同一請求再呼叫會重查）", async () => {
    fake.injectError({ table: "employees", action: "select", error: { message: "boom" } })
    const app = makeApp(async (_req, res) => {
      res.json({ ok: true })
    }, [requireHrAdmin])
    expect((await request(app).get("/probe").set("Authorization", `Bearer ${HR}`)).status).toBe(403)

    fake.injectError({ table: "employees", action: "select", error: { message: "boom" } })
    const app2 = makeApp(async (req, res) => {
      let first = "ok"
      try {
        await resolveSelf(res.locals.tenantId, req.auth!.userId)
      } catch (err) {
        first = (err as Error).message
      }
      const second = await resolveSelf(res.locals.tenantId, req.auth!.userId)
      res.json({ first, second: second?.id })
    }, [])
    const res = await request(app2).get("/probe").set("Authorization", `Bearer ${HR}`)
    expect(res.body).toEqual({ first: "resolveSelf: boom", second: "e-hr" })
  })

  it("ESS 分頁守門與 requireRole 共用同一次查詢（守門的路由也只讀 1 次）", async () => {
    const app = express()
    app.use((_req, _res, next) => runWithRequestContext({}, () => next()))
    app.use(essTabGuard)
    app.get("/leave-balances", requireAuth, requireTenant, requireHrAdmin, async (req, res) => {
      res.json(await resolveSelf(res.locals.tenantId, req.auth!.userId))
    })
    const res = await request(app).get("/leave-balances").set("Authorization", `Bearer ${HR}`)
    expect(res.status).toBe(200)
    expect(employeeReads()).toBe(1)
  })

  it("沒有請求情境（cron／直接呼叫）→ 不 memo，每次都查（行為與以前相同）", async () => {
    await resolveSelf(TENANT_ID, HR)
    await resolveSelf(TENANT_ID, HR)
    expect(employeeReads()).toBe(2)
  })
})

describe("tenants.features／rule_configs：同一請求只查一次、輸出相同", () => {
  it("readTenantFeatures：請求內只讀 1 次、回深複本（改了不影響下一個呼叫端）；跨請求重讀", async () => {
    const app = makeApp(async (_req, res) => {
      const a = await readTenantFeatures(TENANT_ID)
      ;(a.data!.features as Record<string, unknown>).approval = "mutated"
      const b = await readTenantFeatures(TENANT_ID)
      res.json({ a: a.data, b: b.data })
    }, [])
    const res = await request(app).get("/probe").set("Authorization", `Bearer ${HR}`)
    expect(res.body.b).toEqual({ features: { approval: { fallbackApproverEmpId: "e-hr" } } })
    expect(fake.reads.filter((t) => t === "tenants")).toHaveLength(1)
    fake.db.tenants[0]!.features = { approval: null }
    const res2 = await request(app).get("/probe").set("Authorization", `Bearer ${HR}`)
    expect(res2.body.b).toEqual({ features: { approval: null } })
  })

  it("loadRuleConfigFor：不同月份在同一請求共用一次讀取；結果與沒有 memo 時完全相同", async () => {
    fake.db.rule_configs = [
      { id: "r1", tenant_id: TENANT_ID, version: 1, effective_from: "2026-01-01", config: { workHours: { dailyNormal: 8 } } },
      { id: "r2", tenant_id: TENANT_ID, version: 2, effective_from: "2026-07-01", config: null },
    ]
    const direct = [await loadRuleConfigFor(TENANT_ID, "2026-03"), await loadRuleConfigFor(TENANT_ID, "2026-08"), await loadRuleConfigFor(TENANT_ID, "2025-12")]
    fake.reads.length = 0
    const app = makeApp(async (_req, res) => {
      res.json([await loadRuleConfigFor(TENANT_ID, "2026-03"), await loadRuleConfigFor(TENANT_ID, "2026-08"), await loadRuleConfigFor(TENANT_ID, "2025-12")])
    }, [])
    const res = await request(app).get("/probe").set("Authorization", `Bearer ${HR}`)
    expect(res.body).toEqual(JSON.parse(JSON.stringify(direct)))
    expect(fake.reads.filter((t) => t === "rule_configs")).toHaveLength(1)
  })
})
