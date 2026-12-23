import { loadRosterNameKeyIndex, rosterMatchesOf } from "./roster-name-keys.js"
import { isReplacedLocked } from "./project-lock.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { columnsExist } from "../lib/schema-compat.js"
import { writeAuditLog } from "./audit.js"
import { contractTotal, loadBillings, recomputeBillings } from "./billing-store.js"
import { claimedTotalOf } from "./claimed-total.js"
import { isTerminal } from "./project-status.js"
import {
  isUniqueViolation,
  nextDuplicateCode,
  parseDupSuffix,
  MAX_CODE_ATTEMPTS,
} from "./project-code.js"
import { summarizeContracts, type ContractLite } from "./project-money.js"
import { CONTRACT_LITE_COLS, SUBCONTRACT_SOURCE_COL, batch, compareCode } from "./project-application-store.js"
import {
  computeStampDuty,
  resolveStampDutyRequired,
  DEFAULT_STAMP_DUTY_RATE,
} from "./stamp-duty.js"

/**
 * C2 複製專案（追加減／加做）＋原案自動封存＋變更歷史。
 *
 * ── 為什麼是「複製」而不是「改」 ─────────────────────────────────────
 * 客戶會議的關鍵邏輯：合約變更（1000 萬變 2000 萬）**不能改原案**。原案的
 * 編號印在舊合約、請款單、發票上，改了金額就對不回去。所以：
 *   1. 把原案複製成新案 `{根案 code}-{n}`（`AT-115-013` → `AT-115-013-1`），
 *      帶著業主／現場／工程師／期程結構／副委託結構／成員分潤比例過去；
 *   2. 新案依 `amount` **新建一筆合約**（change → change_order、addition → contract），
 *      不複製原案的任何合約——分母以新案自己的合約為準；
 *   3. 原案 `status=closed`（2026-12-10 會議：舊階段同步標示結案；已是結案／解約的不覆寫）＋
 *      `archived_at=now()`＋`archive_reason='已由 {新 code} 取代：{理由}'`，
 *      年度總表／未收款／應付／總覽都已排除封存案，所以不會重複採計，
 *      但原案還在（`?includeArchived=1`、變更歷史都查得到）。
 *
 * ── 不複製的東西 ─────────────────────────────────────────────────
 * code（另產）、bonus_pool、other_expenses（新案的支出從零起算）、status_*／
 * archived_*／reserved_at（新案是乾淨的進行中案）、contracts（改依 amount 新建）、
 * 期程的 billed／invoiced／received 事件、副委託的付款事件。
 * 這些不是「忘了」，是**新案的錢從零開始**——複製過去會把舊案的請款算成新案的。
 *
 * ── 母案永遠是根 main 案（沒有就不掛） ──────────────────────────────
 * routes/projects.ts 的 validateParent 規定母案必須是 main（不能疊羅漢），
 * 所以從 `-1` 再複製出 `-2` 時，`-2` 的 parent 仍是根案，不是 `-1`。
 * 變更歷史（loadLineage）就是「根案＋所有掛在根案底下的案」。
 *
 * 母案是選填（2026-09-30 起）：追加減／加做常常先開案、之後才補母案，所以來源可能是
 * 「沒有母案的非主案」。這時沒有 main 根案可掛——不能退而掛在這個非主案上（子案不可掛子案），
 * 新案的母案設為 null（＝`source.parent_project_id ?? null`），之後要補再走 PATCH parentProjectId。
 * 編號仍沿用來源的 code（`{來源 code}-{n}`）。
 *
 * ── 沒有交易 ──────────────────────────────────────────────────────
 * supabase-js 沒有多語句交易；本檔與 routes/subcontracts.ts、billings.ts 一樣
 * 是逐筆寫。中途失敗會留下一個半成品新案（有 code、缺子表），呼叫端會拿到
 * 500；原案的封存放在**最後一步**，所以半成品不會連帶把原案收掉。
 */

export const DUPLICATE_KINDS = ["change", "addition"] as const
export type DuplicateKind = (typeof DUPLICATE_KINDS)[number]

export type DuplicateCopyOptions = {
  engineers: boolean
  subcontracts: boolean
  billings: boolean
  members: boolean
}

export const DEFAULT_COPY_OPTIONS: DuplicateCopyOptions = {
  engineers: true,
  subcontracts: true,
  billings: true,
  members: true,
}

