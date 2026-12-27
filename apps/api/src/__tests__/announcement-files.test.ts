import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/** I-8 公告三件（2026-12-27）：附加檔、員工看簽完的掃描檔、員工打勾＋誰沒勾。純測試，不連 DB、不寄通知。 */

const storage = vi.hoisted(() => {
  const removed: string[] = []
  const uploaded: string[] = []
  return {
    removed,
    uploaded,
    api: {
      from: () => ({
        upload: async (path: string) => (uploaded.push(path), { data: { path }, error: null }),
        remove: async (paths: string[]) => (removed.push(...paths), { data: [], error: null }),
        createSignedUrl: async (path: string) => ({ data: { signedUrl: `https://signed.example.test/${path}` }, error: null }),
      }),
    },
  }
})

vi.mock("../lib/supabase.js", async () => {
  const base = (await import("./helpers/fake-supabase.js")).fakeSupabaseModule()
  return { ...base, supabaseAdmin: { ...base.supabaseAdmin, storage: storage.api } }
})

import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { announcementFilesRouter } from "../routes/announcement-files.js"
import { announcementsRouter } from "../routes/announcements.js"
import { checkStatusOf } from "../services/announcement-files.js"
import { personalConsentBlock } from "../services/mcp/danger.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json({ limit: "5mb" }))
app.use(announcementsRouter, announcementFilesRouter)
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err.message })
})
const as = (token: string, req: request.Test) => req.set("Authorization", `Bearer ${token}`)

