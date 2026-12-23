import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { employeesRouter } from "../routes/employees.js"
import { meRouter } from "../routes/me.js"
import { canGrantGroupFinancials, canSeeGroupFinancials, canSeeGroupOverview, loadGroupFinancialsAccess } from "../services/financial-visibility.js"
import { normalizeEmployeeFeatures } from "../services/employee-features.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/**
 * 集團財務可見性（2026-10-26 業主：老闆與一般 HR 分開；services/financial-visibility.ts）。
 * 看得到：老闆（fallbackApproverEmpId）、platform_admin、features.seeGroupFinancials=true 的 hr_admin。
 * 授權旗標只有老闆／platform_admin 能改。⚠️ 識別碼、名稱都是明顯的假值。
 */

const app = express()
app.use(express.json())
app.use(employeesRouter)
app.use(meRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const emp = (n: number) => `bbbbbbbb-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`
const E = { boss: emp(1), hr: emp(2), grantedHr: emp(3), platform: emp(4), accountant: emp(5), staff: emp(6), flaggedStaff: emp(7) }
const T = { boss: "boss-user", hr: "hr-user", grantedHr: "granted-hr-user", platform: "platform-user", accountant: "accountant-user", staff: "staff-user", flaggedStaff: "flagged-staff-user" }
const as = (token: string) => (req: request.Test) => req.set("Authorization", `Bearer ${token}`)

function row(id: string, userId: string, role: string, features: Record<string, unknown> = {}) {
  return { id, tenant_id: TENANT_ID, user_id: userId, name: "測試人員", role, dept_id: null, emp_no: null, status: "active", employment_type: "regular", must_change_password: false, features, default_shift_id: null }
}

function seed(bossId: string | null = E.boss.toUpperCase()) {
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: bossId ? { approval: { fallbackApproverEmpId: bossId } } : {} }]
  fake.db.employees = [
    row(E.boss, T.boss, "hr_admin"),
    row(E.hr, T.hr, "hr_admin", { wfhPunch: true }),
    row(E.grantedHr, T.grantedHr, "hr_admin", { seeGroupFinancials: true }),
    row(E.platform, T.platform, "platform_admin"),
    row(E.accountant, T.accountant, "accountant", { seeGroupFinancials: true }),
    row(E.staff, T.staff, "employee"),
    row(E.flaggedStaff, T.flaggedStaff, "employee", { seeGroupFinancials: true }),
  ]
  fake.db.departments = []
  fake.db.companies = []
}

const empUpdates = () => fake.writes.filter((w) => w.table === "employees" && w.action === "update")

beforeEach(() => {
  fake.reset()
  seed()
})

