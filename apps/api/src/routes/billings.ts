import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { supabaseAdmin } from "../lib/supabase.js"
import {
  BILLING_COLS,
  contractTotal,
  loadBillings,
  recomputeBillings,
  toScheduleInput,
  num,
  type BillingRow,
} from "../services/billing-store.js"
import { taipeiToday } from "../services/project-status.js"
import { isReplacedLocked, rejectIfLocked } from "../services/project-lock.js"
import { localDateKey } from "../lib/tz.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { loadProjectScope } from "../services/project-scope.js"
import { BILLING_KINDS, computeSchedule, effectiveBillingAmount } from "../services/project-money.js"
import { serializeBilling } from "../services/project-application-store.js"
import { writeAuditLog } from "../services/audit.js"
import {
  ackCovers,
  diffInvoicedAmounts,
  invoicedAckOf,
  invoicedChangeConflictBody,
  invoicedRaceBody,
  isInvoicedBilling,
  planInvoicedChanges,
  recordInvoicedChanges,
  storedEffectiveAmount,
  verifyInvoicedAfterWrite,
} from "../services/invoiced-guard.js"
import { billingScheduleVersion } from "../lib/billing-version.js"
import { scheduleBonusRecompute } from "../services/bonus-run-store.js"
import { logger } from "../lib/logger.js"
import { withAmountOnlyReason } from "../services/billing-override.js"
import {
  BILLING_HAS_SHARES_ERRCODE,
  billingIdsWithBonusShares,
  billingsOverShareLimit,
  isAdvanceBillingKind,
} from "../services/billing-shares.js"

const BONUS_SHARES_REMOVE_MESSAGE = "此期已設定獎金分潤，請老闆先移除後再刪"
const BONUS_SHARES_KIND_MESSAGE = "此期已設定獎金分潤，請老闆先移除後再改"

/** DB 觸發器（migration 0093）擋下「刪除／改成代墊款，但該期還有分潤或發獎金日」。 */
function isBillingHasSharesDbError(error: { code?: string | null }): boolean {
  return error.code === BILLING_HAS_SHARES_ERRCODE
}

export const billingsRouter = Router()

/**
 * 分期請款期程（模組四第 4 條）＋ P3 的開票／入帳兩個事件。
 *
 * 請款 ≠ 開票 ≠ 收款（模組四第 1 條）：三件事各有日期，各自可撤銷（必填理由）。
 * **順序不阻擋**——先開票再請款、先收到錢再開票在工程業都真實發生
 * （業主付訂金、公會制先撥款），系統只回 `warnings` 提醒，不擋。
 *
 * 權限：讀寫都是 finance（HR／該案 lead／該案部門主管，見 services/project-scope.ts）。
 * 期程金額是錢，不是知識庫，basic 使用者不該看到。
 */

const dateRe = /^\d{4}-\d{2}-\d{2}$/

const installmentSchema = z.object({
  /** 既有期別帶 id；新增的不帶。 */
  id: z.string().uuid().optional(),
  installmentNo: z.number().int().min(1).max(999),
  /** 'installment' 一般分期（進尾差）| 'guild_advance' 公會制估驗預付款（只是一筆金額）。 */
  kind: z.enum(BILLING_KINDS).optional(),
  percentage: z.number().min(0).max(100).nullish(),
  milestone: z.string().trim().max(200).nullish(),
  plannedOn: z.string().regex(dateRe).nullish(),
  /**
   * 人工指定金額不可為負（2026-12-10，同 POST /projects 的 initialBillingSchema）。負數尾差列是 calculated_amount
   * 吸收超額配置的結果（computeInstallments），不靠 override_amount，所以這裡收緊不影響那個機制。
   */
  overrideAmount: z.number().finite().nonnegative().max(1e15).nullish(),
  overrideReason: z.string().trim().max(1000).nullish(),
  note: z.string().trim().max(1000).nullish(),
})

const saveSchema = z.object({
  installments: z.array(installmentSchema).max(100),
  /** 樂觀鎖（2026-11-18）：讀取時的期程版本（GET 回的 version）。省略＝不檢查（舊版前端／MCP 相容）。 */
  expectedVersion: z.string().max(40).optional(),
})

const billSchema = z.object({
  billedOn: z.string().regex(dateRe).optional(),
  /** 省略時取試算／覆寫金額。實際請款金額與試算不同時要明確帶。 */
  billedAmount: z.number().nullish(),
})

const reasonSchema = z.object({
  reason: z.string().trim().min(1).max(500),
})

const invoiceSchema = z.object({
  invoiceNo: z.string().trim().min(1).max(40),
  invoicedOn: z.string().regex(dateRe).optional(),
  /** 樂觀鎖（2026-11-18）：開票時看到的期程版本；不符（期程剛被改過、金額可能不同）→ 409 conflict_retry。省略＝不檢查。 */
  expectedVersion: z.string().max(40).optional(),
  /** 畫面上看到的這一期有效金額（2026-11-18）：跟當下有效金額（整數元）不同 → 409 invoiced_amount_mismatch。省略＝不比對。 */
  expectedAmount: z.number().finite().nullable().optional(),
})

const INVOICED_FROZEN_MESSAGE = "這一期已開發票，類型（一般期款／技師公會代墊）不能改；要改請先撤銷開票。"

/** 修正開票（2026-11-18）：新號碼、新日期、理由全部必填。 */
const reinvoiceSchema = z.object({
  invoiceNo: z.string().trim().min(1).max(40),
  invoicedOn: z.string().regex(dateRe),
  reason: z.string().trim().min(1).max(500),
  expectedVersion: z.string().max(40).optional(),
  /** 畫面上看到的這一期有效金額（2026-11-18）：跟當下有效金額（整數元）不同 → 409 invoiced_amount_mismatch。省略＝不比對。 */
  expectedAmount: z.number().finite().nullable().optional(),
})

/** 開票／修正開票的期程版本檢查：帶了版本且跟目前期程不符 → true（呼叫端回 409 conflict_retry）。 */
async function scheduleVersionStale(tenantId: string, projectId: string, expected: string | undefined): Promise<boolean> {
  if (expected === undefined) return false
  const rows = await loadBillings(tenantId, projectId)
  return billingScheduleVersion(rows.map(serializeBilling)) !== expected
}
const SCHEDULE_STALE_BODY = { error: "conflict_retry", message: "期程已被其他人更新（金額可能已變），請重新整理後再登記發票。" } as const

/** 開票前比對畫面金額與這一期當下的有效金額（整數元）；不同 → 回 409 的內容，相同或沒帶 → null。 */
function amountMismatchBody(row: BillingRow, expected: number | null | undefined) {
  if (expected === undefined) return null
  const current = effectiveBillingAmount(row)
  const same = current === null || expected === null ? current === expected : Math.round(current) === Math.round(expected)
  if (same) return null
  const shown = current === null ? "（未定）" : Math.round(current).toLocaleString("en-US")
  return { error: "invoiced_amount_mismatch", amount: current, message: `此期金額已變為 ${shown}，請重新整理確認後再開票。` }
}

/** 已開票判斷移到 services/invoiced-guard.ts（號碼或日期任一有值）；保留匯出相容。 */
export { isInvoicedBilling }

