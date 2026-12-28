import { early } from "../lib/parallel.js"
import { actorRoleOf } from "../lib/actor-status.js"
import crypto from "node:crypto"
import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { callerCapability, requireCapability } from "../middleware/capability.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { enqueue } from "../services/notify.js"
import { writeAuditLog } from "../services/audit.js"
import { activeEmployeeIds, seedVersionAcknowledgements } from "../services/hire-acknowledgements.js"
import { ANNOUNCEMENT_BUCKET, acksHaveCheckedAt, carryAttachments, checkStatusOf, filesByVersion, sheetsHaveVisibility } from "../services/announcement-files.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { dayWindowUtc } from "../lib/tz.js"

export const announcementsRouter = Router()

/** 掃描檔的私有 bucket。⚠️ 需先在 Supabase 建立（同 request-attachments）。 */
const SHEET_BUCKET = ANNOUNCEMENT_BUCKET
const MAX_SHEET_BYTES = 10 * 1024 * 1024

const ACK_KINDS = ["consent_to_change", "accept_on_hire"] as const
const CHANGE_TYPES = ["initial", "amendment", "annual_rollover"] as const
const dateRe = /^\d{4}-\d{2}-\d{2}$/

const versionFields = {
  changeNote: z.string().trim().min(1).max(500).optional(),
  effectiveFrom: z.string().regex(dateRe).optional(),
  requiresSignature: z.boolean().optional(),
  isAdverseChange: z.boolean().optional(),
}

const createSchema = z.object({
  title: z.string().trim().min(1, "title is required"),
  body: z.string().trim().min(1, "body is required"),
  audience: z.string().trim().min(1).optional(),
  ...versionFields,
})

/**
 * PATCH 不再就地覆寫，而是**發新版**。故內容三欄可全數省略——
 * 「跨年度」進版（changeType='annual_rollover'）正是條款一字未改卻要新版的
 * 情況（年度特休、年度福利額度這類條款，適用年度不同即為不同版本）。
 * 客戶原文：「當條款**跨年度**或有**增修**時」——兩種觸發都要能表達。
 */
const updateSchema = z.object({
  title: z.string().trim().min(1).optional(),
  body: z.string().trim().min(1).optional(),
  audience: z.string().trim().min(1).optional(),
  changeType: z.enum(["amendment", "annual_rollover"]).optional(),
  ...versionFields,
})

const deleteAnnouncementSchema = z.object({
  reason: z.string().trim().min(1).max(250),
})

const sheetUploadSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  contentType: z.string().trim().min(1).max(120),
  dataBase64: z.string().min(1),
  note: z.string().trim().min(1).max(250).optional(),
  /** 簽完的掃描檔要不要給員工看（0218）；省略＝不給（上面有全體簽名，由 HR 明確決定）。 */
  employeeVisible: z.boolean().optional(),
})

const acknowledgeSchema = z.object({
  /** 省略＝標記自己「已閱讀」；給定＝HR 代該員登錄紙本簽署。 */
  employeeId: z.string().uuid().optional(),
  kind: z.enum(ACK_KINDS).optional(),
  /** 紙本實際簽署日。掃描檔上看不出來，必須人工輸入。 */
  signedAt: z.string().datetime().optional(),
  signatureSheetId: z.string().uuid().optional(),
  note: z.string().trim().min(1).max(250).optional(),
})

const SELECT_COLS =
  "id, tenant_id, title, body, audience, current_version_id, created_by, created_at, updated_at"
const VERSION_COLS =
  "id, announcement_id, version_no, title, body, audience, change_type, change_note, " +
  "effective_from, effective_to, requires_signature, is_adverse_change, content_hash, " +
  "created_by_emp_id, created_at"

/**
 * Announcement routes (公佈欄／規章備查).
 *
 * 讀取開放給租戶內任何已登入員工；寫入僅 HR。租戶邊界是承重的守衛：
 * 每一次查詢都被強制綁到 res.locals.tenantId（來自 JWT），即使 supabaseAdmin
 * 繞過 RLS 也不可能碰到別的租戶。
 *
 * **兩條版本軸**（模組二第 2、3 條）：
 *   • 內容版本 `announcement_versions` —— 條款增修或跨年度時進版
 *   • 簽署快照 `announcement_signature_sheets` —— 有人補簽時加一份掃描檔，
 *     **不動內容版本**（新人補簽不會讓規章變成第 17 版）
 *
 * 本表的 title/body/audience 是現行版的去正規化快取，讓既有列表維持單表讀取；
 * 權威來源是 announcement_versions。
 */

/** 呼叫者在本租戶的 employees.id，無則 null。 */
async function resolveEmpId(tenantId: string, userId?: string): Promise<string | null> {
  if (!userId) return null
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("user_id", userId)
    .maybeSingle()
  if (error) throw new Error(`announcements resolve employee: ${error.message}`)
  return (data?.id as string | undefined) ?? null
}

