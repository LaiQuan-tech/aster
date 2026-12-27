import { Router, type Request, type Response, type NextFunction } from "express"
import { isBossOrPlatformAdmin, loadConfiguredBossEmpId } from "../lib/boss.js"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { withAmountOnlyReason } from "../services/billing-override.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { rejectIfLocked } from "../services/project-lock.js"
import { loadProjectScope } from "../services/project-scope.js"
import { num } from "../services/billing-store.js"
import {
  SUBCONTRACT_KINDS,
  computeSubcontractPayments,
  round0,
  withheldAmount,
  DEFAULT_WITHHOLDING_RATE,
  DEFAULT_WITHHOLDING_THRESHOLD,
} from "../services/project-money.js"
import {
  SUBCONTRACT_COLS,
  PAYMENT_COLS,
  loadSubcontracts,
  loadPayments,
  serializeSubcontract,
  type SubcontractRow,
  type PaymentRow,
} from "../services/project-application-store.js"
import { loadPaymentAcceptance, paymentsHaveAcceptance } from "../services/disbursements.js"
import { invalidSubcontractVendorNameBody, loadRosterNameKeyIndex, mustBindVendorBody, rosterMatchesOf, similarVendorBody, type RosterVendor } from "../services/roster-name-keys.js"
import { invalidNameMessage } from "../lib/payee-name.js"
import { firstNewlyPickedInactive } from "../services/company-lifecycle.js"
import { writeAuditLog, writeAuditLogStrict } from "../services/audit.js"
import { columnsExist } from "../lib/schema-compat.js"
import { recomputeBonusRunsBestEffort } from "../services/bonus-run-store.js"
import { isProjectDeletedError, isRowDeletedError } from "../middleware/project-deleted.js"
import { countableAllocations } from "../services/project-delete.js"

export const subcontractsRouter = Router()

/**
 * 副委託（下包工程／技師簽證費）與其分期放款（P3）。
 *
 * 我方是甲方：發包給協力廠商或技師，分期放款、依各列代扣率代扣（新建預設 0＝不代扣；起扣門檻預設 20,000），
 * 收據可能開給集團另一家公司（`receiptIssuerCompanyId` ≠ `payingCompanyId`）。
 *
 * 權限：finance（HR／該案 lead／該案部門主管）。
 *
 * ── 整批 PUT，比照 billings ──────────────────────────────────────────
 * 帶 id 更新、沒 id 新增、未出現的軟刪（必填 `deleteReason`）。
 * 有**已付款期別**的副委託不可移除（409 `paid`）——錢已經付出去了。
 *
 * ── 期款：金額算法與請款期程同一套 ──────────────────────────────────
 * `amount = round(percentage × 下包金額)`，末期吸收尾差（`computeInstallments`），
 * 可 `overrideAmount + overrideReason`。已付（`paidOn`）的期別凍結金額；
 * `withheldAmount = amount > 門檻 ? round(amount × 扣繳率) : 0` 按期算。
 *
 * ⚠️ `project_subcontract_payments` 沒有軟刪欄位、又掛了 no_hard_delete
 * trigger（sql/0028），所以**期款列不能移除**：payload 漏掉既有列一律 409
 * `payment_not_removable`（已付的回 `paid`）。要「拿掉」一期就把它的百分比
 * 改成 0。測試租戶雖然刪得掉，這裡刻意不刪，免得正式環境行為不一樣。
 *
 * ── 驗收確認（M5，2026-09-23）────────────────────────────────────────
 * 每期多了 `accepted_on` / `accepted_by_emp_id` / `acceptance_note`：**沒驗收就
 * 不能放款**（放款專區建單／改分攤／送簽／付款都會擋，409 `acceptance_required`，
 * 見 services/disbursements.ts `assertPaymentsAccepted`）。這裡提供兩個寫入點：
 * 整批 PUT 帶 `acceptedOn` / `acceptanceNote`，以及單期的
 * `POST …/payments/:installmentNo/accept`（專案頁每期的「驗收確認」鈕）。
 * **已付款的期別不可清掉驗收日**（400 `acceptance_locked`）——錢都付了還說沒驗收。
 * 欄位尚未套用（migration 0050）時整段略過，行為與上線前一致。
 *
 * ── 與放款專區的分工 ────────────────────────────────────────────────
 * 期款有 `disbursement_id`（放款專區連動付清）時，放款日／實付／撤銷付款
 * 一律 409 `linked_to_disbursement`——單一真相在匯款單，要改就作廢那張單。
 * I-3（2026-12-27）起**專案頁不能再直接填放款日**（409 `payment_requires_disbursement`），只能由放款單
 * 連動；之前手動標記已付的舊資料保留（原樣送回放行、可填理由撤銷），放款專區列表可用 `manualPaid=1` 找出來補單。
 *
 * ── 事務所／代扣日期／發票（2026-11-10，migration 0089）─────────────────
 * 類型多一種 `firm`（事務所）。firm 記 `withholdingDate`（代扣日期），其他類型記
 * `invoiceNo`（≤40）＋`invoiceDate`（發票）；**存檔時不相關的那一組一律存 null**
 * （類型切換不會留下殘值）。三欄在 payload 裡「沒帶」＝沿用 DB 現值（申請單的整批 PUT
 * 不認得這三欄，不能被它清掉）；帶 null＝清空。日期必須是真實存在的 YYYY-MM-DD。
 * 欄位尚未套用（0089 未套）時：讀取回 null、寫入略過三欄；類型選 firm 回 409
 * `migration_required`（kind CHECK 也還沒放寬，硬寫會 500）。回應帶
 * `features.firmInvoice` 讓前端決定要不要開放「事務所」。
 */

const dateRe = /^\d{4}-\d{2}-\d{2}$/

/** YYYY-MM-DD 且是真實存在的日期（擋 2026-02-30 這種 regex 會放行、Postgres 會 500 的值）。 */
export function isRealDate(v: string): boolean {
  if (!dateRe.test(v)) return false
  const [y, m, d] = v.split("-").map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}
const realDate = z.string().refine(isRealDate, { message: "invalid_date" })

/** migration 0089 的三欄。 */
const SUB_EXTRA_COLS = "withholding_date, invoice_no, invoice_date"
const subExtrasAvailable = () => columnsExist("project_subcontracts", SUB_EXTRA_COLS)

/**
 * 依類型決定這一列要寫哪幾個 0089 欄位：firm → 代扣日期（發票清 null）；其他 → 發票（代扣日期清 null）。
 * 「沒帶」的欄位不出現在回傳物件裡＝沿用 DB 現值。純函式，測試直接打。
 * PUT 呼叫時傳入的 kind 是「有效類型」：有帶用帶的；更新沒帶用 DB 現有 kind（不改類型）；新建沒帶＝subcontract。
 */
export function subcontractExtraFields(p: {
  kind?: string
  withholdingDate?: string | null
  invoiceNo?: string | null
  invoiceDate?: string | null
}): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  if ((p.kind ?? "subcontract") === "firm") {
    if (p.withholdingDate !== undefined) out.withholding_date = p.withholdingDate || null
    out.invoice_no = null
    out.invoice_date = null
  } else {
    out.withholding_date = null
    if (p.invoiceNo !== undefined) out.invoice_no = p.invoiceNo?.trim() || null
    if (p.invoiceDate !== undefined) out.invoice_date = p.invoiceDate || null
  }
  return out
}

