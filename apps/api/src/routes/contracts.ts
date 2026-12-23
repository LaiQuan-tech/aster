import { rejectIfLocked } from "../services/project-lock.js"
import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { writeAuditLog } from "../services/audit.js"
import { canSeeContractDocs, loadProjectScope } from "../services/project-scope.js"
import {
  DOC_TYPES,
  OUR_ROLES,
  STAMP_DUTY_FLAGS,
  DEFAULT_STAMP_DUTY_RATE,
  DEFAULT_LOOKBACK_YEARS,
  computeStampDuty,
  resolveStampDutyRequired,
} from "../services/stamp-duty.js"
import { recomputeBillings } from "../services/billing-store.js"
import {
  ackCovers,
  invoicedAckOf,
  invoicedChangeConflictBody,
  invoicedRaceBody,
  planInvoicedChanges,
  predictContractTotal,
  recordInvoicedChanges,
  verifyInvoicedAfterWrite,
  type InvoicedPlan,
} from "../services/invoiced-guard.js"
import { recomputeDraftRunsAfterWrite } from "../services/project-bonus-recompute.js"
import {
  loadMainContract,
  serializeMainContract,
  upsertMainContract,
  adoptableLegacyContract,
  MainContractGoneError,
} from "../services/main-contract.js"
import { withApplicationVersioning } from "../services/application-versions.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { OUR_CONTRACT_ROLES } from "../lib/contract-role.js"
import { logger } from "../lib/logger.js"
import { switchQuotationSignedOn } from "../services/project-money.js"
import { todayKey } from "../lib/tz.js"

export const contractsRouter = Router()

// ⚠️ 單一字串常值，不可用 + 相接——supabase-js 從字串常值推列型別。
const CONTRACT_COLS =
  "id, tenant_id, project_id, doc_type, our_role, title, counterparty, amount, is_primary, signed_on, version, supersedes_id, copies, stamp_duty_required, stamp_duty_rate, stamp_duty_amount, stamp_duty_paid_on, stamp_duty_note, content_note, created_by_emp_id, created_at, deleted_at"

type ContractRow = {
  id: string
  project_id: string
  doc_type: string
  our_role: string
  title: string
  counterparty: string | null
  amount: string | null
  is_primary: boolean
  signed_on: string | null
  version: number
  supersedes_id: string | null
  copies: number
  stamp_duty_required: string
  stamp_duty_rate: string | null
  stamp_duty_amount: string | null
  stamp_duty_paid_on: string | null
  stamp_duty_note: string | null
  /** 合約內容／說明（0930 會議）。只有 canSeeContractDocs 的人讀得到，見 serialize()。 */
  content_note: string | null
  created_at: string
}

const dateRe = /^\d{4}-\d{2}-\d{2}$/

const createSchema = z.object({
  docType: z.enum(DOC_TYPES),
  ourRole: z.enum(OUR_ROLES).optional(),
  title: z.string().trim().min(1).max(200),
  counterparty: z.string().trim().max(200).nullish(),
  /** 追加減帳可以是負數（減帳）。 */
  amount: z.number().nullish(),
  signedOn: z.string().regex(dateRe).nullish(),
  copies: z.number().int().min(1).max(50).optional(),
  supersedesId: z.string().uuid().nullish(),
  stampDutyRequired: z.enum(STAMP_DUTY_FLAGS).optional(),
  /** 補登舊約時指定當年度費率——費率凍結在列上，不查當下設定。 */
  stampDutyRate: z.number().min(0).max(1).nullish(),
  stampDutyPaidOn: z.string().regex(dateRe).nullish(),
  stampDutyNote: z.string().trim().max(2000).nullish(),
  /** 合約內容／說明。只有 HR／該案 lead／經理與主辦成員能寫（無權帶了回 403 forbidden_contract_content）。 */
  contentNote: z.string().trim().max(2000).nullish(),
})

const updateSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    counterparty: z.string().trim().max(200).nullable().optional(),
    amount: z.number().nullable().optional(),
    signedOn: z.string().regex(dateRe).nullable().optional(),
    copies: z.number().int().min(1).max(50).optional(),
    // B1：貼花方式（我方貼／對方貼／各自貼）常常是簽約後才確認，開放可改；
    // 下面 touchesDuty 會連同稅額一起重算，不會留下舊結論。
    ourRole: z.enum(OUR_ROLES).optional(),
    stampDutyRequired: z.enum(STAMP_DUTY_FLAGS).optional(),
    stampDutyRate: z.number().min(0).max(1).nullable().optional(),
    stampDutyPaidOn: z.string().regex(dateRe).nullable().optional(),
    stampDutyNote: z.string().trim().max(2000).nullable().optional(),
    /** 合約內容／說明；帶 null 或空字串＝清空。權限同 createSchema。 */
    contentNote: z.string().trim().max(2000).nullable().optional(),
    // docType 刻意不可改：決定課不課稅的文件分類（契據／報價單），改了等於
    // 把契據冒充報價單（或反過來）。要改請作廢後重立一件。
  })
  .refine((b) => Object.keys(b).length > 0, { message: "no fields to update" })

const deleteSchema = z.object({
  reason: z.string().trim().min(1).max(500),
})

function num(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null
  const n = typeof v === "number" ? v : parseFloat(v)
  return Number.isFinite(n) ? n : null
}