export type DuplicateProjectInput = {
  tenantId: string
  sourceProjectId: string
  actorEmpId: string
  kind: DuplicateKind
  /** 新案的合約金額（未稅）。 */
  amount: number
  /** 變更理由——寫進原案的 archive_reason 與稽核。 */
  reason: string
  archiveOriginal: boolean
  copy: DuplicateCopyOptions
  /** 新案的開案日（租戶今天）。 */
  openedOn: string
  /**
   * 分潤改版 #6（2026-10-26）：只有老闆能設定分潤。複製成員時，呼叫者不是老闆 → 新案成員
   * 趴數一律 0（名單與角色照抄，趴數由老闆另設）；省略＝照抄（舊行為）。
   */
  copyMemberSharePct?: boolean
  nowIso?: string
}

export type DuplicateProjectError =
  | "not_found"
  | "reserved_project"
  | "root_code_missing"
  | "code_generation_failed"

/**
 * 複製副委託的廠商綁定提示（第六輪）：
 * - ambiguous：非登錄列撞多家名冊廠商，未自動綁定；
 * - deleted_vendor：來源綁的廠商已刪除，保留非登錄（不自動綁同名新廠商）；
 * - autobound：非登錄列名稱與一家名冊廠商幾乎完全相同（第八輪 exactNameKey），已自動綁定（boundVendorName）；
 * - similar：非登錄列名稱與名冊廠商相近（第八輪），未自動綁定，請使用者確認是否同一家。
 */
export type SubcontractVendorWarning = {
  vendorName: string
  candidates: number
  kind?: "ambiguous" | "deleted_vendor" | "autobound" | "similar"
  boundVendorName?: string
  /** 第八輪 similar：名稱相近的名冊廠商（未自動綁定）。 */
  similarVendorNames?: string[]
}

export type DuplicateProjectResult =
  | {
      ok: true
      project: {
        id: string
        code: string
        name: string
        kind: DuplicateKind
        /** 新案的母案（根 main 案）；來源是沒有母案的非主案時為 null（子案不可掛子案，見檔頭）。 */
        parentProjectId: string | null
        rootCode: string
      }
      archived: { id: string; code: string | null } | null
      /** 複製出的非登錄副委託名稱撞到多家名冊廠商（無法自動綁定，保留非登錄）。 */
      subcontractWarnings: SubcontractVendorWarning[]
    }
  | { ok: false; status: number; error: DuplicateProjectError }

// ⚠️ 單一字串常值，不可用 + 相接——supabase-js 從字串常值推列型別。
const SOURCE_COLS =
  "id, name, code, fiscal_year, description, status, archived_at, starts_on, ends_on, dept_id, lead_emp_id, share_mode, client_id, parent_project_id, kind, reserved_at, site_address, site_area_m2, design_scope, invoice_type, payment_method, closing_day, payment_day, engineers, company_id, project_no, status_reason, status_effective_on, status_changed_at"

type SourceRow = {
  id: string
  name: string
  code: string | null
  fiscal_year: number | null
  description: string | null
  status: string
  archived_at: string | null
  starts_on: string | null
  ends_on: string | null
  dept_id: string | null
  lead_emp_id: string | null
  share_mode: string
  client_id: string | null
  parent_project_id: string | null
  kind: string
  reserved_at: string | null
  site_address: string | null
  site_area_m2: string | number | null
  design_scope: unknown
  invoice_type: string | null
  payment_method: string | null
  closing_day: string | null
  payment_day: string | null
  engineers: unknown
  /** 承接公司；複製時原樣帶到新案（null＝沿用租戶預設公司，也原樣帶）。 */
  company_id: string | null
  /** 合約編號（自由輸入，migration 0117）。 */
  project_no?: string | null
  status_reason?: string | null
  status_effective_on?: string | null
  status_changed_at?: string | null
}

const KIND_LABEL: Record<DuplicateKind, string> = { change: "追加減", addition: "加做" }

/** 複製案名稱的後綴；再複製時先剝掉舊後綴，免得變成「X（追加減 1）（追加減 2）」。 */
const DUP_SUFFIX_RE = /（(?:追加減|加做) \d+）$/u

export function duplicateName(sourceName: string, kind: DuplicateKind, n: number): string {
  const base = sourceName.replace(DUP_SUFFIX_RE, "").trimEnd()
  return `${base}（${KIND_LABEL[kind]} ${n}）`
}

/** 封存原案那筆稽核的 context；soft_delete_project（sql/0087 起）也用這個字串比對，不可改。 */
export const DUPLICATE_ARCHIVE_CONTEXT = "POST /projects/:id/duplicate (archive original)"