const subcontractItem = z.object({
  id: z.string().uuid().optional(),
  kind: z.enum(SUBCONTRACT_KINDS).optional(),
  discipline: z.string().trim().max(40).nullish(),
  vendorId: z.string().uuid().nullish(),
  vendorName: z.string().trim().max(120).nullish(),
  contact: z.string().trim().max(120).nullish(),
  item: z.string().trim().max(200).nullish(),
  amount: z.number().nonnegative().max(1e12),
  billingBasis: z.string().trim().max(200).nullish(),
  orderType: z.enum(["quotation", "contract"]).nullish(),
  contractId: z.string().uuid().nullish(),
  withholdingRate: z.number().min(0).max(1).nullish(),
  withholdingThreshold: z.number().int().min(0).max(1e9).nullish(),
  /** 0089：代扣日期（firm 用）。 */
  withholdingDate: realDate.nullish(),
  /** 0089：發票號碼／日期（firm 以外用）。 */
  invoiceNo: z.string().trim().max(40).nullish(),
  invoiceDate: realDate.nullish(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
  note: z.string().trim().max(2000).nullish(),
  /** 第八輪：既有列原本綁名冊廠商、這次 vendorId 有變（改綁或解除綁定）時必填（不論有無未付期款；寫嚴格稽核）。 */
  rebindReason: z.string().trim().max(500).optional(),
  /** 第八輪：非登錄名稱與名冊廠商相近（vendor_name_similar）但確為不同公司時的說明（寫嚴格稽核）。 */
  confirmDistinctReason: z.string().trim().max(500).optional(),
})

const putSubcontractsBody = z.object({
  subcontracts: z.array(subcontractItem).max(100),
  /** 有要移除的列時必填。 */
  deleteReason: z.string().trim().min(1).max(500).optional(),
})

const paymentItem = z.object({
  id: z.string().uuid().optional(),
  installmentNo: z.number().int().min(1).max(999),
  percentage: z.number().min(0).max(100).nullish(),
  overrideAmount: z.number().nonnegative().nullish(),
  overrideReason: z.string().trim().max(1000).nullish(),
  dueWhen: z.string().trim().max(200).nullish(),
  paidOn: z.string().regex(dateRe).nullish(),
  /** 實付（毛額 − 代扣）。省略時＝有效毛額 − 代扣。 */
  paidAmount: z.number().nonnegative().nullish(),
  payingCompanyId: z.string().uuid().nullish(),
  receiptIssuerCompanyId: z.string().uuid().nullish(),
  receiptRef: z.string().trim().max(120).nullish(),
  note: z.string().trim().max(2000).nullish(),
  /** M5 驗收確認日；null＝取消驗收（已付款的期別不可清）。 */
  acceptedOn: z.string().regex(dateRe).nullish(),
  acceptanceNote: z.string().trim().max(1000).nullish(),
})

const acceptBody = z.object({
  acceptedOn: z.string().regex(dateRe).optional(),
  note: z.string().trim().max(1000).nullish(),
})

const putPaymentsBody = z.object({
  payments: z.array(paymentItem).max(100),
  /** 把已付的期別改回未付時必填（撤銷一個付款事件要有理由，同 unbill）。 */
  reason: z.string().trim().min(1).max(500).optional(),
})

/**
 * M5：`serializeSubcontract`（services/project-application-store.ts）是好幾個模組
 * 共用的純函式，不在本 WP 範圍；驗收三欄改在這裡查出來後掛回期款物件上，形狀
 * 與其他期款欄位一致（`acceptedOn` / `acceptedByEmpId` / `acceptanceNote`）。
 * 欄位尚未套用時 `loadPaymentAcceptance` 回 null，這裡就原樣回傳。
 */
async function withAcceptance<T extends { payments?: Array<Record<string, unknown>> }>(
  tenantId: string,
  subcontracts: T[],
): Promise<T[]> {
  const ids = subcontracts.flatMap((s) => (s.payments ?? []).map((p) => p.id as string | undefined)).filter((v): v is string => !!v)
  const acceptance = await loadPaymentAcceptance(tenantId, ids)
  if (acceptance === null) return subcontracts
  for (const sub of subcontracts) {
    for (const p of sub.payments ?? []) {
      const row = acceptance.get(p.id as string)
      p.acceptedOn = row?.accepted_on ?? null
      p.acceptedByEmpId = row?.accepted_by_emp_id ?? null
      p.acceptanceNote = row?.acceptance_note ?? null
    }
  }
  return subcontracts
}

/**
 * 0089 三欄：serializeSubcontract 是共用純函式（SUBCONTRACT_COLS 也被年度表等共用），
 * 比照 withAcceptance 在這裡另查後掛回去。欄位未套用時一律 null。
 */
async function withExtras<T extends { id: string }>(tenantId: string, subcontracts: T[], available: boolean) {
  const byId = new Map<string, { withholding_date: string | null; invoice_no: string | null; invoice_date: string | null }>()
  if (available && subcontracts.length > 0) {
    const { data, error } = await supabaseAdmin
      .from("project_subcontracts")
      .select(`id, ${SUB_EXTRA_COLS}`)
      .eq("tenant_id", tenantId)
      .in("id", subcontracts.map((s) => s.id))
    if (error) throw new Error(`withExtras: ${error.message}`)
    for (const r of (data ?? []) as Array<{ id: string; withholding_date: string | null; invoice_no: string | null; invoice_date: string | null }>) {
      byId.set(r.id, r)
    }
  }
  return subcontracts.map((s) => {
    const r = byId.get(s.id)
    return { ...s, withholdingDate: r?.withholding_date ?? null, invoiceNo: r?.invoice_no ?? null, invoiceDate: r?.invoice_date ?? null }
  })
}

async function respondSubcontracts(tenantId: string, projectId: string, res: Response, status = 200) {
  const extrasAvailable = await subExtrasAvailable()
  const subs = await loadSubcontracts(tenantId, projectId)
  const payments = await loadPayments(tenantId, subs.map((s) => s.id))
  const bySub = new Map<string, PaymentRow[]>()
  for (const p of payments) {
    const arr = bySub.get(p.subcontract_id)
    if (arr) arr.push(p)
    else bySub.set(p.subcontract_id, [p])
  }
  const serialized = await withExtras(
    tenantId,
    await withAcceptance(tenantId, subs.map((s) => serializeSubcontract(s, bySub.get(s.id) ?? []))),
    extrasAvailable,
  )
  const subcontractTotal = serialized.filter((s) => s.kind !== "technician").reduce((a, s) => a + s.amount, 0)
  const technicianTotal = serialized.filter((s) => s.kind === "technician").reduce((a, s) => a + s.amount, 0)
  res.status(status).json({
    subcontracts: serialized,
    summary: {
      subcontractTotal,
      technicianTotal,
      total: subcontractTotal + technicianTotal,
      paidTotal: serialized.reduce((a, s) => a + s.summary.paidTotal, 0),
      withheldTotal: serialized.reduce((a, s) => a + s.summary.withheldTotal, 0),
    },
    /** firmInvoice=false：migration 0089 未套用，前端不開放「事務所」與代扣日期／發票欄。 */
    features: { firmInvoice: extrasAvailable },
  })
}

async function idsExist(table: string, tenantId: string, ids: string[], extra?: (q: any) => any): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  let q = supabaseAdmin.from(table).select("id").eq("tenant_id", tenantId).in("id", ids)
  if (extra) q = extra(q)
  const { data, error } = await q
  if (error) throw new Error(`idsExist(${table}): ${error.message}`)
  return new Set((data ?? []).map((r: { id: string }) => r.id))
}

/** 本租戶名冊（未刪）裡這批廠商的名稱：id（小寫）→ name。不在名冊的不會出現在 Map 裡。 */
async function vendorNamesOf(tenantId: string, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map()
  const { data, error } = await supabaseAdmin
    .from("vendors")
    .select("id, name")
    .eq("tenant_id", tenantId)
    .in("id", ids)
    .is("deleted_at", null)
  if (error) throw new Error(`vendorNamesOf: ${error.message}`)
  return new Map((data ?? []).map((r: { id: string; name: string | null }) => [r.id.toLowerCase(), r.name ?? ""]))
}

/**
 * 這批公司 id 裡屬於本租戶的有哪些、各自是否啟用（停用的不能被新選成期款的付款公司／收據抬頭）。
 * 缺 `is_active` 一律當啟用。
 */
async function companyActiveStates(tenantId: string, ids: string[]): Promise<Map<string, boolean>> {
  if (ids.length === 0) return new Map()
  const { data, error } = await supabaseAdmin.from("companies").select("id, is_active").eq("tenant_id", tenantId).in("id", ids)
  if (error) throw new Error(`companyActiveStates: ${error.message}`)
  return new Map((data ?? []).map((r: { id: string; is_active?: boolean | null }) => [r.id, r.is_active !== false]))
}

/**
 * 重算一個副委託的期款：未付的期別寫回 amount／withheld_amount，已付的不動。
 * 下包金額改了、或期款百分比改了都要跑；與 billing-store.recomputeBillings 同一個理由
 * （試算值存進 DB，報表直接讀）。
 */