const receiveSchema = z.object({
  receivedOn: z.string().regex(dateRe).optional(),
  /** 省略時＝該期有效金額（未稅）。部分收款／折讓要明確帶。 */
  receivedAmount: z.number().nonnegative().nullish(),
})

type Warning =
  | "invoiced_before_billed"
  | "received_before_invoiced"
  | "received_before_billed"
  /** 舊階段（已被新階段取代並封存）補登封存日（含）以前的入帳：不會自動進季獎金。 */
  | "received_before_archive_no_bonus"
  /** PUT 期程後某期金額變小、已設定的每期獎金分潤合計超過它（只提示，不擋會計改金額；2026-11-11）。 */
  | { billingId: string; code: "shares_exceed_amount" }
  /** PUT 期程時這一期的更新／軟刪除寫入失敗（非 BS409）：其他期照存，前端保留該期草稿並提示重試。 */
  | { billingId: string; code: "update_failed" }
  /** PUT 期程時這一期在讀取之後被刪除（或整個專案被刪除）：沒寫進去，前端提示重新整理（2026-11-12）。 */
  | { billingId: string; code: "row_gone" }

/**
 * M22：入帳／撤銷入帳成功後，排程重算該租戶所有未發放的一般獎金批次（2026-10-26 起非同步：
 * 回應不等重算，同租戶短時間內多次觸發合併一次；見 bonus-run-store.ts scheduleBonusRecompute）。
 * `bonusRunsRecomputed` 保留欄位相容，固定回空陣列。
 */
async function recomputeBonusRuns(tenantId: string, context: string): Promise<string[]> {
  scheduleBonusRecompute(tenantId, context)
  return []
}

async function respondSchedule(
  tenantId: string,
  projectId: string,
  res: Response,
  extra: { status?: number; warnings?: Warning[]; bonusRunsRecomputed?: string[] } = {},
) {
  const [{ total, base, changeOrders }, rows] = await Promise.all([
    contractTotal(tenantId, projectId),
    loadBillings(tenantId, projectId),
  ])
  const result = computeSchedule(rows.map(toScheduleInput), total)
  const installments = rows.map(serializeBilling)
  const billedTotal = installments.reduce((s, r) => s + (r.billedOn ? (r.billedAmount ?? 0) : 0), 0)
  // 已開票口徑同 isInvoicedBilling：號碼或日期任一有值（2026-11-18）。
  const invoicedTotal = installments.reduce(
    (s, r) => s + (isInvoicedBilling({ invoice_no: r.invoiceNo ?? null, invoiced_on: r.invoicedOn ?? null }) ? (r.effectiveAmount ?? 0) : 0),
    0,
  )
  const receivedTotal = installments.reduce((s, r) => s + (r.receivedOn ? (r.receivedAmount ?? 0) : 0), 0)

  res.status(extra.status ?? 200).json({
    // 分母的組成攤開顯示，不藏起來——看不到組成就會有人去試算表對帳。
    contract: { total, base, changeOrders },
    installments,
    /** 期程版本（樂觀鎖）：整批 PUT 帶回 expectedVersion。 */
    version: billingScheduleVersion(installments),
    summary: {
      /** 只算 installment；guild_advance 不進百分比。 */
      percentageTotal: result.percentageTotal,
      /** installment 的有效金額合計（分母有值時＝合約總額）。 */
      effectiveTotal: result.effectiveTotal,
      /** 尾差沒地方放時的餘額。非 0 代表所有期別都已請款或已覆寫。 */
      unallocatedResidue: result.unallocatedResidue,
      /** 公會制估驗預付款合計（另計，不在 effectiveTotal 裡）。 */
      guildAdvanceTotal: result.guildAdvanceTotal,
      billedTotal,
      /** 尚未請款的有效金額合計（installment）。 */
      unbilledTotal: result.effectiveTotal - installments.reduce((s, r) => s + (r.kind === "installment" && r.billedOn ? (r.billedAmount ?? 0) : 0), 0),
      invoicedTotal,
      receivedTotal,
      /** 已請款但未入帳（未稅）。 */
      unreceivedTotal: billedTotal - receivedTotal,
    },
    warnings: extra.warnings ?? [],
    /** M22：這次入帳事件連帶重算的 draft 獎金批次 id（非入帳端點一律空陣列）。 */
    bonusRunsRecomputed: extra.bonusRunsRecomputed ?? [],
  })
}

/**
 * 載入單一期別並檢查 finance 權限；四個事件端點共用。
 * 權限依「這一期自己的 project_id」判斷（不是從網址帶專案），所以不會被拿來改別案的期別；
 * 各端點寫入時仍再比對 project_id 當第二道防線。
 */
async function loadBillingForWrite(tenantId: string, userId: string, billingId: string) {
  const { data: current, error } = await supabaseAdmin
    .from("project_billings")
    .select(BILLING_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", billingId)
    .is("deleted_at", null)
    .maybeSingle()
  if (error) throw new Error(`loadBillingForWrite: ${error.message}`)
  if (!current) return { ok: false as const, status: 404, error: "not_found" }
  const row = current as BillingRow
  const scope = await loadProjectScope(tenantId, userId, row.project_id)
  if (!scope.ok) return scope
  if (!scope.finance) return { ok: false as const, status: 403, error: "forbidden" }
  return { ok: true as const, row, self: scope.self, project: scope.project }
}

/**
 * 期程 PUT 寫到一半被擋（409）時，先把已寫入部分的試算金額與尾差重算一致。
 * 重算失敗只記 log——仍回原本的 409（不要把「期別有分潤」的明確錯誤蓋成 500）。
 */
/** DB 函式 renumber_project_billings（sql/0112）還沒建：PostgREST 找不到函式（PGRST202）或 PG 42883。 */
function isMissingRenumberFunction(error: { code?: string; message?: string }): boolean {
  return error.code === "PGRST202" || error.code === "42883" || /could not find the function/i.test(error.message ?? "")
}

async function recomputeAfterPartialWrite(tenantId: string, projectId: string): Promise<void> {
  try {
    await recomputeBillings(tenantId, projectId)
  } catch (err) {
    logger.warn({ projectId, err: err instanceof Error ? err.message : String(err) }, "PUT billings: recompute after partial write failed")
  }
}

/**
 * 這一期存的試算金額是空的（2026-12-11 業主改成「只有報價單也依 % 試算」，舊資料還沒重算）：請款／入帳沒帶金額時，
 * 先依目前分母重算整份期程再讀回這一期。重算會讓已開票期別金額改變（含空值→有值）→ 先 409 invoiced_amount_would_change，
 * 使用者確認（ack＋理由）後才寫，並在該期備註與稽核留紀錄。已回應（409／400）時回 null。
 */
async function refreshStaleBilling(
  req: Request,
  res: Response,
  tenantId: string,
  row: BillingRow,
  actorEmpId: string,
  context: string,
): Promise<BillingRow | null> {
  const ack = invoicedAckOf(req.body)
  if ("error" in ack) {
    res.status(400).json({ error: ack.error })
    return null
  }
  const plan = await planInvoicedChanges(tenantId, row.project_id, {})
  const covered = plan.changes.length > 0 && ackCovers(ack, plan.changes)
  if (plan.changes.length > 0 && !covered) {
    res.status(409).json(invoicedChangeConflictBody(plan.changes))
    return null
  }
  const allowed = covered ? plan.changes : []
  const skipped = await recomputeBillings(tenantId, row.project_id, { allowInvoicedIds: allowed.map((c) => c.billingId) })
  if (covered && ack.reason) await recordInvoicedChanges(tenantId, plan.changes, ack.reason, actorEmpId, `${context}（確認已開票期別金額變動）`)
  // 重算時有已開票期別被跳過（預測之後才開票、未經確認）→ 競態檢查：已重算的部分無法回滾，回 409 committed 讓使用者重新整理後再確認（2026-12-11 驗收）。
  if (skipped.length > 0) {
    const raced = await verifyInvoicedAfterWrite(tenantId, row.project_id, plan, allowed, actorEmpId, context)
    if (raced.length > 0) {
      res.status(409).json(invoicedRaceBody(raced))
      return null
    }
  }
  const { data, error } = await supabaseAdmin
    .from("project_billings")
    .select(BILLING_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", row.id)
    .is("deleted_at", null)
    .maybeSingle()
  if (error) throw new Error(`refreshStaleBilling: ${error.message}`)
  if (!data) {
    res.status(404).json(BILLING_GONE_BODY)
    return null
  }
  return data as BillingRow
}

/** 期別在讀取之後被刪除（含整個專案被刪除）：事件端點條件寫入 0 列時回這個（2026-11-12）。 */
const BILLING_GONE_BODY = { error: "not_found", message: "這一期已被刪除（或專案已刪除），請重新整理" }

/** 撤銷事件的理由附在備註後面：欄位本身被清掉，稽核 trigger 留得住舊值，但人要看得到原因。 */
function appendNote(note: string | null, line: string): string {
  return [note, line].filter(Boolean).join("\n")
}

// ── GET /projects/:id/billings ────────────────────────────────────────
billingsRouter.get(
  "/projects/:id/billings",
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
      await respondSchedule(tenantId, req.params.id as string, res)
    } catch (err) {
      next(err)
    }
  },
)