/** 合約內容欄位：空字串（trim 後）視同清空，一律存 null。 */
function noteOf(v: string | null | undefined): string | null {
  const t = v?.trim()
  return t ? t : null
}

/**
 * `canSeeContent`＝呼叫者是否能看合約內容欄位（canSeeContractDocs：HR／該案 lead／經理與主辦成員）。
 * 合約列本身是 finance 範圍（含會計與部門主管，他們要對金額與印花稅）；內容欄位比 finance 窄，
 * 看不到的人收到 null——不是省略欄位，前端分不出「沒填」與「看不到」時靠 documents 回應的
 * canSeeContractDocs 旗標。
 */
function serialize(row: ContractRow, canSeeContent: boolean) {
  return {
    id: row.id,
    projectId: row.project_id,
    docType: row.doc_type,
    ourRole: row.our_role,
    title: row.title,
    counterparty: row.counterparty,
    amount: num(row.amount),
    isPrimary: row.is_primary,
    signedOn: row.signed_on,
    version: row.version,
    supersedesId: row.supersedes_id,
    copies: row.copies,
    stampDutyRequired: row.stamp_duty_required,
    stampDutyRate: num(row.stamp_duty_rate),
    stampDutyAmount: num(row.stamp_duty_amount),
    stampDutyPaidOn: row.stamp_duty_paid_on,
    stampDutyNote: row.stamp_duty_note,
    contentNote: canSeeContent ? (row.content_note ?? null) : null,
    createdAt: row.created_at,
    /** 衍生：依 docType + ourRole + 人工覆寫判定的最終結論。 */
    dutiable: resolveStampDutyRequired({
      docType: row.doc_type,
      ourRole: row.our_role,
      flag: row.stamp_duty_required,
    }),
  }
}

/** 租戶的印花稅預設值（新建合約時用）。沒有設定列就回內建預設。 */
async function tenantStampDutyDefaults(tenantId: string) {
  const { data, error } = await supabaseAdmin
    .from("project_settings")
    .select("stamp_duty_rate, stamp_duty_lookback_years")
    .eq("tenant_id", tenantId)
    .maybeSingle()
  if (error) throw new Error(`tenantStampDutyDefaults: ${error.message}`)
  return {
    rate: data ? Number(data.stamp_duty_rate) : DEFAULT_STAMP_DUTY_RATE,
    lookbackYears: data ? Number(data.stamp_duty_lookback_years) : DEFAULT_LOOKBACK_YEARS,
  }
}

// ── GET /projects/:id/contracts ───────────────────────────────────────
contractsRouter.get(
  "/projects/:id/contracts",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    try {
      const scope = await loadProjectScope(tenantId, userId, req.params.id as string)
      if (!scope.ok) {
        res.status(scope.status).json({ error: scope.error })
        return
      }
      if (!scope.finance) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const { data, error } = await supabaseAdmin
        .from("contracts")
        .select(CONTRACT_COLS)
        .eq("tenant_id", tenantId)
        .eq("project_id", req.params.id as string)
        .is("deleted_at", null)
        .order("signed_on", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false })
      if (error) {
        next(new Error(`GET /projects/${req.params.id}/contracts: ${error.message}`))
        return
      }
      const canSeeContent = await canSeeContractDocs(tenantId, scope.self, scope.project)
      res.status(200).json({ contracts: (data ?? []).map((r) => serialize(r as ContractRow, canSeeContent)) })
    } catch (err) {
      next(err)
    }
  },
)

const mainContractSchema = z.object({
  amount: z.number().finite().nonnegative().max(1e15),
  title: z.string().trim().min(1).max(200).nullish(),
  counterparty: z.string().trim().max(200).nullish(),
  signedOn: z.string().regex(dateRe).nullish(),
  copies: z.number().int().min(1).max(50).optional(),
})

