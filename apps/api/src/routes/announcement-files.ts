import crypto from "node:crypto"
import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { isBlockedDocument } from "../lib/blocked-upload-types.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { requireAuth } from "../middleware/auth.js"
import { requireCapability } from "../middleware/capability.js"
import { requireTenant } from "../middleware/tenant.js"
import {
  ANNOUNCEMENT_BUCKET,
  acksHaveCheckedAt,
  announcementMigrationBody,
  attachmentsReady,
  sheetsHaveVisibility,
} from "../services/announcement-files.js"

/**
 * 公告的檔案與打勾（2026-12-27，migration 0218）：
 *   • 附加檔：HR 上傳／移除；全體員工可開（跟著公告的現行版顯示）
 *   • 簽完的掃描檔：HR 逐份決定要不要給員工看（employee_visible）
 *   • 員工打勾「我已看過」：只能本人按、只記第一次；與紙本簽署無關
 * 列表用的檔名清單在 GET /announcements 一併回；網址逐次取（/open），不在列表預先產生。
 */
export const announcementFilesRouter = Router()

const MAX_BYTES = 10 * 1024 * 1024
const OPEN_TTL_SECONDS = 300

const attachmentSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  contentType: z.string().trim().min(1).max(120),
  dataBase64: z.string().min(1),
})
const visibilitySchema = z.object({ employeeVisible: z.boolean() })

async function selfEmpId(tenantId: string, userId?: string): Promise<string | null> {
  if (!userId) return null
  const { data, error } = await supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).eq("user_id", userId).maybeSingle()
  if (error) throw new Error(`announcement-files resolve employee: ${error.message}`)
  return (data?.id as string | undefined) ?? null
}

/** 版本存在且所屬公告未註銷。 */
async function versionIsLive(tenantId: string, versionId: string): Promise<boolean> {
  const { data: v, error } = await supabaseAdmin
    .from("announcement_versions").select("id, announcement_id").eq("tenant_id", tenantId).eq("id", versionId).maybeSingle()
  if (error) throw new Error(`announcement-files version: ${error.message}`)
  if (!v) return false
  const { data: a, error: annErr } = await supabaseAdmin
    .from("announcements").select("id").eq("tenant_id", tenantId).eq("id", v.announcement_id).is("deleted_at", null).maybeSingle()
  if (annErr) throw new Error(`announcement-files announcement: ${annErr.message}`)
  return a !== null
}

async function signedUrl(path: string): Promise<string> {
  const { data, error } = await supabaseAdmin.storage.from(ANNOUNCEMENT_BUCKET).createSignedUrl(path, OPEN_TTL_SECONDS)
  if (error || !data) throw new Error(`announcement-files sign: ${error?.message ?? "no signed url"}`)
  return data.signedUrl
}

type Handler = (req: Request, res: Response, tenantId: string) => Promise<void>
const handle = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res, res.locals.tenantId as string).catch(next)
}
const hrOnly = requireCapability("general.announcements", "edit")