export function archiveReasonFor(newCode: string, reason: string): string {
  return `已由 ${newCode} 取代：${reason}`
}

async function loadSource(tenantId: string, projectId: string): Promise<SourceRow | null> {
  const { data, error } = await supabaseAdmin
    .from("projects")
    .select(SOURCE_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", projectId)
    .is("deleted_at", null)
    .maybeSingle()
  if (error) throw new Error(`project-duplicate loadSource: ${error.message}`)
  return (data as SourceRow | null) ?? null
}

/**
 * 沿 parent 鏈找根 main 案。validateParent 保證母案是 main，所以正常只有一跳；
 * 迴圈上限只是防資料被手動改壞時無限繞。母案不見了就把自己當根——
 * 這不該發生，但發生時寧可產出 `{自己的 code}-1` 也不要 500。
 */
async function resolveRoot(tenantId: string, source: SourceRow): Promise<SourceRow> {
  let cur = source
  for (let hops = 0; hops < 10; hops++) {
    if ((cur.kind ?? "main") === "main" || !cur.parent_project_id) return cur
    const parent = await loadSource(tenantId, cur.parent_project_id)
    if (!parent) return cur
    cur = parent
  }
  return cur
}

/** 來源案最新一筆（未作廢）合約／報價單的 our_role；一筆都沒有就 contractor。 */
async function latestOurRole(tenantId: string, projectId: string): Promise<string> {
  const { data, error } = await supabaseAdmin
    .from("contracts")
    .select("our_role")
    .eq("tenant_id", tenantId)
    .eq("project_id", projectId)
    .is("deleted_at", null)
    .order("signed_on", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`project-duplicate latestOurRole: ${error.message}`)
  return (data?.our_role as string | undefined) ?? "contractor"
}

/** 與 routes/contracts.ts 的 tenantStampDutyDefaults 同一份設定（費率凍結在合約列上）。 */
async function tenantStampDutyRate(tenantId: string): Promise<number> {
  const { data, error } = await supabaseAdmin
    .from("project_settings")
    .select("stamp_duty_rate")
    .eq("tenant_id", tenantId)
    .maybeSingle()
  if (error) throw new Error(`project-duplicate stampDutyRate: ${error.message}`)
  return data?.stamp_duty_rate !== null && data?.stamp_duty_rate !== undefined
    ? Number(data.stamp_duty_rate)
    : DEFAULT_STAMP_DUTY_RATE
}

export async function duplicateProject(input: DuplicateProjectInput): Promise<DuplicateProjectResult> {
  const { tenantId, actorEmpId, kind, amount, reason, copy } = input
  const nowIso = input.nowIso ?? new Date().toISOString()

  const source = await loadSource(tenantId, input.sourceProjectId)
  if (!source) return { ok: false, status: 404, error: "not_found" }
  // 舊的預先取號空列（功能已移除，僅剩既有資料）還不是案子，沒有東西可複製。
  if (source.reserved_at) return { ok: false, status: 409, error: "reserved_project" }

  const root = await resolveRoot(tenantId, source)
  const rootCode = root.code
  if (!rootCode) return { ok: false, status: 409, error: "root_code_missing" }
  // 新案的母案：只能是 main（validateParent）。root 是 main → 掛它（來源是主案＝掛原案；來源是有母案的子案＝掛
  // 它的母案）；root 不是 main（來源是沒有母案的非主案，或鏈上斷在非主案）→ 沒有 main 可掛，母案留空，
  // 絕不掛在非主案底下。
  const parentProjectId = (root.kind ?? "main") === "main" ? root.id : null

  // 本案各角色分潤趴數（migration 0075）：新案沿用原案的設定（成員趴數也會複製，兩者一致）。
  // 刻意不放進 SOURCE_COLS：遷移前上碼時整個來源查詢會因缺欄位而失敗；欄位沒套就不帶。
  const sharePctByRole = await sourceSharePctByRole(tenantId, source.id)

  // ── 1. 新案本體（撞號重試） ──────────────────────────────────────
  const baseRow = {
    tenant_id: tenantId,
    fiscal_year: source.fiscal_year ?? Number(input.openedOn.slice(0, 4)),
    description: source.description,
    dept_id: source.dept_id,
    lead_emp_id: source.lead_emp_id,
    // 2026-10-27 分潤簡化：指定金額模式停用，新案一律百分比（固定金額本來就不複製）。
    share_mode: "pool_pct",
    bonus_pool: null,
    starts_on: source.starts_on,
    ends_on: source.ends_on,
    opened_on: input.openedOn,
    status: "active",
    client_id: source.client_id,
    parent_project_id: parentProjectId,
    kind,
    site_address: source.site_address,
    site_area_m2: source.site_area_m2,
    design_scope: source.design_scope ?? [],
    invoice_type: source.invoice_type,
    payment_method: source.payment_method,
    closing_day: source.closing_day,
    payment_day: source.payment_day,
    other_expenses: 0,
    engineers: copy.engineers ? (source.engineers ?? {}) : {},
    // 同一家公司承接：追加減／加做的新案與原案是同一份業務，申請單抬頭不該變。
    company_id: source.company_id,
    // 合約編號（業主／客戶那邊的編號）：追加減／加做與原案同一份業務，沿用原案的值（申請單上可再改）。
    project_no: source.project_no ?? null,
    ...(sharePctByRole === undefined ? {} : { share_pct_by_role: sharePctByRole }),
  }

  let inserted: { id: string; code: string; name: string } | null = null
  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS && !inserted; attempt++) {
    const code = await nextDuplicateCode(tenantId, rootCode)
    const name = duplicateName(source.name, kind, parseDupSuffix(rootCode, code) ?? 1)
    const { data, error } = await supabaseAdmin
      .from("projects")
      .insert({ ...baseRow, code, name })
      .select("id, code, name")
      .single()
    if (!error) {
      inserted = { id: data!.id as string, code: data!.code as string, name: data!.name as string }
      break
    }
    if (!isUniqueViolation(error)) throw new Error(`project-duplicate insert: ${error.message}`)
    // 撞號 → 下一圈重算
  }
  if (!inserted) return { ok: false, status: 503, error: "code_generation_failed" }
  const newId = inserted.id

  // ── 2. 合約：依 amount 新建一筆，不複製原案的 ─────────────────────
  const docType = kind === "change" ? "change_order" : "contract"
  const ourRole = await latestOurRole(tenantId, source.id)
  const flag = "auto"
  const dutiable = resolveStampDutyRequired({ docType, ourRole, flag })
  const rate = await tenantStampDutyRate(tenantId)
  const { error: contractErr } = await supabaseAdmin.from("contracts").insert({
    tenant_id: tenantId,
    project_id: newId,
    client_id: source.client_id,
    doc_type: docType,
    our_role: ourRole,
    title: `${kind === "change" ? "追加減帳" : "加做合約"} · 自 ${source.code ?? source.name}`,
    counterparty: null,
    amount,
    signed_on: null,
    copies: 1,
    version: 1,
    stamp_duty_required: flag,
    stamp_duty_rate: dutiable ? rate : null,
    stamp_duty_amount: dutiable ? computeStampDuty({ amount, rate, copies: 1 }) : null,
    created_by_emp_id: actorEmpId,
  })
  if (contractErr) throw new Error(`project-duplicate contract: ${contractErr.message}`)

  // ── 3. 期程：只帶期別結構（期別／kind／百分比／里程碑），事件與覆寫不帶 ──
  if (copy.billings) {
    const { data: bills, error } = await supabaseAdmin
      .from("project_billings")
      .select("installment_no, kind, percentage, milestone")
      .eq("tenant_id", tenantId)
      .eq("project_id", source.id)
      .is("deleted_at", null)
      .order("installment_no", { ascending: true })
    if (error) throw new Error(`project-duplicate billings(load): ${error.message}`)
    if (bills && bills.length > 0) {
      const { error: insErr } = await supabaseAdmin.from("project_billings").insert(
        bills.map((b) => ({
          tenant_id: tenantId,
          project_id: newId,
          installment_no: b.installment_no,
          kind: b.kind ?? "installment",
          percentage: b.percentage,
          milestone: b.milestone,
          created_by_emp_id: actorEmpId,
        })),
      )
      if (insErr) throw new Error(`project-duplicate billings(insert): ${insErr.message}`)
    }
  }
  // 新案有了自己的合約與期程，試算金額要落到 DB（同 contracts.ts 新增合約後的做法）。
  await recomputeBillings(tenantId, newId)

  // ── 4. 副委託：結構（科別／廠商／kind／金額），不帶付款事件與合約參照 ──
  const subcontractWarnings: SubcontractVendorWarning[] = []
  if (copy.subcontracts) {
    const { data: subs, error } = await supabaseAdmin
      .from("project_subcontracts")
      .select(
        "id, kind, discipline, vendor_id, vendor_name, contact, item, amount, billing_basis, order_type, withholding_rate, withholding_threshold, sort_order, note",
      )
      .eq("tenant_id", tenantId)
      .eq("project_id", source.id)
      .is("deleted_at", null)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true })
    if (error) throw new Error(`project-duplicate subcontracts(load): ${error.message}`)
    if (subs && subs.length > 0) {
      // 不把舊錯配帶到新案（2026-11-16）：放款單名稱帶副委託存的 vendor_name、銀行帳號依 vendor_id 從名冊帶，
      // 原案若是 {vendor_id: 甲, vendor_name: 乙} 照抄會繼續「顯示乙、匯給甲」。名冊（同租戶、未刪）一次批次查：
      //   - vendor_id 在名冊 → vendor_name 一律用名冊名稱（trim 後已相同就保留原字串）。
      //   - vendor_id 指向已刪或不存在的廠商 → vendor_id 設 null、保留名稱（當非登錄廠商）。
      const vendorIds = [...new Set(subs.map((s) => (s.vendor_id as string | null)?.toLowerCase()).filter((id): id is string => !!id))]
      const rosterNames = new Map<string, string>()
      if (vendorIds.length > 0) {
        const { data: vendors, error: vendorErr } = await supabaseAdmin
          .from("vendors")
          .select("id, name")
          .eq("tenant_id", tenantId)
          .in("id", vendorIds)
          .is("deleted_at", null)
        if (vendorErr) throw new Error(`project-duplicate subcontracts(vendors): ${vendorErr.message}`)
        for (const v of (vendors ?? []) as Array<{ id: string; name: string | null }>) rosterNames.set(v.id.toLowerCase(), v.name ?? "")
      }
      const vendorOfRaw = (s: { vendor_id: string | null; vendor_name: string | null }) => {
        if (!s.vendor_id) return { vendor_id: null, vendor_name: s.vendor_name }
        const rosterName = rosterNames.get(s.vendor_id.toLowerCase())
        if (rosterName === undefined) return { vendor_id: null, vendor_name: s.vendor_name, deletedVendor: true as const, fromVendorId: s.vendor_id }
        const same = (s.vendor_name ?? "").trim() === rosterName.trim()
        return { vendor_id: s.vendor_id, vendor_name: same ? s.vendor_name : rosterName }
      }
      // 第五輪 #4（2026-11-17）：複製出的非登錄列名稱 key 撞名冊廠商名稱 → 名冊恰好一家就自動綁定（名稱改用名冊名稱）；
      // 多家無法判斷 → 保留非登錄並在回應附警告（不擋複製）。新案副委託的 created_at 晚於截止時間，不綁的話之後無法付款。
      const unbound = subs
        .map((s) => vendorOfRaw(s as { vendor_id: string | null; vendor_name: string | null }))
        .filter((v) => !v.vendor_id && !("deletedVendor" in v))
      const nameIndex = unbound.some((v) => (v.vendor_name ?? "").trim())
        ? await loadRosterNameKeyIndex(tenantId, "project-duplicate subcontracts")
        : null
      // 第六輪（2026-11-17）：來源綁的是已刪除廠商 → 不自動綁同名新廠商（可能是另一家），保留非登錄並回警告；
      // 單一同名自動綁定也回通知 subcontract_vendor_autobound，讓使用者確認。
      const vendorOf = (s: { vendor_id: string | null; vendor_name: string | null }) => {
        const raw = vendorOfRaw(s)
        const v = { vendor_id: raw.vendor_id, vendor_name: raw.vendor_name }
        if ("deletedVendor" in raw) {
          subcontractWarnings.push({ vendorName: v.vendor_name ?? "", candidates: 0, kind: "deleted_vendor" })
          return v
        }
        if (v.vendor_id || !nameIndex) return v
        // 第八輪：只有名稱「幾乎完全相同」（exactNameKey）且恰好一家才自動綁定；相近（similar）只回警告、不綁
        //（可能是不同公司，例如「大同工程行」與「大同工程有限公司」）。
        const { exact, similar } = rosterMatchesOf(nameIndex, v.vendor_name)
        if (exact.length === 1) {
          subcontractWarnings.push({ vendorName: v.vendor_name ?? "", candidates: 1, kind: "autobound", boundVendorName: exact[0]!.name })
          return { vendor_id: exact[0]!.id, vendor_name: exact[0]!.name }
        }
        if (exact.length > 1) {
          subcontractWarnings.push({ vendorName: v.vendor_name ?? "", candidates: exact.length, kind: "ambiguous" })
          return v
        }
        if (similar.length > 0) {
          subcontractWarnings.push({ vendorName: v.vendor_name ?? "", candidates: similar.length, kind: "similar", similarVendorNames: similar.map((m) => m.name) })
        }
        return v
      }
      // 2026-11-17 S2 擴大驗收 #3：來源綁的是已刪除廠商 → 複本保留非登錄，但記一筆「曾綁定」稽核（rebindReason），
      // 讓核准頁紅框（分攤到曾解綁／改綁的副委託、收款為手動）命中。先產 id 才對得到。
      const unboundFromDeleted: Array<{ id: string; fromVendorId: string; vendorName: string | null }> = []
      const rows = subs.map((s) => {
        const id = crypto.randomUUID()
        const raw = vendorOfRaw(s as { vendor_id: string | null; vendor_name: string | null })
        if ("deletedVendor" in raw && raw.fromVendorId) unboundFromDeleted.push({ id, fromVendorId: raw.fromVendorId, vendorName: raw.vendor_name })
        return { id, s }
      })
      // 記住來源列：新階段之後改項目、廠商或科別，總表仍認得是同一筆（migration 0128 未套用就不記，總表退回比對文字）。
      const markSource = await columnsExist("project_subcontracts", SUBCONTRACT_SOURCE_COL)
      const { error: insErr } = await supabaseAdmin.from("project_subcontracts").insert(
        rows.map(({ id, s }) => ({
          id,
          tenant_id: tenantId,
          project_id: newId,
          ...(markSource ? { [SUBCONTRACT_SOURCE_COL]: s.id } : {}),
          kind: s.kind,
          discipline: s.discipline,
          ...vendorOf(s as { vendor_id: string | null; vendor_name: string | null }),
          contact: s.contact,
          item: s.item,
          amount: s.amount,
          billing_basis: s.billing_basis,
          order_type: s.order_type,
          contract_id: null,
          withholding_rate: s.withholding_rate,
          withholding_threshold: s.withholding_threshold,
          sort_order: s.sort_order,
          note: s.note,
          created_by_emp_id: actorEmpId,
          updated_at: nowIso,
        })),
      )
      if (insErr) throw new Error(`project-duplicate subcontracts(insert): ${insErr.message}`)
      for (const u of unboundFromDeleted) {
        await writeAuditLog({
          tenantId,
          tableName: "project_subcontracts",
          recordId: u.id,
          action: "UPDATE",
          oldRow: { vendor_id: u.fromVendorId, vendor_name: u.vendorName },
          newRow: { vendor_id: null, vendor_name: u.vendorName, unbind: true, rebindReason: "複製專案時來源綁定的名冊廠商已刪除，改為非登錄" },
          actorEmpId,
          context: "POST /projects/:id/duplicate 來源副委託綁定的名冊廠商已刪除",
        })
      }
    }
  }

  // ── 5. 成員：角色與分潤比例；固定金額不帶（bonus_pool 也不帶，新案的分潤另談） ──
  if (copy.members) {
    const { data: members, error } = await supabaseAdmin
      .from("project_members")
      .select("employee_id, role_in_project, share_pct")
      .eq("tenant_id", tenantId)
      .eq("project_id", source.id)
    if (error) throw new Error(`project-duplicate members(load): ${error.message}`)
    if (members && members.length > 0) {
      const { error: insErr } = await supabaseAdmin.from("project_members").insert(
        members.map((m) => ({
          tenant_id: tenantId,
          project_id: newId,
          employee_id: m.employee_id,
          role_in_project: m.role_in_project ?? "member",
          share_pct: input.copyMemberSharePct === false ? (m.share_pct === null ? null : 0) : m.share_pct,
          share_amount: null,
        })),
      )
      if (insErr) throw new Error(`project-duplicate members(insert): ${insErr.message}`)
    }
  }

  await writeAuditLog({
    tenantId,
    tableName: "projects",
    recordId: newId,
    action: "INSERT",
    newRow: {
      code: inserted.code,
      kind,
      parent_project_id: parentProjectId,
      duplicated_from: source.id,
      duplicated_from_code: source.code,
      amount,
      reason,
      copy,
      archive_original: input.archiveOriginal,
    },
    actorEmpId,
    context: "POST /projects/:id/duplicate",
  })

  // ── 6. 原案封存（最後一步：前面失敗不會連帶把原案收掉） ────────────
  let archived: { id: string; code: string | null } | null = null
  if (input.archiveOriginal) {
    // replaced_by_project_id：用 id 記下「被哪一案取代」（migration 0097）——刪除新案時只靠 id 找回原案，
    // 不靠「已由 {序號} 取代：」這個文字前綴（改號後舊號被重用、或手填相同字樣都會誤判）。
    const patch: Record<string, unknown> = {
      archive_reason: archiveReasonFor(inserted.code, reason),
      replaced_by_project_id: newId,
    }
    // 已封存就不覆寫時點——重複封存不該把原本的封存日洗掉（同 project-status.ts）。
    if (!source.archived_at) patch.archived_at = nowIso
    // 上一次被取代時對未發獎金的決定不沿用到這一次。
    if (await columnsExist("projects", "replaced_unpaid_decision, replaced_unpaid_amount, replaced_unpaid_snapshot")) {
      patch.replaced_unpaid_decision = null
      patch.replaced_unpaid_amount = null
      patch.replaced_unpaid_snapshot = null
    }
    // 舊階段同步標示結案；本來就已結案／解約的保留原本的收場與日期。
    if (!isTerminal(source.status)) {
      patch.status = "closed"
      patch.status_reason = archiveReasonFor(inserted.code, reason)
      patch.status_effective_on = input.openedOn
      patch.status_changed_at = nowIso
      patch.status_changed_by_emp_id = actorEmpId
    }
    const { error } = await supabaseAdmin
      .from("projects")
      .update(patch)
      .eq("tenant_id", tenantId)
      .eq("id", source.id)
    if (error) throw new Error(`project-duplicate archive: ${error.message}`)
    archived = { id: source.id, code: source.code }
    await writeAuditLog({
      tenantId,
      tableName: "projects",
      recordId: source.id,
      action: "UPDATE",
      // 刪除新階段時要靠這一筆把原案的案情還原（project-delete.ts restoreReplacedStatus）。
      oldRow: {
        archived_at: source.archived_at,
        status: source.status,
        status_reason: source.status_reason ?? null,
        status_effective_on: source.status_effective_on ?? null,
        status_changed_at: source.status_changed_at ?? null,
      },
      newRow: { ...patch, replaced_by: newId },
      actorEmpId,
      context: DUPLICATE_ARCHIVE_CONTEXT,
    })
  }

  return {
    ok: true,
    project: {
      id: newId,
      code: inserted.code,
      name: inserted.name,
      kind,
      parentProjectId,
      rootCode,
    },
    archived,
    subcontractWarnings,
  }
}