// ── GET/PUT /projects/:id/main-contract — 專案正式合約金額唯一來源 ─────
contractsRouter.get(
  "/projects/:id/main-contract",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) return res.status(401).json({ error: "unauthorized" })
    try {
      const scope = await loadProjectScope(tenantId, userId, req.params.id as string)
      if (!scope.ok) return res.status(scope.status).json({ error: scope.error })
      if (!scope.finance) return res.status(403).json({ error: "forbidden" })
      const contract = await loadMainContract(tenantId, req.params.id as string)
      res.status(200).json({ contract: contract ? serializeMainContract(contract) : null })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * 合約金額變動前的「已開票期別」守門（2026-11-18）：預測新分母下已開票未請款期別的有效金額，會變 → 409
 * invoiced_amount_would_change；帶 acknowledgeInvoicedChange＋invoicedChangeReason＋acknowledgedChanges（與重新試算一致）才放行。
 * 回傳 null＝已回應（呼叫端直接 return）；否則回傳寫入後要用的守門結果（見 afterInvoicedWrite）。
 */
type ContractGuard = { projectId: string; plan: InvoicedPlan; reason: string | null }
/** 守門時使用者確認過的已開票期別：重算時才准改它們的金額（其餘已開票期別 recomputeBillings 會跳過）。 */
function allowedInvoiced(guard: ContractGuard | null | undefined): { allowInvoicedIds: string[] } {
  return { allowInvoicedIds: guard?.reason ? guard.plan.changes.map((c) => c.billingId) : [] }
}
async function guardInvoicedByContract(
  req: Request,
  res: Response,
  tenantId: string,
  projectId: string,
  mutate: Parameters<typeof predictContractTotal>[2],
): Promise<ContractGuard | null> {
  const ack = invoicedAckOf(req.body)
  if ("error" in ack) {
    res.status(400).json({ error: ack.error })
    return null
  }
  const total = await predictContractTotal(tenantId, projectId, mutate)
  const plan = await planInvoicedChanges(tenantId, projectId, { total })
  if (plan.changes.length > 0 && !ackCovers(ack, plan.changes)) {
    res.status(409).json(invoicedChangeConflictBody(plan.changes))
    return null
  }
  return { projectId, plan, reason: plan.changes.length > 0 && ackCovers(ack, plan.changes) ? ack.reason : null }
}

/**
 * 寫入＋重算之後：確認放行的變動記備註與稽核；再檢查競態（預測之後有人開票或改期程）。
 * 有競態 → 已回 409 conflict_retry（committed: true），回傳 false，呼叫端直接 return。
 */
async function afterInvoicedWrite(res: Response, tenantId: string, guard: ContractGuard, actorEmpId: string, context: string): Promise<boolean> {
  const allowed = guard.reason ? guard.plan.changes : []
  if (guard.reason) await recordInvoicedChanges(tenantId, allowed, guard.reason, actorEmpId, `${context}（確認已開票期別金額變動）`)
  const raced = await verifyInvoicedAfterWrite(tenantId, guard.projectId, guard.plan, allowed, actorEmpId, context)
  if (raced.length > 0) {
    res.status(409).json(invoicedRaceBody(raced))
    return false
  }
  return true
}

contractsRouter.put(
  "/projects/:id/main-contract",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) return res.status(401).json({ error: "unauthorized" })
    const parsed = mainContractSchema.safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    try {
      const scope = await loadProjectScope(tenantId, userId, req.params.id as string)
      if (!scope.ok) return res.status(scope.status).json({ error: scope.error })
      if (!scope.finance) return res.status(403).json({ error: "forbidden" })
      if (rejectIfLocked(res, scope.project)) return
      // 已開票期別守門：主合約金額變了，分母跟著變。
      const projectId = req.params.id as string
      const existingMain = await loadMainContract(tenantId, projectId)
      const legacy = existingMain ? null : await adoptableLegacyContract(tenantId, projectId)
      const guard = await guardInvoicedByContract(req, res, tenantId, projectId, (rows) => {
        const targetId = existingMain?.id ?? legacy?.id ?? null
        if (targetId) return rows.map((r) => (r.id === targetId ? { ...r, amount: parsed.data.amount, is_primary: true } : r))
        return [...rows, { id: "__new_main__", doc_type: "contract", our_role: "contractor", amount: parsed.data.amount, is_primary: true }]
      })
      if (!guard) return
      // 2026-11-10 申請單版本：合約金額（未稅）有變 → 同一流程內建版（services/application-versions.ts）。
      let contract: Awaited<ReturnType<typeof upsertMainContract>>
      let versioning: Awaited<ReturnType<typeof withApplicationVersioning>>["versioning"]
      try {
        ;({ result: contract, versioning } = await withApplicationVersioning(
          { tenantId, projectId: req.params.id as string, empId: scope.self.id, source: "PUT /projects/:id/main-contract" },
          () => upsertMainContract(tenantId, req.params.id as string, scope.self.id, parsed.data, allowedInvoiced(guard)),
        ))
      } catch (err) {
        // 讀到之後主合約（或整個專案）被刪除：0 列更新 → 404（2026-11-12 驗收；原本 .single() 會 500）。
        if (err instanceof MainContractGoneError) {
          return res.status(404).json({ error: "not_found", message: "主合約已被刪除（或專案已刪除），請重新整理" })
        }
        throw err
      }
      if (!(await afterInvoicedWrite(res, tenantId, guard, scope.self.id, "PUT /projects/:id/main-contract"))) return
      // 分潤改版 #3：合約額變動 → 草稿獎金批次重算（best-effort）。
      await recomputeDraftRunsAfterWrite(tenantId, [req.params.id as string], "PUT /projects/:id/main-contract")
      res.status(200).json({ contract: serializeMainContract(contract), applicationVersion: versioning })
    } catch (err) {
      next(err)
    }
  },
)

