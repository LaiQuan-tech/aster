import { appendFileSync } from "node:fs"
import { Router } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。打真正的 app.ts。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))
vi.mock("../routes/mcp.js", () => ({ mcpRouter: Router() }))
vi.mock("../services/mcp/tools.js", () => ({ createMcpServer: () => ({}), formatResult: () => "" }))

import { app } from "../app.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/**
 * 每個請求的 DB 查詢次數（2026-12 效能批次的量化）：fake-supabase 記下每次 select／寫入／rpc，
 * 同一支端點打兩次、只量第二次（schema-compat 探測是程序級永久快取，正式環境冷啟動後也是這樣）。
 * Auth（GoTrue）呼叫不在這裡：測試把 getUserFromToken 換掉了，見 auth-token-cache.test.ts。
 * ⚠️ 識別碼都是明顯的假值。
 */

const HR = "user-hr"
const STAFF = "user-staff"

function seed() {
  fake.reset()
  fake.db.tenants = [{ id: TENANT_ID, status: "active", timezone: "Asia/Taipei", name: "測試租戶", features: { approval: { fallbackApproverEmpId: "e-hr" } } }]
  fake.db.employees = [
    { id: "e-hr", tenant_id: TENANT_ID, user_id: HR, role: "platform_admin", status: "active", name: "人資", emp_no: "A001", dept_id: null, employment_type: "regular", hire_date: "2020-01-01", must_change_password: false },
    { id: "e-staff", tenant_id: TENANT_ID, user_id: STAFF, role: "employee", status: "active", name: "員工", emp_no: "A002", dept_id: null, employment_type: "regular", hire_date: "2020-01-01", must_change_password: false },
  ]
}

function counts() {
  const byTable: Record<string, number> = {}
  for (const t of fake.reads) byTable[t] = (byTable[t] ?? 0) + 1
  return { selects: fake.reads.length, writes: fake.writes.length, rpcs: fake.rpcCalls.length, employees: byTable.employees ?? 0, tenants: byTable.tenants ?? 0, rule_configs: byTable.rule_configs ?? 0 }
}

async function measure(label: string, run: () => Promise<{ status: number }>) {
  await run() // 暖身
  fake.reads.length = 0
  fake.writes.length = 0
  fake.rpcCalls.length = 0
  const res = await run()
  const c = counts()
  // 要看數字：QUERY_COUNTS_OUT=/某個/檔案 npx vitest run src/__tests__/query-counts.test.ts
  if (process.env.QUERY_COUNTS_OUT) appendFileSync(process.env.QUERY_COUNTS_OUT, `${label}\tstatus=${res.status}\t${JSON.stringify(c)}\n`)
  return { status: res.status, ...c }
}

describe("每個請求的查詢次數（fake-supabase 計數）", () => {
  beforeEach(seed)

  it("GET /me：租戶設定只讀 1 次（以前 essTabs 與老闆設定各讀 1 次）", async () => {
    const r = await measure("GET /me", () => request(app).get("/me").set("Authorization", `Bearer ${STAFF}`))
    expect(r.status).toBe(200)
    expect(r.tenants).toBe(1)
  })

  it("POST /punch（middleware 只有 requireAuth／requireTenant，不查 DB；打卡本體屬下一批）", async () => {
    const r = await measure("POST /punch", () =>
      request(app).post("/punch").set("Authorization", `Bearer ${STAFF}`).send({ type: "in", source: "web" }),
    )
    expect(r.status).toBeLessThan(500)
  })

  it("GET /dashboard/boss-summary：requireFinance＋resolveSelf＋集團總覽判斷共用 1 次員工列", async () => {
    const r = await measure("GET /dashboard/boss-summary", () => request(app).get("/dashboard/boss-summary").set("Authorization", `Bearer ${HR}`))
    expect(r.status).toBe(200)
    expect(r.employees).toBe(2) // 呼叫者 1 次（以前 3 次）＋老闆摘要自己的 1 次
    expect(r.tenants).toBe(1)
  })

  it("GET /my/attendance-sheet", async () => {
    const r = await measure("GET /my/attendance-sheet", () => request(app).get("/my/attendance-sheet?period=2026-11").set("Authorization", `Bearer ${STAFF}`))
    expect(r.status).toBe(200)
    expect(r.rule_configs).toBe(1) // 規則版本請求內只讀 1 次（以前 2 次）
  })
})