async function recomputePayments(tenantId: string, sub: SubcontractRow, payments: PaymentRow[]): Promise<void> {
  if (payments.length === 0) return
  const contractAmount = num(sub.amount) ?? 0
  const rate = num(sub.withholding_rate) ?? DEFAULT_WITHHOLDING_RATE
  const threshold = Number(sub.withholding_threshold ?? DEFAULT_WITHHOLDING_THRESHOLD)
  const result = computeSubcontractPayments(
    payments.map((p) => ({
      installmentNo: p.installment_no,
      percentage: num(p.percentage),
      overrideAmount: num(p.override_amount),
      paid: p.paid_on !== null,
      paidGrossAmount: num(p.override_amount) ?? num(p.amount),
    })),
    contractAmount,
    rate,
    threshold,
  )
  const byNo = new Map(result.rows.map((r) => [r.installmentNo, r]))
  for (const p of payments) {
    if (p.paid_on !== null) continue
    const next = byNo.get(p.installment_no)
    if (!next) continue
    // amount 欄＝系統試算：一般期別是含尾差的試算值；覆寫的期別存「純百分比算出來的數」
    // （試算與覆寫分開存才看得出偏離多少）。
    const pct = num(p.percentage)
    const rawCalc = pct === null ? 0 : round0(contractAmount * (pct / 100))
    const amount = next.calculatedAmount ?? rawCalc
    const withheld = next.withheldAmount
    if (num(p.amount) === amount && (num(p.withheld_amount) ?? 0) === withheld) continue
    const { error } = await supabaseAdmin
      .from("project_subcontract_payments")
      .update({ amount, withheld_amount: withheld, updated_at: new Date().toISOString() })
      .eq("tenant_id", tenantId)
      .eq("id", p.id)
    // 期款表沒有 deleted_at：讀到之後所屬副委託被軟刪除（或專案被刪除）時 DB 觸發器回 RD409／PD409——
    // 這只是試算重算，該副委託已不存在，略過即可，不讓已成功的主寫入變成 409／500（2026-11-12 驗收）。
    if (error && (isRowDeletedError(error) || isProjectDeletedError(error))) return
    if (error) throw new Error(`recomputePayments: ${error.message}`)
  }
}

// ── GET /projects/:id/subcontracts ────────────────────────────────────
subcontractsRouter.get(
  "/projects/:id/subcontracts",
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
      await respondSubcontracts(tenantId, req.params.id as string, res)
    } catch (err) {
      next(err)
    }
  },
)