// ── PUT /projects/:id/billings — 整批存期程 ───────────────────────────
/**
 * 整批存而不是逐筆 CRUD：改一期的百分比會牽動尾差落點，逐筆存會讓
 * 中間狀態出現「合計不等於合約金額」的假象。整批存一次算完。
 *
 * 語意：
 *   • 有 id → 更新
 *   • 無 id → 新增
 *   • 既有列不在 payload 裡 → 軟刪除；**已請款的不可移除**（409）；已開發票的也不可移除（409 `invoiced_installment_not_removable`）
 *   • **已入帳的期別不可改金額也不可移除**（409 `received`）——錢已經進來了，
 *     那一期的金額就是對帳的依據，改了等於改歷史。
 *   • 已設定每期獎金分潤／發獎金日的期別不可移除（409 `billing_has_bonus_shares`，2026-11-11）。
 *   • 存後若某期分潤合計超過新的期別金額：照存，回 `warnings: [{ billingId, code: "shares_exceed_amount" }]`。
 *   • 帶 id 但不是**本專案**現有未刪期別 → 整批 400 `unknown_billing`（任何寫入前；擋跨專案改期別，2026-11-11）。
 *   • payload 內同一期別 id 出現兩次（轉小寫後比）→ 整批 400 `duplicate_billing_id`（任何寫入前）。
 *   • 寫到一半被 DB 觸發器擋（BS409）、新增撞號（409 installment_no_taken）、其他新增錯誤（500）或拋例外
 *     → 提早返回前先重算已寫入部分；其他單期寫入錯誤照存其餘期別，
 *     回 `warnings: [{ billingId, code: "update_failed" }]`。
 */
