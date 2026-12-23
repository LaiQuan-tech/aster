import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import express from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/** 月備份納入廠商額外收款帳號（0127）：有表就備、沒表就略過、讀取權限與 vendors 相同。假資料、Storage 用記憶體版。 */
const store = vi.hoisted(() => new Map<string, Buffer>())
/** 這些表的 HEAD 查詢照真實 supabase-js 的行為回「沒有錯誤、count null」（404 沒有本文）。 */
const headless = vi.hoisted(() => new Set<string>())
vi.mock("../lib/supabase.js", async () => {
  const mod = (await import("./helpers/fake-supabase.js")).fakeSupabaseModule()
  const bucket = {
    upload: async (path: string, body: Buffer | string) => {
      store.set(path, Buffer.from(body as Buffer))
      return { data: { path }, error: null }
    },
    download: async (path: string) => {
      const b = store.get(path)
      return b ? { data: new Blob([new Uint8Array(b)]), error: null } : { data: null, error: { message: "not found" } }
    },
    list: async (prefix: string) => {
      const names = new Map<string, Buffer | null>()
      for (const [path, body] of store) {
        if (!path.startsWith(`${prefix}/`)) continue
        const rest = path.slice(prefix.length + 1)
        names.set(rest.split("/")[0]!, rest.includes("/") ? null : body)
      }
      return { data: [...names].map(([name, b]) => ({ name, id: b ? name : null, metadata: b ? { size: b.length, eTag: `"${createHash("md5").update(b).digest("hex")}"` } : null })), error: null }
    },
    remove: async () => ({ data: [], error: null }),
  }
  const admin = mod.supabaseAdmin as unknown as { from: (t: string) => { select: (c: string, o?: { head?: boolean }) => unknown } }
  const from = (table: string) => {
    const builder = admin.from(table)
    if (!headless.has(table)) return builder
    const select = builder.select.bind(builder)
    return Object.assign(builder, {
      select: (c: string, o?: { head?: boolean }) => (o?.head ? { eq: async () => ({ data: null, count: null, error: null }) } : select(c, o)),
    })
  }
  return { ...mod, supabaseAdmin: Object.assign(Object.create(mod.supabaseAdmin), mod.supabaseAdmin, { from, storage: { from: () => bucket } }) }
})

import { internalJobsRouter } from "../routes/internal-jobs.js"
import { SNAPSHOT_TABLES, runSnapshotStep } from "../services/backup-snapshot.js"
import { fake, OTHER_TENANT_ID, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const PERIOD = "2026-11"
const app = express()
app.use(internalJobsRouter)
const emp = (id: string, user: string, role: string): Row => ({ id, tenant_id: TENANT_ID, user_id: user, role, name: `測試${role}`, status: "active" })

beforeEach(() => {
  store.clear()
  headless.clear()
  fake.reset()
  for (const t of SNAPSHOT_TABLES) fake.db[t.name] = []
  fake.db.tenants = [{ id: TENANT_ID, name: "測試公司", features: {} }]
  fake.db.employees = [emp("bbbbbbbb-0000-4000-8000-000000000001", "hr", "hr_admin"), emp("bbbbbbbb-0000-4000-8000-000000000002", "acct", "accountant")]
  fake.db.vendor_bank_accounts = [
    { id: "a1", tenant_id: TENANT_ID, vendor_id: "v1", label: "工程款", bank_account: "0000555" },
    { id: "a2", tenant_id: OTHER_TENANT_ID, vendor_id: "v2", label: "別家公司", bank_account: "0000666" },
  ]
  fake.db.vendor_bank_change_requests = [{ id: "r1", tenant_id: TENANT_ID, vendor_id: "v1", status: "approved" }]
})
const run = () => runSnapshotStep({ tenantId: TENANT_ID, period: PERIOD, budgetMs: 60_000 })
const manifest = () => JSON.parse(store.get(`${TENANT_ID}/${PERIOD}/r001/manifest.json`)!.toString()) as { status: string; tables: Row[] }

describe("月備份：廠商收款帳號", () => {
  it("額外帳號與覆核紀錄都備份，只含本租戶", async () => {
    expect((await run()).done).toBe(true)
    expect(manifest().status).toBe("complete")
    const file = manifest().tables.find((t) => t.name === "vendor_bank_accounts")!.files[0].path as string
    const text = gunzipSync(store.get(`${TENANT_ID}/${PERIOD}/r001/${file}`)!).toString()
    expect(text).toContain("0000555")
    expect(text).not.toContain("0000666")
    expect(manifest().tables.find((t) => t.name === "vendor_bank_change_requests")).toMatchObject({ rows: 1 })
  })

  it("表還沒建立（migration 未套用）→ 記略過，備份照樣完成", async () => {
    headless.add("vendor_bank_accounts")
    fake.injectError({ table: "vendor_bank_accounts", action: "select", error: { code: "PGRST205", message: "Could not find the table 'public.vendor_bank_accounts' in the schema cache" } })
    expect((await run()).done).toBe(true)
    expect(manifest().status).toBe("complete")
    expect(manifest().tables.find((t) => t.name === "vendor_bank_accounts")).toMatchObject({ skipped: "table_missing" })
  })

  it("HEAD 沒回筆數但表存在 → 用 GET 補問，照常備份", async () => {
    headless.add("vendor_bank_accounts")
    expect((await run()).done).toBe(true)
    expect(manifest().tables.find((t) => t.name === "vendor_bank_accounts")).toMatchObject({ rows: 1 })
  })

  it("讀取權限與 vendors 相同：只有 hr_admin，會計 403", async () => {
    await run()
    for (const table of ["vendors", "vendor_bank_accounts", "vendor_bank_change_requests"]) {
      const get = (who: string) => request(app).get(`/backups/${PERIOD}/runs/1/tables/${table}/rows`).set("Authorization", `Bearer ${who}`)
      expect((await get("acct")).status, table).toBe(403)
      expect((await get("hr")).status, table).toBe(200)
    }
  })
})