/**
 * `?year=YYYY`／`?year=YYYY&month=MM` → created_at 的 UTC 區間（M10）。
 *
 * 年度分區必須以**租戶時區**切：台灣 1/1 00:00 是 UTC 前一年 12/31 16:00，
 * 直接拿 `created_at >= '2026-01-01'` 會把跨年那幾小時的公告歸錯年。
 * 參數不合法（非四位年／月不在 1-12）→ 回 null，呼叫端當作沒篩。
 */
function yearWindow(
  tz: string,
  year: string | null,
  month: string | null,
): { startIso: string; endIso: string } | null {
  if (!year || !/^\d{4}$/.test(year)) return null
  const y = Number(year)
  if (month) {
    if (!/^\d{1,2}$/.test(month)) return null
    const m = Number(month)
    if (m < 1 || m > 12) return null
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
    const mm = String(m).padStart(2, "0")
    return {
      startIso: dayWindowUtc(`${year}-${mm}-01`, tz).startIso,
      endIso: dayWindowUtc(`${year}-${mm}-${String(lastDay).padStart(2, "0")}`, tz).endIso,
    }
  }
  return {
    startIso: dayWindowUtc(`${year}-01-01`, tz).startIso,
    endIso: dayWindowUtc(`${year}-12-31`, tz).endIso,
  }
}

function queryString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

/** 內容 hash：證明某一版的文字未被事後替換。 */
function contentHashOf(title: string, body: string, audience: string): string {
  return crypto.createHash("sha256").update(`${title}\n${body}\n${audience}`).digest("hex")
}