billingsRouter.put(
  "/projects/:id/billings",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const projectId = req.params.id as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = saveSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    // 開始寫入後才設 true：外層 catch 據此判斷要不要先把已寫入部分重算一致。
    let writesStarted = false
    try {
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

      // id 一律轉小寫比對（UUID 大小寫不同仍是同一期；不轉的話大寫 id 會被當成「不在 payload」而軟刪除）。
      // 該期 % 沒填、只填金額時自動補理由（2026-12-03）；有填 % 又另指定金額仍要使用者填。
      const payload = parsed.data.installments
        .map((item) => (item.id ? { ...item, id: item.id.toLowerCase() } : item))
        .map(withAmountOnlyReason)
      // 同一期別 id 出現兩次（轉小寫後）→ 任何寫入前整批擋：否則同一列會被寫兩次、後者蓋前者。
      const seenIds = new Set<string>()
      for (const item of payload) {
        if (!item.id) continue
        if (seenIds.has(item.id)) {
          res.status(400).json({ error: "duplicate_billing_id", installmentNo: item.installmentNo })
          return
        }
        seenIds.add(item.id)
      }
      const seen = new Set<number>()
      for (const item of payload) {
        if (seen.has(item.installmentNo)) {
          res.status(400).json({ error: "duplicate_installment_no", installmentNo: item.installmentNo })
          return
        }
        seen.add(item.installmentNo)
        // 人工覆寫必須說明理由——偏離期程的金額是談出來的，要留得下痕跡。
        if (item.overrideAmount !== null && item.overrideAmount !== undefined && !item.overrideReason) {
          res.status(400).json({ error: "override_reason_required", installmentNo: item.installmentNo })
          return
        }
      }

      const existing = await loadBillings(tenantId, projectId)
      // 樂觀鎖：讀取之後期程被別人改過（新增／移除／改百分比…）→ 409 conflict_retry，不拿舊畫面覆蓋（2026-11-18）。
      if (parsed.data.expectedVersion !== undefined && billingScheduleVersion(existing.map(serializeBilling)) !== parsed.data.expectedVersion) {
        res.status(409).json({ error: "conflict_retry", message: "期程已被其他人更新，請重新整理後再存。" })
        return
      }
      const byId = new Map(existing.map((r) => [r.id.toLowerCase(), r]))
      // 權限：帶 id 的項目必須是**本專案**現有（未刪）的期別。否則對 A 案有財務權的人可帶同租戶 B 案的
      // 期別 id 改掉它（還繞過已入帳凍結檢查）。在任何寫入前整批擋下。
      const unknown = payload.filter((p) => p.id && !byId.has(p.id))
      if (unknown.length > 0) {
        res.status(400).json({ error: "unknown_billing", installmentNos: unknown.map((p) => p.installmentNo) })
        return
      }
      const keepIds = new Set(payload.map((p) => p.id).filter(Boolean) as string[])

      // 已請款的期別不可移除：帳已經出去了，移掉等於讓那筆請款憑空消失。
      const removing = existing.filter((r) => !keepIds.has(r.id.toLowerCase()))
      const receivedRemoval = removing.find((r) => r.received_on !== null)
      if (receivedRemoval) {
        res.status(409).json({ error: "received", installmentNo: receivedRemoval.installment_no })
        return
      }
      const billedRemoval = removing.find((r) => r.billed_on !== null)
      if (billedRemoval) {
        res.status(409).json({
          error: "billed_installment_not_removable",
          installmentNo: billedRemoval.installment_no,
        })
        return
      }
      // 已開發票（含先開票、尚未請款）的期別也不可移除：發票已經開出去，移掉會讓那張發票對不到期別（2026-11-18）。
      const invoicedRemoval = removing.find((r) => isInvoicedBilling(r))
      if (invoicedRemoval) {
        res.status(409).json({
          error: "invoiced_installment_not_removable",
          installmentNo: invoicedRemoval.installment_no,
        })
        return
      }
      // 已入帳的期別金額凍結：百分比／覆寫金額任一與現況不同就擋。
      for (const item of payload) {
        if (!item.id) continue
        const row = byId.get(item.id)
        if (!row || row.received_on === null) continue
        const pctChanged = (item.percentage ?? null) !== num(row.percentage)
        const overrideChanged = (item.overrideAmount ?? null) !== num(row.override_amount)
        if (pctChanged || overrideChanged) {
          res.status(409).json({ error: "received", installmentNo: row.installment_no })
          return
        }
      }
      // 已開票（尚未入帳）的期別：類型凍結（一般期別不可改成代墊款，代墊款不開發票，反之亦然）→ 409 invoiced_frozen。
      // 百分比／人工金額可以改（業主 2026-11-19），但要走確認：見下方 invoiced_amount_would_change（帶 ack＋理由才放行）。
      const invoicedEdited: BillingRow[] = []
      for (const item of payload) {
        if (!item.id) continue
        const row = byId.get(item.id)
        if (!row || row.received_on !== null || !isInvoicedBilling(row)) continue
        const kindChanged = item.kind !== undefined && item.kind !== (row.kind ?? "installment")
        if (kindChanged) {
          res.status(409).json({ error: "invoiced_frozen", installmentNo: row.installment_no, message: INVOICED_FROZEN_MESSAGE })
          return
        }
        const pctChanged = (item.percentage ?? null) !== num(row.percentage)
        const overrideChanged = (item.overrideAmount ?? null) !== num(row.override_amount)
        if ((pctChanged || overrideChanged) && row.billed_on === null) invoicedEdited.push(row)
      }
      // 新增／移除其他期別、改其他期別百分比，會讓「已開票但未請款」期別的有效金額變動（例：它在吸收尾差）→ 409，
      // 除非帶 acknowledgeInvoicedChange＋理由（寫入後在該期備註與稽核留紀錄）。已請款的期別金額凍結在請款金額，不會變。
      const ack = invoicedAckOf(req.body)
      if ("error" in ack) {
        res.status(400).json({ error: ack.error })
        return
      }
      let invoicedChanges: ReturnType<typeof diffInvoicedAmounts> = []
      if (existing.some((r) => isInvoicedBilling(r))) {
        const { total } = await contractTotal(tenantId, projectId)
        invoicedChanges = diffInvoicedAmounts(
          existing,
          payload.map((item) => {
            const saved = item.id ? byId.get(item.id) : undefined
            return {
              installmentNo: item.installmentNo,
              kind: item.kind ?? saved?.kind ?? "installment",
              percentage: item.percentage ?? null,
              overrideAmount: item.overrideAmount ?? null,
              billedAmount: saved ? num(saved.billed_amount) : null,
              billed: !!saved && saved.billed_on !== null,
            }
          }),
          total,
          (r) => (keepIds.has(r.id.toLowerCase()) ? (payload.find((item) => item.id === r.id.toLowerCase())?.installmentNo ?? null) : null),
        )
        // 已開票期別自己改了百分比／人工金額、但算出的金額沒變（例：沒有合約、金額未定）：一樣要確認。
        for (const r of invoicedEdited) {
          if (invoicedChanges.some((c) => c.billingId === r.id)) continue
          const amount = storedEffectiveAmount(r)
          invoicedChanges.push({ billingId: r.id, installmentNo: r.installment_no, before: amount, after: amount })
        }
        if (invoicedChanges.length > 0 && !ackCovers(ack, invoicedChanges)) {
          res.status(409).json(invoicedChangeConflictBody(invoicedChanges))
          return
        }
      }

      // 已設定每期獎金分潤／發獎金日的期別不可移除（2026-11-11）：分潤是另外發的紀錄，期別刪掉就對不到了。
      // 也不可改成代墊款（guild_advance 不可設分潤）。會計看不到分潤，訊息只說「請老闆先移除」，不帶任何分潤內容。
      // 這裡是預檢；與分潤寫入同時發生的競態由 DB 觸發器（migration 0093）兜底，錯誤碼同樣對應成 409。
      const toAdvance = payload
        .filter((item) => item.id && item.kind && isAdvanceBillingKind(item.kind) && !isAdvanceBillingKind(byId.get(item.id)?.kind))
        .map((item) => byId.get(item.id as string))
        .filter((r): r is BillingRow => !!r)
      if (removing.length > 0 || toAdvance.length > 0) {
        const withShares = await billingIdsWithBonusShares(tenantId, [...removing, ...toAdvance].map((r) => r.id))
        const blockedRemoval = removing.find((r) => withShares.has(r.id.toLowerCase()))
        if (blockedRemoval) {
          res.status(409).json({
            error: "billing_has_bonus_shares",
            installmentNo: blockedRemoval.installment_no,
            message: BONUS_SHARES_REMOVE_MESSAGE,
          })
          return
        }
        const blockedKind = toAdvance.find((r) => withShares.has(r.id.toLowerCase()))
        if (blockedKind) {
          res.status(409).json({
            error: "billing_has_bonus_shares",
            installmentNo: blockedKind.installment_no,
            message: BONUS_SHARES_KIND_MESSAGE,
          })
          return
        }
      }

      // 既有期別要改號（拖曳排序）時，先確認 DB 函式已套（sql/0112）：沒套就在任何寫入前回 409，
      // 免得逐列改號互換時只寫一半。
      // 只有「改到另一個既有期別目前佔著的號碼」才會在逐列更新時撞號（例：拖曳互換）；
      // 新增期別讓公會代墊順移到新的最大號不會撞，照舊逐列更新，不依賴 DB 函式。
      const renumberItems = payload
        .filter((item) => item.id && byId.get(item.id) && byId.get(item.id)!.installment_no !== item.installmentNo)
        .map((item) => ({ id: item.id as string, installment_no: item.installmentNo }))
      const keptNos = new Map(payload.filter((item) => item.id && byId.get(item.id)).map((item) => [byId.get(item.id as string)!.installment_no, item.id as string]))
      const needsRenumber = renumberItems.some((r) => {
        const holder = keptNos.get(r.installment_no)
        return holder !== undefined && holder !== r.id
      })
      if (needsRenumber) {
        const probe = await supabaseAdmin.rpc("renumber_project_billings", { p_tenant_id: tenantId, p_project_id: projectId, p_items: [] })
        if (probe.error && isMissingRenumberFunction(probe.error)) {
          res.status(409).json({ error: "reorder_unavailable" })
          return
        }
      }

      const writeWarnings: Warning[] = []
      writesStarted = true
      // 先軟刪除要移除的，避免期別編號與新增的相撞。
      for (const row of removing) {
        const { error } = await supabaseAdmin
          .from("project_billings")
          .update({
            deleted_at: new Date().toISOString(),
            deleted_by_emp_id: scope.self.id,
            delete_reason: "期程調整",
          })
          .eq("tenant_id", tenantId)
          .eq("project_id", projectId)
          .eq("id", row.id)
          // 已被別人（或專案刪除）先刪掉的不重刪：不覆蓋原本的刪除人／原因（2026-11-12 驗收）。
          .is("deleted_at", null)
        if (error) {
          if (isBillingHasSharesDbError(error)) {
            // 前面可能已寫入一部分：先重算，讓已寫入部分的試算金額與尾差一致，再回 409。
            await recomputeAfterPartialWrite(tenantId, projectId)
            res.status(409).json({ error: "billing_has_bonus_shares", installmentNo: row.installment_no, message: BONUS_SHARES_REMOVE_MESSAGE })
            return
          }
          // 其他錯誤不中斷整批，但回 warnings 讓前端保留這一期的草稿、提示重試。
          logger.warn({ projectId, billingId: row.id, code: error.code }, "PUT billings: soft delete failed")
          writeWarnings.push({ billingId: row.id, code: "update_failed" })
        }
      }

      // 既有期別改號（申請單付款階段拖曳排序，2026-12-03）：逐列 UPDATE 遇到互換號碼會撞
      // project_billings_no_uq，所以先用 DB 函式整批改號（同一交易、全成全敗），下面逐列更新時號碼已就位。
      if (needsRenumber) {
        const { error } = await supabaseAdmin.rpc("renumber_project_billings", {
          p_tenant_id: tenantId,
          p_project_id: projectId,
          p_items: renumberItems,
        })
        if (error) {
          await recomputeAfterPartialWrite(tenantId, projectId)
          if (error.code === "23505") {
            res.status(409).json({ error: "installment_no_taken", installmentNo: renumberItems[0].installment_no })
            return
          }
          if (error.code === "P0002") {
            res.status(409).json({ error: "stale_schedule" })
            return
          }
          next(new Error(`PUT /projects/${projectId}/billings (renumber): ${error.message}`))
          return
        }
      }

      for (const item of payload) {
        // kind 省略時：既有列維持原樣（UI 沒帶不該把預付款變回一般期），新列預設 installment。
        const existingKind = item.id ? byId.get(item.id)?.kind : undefined
        const fields = {
          kind: item.kind ?? existingKind ?? "installment",
          percentage: item.percentage ?? null,
          milestone: item.milestone ?? null,
          planned_on: item.plannedOn ?? null,
          override_amount: item.overrideAmount ?? null,
          override_reason: item.overrideReason ?? null,
          note: item.note ?? null,
        }
        if (item.id) {
          const { data: updatedRows, error } = await supabaseAdmin
            .from("project_billings")
            .update({ ...fields, installment_no: item.installmentNo })
            .eq("tenant_id", tenantId)
            .eq("project_id", projectId)
            .eq("id", item.id)
            .is("deleted_at", null)
            .select("id")
          if (!error && (!updatedRows || updatedRows.length === 0)) {
            // 讀到之後這一期（或整個專案）被刪除：沒有寫進去，回 row_gone 讓前端提示重新整理（2026-11-12 驗收）。
            writeWarnings.push({ billingId: item.id, code: "row_gone" })
          }
          if (error) {
            if (isBillingHasSharesDbError(error)) {
              // 前面的期別可能已寫入：先重算，讓已寫入部分的試算金額與尾差一致，再回 409。
              await recomputeAfterPartialWrite(tenantId, projectId)
              res.status(409).json({ error: "billing_has_bonus_shares", installmentNo: item.installmentNo, message: BONUS_SHARES_KIND_MESSAGE })
              return
            }
            // 其他錯誤不中斷整批，但回 warnings 讓前端保留這一期的草稿、提示重試。
            logger.warn({ projectId, billingId: item.id, code: error.code }, "PUT billings: update failed")
            writeWarnings.push({ billingId: item.id, code: "update_failed" })
          }
        } else {
          const { error } = await supabaseAdmin.from("project_billings").insert({
            tenant_id: tenantId,
            project_id: projectId,
            installment_no: item.installmentNo,
            ...fields,
            created_by_emp_id: scope.self.id,
          })
          if (error) {
            // 前面的期別可能已寫入：不論哪種錯誤，提早返回前都先重算已寫入部分。
            await recomputeAfterPartialWrite(tenantId, projectId)
            if (error.code === "23505") {
              res.status(409).json({ error: "installment_no_taken", installmentNo: item.installmentNo })
              return
            }
            next(new Error(`PUT /projects/${projectId}/billings: ${error.message}`))
            return
          }
        }
      }

      // 每一期都沒寫成（row_gone）且專案已刪除 → 404（不是「部分成功」）。
      const goneCount = writeWarnings.filter((w) => typeof w !== "string" && w.code === "row_gone").length
      if (goneCount > 0 && goneCount === payload.filter((i) => i.id).length && payload.every((i) => i.id)) {
        const { data: proj } = await supabaseAdmin
          .from("projects")
          .select("id")
          .eq("tenant_id", tenantId)
          .eq("id", projectId)
          .is("deleted_at", null)
          .maybeSingle()
        if (!proj) {
          res.status(404).json({ error: "not_found", message: "專案已刪除，請重新整理" })
          return
        }
      }
      await recomputeBillings(tenantId, projectId, {
        allowInvoicedIds: invoicedChanges.length > 0 && ackCovers(ack, invoicedChanges) ? invoicedChanges.map((c) => c.billingId) : [],
      })
      if (invoicedChanges.length > 0 && ackCovers(ack, invoicedChanges)) {
        await recordInvoicedChanges(tenantId, invoicedChanges, ack.reason, scope.self.id, "PUT /projects/:id/billings（確認已開票期別金額變動）")
      }
      // 競態：預測之後有人開票或改期程 → 已開票期別金額未經確認變動（已寫入無法回滾：記備註與稽核，回 409 conflict_retry）。
      const raced = await verifyInvoicedAfterWrite(tenantId, projectId, { rows: existing, changes: invoicedChanges }, invoicedChanges, scope.self.id, "PUT /projects/:id/billings")
      if (raced.length > 0) {
        res.status(409).json(invoicedRaceBody(raced))
        return
      }
      // 期別金額變小 → 已設定的每期分潤可能超額：不擋（分潤只是紀錄），回 warnings 讓前端顯示黃色提示。
      const over = await billingsOverShareLimit(tenantId, projectId)
      await respondSchedule(tenantId, projectId, res, {
        warnings: [...writeWarnings, ...over.map((billingId) => ({ billingId, code: "shares_exceed_amount" as const }))],
      })
    } catch (err) {
      // 寫到一半拋例外：已寫入部分先重算（失敗只 log），再交給錯誤處理。
      if (writesStarted) await recomputeAfterPartialWrite(tenantId, projectId)
      next(err)
    }
  },
)