// ── PUT /projects/:id/subcontracts — 整批 ─────────────────────────────
subcontractsRouter.put(
  "/projects/:id/subcontracts",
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
    const parsed = putSubcontractsBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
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
      // vendorId 大小寫不敏感（2026-11-16）：uuid 一律轉小寫再比對／寫入，大寫 uuid 不會被誤判為「換廠商」或查無此廠商。
      const payload = parsed.data.subcontracts.map((p) =>
        typeof p.vendorId === "string" ? { ...p, vendorId: p.vendorId.toLowerCase() } : p,
      )
      const extrasAvailable = await subExtrasAvailable()
      if (!extrasAvailable && payload.some((p) => p.kind === "firm")) {
        res.status(409).json({ error: "migration_required", feature: "subcontract_firm" })
        return
      }
      const existing = await loadSubcontracts(tenantId, projectId)
      const existingById = new Map(existing.map((s) => [s.id, s]))
      // 舊階段鎖定：不能新增、移除下包，也不能改下包金額；發票、代扣日期、備註等付款要用的欄位仍可改。
      const changesAmounts =
        payload.length !== existing.length ||
        payload.some((p) => {
          const cur = p.id ? existingById.get(p.id) : undefined
          return !cur || num(cur.amount) !== p.amount
        })
      if (changesAmounts && rejectIfLocked(res, scope.project)) return

      // 參照檢查：廠商要在名冊裡（未刪）、合約要是本案的（未作廢）。
      const vendorIds = [...new Set(payload.map((p) => p.vendorId).filter((v): v is string => !!v))]
      const contractIds = [...new Set(payload.map((p) => p.contractId).filter((v): v is string => !!v))]
      const [vendors, contracts] = await Promise.all([
        vendorNamesOf(tenantId, vendorIds),
        idsExist("contracts", tenantId, contractIds, (q) => q.eq("project_id", projectId).is("deleted_at", null)),
      ])
      // 既有列換了廠商（vendor_id 變動）的 id：寫入前檢查是否已有未作廢放款單分攤（R1a，2026-11-16）。
      const vendorChangedIds: string[] = []
      for (const p of payload) {
        if (p.id && !existingById.has(p.id)) {
          res.status(404).json({ error: "not_found", id: p.id })
          return
        }
        // 第九輪 M-2：只在這列的 vendorId 有變（新建列、或既有列改綁）時才檢查廠商存在／未刪——
        // 某列綁的廠商後來被刪，不該卡住整批原樣重存的其他列（也不卡這列本身原樣重存）。
        const prevForVendor = p.id ? existingById.get(p.id) : undefined
        const vendorIdChanged = !prevForVendor || (p.vendorId !== undefined && (p.vendorId ?? null) !== (prevForVendor.vendor_id ? prevForVendor.vendor_id.toLowerCase() : null))
        if (p.vendorId && vendorIdChanged && !vendors.has(p.vendorId)) {
          res.status(400).json({ error: "invalid_vendor", vendorId: p.vendorId })
          return
        }
        // 第七輪：新建列、或既有列改了名稱 → 名稱含不可見字元或西里爾／希臘字母 → 400 invalid_subcontract_vendor_name。
        // 既有列名稱沒變、原樣存檔不擋（不回溯）。
        {
          const prevRow = p.id ? existingById.get(p.id) : undefined
          const renamed = p.vendorName !== undefined && (!prevRow || (p.vendorName ?? "").trim() !== (prevRow.vendor_name ?? "").trim())
          if (renamed && invalidNameMessage(p.vendorName) !== null) {
            res.status(400).json(invalidSubcontractVendorNameBody(p.vendorName, { id: p.id ?? null, index: payload.indexOf(p) }))
            return
          }
        }
        if (p.contractId && !contracts.has(p.contractId)) {
          res.status(400).json({ error: "invalid_contract", contractId: p.contractId })
          return
        }
        // 廠商名稱與 vendor_id 必須一起改（2026-11-16）：更新既有列「沒帶的欄位保留原值」後，
        // 只送 vendorName 會變成「畫面顯示新廠商、vendor_id 仍是舊廠商」——應付清單依 vendor_id 分組、
        // 放款單從 vendor_id 帶銀行帳號，錢會匯給舊廠商。反之只送 vendorId 也會「顯示舊名快照、匯給新廠商」。
        const prev = p.id ? existingById.get(p.id) : undefined
        const prevVendorId = prev?.vendor_id ? prev.vendor_id.toLowerCase() : null
        if (prev && p.vendorId !== undefined && (p.vendorId ?? null) !== prevVendorId) vendorChangedIds.push(prev.id)
        if (prev) {
          const sameName = (p.vendorName ?? "").trim() === (prev.vendor_name ?? "").trim()
          if (p.vendorName !== undefined && p.vendorId === undefined && !sameName) {
            res.status(400).json({
              error: "vendor_id_required",
              id: p.id,
              message: "修改廠商名稱時請一併提供 vendorId（或送 vendorId: null 表示非登錄廠商）",
            })
            return
          }
          if (p.vendorId !== undefined && p.vendorId !== null && p.vendorName === undefined && p.vendorId !== prevVendorId) {
            res.status(400).json({
              error: "vendor_name_required",
              id: p.id,
              message: "修改廠商（vendorId）時請一併提供 vendorName，避免顯示名稱與付款對象不一致",
            })
            return
          }
        }
        // 名稱須是名冊上的名稱（2026-11-16）：放款單名稱帶副委託存的 vendor_name、銀行帳號依 vendor_id 從名冊帶，
        // {vendorId: A, vendorName: 乙} 會「顯示乙、匯給甲」。最終 vendor_id 非 null 且這列廠商有變動
        // （新建列一律算變動；既有列 vendorId 或 vendorName 與 DB 不同）→ vendorName（trim）必須等於名冊名稱（trim）。
        // 未變動的既有列不比（廠商後來在名冊改名、整列原樣重存不該被擋）。
        if (p.vendorId) {
          const finalName = p.vendorName !== undefined ? p.vendorName : prev ? prev.vendor_name : null
          const changed =
            !prev ||
            p.vendorId !== prevVendorId ||
            (p.vendorName !== undefined && (p.vendorName ?? "").trim() !== (prev.vendor_name ?? "").trim())
          const rosterName = (vendors.get(p.vendorId) ?? "").trim()
          if (changed && (finalName ?? "").trim() !== rosterName) {
            res.status(400).json({
              error: "vendor_name_mismatch",
              id: p.id ?? null,
              vendorId: p.vendorId,
              message: "廠商名稱與登錄廠商不符，請使用名冊上的名稱或改為非登錄廠商（vendorId: null）",
            })
            return
          }
        }
        // 沒帶 kind 時，0089 欄位依「有效 kind」（更新＝DB 現有、新建＝subcontract）只寫相關那組；
        // 送了不適用的那組（非空值）以前會被默默丟掉 → 改回 400 提示（2026-11-16）。
        if (p.kind === undefined) {
          const kindNow = prev?.kind ?? "subcontract"
          const bad =
            kindNow === "firm"
              ? (p.invoiceNo != null && p.invoiceNo !== "") || p.invoiceDate != null
                ? "invoiceNo/invoiceDate"
                : null
              : p.withholdingDate != null
                ? "withholdingDate"
                : null
          if (bad) {
            res.status(400).json({
              error: "field_not_applicable",
              id: p.id ?? null,
              field: bad,
              message:
                kindNow === "firm"
                  ? "發票號碼／發票日期不適用事務所列（事務所記代扣日期）；若要改類型請一併送 kind"
                  : "代扣日期只適用事務所列（其他類型記發票）；若要改成事務所請一併送 kind: \"firm\"",
            })
            return
          }
        }
      }

      // 第五輪 #4（2026-11-17）：新建列、或既有列改名／解除綁定成非登錄（vendorId null），而名稱 key 等於同租戶未刪名冊廠商的
      // 名稱 key（第六輪：名稱／簡稱 key≥3／帳戶戶名，與放款端同一套）→ 409 must_bind_vendor。不然「其他」收款能用同名非登錄副委託繞過名冊帳戶。
      // 既有列未改名、原樣存檔不擋。
      const unboundCandidates = payload.filter((p) => {
        const prev = p.id ? existingById.get(p.id) : undefined
        const prevVendorId = prev?.vendor_id ? prev.vendor_id.toLowerCase() : null
        const finalVendorId = p.vendorId !== undefined ? (p.vendorId ?? null) : prevVendorId
        if (finalVendorId) return false
        const finalName = p.vendorName !== undefined ? p.vendorName : (prev?.vendor_name ?? null)
        if (!(finalName ?? "").trim()) return false
        if (!prev) return true
        const renamed = p.vendorName !== undefined && (p.vendorName ?? "").trim() !== (prev.vendor_name ?? "").trim()
        return renamed || prevVendorId !== null
      })
      const similarConfirms: Array<{ row: (typeof payload)[number]; name: string; matches: RosterVendor[]; reason: string }> = []
      if (unboundCandidates.length > 0) {
        const index = await loadRosterNameKeyIndex(tenantId, `PUT /projects/${projectId}/subcontracts`)
        const finalNameOf = (p: (typeof unboundCandidates)[number]) => {
          const prev = p.id ? existingById.get(p.id) : undefined
          return p.vendorName !== undefined ? p.vendorName : (prev?.vendor_name ?? null)
        }
        // 第八輪：只有「幾乎完全相同」（exactNameKey）才硬擋 must_bind_vendor；相近（similarNameKeys）→ 409 vendor_name_similar，
        // 該列帶 confirmDistinctReason（確為不同公司的說明）才放行，寫入前嚴格稽核。
        const exactHit = unboundCandidates.find((p) => rosterMatchesOf(index, finalNameOf(p)).exact.length > 0)
        if (exactHit) {
          const name = finalNameOf(exactHit)
          res.status(409).json(mustBindVendorBody(name, rosterMatchesOf(index, name).exact, { id: exactHit.id ?? null, index: payload.indexOf(exactHit) }))
          return
        }
        for (const p of unboundCandidates) {
          const name = finalNameOf(p)
          const similar = rosterMatchesOf(index, name).similar
          if (similar.length === 0) continue
          const reason = (p.confirmDistinctReason ?? "").trim()
          if (!reason) {
            res.status(409).json(similarVendorBody(name, similar, { id: p.id ?? null, index: payload.indexOf(p) }))
            return
          }
          similarConfirms.push({ row: p, name: (name ?? "").trim(), matches: similar, reason })
        }
      }

      // 換廠商（R1a，2026-11-16）：這筆副委託（含其期款）已在未作廢放款單（草稿／送簽／核准／已匯款）的分攤上 →
      // 409。放款單的收款廠商與帳戶是開單時的快照，副委託換廠商後會「期款記在新廠商、錢匯給舊廠商」。
      if (vendorChangedIds.length > 0) {
        const { data: changedAllocRows, error: changedAllocErr } = await supabaseAdmin
          .from("disbursement_allocations")
          .select("id, subcontract_id, disbursement_id")
          .eq("tenant_id", tenantId)
          .in("subcontract_id", vendorChangedIds)
        if (changedAllocErr) throw new Error(`PUT /projects/${projectId}/subcontracts (vendor change allocations): ${changedAllocErr.message}`)
        // 舊格式分攤列只掛 subcontract_payment_id（subcontract_id 為 null）：透過期款找回副委託一併算（2026-11-16 第四輪）。
        const { data: changedPays, error: changedPayErr } = await supabaseAdmin
          .from("project_subcontract_payments")
          .select("id, subcontract_id")
          .eq("tenant_id", tenantId)
          .in("subcontract_id", vendorChangedIds)
        if (changedPayErr) throw new Error(`PUT /projects/${projectId}/subcontracts (vendor change payments): ${changedPayErr.message}`)
        const subOfPay = new Map(((changedPays ?? []) as Array<{ id: string; subcontract_id: string }>).map((p) => [p.id, p.subcontract_id]))
        const allocRows = new Map(
          ((changedAllocRows ?? []) as Array<{ id: string; subcontract_id: string; disbursement_id: string }>).map((r) => [r.id, r]),
        )
        if (subOfPay.size > 0) {
          const { data: payAllocRows, error: payAllocErr } = await supabaseAdmin
            .from("disbursement_allocations")
            .select("id, subcontract_id, subcontract_payment_id, disbursement_id")
            .eq("tenant_id", tenantId)
            .in("subcontract_payment_id", [...subOfPay.keys()])
          if (payAllocErr) throw new Error(`PUT /projects/${projectId}/subcontracts (vendor change payment allocations): ${payAllocErr.message}`)
          for (const r of (payAllocRows ?? []) as Array<{ id: string; subcontract_id: string | null; subcontract_payment_id: string; disbursement_id: string }>) {
            if (!allocRows.has(r.id)) {
              allocRows.set(r.id, { id: r.id, disbursement_id: r.disbursement_id, subcontract_id: r.subcontract_id ?? subOfPay.get(r.subcontract_payment_id)! })
            }
          }
        }
        const blocking = await countableAllocations(tenantId, [...allocRows.values()])
        if (blocking.length > 0) {
          res.status(409).json({
            error: "has_disbursement",
            subcontractId: blocking[0]!.subcontract_id,
            message: "此副委託已有放款單，請先作廢相關放款單再更換廠商",
          })
          return
        }
      }

      // 未出現的 → 軟刪；有已付／已驗收期款、或已有請款放款分攤的不可移除（與刪除專案的擋刪條件一致，2026-11-12 驗收）。
      // S2 擴大：呼叫者是不是在職的設定老闆／platform_admin（解綁／改綁／刪除已綁定列的權限；寫入時的併發重確認也用）。
      const actorIsBoss = isBossOrPlatformAdmin(await loadConfiguredBossEmpId(tenantId), scope.self)
      const keepIds = new Set(payload.map((p) => p.id).filter((v): v is string => !!v))
      const removing = existing.filter((s) => !keepIds.has(s.id))
      if (removing.length > 0) {
        if (!parsed.data.deleteReason) {
          res.status(400).json({ error: "delete_reason_required", ids: removing.map((s) => s.id) })
          return
        }
        // 業主決定（2026-11-17 S2 擴大）：目前綁定名冊廠商的副委託，刪除（含批次省略列）一律限在職的設定老闆或 platform_admin
        // ——不論有無未付期款、金額是否為 0（刪掉再建一筆非登錄的，就能改用「其他」手動帳戶收款）。
        const boundRemoving = removing.find((r) => !!r.vendor_id)
        if (boundRemoving && !actorIsBoss) {
          res.status(403).json({
            error: "subcontract_delete_requires_boss",
            subcontractId: boundRemoving.id,
            message: "這筆副委託已綁定名冊廠商，刪除只限老闆或平台管理員操作",
          })
          return
        }
        const removingIds = removing.map((s) => s.id)
        const paidRows = await loadPayments(tenantId, removingIds)
        const paid = paidRows.find((p) => p.paid_on !== null || p.paid_amount !== null)
        if (paid) {
          res.status(409).json({
            error: "paid",
            subcontractId: paid.subcontract_id,
            installmentNo: paid.installment_no,
            message: `第 ${paid.installment_no} 期已付款，這筆副委託不能移除`,
          })
          return
        }
        const acceptance = await loadPaymentAcceptance(tenantId, paidRows.map((p) => p.id))
        const accepted = acceptance ? paidRows.find((p) => !!acceptance.get(p.id)?.accepted_on) : undefined
        if (accepted) {
          res.status(409).json({
            error: "accepted",
            subcontractId: accepted.subcontract_id,
            installmentNo: accepted.installment_no,
            message: `第 ${accepted.installment_no} 期已驗收，這筆副委託不能移除（請先撤銷驗收）`,
          })
          return
        }
        const { data: allocRows, error: allocErr } = await supabaseAdmin
          .from("disbursement_allocations")
          .select("id, subcontract_id, disbursement_id")
          .eq("tenant_id", tenantId)
          .in("subcontract_id", removingIds)
        if (allocErr) throw new Error(`PUT /projects/${projectId}/subcontracts (allocations): ${allocErr.message}`)
        // 已作廢放款單的分攤不算（與刪除專案一致）；草稿、送簽中、已核准、已匯款仍擋。
        const allocs = await countableAllocations(
          tenantId,
          (allocRows ?? []) as Array<{ id: string; subcontract_id: string; disbursement_id: string }>,
        )
        if (allocs.length > 0) {
          res.status(409).json({
            error: "has_disbursement",
            subcontractId: (allocs[0] as { subcontract_id: string }).subcontract_id,
            message: "這筆副委託已有請款／放款單分攤，不能移除（請先處理放款單）",
          })
          return
        }
      }

      // 第六輪 F1／第七輪 H1／第八輪：既有列原本綁名冊廠商（prevVendorId 非 null），這次 vendorId 有變（改綁另一家或解除綁定成 null）
      // → 不論有無未付期款，一律須帶該列 rebindReason，否則 400 rebind_reason_required；有帶就在寫入前以嚴格稽核記下
      // 舊廠商、新廠商、原因（稽核寫不進去就不改）。第七輪只在有未付期款時要求，可被「期款金額改 0 → 解除綁定 → 改回」三步繞過。
      const rebinds = payload.filter((p) => {
        const prev = p.id ? existingById.get(p.id) : undefined
        const prevVendorId = prev?.vendor_id ? prev.vendor_id.toLowerCase() : null
        if (!prev || !prevVendorId || p.vendorId === undefined) return false
        return p.vendorId === null || p.vendorId.toLowerCase() !== prevVendorId
      })
      if (rebinds.length > 0) {
        // 驗收：老闆檢查放在 rebind_reason_required 之前（非老闆不必先填原因才被擋）。
        // 業主決定（2026-11-17 S2 擴大）：目前綁定名冊廠商的副委託，解除綁定或改綁另一家（改變期款的收款對象）一律限在職的設定老闆
        // 或 platform_admin——不論有無未付期款、金額是否為 0（「先標已付／改 0 再解綁」的繞過一併堵住）。第一次綁定不受限。
        if (!actorIsBoss) {
          const blocked = rebinds[0]!
          res.status(403).json({
            error: "rebind_requires_boss",
            id: blocked.id,
            index: payload.indexOf(blocked),
            message: "這筆副委託已綁定名冊廠商，解除或改綁（改變收款對象）只限老闆或平台管理員操作",
          })
          return
        }
        const oldNames = await vendorNamesOf(tenantId, [...new Set(rebinds.map((p) => existingById.get(p.id!)!.vendor_id!.toLowerCase()))])
        const missing = rebinds.find((p) => !(p.rebindReason ?? "").trim())
        if (missing) {
          const prev = existingById.get(missing.id!)!
          const oldVendorName = oldNames.get(prev.vendor_id!.toLowerCase()) ?? prev.vendor_name ?? ""
          const unbind = missing.vendorId === null
          const newVendorName = unbind ? (missing.vendorName ?? prev.vendor_name ?? "") : (vendors.get(missing.vendorId!) ?? missing.vendorName ?? "")
          res.status(400).json({
            error: "rebind_reason_required",
            id: missing.id,
            index: payload.indexOf(missing),
            oldVendorName,
            newVendorName,
            unbind,
            message: unbind
              ? `副委託「${prev.vendor_name ?? ""}」解除與名冊廠商「${oldVendorName}」的綁定（改為非登錄廠商）請填寫原因`
              : `副委託「${prev.vendor_name ?? ""}」從「${oldVendorName}」改綁「${newVendorName}」請填寫改綁原因`,
          })
          return
        }
        for (const p of rebinds) {
          const prev = existingById.get(p.id!)!
          await writeAuditLogStrict({
            tenantId,
            tableName: "project_subcontracts",
            recordId: p.id!,
            action: "UPDATE",
            oldRow: { vendor_id: prev.vendor_id, vendor_name: prev.vendor_name, vendor_roster_name: oldNames.get(prev.vendor_id!.toLowerCase()) ?? null },
            newRow: { vendor_id: p.vendorId, vendor_name: p.vendorName ?? null, rebindReason: (p.rebindReason ?? "").trim(), ...(p.vendorId === null ? { unbind: true } : {}) },
            actorEmpId: scope.self.id,
            context:
              p.vendorId === null
                ? "PUT /projects/:id/subcontracts 副委託解除名冊廠商綁定"
                : "PUT /projects/:id/subcontracts 副委託改綁另一家名冊廠商",
          })
        }
      }

      // 第八輪：非登錄名稱與名冊廠商相近、使用者說明確為不同公司 → 寫入前嚴格稽核（相似對象＋原因）。
      for (const c of similarConfirms) {
        const prev = c.row.id ? existingById.get(c.row.id) : undefined
        await writeAuditLogStrict({
          tenantId,
          tableName: "project_subcontracts",
          recordId: c.row.id ?? null,
          action: c.row.id ? "UPDATE" : "INSERT",
          oldRow: prev ? { vendor_id: prev.vendor_id, vendor_name: prev.vendor_name } : null,
          newRow: {
            project_id: projectId,
            vendor_id: null,
            vendor_name: c.name,
            confirmDistinctVendor: true,
            similarVendorIds: c.matches.map((m) => m.id),
            similarVendorNames: c.matches.map((m) => m.name),
            confirmDistinctReason: c.reason,
          },
          actorEmpId: scope.self.id,
          context: "PUT /projects/:id/subcontracts 非登錄副委託與名冊廠商名稱相近（確認為不同公司）",
        })
      }

      const nowIso = new Date().toISOString()
      const touched: string[] = []
      // 實際寫成的內容（稽核只記這些）：deleted＝真的軟刪掉的 id，written＝真的更新／新增的列。
      const deleted: string[] = []
      const written: Array<{ id: string; action: "update" | "insert"; index: number }> = []
      const writeCount = () => deleted.length + written.length
      // 寫入後的收尾（期款重算、稽核、獎金批次重算）。中途回 404 或出錯（PD409 等）時，前面已寫入的列也要收尾
      // （比照期程 PUT 的 recomputeAfterPartialWrite）；部分寫入時收尾失敗只記 log，仍回原本的結果／錯誤。
      const finishWrites = async () => {
        // 下包金額／扣繳參數改了，未付的期款要跟著重算。
        const refreshed = await loadSubcontracts(tenantId, projectId)
        const payments = await loadPayments(tenantId, refreshed.map((s) => s.id))
        for (const s of refreshed) {
          if (!touched.includes(s.id)) continue
          await recomputePayments(tenantId, s, payments.filter((p) => p.subcontract_id === s.id))
        }
        await writeAuditLog({
          tenantId,
          tableName: "project_subcontracts",
          recordId: projectId,
          action: "UPDATE",
          newRow: {
            deleteReason: deleted.length > 0 ? parsed.data.deleteReason ?? null : null,
            deleted,
            written: written.map((w) => ({ id: w.id, action: w.action, ...payload[w.index] })),
          },
          actorEmpId: scope.self.id,
          context: "PUT /projects/:id/subcontracts",
        })
        // #3：副委託結構變動（期款金額重算等）後，順手重算未發放的獎金批次（best-effort；已付的副委託本來就刪不掉，成本多半不變）。
        await recomputeBonusRunsBestEffort(tenantId, [projectId], "PUT /projects/:id/subcontracts")
      }
      /** 併發重確認：這筆副委託（未刪除）現在綁的廠商是否已不是讀到時的那家（含從未綁變已綁）。 */
      const rowBindingChanged = async (id: string, readVendorId: string | null): Promise<boolean> => {
        const { data } = await supabaseAdmin
          .from("project_subcontracts")
          .select("id, vendor_id")
          .eq("tenant_id", tenantId)
          .eq("id", id)
          .is("deleted_at", null)
          .maybeSingle()
        if (!data) return false
        const now = ((data as { vendor_id?: string | null }).vendor_id ?? null)?.toLowerCase() ?? null
        return now !== (readVendorId?.toLowerCase() ?? null)
      }
      /** 併發重確認：這筆副委託現在是不是「未刪除且已綁定名冊廠商」。 */
      const rowNowBound = async (id: string): Promise<boolean> => {
        const { data } = await supabaseAdmin
          .from("project_subcontracts")
          .select("id, vendor_id")
          .eq("tenant_id", tenantId)
          .eq("id", id)
          .is("deleted_at", null)
          .maybeSingle()
        return !!(data as { vendor_id?: string | null } | null)?.vendor_id
      }
      const finishPartial = async () => {
        if (writeCount() === 0) return
        await finishWrites().catch((err: unknown) =>
          console.error(`[subcontracts] PUT partial-write finish failed: ${err instanceof Error ? err.message : String(err)}`),
        )
      }

      try {
        for (const s of removing) {
          let delQ = supabaseAdmin
            .from("project_subcontracts")
            .update({ deleted_at: nowIso, deleted_by: scope.self.id, delete_reason: parsed.data.deleteReason, updated_at: nowIso })
            .eq("tenant_id", tenantId)
            .eq("id", s.id)
          // 驗收：非老闆刪除時寫入條件再確認「仍未綁定名冊廠商」（讀完到寫入之間被別人綁上 → 0 列 → 409 conflict_retry）。
          if (!actorIsBoss) delQ = delQ.is("vendor_id", null)
          const { data: gone, error } = await delQ
            // 已被別人（或專案刪除）先刪掉的不重刪：不覆蓋原本的刪除人／原因（2026-11-12 驗收）。
            .is("deleted_at", null)
            .select("id")
          if (error) throw new Error(`PUT /projects/${projectId}/subcontracts (delete): ${error.message}`)
          if (gone && gone.length > 0) deleted.push(s.id)
          else if (!actorIsBoss && (await rowNowBound(s.id))) {
            const n = writeCount()
            await finishPartial()
            res.status(409).json({ error: "conflict_retry", id: s.id, savedCount: n, message: "這筆副委託剛被綁定名冊廠商，沒有刪除；請重新整理後再試" })
            return
          }
        }

        for (let i = 0; i < payload.length; i++) {
          const p = payload[i]
          // 更新既有列：request 沒帶（undefined）的欄位不送、保留 DB 原值；帶 null＝清空（kind 不能是 null）。
          // 新建：沒帶的照舊補預設（kind→subcontract、其他→null、sort_order→陣列位置）。
          // 例：MCP 只送 {id, amount} 不能把事務所的 kind／代扣日期／專業別／備註洗掉（2026-11-16）。
          const prev = p.id ? existingById.get(p.id) : undefined
          const col = <T>(name: string, v: T | undefined, insertDefault: unknown): Record<string, unknown> =>
            v !== undefined ? { [name]: v } : p.id ? {} : { [name]: insertDefault }
          // 只送 vendorName（與 DB 相同，前面已擋掉不同的）而沒送 vendorId：兩欄都不動。
          const vendorNameIn = p.id && p.vendorId === undefined ? undefined : p.vendorName
          // 決定 0089 欄位寫哪一組的 kind：有帶用帶的；更新沒帶用 DB 現有 kind（不改類型）；新建沒帶＝subcontract。
          const effectiveKind = p.kind ?? prev?.kind ?? "subcontract"
          const fields: Record<string, unknown> = {
            ...col("kind", p.kind, "subcontract"),
            ...col("discipline", p.discipline, null),
            ...col("vendor_id", p.vendorId, null),
            ...col("vendor_name", vendorNameIn, null),
            ...col("contact", p.contact, null),
            ...col("item", p.item, null),
            amount: p.amount,
            ...col("billing_basis", p.billingBasis, null),
            ...col("order_type", p.orderType, null),
            ...col("contract_id", p.contractId, null),
            // 代扣率：有帶就用帶的值；沒帶時——更新保留 DB 既有值（不送這欄），新建才用預設（0＝不代扣）。
            ...(p.withholdingRate != null
              ? { withholding_rate: p.withholdingRate }
              : p.id
                ? {}
                : { withholding_rate: DEFAULT_WITHHOLDING_RATE }),
            // 起扣門檻：同代扣率——有帶就用帶的值；沒帶時更新保留 DB 既有值（不送這欄），新建才用預設 20,000。
            ...(p.withholdingThreshold != null
              ? { withholding_threshold: p.withholdingThreshold }
              : p.id
                ? {}
                : { withholding_threshold: DEFAULT_WITHHOLDING_THRESHOLD }),
            ...col("sort_order", p.sortOrder, i),
            ...col("note", p.note, null),
            updated_at: nowIso,
            ...(extrasAvailable ? subcontractExtraFields({ ...p, kind: effectiveKind }) : {}),
          }
          if (p.id) {
            // 驗收：非老闆改「讀到時未綁定」的列的廠商欄（含送 vendorId: null）→ 寫入條件再確認仍未綁定；
            // 讀完到寫入之間被別人綁上 → 0 列 → 409 conflict_retry（不把剛綁上的廠商洗掉）。
            const recheckUnbound = !actorIsBoss && p.vendorId !== undefined && !prev?.vendor_id
            // 驗收：非老闆存檔帶 vendorId 的「讀到時已綁定」列（綁定沒變，前面已擋改綁）→ 寫入條件再確認仍綁同一家；
            // 讀完到寫入之間老闆改綁了 → 0 列 → 409 conflict_retry（不把老闆的改綁蓋回）。
            const recheckSameBinding = !actorIsBoss && p.vendorId !== undefined && !!prev?.vendor_id
            let updQ = supabaseAdmin
              .from("project_subcontracts")
              .update(fields)
              .eq("tenant_id", tenantId)
              .eq("id", p.id)
            if (recheckUnbound) updQ = updQ.is("vendor_id", null)
            if (recheckSameBinding) updQ = updQ.eq("vendor_id", prev!.vendor_id!)
            const { data: updated, error } = await updQ
              // 讀到之後這筆副委託（或整個專案）被刪除：不把發票／代扣寫進已刪除的列（2026-11-12 驗收）→ 404。
              .is("deleted_at", null)
              .select("id")
            if (error) throw new Error(`PUT /projects/${projectId}/subcontracts (update): ${error.message}`)
            if ((!updated || updated.length === 0) && (recheckUnbound || recheckSameBinding) && (await rowBindingChanged(p.id, prev?.vendor_id ?? null))) {
              const n = writeCount()
              await finishPartial()
              res.status(409).json({ error: "conflict_retry", id: p.id, savedCount: n, message: "這筆副委託剛被綁定名冊廠商，沒有儲存這一列；請重新整理後再試" })
              return
            }
            if (!updated || updated.length === 0) {
              const n = writeCount()
              await finishPartial()
              res.status(404).json({
                error: "not_found",
                id: p.id,
                savedCount: n,
                message:
                  n > 0
                    ? `其中一筆副委託已被刪除（或專案已刪除）：前面 ${n} 筆已儲存、其餘未儲存，請重新整理`
                    : "這筆副委託已被刪除（或專案已刪除），沒有儲存任何變更，請重新整理",
              })
              return
            }
            touched.push(p.id)
            written.push({ id: p.id, action: "update", index: i })
          } else {
            const { data, error } = await supabaseAdmin
              .from("project_subcontracts")
              .insert({ tenant_id: tenantId, project_id: projectId, created_by_emp_id: scope.self.id, ...fields })
              .select("id")
              .single()
            if (error || !data) throw new Error(`PUT /projects/${projectId}/subcontracts (insert): ${error?.message}`)
            touched.push(data.id as string)
            written.push({ id: data.id as string, action: "insert", index: i })
          }
        }
      } catch (err) {
        // 中途出錯（PD409 專案已刪除等）：已寫入的部分先收尾，再交給錯誤處理。
        await finishPartial()
        throw err
      }

      await finishWrites()
      await respondSubcontracts(tenantId, projectId, res)
    } catch (err) {
      next(err)
    }
  },
)