describe("canSeeGroupFinancials／canGrantGroupFinancials — 純函式", () => {
  it("老闆（大小寫不拘、不論角色）、platform_admin、授權 HR 看得到；未授權 HR、會計、一般員工看不到", () => {
    const boss = "AAAA-1"
    expect(canSeeGroupFinancials({ id: "aaaa-1", role: "employee" }, boss, null)).toBe(true)
    expect(canSeeGroupFinancials({ id: "x", role: "platform_admin" }, null, null)).toBe(true)
    expect(canSeeGroupFinancials({ id: "x", role: "hr_admin" }, boss, { seeGroupFinancials: true })).toBe(true)
    expect(canSeeGroupFinancials({ id: "x", role: "hr_admin" }, boss, { seeGroupFinancials: false })).toBe(false)
    expect(canSeeGroupFinancials({ id: "x", role: "hr_admin" }, null, null)).toBe(false)
    // 旗標只對 hr_admin 有效
    expect(canSeeGroupFinancials({ id: "x", role: "accountant" }, boss, { seeGroupFinancials: true })).toBe(false)
    expect(canSeeGroupFinancials({ id: "x", role: "employee" }, boss, { seeGroupFinancials: true })).toBe(false)
  })

  it("只有老闆與 platform_admin 能授權", () => {
    expect(canGrantGroupFinancials({ id: "aaaa-1", role: "employee" }, "AAAA-1")).toBe(true)
    expect(canGrantGroupFinancials({ id: "x", role: "platform_admin" }, null)).toBe(true)
    expect(canGrantGroupFinancials({ id: "x", role: "hr_admin" }, "AAAA-1")).toBe(false)
    expect(canGrantGroupFinancials({ id: "x", role: "hr_admin" }, null)).toBe(false)
  })

  it("normalize：seeGroupFinancials 只認 true", () => {
    expect(normalizeEmployeeFeatures({ seeGroupFinancials: true }).seeGroupFinancials).toBe(true)
    expect(normalizeEmployeeFeatures({ seeGroupFinancials: "true" }).seeGroupFinancials).toBe(false)
    expect(normalizeEmployeeFeatures(null).seeGroupFinancials).toBe(false)
  })

  it("loadGroupFinancialsAccess 讀老闆與本人旗標", async () => {
    expect(await loadGroupFinancialsAccess(TENANT_ID, { id: E.boss, role: "hr_admin" })).toMatchObject({ canSee: true, canGrant: true })
    expect(await loadGroupFinancialsAccess(TENANT_ID, { id: E.hr, role: "hr_admin" })).toMatchObject({ canSee: false, canGrant: false })
    expect(await loadGroupFinancialsAccess(TENANT_ID, { id: E.grantedHr, role: "hr_admin" })).toMatchObject({ canSee: true, canGrant: false })
    expect(await loadGroupFinancialsAccess(TENANT_ID, { id: E.platform, role: "platform_admin" })).toMatchObject({ canSee: true, canGrant: true })
    expect(await loadGroupFinancialsAccess(TENANT_ID, { id: E.accountant, role: "accountant" })).toMatchObject({ canSee: false, canGrant: false })
  })
})

describe("GET /me — canSeeGroupFinancials／canGrantGroupFinancials", () => {
  const me = async (token: string) => (await as(token)(request(app).get("/me"))).body
  it("各角色", async () => {
    expect(await me(T.boss)).toMatchObject({ canSeeGroupFinancials: true, canGrantGroupFinancials: true })
    expect(await me(T.platform)).toMatchObject({ canSeeGroupFinancials: true, canGrantGroupFinancials: true })
    expect(await me(T.grantedHr)).toMatchObject({ canSeeGroupFinancials: true, canGrantGroupFinancials: false })
    expect(await me(T.hr)).toMatchObject({ canSeeGroupFinancials: false, canGrantGroupFinancials: false })
    expect(await me(T.accountant)).toMatchObject({ canSeeGroupFinancials: false, canGrantGroupFinancials: false })
    expect(await me(T.flaggedStaff)).toMatchObject({ canSeeGroupFinancials: false, canGrantGroupFinancials: false })
  })
  it("查老闆設定失敗：不 500，兩個旗標降級為 false", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      for (let i = 0; i < 10; i++) fake.injectError({ table: "tenants", action: "select", error: { code: "XX000", message: "boom" } })
      const res = await as(T.platform)(request(app).get("/me"))
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ canSeeGroupFinancials: false, canGrantGroupFinancials: false })
    } finally {
      warn.mockRestore()
    }
  })

  it("沒設老闆：只有 platform_admin 與授權 HR", async () => {
    seed(null)
    expect(await me(T.boss)).toMatchObject({ canSeeGroupFinancials: false, canGrantGroupFinancials: false })
    expect(await me(T.grantedHr)).toMatchObject({ canSeeGroupFinancials: true })
    expect(await me(T.platform)).toMatchObject({ canSeeGroupFinancials: true, canGrantGroupFinancials: true })
  })
})