// ── POST /billings/:id/bill — 標記已請款（金額凍結） ──────────────────
billingsRouter.post(
  "/billings/:id/bill",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = billSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const loaded = await loadBillingForWrite(tenantId, userId, req.params.id as string)
      if (!loaded.ok) {
        res.status(loaded.status).json({ error: loaded.error })
        return
      }
      let row = loaded.row
      // 舊階段鎖定：還沒請的款屬於新階段（新合約＝原合約 − 已請款），不能再從舊階段請。
      if (rejectIfLocked(res, loaded.project)) return
      if (row.billed_on) {
        res.status(409).json({ error: "already_billed" })
        return
      }

      // 沒帶金額就用目前的有效金額（覆寫 ?? 試算）。**凍結在這一刻**——
      // 之後追加減帳改變分母，這一期不再跟著變。
      if (parsed.data.billedAmount == null && effectiveBillingAmount(row) === null && row.percentage !== null) {
        const fresh = await refreshStaleBilling(req, res, tenantId, row, loaded.self.id, "POST /billings/:id/bill")
        if (!fresh) return
        row = fresh
      }
      const fallback = num(row.override_amount) ?? num(row.calculated_amount)
      const billedAmount = parsed.data.billedAmount ?? fallback
      if (billedAmount === null) {
        // 沒有合約就算不出金額，硬記一筆 0 元請款是錯的。
        res.status(400).json({ error: "amount_unknown" })
        return
      }
      // 這一期凍結後尾差改落到別期：若會讓「已開票但未請款」的期別金額變動 → 409（帶 ack＋理由才放行）。
      const ack = invoicedAckOf(req.body)
      if ("error" in ack) {
        res.status(400).json({ error: ack.error })
        return
      }
      const plan = await planInvoicedChanges(tenantId, row.project_id, {
        rows: (rows) => rows.map((r) => (r.id === row.id ? { ...toScheduleInput(r), billed: true, billedAmount } : toScheduleInput(r))),
        // 這一期自己已開票、請款金額卻跟發票時的有效金額不同 → 也要確認（發票金額與請款金額會對不上）。
        extra: (rows) => {
          const self = rows.find((r) => r.id === row.id)
          if (!self || !isInvoicedBilling(self)) return []
          const before = storedEffectiveAmount(self)
          // 前值為空（沒有合約、也沒有人工金額）＝發票時就沒有金額基準，不必確認。
          return before === null || Math.round(before) === Math.round(billedAmount)
            ? []
            : [{ billingId: self.id, installmentNo: self.installment_no, before, after: billedAmount }]
        },
      })
      const invoicedChanges = plan.changes
      if (invoicedChanges.length > 0 && !ackCovers(ack, invoicedChanges)) {
        res.status(409).json(invoicedChangeConflictBody(invoicedChanges))
        return
      }

      const { data: updated, error } = await supabaseAdmin
        .from("project_billings")
        .update({
          billed_on: parsed.data.billedOn ?? taipeiToday(),
          billed_amount: billedAmount,
        })
        .eq("tenant_id", tenantId)
        .eq("project_id", row.project_id)
        .eq("id", row.id)
        // 讀到之後這一期（或整個專案）被刪除：不寫進已刪除的列（2026-11-12 驗收）。
        .is("deleted_at", null)
        .select("id")
      if (error) {
        next(new Error(`POST /billings/${req.params.id}/bill: ${error.message}`))
        return
      }
      if (!updated || updated.length === 0) {
        res.status(404).json(BILLING_GONE_BODY)
        return
      }
      // 這一期凍結後，尾差要改落到下一個未請款的期別。
      await recomputeBillings(tenantId, row.project_id, {
        allowInvoicedIds: invoicedChanges.length > 0 && ackCovers(ack, invoicedChanges) ? invoicedChanges.map((c) => c.billingId) : [],
      })
      if (invoicedChanges.length > 0 && ackCovers(ack, invoicedChanges)) {
        await recordInvoicedChanges(tenantId, invoicedChanges, ack.reason, loaded.self.id, "POST /billings/:id/bill（確認已開票期別金額變動）")
      }
      const raced = await verifyInvoicedAfterWrite(tenantId, row.project_id, plan, invoicedChanges, loaded.self.id, "POST /billings/:id/bill")
      if (raced.length > 0) {
        res.status(409).json(invoicedRaceBody(raced))
        return
      }
      await respondSchedule(tenantId, row.project_id, res)
    } catch (err) {
      next(err)
    }
  },
)