// ── POST /projects/:id/contracts ──────────────────────────────────────
contractsRouter.post(
  "/projects/:id/contracts",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = createSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const scope = await loadProjectScope(tenantId, userId, req.params.id as string)
      if (!scope.ok) {
        res.status(scope.status).json({ error: scope.error })
        return
      }
      if (!scope.finance) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      if (rejectIfLocked(res, scope.project)) return
      const b = parsed.data
      // 合約內容欄位只有 canSeeContractDocs 的人能寫（會計與部門主管有 finance、能建合約列，
      // 但帶內容欄位進來 → 403；看不到的欄位也不讓他們寫）。
      const canSeeContent = await canSeeContractDocs(tenantId, scope.self, scope.project)
      const contentNote = noteOf(b.contentNote)
      if (contentNote !== null && !canSeeContent) {
        res.status(403).json({ error: "forbidden_contract_content" })
        return
      }
      const superseded = b.supersedesId ? await loadSupersededContract(tenantId, b.supersedesId) : null
      if (superseded?.isPrimary) {
        res.status(409).json({ error: "primary_contract_requires_main_endpoint" })
        return
      }
      const ourRole = b.ourRole ?? "contractor"
      const flag = b.stampDutyRequired ?? "auto"
      const dutiable = resolveStampDutyRequired({ docType: b.docType, ourRole, flag })

      // 費率凍結：取 body 指定值（補登舊約），否則取租戶當下設定。
      const defaults = await tenantStampDutyDefaults(tenantId)
      const rate = b.stampDutyRate ?? defaults.rate
      const copies = b.copies ?? 1
      const duty = dutiable ? computeStampDuty({ amount: b.amount ?? null, rate, copies }) : null

      // 已開票期別守門：新增合約／追加減會改變分母。
      const guard = await guardInvoicedByContract(req, res, tenantId, req.params.id as string, (rows) => [
        ...rows,
        { id: "__new__", doc_type: b.docType, our_role: ourRole, amount: b.amount ?? null, is_primary: false, signed_on: b.signedOn ?? null },
      ])
      if (!guard) return
      // 2026-11-10 申請單版本：新增合約／追加減／報價單讓銷售金額（未稅）變了 → 同一流程內建版。
      const { result: inserted, versioning } = await withApplicationVersioning(
        { tenantId, projectId: req.params.id as string, empId: scope.self.id, source: "POST /projects/:id/contracts" },
        async () => {
          const { data, error } = await supabaseAdmin
            .from("contracts")
            .insert({
              tenant_id: tenantId,
              project_id: req.params.id,
              doc_type: b.docType,
              our_role: ourRole,
              title: b.title,
              counterparty: b.counterparty ?? null,
              amount: b.amount ?? null,
              signed_on: b.signedOn ?? null,
              copies,
              supersedes_id: b.supersedesId ?? null,
              // 改版：新列的 version = 被取代那列 + 1。
              version: superseded ? superseded.version + 1 : 1,
              stamp_duty_required: flag,
              // 不應貼花就不存費率，免得清單誤以為算過。
              stamp_duty_rate: dutiable ? rate : null,
              stamp_duty_amount: duty,
              stamp_duty_paid_on: b.stampDutyPaidOn ?? null,
              stamp_duty_note: b.stampDutyNote ?? null,
              content_note: contentNote,
              created_by_emp_id: scope.self.id,
            })
            .select(CONTRACT_COLS)
            .single()
          if (error || !data) return { error: new Error(`POST /projects/${req.params.id}/contracts: ${error?.message}`) }
          // 合約金額是分期請款的分母（模組四第 4 條）。新增／追加後期程就過時了，
          // 這裡重算，否則使用者要自己回去按一次存檔才會更新。
          await recomputeBillings(tenantId, req.params.id as string, allowedInvoiced(guard))
          return { data }
        },
      )
      if ("error" in inserted) {
        next(inserted.error)
        return
      }
      const data = inserted.data
      if (!(await afterInvoicedWrite(res, tenantId, guard, scope.self.id, "POST /projects/:id/contracts"))) return
      // 分潤改版 #3：新增合約／追加減（change_order）→ 草稿獎金批次重算（best-effort）。
      await recomputeDraftRunsAfterWrite(tenantId, [req.params.id as string], "POST /projects/:id/contracts")
      res.status(201).json({ contract: serialize(data as ContractRow, canSeeContent), applicationVersion: versioning })
    } catch (err) {
      next(err)
    }
  },
)

async function loadSupersededContract(
  tenantId: string,
  supersedesId: string,
): Promise<{ version: number; isPrimary: boolean } | null> {
  const { data } = await supabaseAdmin
    .from("contracts")
    .select("version, is_primary")
    .eq("tenant_id", tenantId)
    .eq("id", supersedesId)
    .maybeSingle()
  return data ? { version: Number(data.version), isPrimary: data.is_primary === true } : null
}

/** 本案有未作廢、我方承攬的合約書（有主約時報價單不進分母）。 */
async function projectHasContractDoc(tenantId: string, projectId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("contracts")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("project_id", projectId)
    .eq("doc_type", "contract")
    .in("our_role", OUR_CONTRACT_ROLES)
    .is("deleted_at", null)
    .limit(1)
  if (error) throw new Error(`projectHasContractDoc: ${error.message}`)
  return (data ?? []).length > 0
}

