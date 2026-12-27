import { supabaseAdmin } from "../lib/supabase.js"
import { SHARE_PCT_ADJUSTMENT_FIELDS } from "./audit-labels.js"
import { isMissingTableError, projectDocumentsHaveSoftDelete } from "../lib/schema-compat.js"

/**
 * 專案筆記本（2026-12-27 業主：專案明細表＝每一個專案的筆記本，合約、數字、
 * 撥款、分潤過程都記錄在這邊）。
 *
 * 資料本來就分散在 contracts／project_billings／disbursement_allocations／
 * project_share_adjustments／project_notes（sql/0207）等表，這支 service 只做
 * 「集中呈現」：一次撈齊、算摘要數字、拼成一條時間軸給明細頁最上方那張卡。
 * 不新增任何金流寫入路徑；記事的新增／刪除在 routes/project-notebook.ts。
 *
 * 權限遮蔽在這裡做（呼叫端先算好 access）：
 *   • 分潤事件（share）只有 canBonus 看得到（會計有 finance 但沒有 bonus）；其中趴數（I-1）只給老闆＋算獎金的人，
 *     獎金比例／獎金池／金額只給看得到毛利的人（同 GET /projects/:id/adjustments）。
 *   • 合約內容欄位（content_note）與附件檔名只有 canSeeContractDocs 看得到；
 *     其餘 finance 人只看得到合約金額／標題／日期（同合約卡的規則）。
 * project_notes 未套用 sql/0207 時 notesAvailable=false、記事區提示待套用，
 * 時間軸其餘部分照常。
 */

export type NotebookEventKind =
  | "contract"
  | "billed"
  | "invoiced"
  | "received"
  | "disbursement"
  | "share"
  | "note"
  | "status"

export interface NotebookEvent {
  /** 穩定鍵（kind + 來源列 id + 子事件），前端當 React key。 */
  key: string
  kind: NotebookEventKind
  /** 事件日期 'YYYY-MM-DD'（沒有業務日期時用建立日的台北日期）。 */
  date: string
  title: string
  detail: string | null
  /** 金額（收款為正、撥款為負方向由前端依 kind 上色；這裡一律存正數）。 */
  amount: number | null
  actorName: string | null
}

export interface NotebookSummary {
  contractTotal: number
  billedTotal: number
  invoicedTotal: number
  receivedTotal: number
  /** 已請款未收款（billed - received，下限 0）。 */
  unreceivedTotal: number
  /** 本案撥款（放款／匯款）合計：disbursement_allocations 指到本案的金額。 */
  disbursedTotal: number
  subcontractTotal: number
  subcontractPaidTotal: number
  noteCount: number
  eventCount: number
}

export interface NotebookNote {
  id: string
  body: string
  createdByEmpId: string | null
  createdByName: string | null
  createdAt: string
}

export interface ProjectNotebook {
  summary: NotebookSummary
  /** 新到舊。 */
  events: NotebookEvent[]
  notes: NotebookNote[]
  /** false＝sql/0207 未套用，記事功能待開通（時間軸不受影響）。 */
  notesAvailable: boolean
  access: { finance: boolean; bonus: boolean; contractDocs: boolean }
}

type Row = Record<string, unknown>

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN
  return Number.isFinite(n) ? n : 0
}
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null)
/** timestamptz → 台北日期 'YYYY-MM-DD'。 */
export function taipeiDateOf(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(d)
}

export interface NotebookInput {
  project: Row
  contracts: Row[]
  billings: Row[]
  /** disbursement_allocations join disbursements 後攤平的列。 */
  disbursements: Row[]
  subcontracts: Row[]
  subcontractPayments: Row[]
  shareAdjustments: Row[]
  notes: NotebookNote[]
  documents: Row[]
  employeeNames: Map<string, string>
  canBonus: boolean
  /** 獎金趴數（I-1）；省略＝看不到。 */
  canSharePct?: boolean
  /** 專案毛利（獎金比例、獎金池、固定金額）；省略＝看不到。 */
  canProfit?: boolean
  canSeeContractDocs: boolean
}

const DOC_TYPE_LABEL: Record<string, string> = {
  contract: "合約書",
  quotation: "報價單",
  order: "訂單",
}
const STATUS_LABEL: Record<string, string> = {
  active: "進行中",
  suspended: "暫停",
  closed: "結案",
  terminated: "已解約",
}
const SHARE_FIELD_LABEL: Record<string, string> = {
  pct: "成員比例",
  amount: "固定金額",
  pool: "獎金池",
  bonus_rate: "獎金比例",
  role: "專案角色",
  member_add: "加入成員",
  member_remove: "移除成員",
  share_mode: "分潤模式",
}

