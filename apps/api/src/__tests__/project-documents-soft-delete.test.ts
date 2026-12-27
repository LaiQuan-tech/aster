import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/** I-7 合約檔案安全（2026-12-27）：軟刪除＋保留期＋還原、合約檔開啟／下載逐次稽核。純測試，不連 DB。 */

const storage = vi.hoisted(() => {
  const signed: Array<{ path: string; ttl: number; opts: unknown }> = []
  const removed: string[] = []
  return {
    signed,
    removed,
    api: {
      from: () => ({
        createSignedUrl: async (path: string, ttl: number, opts?: unknown) => {
          signed.push({ path, ttl, opts })
          return { data: { signedUrl: `https://signed.example.test/${path}` }, error: null }
        },
        remove: async (paths: string[]) => (removed.push(...paths), { data: [], error: null }),
      }),
    },
  }
})

vi.mock("../lib/supabase.js", async () => {
  const base = (await import("./helpers/fake-supabase.js")).fakeSupabaseModule()
  return { ...base, supabaseAdmin: { ...base.supabaseAdmin, storage: storage.api } }
})

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { DOCUMENT_RETENTION_YEARS, projectDocumentsRouter, retainUntilFrom } from "../routes/project-documents.js"
import { contractLinkedDocumentIds } from "../services/knowledge-store.js"
import { planProjectDelete } from "../services/project-delete.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
app.use(projectDocumentsRouter)
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err.message })
})

const PROJECT = "dddddddd-0000-4000-8000-000000000001"
const CONTRACT = "cccccccc-0000-4000-8000-000000000001"
const HR = "bbbbbbbb-0000-4000-8000-000000000001"
const MEMBER = "bbbbbbbb-0000-4000-8000-000000000002"
const OUTSIDER = "bbbbbbbb-0000-4000-8000-000000000003"
const url = `/projects/${PROJECT}/documents`
const as = (token: string, req: request.Test) => req.set("Authorization", `Bearer ${token}`)
const doc = (id: string) => fake.db.project_documents!.find((d) => d.id === id)!
const accessLogs = () => (fake.db.audit_logs ?? []).filter((l) => l.table_name === "contract_file_access")
const notMigrated = () =>
  fake.injectError({ table: "project_documents", action: "select", error: { code: "42703", message: "column project_documents.deleted_at does not exist" } })

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  storage.signed.length = 0
  storage.removed.length = 0
  fake.db.tenants = [{ id: TENANT_ID, features: {} }]
  fake.db.employees = [
    { id: HR, tenant_id: TENANT_ID, user_id: "u-hr", role: "hr_admin", name: "測試人資" },
    { id: MEMBER, tenant_id: TENANT_ID, user_id: "u-member", role: "employee", name: "測試組員" },
    { id: OUTSIDER, tenant_id: TENANT_ID, user_id: "u-out", role: "employee", name: "測試外人" },
  ]
  fake.db.projects = [{ id: PROJECT, tenant_id: TENANT_ID, dept_id: null, lead_emp_id: null, deleted_at: null }]
  fake.db.project_members = [{ id: "m1", tenant_id: TENANT_ID, project_id: PROJECT, employee_id: MEMBER, role_in_project: "member" }]
  fake.db.project_documents = [
    { id: "doc-general", tenant_id: TENANT_ID, project_id: PROJECT, contract_id: null, file_name: "會議紀錄.docx", storage_path: "p/general.docx", size_bytes: 1, deleted_at: null },
    { id: "doc-scan", tenant_id: TENANT_ID, project_id: PROJECT, contract_id: CONTRACT, file_name: "合約.pdf", storage_path: "p/scan.pdf", size_bytes: 1, deleted_at: null },
  ]
})

describe("保留期", () => {
  it("以台灣日曆日起算，加保留年數", () => {
    expect(DOCUMENT_RETENTION_YEARS).toBe(7)
    expect(retainUntilFrom(new Date("2026-12-31T17:00:00Z"))).toBe("2034-01-01")
  })
})