// ── PATCH /contracts/:id ──────────────────────────────────────────────
contractsRouter.patch(
  "/contracts/:id",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = updateSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const { data: current, error: loadError } = await supabaseAdmin
        .from("contracts")
        .select(CONTRACT_COLS)
        .eq("tenant_id", tenantId)
        .eq("id", req.params.id as string)
        .is("deleted_at", null)
        .maybeSingle()
      if (loadError) {
        next(new Error(`PATCH /contracts/${req.params.id}: ${loadError.message}`))
        return
      }
      if (!current) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const row = current as ContractRow
      const scope = await loadProjectScope(tenantId, userId, row.project_id)
      if (!scope.ok) {
        res.status(scope.status).json({ error: scope.error })
        return
      }
      if (!scope.finance) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      // 舊階段鎖定：金額、我方角色、簽訂日（換掉最新報價單）都會改變合約總額；貼花與備註不影響，仍可改。
      const locksAmount =
        (parsed.data.amount !== undefined && parsed.data.amount !== num(row.amount)) ||
        (parsed.data.ourRole !== undefined && parsed.data.ourRole !== row.our_role) ||
        (parsed.data.signedOn !== undefined && parsed.data.signedOn !== row.signed_on)
      if (locksAmount && rejectIfLocked(res, scope.project)) return
      if (row.is_primary) {
        // 主合約的金額／名稱等一律走 main-contract 端點（單一來源）；貼花欄位與「合約內容／說明」
        // 不影響金額，可在這裡改——內容欄位最該寫在主合約上，擋掉就沒地方寫了。
        const primaryEditableFields = new Set(["stampDutyRequired", "stampDutyPaidOn", "stampDutyNote", "contentNote"])
        if (Object.keys(parsed.data).some((field) => !primaryEditableFields.has(field))) {
          res.status(409).json({ error: "primary_contract_requires_main_endpoint" })
          return
        }
      }

      const b = parsed.data
      // 合約內容欄位的讀寫權限＝canSeeContractDocs（見 serialize 的說明）。帶 contentNote 進來
      // （含帶 null 清空）卻沒有權限 → 403；沒帶這個欄位的 PATCH 不受影響（會計照常改貼花欄位）。
      const canSeeContent = await canSeeContractDocs(tenantId, scope.self, scope.project)
      if (b.contentNote !== undefined && !canSeeContent) {
        res.status(403).json({ error: "forbidden_contract_content" })
        return
      }
      const patch: Record<string, unknown> = {}
      if (b.title !== undefined) patch.title = b.title
      if (b.counterparty !== undefined) patch.counterparty = b.counterparty
      if (b.amount !== undefined) patch.amount = b.amount
      if (b.signedOn !== undefined) patch.signed_on = b.signedOn
      if (b.copies !== undefined) patch.copies = b.copies
      if (b.ourRole !== undefined) patch.our_role = b.ourRole
      if (b.stampDutyRequired !== undefined) patch.stamp_duty_required = b.stampDutyRequired
      if (b.stampDutyRate !== undefined) patch.stamp_duty_rate = b.stampDutyRate
      if (b.stampDutyPaidOn !== undefined) patch.stamp_duty_paid_on = b.stampDutyPaidOn
      if (b.stampDutyNote !== undefined) patch.stamp_duty_note = b.stampDutyNote
      if (b.contentNote !== undefined) patch.content_note = noteOf(b.contentNote)

      // 金額／份數／費率／應貼花旗標／我方角色任一改動，稅額就要重算——
      // 否則清單會拿舊的凍結值，跟合約上的金額或貼花方式對不起來。
      const touchesDuty =
        b.amount !== undefined ||
        b.copies !== undefined ||
        b.stampDutyRate !== undefined ||
        b.stampDutyRequired !== undefined ||
        b.ourRole !== undefined
      if (touchesDuty) {
        const flag = b.stampDutyRequired ?? row.stamp_duty_required
        const ourRole = b.ourRole ?? row.our_role
        const dutiable = resolveStampDutyRequired({
          docType: row.doc_type,
          ourRole,
          flag,
        })
        // 重算用**列上凍結的費率**，不抓當下設定：本件適用的是簽約當年度
        // 的費率，不是今天的。要改費率就明確帶 stampDutyRate。
        const rate = b.stampDutyRate ?? num(row.stamp_duty_rate) ?? DEFAULT_STAMP_DUTY_RATE
        const amount = b.amount !== undefined ? b.amount : num(row.amount)
        const copies = b.copies ?? row.copies
        patch.stamp_duty_rate = dutiable ? rate : null
        patch.stamp_duty_amount = dutiable ? computeStampDuty({ amount, rate, copies }) : null
      }

      // 期程分母（contractTotal）取決於金額**和**我方角色（lib/contract-role.ts：
      // client 不算我方營收、contractor／both 才算）——B1 開放 ourRole 可改之後，
      // client→both 會讓分母從 null 變成合約額，只在改金額時重算就會讓
      // project_billings.calculated_amount 停在舊值（驗收抓到的 B 批次問題 1）。
      // docType 也是分母條件，但 PATCH 刻意不開放改（見 updateSchema），不必列。
      // 2026-12-11：沒有主約、有追加減時分母＝「最新報價單」＋追加減——報價單改簽訂日可能換掉哪一張是最新，也要守門＋重算。
      // 有主約（合約書）時報價單不進分母，只改簽訂日不必守門／重算。
      const quotationDateMatters =
        row.doc_type === "quotation" && b.signedOn !== undefined && b.amount === undefined && b.ourRole === undefined
          ? !(await projectHasContractDoc(tenantId, row.project_id))
          : false
      const amountTouched = b.amount !== undefined || b.ourRole !== undefined || quotationDateMatters
      // 已開票期別守門：金額或我方角色變了，分母可能跟著變。
      const guard = amountTouched
        ? await guardInvoicedByContract(req, res, tenantId, row.project_id, (rows) =>
            rows.map((r) =>
              r.id === row.id
                ? {
                    ...r,
                    ...(b.amount !== undefined ? { amount: b.amount } : {}),
                    ...(b.ourRole !== undefined ? { our_role: b.ourRole } : {}),
                    ...(b.signedOn !== undefined ? { signed_on: b.signedOn } : {}),
                  }
                : r,
            ),
          )
        : null
      if (amountTouched && !guard) return
      const write = async () => {
        const { data, error } = await supabaseAdmin
          .from("contracts")
          .update(patch)
          .eq("tenant_id", tenantId)
          .eq("id", req.params.id)
          // 讀到之後合約（或整個專案）被刪除：不寫進已刪除的列（2026-11-12 驗收）→ 404。
          .is("deleted_at", null)
          .select(CONTRACT_COLS)
          .maybeSingle()
        if (error) return { error: new Error(`PATCH /contracts/${req.params.id}: ${error.message}`) }
        if (!data) return { gone: true as const }
        if (amountTouched) await recomputeBillings(tenantId, row.project_id, allowedInvoiced(guard))
        return { data }
      }
      // 2026-11-10 申請單版本：每次 PATCH 都比對前後的銷售金額（未稅）——不只改金額／我方角色，
      // 改簽訂日也可能換掉「最新報價單」（沒有合約時分母取最新報價單）——有變就同一流程內建版。
      const { result: written, versioning } = await withApplicationVersioning(
        { tenantId, projectId: row.project_id, empId: scope.self.id, source: "PATCH /contracts/:id" },
        write,
        // 寫入失敗或合約已被刪除（0 列）：不建申請單版本（2026-11-12 驗收）。
        (r) => !("error" in r) && !("gone" in r),
      )
      if ("error" in written) {
        next(written.error)
        return
      }
      if ("gone" in written) {
        res.status(404).json({ error: "not_found", message: "這份合約已被刪除（或專案已刪除），請重新整理" })
        return
      }
      const data = written.data
      if (amountTouched) {
        // 分潤改版 #3：合約額（或是否算我方營收）變動 → 草稿獎金批次重算（best-effort）。
        await recomputeDraftRunsAfterWrite(tenantId, [row.project_id], "PATCH /contracts/:id")
      }
      // 稽核（應用層）：只記這次改的欄位（前後值），整列由 trigger 記。
      const before: Record<string, unknown> = {}
      for (const k of Object.keys(patch)) before[k] = (row as unknown as Record<string, unknown>)[k] ?? null
      await writeAuditLog({
        tenantId,
        tableName: "contracts",
        recordId: req.params.id as string,
        action: "UPDATE",
        oldRow: before,
        newRow: patch,
        context: "PATCH /contracts/:id — 修改合約",
      })
      if (guard && !(await afterInvoicedWrite(res, tenantId, guard, scope.self.id, "PATCH /contracts/:id"))) return
      res.status(200).json({ contract: serialize(data as ContractRow, canSeeContent), applicationVersion: versioning })
    } catch (err) {
      next(err)
    }
  },
)