describe("集團總覽可見性（2026-10-27：只有在職 platform_admin）", () => {
  it("canSeeGroupOverview 純函式：只認 role=platform_admin（精確）＋status=active", () => {
    expect(canSeeGroupOverview({ role: "platform_admin", status: "active" })).toBe(true)
    expect(canSeeGroupOverview({ role: "platform_admin", status: "inactive" })).toBe(false)
    expect(canSeeGroupOverview({ role: "platform_admin", status: null })).toBe(false)
    expect(canSeeGroupOverview({ role: "Platform_Admin", status: "active" })).toBe(false)
    expect(canSeeGroupOverview({ role: "hr_admin", status: "active" })).toBe(false)
    expect(canSeeGroupOverview(null)).toBe(false)
  })

  it("GET /me canSeeGroupOverview：platform_admin true；老闆、授權 HR、會計、離職 platform_admin false（canSeeGroupFinancials 照舊）", async () => {
    fake.db.employees!.push(row(emp(8), "inactive-platform-user", "platform_admin"))
    fake.db.employees = fake.db.employees!.map((e) => (e.user_id === "inactive-platform-user" ? { ...e, status: "inactive" } : e))
    const me = async (token: string) => (await as(token)(request(app).get("/me"))).body
    expect(await me(T.platform)).toMatchObject({ canSeeGroupOverview: true, canSeeGroupFinancials: true })
    expect(await me(T.boss)).toMatchObject({ canSeeGroupOverview: false, canSeeGroupFinancials: true })
    expect(await me(T.grantedHr)).toMatchObject({ canSeeGroupOverview: false, canSeeGroupFinancials: true })
    expect(await me(T.accountant)).toMatchObject({ canSeeGroupOverview: false })
    expect(await me("inactive-platform-user")).toMatchObject({ canSeeGroupOverview: false })
  })
})

describe("PATCH /employees/:id — features.seeGroupFinancials 只有老闆／platform_admin 能改", () => {
  const patch = (token: string, id: string, body: object) => as(token)(request(app).patch(`/employees/${id}`)).send(body)

  it("老闆授權 HR → 200，合併寫入、保留其他鍵", async () => {
    const res = await patch(T.boss, E.hr, { features: { seeGroupFinancials: true } })
    expect(res.status).toBe(200)
    expect(empUpdates()[0]?.payload).toEqual({ features: { wfhPunch: true, seeGroupFinancials: true } })
  })

  it("platform_admin 取消授權 → 200", async () => {
    const res = await patch(T.platform, E.grantedHr, { features: { seeGroupFinancials: false } })
    expect(res.status).toBe(200)
    expect(empUpdates()[0]?.payload).toEqual({ features: { seeGroupFinancials: false } })
  })

  it("一般 HR 授權別人／自己、已授權 HR 再授權別人 → 403 group_financials_grant_forbidden，不寫入", async () => {
    for (const [token, id] of [[T.hr, E.grantedHr], [T.hr, E.hr], [T.grantedHr, E.hr]] as const) {
      const res = await patch(token, id, { features: { seeGroupFinancials: true } })
      expect(res.status).toBe(403)
      expect(res.body.error).toBe("group_financials_grant_forbidden")
    }
    expect(empUpdates()).toHaveLength(0)
  })

  it("HR 改其他 features 鍵照舊 → 200", async () => {
    const res = await patch(T.hr, E.staff, { features: { wfhPunch: true } })
    expect(res.status).toBe(200)
  })

  it("沒設老闆：HR 也不能改 → 403", async () => {
    seed(null)
    const res = await patch(T.boss, E.hr, { features: { seeGroupFinancials: true } })
    expect(res.status).toBe(403)
  })

  it("型別錯 → 400", async () => {
    const res = await patch(T.boss, E.hr, { features: { seeGroupFinancials: "yes" } })
    expect(res.status).toBe(400)
  })
})

describe("PATCH /employees/:id — features.employerPaysInsurance（2026-12-11 驗收：等於加薪）", () => {
  const patch = (token: string, id: string, body: object) => as(token)(request(app).patch(`/employees/${id}`)).send(body)
  const body = (v: boolean) => ({ features: { employerPaysInsurance: v } })

  it("老闆／platform_admin 改別人 → 200", async () => {
    expect((await patch(T.boss, E.staff, body(true))).status).toBe(200)
    expect((await patch(T.platform, E.staff, body(false))).status).toBe(200)
  })

  it("HR（含已授權看集團財務的 HR）改別人或自己 → 403，不寫入", async () => {
    for (const [token, id] of [[T.hr, E.staff], [T.hr, E.hr], [T.grantedHr, E.grantedHr]] as const) {
      const res = await patch(token, id, body(true))
      expect(res.status).toBe(403)
      expect(res.body.error).toBe("employer_pays_insurance_forbidden")
    }
    expect((await patch(T.accountant, E.staff, body(true))).status).toBe(403)
    expect(empUpdates()).toHaveLength(0)
  })

  it("老闆／platform_admin 改自己 → 403 employer_pays_insurance_self_forbidden，不寫入", async () => {
    for (const [token, id] of [[T.boss, E.boss], [T.platform, E.platform]] as const) {
      const res = await patch(token, id, body(true))
      expect(res.status).toBe(403)
      expect(res.body.error).toBe("employer_pays_insurance_self_forbidden")
    }
    expect(empUpdates()).toHaveLength(0)
  })
})