/* ──────────────────────────────────────────────────────────────────
 * 新階段合約金額的預帶值＝原合約 − 已請款（2026-12-10 會議）
 * ────────────────────────────────────────────────────────────────── */

export type DuplicateDefaults = {
  /** 原案合約總額（未稅，含追加減；沒有合約取最新報價單）；都沒有 → null。 */
  contractTotal: number | null
  /** 已請款合計（未稅）：已請款取請款金額；只先開票、還沒請款的取該期有效金額。不含技師公會代墊。 */
  claimedTotal: number
  /** 預帶金額＝合約總額 − 已請款（最小 0）；沒有合約總額 → null（不預帶）。 */
  suggestedAmount: number | null
}

export { claimedTotalOf }

export async function loadDuplicateDefaults(tenantId: string, projectId: string): Promise<DuplicateDefaults> {
  const [{ total }, rows] = await Promise.all([contractTotal(tenantId, projectId), loadBillings(tenantId, projectId)])
  const claimedTotal = claimedTotalOf(rows)
  return {
    contractTotal: total,
    claimedTotal,
    suggestedAmount: total === null ? null : Math.max(0, Math.round((total - claimedTotal) * 100) / 100),
  }
}

/* ──────────────────────────────────────────────────────────────────
 * 變更歷史：根案＋所有同源後代
 * ────────────────────────────────────────────────────────────────── */