// ── POST /billings/:id/unbill — 取消請款標記，必填理由 ────────────────
billingsRouter.post(
  "/billings/:id/unbill",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = reasonSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "reason_required" })
      return
    }
    try {
      const loaded = await loadBillingForWrite(tenantId, userId, req.params.id as string)
      if (!loaded.ok) {
        res.status(loaded.status).json({ error: loaded.error })
        return
      }
      const row = loaded.row
      // 舊階段鎖定：已請款金額是新階段合約金額的依據，不能再退回。
      if (rejectIfLocked(res, loaded.project)) return
      if (!row.billed_on) {
        res.status(409).json({ error: "not_billed" })
        return
      }

      // 取消請款後這一期回到試算、尾差可能改落點：若會讓「已開票但未請款」的期別金額變動 → 409（帶 ack＋理由才放行）。
      const ack = invoicedAckOf(req.body)
      if ("error" in ack) {
        res.status(400).json({ error: ack.error })
        return
      }
      // 含這一期自己：已開票的期別取消請款後回到試算金額，前值是請款金額（2026-11-18 驗收）。
      const plan = await planInvoicedChanges(tenantId, row.project_id, {
        rows: (rows) => rows.map((r) => (r.id === row.id ? { ...toScheduleInput(r), billed: false, billedAmount: null } : toScheduleInput(r))),
      })
      const invoicedChanges = plan.changes
      if (invoicedChanges.length > 0 && !ackCovers(ack, invoicedChanges)) {
        res.status(409).json(invoicedChangeConflictBody(invoicedChanges))
        return
      }

      const note = appendNote(row.note, `取消請款（原 ${row.billed_on}）：${parsed.data.reason}`)
      const { data: updated, error } = await supabaseAdmin
        .from("project_billings")
        .update({ billed_on: null, billed_amount: null, note })
        .eq("tenant_id", tenantId)
        .eq("project_id", row.project_id)
        .eq("id", row.id)
        // 讀到之後這一期（或整個專案）被刪除：不寫進已刪除的列（2026-11-12 驗收）。
        .is("deleted_at", null)
        .select("id")
      if (error) {
        next(new Error(`POST /billings/${req.params.id}/unbill: ${error.message}`))
        return
      }
      if (!updated || updated.length === 0) {
        res.status(404).json(BILLING_GONE_BODY)
        return
      }
      await recomputeBillings(tenantId, row.project_id, {
        // 這一期自己回到試算：守門已比過「請款金額 → 試算」（不同就在 changes 裡要確認），所以一律放行它自己。
        allowInvoicedIds: [row.id, ...(invoicedChanges.length > 0 && ackCovers(ack, invoicedChanges) ? invoicedChanges.map((c) => c.billingId) : [])],
      })
      if (invoicedChanges.length > 0 && ackCovers(ack, invoicedChanges)) {
        await recordInvoicedChanges(tenantId, invoicedChanges, ack.reason, loaded.self.id, "POST /billings/:id/unbill（確認已開票期別金額變動）")
      }
      const raced = await verifyInvoicedAfterWrite(tenantId, row.project_id, plan, invoicedChanges, loaded.self.id, "POST /billings/:id/unbill")
      if (raced.length > 0) {
        res.status(409).json(invoicedRaceBody(raced))
        return
      }
      await respondSchedule(tenantId, row.project_id, res)
    } catch (err) {
      next(err)
    }
  },
)