// ── PUT /projects/:id/subcontracts/:sid/payments — 整批期款 ───────────
subcontractsRouter.put(
  "/projects/:id/subcontracts/:sid/payments",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const projectId = req.params.id as string
    const subcontractId = req.params.sid as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = putPaymentsBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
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
      const { data: subData, error: subErr } = await supabaseAdmin
        .from("project_subcontracts")
        .select(SUBCONTRACT_COLS)
        .eq("tenant_id", tenantId)
        .eq("project_id", projectId)
        .eq("id", subcontractId)
        .is("deleted_at", null)
        .maybeSingle()
      if (subErr) {
        next(new Error(`PUT payments (load subcontract): ${subErr.message}`))
        return
      }
      if (!subData) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const sub = subData as unknown as SubcontractRow
      const payload = parsed.data.payments.map(withAmountOnlyReason)

      // 期別編號不可重複；覆寫要理由。
      const seen = new Set<number>()
      for (const item of payload) {
        if (seen.has(item.installmentNo)) {
          res.status(400).json({ error: "duplicate_installment_no", installmentNo: item.installmentNo })
          return
        }
        seen.add(item.installmentNo)
        if (item.overrideAmount !== null && item.overrideAmount !== undefined && !item.overrideReason) {
          res.status(400).json({ error: "override_reason_required", installmentNo: item.installmentNo })
          return
        }
      }

      // 付款／收據主體要在 companies 名冊裡。
      const companyIds = [
        ...new Set(
          payload
            .flatMap((p) => [p.payingCompanyId, p.receiptIssuerCompanyId])
            .filter((v): v is string => !!v),
        ),
      ]
      const companies = await companyActiveStates(tenantId, companyIds)
      for (const p of payload) {
        for (const cid of [p.payingCompanyId, p.receiptIssuerCompanyId]) {
          if (cid && !companies.has(cid)) {
            res.status(400).json({ error: "invalid_company", companyId: cid })
            return
          }
        }
      }

      const existing = await loadPayments(tenantId, [subcontractId])
      const byId = new Map(existing.map((p) => [p.id, p]))
      const byNo = new Map(existing.map((p) => [p.installment_no, p]))

      // 對應到既有列：先看 id，再看期別編號（UI 沒帶 id 也能冪等）。
      const matched = new Map<number, PaymentRow | null>()
      for (const item of payload) {
        let row: PaymentRow | null = null
        if (item.id) {
          row = byId.get(item.id) ?? null
          if (!row) {
            res.status(404).json({ error: "not_found", id: item.id })
            return
          }
        } else {
          row = byNo.get(item.installmentNo) ?? null
        }
        matched.set(item.installmentNo, row)
      }

      // 停用的公司不能被新選成付款公司／收據抬頭（400 company_inactive）。與這一期已存的值相同＝沿用，
      // 放行：專案頁每次存檔都會整份送回期款的公司欄，不能因為舊期款上的公司後來被停用就整頁存不了。
      const inactiveCompanyIds = new Set([...companies].filter(([, active]) => !active).map(([id]) => id))
      for (const item of payload) {
        const row = matched.get(item.installmentNo)
        const inactiveId = firstNewlyPickedInactive(
          [
            { companyId: item.payingCompanyId, storedCompanyId: row?.paying_company_id },
            { companyId: item.receiptIssuerCompanyId, storedCompanyId: row?.receipt_issuer_company_id },
          ],
          inactiveCompanyIds,
        )
        if (inactiveId) {
          res.status(400).json({ error: "company_inactive", companyId: inactiveId, installmentNo: item.installmentNo })
          return
        }
      }
      const matchedIds = new Set([...matched.values()].filter((r): r is PaymentRow => !!r).map((r) => r.id))
      // 期別編號撞到另一列（改號撞到既有的）。
      for (const item of payload) {
        const other = byNo.get(item.installmentNo)
        const mine = matched.get(item.installmentNo)
        if (other && mine && other.id !== mine.id) {
          res.status(409).json({ error: "installment_no_taken", installmentNo: item.installmentNo })
          return
        }
      }

      // 漏掉的既有列：不能移除（見檔頭）。
      const missing = existing.filter((p) => !matchedIds.has(p.id))
      const missingPaid = missing.find((p) => p.paid_on !== null)
      if (missingPaid) {
        res.status(409).json({ error: "paid", installmentNo: missingPaid.installment_no })
        return
      }
      if (missing.length > 0) {
        res.status(409).json({
          error: "payment_not_removable",
          installmentNos: missing.map((p) => p.installment_no),
          hint: "期款列不可移除；要拿掉就把該期百分比改成 0。",
        })
        return
      }

      // I-3 封放款旁路（2026-12-27；0807 會議 L241/267）：專案頁不能自己填放款日。下包放款一律開放款單，
      // 走「驗收 → 簽核 → 放款」，付款後由放款單回寫放款日／實付。規則上線前手動登記的舊資料原樣送回放行，
      // 要更正就填理由撤銷付款，再開放款單。
      for (const item of payload) {
        const row = matched.get(item.installmentNo)
        const alreadyPaid = !!row && row.paid_on !== null
        const rewrites =
          alreadyPaid && !row.disbursement_id && !!item.paidOn &&
          (item.paidOn !== row.paid_on || (item.paidAmount !== undefined && item.paidAmount !== null && item.paidAmount !== num(row.paid_amount)))
        if ((item.paidOn && !alreadyPaid) || rewrites) {
          res.status(409).json({
            error: "payment_requires_disbursement",
            installmentNo: item.installmentNo,
            message: "放款日不能在專案頁直接填寫。請先做驗收確認，再開放款單送簽核；放款後會自動帶回放款日與實付金額。",
          })
          return
        }
      }

      // 已付的期別：金額凍結；改回未付要理由。
      let unpaying = false
      for (const item of payload) {
        const row = matched.get(item.installmentNo)
        if (!row || row.paid_on === null) continue
        const pctChanged = (item.percentage ?? null) !== num(row.percentage)
        const overrideChanged = (item.overrideAmount ?? null) !== num(row.override_amount)
        if (pctChanged || overrideChanged) {
          res.status(409).json({ error: "paid", installmentNo: row.installment_no })
          return
        }
        // 由放款專區連動付清的期別：放款日／實付／撤銷付款都歸匯款單管（要改就去作廢那張單），
        // 這裡只准改備註類欄位。
        if (row.disbursement_id) {
          const paidOnChanged = item.paidOn !== undefined && item.paidOn !== row.paid_on
          const paidAmountChanged =
            item.paidAmount !== undefined && item.paidAmount !== null && item.paidAmount !== num(row.paid_amount)
          if (paidOnChanged || paidAmountChanged) {
            res.status(409).json({
              error: "linked_to_disbursement",
              installmentNo: row.installment_no,
              disbursementId: row.disbursement_id,
              disbursementNo: row.disbursement_no ?? null,
              hint: "此期款由放款專區的匯款單連動付清；要改放款日／實付或撤銷，請作廢該匯款單。",
            })
            return
          }
        }
        if (item.paidOn === null) unpaying = true
      }
      if (unpaying && !parsed.data.reason) {
        res.status(400).json({ error: "reason_required" })
        return
      }

      const contractAmount = num(sub.amount) ?? 0
      const rate = num(sub.withholding_rate) ?? DEFAULT_WITHHOLDING_RATE
      const threshold = Number(sub.withholding_threshold ?? DEFAULT_WITHHOLDING_THRESHOLD)

      // 先算整份（已付凍結、末期吸收尾差），再逐列寫。
      const computed = computeSubcontractPayments(
        payload.map((item) => {
          const row = matched.get(item.installmentNo)
          const stillPaid = !!row && row.paid_on !== null && item.paidOn !== null
          return {
            installmentNo: item.installmentNo,
            percentage: item.percentage ?? null,
            overrideAmount: item.overrideAmount ?? null,
            paid: stillPaid,
            paidGrossAmount: stillPaid ? (num(row!.override_amount) ?? num(row!.amount)) : null,
          }
        }),
        contractAmount,
        rate,
        threshold,
      )
      const computedByNo = new Map(computed.rows.map((r) => [r.installmentNo, r]))
      const nowIso = new Date().toISOString()

      // M5：驗收欄位（欄位尚未套用就整段不碰）。
      const acceptanceReady = await paymentsHaveAcceptance()
      const acceptance = acceptanceReady ? await loadPaymentAcceptance(tenantId, existing.map((p) => p.id)) : null
      if (acceptance) {
        for (const item of payload) {
          const row = matched.get(item.installmentNo)
          if (!row || item.acceptedOn !== null) continue
          // 已付款的期別不可清掉驗收日（錢都付了還說沒驗收）。
          if (row.paid_on && acceptance.get(row.id)?.accepted_on) {
            res.status(400).json({ error: "acceptance_locked", installmentNo: item.installmentNo })
            return
          }
        }
      }

      for (const item of payload) {
        const row = matched.get(item.installmentNo)
        const calc = computedByNo.get(item.installmentNo)!
        const stillPaid = !!row && row.paid_on !== null && item.paidOn !== null
        const fields: Record<string, unknown> = {
          due_when: item.dueWhen ?? null,
          paying_company_id: item.payingCompanyId ?? null,
          receipt_issuer_company_id: item.receiptIssuerCompanyId ?? null,
          receipt_ref: item.receiptRef ?? null,
          note: item.note ?? null,
          updated_at: nowIso,
        }
        if (acceptanceReady) {
          // 沒帶就不碰（專案頁的「驗收確認」走 /accept 端點，整批 PUT 不會誤清）。
          if (item.acceptedOn !== undefined) {
            fields.accepted_on = item.acceptedOn
            fields.accepted_by_emp_id = item.acceptedOn ? scope.self.id : null
          }
          if (item.acceptanceNote !== undefined) fields.acceptance_note = item.acceptanceNote?.trim() || null
        }
        if (stillPaid) {
          // 已付：金額、放款日、實付都不動，只准改備註類欄位（上面已擋掉改動；見 I-3）。
        } else {
          const pct = item.percentage ?? null
          const rawCalc = pct === null ? 0 : round0(contractAmount * (pct / 100))
          const effective = calc.effectiveAmount
          const withheld = withheldAmount(effective, rate, threshold)
          fields.percentage = pct
          fields.amount = calc.calculatedAmount ?? rawCalc
          fields.override_amount = item.overrideAmount ?? null
          fields.override_reason = item.overrideAmount !== null && item.overrideAmount !== undefined ? item.overrideReason ?? null : null
          fields.withheld_amount = withheld
          if (row && row.paid_on !== null) {
            fields.paid_on = null
            fields.paid_amount = null
            // 撤銷付款事件：理由附在備註後（同 billings unbill）。
            fields.note = [item.note ?? row.note, `撤銷付款（原 ${row.paid_on} 實付 ${num(row.paid_amount) ?? "-"}）：${parsed.data.reason}`]
              .filter(Boolean)
              .join("\n")
          }
        }

        if (row) {
          const { error } = await supabaseAdmin
            .from("project_subcontract_payments")
            .update({ ...fields, installment_no: item.installmentNo })
            .eq("tenant_id", tenantId)
            .eq("id", row.id)
          if (error) {
            next(new Error(`PUT payments (update): ${error.message}`))
            return
          }
        } else {
          const { error } = await supabaseAdmin.from("project_subcontract_payments").insert({
            tenant_id: tenantId,
            subcontract_id: subcontractId,
            installment_no: item.installmentNo,
            ...fields,
          })
          if (error) {
            if (error.code === "23505") {
              res.status(409).json({ error: "installment_no_taken", installmentNo: item.installmentNo })
              return
            }
            next(new Error(`PUT payments (insert): ${error.message}`))
            return
          }
        }
      }

      await writeAuditLog({
        tenantId,
        tableName: "project_subcontract_payments",
        recordId: subcontractId,
        action: "UPDATE",
        newRow: parsed.data,
        actorEmpId: scope.self.id,
        context: "PUT /projects/:id/subcontracts/:sid/payments",
      })
      // #3：舊路徑（沒經放款單）標記已付／撤銷付款會改變專案成本 → 重算未發放的獎金批次（best-effort）。
      await recomputeBonusRunsBestEffort(tenantId, [projectId], "PUT /projects/:id/subcontracts/:sid/payments")
      const payments = await loadPayments(tenantId, [subcontractId])
      const [serialized] = await withExtras(
        tenantId,
        await withAcceptance(tenantId, [serializeSubcontract(sub, payments)]),
        await subExtrasAvailable(),
      )
      res.status(200).json({ subcontract: serialized })
    } catch (err) {
      next(err)
    }
  },
)