const id = (n: number) => `a1000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const [HR, EMP1, EMP2, LEFT] = [id(1), id(2), id(3), id(4)]
const [ANN, VER] = [id(10), id(11)]
const FILE = { fileName: "工作規則.pdf", contentType: "application/pdf", dataBase64: Buffer.from("pdf").toString("base64") }
const acks = () => fake.db.announcement_acknowledgements!
const checks = async () => (await as("u-hr", request(app).get(`/announcements/${ANN}/acknowledgements`))).body.checks
const listed = async (token: string) => (await as(token, request(app).get("/announcements"))).body.announcements[0]

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  storage.removed.length = 0
  storage.uploaded.length = 0
  fake.db.tenants = [{ id: TENANT_ID, timezone: "Asia/Taipei", features: {} }]
  fake.db.employees = [
    { id: HR, tenant_id: TENANT_ID, user_id: "u-hr", role: "hr_admin", status: "active", name: "測試人資" },
    { id: EMP1, tenant_id: TENANT_ID, user_id: "u-1", role: "employee", status: "active", name: "測試甲" },
    { id: EMP2, tenant_id: TENANT_ID, user_id: "u-2", role: "employee", status: "active", name: "測試乙" },
    { id: LEFT, tenant_id: TENANT_ID, user_id: "u-left", role: "employee", status: "resigned", name: "測試離職" },
  ]
  fake.db.announcements = [{ id: ANN, tenant_id: TENANT_ID, title: "公告", body: "內容", audience: "all", current_version_id: VER, created_at: "2026-12-27T00:00:00Z", deleted_at: null }]
  fake.db.announcement_versions = [{ id: VER, tenant_id: TENANT_ID, announcement_id: ANN, version_no: 1, requires_signature: false, is_adverse_change: false }]
  fake.db.announcement_acknowledgements = []
  fake.db.announcement_signature_sheets = []
  fake.db.announcement_attachments = []
})

describe("員工打勾與誰沒勾", () => {
  it("checkStatusOf：以在職員工為底，從沒開過的人也算沒勾；離職者不在沒勾名單", () => {
    expect(checkStatusOf([{ employee_id: "a", checked_at: "2026-12-27T01:00:00Z" }, { employee_id: "b", checked_at: null }], ["a", "b", "c"])).toEqual({
      checked: [{ employeeId: "a", checkedAt: "2026-12-27T01:00:00Z" }],
      unchecked: ["b", "c"],
    })
  })

  it("本人打勾只記第一次；不動紙本簽署；盤點列出誰沒勾；不需簽收的公告不會冒出「待簽」", async () => {
    const first = await as("u-1", request(app).post(`/announcement-versions/${VER}/check`))
    expect(first.status).toBe(200)
    const again = await as("u-1", request(app).post(`/announcement-versions/${VER}/check`))
    expect(again.body.checkedAt).toBe(first.body.checkedAt)
    expect(acks()).toHaveLength(1)
    expect(acks()[0]).toMatchObject({ employee_id: EMP1, checked_at: first.body.checkedAt })
    expect(acks()[0]!.signed_at ?? null).toBeNull()

    const res = await as("u-hr", request(app).get(`/announcements/${ANN}/acknowledgements`))
    expect(res.body.checks.checked.map((c: { employeeId: string }) => c.employeeId)).toEqual([EMP1])
    expect([...res.body.checks.unchecked].sort()).toEqual([HR, EMP2].sort())
    expect(res.body.pending).toEqual([])
    expect(res.body.consentRate).toBeNull()
    expect((await listed("u-1")).checked_at).toBe(first.body.checkedAt)
    expect((await listed("u-2")).checked_at).toBeNull()
  })

  it("已有查閱／到職接受紀錄：只補打勾，不改簽名性質與查閱時間", async () => {
    acks().push({ id: id(20), tenant_id: TENANT_ID, version_id: VER, employee_id: EMP1, kind: "accept_on_hire", viewed_at: "2026-12-01T00:00:00Z", signed_at: null, checked_at: null })
    await as("u-1", request(app).post(`/announcement-versions/${VER}/check`))
    expect(acks()[0]).toMatchObject({ kind: "accept_on_hire", viewed_at: "2026-12-01T00:00:00Z" })
    expect(acks()[0]!.checked_at).toBeTruthy()
  })

  it("一般員工看不到盤點；AI 不能代打勾", async () => {
    expect((await as("u-1", request(app).get(`/announcements/${ANN}/acknowledgements`))).status).toBe(403)
    expect(personalConsentBlock(`/announcement-versions/${VER}/check`, {})).toMatch(/本人/)
  })
})

describe("附加檔", () => {
  it("HR 上傳 → 員工列表看得到、打得開；移除只標記不刪檔，之後打不開", async () => {
    const up = await as("u-hr", request(app).post(`/announcement-versions/${VER}/attachments`).send(FILE))
    expect(up.status).toBe(201)
    expect((await listed("u-1")).attachments).toMatchObject([{ id: up.body.id, fileName: "工作規則.pdf" }])
    expect((await as("u-1", request(app).get(`/announcement-attachments/${up.body.id}/open`))).body.url).toContain("signed.example.test")

    expect((await as("u-hr", request(app).delete(`/announcement-attachments/${up.body.id}`))).status).toBe(200)
    expect(storage.removed).toEqual([])
    expect((await listed("u-1")).attachments).toEqual([])
    expect((await as("u-1", request(app).get(`/announcement-attachments/${up.body.id}/open`))).status).toBe(404)
  })

  it("一般員工不能上傳；執行檔不收；公告註銷後附加檔打不開", async () => {
    expect((await as("u-1", request(app).post(`/announcement-versions/${VER}/attachments`).send(FILE))).status).toBe(403)
    expect((await as("u-hr", request(app).post(`/announcement-versions/${VER}/attachments`).send({ ...FILE, fileName: "a.exe" }))).status).toBe(400)
    expect(storage.uploaded).toEqual([])
    const up = await as("u-hr", request(app).post(`/announcement-versions/${VER}/attachments`).send(FILE))
    fake.db.announcements![0]!.deleted_at = "2026-12-28T00:00:00Z"
    expect((await as("u-1", request(app).get(`/announcement-attachments/${up.body.id}/open`))).status).toBe(404)
  })

  it("編輯公告產生新版：附加檔帶到新版，已移除的不帶", async () => {
    const keep = await as("u-hr", request(app).post(`/announcement-versions/${VER}/attachments`).send(FILE))
    const gone = await as("u-hr", request(app).post(`/announcement-versions/${VER}/attachments`).send({ ...FILE, fileName: "舊.pdf" }))
    await as("u-hr", request(app).delete(`/announcement-attachments/${gone.body.id}`))
    const patch = await as("u-hr", request(app).patch(`/announcements/${ANN}`).send({ body: "新內容" }))
    expect(patch.status).toBe(200)
    expect(patch.body.attachmentsCarried).toBe(1)
    const row = await listed("u-1")
    expect(row.current_version_id).toBe(patch.body.versionId)
    expect(row.attachments.map((f: { fileName: string }) => f.fileName)).toEqual(["工作規則.pdf"])
    expect(row.attachments[0].id).not.toBe(keep.body.id)
  })
})

describe("簽完名的掃描檔給員工看", () => {
  it("HR 沒開放就看不到；開放後列在公告並可開；收回後又打不開", async () => {
    const up = await as("u-hr", request(app).post(`/announcement-versions/${VER}/sheets`).send({ ...FILE, fileName: "簽名單.pdf" }))
    expect(up.status).toBe(201)
    const open = () => as("u-1", request(app).get(`/announcement-sheets/${up.body.id}/open`))
    const setVisible = (v: boolean, token = "u-hr") => as(token, request(app).patch(`/announcement-sheets/${up.body.id}`).send({ employeeVisible: v }))
    expect((await listed("u-1")).signed_sheets).toEqual([])
    expect((await open()).status).toBe(404)
    expect((await setVisible(true, "u-1")).status).toBe(403)
    expect((await setVisible(true)).status).toBe(200)
    expect((await listed("u-1")).signed_sheets).toMatchObject([{ fileName: "簽名單.pdf" }])
    expect((await open()).status).toBe(200)
    await setVisible(false)
    expect((await open()).status).toBe(404)
  })

  it("上傳時可直接開放", async () => {
    await as("u-hr", request(app).post(`/announcement-versions/${VER}/sheets`).send({ ...FILE, employeeVisible: true }))
    expect((await listed("u-2")).signed_sheets).toHaveLength(1)
  })
})

describe("0218 未套用", () => {
  beforeEach(() => {
    fake.injectError({ table: "announcement_acknowledgements", action: "select", error: { code: "42703", message: "column checked_at does not exist" } })
    fake.injectError({ table: "announcement_attachments", action: "select", error: { code: "PGRST205", message: "no table" } })
    fake.injectError({ table: "announcement_signature_sheets", action: "select", error: { code: "42703", message: "column employee_visible does not exist" } })
  })

  it("公告列表照舊、不顯示打勾；盤點 checks=null；寫入回 409", async () => {
    expect(await listed("u-1")).toMatchObject({ title: "公告", can_check: false, attachments: [], signed_sheets: [] })
    expect(await checks()).toBeNull()
    for (const req of [
      as("u-1", request(app).post(`/announcement-versions/${VER}/check`)),
      as("u-hr", request(app).post(`/announcement-versions/${VER}/attachments`).send(FILE)),
    ]) {
      expect((await req).body).toMatchObject({ error: "migration_required", migration: "0218" })
    }
    expect((await as("u-hr", request(app).post(`/announcement-versions/${VER}/sheets`).send(FILE))).status).toBe(201)
    expect(fake.db.announcement_signature_sheets![0]).not.toHaveProperty("employee_visible")
  })
})