/** 未註銷的公告列，找不到回 null。 */
async function loadAnnouncement(tenantId: string, id: string) {
  const { data, error } = await supabaseAdmin
    .from("announcements")
    .select(SELECT_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle()
  if (error) throw new Error(`announcements load: ${error.message}`)
  return data
}

/** 版本列（含所屬公告的租戶檢查），找不到回 null。 */
async function loadVersion(tenantId: string, versionId: string) {
  const { data, error } = await supabaseAdmin
    .from("announcement_versions")
    .select(VERSION_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", versionId)
    .maybeSingle()
  if (error) throw new Error(`announcement version load: ${error.message}`)
  return data
}

/**
 * GET /announcements — 本租戶的公告，新到舊。
 *
 * 每列附帶現行版的 `requires_signature` 與 `version_no`：員工端據此只對
 * **需簽收的規章**記錄查閱（`viewed_at`），一般佈告不記。規章少、佈告多，
 * 對每則公告都寫一次查閱紀錄既無意義也浪費。
 *
 * 每列另附 `viewed_at`：**呼叫者本人**對現行版在 `announcement_acknowledgements`
 * 的查閱時間，沒有就 null。員工首頁據此只在「需簽收且自己還沒看過」時顯示
 * 提示；一次 `in()` 查完所有現行版，不逐則查。呼叫者無員工列（或公告尚無
 * 現行版）→ 一律 null。
 *
 * 沒有用 foreign-table select —— `current_version_id` 刻意無 FK（與
 * announcement_versions.announcement_id 互為環狀參照），故分兩次查詢再併。
 */
announcementsRouter.get(
  "/announcements",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const selfEmpId = await resolveEmpId(tenantId, req.auth?.userId)

      // M10：年度／月份分區（租戶時區）。沒帶或帶壞 → 不篩，維持舊行為。
      const window = yearWindow(
        await getTenantTimezone(tenantId),
        queryString(req.query.year),
        queryString(req.query.month),
      )
      let listQuery = supabaseAdmin
        .from("announcements")
        .select(SELECT_COLS)
        .eq("tenant_id", tenantId)
        .is("deleted_at", null)
        .order("created_at", { ascending: false })
      if (window) {
        listQuery = listQuery.gte("created_at", window.startIso).lte("created_at", window.endIso)
      }
      const { data, error } = await listQuery

      if (error) {
        next(new Error(`GET /announcements: ${error.message}`))
        return
      }
      const rows = data ?? []
      const versionIds = rows
        .map((r) => r.current_version_id as string | null)
        .filter((id): id is string => !!id)

      // 版本、查閱時間、附件彼此不依賴 → 一起發出，照原順序 await（lib/parallel.ts）。
      const versionsP =
        versionIds.length > 0
          ? early(() => supabaseAdmin.from("announcement_versions").select("id, requires_signature, version_no").eq("tenant_id", tenantId).in("id", versionIds))
          : null
      const canCheckP = early(() => acksHaveCheckedAt())
      const acksP =
        selfEmpId && versionIds.length > 0
          ? early(async () =>
              supabaseAdmin
                .from("announcement_acknowledgements")
                .select((await canCheckP) ? "version_id, viewed_at, checked_at" : "version_id, viewed_at")
                .eq("tenant_id", tenantId)
                .eq("employee_id", selfEmpId)
                .in("version_id", versionIds),
            )
          : null
      const filesP = early(() => filesByVersion(tenantId, versionIds))

      const versionById = new Map<string, { requires_signature: boolean; version_no: number }>()
      if (versionsP) {
        const { data: vers, error: verErr } = await versionsP
        if (verErr) {
          next(new Error(`GET /announcements (versions): ${verErr.message}`))
          return
        }
        for (const v of vers ?? []) {
          versionById.set(v.id as string, {
            requires_signature: v.requires_signature as boolean,
            version_no: v.version_no as number,
          })
        }
      }

      // 呼叫者自己對各現行版的查閱時間（一次 in() 查詢，非 N+1）。
      const viewedAtByVersion = new Map<string, string | null>()
      const checkedAtByVersion = new Map<string, string | null>()
      const canCheck = await canCheckP
      if (acksP) {
        const { data: acks, error: ackErr } = await acksP
        if (ackErr) {
          next(new Error(`GET /announcements (acknowledgements): ${ackErr.message}`))
          return
        }
        for (const a of (acks ?? []) as unknown as Array<{ version_id: string; viewed_at: string | null; checked_at?: string | null }>) {
          viewedAtByVersion.set(a.version_id, a.viewed_at ?? null)
          checkedAtByVersion.set(a.version_id, a.checked_at ?? null)
        }
      }

      const files = await filesP

      const announcements = rows.map((r) => {
        const versionId = (r.current_version_id as string | null) ?? null
        const v = versionId ? versionById.get(versionId) : undefined
        return {
          ...r,
          requires_signature: v?.requires_signature ?? false,
          version_no: v?.version_no ?? null,
          viewed_at: versionId ? (viewedAtByVersion.get(versionId) ?? null) : null,
          // 0218：我自己打勾的時間；canCheck=false＝資料庫更新未套用，前端不顯示打勾。
          checked_at: versionId ? (checkedAtByVersion.get(versionId) ?? null) : null,
          can_check: canCheck && selfEmpId !== null && versionId !== null,
          attachments: versionId ? (files.attachments.get(versionId) ?? []) : [],
          signed_sheets: versionId ? (files.sheets.get(versionId) ?? []) : [],
        }
      })
      res.status(200).json({ announcements })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /announcements/years — 有公告的年度清單（新到舊，租戶時區；M10）。
 *
 * 前端的年份切換器要先知道有哪些年才畫得出來。年份在 SQL 端用 `date_trunc`
 * 會綁到 DB 時區，這裡改成把 created_at 撈回來在 API 端依租戶時區歸年——
 * 公告量級（一間公司數十到數百則）撈整份完全可接受，換到的是與列表一致的
 * 歸年規則（同一份 `yearWindow` 邏輯的反函式）。
 */
announcementsRouter.get(
  "/announcements/years",
  requireAuth,
  requireTenant,
  async (_req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const tz = await getTenantTimezone(tenantId)
      const { data, error } = await supabaseAdmin
        .from("announcements")
        .select("created_at")
        .eq("tenant_id", tenantId)
        .is("deleted_at", null)
      if (error) {
        next(new Error(`GET /announcements/years: ${error.message}`))
        return
      }
      const years = new Set<number>()
      for (const row of data ?? []) {
        const local = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric" }).format(
          new Date(row.created_at as string),
        )
        const y = Number(local)
        if (Number.isFinite(y)) years.add(y)
      }
      res.status(200).json({ years: [...years].sort((a, b) => b - a) })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /announcements/:id/versions — 內容版本鏈，版號由小到大。
 * 這是勞檢／訴訟時「請提出當時生效的第幾版」的答案來源。
 */
announcementsRouter.get(
  "/announcements/:id/versions",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const ann = await loadAnnouncement(tenantId, req.params.id as string)
      if (!ann) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const { data, error } = await supabaseAdmin
        .from("announcement_versions")
        .select(VERSION_COLS)
        .eq("tenant_id", tenantId)
        .eq("announcement_id", req.params.id as string)
        .order("version_no", { ascending: true })
      if (error) {
        next(new Error(`GET /announcements/${req.params.id as string}/versions: ${error.message}`))
        return
      }
      res.status(200).json({ versions: data ?? [] })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /announcements/:id/acknowledgements?versionId= — 簽收盤點（HR）。
 *
 * 回傳 signed / pending 兩份名單。**pending 才是重點**——一張紙本傳閱單
 * 傳完，沒人知道少了誰；這個端點就是要回答那個問題。
 *
 * `consentRate` 只計 kind='consent_to_change' 者：新人到職補簽
 * （'accept_on_hire'）不是「同意變更」的對象，既不進分母也不進分子。
 * 混算會讓同意率失真，而該比率正是不利益變更是否生效的關鍵事實。
 *
 * **W5（2026-09-23）**：`pending` 與 `consentRate` 只算**在職**員工——離職者
 * 沒簽是既成事實，追不回來也不該讓「還差幾個人」永遠歸不了零。已簽的列一律
 * 保留在 `signed`（那是證據，不因離職而消失）。另回 `activeEmployeeCount`
 * 讓前端能顯示客戶要的「20 個人 5 個沒簽」分母。
 */
announcementsRouter.get(
  "/announcements/:id/acknowledgements",
  requireAuth,
  requireTenant,
  requireCapability("general.announcements", "edit"),
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const ann = await loadAnnouncement(tenantId, req.params.id as string)
      if (!ann) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const versionId =
        (typeof req.query.versionId === "string" ? req.query.versionId : null) ??
        (ann.current_version_id as string | null)
      if (!versionId) {
        res.status(200).json({
          versionId: null,
          signed: [],
          pending: [],
          consentRate: null,
          activeEmployeeCount: (await activeEmployeeIds(tenantId)).length,
          checks: null,
        })
        return
      }

      const canCheck = await acksHaveCheckedAt()
      const version = (await loadVersion(tenantId, versionId)) as unknown as { requires_signature: boolean } | null
      const { data: acks, error: ackErr } = await supabaseAdmin
        .from("announcement_acknowledgements")
        .select(`id, employee_id, kind, viewed_at, signed_at, signature_sheet_id, note${canCheck ? ", checked_at" : ""}`)
        .eq("tenant_id", tenantId)
        .eq("version_id", versionId)
      if (ackErr) {
        next(new Error(`GET acknowledgements: ${ackErr.message}`))
        return
      }

      const rows = (acks ?? []) as unknown as Array<{
        id: string
        employee_id: string
        kind: string
        viewed_at: string | null
        signed_at: string | null
        signature_sheet_id: string | null
        note: string | null
        checked_at?: string | null
      }>
      // 不需簽收的公告也能打勾，打勾會長出一列；那不是「待簽」，不能算進待簽與同意率。
      const needsSignature = version?.requires_signature ?? true
      const activeIds = new Set(await activeEmployeeIds(tenantId))
      const isActive = (r: { employee_id: string }) => activeIds.has(r.employee_id)

      const signed = rows.filter((r) => r.signed_at !== null)
      // 只有在職者才算「還沒簽」。
      const pending = needsSignature ? rows.filter((r) => r.signed_at === null && isActive(r)) : []

      // 同意率只看在職者的「同意變更」那一類（見上方說明）。
      const consentRows = !needsSignature ? [] : rows.filter((r) => r.kind === "consent_to_change" && isActive(r))
      const consentRate =
        consentRows.length === 0
          ? null
          : {
              signed: consentRows.filter((r) => r.signed_at !== null).length,
              total: consentRows.length,
            }

      res
        .status(200)
        .json({
          versionId, signed, pending, consentRate, activeEmployeeCount: activeIds.size,
          // 員工線上打勾盤點（0218）：誰勾了、誰沒勾；null＝資料庫更新未套用。
          checks: canCheck ? checkStatusOf(rows, activeIds) : null,
        })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /announcements/:id/acknowledgements/seed — 對既有版本補建待簽列（HR；W5）。
 *
 * 上線一次性的補救端點：2026-09-23 之前發佈的需簽收公告，待簽列只在「員工自己開過／
 * HR 登錄」時才長出來，所以分母是錯的。這支對指定版本（預設現行版）
 * 的**全體在職員工**補齊 `consent_to_change` 待簽列，已存在的列不動（ignoreDuplicates）。
 * 不需簽收的版本回 409，免得誤建一堆永遠不會簽的列。
 */
announcementsRouter.post(
  "/announcements/:id/acknowledgements/seed",
  requireAuth,
  requireTenant,
  requireCapability("general.announcements", "edit"),
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = req.params.id as string
    try {
      const ann = await loadAnnouncement(tenantId, id)
      if (!ann) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const versionId =
        (typeof req.body?.versionId === "string" ? req.body.versionId : null) ??
        (ann.current_version_id as string | null)
      if (!versionId) {
        res.status(409).json({ error: "no_version" })
        return
      }
      const version = (await loadVersion(tenantId, versionId)) as unknown as {
        announcement_id: string
        requires_signature: boolean
      } | null
      if (!version || version.announcement_id !== id) {
        res.status(404).json({ error: "version_not_found" })
        return
      }
      if (!version.requires_signature) {
        res.status(409).json({ error: "signature_not_required" })
        return
      }

      const seeded = await seedVersionAcknowledgements(tenantId, versionId)
      const activeEmployeeCount = (await activeEmployeeIds(tenantId)).length
      if (seeded > 0) {
        await writeAuditLog({
          tenantId,
          tableName: "announcement_acknowledgements",
          recordId: versionId,
          action: "INSERT",
          newRow: { versionId, seeded, activeEmployeeCount },
          actorEmpId: await resolveEmpId(tenantId, req.auth?.userId),
          context: "POST /announcements/:id/acknowledgements/seed — 補建待簽名單",
        })
      }
      res.status(200).json({ versionId, seeded, activeEmployeeCount })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * 公告發布／進版 → 通知全體在職員工（2026-12-10 會議：站內＋員工選的通道）。best-effort：
 * enqueue 自己吞錯、名單讀不到回空陣列，發佈本身不受影響。
 */
async function notifyAnnouncement(input: {
  tenantId: string
  announcementId: string
  versionId: string
  title: string
  body: string
  requiresSignature: boolean
  isNewVersion: boolean
}): Promise<number> {
  try {
    const employeeIds = await activeEmployeeIds(input.tenantId)
    const excerpt = input.body.replace(/\s+/g, " ").trim()
    return await enqueue({
      tenantId: input.tenantId,
      employeeIds,
      type: "announcement",
      title: `${input.requiresSignature ? "公告（需簽核）" : "公告"}：${input.title}${input.isNewVersion ? "（更新版）" : ""}`,
      body: [excerpt.length > 200 ? `${excerpt.slice(0, 200)}…` : excerpt, input.requiresSignature ? "請詳閱後完成簽核。" : ""].filter(Boolean).join("\n"),
      payload: {
        announcementId: input.announcementId,
        versionId: input.versionId,
        requiresSignature: input.requiresSignature,
        recipientRole: "self",
      },
    })
  } catch (err) {
    console.error(`[announcements] notify failed: ${err instanceof Error ? err.message : String(err)}`)
    return 0
  }
}

/**
 * POST /announcements — 發佈公告（HR）。同時建立第一版（version_no = 1，
 * change_type = 'initial'）並把 current_version_id 指過去。
 */
announcementsRouter.post(
  "/announcements",
  requireAuth,
  requireTenant,
  requireCapability("general.announcements", "edit"),
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = createSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { title, body } = parsed.data
    const audience = parsed.data.audience ?? "all"

    try {
      const actorEmpId = await resolveEmpId(tenantId, req.auth?.userId)

      const { data: ann, error } = await supabaseAdmin
        .from("announcements")
        .insert({
          tenant_id: tenantId,
          title,
          body,
          audience,
          created_by: actorEmpId,
        })
        .select("id")
        .single()
      if (error || !ann) {
        next(new Error(`POST /announcements: ${error?.message}`))
        return
      }
      const announcementId = ann.id as string

      const { data: version, error: verErr } = await supabaseAdmin
        .from("announcement_versions")
        .insert({
          tenant_id: tenantId,
          announcement_id: announcementId,
          version_no: 1,
          title,
          body,
          audience,
          change_type: "initial",
          change_note: parsed.data.changeNote ?? null,
          effective_from: parsed.data.effectiveFrom ?? null,
          requires_signature: parsed.data.requiresSignature ?? false,
          is_adverse_change: parsed.data.isAdverseChange ?? false,
          content_hash: contentHashOf(title, body, audience),
          created_by_emp_id: actorEmpId,
        })
        .select("id, version_no")
        .single()
      if (verErr || !version) {
        next(new Error(`POST /announcements (version): ${verErr?.message}`))
        return
      }

      await supabaseAdmin
        .from("announcements")
        .update({ current_version_id: version.id })
        .eq("tenant_id", tenantId)
        .eq("id", announcementId)

      // W5：需簽收的版本一發佈就把**全體在職員工**的待簽列建出來，
      // 「20 個人 5 個沒簽」才有分母。best-effort，失敗不影響發佈本身。
      const seeded = (parsed.data.requiresSignature ?? false)
        ? await seedVersionAcknowledgements(tenantId, version.id as string)
        : 0

      await writeAuditLog({
        tenantId,
        tableName: "announcements",
        recordId: announcementId,
        action: "INSERT",
        newRow: { title, body, audience, versionNo: 1 },
        actorEmpId,
        context: "POST /announcements",
      })

      const notified = await notifyAnnouncement({
        tenantId,
        announcementId,
        versionId: version.id as string,
        title,
        body,
        requiresSignature: parsed.data.requiresSignature ?? false,
        isNewVersion: false,
      })
      res.status(201).json({
        id: announcementId,
        versionId: version.id,
        versionNo: version.version_no,
        seeded,
        notified,
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * PATCH /announcements/:id — **發新版**，不再就地覆寫（模組二第 2 條）。
 *
 * 舊版的 effective_to 補上、新版 version_no + 1，本表的快取欄位同步更新，
 * 既有列表查詢維持不變。省略內容三欄即代表條款未改（跨年度進版）。
 */
announcementsRouter.patch(
  "/announcements/:id",
  requireAuth,
  requireTenant,
  requireCapability("general.announcements", "edit"),
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = req.params.id as string
    const parsed = updateSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    try {
      const ann = await loadAnnouncement(tenantId, id)
      if (!ann) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const actorEmpId = await resolveEmpId(tenantId, req.auth?.userId)

      const { data: latest, error: latestErr } = await supabaseAdmin
        .from("announcement_versions")
        .select("id, version_no, requires_signature, is_adverse_change")
        .eq("tenant_id", tenantId)
        .eq("announcement_id", id)
        .order("version_no", { ascending: false })
        .limit(1)
        .maybeSingle()
      if (latestErr) {
        next(new Error(`PATCH /announcements/${id} (latest): ${latestErr.message}`))
        return
      }

      const title = parsed.data.title ?? (ann.title as string)
      const body = parsed.data.body ?? (ann.body as string)
      const audience = parsed.data.audience ?? (ann.audience as string)
      const nextNo = (latest?.version_no ?? 0) + 1
      const effectiveFrom = parsed.data.effectiveFrom ?? null

      const requiresSignature = parsed.data.requiresSignature ?? (latest?.requires_signature ?? false)

      const { data: version, error: verErr } = await supabaseAdmin
        .from("announcement_versions")
        .insert({
          tenant_id: tenantId,
          announcement_id: id,
          version_no: nextNo,
          title,
          body,
          audience,
          change_type: parsed.data.changeType ?? "amendment",
          change_note: parsed.data.changeNote ?? null,
          effective_from: effectiveFrom,
          // 未指定時沿用前一版：這兩個旗標是文件的性質，不會因為改一行字就消失。
          requires_signature: requiresSignature,
          is_adverse_change: parsed.data.isAdverseChange ?? false,
          content_hash: contentHashOf(title, body, audience),
          created_by_emp_id: actorEmpId,
        })
        .select("id, version_no")
        .single()
      if (verErr || !version) {
        next(new Error(`PATCH /announcements/${id} (version): ${verErr?.message}`))
        return
      }

      // 舊版收尾：新版生效日即舊版失效日（未給則以今天計）。
      if (latest?.id) {
        await supabaseAdmin
          .from("announcement_versions")
          .update({ effective_to: effectiveFrom ?? new Date().toISOString().slice(0, 10) })
          .eq("tenant_id", tenantId)
          .eq("id", latest.id)
      }

      // 附加檔跟著帶到新版：在切換現行版之前做，失敗就不切換，避免員工看到「附件不見了」的新版。
      const previousVersionId = ann.current_version_id as string | null
      const attachmentsCarried = previousVersionId ? await carryAttachments(tenantId, previousVersionId, version.id as string) : 0

      const { error: cacheErr } = await supabaseAdmin
        .from("announcements")
        .update({
          title,
          body,
          audience,
          current_version_id: version.id,
          updated_at: new Date().toISOString(),
        })
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .is("deleted_at", null)
      if (cacheErr) {
        next(new Error(`PATCH /announcements/${id}: ${cacheErr.message}`))
        return
      }

      // W5：新版是新的簽收對象——待簽列要對新版重建（舊版的簽名不會自動繼承，
      // 這正是「進版＝重新徵求同意」的意思）。
      const seeded = requiresSignature
        ? await seedVersionAcknowledgements(tenantId, version.id as string)
        : 0

      await writeAuditLog({
        tenantId,
        tableName: "announcements",
        recordId: id,
        action: "UPDATE",
        oldRow: { title: ann.title, body: ann.body, audience: ann.audience },
        newRow: { title, body, audience, versionNo: nextNo, seeded },
        actorEmpId,
        context: "PATCH /announcements/:id",
      })

      const notified = await notifyAnnouncement({
        tenantId,
        announcementId: id,
        versionId: version.id as string,
        title,
        body,
        requiresSignature,
        isNewVersion: true,
      })
      res.status(200).json({ id, versionId: version.id, versionNo: version.version_no, seeded, notified, attachmentsCarried })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * DELETE /announcements/:id — HR admin 註銷一則公告（**軟刪除**）。
 *
 * 公告與規章是勞資爭議的證據（施行細則 §37 的揭示／發給義務、以及爭議時
 * 「當時公告的是哪一版」的舉證），客戶亦明文要求保留 5~7 年追溯期。
 * 因此不做實體刪除：寫入 deleted_at / deleted_by_emp_id / delete_reason，
 * 列表與 PATCH 以 `deleted_at IS NULL` 過濾。`reason` 必填。
 * 版本鏈與簽收紀錄一律保留。
 * DB 層另有 sql/0018 的 no_hard_delete trigger 兜底。
 */
announcementsRouter.delete(
  "/announcements/:id",
  requireAuth,
  requireTenant,
  requireCapability("general.announcements", "edit"),
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = req.params.id as string

    const parsed = deleteAnnouncementSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "reason_required", details: parsed.error.flatten() })
      return
    }

    try {
      const actorEmpId = await resolveEmpId(tenantId, req.auth?.userId)

      const { data, error } = await supabaseAdmin
        .from("announcements")
        .update({
          deleted_at: new Date().toISOString(),
          deleted_by_emp_id: actorEmpId,
          delete_reason: parsed.data.reason,
        })
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .is("deleted_at", null)
        .select("id")
        .maybeSingle()

      if (error) {
        next(new Error(`DELETE /announcements/${id}: ${error.message}`))
        return
      }
      if (!data) {
        // 不存在、跨租戶、或已註銷 —— 一律 404，不洩漏哪一種。
        res.status(404).json({ error: "not_found" })
        return
      }

      await writeAuditLog({
        tenantId,
        tableName: "announcements",
        recordId: id,
        action: "UPDATE",
        newRow: { deleted: true, reason: parsed.data.reason },
        actorEmpId,
        context: "DELETE /announcements/:id (soft)",
      })

      res.status(200).json({ id: data.id })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /announcement-versions/:vid/sheets — 上傳該版的紙本簽名單掃描檔（HR）。
 *
 * **加一份新的（sheet_no + 1），不是覆蓋舊的。** 客戶原文寫「更新掃描檔」，
 * 照字面覆蓋會失去「某時點誰已簽」的時間切片，且紙本若毀損即無從還原。
 * 本端點不動 announcement_versions——補簽不是內容進版。
 */
announcementsRouter.post(
  "/announcement-versions/:vid/sheets",
  requireAuth,
  requireTenant,
  requireCapability("general.announcements", "edit"),
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const vid = req.params.vid as string
    const parsed = sheetUploadSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    try {
      const version = await loadVersion(tenantId, vid)
      if (!version) {
        res.status(404).json({ error: "not_found" })
        return
      }

      let bytes: Buffer
      try {
        bytes = Buffer.from(parsed.data.dataBase64, "base64")
      } catch {
        res.status(400).json({ error: "invalid_base64" })
        return
      }
      if (bytes.length === 0 || bytes.length > MAX_SHEET_BYTES) {
        res.status(413).json({ error: "file_too_large", maxBytes: MAX_SHEET_BYTES })
        return
      }

      const { count, error: countErr } = await supabaseAdmin
        .from("announcement_signature_sheets")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", tenantId)
        .eq("version_id", vid)
      if (countErr) {
        next(new Error(`POST sheets (count): ${countErr.message}`))
        return
      }
      const sheetNo = (count ?? 0) + 1

      // Storage key 必須 ASCII-safe；真實（可能是中文的）檔名存在 DB 列。
      const ext = (parsed.data.fileName.match(/\.[A-Za-z0-9]{1,8}$/) ?? [""])[0]
      const path = `${tenantId}/${vid}/${crypto.randomUUID()}${ext}`
      const { error: upErr } = await supabaseAdmin.storage
        .from(SHEET_BUCKET)
        .upload(path, bytes, { contentType: parsed.data.contentType })
      if (upErr) {
        next(new Error(`POST sheets (upload): ${upErr.message}`))
        return
      }

      const actorEmpId = await resolveEmpId(tenantId, req.auth?.userId)
      const hasVisibility = await sheetsHaveVisibility()
      const { data: row, error: insErr } = await supabaseAdmin
        .from("announcement_signature_sheets")
        .insert({
          tenant_id: tenantId,
          version_id: vid,
          sheet_no: sheetNo,
          file_name: parsed.data.fileName,
          storage_path: path,
          size_bytes: bytes.length,
          content_type: parsed.data.contentType,
          content_hash: crypto.createHash("sha256").update(bytes).digest("hex"),
          note: parsed.data.note ?? null,
          uploaded_by_emp_id: actorEmpId,
          ...(hasVisibility ? { employee_visible: parsed.data.employeeVisible ?? false } : {}),
        })
        .select("id, sheet_no")
        .single()
      if (insErr || !row) {
        // 索引寫入失敗就別留下孤兒 blob。
        await supabaseAdmin.storage.from(SHEET_BUCKET).remove([path])
        next(new Error(`POST sheets (insert): ${insErr?.message}`))
        return
      }

      await writeAuditLog({
        tenantId,
        tableName: "announcement_signature_sheets",
        recordId: row.id as string,
        action: "INSERT",
        newRow: { versionId: vid, sheetNo: row.sheet_no, fileName: parsed.data.fileName },
        actorEmpId,
        context: "POST /announcement-versions/:vid/sheets",
      })

      res.status(201).json({ id: row.id, sheetNo: row.sheet_no, sizeBytes: bytes.length })
    } catch (err) {
      next(err)
    }
  },
)

/** GET /announcement-versions/:vid/sheets — 該版所有掃描檔（含短效期 signed URL）。 */
announcementsRouter.get(
  "/announcement-versions/:vid/sheets",
  requireAuth,
  requireTenant,
  requireCapability("general.announcements", "edit"),
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const vid = req.params.vid as string
    try {
      const { data, error } = await supabaseAdmin
        .from("announcement_signature_sheets")
        .select("*")
        .eq("tenant_id", tenantId)
        .eq("version_id", vid)
        .order("sheet_no", { ascending: true })
      if (error) {
        next(new Error(`GET sheets: ${error.message}`))
        return
      }
      const sheets = await Promise.all(
        (data ?? []).map(async (r) => {
          const { data: signed } = await supabaseAdmin.storage
            .from(SHEET_BUCKET)
            .createSignedUrl(r.storage_path as string, 3600)
          return {
            id: r.id,
            sheetNo: r.sheet_no,
            fileName: r.file_name,
            sizeBytes: r.size_bytes,
            contentType: r.content_type,
            contentHash: r.content_hash,
            note: r.note,
            uploadedAt: r.uploaded_at,
            /** null＝0218 未套用，還不能開放給員工看。 */
            employeeVisible: (r.employee_visible as boolean | undefined) ?? null,
            url: signed?.signedUrl ?? null,
          }
        }),
      )
      res.status(200).json({ sheets })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /announcement-versions/:vid/acknowledge — 登錄簽收。
 *
 * 兩種用法：
 *   • 員工自己呼叫（body 不帶 employeeId）→ 只寫 `viewed_at`。
 *     這是**被動查閱紀錄**，不是客戶排斥的「線上勾選同意」；
 *     它證明「已發給且可取得」，滿足施行細則 §37 的法定義務。
 *   • HR 呼叫並帶 employeeId → 登錄**紙本簽署**，寫 `signed_at`
 *     （必須人工輸入實際簽署日：傳閱單頂上是公告日期，新人數月後在後續
 *     欄位補簽，那張紙不記錄他何時簽）。
 *
 * `kind` 決定這個簽名的法律性質，預設 'consent_to_change'；新人到職應帶
 * 'accept_on_hire'（建立員工時自動建立）。
 */
announcementsRouter.post(
  "/announcement-versions/:vid/acknowledge",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const vid = req.params.vid as string
    const parsed = acknowledgeSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    try {
      const selfEmpId = await resolveEmpId(tenantId, req.auth?.userId)
      if (!selfEmpId) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }

      // 代他人登錄＝紙本簽署，僅 HR 可為之。
      const targetEmpId = parsed.data.employeeId ?? selfEmpId
      if (targetEmpId !== selfEmpId) {
        const { data: me, error: meErr } = await supabaseAdmin
          .from("employees")
          .select("role, status")
          .eq("tenant_id", tenantId)
          .eq("id", selfEmpId)
          .maybeSingle()
        if (meErr) {
          next(new Error(`POST acknowledge (role): ${meErr.message}`))
          return
        }
        // 有效角色：非在職降成 employee（lib/actor-status.ts）。
        // 權限矩陣 general.announcements 達「可編輯」者（預設＝總務行政）同樣可登錄紙本簽署——
        // 其餘公告管理端點都看矩陣，只有這支寫死 HR 角色，總務按「登錄簽署」會 403。
        if (
          !["hr_admin", "platform_admin"].includes(actorRoleOf(selfEmpId, (me?.role as string) ?? "", (me as { status?: string | null } | null)?.status)) &&
          !(await callerCapability(tenantId, req.auth?.userId, "general.announcements", "edit"))
        ) {
          res.status(403).json({ error: "hr_admin_required" })
          return
        }
      }

      const version = await loadVersion(tenantId, vid)
      if (!version) {
        res.status(404).json({ error: "not_found" })
        return
      }

      const isPaperSignature = parsed.data.employeeId !== undefined
      const now = new Date().toISOString()

      const { data: existing, error: exErr } = await supabaseAdmin
        .from("announcement_acknowledgements")
        .select("id, viewed_at, signed_at")
        .eq("tenant_id", tenantId)
        .eq("version_id", vid)
        .eq("employee_id", targetEmpId)
        .maybeSingle()
      if (exErr) {
        next(new Error(`POST acknowledge (load): ${exErr.message}`))
        return
      }

      const row: Record<string, unknown> = {
        tenant_id: tenantId,
        version_id: vid,
        employee_id: targetEmpId,
        kind: parsed.data.kind ?? "consent_to_change",
      }
      if (isPaperSignature) {
        row.signed_at = parsed.data.signedAt ?? now
        if (parsed.data.signatureSheetId) row.signature_sheet_id = parsed.data.signatureSheetId
        if (parsed.data.note) row.note = parsed.data.note
        // 已有的查閱時間不因登錄紙本簽署而被清掉。
        if (existing?.viewed_at) row.viewed_at = existing.viewed_at
      } else {
        // **只記第一次查閱。** 「已發給且可取得」的證據是初次送達的時點，
        // 用最近一次覆蓋會把那個時點洗掉。員工端每次開首頁都會呼叫本端點，
        // 若不保留首次時間，viewed_at 會永遠是「剛剛」而失去舉證價值。
        row.viewed_at = existing?.viewed_at ?? now
        if (existing?.signed_at) row.signed_at = existing.signed_at
      }

      const { data, error } = await supabaseAdmin
        .from("announcement_acknowledgements")
        .upsert(row, { onConflict: "tenant_id,version_id,employee_id" })
        .select("id, employee_id, kind, viewed_at, signed_at")
        .single()
      if (error || !data) {
        next(new Error(`POST acknowledge: ${error?.message}`))
        return
      }

      if (isPaperSignature) {
        await writeAuditLog({
          tenantId,
          tableName: "announcement_acknowledgements",
          recordId: data.id as string,
          action: "UPDATE",
          newRow: { versionId: vid, employeeId: targetEmpId, signedAt: row.signed_at },
          actorEmpId: selfEmpId,
          context: "POST /announcement-versions/:vid/acknowledge (paper)",
        })
      }

      res.status(200).json({ acknowledgement: data })
    } catch (err) {
      next(err)
    }
  },
)