/* ──────────────────────────────────────────────────────────────────
 * P3：開票／入帳
 * ────────────────────────────────────────────────────────────────── */

// ── POST /billings/:id/invoice — 記錄開票（發票號碼＋日期） ──────────
billingsRouter.post(
  "/billings/:id/invoice",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = invoiceSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const loaded = await loadBillingForWrite(tenantId, userId, req.params.id as string)
      if (!loaded.ok) {
        res.status(loaded.status).json({ error: loaded.error })
        return
      }
      const row = loaded.row
      // 舊階段鎖定：已請款的期款可以補登發票；沒請款的不行。
      if (!row.billed_on && rejectIfLocked(res, loaded.project)) return
      // 技師公會代墊（代墊款）不開發票（2026-11-18）。
      if (isAdvanceBillingKind(row.kind)) {
        res.status(400).json({ error: "advance_not_invoiceable" })
        return
      }
      if (isInvoicedBilling(row)) {
        res.status(409).json({ error: "already_invoiced" })
        return
      }
      if (await scheduleVersionStale(tenantId, row.project_id, parsed.data.expectedVersion)) {
        res.status(409).json(SCHEDULE_STALE_BODY)
        return
      }
      const mismatch = amountMismatchBody(row, parsed.data.expectedAmount)
      if (mismatch) {
        res.status(409).json(mismatch)
        return
      }
      const warnings: Warning[] = []
      // 順序不擋只提醒：先開票再請款在工程業真的會發生。
      if (!row.billed_on) warnings.push("invoiced_before_billed")

      const patch = { invoice_no: parsed.data.invoiceNo, invoiced_on: parsed.data.invoicedOn ?? taipeiToday() }
      const { data: updated, error } = await supabaseAdmin
        .from("project_billings")
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("project_id", row.project_id)
        .eq("id", row.id)
        // 讀到之後這一期（或整個專案）被刪除：不寫進已刪除的列（2026-11-12 驗收）。
        .is("deleted_at", null)
        .select("id")
      if (error) {
        next(new Error(`POST /billings/${req.params.id}/invoice: ${error.message}`))
        return
      }
      if (!updated || updated.length === 0) {
        res.status(404).json(BILLING_GONE_BODY)
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "project_billings",
        recordId: row.id,
        action: "UPDATE",
        oldRow: { invoice_no: row.invoice_no, invoiced_on: row.invoiced_on },
        newRow: patch,
        actorEmpId: loaded.self.id,
        context: "POST /billings/:id/invoice",
      })
      await respondSchedule(tenantId, row.project_id, res, { warnings })
    } catch (err) {
      next(err)
    }
  },
)

// ── POST /billings/:id/uninvoice — 撤銷開票（作廢／重開），必填理由 ──
billingsRouter.post(
  "/billings/:id/uninvoice",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = reasonSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "reason_required" })
      return
    }
    try {
      const loaded = await loadBillingForWrite(tenantId, userId, req.params.id as string)
      if (!loaded.ok) {
        res.status(loaded.status).json({ error: loaded.error })
        return
      }
      const row = loaded.row
      // 舊階段鎖定：只先開票、沒請款的期款，撤銷開票等於取消這一期。
      if (!row.billed_on && rejectIfLocked(res, loaded.project)) return
      if (!isInvoicedBilling(row)) {
        res.status(409).json({ error: "not_invoiced" })
        return
      }
      const note = appendNote(
        row.note,
        `撤銷開票（原 ${row.invoiced_on ?? "-"} 發票 ${row.invoice_no ?? "-"}）：${parsed.data.reason}`,
      )
      const { data: updated, error } = await supabaseAdmin
        .from("project_billings")
        .update({ invoice_no: null, invoiced_on: null, note })
        .eq("tenant_id", tenantId)
        .eq("project_id", row.project_id)
        .eq("id", row.id)
        // 讀到之後這一期（或整個專案）被刪除：不寫進已刪除的列（2026-11-12 驗收）。
        .is("deleted_at", null)
        .select("id")
      if (error) {
        next(new Error(`POST /billings/${req.params.id}/uninvoice: ${error.message}`))
        return
      }
      if (!updated || updated.length === 0) {
        res.status(404).json(BILLING_GONE_BODY)
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "project_billings",
        recordId: row.id,
        action: "UPDATE",
        oldRow: { invoice_no: row.invoice_no, invoiced_on: row.invoiced_on },
        newRow: { invoice_no: null, invoiced_on: null, reason: parsed.data.reason },
        actorEmpId: loaded.self.id,
        context: "POST /billings/:id/uninvoice",
      })
      await respondSchedule(tenantId, row.project_id, res)
    } catch (err) {
      next(err)
    }
  },
)

// ── POST /billings/:id/reinvoice — 修正開票（撤銷＋重新登記一次完成），必填理由 ──
/**
 * 2026-11-18 業主：申請單上已開票的發票號碼／日期被鎖住，不知道怎麼改。系統沒有電子發票串接，發票號碼只是
 * 手動登記（project_billings.invoice_no／invoiced_on），所以「修正」＝同一個請求內撤銷舊登記並寫入新號碼／日期：
 *   • 權限同 uninvoice（loadBillingForWrite：本期所屬專案的 finance）。
 *   • 必須已開票（號碼或日期任一有值）→ 否則 409 not_invoiced；新值與舊值完全相同 → 400 unchanged。
 *   • 條件寫入：只在發票號碼／日期仍是讀到的舊值時更新；期間被別人改過（並發）→ 409 invoice_changed，不覆蓋。
 *   • 該期備註追加一行「修正開票（原 日期 發票 號碼 → 新 日期 發票 號碼）：理由」，稽核留新舊值與理由。
 */