// ── DELETE /contracts/:id — 軟刪除，必填理由 ─────────────────────────
contractsRouter.delete(
  "/contracts/:id",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = deleteSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "reason_required" })
      return
    }
    try {
      const { data: current } = await supabaseAdmin
        .from("contracts")
        .select("id, project_id, deleted_at, is_primary")
        .eq("tenant_id", tenantId)
        .eq("id", req.params.id as string)
        .maybeSingle()
      if (!current) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (current.deleted_at) {
        res.status(409).json({ error: "already_deleted" })
        return
      }
      const scope = await loadProjectScope(tenantId, userId, current.project_id as string)
      if (!scope.ok) {
        res.status(scope.status).json({ error: scope.error })
        return
      }
      if (!scope.finance) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      if (rejectIfLocked(res, scope.project)) return
      if (current.is_primary) {
        res.status(409).json({ error: "primary_contract_requires_main_endpoint" })
        return
      }
      // 已開票期別守門：作廢合約會改變分母。
      const guard = await guardInvoicedByContract(req, res, tenantId, current.project_id as string, (rows) =>
        rows.filter((r) => r.id !== req.params.id),
      )
      if (!guard) return
      // 金額憑證不實體刪除（sql/0018 同一套理由）——已貼花的合約更是如此，
      // 刪掉等於把「這筆稅貼過了」的證據一起刪掉。
      // 2026-11-10 申請單版本：作廢合約／報價單讓銷售金額（未稅）變了 → 同一流程內建版。
      const { result: deleteError, versioning } = await withApplicationVersioning(
        { tenantId, projectId: current.project_id as string, empId: scope.self.id, source: "DELETE /contracts/:id" },
        async () => {
          const { error } = await supabaseAdmin
            .from("contracts")
            .update({
              deleted_at: new Date().toISOString(),
              deleted_by_emp_id: scope.self.id,
              delete_reason: parsed.data.reason,
            })
            .eq("tenant_id", tenantId)
            .eq("id", req.params.id)
            // 已被別人（或專案刪除）先刪掉的不重刪：不覆蓋原本的刪除人／原因（2026-11-12 驗收）。
            .is("deleted_at", null)
          if (error) return new Error(`DELETE /contracts/${req.params.id}: ${error.message}`)
          await recomputeBillings(tenantId, current.project_id as string, allowedInvoiced(guard))
          return null
        },
      )
      if (deleteError) {
        next(deleteError)
        return
      }
      if (!(await afterInvoicedWrite(res, tenantId, guard, scope.self.id, "DELETE /contracts/:id"))) return
      await recomputeDraftRunsAfterWrite(tenantId, [current.project_id as string], "DELETE /contracts/:id")
      res.status(200).json({ id: req.params.id, applicationVersion: versioning })
    } catch (err) {
      next(err)
    }
  },
)