describe("刪除＝軟刪除", () => {
  it("只標記刪除者、時間與保留日；Storage 不動、資料列還在；再刪一次 404", async () => {
    const res = await as("u-hr", request(app).delete(`${url}/doc-scan`))
    expect(res.status).toBe(200)
    expect(storage.removed).toEqual([])
    expect(doc("doc-scan")).toMatchObject({ deleted_by_emp_id: HR, retain_until: res.body.retainUntil })
    expect(doc("doc-scan").deleted_at).toBeTruthy()
    expect((await as("u-hr", request(app).delete(`${url}/doc-scan`))).status).toBe(404)
    expect((await as("u-hr", request(app).get(`${url}/doc-scan/open`))).status).toBe(404)
  })

  it("0217 未套用：回 409，不真刪也不碰 Storage；列表照常", async () => {
    notMigrated()
    const list = await as("u-hr", request(app).get(url))
    expect(list.status).toBe(200)
    expect(list.body.documents).toHaveLength(2)
    const res = await as("u-hr", request(app).delete(`${url}/doc-scan`))
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: "migration_required", migration: "0217" })
    expect(storage.removed).toEqual([])
    expect(fake.writes.filter((w) => w.table === "project_documents")).toEqual([])
  })

  it("已刪除清單：HR 看得到全部；組員看不到合約掃描檔；外人 403。還原後回到列表", async () => {
    await as("u-hr", request(app).delete(`${url}/doc-scan`))
    await as("u-member", request(app).delete(`${url}/doc-general`))
    const hr = await as("u-hr", request(app).get(`${url}/deleted`))
    expect(hr.body.documents.map((d: { id: string }) => d.id).sort()).toEqual(["doc-general", "doc-scan"])
    expect(hr.body.documents.find((d: { id: string }) => d.id === "doc-general").deletedByName).toBe("測試組員")
    const member = await as("u-member", request(app).get(`${url}/deleted`))
    expect(JSON.stringify(member.body)).not.toContain("合約.pdf")
    expect(member.body.documents).toHaveLength(1)
    expect((await as("u-out", request(app).get(`${url}/deleted`))).status).toBe(403)

    expect((await as("u-member", request(app).post(`${url}/doc-scan/restore`))).status).toBe(403)
    expect((await as("u-hr", request(app).post(`${url}/doc-scan/restore`))).status).toBe(200)
    expect(doc("doc-scan")).toMatchObject({ deleted_at: null, retain_until: null })
    expect((await as("u-hr", request(app).get(url))).body.documents.map((d: { id: string }) => d.id)).toEqual(["doc-scan"])
  })

  it("已刪除的文件不擋刪專案，也不再被知識庫搜到", async () => {
    fake.db.knowledge_documents = [{ id: "k1", tenant_id: TENANT_ID, kind: "project_document", project_document_id: "doc-general" }]
    doc("doc-scan").deleted_at = "2026-12-27T00:00:00Z"
    expect((await planProjectDelete(TENANT_ID, PROJECT)).blockers).toMatchObject([{ key: "documents", count: 1 }])
    expect((await contractLinkedDocumentIds(TENANT_ID)).has("k1")).toBe(false)
    doc("doc-general").deleted_at = "2026-12-27T00:00:00Z"
    expect((await planProjectDelete(TENANT_ID, PROJECT)).blockers).toEqual([])
    expect((await contractLinkedDocumentIds(TENANT_ID)).has("k1")).toBe(true)
  })
})

describe("合約檔案開啟／下載留稽核", () => {
  it("開啟與下載各記一筆（誰、哪個檔、哪種方式），網址短效", async () => {
    expect((await as("u-hr", request(app).get(`${url}/doc-scan/open`))).body.url).toContain("p/scan.pdf")
    expect((await as("u-hr", request(app).get(`${url}/doc-scan/open?mode=download`))).status).toBe(200)
    expect(accessLogs()).toMatchObject([
      { record_id: "doc-scan", action: "INSERT", actor_emp_id: HR, context: "開啟合約檔案", new_row: { mode: "open", file_name: "合約.pdf" } },
      { record_id: "doc-scan", actor_emp_id: HR, context: "下載合約檔案", new_row: { mode: "download" } },
    ])
    expect(storage.signed.every((s) => s.ttl <= 300)).toBe(true)
    expect(storage.signed[1]!.opts).toEqual({ download: "合約.pdf" })
  })

  it("無權者 404、不產網址；一般文件不寫合約稽核", async () => {
    expect((await as("u-member", request(app).get(`${url}/doc-scan/open`))).status).toBe(404)
    expect(storage.signed).toEqual([])
    expect((await as("u-member", request(app).get(`${url}/doc-general/open`))).status).toBe(200)
    expect(accessLogs()).toEqual([])
  })

  it("稽核寫不進去就不給檔", async () => {
    fake.injectError({ table: "audit_logs", action: "insert", error: { code: "XX000", message: "boom" } })
    const res = await as("u-hr", request(app).get(`${url}/doc-scan/open`))
    expect(res.status).toBe(500)
    expect(JSON.stringify(res.body)).not.toContain("signed.example.test")
  })
})