// ── POST /projects/:id/subcontracts/:sid/payments/:installmentNo/accept ──
/**
 * M5 驗收確認：專案頁每期的「驗收確認」鈕。`acceptedOn` 省略＝今天（租戶當地日，
 * 這裡沿用前端傳值；未傳就用伺服器當日）。已經驗收過的期別重按＝更新日期／備註
 * （冪等），不另外擋。驗收欄位尚未套用（migration 0050）→ 503 `acceptance_not_available`。
 */
subcontractsRouter.post(
  "/projects/:id/subcontracts/:sid/payments/:installmentNo/accept",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const projectId = req.params.id as string
    const subcontractId = req.params.sid as string
    const installmentNo = Number(req.params.installmentNo)
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    if (!Number.isInteger(installmentNo) || installmentNo < 1) {
      res.status(400).json({ error: "invalid_installment_no" })
      return
    }
    const parsed = acceptBody.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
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
      if (!(await paymentsHaveAcceptance())) {
        res.status(503).json({ error: "acceptance_not_available" })
        return
      }
      const existing = await loadPayments(tenantId, [subcontractId])
      const row = existing.find((p) => p.installment_no === installmentNo)
      if (!row) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const acceptedOn = parsed.data.acceptedOn ?? new Date().toISOString().slice(0, 10)
      const { error } = await supabaseAdmin
        .from("project_subcontract_payments")
        .update({
          accepted_on: acceptedOn,
          accepted_by_emp_id: scope.self.id,
          acceptance_note: parsed.data.note?.trim() || null,
          updated_at: new Date().toISOString(),
        })
        .eq("tenant_id", tenantId)
        .eq("id", row.id)
      if (error) {
        next(new Error(`accept payment: ${error.message}`))
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "project_subcontract_payments",
        recordId: row.id,
        action: "UPDATE",
        oldRow: row,
        newRow: { accepted_on: acceptedOn, accepted_by_emp_id: scope.self.id, acceptance_note: parsed.data.note ?? null },
        actorEmpId: scope.self.id,
        context: "POST /projects/:id/subcontracts/:sid/payments/:no/accept",
      })
      const { data: subData, error: subErr } = await supabaseAdmin
        .from("project_subcontracts")
        .select(SUBCONTRACT_COLS)
        .eq("tenant_id", tenantId)
        .eq("project_id", projectId)
        .eq("id", subcontractId)
        .is("deleted_at", null)
        .maybeSingle()
      if (subErr) {
        next(new Error(`accept payment (subcontract): ${subErr.message}`))
        return
      }
      if (!subData) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const payments = await loadPayments(tenantId, [subcontractId])
      const [serialized] = await withExtras(
        tenantId,
        await withAcceptance(tenantId, [serializeSubcontract(subData as unknown as SubcontractRow, payments)]),
        await subExtrasAvailable(),
      )
      res.status(200).json({ subcontract: serialized, acceptedOn })
    } catch (err) {
      next(err)
    }
  },
)