// ── POST /contracts/:id/switch-to-quotation ───────────────────────────
//
// 訂單由合約書改成報價單（2026-12-03 申請單「訂單」格；2026-12-11 驗收改成單一端點）：
// 建一張報價單＋作廢這份合約，兩步在同一個請求裡做，**主約也可以**（DELETE /contracts/:id 對主約回
// primary_contract_requires_main_endpoint，舊流程「先建報價單、再作廢」主約必失敗、還留下多餘的報價單）。
//   • 新報價單的簽訂日＝原合約簽訂日（沒有就用今天），若已有更晚簽訂日的報價單就取那個日期——
//     「最新報價單」以簽訂日優先（summarizeContracts newer()），這樣新建的這張一定是最新，分母與前端預測一致。
//     日期被往後調時回 signedOnAdjusted: true（前端提示）。
//   • 作廢後仍有其他有效的我方合約書 → 409 other_contracts_remain（訂單類型其實沒變、分母改由剩下的合約算，
//     前端預測不到；請先處理那些合約）。
//   • 已開票期別守門：預測「作廢這份＋新增這張報價單」後的分母，會改到已開票未請款期別 → 409 確認。
//   • 作廢失敗 → 把剛建的報價單軟刪（回滾），回錯誤；回滾也失敗 → 500 switch_rollback_failed（需人工作廢）。
//   • 寫入成功但期程重算失敗 → 409 conflict_retry＋committed: true（已寫入，請重新整理），不回 500。
//   • 已登記貼印花稅的合約不能改（409 stamp_duty_paid）；報價單／追加減／我方為委託方（client）的合約 → 409 not_a_contract。
const switchSchema = z.object({
  reason: z.string().trim().min(1).max(500),
  amount: z.number().finite().nonnegative().max(1e15).nullish(),
  title: z.string().trim().min(1).max(200).optional(),
})