billingsRouter.post(
  "/billings/:id/reinvoice",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = reinvoiceSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      const missingReason = !parsed.error.issues.some((i) => i.path[0] !== "reason")
      res.status(400).json(missingReason ? { error: "reason_required" } : { error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const loaded = await loadBillingForWrite(tenantId, userId, req.params.id as string)
      if (!loaded.ok) {
        res.status(loaded.status).json({ error: loaded.error })
        return
      }
      const row = loaded.row
      if (isAdvanceBillingKind(row.kind)) {
        res.status(400).json({ error: "advance_not_invoiceable" })
        return
      }
      if (!isInvoicedBilling(row)) {
        res.status(409).json({ error: "not_invoiced" })
        return
      }
      if (await scheduleVersionStale(tenantId, row.project_id, parsed.data.expectedVersion)) {
        res.status(409).json(SCHEDULE_STALE_BODY)
        return
      }
      const reMismatch = amountMismatchBody(row, parsed.data.expectedAmount)
      if (reMismatch) {
        res.status(409).json(reMismatch)
        return
      }
      const { invoiceNo, invoicedOn, reason } = parsed.data
      if (invoiceNo === (row.invoice_no ?? "").trim() && invoicedOn === row.invoiced_on) {
        res.status(400).json({ error: "unchanged" })
        return
      }
      const note = appendNote(
        row.note,
        `修正開票（原 ${row.invoiced_on ?? "-"} 發票 ${row.invoice_no ?? "-"} → 新 ${invoicedOn} 發票 ${invoiceNo}）：${reason}`,
      )
      let query = supabaseAdmin
        .from("project_billings")
        .update({ invoice_no: invoiceNo, invoiced_on: invoicedOn, note })
        .eq("tenant_id", tenantId)
        .eq("project_id", row.project_id)
        .eq("id", row.id)
        .is("deleted_at", null)
      // 並發保護：發票欄位仍是讀到的舊值才寫（null 要用 is）。
      query = row.invoice_no === null ? query.is("invoice_no", null) : query.eq("invoice_no", row.invoice_no)
      query = row.invoiced_on === null ? query.is("invoiced_on", null) : query.eq("invoiced_on", row.invoiced_on)
      const { data: updated, error } = await query.select("id")
      if (error) {
        next(new Error(`POST /billings/${req.params.id}/reinvoice: ${error.message}`))
        return
      }
      if (!updated || updated.length === 0) {
        // 0 列：被刪除 → 404；還在 → 發票欄位已被別人改過 → 409。
        const { data: still } = await supabaseAdmin
          .from("project_billings")
          .select("id")
          .eq("tenant_id", tenantId)
          .eq("id", row.id)
          .is("deleted_at", null)
          .maybeSingle()
        if (!still) res.status(404).json(BILLING_GONE_BODY)
        else res.status(409).json({ error: "invoice_changed" })
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "project_billings",
        recordId: row.id,
        action: "UPDATE",
        oldRow: { invoice_no: row.invoice_no, invoiced_on: row.invoiced_on },
        newRow: { invoice_no: invoiceNo, invoiced_on: invoicedOn, reason },
        actorEmpId: loaded.self.id,
        context: "POST /billings/:id/reinvoice",
      })
      await respondSchedule(tenantId, row.project_id, res)
    } catch (err) {
      next(err)
    }
  },
)

// ── POST /billings/:id/receive — 記錄入帳（日期＋實收金額） ──────────
billingsRouter.post(
  "/billings/:id/receive",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = receiveSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const loaded = await loadBillingForWrite(tenantId, userId, req.params.id as string)
      if (!loaded.ok) {
        res.status(loaded.status).json({ error: loaded.error })
        return
      }
      let row = loaded.row
      // 舊階段鎖定：只有已請款或已開票的期款能登錄入帳。
      if (!row.billed_on && !isInvoicedBilling(row) && rejectIfLocked(res, loaded.project)) return
      if (row.received_on) {
        res.status(409).json({ error: "already_received" })
        return
      }
      if (parsed.data.receivedAmount == null && effectiveBillingAmount(row) === null && row.percentage !== null) {
        const fresh = await refreshStaleBilling(req, res, tenantId, row, loaded.self.id, "POST /billings/:id/receive")
        if (!fresh) return
        row = fresh
      }
      // 預設實收＝該期有效金額（已請款 ?? 覆寫 ?? 試算，未稅）。
      const receivedAmount = parsed.data.receivedAmount ?? effectiveBillingAmount(row)
      if (receivedAmount === null) {
        res.status(400).json({ error: "amount_unknown" })
        return
      }
      const warnings: Warning[] = []
      if (!row.invoiced_on) warnings.push("received_before_invoiced")
      if (!row.billed_on) warnings.push("received_before_billed")

      const patch = { received_on: parsed.data.receivedOn ?? taipeiToday(), received_amount: receivedAmount }
      // 季獎金只補發「封存日之後入帳」的尾款：補登封存日（含）以前的入帳不會產生獎金，明講出來。
      if (isReplacedLocked(loaded.project)) {
        const tz = await getTenantTimezone(tenantId)
        if (patch.received_on <= localDateKey(loaded.project.archived_at as string, tz)) warnings.push("received_before_archive_no_bonus")
      }
      const { data: updated, error } = await supabaseAdmin
        .from("project_billings")
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("project_id", row.project_id)
        .eq("id", row.id)
        // 讀到之後這一期（或整個專案）被刪除：不寫進已刪除的列（2026-11-12 驗收）。
        .is("deleted_at", null)
        .select("id")
      if (error) {
        next(new Error(`POST /billings/${req.params.id}/receive: ${error.message}`))
        return
      }
      if (!updated || updated.length === 0) {
        res.status(404).json(BILLING_GONE_BODY)
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "project_billings",
        recordId: row.id,
        action: "UPDATE",
        oldRow: { received_on: row.received_on, received_amount: row.received_amount },
        newRow: patch,
        actorEmpId: loaded.self.id,
        context: "POST /billings/:id/receive",
      })
      // M22：入帳改變了每個人的應得金額，draft 獎金批次跟著重算（best-effort）。
      const bonusRunsRecomputed = await recomputeBonusRuns(tenantId, "POST /billings/:id/receive")
      await respondSchedule(tenantId, row.project_id, res, { warnings, bonusRunsRecomputed })
    } catch (err) {
      next(err)
    }
  },
)

// ── POST /billings/:id/unreceive — 撤銷入帳（退票／誤登），必填理由 ──
billingsRouter.post(
  "/billings/:id/unreceive",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = reasonSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "reason_required" })
      return
    }
    try {
      const loaded = await loadBillingForWrite(tenantId, userId, req.params.id as string)
      if (!loaded.ok) {
        res.status(loaded.status).json({ error: loaded.error })
        return
      }
      const row = loaded.row
      if (!row.received_on) {
        res.status(409).json({ error: "not_received" })
        return
      }
      const note = appendNote(
        row.note,
        `撤銷入帳（原 ${row.received_on} 實收 ${num(row.received_amount) ?? "-"}）：${parsed.data.reason}`,
      )
      const { data: updated, error } = await supabaseAdmin
        .from("project_billings")
        .update({ received_on: null, received_amount: null, note })
        .eq("tenant_id", tenantId)
        .eq("project_id", row.project_id)
        .eq("id", row.id)
        // 讀到之後這一期（或整個專案）被刪除：不寫進已刪除的列（2026-11-12 驗收）。
        .is("deleted_at", null)
        .select("id")
      if (error) {
        next(new Error(`POST /billings/${req.params.id}/unreceive: ${error.message}`))
        return
      }
      if (!updated || updated.length === 0) {
        res.status(404).json(BILLING_GONE_BODY)
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "project_billings",
        recordId: row.id,
        action: "UPDATE",
        oldRow: { received_on: row.received_on, received_amount: row.received_amount },
        newRow: { received_on: null, received_amount: null, reason: parsed.data.reason },
        actorEmpId: loaded.self.id,
        context: "POST /billings/:id/unreceive",
      })
      // M22：撤銷入帳同樣要讓 draft 批次退回去（不然帳撤了、獎金還照舊算）。
      const bonusRunsRecomputed = await recomputeBonusRuns(tenantId, "POST /billings/:id/unreceive")
      await respondSchedule(tenantId, row.project_id, res, { bonusRunsRecomputed })
    } catch (err) {
      next(err)
    }
  },
)