// ── 附加檔：上傳（HR） ──
announcementFilesRouter.post("/announcement-versions/:vid/attachments", requireAuth, requireTenant, hrOnly, handle(async (req, res, tenantId) => {
  const vid = req.params.vid as string
  const parsed = attachmentSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    return
  }
  if (!(await attachmentsReady())) {
    res.status(409).json(announcementMigrationBody)
    return
  }
  if (!(await versionIsLive(tenantId, vid))) {
    res.status(404).json({ error: "not_found" })
    return
  }
  const { fileName, contentType } = parsed.data
  if (isBlockedDocument(fileName, contentType)) {
    res.status(400).json({ error: "unsupported_file_type", message: "不收執行檔與腳本" })
    return
  }
  const bytes = Buffer.from(parsed.data.dataBase64, "base64")
  if (bytes.length === 0 || bytes.length > MAX_BYTES) {
    res.status(413).json({ error: "file_too_large", maxBytes: MAX_BYTES })
    return
  }
  const ext = (fileName.match(/\.[A-Za-z0-9]{1,8}$/) ?? [""])[0].toLowerCase()
  const path = `${tenantId}/attachments/${vid}/${crypto.randomUUID()}${ext}`
  const { error: upErr } = await supabaseAdmin.storage.from(ANNOUNCEMENT_BUCKET).upload(path, bytes, { contentType })
  if (upErr) throw new Error(`POST attachments (upload): ${upErr.message}`)
  const { data, error } = await supabaseAdmin
    .from("announcement_attachments")
    .insert({
      tenant_id: tenantId,
      version_id: vid,
      file_name: fileName,
      storage_path: path,
      size_bytes: bytes.length,
      content_type: contentType,
      content_hash: crypto.createHash("sha256").update(bytes).digest("hex"),
      uploaded_by_emp_id: await selfEmpId(tenantId, req.auth?.userId),
    })
    .select("id")
    .single()
  if (error || !data) {
    // 這次剛傳、還沒登記成功的檔：清掉，不留孤兒檔。
    await supabaseAdmin.storage.from(ANNOUNCEMENT_BUCKET).remove([path])
    throw new Error(`POST attachments (insert): ${error?.message}`)
  }
  res.status(201).json({ id: data.id, fileName, sizeBytes: bytes.length })
}))

// ── 附加檔：某版的清單（HR 詳情頁） ──
announcementFilesRouter.get("/announcement-versions/:vid/attachments", requireAuth, requireTenant, hrOnly, handle(async (req, res, tenantId) => {
  if (!(await attachmentsReady())) {
    res.status(200).json({ attachments: [] })
    return
  }
  const { data, error } = await supabaseAdmin
    .from("announcement_attachments")
    .select("id, file_name, size_bytes, uploaded_at")
    .eq("tenant_id", tenantId)
    .eq("version_id", req.params.vid as string)
    .is("removed_at", null)
    .order("uploaded_at", { ascending: true })
  if (error) throw new Error(`GET attachments: ${error.message}`)
  res.status(200).json({
    attachments: (data ?? []).map((r) => ({ id: r.id, fileName: r.file_name, sizeBytes: r.size_bytes, uploadedAt: r.uploaded_at })),
  })
}))

// ── 附加檔：移除（HR；只標記，檔案不刪） ──
announcementFilesRouter.delete("/announcement-attachments/:id", requireAuth, requireTenant, hrOnly, handle(async (req, res, tenantId) => {
  if (!(await attachmentsReady())) {
    res.status(409).json(announcementMigrationBody)
    return
  }
  const { data, error } = await supabaseAdmin
    .from("announcement_attachments")
    .update({ removed_at: new Date().toISOString(), removed_by_emp_id: await selfEmpId(tenantId, req.auth?.userId) })
    .eq("tenant_id", tenantId)
    .eq("id", req.params.id as string)
    .is("removed_at", null)
    .select("id")
    .maybeSingle()
  if (error) throw new Error(`DELETE attachment: ${error.message}`)
  if (!data) {
    res.status(404).json({ error: "not_found" })
    return
  }
  res.status(200).json({ id: data.id })
}))

// ── 附加檔：開啟（本公司員工） ──
announcementFilesRouter.get("/announcement-attachments/:id/open", requireAuth, requireTenant, handle(async (req, res, tenantId) => {
  const self = await selfEmpId(tenantId, req.auth?.userId)
  const { data, error } = self && (await attachmentsReady())
    ? await supabaseAdmin
        .from("announcement_attachments").select("version_id, storage_path")
        .eq("tenant_id", tenantId).eq("id", req.params.id as string).is("removed_at", null).maybeSingle()
    : { data: null, error: null }
  if (error) throw new Error(`GET attachment open: ${error.message}`)
  if (!data || !(await versionIsLive(tenantId, data.version_id as string))) {
    res.status(404).json({ error: "not_found" })
    return
  }
  res.status(200).json({ url: await signedUrl(data.storage_path as string) })
}))