contractsRouter.post(
  "/contracts/:id/switch-to-quotation",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = switchSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      const reasonMissing = parsed.error.issues.some((i) => i.path[0] === "reason")
      res.status(400).json(reasonMissing ? { error: "reason_required" } : { error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const { data: current } = await supabaseAdmin
        .from("contracts")
        .select("id, project_id, doc_type, our_role, signed_on, deleted_at, is_primary, stamp_duty_paid_on")
        .eq("tenant_id", tenantId)
        .eq("id", req.params.id as string)
        .maybeSingle()
      if (!current) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const projectId = current.project_id as string
      // 權限先查：沒權限的人不該從 409 的差異探知這份文件的狀態／類型。
      const scope = await loadProjectScope(tenantId, userId, projectId)
      if (!scope.ok) {
        res.status(scope.status).json({ error: scope.error })
        return
      }
      if (!scope.finance) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      if (rejectIfLocked(res, scope.project)) return
      if (current.deleted_at) {
        res.status(409).json({ error: "already_deleted" })
        return
      }
      const ourRole = (current.our_role as string | null) ?? "contractor"
      if (current.doc_type !== "contract" || !(OUR_CONTRACT_ROLES as readonly string[]).includes(ourRole)) {
        res.status(409).json({ error: "not_a_contract" })
        return
      }
      if (current.stamp_duty_paid_on) {
        res.status(409).json({ error: "stamp_duty_paid" })
        return
      }
      const b = parsed.data
      const { data: siblings, error: sErr } = await supabaseAdmin
        .from("contracts")
        .select("id, doc_type, our_role, title, signed_on")
        .eq("tenant_id", tenantId)
        .eq("project_id", projectId)
        .in("doc_type", ["contract", "quotation"])
        .is("deleted_at", null)
      if (sErr) throw new Error(`switch-to-quotation (siblings): ${sErr.message}`)
      const rows = (siblings ?? []) as Array<{ id: string; doc_type: string; our_role: string | null; title: string | null; signed_on: string | null }>
      const others = rows.filter(
        (r) => r.doc_type === "contract" && r.id !== current.id && (OUR_CONTRACT_ROLES as readonly string[]).includes(r.our_role ?? "contractor"),
      )
      if (others.length > 0) {
        const titles = others.map((o) => `「${o.title ?? "合約"}」`).join("、")
        res.status(409).json({
          error: "other_contracts_remain",
          contracts: others.map((o) => ({ id: o.id, title: o.title })),
          message: `本案還有其他有效的合約書${titles}，只作廢這一份訂單類型不會變成報價單；請先處理那些合約，再改訂單類型。`,
        })
        return
      }
      let tz = "Asia/Taipei"
      try {
        tz = await getTenantTimezone(tenantId)
      } catch {
        // 讀不到租戶時區：用預設
      }
      const today = todayKey(tz)
      const naturalSignedOn = (current.signed_on as string | null) ?? today
      const signedOn = switchQuotationSignedOn(
        (current.signed_on as string | null) ?? null,
        // 只看我方承攬的報價單（client 報價單不進分母，也不參與「最新報價單」判斷）。
        rows.filter((r) => r.doc_type === "quotation" && (OUR_CONTRACT_ROLES as readonly string[]).includes(r.our_role ?? "contractor")).map((r) => r.signed_on),
        today,
      )
      const signedOnAdjusted = signedOn !== naturalSignedOn

      const guard = await guardInvoicedByContract(req, res, tenantId, projectId, (all) => [
        ...all.filter((r) => r.id !== current.id),
        { id: "__new__", doc_type: "quotation", our_role: ourRole, amount: b.amount ?? null, is_primary: false, signed_on: signedOn },
      ])
      if (!guard) return

      const flag = "auto" as const
      const dutiable = resolveStampDutyRequired({ docType: "quotation", ourRole: ourRole as (typeof OUR_ROLES)[number], flag })
      const defaults = dutiable ? await tenantStampDutyDefaults(tenantId) : null
      type SwitchResult = { error: Error; code?: "already_deleted" | "rollback_failed"; quotationId?: string } | { quotationId: string; recomputeFailed: boolean }
      const { result, versioning } = await withApplicationVersioning(
        { tenantId, projectId, empId: scope.self.id, source: "POST /contracts/:id/switch-to-quotation" },
        async (): Promise<SwitchResult> => {
          const { data: inserted, error: insErr } = await supabaseAdmin
            .from("contracts")
            .insert({
              tenant_id: tenantId,
              project_id: projectId,
              doc_type: "quotation",
              our_role: ourRole,
              title: b.title ?? "報價單",
              counterparty: null,
              amount: b.amount ?? null,
              signed_on: signedOn,
              copies: 1,
              supersedes_id: null,
              version: 1,
              stamp_duty_required: flag,
              stamp_duty_rate: dutiable && defaults ? defaults.rate : null,
              stamp_duty_amount: dutiable && defaults ? computeStampDuty({ amount: b.amount ?? null, rate: defaults.rate, copies: 1 }) : null,
              stamp_duty_paid_on: null,
              stamp_duty_note: null,
              content_note: null,
              created_by_emp_id: scope.self.id,
            })
            .select("id")
            .single()
          if (insErr || !inserted) return { error: new Error(`switch-to-quotation (insert): ${insErr?.message}`) }
          const quotationId = (inserted as { id: string }).id
          const { data: voided, error: delErr } = await supabaseAdmin
            .from("contracts")
            .update({ deleted_at: new Date().toISOString(), deleted_by_emp_id: scope.self.id, delete_reason: b.reason })
            .eq("tenant_id", tenantId)
            .eq("id", current.id as string)
            .is("deleted_at", null)
            .select("id")
          if (delErr || !voided || (voided as unknown[]).length === 0) {
            // 回滾：剛建的報價單軟刪（實體刪除被 no_hard_delete 擋），不留多餘的報價單。
            const { error: rbErr } = await supabaseAdmin
              .from("contracts")
              .update({ deleted_at: new Date().toISOString(), deleted_by_emp_id: scope.self.id, delete_reason: "訂單改報價單失敗，自動撤銷" })
              .eq("tenant_id", tenantId)
              .eq("id", quotationId)
            if (rbErr) {
              logger.error({ err: rbErr, quotationId, contractId: current.id, projectId }, "switch-to-quotation: rollback of created quotation failed")
              return { error: new Error(`switch-to-quotation (rollback): ${rbErr.message}`), code: "rollback_failed", quotationId }
            }
            return delErr
              ? { error: new Error(`switch-to-quotation (void): ${delErr.message}`) }
              : { error: new Error("contract_already_deleted"), code: "already_deleted" }
          }
          let recomputeFailed = false
          try {
            await recomputeBillings(tenantId, projectId, allowedInvoiced(guard))
          } catch (err) {
            // 已寫入（報價單建好、合約作廢）：重算失敗不回 500，免得使用者以為沒存、重送又建一張。
            recomputeFailed = true
            logger.error({ err, quotationId, contractId: current.id, projectId }, "switch-to-quotation: recomputeBillings failed after commit")
          }
          return { quotationId, recomputeFailed }
        },
        (r) => !("error" in r),
      )
      if ("error" in result) {
        if (result.code === "already_deleted") {
          res.status(409).json({ error: "already_deleted" })
          return
        }
        if (result.code === "rollback_failed") {
          res.status(500).json({ error: "switch_rollback_failed", quotationId: result.quotationId, message: "改報價單失敗，且已建立的報價單需人工作廢。" })
          return
        }
        next(result.error)
        return
      }
      if (result.recomputeFailed) {
        // 已確認放行的已開票變動：照常補寫備註與稽核（afterInvoicedWrite 的前半段；重算沒成功就不驗競態）。
        if (guard.reason) {
          await recordInvoicedChanges(
            tenantId,
            guard.plan.changes,
            guard.reason,
            scope.self.id,
            "POST /contracts/:id/switch-to-quotation（確認已開票期別金額變動；期程重算失敗）",
          )
        }
        await recomputeDraftRunsAfterWrite(tenantId, [projectId], "POST /contracts/:id/switch-to-quotation")
        res.status(409).json({
          error: "conflict_retry",
          committed: true,
          voidedId: current.id,
          quotationId: result.quotationId,
          signedOn,
          signedOnAdjusted,
          message: "已存檔，但付款階段未重算完成，請到付款階段按一次存檔重算並核對發票",
        })
        return
      }
      if (!(await afterInvoicedWrite(res, tenantId, guard, scope.self.id, "POST /contracts/:id/switch-to-quotation"))) return
      await recomputeDraftRunsAfterWrite(tenantId, [projectId], "POST /contracts/:id/switch-to-quotation")
      res.status(200).json({ voidedId: current.id, quotationId: result.quotationId, signedOn, signedOnAdjusted, applicationVersion: versioning })
    } catch (err) {
      next(err)
    }
  },
)