/** 純函式：把各表列拼成摘要＋時間軸（可單元測試，不碰 DB）。 */
export function buildNotebook(input: NotebookInput): { summary: NotebookSummary; events: NotebookEvent[] } {
  const events: NotebookEvent[] = []
  const nameOf = (id: unknown) => {
    const s = str(id)
    return s ? (input.employeeNames.get(s) ?? null) : null
  }

  // 合約：金額合計只算我方承攬的合約書（報價單／副委託合約不算本案合約額）；
  // 一份都沒有時退回全部合約書金額，免得摘要是 0 看起來像沒合約。
  const activeContracts = input.contracts.filter((c) => !c.deleted_at)
  const mainContracts = activeContracts.filter(
    (c) => c.doc_type === "contract" && (c.our_role === "contractor" || c.our_role === "both"),
  )
  const contractTotal = (mainContracts.length > 0 ? mainContracts : activeContracts.filter((c) => c.doc_type === "contract"))
    .reduce((s, c) => s + num(c.amount), 0)
  const docsByContract = new Map<string, Row[]>()
  for (const d of input.documents) {
    const cid = str(d.contract_id)
    if (!cid) continue
    const list = docsByContract.get(cid) ?? []
    list.push(d)
    docsByContract.set(cid, list)
  }
  // 時間軸連作廢的合約也列（標「已作廢」）——筆記本要看得到全部歷程；摘要金額只算未作廢。
  for (const c of input.contracts) {
    const attachments = input.canSeeContractDocs ? (docsByContract.get(String(c.id)) ?? []) : []
    const detailParts = [
      str(c.counterparty) ? `對方：${str(c.counterparty)}` : null,
      input.canSeeContractDocs ? str(c.content_note) : null,
      attachments.length > 0 ? `附件：${attachments.map((a) => str(a.file_name) ?? "檔案").join("、")}` : null,
      c.deleted_at ? "已作廢" : null,
    ].filter(Boolean)
    events.push({
      key: `contract:${c.id}`,
      kind: "contract",
      date: str(c.signed_on) ?? taipeiDateOf(str(c.created_at)),
      title: `${DOC_TYPE_LABEL[String(c.doc_type)] ?? "文件"}「${str(c.title) ?? "未命名"}」${c.is_primary ? "（主合約）" : ""}`,
      detail: detailParts.length > 0 ? detailParts.join("；") : null,
      amount: c.amount == null ? null : num(c.amount),
      actorName: nameOf(c.created_by_emp_id),
    })
  }

  // 請款／開票／收款：一期最多三個事件，日期用各自的業務日期。
  let billedTotal = 0
  let invoicedTotal = 0
  let receivedTotal = 0
  for (const b of input.billings) {
    if (b.deleted_at) continue
    const label = `第 ${num(b.installment_no)} 期${str(b.milestone) ? `（${str(b.milestone)}）` : ""}`
    const billedAmount = b.billed_amount == null ? num(b.override_amount ?? b.calculated_amount) : num(b.billed_amount)
    if (b.billed_on) {
      billedTotal += billedAmount
      events.push({
        key: `billed:${b.id}`, kind: "billed", date: String(b.billed_on),
        title: `${label}請款`, detail: str(b.note), amount: billedAmount, actorName: null,
      })
    }
    if (b.invoiced_on) {
      invoicedTotal += billedAmount
      events.push({
        key: `invoiced:${b.id}`, kind: "invoiced", date: String(b.invoiced_on),
        title: `${label}開票`, detail: str(b.invoice_no) ? `發票 ${str(b.invoice_no)}` : null,
        amount: billedAmount, actorName: null,
      })
    }
    if (b.received_on) {
      const received = num(b.received_amount)
      receivedTotal += received
      events.push({
        key: `received:${b.id}`, kind: "received", date: String(b.received_on),
        title: `${label}收款入帳`, detail: null, amount: received, actorName: null,
      })
    }
  }

  // 撥款（放款／匯款）：allocations 指到本案的每一筆，日期用放款單 paid_on。
  let disbursedTotal = 0
  for (const d of input.disbursements) {
    const amount = num(d.amount)
    disbursedTotal += amount
    events.push({
      key: `disbursement:${d.id}`, kind: "disbursement",
      date: str(d.paid_on) ?? taipeiDateOf(str(d.created_at)),
      title: `撥款給 ${str(d.payee_name) ?? "—"}${str(d.disbursement_no) ? `（${str(d.disbursement_no)}）` : ""}`,
      detail: [str(d.purpose), str(d.method), str(d.note)].filter(Boolean).join("；") || null,
      amount,
      actorName: nameOf(d.paid_by_emp_id ?? d.created_by_emp_id),
    })
  }

  // 副委託總額／已付（摘要用；逐筆付款已含在撥款事件裡，不重複列）。
  const subcontractTotal = input.subcontracts.filter((s) => !s.deleted_at).reduce((sum, s) => sum + num(s.amount), 0)
  const subcontractPaidTotal = input.subcontractPayments.reduce((sum, p) => sum + num(p.paid_amount), 0)

  // 分潤設定與變更過程：只有看得到分潤的人。
  if (input.canBonus) {
    for (const a of input.shareAdjustments) {
      if (SHARE_PCT_ADJUSTMENT_FIELDS.has(String(a.field)) ? !input.canSharePct : a.field !== "role" && a.field !== "share_mode" && !input.canProfit) continue
      const who = nameOf(a.employee_id)
      const field = SHARE_FIELD_LABEL[String(a.field)] ?? String(a.field)
      const fmt = (v: unknown) => (v == null ? "—" : String(num(v)))
      events.push({
        key: `share:${a.id}`, kind: "share",
        date: taipeiDateOf(str(a.created_at)),
        title: `分潤變更：${who ? `${who} ` : ""}${field} ${fmt(a.old_value)} → ${fmt(a.new_value)}`,
        detail: str(a.reason),
        amount: null,
        actorName: nameOf(a.changed_by_emp_id),
      })
    }
  }

  // 備註記事。
  for (const n of input.notes) {
    events.push({
      key: `note:${n.id}`, kind: "note", date: taipeiDateOf(n.createdAt),
      title: "記事", detail: n.body, amount: null, actorName: n.createdByName,
    })
  }

  // 案情狀態（目前狀態＋理由；歷次變更在稽核紀錄，這裡至少讓筆記本看得到最新一次）。
  const p = input.project
  if (p.status_changed_at || p.status_reason) {
    events.push({
      key: "status:current", kind: "status",
      date: str(p.status_effective_on) ?? taipeiDateOf(str(p.status_changed_at)),
      title: `案情狀態：${STATUS_LABEL[String(p.status)] ?? String(p.status)}`,
      detail: str(p.status_reason),
      amount: null,
      actorName: nameOf(p.status_changed_by_emp_id),
    })
  }

  events.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.key < b.key ? 1 : -1))

  return {
    summary: {
      contractTotal,
      billedTotal,
      invoicedTotal,
      receivedTotal,
      unreceivedTotal: Math.max(0, billedTotal - receivedTotal),
      disbursedTotal,
      subcontractTotal,
      subcontractPaidTotal,
      noteCount: input.notes.length,
      eventCount: events.length,
    },
    events,
  }
}