describe("PATCH /employees/:id — features.employmentInsuranceExempt（2026-12-24：不適用就業保險，會改變實領）", () => {
  const patch = (token: string, id: string) => as(token)(request(app).patch(`/employees/${id}`)).send({ features: { employmentInsuranceExempt: true } })
  it("老闆改別人 → 200；HR／會計 → 403；老闆改自己 → 403", async () => {
    for (const [token, id] of [[T.hr, E.staff], [T.accountant, E.staff], [T.boss, E.boss]] as const) expect((await patch(token, id)).status).toBe(403)
    expect(empUpdates()).toHaveLength(0)
    expect((await patch(T.boss, E.staff)).status).toBe(200)
  })
})

describe("PATCH /employees/:id — 凌晨加班／加班門檻／不計夜間加給：HR 可以改別人、不能改自己（2026-12-11 驗收）", () => {
  const patch = (token: string, id: string, body: object) => as(token)(request(app).patch(`/employees/${id}`)).send(body)
  it("HR 改別人 → 200", async () => {
    expect((await patch(T.hr, E.staff, { features: { earlyMorningDouble: true } })).status).toBe(200)
    expect((await patch(T.hr, E.staff, { features: { overtimeMinimumMinutes: 60 } })).status).toBe(200)
    expect((await patch(T.hr, E.staff, { features: { noNightPremium: true } })).status).toBe(200)
  })
  it("改自己（HR、老闆、platform_admin）→ 403 pay_feature_self_forbidden，不寫入", async () => {
    for (const [token, id] of [[T.hr, E.hr], [T.boss, E.boss], [T.platform, E.platform]] as const) {
      for (const features of [{ earlyMorningDouble: true }, { overtimeMinimumMinutes: 60 }, { noNightPremium: true }]) {
        const res = await patch(token, id, { features })
        expect(res.status).toBe(403)
        expect(res.body.error).toBe("pay_feature_self_forbidden")
      }
    }
    expect(empUpdates()).toHaveLength(0)
  })
  it("改自己的其他鍵（wfhPunch）照舊 → 200", async () => {
    expect((await patch(T.hr, E.hr, { features: { wfhPunch: false } })).status).toBe(200)
  })
})

describe("GET /employees — 非 HR 角色看不到薪資條件類開關", () => {
  it("會計的回應 features 沒有 employerPaysInsurance／earlyMorningDouble／overtimeMinimumMinutes／noNightPremium；HR 看得到", async () => {
    fake.db.employees = fake.db.employees!.map((e) =>
      e.id === E.staff ? { ...e, features: { employerPaysInsurance: true, earlyMorningDouble: true, overtimeMinimumMinutes: 60, noNightPremium: true, wfhPunch: true } } : e,
    )
    const acc = await as(T.accountant)(request(app).get("/employees"))
    expect(acc.status).toBe(200)
    const accRow = (acc.body.employees as Array<{ id: string; features: Record<string, unknown> }>).find((r) => r.id === E.staff)!
    for (const k of ["employerPaysInsurance", "earlyMorningDouble", "overtimeMinimumMinutes", "noNightPremium"]) expect(accRow.features).not.toHaveProperty(k)
    expect(accRow.features.wfhPunch).toBe(true)
    const hr = await as(T.hr)(request(app).get("/employees"))
    const hrRow = (hr.body.employees as Array<{ id: string; features: Record<string, unknown> }>).find((r) => r.id === E.staff)!
    expect(hrRow.features).toMatchObject({ employerPaysInsurance: true, earlyMorningDouble: true, overtimeMinimumMinutes: 60, noNightPremium: true })
  })
})