const LINEAGE_COLS =
  "id, name, code, kind, status, parent_project_id, opened_on, archived_at, archive_reason, created_at, replaced_by_project_id"

type LineageRow = {
  id: string
  name: string
  code: string | null
  kind: string
  status: string
  parent_project_id: string | null
  opened_on: string | null
  archived_at: string | null
  archive_reason: string | null
  created_at: string
  replaced_by_project_id?: string | null
}

export type LineageEntry = {
  id: string
  code: string | null
  name: string
  kind: string
  status: string
  parentProjectId: string | null
  openedOn: string | null
  archivedAt: string | null
  archiveReason: string | null
  /** 合約總額（我方承攬的合約＋追加減，未稅）；非 finance 或沒合約時 null。 */
  contractTotal: number | null
  createdAt: string
  /** 已被新階段取代並封存（services/project-lock.ts）。 */
  locked: boolean
}

export type Lineage = {
  rootId: string
  projects: LineageEntry[]
}

async function loadLineageRow(tenantId: string, projectId: string): Promise<LineageRow | null> {
  const { data, error } = await supabaseAdmin
    .from("projects")
    .select(LINEAGE_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", projectId)
    .is("deleted_at", null)
    .maybeSingle()
  if (error) throw new Error(`loadLineage(root): ${error.message}`)
  return (data as LineageRow | null) ?? null
}

/**
 * 從任一案出發：先沿 parent 鏈到根，再把掛在根底下的案全撈回來
 * （validateParent 只允許一層，BFS 只是防手動改壞的資料）。依編號排序
 * （application-store 的 compareCode：`-2` 排在 `-10` 前面）。
 * `finance=false` 時不帶合約總額——變更歷史是基本資料，金額才是 finance 段。
 */
export async function loadLineage(
  tenantId: string,
  projectId: string,
  opts: { finance: boolean },
): Promise<Lineage | null> {
  const start = await loadLineageRow(tenantId, projectId)
  if (!start) return null

  let root = start
  for (let hops = 0; hops < 10; hops++) {
    if ((root.kind ?? "main") === "main" || !root.parent_project_id) break
    const parent = await loadLineageRow(tenantId, root.parent_project_id)
    if (!parent) break
    root = parent
  }

  const rows = new Map<string, LineageRow>([[root.id, root]])
  let frontier = [root.id]
  for (let depth = 0; depth < 5 && frontier.length > 0; depth++) {
    const children = await batch<LineageRow>("projects", LINEAGE_COLS, tenantId, frontier, "parent_project_id", true)
    frontier = []
    for (const c of children) {
      if (rows.has(c.id)) continue
      rows.set(c.id, c)
      frontier.push(c.id)
    }
  }
  // 起點若因資料異常不在樹裡，也要看得到自己。
  if (!rows.has(start.id)) rows.set(start.id, start)

  const totals = new Map<string, number | null>()
  if (opts.finance) {
    const contracts = await batch<ContractLite & { project_id: string }>(
      "contracts",
      CONTRACT_LITE_COLS,
      tenantId,
      [...rows.keys()],
      "project_id",
      true,
    )
    const byProject = new Map<string, ContractLite[]>()
    for (const c of contracts) {
      const arr = byProject.get(c.project_id)
      if (arr) arr.push(c)
      else byProject.set(c.project_id, [c])
    }
    for (const id of rows.keys()) totals.set(id, summarizeContracts(byProject.get(id) ?? []).total)
  }

  const projects: LineageEntry[] = [...rows.values()]
    .sort((a, b) => compareCode(a.code, b.code) || a.created_at.localeCompare(b.created_at))
    .map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      kind: r.kind ?? "main",
      status: r.status,
      parentProjectId: r.parent_project_id,
      openedOn: r.opened_on,
      archivedAt: r.archived_at,
      archiveReason: r.archive_reason,
      contractTotal: opts.finance ? (totals.get(r.id) ?? null) : null,
      createdAt: r.created_at,
      locked: isReplacedLocked(r),
    }))

  return { rootId: root.id, projects }
}

/** 原案的 share_pct_by_role；欄位未套用（migration 0075 前）回 undefined＝新案不寫這欄。 */
async function sourceSharePctByRole(tenantId: string, projectId: string): Promise<unknown | undefined> {
  if (!(await columnsExist("projects", "share_pct_by_role"))) return undefined
  const { data, error } = await supabaseAdmin
    .from("projects")
    .select("share_pct_by_role")
    .eq("tenant_id", tenantId)
    .eq("id", projectId)
    .maybeSingle()
  if (error) throw new Error(`sourceSharePctByRole: ${error.message}`)
  return (data as { share_pct_by_role?: unknown } | null)?.share_pct_by_role ?? null
}