async function selectAll(table: string, tenantId: string, projectId: string, cols: string): Promise<Row[]> {
  const { data, error } = await supabaseAdmin
    .from(table)
    .select(cols)
    .eq("tenant_id", tenantId)
    .eq("project_id", projectId)
    .limit(2000)
  if (error) throw new Error(`project-notebook ${table}: ${error.message}`)
  return (data ?? []) as unknown as Row[]
}

/** 撈齊本案各表並組筆記本。access 由呼叫端（route）先算好。 */
export async function loadProjectNotebook(
  tenantId: string,
  projectId: string,
  access: { finance: boolean; bonus: boolean; contractDocs: boolean; sharePct?: boolean; profit?: boolean },
): Promise<ProjectNotebook | null> {
  const { data: project, error: projErr } = await supabaseAdmin
    .from("projects")
    .select("id, status, status_reason, status_effective_on, status_changed_at, status_changed_by_emp_id")
    .eq("tenant_id", tenantId)
    .eq("id", projectId)
    .is("deleted_at", null)
    .maybeSingle()
  if (projErr) throw new Error(`project-notebook projects: ${projErr.message}`)
  if (!project) return null

  const [contracts, billings, subcontracts, shareAdjustments, documents, allocations] = await Promise.all([
    selectAll("contracts", tenantId, projectId,
      "id, doc_type, our_role, title, counterparty, content_note, amount, is_primary, signed_on, created_by_emp_id, created_at, deleted_at"),
    selectAll("project_billings", tenantId, projectId,
      "id, installment_no, milestone, calculated_amount, override_amount, billed_on, billed_amount, invoice_no, invoiced_on, received_on, received_amount, note, deleted_at"),
    selectAll("project_subcontracts", tenantId, projectId, "id, amount, deleted_at"),
    access.bonus
      ? selectAll("project_share_adjustments", tenantId, projectId,
          "id, employee_id, field, old_value, new_value, reason, changed_by_emp_id, created_at")
      : Promise.resolve([] as Row[]),
    access.contractDocs
      ? projectDocumentsHaveSoftDelete().then(async (soft) =>
          (await selectAll("project_documents", tenantId, projectId, `id, contract_id, file_name, created_at${soft ? ", deleted_at" : ""}`))
            .filter((d) => !d.deleted_at))
      : Promise.resolve([] as Row[]),
    selectAll("disbursement_allocations", tenantId, projectId, "id, disbursement_id, amount, note, created_at"),
  ])

  // 撥款單本體（收款人／日期／方式）在 disbursements，allocations 只有金額與指向。
  let disbursements: Row[] = []
  const disbIds = [...new Set(allocations.map((a) => str(a.disbursement_id)).filter(Boolean))] as string[]
  if (disbIds.length > 0) {
    const { data, error } = await supabaseAdmin
      .from("disbursements")
      .select("id, disbursement_no, payee_name, method, paid_on, purpose, note, paid_by_emp_id, created_by_emp_id, status")
      .eq("tenant_id", tenantId)
      .in("id", disbIds)
    if (error) throw new Error(`project-notebook disbursements: ${error.message}`)
    const byId = new Map(((data ?? []) as Row[]).map((d) => [String(d.id), d]))
    disbursements = allocations.flatMap((a) => {
      const d = byId.get(String(a.disbursement_id))
      if (!d) return []
      return [{ ...d, id: a.id, amount: a.amount, note: str(a.note) ?? str(d.note), created_at: a.created_at } as Row]
    })
  }

  // 副委託期款已付合計（摘要用）。
  let subcontractPayments: Row[] = []
  const subIds = subcontracts.map((s) => String(s.id))
  if (subIds.length > 0) {
    const { data, error } = await supabaseAdmin
      .from("project_subcontract_payments")
      .select("id, paid_amount")
      .eq("tenant_id", tenantId)
      .in("subcontract_id", subIds)
      .limit(2000)
    if (error) throw new Error(`project-notebook subcontract_payments: ${error.message}`)
    subcontractPayments = (data ?? []) as Row[]
  }

  // 記事（sql/0207 未套用 → notesAvailable=false，不崩）。
  let notes: NotebookNote[] = []
  let notesAvailable = true
  const notesRes = await supabaseAdmin
    .from("project_notes")
    .select("id, body, created_by_emp_id, created_at")
    .eq("tenant_id", tenantId)
    .eq("project_id", projectId)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(500)
  if (notesRes.error) {
    if (!isMissingTableError(notesRes.error)) throw new Error(`project-notebook notes: ${notesRes.error.message}`)
    notesAvailable = false
  } else {
    notes = ((notesRes.data ?? []) as Row[]).map((n) => ({
      id: String(n.id),
      body: String(n.body),
      createdByEmpId: str(n.created_by_emp_id),
      createdByName: null,
      createdAt: String(n.created_at),
    }))
  }

  // 事件裡出現的人名一次撈齊。
  const empIds = new Set<string>()
  const collect = (rows: Row[], cols: string[]) => {
    for (const r of rows) for (const c of cols) { const v = str(r[c]); if (v) empIds.add(v) }
  }
  collect(contracts, ["created_by_emp_id"])
  collect(disbursements, ["paid_by_emp_id", "created_by_emp_id"])
  collect(shareAdjustments, ["employee_id", "changed_by_emp_id"])
  for (const n of notes) if (n.createdByEmpId) empIds.add(n.createdByEmpId)
  const statusBy = str((project as Row).status_changed_by_emp_id)
  if (statusBy) empIds.add(statusBy)
  const employeeNames = new Map<string, string>()
  if (empIds.size > 0) {
    const { data, error } = await supabaseAdmin
      .from("employees")
      .select("id, name")
      .eq("tenant_id", tenantId)
      .in("id", [...empIds])
    if (error) throw new Error(`project-notebook employees: ${error.message}`)
    for (const e of (data ?? []) as Row[]) employeeNames.set(String(e.id), String(e.name))
  }
  for (const n of notes) n.createdByName = n.createdByEmpId ? (employeeNames.get(n.createdByEmpId) ?? null) : null

  const { summary, events } = buildNotebook({
    project: project as Row,
    contracts, billings, disbursements, subcontracts, subcontractPayments,
    shareAdjustments, notes, documents, employeeNames,
    canBonus: access.bonus,
    canSharePct: access.sharePct === true,
    canProfit: access.profit === true,
    canSeeContractDocs: access.contractDocs,
  })
  return { summary, events, notes, notesAvailable, access }
}