// ── 簽名掃描檔：員工開啟（只限 HR 開放給員工看的） ──
announcementFilesRouter.get("/announcement-sheets/:id/open", requireAuth, requireTenant, handle(async (req, res, tenantId) => {
  const self = await selfEmpId(tenantId, req.auth?.userId)
  const { data, error } = self && (await sheetsHaveVisibility())
    ? await supabaseAdmin
        .from("announcement_signature_sheets").select("version_id, storage_path")
        .eq("tenant_id", tenantId).eq("id", req.params.id as string).eq("employee_visible", true).maybeSingle()
    : { data: null, error: null }
  if (error) throw new Error(`GET sheet open: ${error.message}`)
  if (!data || !(await versionIsLive(tenantId, data.version_id as string))) {
    res.status(404).json({ error: "not_found" })
    return
  }
  res.status(200).json({ url: await signedUrl(data.storage_path as string) })
}))

// ── 簽名掃描檔：切換要不要給員工看（HR） ──
announcementFilesRouter.patch("/announcement-sheets/:id", requireAuth, requireTenant, hrOnly, handle(async (req, res, tenantId) => {
  const parsed = visibilitySchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    return
  }
  if (!(await sheetsHaveVisibility())) {
    res.status(409).json(announcementMigrationBody)
    return
  }
  const { data, error } = await supabaseAdmin
    .from("announcement_signature_sheets")
    .update({ employee_visible: parsed.data.employeeVisible })
    .eq("tenant_id", tenantId)
    .eq("id", req.params.id as string)
    .select("id")
    .maybeSingle()
  if (error) throw new Error(`PATCH sheet: ${error.message}`)
  if (!data) {
    res.status(404).json({ error: "not_found" })
    return
  }
  res.status(200).json({ id: data.id, employeeVisible: parsed.data.employeeVisible })
}))

// ── 員工打勾「我已看過」：只能本人、只記第一次 ──
announcementFilesRouter.post("/announcement-versions/:vid/check", requireAuth, requireTenant, handle(async (req, res, tenantId) => {
  const vid = req.params.vid as string
  const self = await selfEmpId(tenantId, req.auth?.userId)
  if (!self) {
    res.status(403).json({ error: "not_an_employee" })
    return
  }
  if (!(await acksHaveCheckedAt())) {
    res.status(409).json(announcementMigrationBody)
    return
  }
  if (!(await versionIsLive(tenantId, vid))) {
    res.status(404).json({ error: "not_found" })
    return
  }
  const load = async () => {
    const { data, error } = await supabaseAdmin
      .from("announcement_acknowledgements").select("id, checked_at, viewed_at")
      .eq("tenant_id", tenantId).eq("version_id", vid).eq("employee_id", self).maybeSingle()
    if (error) throw new Error(`POST check (load): ${error.message}`)
    return data as { id: string; checked_at: string | null; viewed_at: string | null } | null
  }
  let row = await load()
  const now = new Date().toISOString()
  if (!row) {
    const { error } = await supabaseAdmin
      .from("announcement_acknowledgements")
      .insert({ tenant_id: tenantId, version_id: vid, employee_id: self, kind: "consent_to_change", viewed_at: now, checked_at: now })
    if (!error) {
      res.status(200).json({ versionId: vid, checkedAt: now })
      return
    }
    // 同時開頁記查閱而搶先建好列 → 改走更新。
    if (error.code !== "23505") throw new Error(`POST check (insert): ${error.message}`)
    row = await load()
  }
  if (!row) throw new Error("POST check: acknowledgement row missing")
  if (!row.checked_at) {
    const { error } = await supabaseAdmin
      .from("announcement_acknowledgements")
      .update({ checked_at: now, viewed_at: row.viewed_at ?? now })
      .eq("tenant_id", tenantId)
      .eq("id", row.id)
      .is("checked_at", null)
    if (error) throw new Error(`POST check (update): ${error.message}`)
  }
  res.status(200).json({ versionId: vid, checkedAt: row.checked_at ?? now })
}))
