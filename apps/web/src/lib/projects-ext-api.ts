/**
 * P3 專案申請單模組（模組五）的 typed API 呼叫：客戶名冊、我方公司主體、
 * 專案申請單新欄位、開票／收款、副委託與協力技師分期、年度總表、未收款追蹤。
 * 後端見 apps/api/src/routes/{projects,projects-annual,billings,subcontracts,
 * clients,companies}.ts、apps/api/src/services/{project-money,
 * project-application-store}.ts——型別已對照這些檔案的實際序列化形狀寫死
 * （非只照最初的合約文字），如後端再調整，回來對這幾支檔案重新核對。
 *
 * 刻意獨立成檔，不動 `./projects-api`（既有 admin／ess 頁面共用中）：
 * 這裡的型別用 `extends`／重用既有 Project／Installment／DocType 等型別，
 * 函式打同一組既有端點（如 `GET /projects/:id`）但回傳更完整的形狀。
 */
import { similarNameConflict, similarNameErrorText, similarNamePrompt } from "./vendor-name-binding"
import { friendlyMessageText } from "./error-text"
import { apiErrorMessage, apiFetch, apiDownload } from "./api-client"
import { getDirectoryCached } from "./directory-cache"
import { TAIPEI_TZ, todayKey } from "./ess-format"
import { conflictMessageOf } from "./invoiced-ack"
import type { ProjectRegisterCells } from "./project-register"
import type {
  Project, ProjectStatus, ShareMode, Installment, InstallmentInput, DocType, OurRole, Contract,
  ProjectSort, SortDir, ProjectMemberRole, InvoicedAckBody,
} from "./projects-api"

/* ============================================================== 通用列舉 == */

export type InvoiceType = "duplicate" | "triplicate"
export type PaymentMethod = "transfer" | "check"

export const INVOICE_TYPE_LABELS: Record<InvoiceType, string> = {
  duplicate: "二聯式",
  triplicate: "三聯式",
}
export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  transfer: "匯款",
  check: "支票",
}

/* ================================================================ 客戶 == */

/**
 * B4：客戶分類的代碼。合法值不再寫死——是選項清單「客戶分類」（`client_category`）裡的項目 code，
 * 管理員可自行新增；畫面用 `useOptionList("client_category")`／`optionLabel`／`optionChoices`
 * （lib/option-lists-api.ts）取名稱與下拉選項。
 */
export type ClientCategory = string

export interface Client {
  id: string
  name: string
  /** 簡稱：列表與搜尋用，可空（最長 40 字）。 */
  shortName?: string | null
  /** 關係企業（集團內姊妹公司）：集團總覽的集團合計會剔除這家客戶的專案收入。選填：web 先於 API 部署時舊回應沒有這個鍵。 */
  isAffiliate?: boolean
  /** 停用（有往來紀錄不刪、改停用；2026-12-27）。 */
  isActive?: boolean
  /** 分類 code（選項清單 client_category）：可空，既有名冊未必補得回。 */
  category: ClientCategory | null
  /** Excel「客戶資料」的「序」「區域」「編號」（0076）。選填：舊回應沒有這些鍵。 */
  seq?: number | null
  region?: string | null
  code?: string | null
  taxId: string | null
  phone: string | null
  fax: string | null
  invoiceAddress: string | null
  contactName: string | null
  contactPhone: string | null
  email: string | null
  invoiceType: InvoiceType | null
  paymentMethod: PaymentMethod | null
  closingDay: string | null
  paymentDay: string | null
  note: string | null
  createdAt?: string
  updatedAt?: string
}

export type ClientInput = Partial<Omit<Client, "id" | "createdAt" | "updatedAt">> & {
  name: string
}

/** `fresh`：在別的分頁新增客戶後回來按重新整理用，不拿快取。 */
export function listClients(q?: string, opts: { fresh?: boolean } = {}) {
  if (!q) return getDirectoryCached<{ clients: Client[] }>("/clients", opts)
  return apiFetch<{ clients: Client[] }>(`/clients?q=${encodeURIComponent(q)}`)
}
/** 存檔成功但值得提醒的事（0078 起同統編允許多個客戶名稱：回「統編與誰相同」）。 */
export interface ClientSaveWarning {
  code: "tax_id_shared"
  taxId: string
  clients: Array<{ id: string; name: string }>
}
export type ClientSaveResult = { client: Client; warnings?: ClientSaveWarning[] }
export function createClient(body: ClientInput) {
  return apiFetch<ClientSaveResult>("/clients", { method: "POST", body: JSON.stringify(body) })
}
export function updateClient(id: string, body: Partial<ClientInput>) {
  return apiFetch<ClientSaveResult>(`/clients/${id}`, { method: "PATCH", body: JSON.stringify(body) })
}
/** 存檔提示的中文（沒有提示回 null）。 */
export function clientSaveWarningText(res: Pick<ClientSaveResult, "warnings">): string | null {
  const shared = res.warnings?.find((w) => w.code === "tax_id_shared")
  if (!shared || shared.clients.length === 0) return null
  return `已儲存。統一編號 ${shared.taxId} 與「${shared.clients.map((c) => c.name).join("」「")}」相同，請確認是同一家公司的不同名稱。`
}
export function deleteClient(id: string) {
  return apiFetch<{ id: string }>(`/clients/${id}`, { method: "DELETE" })
}

/** 常見錯誤碼人性化——客戶名冊統編重複／檢查碼錯誤、分類已停用或不存在。 */
export function humanizeClientError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : fallback
  // 0078 之後同統編允許重複（只提示不擋）；還會看到這個錯誤＝資料庫尚未套用 0078
  if (msg.includes("tax_id_taken")) return "統一編號已被其他客戶使用（資料庫尚未更新為允許同統編多名稱）。"
  if (msg.includes("category_inactive")) return "這個分類已停用，請改選其他分類（或按旁邊的「管理分類」恢復）。"
  if (msg.includes("invalid_category")) return "找不到這個分類，可能已被刪除，請重新整理後再選。"
  return apiErrorMessage(err, fallback)
}

/* ============================================================ 我方主體 == */

/** 公司被引用的筆數（含已作廢、已軟刪的紀錄）；`total` 為 0＝從沒被用過，可以刪除。 */
export interface CompanyUsage {
  projects: number
  disbursements: number
  subcontractPayments: number
  /** 所屬公司是這間的員工數（2026-10-25；舊 API 沒有）。 */
  employees?: number
  total: number
}

export interface Company {
  id: string
  name: string
  taxId: string | null
  bankName: string | null
  bankAccount: string | null
  isDefault: boolean
  /** 停用＝新專案／新放款／新下包付款的下拉不再出現；舊紀錄照常顯示原公司名稱。預設公司不能停用。 */
  isActive: boolean
  /** 被專案／放款／下包期款引用的筆數；後端 GET／PUT 都會帶。 */
  usage: CompanyUsage
  note?: string | null
  createdAt?: string
  updatedAt?: string
}

export function listCompanies(opts: { fresh?: boolean } = {}) {
  return getDirectoryCached<{ companies: Company[] }>("/companies", opts)
}

/**
 * 整批 upsert：帶 id 更新、沒 id 新增，**不在陣列裡的不會被刪除**。可帶 `isActive` 停用／重新啟用；
 * 停用預設公司回 400 `default_company_inactive`。刪除一律走 `deleteCompany`（只准刪沒被用過的）。
 */
export function putCompanies(companies: Array<Partial<Company> & { name: string }>) {
  return apiFetch<{ companies: Company[] }>("/companies", {
    method: "PUT",
    body: JSON.stringify({ companies }),
  })
}

/**
 * 刪除一間公司：只有從沒被用過、也不是預設的才刪得掉。
 * 預設 409 `company_is_default`、被用過 409 `company_in_use`（`err.body.usage` 有明細）。
 */
export function deleteCompany(id: string) {
  return apiFetch<{ id: string }>(`/companies/${id}`, { method: "DELETE" })
}

export function humanizeCompanyError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : fallback
  if (msg.includes("multiple_defaults")) return "預設主體只能勾一筆。"
  if (msg.includes("duplicate_name")) return "名稱重複，請改一下再存。"
  if (msg.includes("name_taken")) return "名稱已被其他主體使用。"
  if (msg.includes("default_company_inactive")) return "預設公司不能停用，請先把預設改到其他公司。"
  if (msg.includes("company_is_default")) return "預設公司不能刪除，請先把預設改到其他公司。"
  if (msg.includes("company_in_use")) return "這間公司已被紀錄使用（含有員工指派在這家），無法刪除，可改為停用或先把員工改指派。"
  if (msg.includes("not_found")) return "找不到這間公司，可能已被刪除，請重新整理。"
  return apiErrorMessage(err, fallback)
}

/* ============================================================ 專案類型 == */

export type ProjectKind = "main" | "change" | "addition" | "advance"

export const PROJECT_KIND_LABELS: Record<ProjectKind, string> = {
  main: "主案",
  change: "變更設計",
  addition: "追加",
  advance: "代墊",
}
export const PROJECT_KIND_ORDER: ProjectKind[] = ["main", "change", "addition", "advance"]

/** 分期請款期別的 kind（區別於上面專案層級的 ProjectKind）。 */
export type BillingKind = "installment" | "guild_advance"
export const BILLING_KIND_LABELS: Record<BillingKind, string> = {
  installment: "一般分期",
  guild_advance: "技師公會代墊",
}

/** 協力技師單一科別的指派：可選既有 vendor，也可直接填自由文字名稱（比照
 * project_subcontracts 的 vendorId／vendorName 兩態並存）。 */
export interface EngineerAssignment {
  vendorId?: string | null
  name: string | null
}
/**
 * W8（2026-09-23）：科別不再寫死三個英文 key。engineers 的 key ＝租戶自訂的科別
 * 名稱（`project_settings.disciplines`，中文，預設 電機／空調／消防／汙水），與
 * 設計範圍用的科別同一份清單。舊資料的 electrical／hvac／fire 由 sql/0040 backfill
 * 成中文；`ENGINEER_DISCIPLINE_LABELS` 仍保留那三個英文 key 的中文對照，讓 backfill
 * 之前（或尚未套遷移的環境）讀到舊資料時不會顯示成原始英文。
 */
export type ProjectEngineers = Record<string, EngineerAssignment | null>

export const ENGINEER_DISCIPLINE_LABELS: Record<string, string> = {
  電機: "電機",
  空調: "空調",
  消防: "消防",
  汙水: "汙水",
  // 舊 key（sql/0040 backfill 前的專案）
  electrical: "電機",
  hvac: "空調",
  fire: "消防",
}

/** 科別的顯示名稱：認得的用對照表，租戶自訂的科別就是它自己。 */
export function disciplineLabel(discipline: string): string {
  return ENGINEER_DISCIPLINE_LABELS[discipline] ?? discipline
}

/**
 * 沒有租戶設定可用時的預設科別（與後端 serializeSettings 的預設值一致）。
 * ⚠️ 有 `project_settings.disciplines` 時一律用那份——這只是 fallback。
 */
export const ENGINEER_DISCIPLINES: string[] = ["電機", "空調", "消防", "汙水"]

/** 從專案設定取科別清單；沒設定／空陣列時退回 ENGINEER_DISCIPLINES。 */
export function engineerDisciplinesOf(disciplines: string[] | null | undefined): string[] {
  return disciplines && disciplines.length > 0 ? disciplines : ENGINEER_DISCIPLINES
}

export interface DesignScopeItem {
  discipline: string
  item: string | null
  amount: number | null
}

/* ------------------------------------------------- 建案（新欄位）與取號 -- */

export { PROJECT_NO_MAX, normalizeProjectNo } from "./project-no"

export interface CreateProjectExtBody {
  name: string
  code?: string | null
  /** 合約編號（自由輸入，≠ code 專案序號）；空字串／null＝清空。 */
  projectNo?: string | null
  fiscalYear?: number | null
  description?: string | null
  deptId?: string | null
  leadEmpId?: string | null
  shareMode?: ShareMode
  bonusPool?: number | null
  startsOn?: string | null
  endsOn?: string | null
  /** 開案日期（A5）。省略／null＝伺服器補租戶今天。 */
  openedOn?: string | null
  clientId?: string | null
  parentProjectId?: string | null
  kind?: ProjectKind
  siteAddress?: string | null
  siteAreaM2?: number | null
  designScope?: DesignScopeItem[]
  invoiceType?: InvoiceType | null
  paymentMethod?: PaymentMethod | null
  closingDay?: string | null
  paymentDay?: string | null
  otherExpenses?: number | null
  engineers?: ProjectEngineers
  /** 主合約金額簡寫；不可與 primaryContract 同時帶。 */
  contractAmount?: number
  /**
   * 訂單類型（2026-12-10）：省略＝contract（舊行為）。quotation＝金額記成報價單（不建主合約、付款階段不依 % 試算、
   * 不課印花稅）。
   */
  contractDocType?: "contract" | "quotation"
  /** 審迄還款（技師公會代墊）。 */
  guildRepaymentNote?: string | null
  primaryContract?: MainContractInput | null
  billings?: InstallmentInputExt[]
  initialSubcontracts?: InitialSubcontractInput[]
  /** 承接公司（名冊 → 公司主體，申請單左上角）。省略／null＝後端補租戶預設公司。 */
  companyId?: string | null
  /**
   * 本案各角色分潤趴數（2026-10-27）。只有老闆／platform_admin 可帶非 null；省略＝後端複製租戶的
   * 新專案起始值（有非 0 值才複製），null＝本案不設定。
   */
  sharePctByRole?: Partial<Record<ProjectMemberRole, number>> | null
}

export type InitialSubcontractInput = {
  kind?: SubcontractKind
  discipline?: string | null
  vendorId?: string | null
  vendorName?: string | null
  contact?: string | null
  item?: string | null
  amount: number
  billingBasis?: string | null
  orderType?: OrderType | null
  withholdingRate?: number | null
  withholdingThreshold?: number | null
  sortOrder?: number
  note?: string | null
  /** 第八輪：非登錄名稱與名冊廠商相近（vendor_name_similar）但確為不同公司的說明。 */
  confirmDistinctReason?: string
}

export interface MainContractInput {
  amount: number
  title?: string | null
  counterparty?: string | null
  signedOn?: string | null
  copies?: number
}

export type MainContract = Contract & { isPrimary: true }

export function upsertMainContract(projectId: string, body: MainContractInput, ack?: InvoicedAckBody) {
  return apiFetch<{ contract: MainContract }>(`/projects/${projectId}/main-contract`, {
    method: "PUT",
    body: JSON.stringify({ ...body, ...(ack ?? {}) }),
  })
}

/** 先用專案 detail 的 access 判斷，非財務使用者完全不發出合約請求。 */
export async function loadContractsForProjectAccess<T>(
  finance: boolean,
  loader: () => Promise<{ contracts: T[] }>,
): Promise<T[]> {
  if (!finance) return []
  return (await loader()).contracts
}

export function createProjectExt(body: CreateProjectExtBody) {
  return apiFetch<{ id: string; code: string | null }>("/projects", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

/**
 * 第八輪：建案遇 409 vendor_name_similar（協力廠商名稱與名冊廠商相近）→ 用 ask 問「確為不同公司」的說明，
 * 帶在該列 confirmDistinctReason 重送；取消／空白就把原錯誤丟出去。must_bind_vendor（名稱相同）仍是硬擋。
 */
export async function createProjectExtWithConfirm(body: CreateProjectExtBody, ask: (message: string) => string | null) {
  let rows = body.initialSubcontracts
  for (let attempt = 0; attempt <= (rows?.length ?? 0); attempt++) {
    try {
      return await createProjectExt(rows ? { ...body, initialSubcontracts: rows } : body)
    } catch (err) {
      const conflict = similarNameConflict(err)
      if (!conflict || conflict.index === null || !rows || !rows[conflict.index]) throw err
      const reason = ask(similarNamePrompt(conflict))?.trim()
      if (!reason) throw err
      const at = conflict.index
      rows = rows.map((r, i) => (i === at ? { ...r, confirmDistinctReason: reason } : r))
    }
  }
  return createProjectExt(rows ? { ...body, initialSubcontracts: rows } : body)
}

/** `GET /projects` 列表列——後端 serializeProject(finance:false) + 平面 clientName。 */
export interface ProjectListItem extends Project {
  /** 已被新階段取代並封存（舊 API 沒有）。 */
  locked?: boolean
  clientId?: string | null
  clientName?: string | null
  kind?: ProjectKind
  /** 母案（選填，2026-09-30 起）：變更／追加／代墊案掛的主案 id；沒有母案＝null。 */
  parentProjectId?: string | null
  /** 母案的專案編號（後台首頁「最近變更案」顯示「原案 …」）；沒有母案、母案列不見＝null；舊版 API 沒回＝缺席。 */
  parentCode?: string | null
  /** 承接公司：存的值（null＝沿用租戶預設公司）。 */
  companyId?: string | null
  /** 承接公司的有效名稱（company_id 為 null 時是租戶預設公司）；租戶沒有任何公司主體時為 null。 */
  companyName?: string | null
  /** 「專案申請單總表」欄位（只有帶 `view: "register"` 時才有；金額依權限遮罩）。 */
  register?: ProjectRegisterCells | null
}

/** B4：`sort`／`dir` 省略＝後端預設（created desc），行為與改動前相容。 */
export function listProjectsExt(opts?: {
  includeArchived?: boolean
  sort?: ProjectSort
  dir?: SortDir
  /** M14：歸屬年度（fiscal_year）；省略＝全部年度。 */
  year?: number | null
  /** 只回這些案型（後端 `?kind=main,change`，在 DB 端篩）；省略＝全部案型。補母案的下拉只要 `["main"]`。 */
  kinds?: ProjectKind[]
  /** "register"＝每案多帶總表欄位（後端 `?view=register`），回應另有 registerDisciplines。 */
  view?: "register"
}) {
  const q = new URLSearchParams()
  if (opts?.includeArchived) q.set("includeArchived", "1")
  if (opts?.sort) q.set("sort", opts.sort)
  if (opts?.dir) q.set("dir", opts.dir)
  if (opts?.year != null) q.set("year", String(opts.year))
  if (opts?.kinds && opts.kinds.length > 0) q.set("kind", opts.kinds.join(","))
  if (opts?.view) q.set("view", opts.view)
  const qs = q.toString()
  return apiFetch<{ projects: ProjectListItem[]; registerDisciplines?: string[] }>(`/projects${qs ? `?${qs}` : ""}`)
}

/* ------------------------------------------------------------ 專案明細 -- */

export interface ProjectAccess {
  /** 錢：金額試算、請款、副委託、合約。HR／會計／該案負責人（lead｜manager）／部門主管。 */
  finance: boolean
  /** 分潤：獎金池、成員趴數、實得金額、分潤異動史。**不含會計**（W4 業主決策 3）。 */
  bonus: boolean
  /** 分潤寫入權（2026-10-26 起只有老闆／platform_admin）；舊版後端沒有這個鍵。 */
  editBonus?: boolean
  /** 租戶是否已指定老闆。 */
  bossConfigured?: boolean
  /**
   * 看得到專案毛利／毛利率（老闆／platform_admin／授權 HR；2026-10-26）。false 時 money.profit／grossMarginPct
   * 是 null，畫面整欄不畫。舊版後端沒有這個鍵＝照舊顯示。
   */
  profit?: boolean
  /**
   * 每期款獎金分潤（2026-11-11）：看得到申請單付款階段的「獎金分潤／發獎金日」兩欄＝finance ∧ bonus ∧ profit。
   * 分潤資料另打 GET /projects/:id/billing-shares；舊版後端沒有這個鍵＝不顯示。
   */
  billingShares?: boolean
  /** 能改每期款獎金分潤（再加分潤寫入權：老闆／platform_admin）。 */
  editBillingShares?: boolean
  /** 能刪除專案（2026-11-12，DELETE /projects/:id）：只有老闆／platform_admin。舊版後端沒有這個鍵＝不顯示按鈕。 */
  deleteProject?: boolean
}

/** project-money.ts computeMoney() 的原始輸出——欄位與後端逐一對照過。 */
export interface ProjectMoney {
  amountUntaxed: number | null
  amountSource: "contract" | "quotation" | null
  vatRate: number
  taxAmount: number | null
  amountTotal: number | null
  billedTotal: number
  invoicedTotal: number
  receivedTotal: number
  /** 技師公會代墊款（代收代付）已請款／已收，不在上面合計與進度裡；舊版 API 沒有。 */
  advanceBilledTotal?: number
  advanceReceivedTotal?: number
  unreceived: number | null
  billingProgressPct: number | null
  receiptProgressPct: number | null
  /** 下包＋技師費合計（両者已加總；要拆開看 technicianTotal）。 */
  subcontractTotal: number
  technicianTotal: number
  otherExpenses: number
  profit: number | null
  grossMarginPct: number | null
}

/** 分期請款列（serializeBilling()：比 Installment 多開票／收款事件與 kind）。 */
export interface BillingExt extends Installment {
  kind: BillingKind
  invoiceNo: string | null
  invoicedOn: string | null
  receivedOn: string | null
  receivedAmount: number | null
  /** 發票／入帳狀態（I-14，兩件事分開；後端依號碼與日期算）；舊版 API 沒回＝缺席。 */
  invoiceStatus?: "not_required" | "pending" | "issued"
  depositStatus?: "pending" | "partial" | "received"
  /**
   * 三段狀態＋逾期。schedule API 目前**沒有**回這個欄位（只有 /projects/receivables 有），
   * 先留成 optional：哪天後端補上，BillingsCard 會直接優先用它、不再自己算
   * （見 computeReceivableState 註解）。
   */
  state?: ReceivableState
}

export interface BillingScheduleExt {
  contract: { total: number | null; base: number; changeOrders: number }
  installments: BillingExt[]
  /** 期程版本（樂觀鎖，2026-11-18）；舊版 API 沒回＝缺席。 */
  version?: string
  summary: {
    percentageTotal: number
    effectiveTotal: number
    unallocatedResidue: number
    /** 公會制估驗預付款合計，另計，不在 effectiveTotal 裡。 */
    guildAdvanceTotal: number
    billedTotal: number
    unbilledTotal: number
    invoicedTotal: number
    receivedTotal: number
    unreceivedTotal: number
  }
  /** 獎金是否已發過（project＝比例制、billingIds＝每期款，小寫 id）；null／缺席＝不確定。不含金額。 */
  bonusPaid?: { project: boolean; billingIds: string[] } | null
  /** 事件端點回字串（順序提醒）；PUT 期程可能回物件（某期分潤超過新的期別金額，2026-11-11）。 */
  warnings: BillingScheduleWarning[]
}

/** shares_exceed_amount：某期分潤超過新的期別金額；update_failed：這一期沒寫成（其他期照存），草稿要保留。 */
export type BillingScheduleWarning =
  | string
  | { billingId: string; code: "shares_exceed_amount" | "update_failed" | "row_gone" | (string & {}) }

export interface InstallmentInputExt extends InstallmentInput {
  kind?: BillingKind
}

export function getBillingSchedule(projectId: string) {
  return apiFetch<BillingScheduleExt>(`/projects/${projectId}/billings`)
}
/** 整批存（PUT /projects/:id/billings）：改一期的百分比會牽動尾差落點，逐筆存會出現假的中間狀態；型別多帶 kind。 */
/**
 * opts.expectedVersion：讀取時的期程版本（樂觀鎖；不符 → 409 conflict_retry）；opts.ack：確認已開票期別金額變動後重送。
 */
export function saveBillingSchedule(
  projectId: string,
  installments: InstallmentInputExt[],
  opts: { expectedVersion?: string; ack?: InvoicedAckBody } = {},
) {
  return apiFetch<BillingScheduleExt>(`/projects/${projectId}/billings`, {
    method: "PUT",
    body: JSON.stringify({ installments, ...(opts.expectedVersion ? { expectedVersion: opts.expectedVersion } : {}), ...(opts.ack ?? {}) }),
  })
}
export function billInstallmentExt(id: string, body: { billedOn?: string; billedAmount?: number | null } = {}, ack?: InvoicedAckBody) {
  return apiFetch<BillingScheduleExt>(`/billings/${id}/bill`, { method: "POST", body: JSON.stringify({ ...body, ...(ack ?? {}) }) })
}
export function unbillInstallmentExt(id: string, reason: string, ack?: InvoicedAckBody) {
  return apiFetch<BillingScheduleExt>(`/billings/${id}/unbill`, { method: "POST", body: JSON.stringify({ reason, ...(ack ?? {}) }) })
}
/** expectedVersion：登記時看到的期程版本（樂觀鎖，期程剛被改過 → 409 conflict_retry）。 */
export function invoiceBilling(id: string, body: { invoiceNo: string; invoicedOn?: string; expectedVersion?: string; expectedAmount?: number | null }) {
  return apiFetch<BillingScheduleExt>(`/billings/${id}/invoice`, { method: "POST", body: JSON.stringify(body) })
}
export function uninvoiceBilling(id: string, reason: string) {
  return apiFetch<BillingScheduleExt>(`/billings/${id}/uninvoice`, { method: "POST", body: JSON.stringify({ reason }) })
}
/** 修正開票（2026-11-18）：同一請求內撤銷舊登記並寫入新號碼／日期；理由必填，備註與稽核留新舊值。 */
export function reinvoiceBilling(id: string, body: { invoiceNo: string; invoicedOn: string; reason: string; expectedVersion?: string; expectedAmount?: number | null }) {
  return apiFetch<BillingScheduleExt>(`/billings/${id}/reinvoice`, { method: "POST", body: JSON.stringify(body) })
}
/**
 * 入帳。這期試算金額是空的（2026-12-11 起只有報價單也依 % 試算、舊資料未重算）時後端會先重算，
 * 會改到已開票期別 → 409 invoiced_amount_would_change，帶 ack（確認視窗）重送。
 */
export function receiveBilling(id: string, body: { receivedOn?: string; receivedAmount?: number | null } = {}, ack?: InvoicedAckBody) {
  return apiFetch<BillingScheduleExt>(`/billings/${id}/receive`, { method: "POST", body: JSON.stringify({ ...body, ...(ack ?? {}) }) })
}
export function unreceiveBilling(id: string, reason: string) {
  return apiFetch<BillingScheduleExt>(`/billings/${id}/unreceive`, { method: "POST", body: JSON.stringify({ reason }) })
}

/** 舊階段鎖定（409 project_replaced_locked）；後端 services/project-lock.ts。 */
export const PROJECT_REPLACED_LOCKED_TEXT =
  "此專案已被新階段取代並封存，合約金額、期款、成員與趴數、下包金額都已鎖定，請到新階段處理。已請款或已開票的期款仍可登錄入帳。"

/** 分期請款相關錯誤碼人性化（含 P3 開票／收款新增的碼）。 */
export const BILLING_ERRORS: Record<string, string> = {
  project_replaced_locked: PROJECT_REPLACED_LOCKED_TEXT,
  // 錯誤碼完全相同才算（lookupErrorCode），順序無關。會計看不到分潤，訊息不帶任何分潤內容。
  billing_has_bonus_shares: "此期已設定獎金分潤，請老闆先移除後再刪除或改成代墊款。",
  override_reason_required: "人工指定金額必須填理由。",
  unknown_billing: "有期別已不在本案期程裡（可能已被移除），請重新整理後再存。",
  duplicate_billing_id: "同一期別在期程裡出現兩次，請重新整理後再存。",
  billed_installment_not_removable: "已請款的期別不能移除。",
  invoiced_installment_not_removable: "已開發票的期別不能移除，請先撤銷開票。",
  invoiced_frozen: "已開發票的期別金額已凍結，不能改百分比／金額；要改請先撤銷開票或用「修正」換發票。",
  invoiced_amount_would_change: "這次修改會讓已開發票的期別金額變動（例如它在吸收尾差），請調整其他期別讓該期金額不變，或先撤銷該期開票。",
  advance_not_invoiceable: "技師公會代墊（代墊款）不開發票。",
  invoiced_change_reason_required: "確認已開票期別金額變動時必須填理由。",
  invoiced_amount_mismatch: "此期金額已變動，請重新整理確認後再開票。",
  received: "已入帳的期別金額已凍結，不能移除或改百分比／覆寫金額。",
  duplicate_installment_no: "期別編號重複。",
  installment_no_taken: "期別編號已存在。",
  stale_schedule: "付款階段在別處被更動（有期別已刪除），請重新整理後再排序。",
  reorder_unavailable: "付款階段排序需要先套用資料庫更新（docs/套用-2026-12-03-付款階段排序.sql），目前只能照原順序存檔。",
  amount_unknown: "算不出這期金額：本案還沒有合約金額（只有報價單時 % 不會換算成金額），或這期沒有 % 也沒有金額。請在「訂單」勾選合約書並填銷售金額（未稅），或在這期金額欄直接填金額（人工指定，要填理由）。",
  already_billed: "這期已經標記請款過了。",
  not_billed: "這期還沒標記請款，無法開票。",
  already_invoiced: "這期已經開過票了。",
  not_invoiced: "這期還沒開票。",
  already_received: "這期已經入帳過了。",
  not_received: "這期還沒入帳。",
  reason_required: "請填理由。",
}
/**
 * 依錯誤碼「完全相同」查表（2026-12-10）：以前是子字串比對、依序比，`not_received` 會被 `received` 吃掉
 * （撤銷一筆還沒入帳的期別卻顯示「已入帳已凍結」）、`invoiced_change_reason_required` 會被 `reason_required` 吃掉。
 * 先看 apiFetch 帶的 code／body.error，再看 message（`[status] code`）裡以非 [a-z0-9_] 切開的整個詞。
 */
export function lookupErrorCode(err: unknown, table: Readonly<Record<string, string>>, message?: string): string | null {
  const e = err as { code?: unknown; body?: { error?: unknown } | null } | null
  const direct = [e?.code, e?.body?.error]
  for (const c of direct) if (typeof c === "string" && Object.prototype.hasOwnProperty.call(table, c)) return table[c]!
  const msg = message ?? (err instanceof Error ? err.message : typeof err === "string" ? err : "")
  for (const token of msg.split(/[^a-z0-9_]+/)) {
    if (token && Object.prototype.hasOwnProperty.call(table, token)) return table[token]!
  }
  return null
}

/** 撤銷入帳前的提醒；獎金沒發過回 null。查不到（null）也要提醒，不能當成沒發。舊版 API 沒有這個欄位時不提醒。 */
export function bonusPaidWarning(schedule: Pick<BillingScheduleExt, "bonusPaid"> | null, billingId: string): string | null {
  const paid = schedule?.bonusPaid
  if (paid === undefined) return null
  if (paid === null) return "無法確認這個專案的獎金是否已發。如果已發，撤銷入帳不會自動追回。確定要繼續？"
  if (paid.billingIds.includes(billingId.toLowerCase())) return "這一期的獎金已發，撤銷入帳不會自動追回。確定要繼續？"
  return paid.project ? "這個專案的獎金已發，撤銷入帳不會自動追回。確定要繼續？" : null
}

export function humanizeBillingError(err: unknown, fallback: string): string {
  // conflict_retry 依 committed 分兩種：已存檔（勿重送）／沒存（請重新整理）。
  const conflict = conflictMessageOf(err)
  if (conflict) return conflict
  const amountChanged = (err as { code?: string; serverMessage?: string } | null)
  if (amountChanged?.code === "invoiced_amount_mismatch" && amountChanged.serverMessage) return amountChanged.serverMessage
  const msg = err instanceof Error ? err.message : fallback
  return lookupErrorCode(err, BILLING_ERRORS, msg) ?? apiErrorMessage(err, fallback)
}

/** firm＝事務所（2026-11-10，migration 0089）：記代扣率＋代扣日期；其他類型記發票號碼／日期。 */
export type SubcontractKind = "subcontract" | "technician" | "firm"
export type OrderType = "quotation" | "contract"

export interface SubcontractPayment {
  id?: string
  installmentNo: number
  percentage: number | null
  /** 系統試算金額（毛額，含尾差）；GET 回傳才有，PUT 不需要送。 */
  amount?: number
  residueApplied?: number
  overrideAmount?: number | null
  overrideReason?: string | null
  /** 有效毛額 = 已付凍結 ?? 覆寫 ?? 試算；唯讀。 */
  effectiveAmount?: number | null
  /** 代扣稅款；唯讀，依 withholdingRate／Threshold 試算。 */
  withheldAmount?: number
  /** 淨額 = 有效毛額 − 代扣；唯讀，付款時可參考此值填實付。 */
  netAmount?: number | null
  dueWhen?: string | null
  paidOn?: string | null
  paidAmount?: number | null
  payingCompanyId?: string | null
  receiptIssuerCompanyId?: string | null
  receiptRef?: string | null
  note?: string | null
  /** 放款專區連動：這期是由哪筆匯款單付的（唯讀，null＝舊路徑手動標記或尚未付）。 */
  disbursementId?: string | null
  disbursementNo?: string | null
  /**
   * 複委託驗收（API routes/subcontracts.ts 的 withAcceptance 掛上；唯讀）。
   * 未驗收＝null；驗收資料表還沒套遷移時三欄一併缺席，所以是 optional。
   */
  acceptedOn?: string | null
  acceptedByEmpId?: string | null
  acceptanceNote?: string | null
}

export interface SubcontractSummary {
  percentageTotal: number
  effectiveTotal: number
  withheldTotal: number
  unallocatedResidue: number
  paidTotal: number
  withheldPaidTotal: number
  /** 付款進度（毛額＝實付＋代扣）；沒有發包金額時比例為 null。舊版 API 沒回＝缺席。 */
  paidGross?: number
  remainingAmount?: number
  paidPercent?: number | null
  remainingPercent?: number | null
}

export interface Subcontract {
  id?: string
  kind: SubcontractKind
  discipline: string | null
  vendorId?: string | null
  vendorName: string | null
  /** 廠商在名冊改名、且還有期款沒付清時的現名（唯讀，只加註用，不送回）。 */
  vendorCurrentName?: string | null
  contact: string | null
  item: string | null
  /** 必填，後端 zod 不接受 null／undefined——空白就送 0。 */
  amount: number
  billingBasis: string | null
  orderType: OrderType | null
  contractId?: string | null
  withholdingRate: number
  withholdingThreshold: number
  /** 代扣日期（只有 firm 用）。GET 一律帶（0089 未套用＝null）；PUT 沒帶＝沿用。 */
  withholdingDate?: string | null
  /** 發票號碼（≤40）／發票日期（firm 以外用）。同上。 */
  invoiceNo?: string | null
  invoiceDate?: string | null
  sortOrder?: number
  /** 第八輪：既有列原本綁名冊廠商、這次改綁或解除綁定時的原因（一律要；只在 PUT 帶）。 */
  rebindReason?: string
  /** 第八輪：非登錄名稱與名冊廠商相近（vendor_name_similar）但確為不同公司的說明（只在 PUT 帶）。 */
  confirmDistinctReason?: string
  note: string | null
  createdAt?: string
  updatedAt?: string
  /** GET 就近帶出；PUT 這個端點本身不吃 payments，改期款要另打 payments 端點。 */
  payments?: SubcontractPayment[]
  summary?: SubcontractSummary
}

export interface SubcontractsListSummary {
  subcontractTotal: number
  technicianTotal: number
  total: number
  paidTotal: number
  withheldTotal: number
}
export interface SubcontractsResponse {
  subcontracts: Subcontract[]
  summary: SubcontractsListSummary
  /** firmInvoice=false：migration 0089 未套用（不開放事務所／代扣日期／發票）。舊 API 不帶。 */
  features?: { firmInvoice: boolean }
}

export function getProjectSubcontracts(projectId: string) {
  return apiFetch<SubcontractsResponse>(`/projects/${projectId}/subcontracts`)
}

/**
 * 整批存：帶 id 更新、沒 id 新增、沒出現的軟刪。
 * ⚠️ 有列被移除時 `deleteReason` 必填（後端 400 `delete_reason_required`）；
 * 該列若有已付款期別會 409 `paid`——UI 應先擋，或至少把錯誤講清楚。
 */
export function putProjectSubcontracts(
  projectId: string,
  body: { subcontracts: Subcontract[]; deleteReason?: string },
) {
  return apiFetch<SubcontractsResponse>(`/projects/${projectId}/subcontracts`, {
    method: "PUT",
    body: JSON.stringify(body),
  })
}

/**
 * ⚠️ 期款列**不可移除**（project_subcontract_payments 沒有軟刪欄位、DB 層
 * 擋硬刪）：payload 必須包含每一筆既有列，漏掉任一筆一律 409
 * `payment_not_removable`（已付的回 `paid`）；要「拿掉」一期就把百分比改 0。
 * 把已付期別改回未付（`paidOn` 清空）時 `reason` 必填。
 */
export function putSubcontractPayments(
  projectId: string,
  subcontractId: string,
  body: { payments: SubcontractPayment[]; reason?: string },
) {
  return apiFetch<{ subcontract: Subcontract }>(
    `/projects/${projectId}/subcontracts/${subcontractId}/payments`,
    { method: "PUT", body: JSON.stringify(body) },
  )
}

/**
 * 副委託整批 PUT 的互動重送：
 * - 400 rebind_reason_required（第八輪：既有列原本綁名冊廠商、改綁或解除綁定，一律要原因）→ 問改綁原因、帶在該列 rebindReason；
 * - 409 vendor_name_similar（第八輪：非登錄名稱與名冊廠商相近）→ 問「確為不同公司」的說明、帶在該列 confirmDistinctReason。
 * 使用者取消（空白）就把原錯誤丟出去。must_bind_vendor（名稱相同）仍是硬擋，不問。
 */
export async function putProjectSubcontractsWithRebind(
  projectId: string,
  body: { subcontracts: Subcontract[]; deleteReason?: string },
  ask: (message: string) => string | null,
) {
  let rows = body.subcontracts
  for (let attempt = 0; attempt <= rows.length * 2; attempt++) {
    try {
      return await putProjectSubcontracts(projectId, { ...body, subcontracts: rows })
    } catch (err) {
      const conflict = similarNameConflict(err)
      if (conflict) {
        if (conflict.index === null || !rows[conflict.index]) throw err
        const reason = ask(similarNamePrompt(conflict))?.trim()
        if (!reason) throw err
        const at = conflict.index
        rows = rows.map((r, i) => (i === at ? { ...r, confirmDistinctReason: reason } : r))
        continue
      }
      const errBody = (err as { body?: { error?: unknown; id?: unknown; message?: unknown } } | null)?.body
      if (errBody?.error !== "rebind_reason_required" || typeof errBody.id !== "string") throw err
      const prompt = typeof errBody.message === "string" && errBody.message.trim() ? errBody.message : SUBCONTRACT_ERRORS.rebind_reason_required
      const reason = ask(`${prompt}\n（會留存稽核紀錄）`)?.trim()
      if (!reason) throw err
      const id = errBody.id
      rows = rows.map((r) => (r.id === id ? { ...r, rebindReason: reason } : r))
    }
  }
  return putProjectSubcontracts(projectId, { ...body, subcontracts: rows })
}

/** 409 must_bind_vendor（名稱與名冊廠商相同）：後端帶了副委託名稱與撞到的名冊廠商名稱 → 「『X』與名冊廠商『Y』名稱相同，請在下拉選擇該廠商」。 */
export function mustBindVendorText(err: unknown): string | null {
  const body = (err as { body?: { error?: unknown; vendorName?: unknown; matchedVendorName?: unknown } } | null)?.body
  if (body?.error !== "must_bind_vendor") return null
  const x = typeof body.vendorName === "string" ? body.vendorName.trim() : ""
  const y = typeof body.matchedVendorName === "string" ? body.matchedVendorName.trim() : ""
  if (!x || !y) return null
  return `「${x}」與名冊廠商「${y}」名稱相同，請在下拉選擇該廠商。`
}

/** 400 invalid_subcontract_vendor_name（第七輪）：副委託名稱含不可見字元或西里爾／希臘字母；後端訊息帶名稱與原因，優先顯示。 */
export function invalidSubcontractVendorNameText(err: unknown): string {
  const server = (err as { serverMessage?: unknown } | null)?.serverMessage
  if (typeof server === "string" && server.trim()) return server
  return SUBCONTRACT_ERRORS.invalid_subcontract_vendor_name!
}

export const SUBCONTRACT_ERRORS: Record<string, string> = {
  must_bind_vendor: "此名稱與名冊廠商名稱相同，請在下拉選擇該廠商。",
  vendor_name_similar: "此名稱與名冊廠商相近；若是同一家請在下拉選擇該廠商，若是不同公司請填寫說明。",
  invalid_subcontract_vendor_name: "副委託廠商名稱含有不可見字元或西里爾／希臘字母，請改用中文或英文字母重新輸入。",
  rebind_reason_required: "副委託改綁另一家名冊廠商（或解除名冊綁定），請填寫原因。",
  rebind_requires_boss: "這筆副委託已綁定名冊廠商，解除或改綁（改變收款對象）只限老闆或平台管理員操作。",
  subcontract_delete_requires_boss: "這筆副委託已綁定名冊廠商，刪除只限老闆或平台管理員操作。",
  conflict_retry: "這筆副委託在你編輯期間被其他人改了綁定的名冊廠商，這次沒有儲存；請重新整理後再試。",
  invalid_vendor: "選到的廠商不存在或已刪除。",
  invalid_contract: "選到的合約不屬於本專案或已作廢。",
  invalid_company: "選到的公司主體不存在。",
  company_inactive: "選到的付款公司或收據抬頭已停用，請改選其他公司。",
  delete_reason_required: "移除下包／技師列必須填理由。",
  paid: "已有付款紀錄的期別不能移除或改百分比／覆寫金額。",
  payment_not_removable: "期款列不能移除；要拿掉這期請把百分比改成 0。",
  duplicate_installment_no: "期別編號重複。",
  installment_no_taken: "期別編號已存在。",
  override_reason_required: "人工指定金額必須填理由。",
  reason_required: "把已付款的期別改回未付，必須填理由。",
  amount_unknown: "算不出金額，無法標記已付。",
  migration_required: "資料庫尚未更新（副委託事務所／發票欄位），暫時不能選「事務所」，請聯絡管理員。",
  // 2026-11-12 刪除專案驗收：移除副委託與刪除專案的擋刪條件一致。
  accepted: "已有驗收紀錄的期別，所屬副委託不能移除（請先撤銷驗收）。",
  has_disbursement: "這筆副委託已有請款／放款單分攤，不能移除或更換廠商（請先作廢相關放款單）。",
  row_deleted: "這筆資料已被刪除，不能再寫入金額或日期，請重新整理。",
  project_deleted: "此專案已刪除，不能再新增或修改相關資料。",
}
export function humanizeSubcontractError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : fallback
  if (msg.includes("project_replaced_locked")) return PROJECT_REPLACED_LOCKED_TEXT
  // 中途發現某筆已被刪除（404）：後端訊息說明「前面 N 筆已儲存、其餘未儲存」，直接顯示。
  const server = (err as { serverMessage?: unknown } | null)?.serverMessage
  if (msg.includes("not_found") && typeof server === "string" && server.trim()) return server
  const bind = mustBindVendorText(err)
  if (bind) return bind
  const similar = similarNameErrorText(err)
  if (similar) return similar
  if (msg.includes("payment_requires_disbursement")) return "放款日不能在專案頁直接填寫。請先做驗收確認，再開放款單送簽核；放款後會自動帶回放款日與實付金額。"
  if (msg.includes("rebind_reason_required") && typeof server === "string" && server.trim()) return server
  // 2026-11-17 S2 擴大：權限與併發錯誤優先顯示後端說明（含「前面 N 筆已儲存」等細節）。
  if (
    (msg.includes("conflict_retry") || msg.includes("rebind_requires_boss") || msg.includes("subcontract_delete_requires_boss")) &&
    typeof server === "string" &&
    server.trim()
  ) return server
  if (msg.includes("invalid_subcontract_vendor_name")) return invalidSubcontractVendorNameText(err)
  for (const [code, text] of Object.entries(SUBCONTRACT_ERRORS)) {
    if (msg.includes(code)) return text
  }
  return apiErrorMessage(err, fallback)
}

/** `GET /projects/:id` 裡「project」段：serializeProject() + client。 */
export interface ProjectDetail extends Project {
  /** 被哪個新階段取代；locked＝同時已封存，後端會擋改金額（舊 API 沒有這兩欄）。 */
  replacedByProjectId?: string | null
  locked?: boolean
  clientId: string | null
  parentProjectId: string | null
  kind: ProjectKind
  /** 舊的預先取號空列（功能已移除，不再有新增途徑）；有值＝尚未真正立案，填了 name 就會清掉。 */
  reservedAt: string | null
  siteAddress: string | null
  siteAreaM2: number | null
  designScope: DesignScopeItem[]
  invoiceType: InvoiceType | null
  paymentMethod: PaymentMethod | null
  closingDay: string | null
  paymentDay: string | null
  otherExpenses: number | null
  engineers: ProjectEngineers
  client: Client | null
  /** 承接公司：存的值（null＝沿用租戶預設公司）。 */
  companyId?: string | null
  /** 承接公司的有效名稱（company_id 為 null 時是租戶預設公司）；申請單／列印頁左上角顯示這個。 */
  companyName?: string | null
  /**
   * 本案各角色分潤趴數（2026-10-27，專案申請單）。只給看得到分潤的人；null＝本案未設定
   * （或看不到），新增成員時退回租戶的新專案起始值（ProjectSettings.defaultSharePctByRole）。
   */
  sharePctByRole?: Partial<Record<ProjectMemberRole, number>> | null
  /**
   * 申請單付款階段「技師公會代墊」列的「審迄還款」（2026-10-28，migration 0077）：自由文字。
   * null＝沒填（或資料庫尚未套用 0077；舊後端沒有這個鍵）。
   */
  guildRepaymentNote?: string | null
}

/** 合約精簡版（年度總表／專案明細內嵌用），比完整 Contract 少幾欄。 */
export interface ContractLiteP3 {
  id: string | null
  docType: DocType
  ourRole: OurRole
  title: string | null
  amount: number | null
  isPrimary?: boolean
  signedOn: string | null
  createdAt: string
}
export interface LatestDocument {
  id: string | null
  docType: DocType
  title: string | null
  amount: number | null
  signedOn: string | null
}

/** `GET /projects/:id` 整包回應——access/money/billings/subcontracts/contracts
 * 是跟 project 平行的欄位，不是塞在 project 裡面。 */
export interface ProjectDetailResponse {
  project: ProjectDetail
  access: ProjectAccess
  money: ProjectMoney | null
  billings: BillingExt[]
  subcontracts: Subcontract[]
  contracts: ContractLiteP3[]
}

export function getProjectDetail(id: string) {
  return apiFetch<ProjectDetailResponse>(`/projects/${id}`)
}

/** 申請單資料——`/application`，project 段本身不含 client（另外平行給）。 */
export interface ApplicationData {
  code: string | null
  /** 建立日（租戶當地時區），'YYYY-MM-DD'。 */
  createdOn: string
  /** 建立日的民國寫法 'yyy.m.d'（≠ 抬頭「開案日期」，那個用 openedOn）。 */
  dateRoc: string | null
  /** 開案日期（A5，opened_on ?? 建立日），'YYYY-MM-DD'。申請單抬頭用這個。 */
  openedOn: string
  project: Omit<ProjectDetail, "client">
  client: Client | null
  latestDocument: LatestDocument | null
  designScope: DesignScopeItem[]
  engineers: ProjectEngineers
  billings: BillingExt[]
  subcontracts: Subcontract[]
  money: ProjectMoney | null
  settings: { vatRate: number; disciplines: string[] }
}

export function getProjectApplication(id: string) {
  return apiFetch<{ application: ApplicationData; access: ProjectAccess }>(`/projects/${id}/application`)
}

/* ── 申請單版本（2026-11-10，API routes/application-versions.ts，migration 0090） ── */

export type ApplicationVersionTrigger = "initial" | "contract_amount_changed" | "manual"

export interface ApplicationVersionMeta {
  id: string
  versionNo: number
  trigger: ApplicationVersionTrigger
  /** 合約金額（未稅）改前；manual／initial 為 null。 */
  amountBefore: number | null
  /** 合約金額（未稅）改後（manual／initial＝當時金額）。 */
  amountAfter: number | null
  note: string | null
  createdByEmpId: string | null
  createdByName: string | null
  createdAt: string
  /** 被下一版取代的時間；null＝目前版。 */
  supersededAt: string | null
}

export interface ApplicationVersionList {
  /** false＝migration 0090 未套用（前端隱藏版本 UI）。 */
  available: boolean
  /** 目前版號（最新那一版）；還沒有任何版本＝null。 */
  currentVersionNo: number | null
  /** 版號新→舊，不含 snapshot。 */
  versions: ApplicationVersionMeta[]
}

export function listApplicationVersions(projectId: string) {
  return apiFetch<ApplicationVersionList>(`/projects/${projectId}/application-versions`)
}

export function getApplicationVersion(projectId: string, versionNo: number) {
  return apiFetch<{ version: ApplicationVersionMeta & { snapshot: ApplicationData }; access: { finance: boolean; profit: boolean } }>(
    `/projects/${projectId}/application-versions/${versionNo}`,
  )
}

export function createApplicationVersion(projectId: string, note: string | null) {
  return apiFetch<{ version: { id: string; versionNo: number } }>(`/projects/${projectId}/application-versions`, {
    method: "POST",
    body: JSON.stringify({ note }),
  })
}

/* ── 每期款獎金分潤（2026-11-11，API routes/billing-shares.ts，migration 0091） ── */

export interface BillingShare {
  id: string
  employeeId: string
  employeeName: string | null
  amount: number
  note: string | null
}

export interface BillingShareSet {
  billingId: string
  /** 'installment'｜'guild_advance'（代墊款不可設分潤）。舊版 API 沒有這欄。 */
  kind?: string
  /** 該期有效金額（後端口徑）；分潤合計不可超過。 */
  billingAmount: number | null
  bonusPaidOn: string | null
  /** 2026-11-19 本期獎金（手填，可 0）；null＝未填（分潤上限改用該期金額）。舊版 API 沒有這欄。 */
  bonusAmount?: number | null
  /** 2026-11-19 算法說明（例「30萬＋20萬×10%」）。 */
  formulaNote?: string | null
  shares: BillingShare[]
  total: number
  /** 分潤合計超過上限（本期獎金；未填時為該期金額）：該格紅底＋提示。舊版 API 沒有這欄。 */
  overLimit?: boolean
  /** 2026-11-19 已隨季獎金批次發放 → 鎖定（只能改算法說明）。 */
  paid?: boolean
  paidAmount?: number
}

/** 2026-11-19 申請單付款階段下方的專案獎金總覽（API services/billing-bonus.ts billingOverviewOf）。 */
export interface BillingBonusOverview {
  /** 合約金額（未稅）；沒有合約 null。 */
  contractTotal: number | null
  capPct: number | null
  /** 獎金上限＝合約（未稅）× 上限比例。 */
  cap: number | null
  paidBilling: number
  paidQuarterly: number
  paidTotal: number
  /** 已發占合約 %。 */
  paidPct: number | null
  setUnpaid: number
  /** 可發餘額＝上限 − 已發 − 已設定未發。 */
  available: number | null
  /** 同案同時有季獎金比例制與每期分潤。 */
  dualSource: boolean
}

export interface BillingSharesState {
  /** false＝migration 0091 未套用（前端不顯示兩欄）。 */
  available: boolean
  canEdit: boolean
  /** 同一案也有季獎金分潤設定（成員趴數／固定金額）：顯示「不要重複發放」提醒。 */
  quarterlyShares: boolean
  /** 2026-11-19 migration 0119 已套用（本期獎金／算法說明／上限可用）。舊版 API 沒有這欄＝false。 */
  quarterReady?: boolean
  overview?: BillingBonusOverview | null
  billings: BillingShareSet[]
}

export interface BillingShareSetInput {
  billingId: string
  bonusPaidOn: string | null
  shares: Array<{ employeeId: string; amount: number; note?: string | null }>
  /** 不帶＝沿用已存的；null＝清掉。 */
  bonusAmount?: number | null
  formulaNote?: string | null
}

export function getBillingShares(projectId: string) {
  return apiFetch<BillingSharesState>(`/projects/${projectId}/billing-shares`)
}

/** extra.capPct：專案獎金上限比例（%）；不帶＝不改，null＝清掉。 */
export function putBillingShares(projectId: string, billings: BillingShareSetInput[], extra: { capPct?: number | null } = {}) {
  return apiFetch<BillingSharesState>(`/projects/${projectId}/billing-shares`, {
    method: "PUT",
    body: JSON.stringify({ billings, ...(extra.capPct !== undefined ? { capPct: extra.capPct } : {}) }),
  })
}

export interface UpdateProjectExtBody {
  name?: string
  /** 合約編號（自由輸入，≠ code 專案序號）；空字串／null＝清空。 */
  projectNo?: string | null
  fiscalYear?: number | null
  description?: string | null
  status?: ProjectStatus
  statusReason?: string
  statusEffectiveOn?: string | null
  archived?: boolean
  startsOn?: string | null
  endsOn?: string | null
  /** 開案日期（A5）。省略＝不動；帶 null 會清空。 */
  openedOn?: string | null
  deptId?: string | null
  leadEmpId?: string | null
  shareMode?: ShareMode
  bonusPool?: number | null
  clientId?: string | null
  parentProjectId?: string | null
  kind?: ProjectKind
  siteAddress?: string | null
  siteAreaM2?: number | null
  designScope?: DesignScopeItem[]
  invoiceType?: InvoiceType | null
  paymentMethod?: PaymentMethod | null
  closingDay?: string | null
  paymentDay?: string | null
  otherExpenses?: number | null
  engineers?: ProjectEngineers
  /** 承接公司。帶 null＝改回沿用租戶預設公司；省略＝不動。 */
  companyId?: string | null
  /** 本案各角色分潤趴數。只有老闆／platform_admin 可改（真的有變才算）；null＝本案不設定。 */
  sharePctByRole?: Partial<Record<ProjectMemberRole, number>> | null
  /** 審迄還款（自由文字 ≤200 字；null／空字串＝清空）。0077 未套時後端回 409 migration_required。 */
  guildRepaymentNote?: string | null
}

/** 編輯專案（含 P3 新欄位）。code 不在參數裡（一般 PATCH 帶 code 回 409 code_immutable）；改序號走 updateProjectCode。 */
export function updateProjectFields(id: string, body: UpdateProjectExtBody) {
  return apiFetch<{ id: string }>(`/projects/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  })
}

/** 手動調整專案序號上限（與後端 MANUAL_CODE_MAX 一致）。 */
export const PROJECT_CODE_MAX = 40

/**
 * 手動調整專案序號（2026-11-12，PATCH /projects/:id/code）。權限同專案基本資料編輯（access.finance）。
 * 後端會去頭尾空白；同租戶重複（大小寫不敏感）回 409 project_no_taken。
 */
export function updateProjectCode(id: string, code: string) {
  return apiFetch<{ id: string; code: string }>(`/projects/${id}/code`, {
    method: "PATCH",
    body: JSON.stringify({ code }),
  })
}

/** 改序號的錯誤碼人性化。 */
export function humanizeProjectCodeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "")
  if (msg.includes("project_no_taken")) return "此序號已被其他專案使用"
  if (msg.includes("project_no_required")) return "序號不可空白"
  if (msg.includes("project_no_too_long")) return `序號最多 ${PROJECT_CODE_MAX} 字`
  if (msg.includes("project_no_invalid")) return "序號不可包含換行等特殊字元"
  if (msg.includes("forbidden")) return "您沒有修改此專案序號的權限"
  return apiErrorMessage(err, "序號儲存失敗")
}

/** 刪除專案的擋刪原因（409 project_has_data 的 blockers）。 */
export interface ProjectDeleteBlocker {
  key: string
  label: string
  count: number
}

/**
 * 刪除打錯（key 錯）的專案（2026-11-12，DELETE /projects/:id，軟刪除）。只有老闆／platform_admin；
 * confirmCode 須等於該專案序號（沒有序號的案用專案名稱）。有實際資料 → 409 project_has_data（err.body.blockers）。
 */
export interface ProjectDeleteResult {
  id: string
  code: string | null
  deleted: true
  /** 被本案（換案複製的新案）取代而封存的原案，已解除「被取代」標記（舊版後端沒有這個鍵）。 */
  restored?: Array<{
    id: string
    code: string | null
    mode: "restored" | "unmarked" | "repointed"
    archived: boolean
    toId?: string | null
    toCode?: string | null
  }>
  /** 只有序號前綴吻合、無法確認的原案（後端沒有更動，請手動檢查）。 */
  unverified?: Array<{ id: string; code: string | null }>
  /** 還原原案的說明，畫面直接顯示；沒有還原時為 null。 */
  restoredMessage?: string | null
  /** 無法確認的原案提醒（黃色警示，與成功訊息分開）；沒有時為 null。 */
  unverifiedMessage?: string | null
}

export function deleteProject(id: string, confirmCode: string) {
  return apiFetch<ProjectDeleteResult>(`/projects/${id}`, {
    method: "DELETE",
    body: JSON.stringify({ confirmCode }),
  })
}

/** 刪除專案的錯誤人性化；409 時回後端組好的說明（含每項原因與「改用封存」建議）。 */
export function humanizeProjectDeleteError(err: unknown): { message: string; blockers: ProjectDeleteBlocker[] } {
  const body = (err as { body?: unknown } | null)?.body as { error?: unknown; message?: unknown; blockers?: unknown } | undefined
  const code = typeof body?.error === "string" ? body.error : err instanceof Error ? err.message : ""
  const blockers = Array.isArray(body?.blockers) ? (body!.blockers as ProjectDeleteBlocker[]) : []
  if (code === "project_has_data") {
    // 有 blockers 時畫面另列清單，這裡只放總結句（後端 message 已含同一份清單，兩個都顯示會重複）。
    if (blockers.length > 0) return { message: "此專案已有實際資料，不能刪除；若只是不再使用，請改用「封存」。原因：", blockers }
    return {
      message: typeof body?.message === "string" ? body.message : "此專案已有實際資料，不能刪除。若只是不再使用，請改用「封存」。",
      blockers,
    }
  }
  if (code === "project_delete_forbidden" || code === "forbidden") return { message: "只有老闆或平台管理員可以刪除專案", blockers }
  if (code === "confirm_mismatch") return { message: "輸入的序號與此專案不符", blockers }
  if (code === "not_found") return { message: "找不到此專案（可能已被刪除）", blockers }
  if (code === "conflict_retry") return { message: "資料正在被其他操作修改，請重新整理後再試", blockers }
  // 其他：優先用後端附的中文說明（serverMessage／body.message），不要把英文錯誤碼丟給使用者。
  const server = (err as { serverMessage?: unknown } | null)?.serverMessage
  if (typeof server === "string" && server.trim()) return { message: server, blockers }
  if (typeof body?.message === "string" && body.message.trim()) return { message: body.message, blockers }
  return { message: "刪除失敗，請稍後再試", blockers }
}

/** I-2：已有入帳且設過分潤的案，不能直接改分潤（後端 409 share_change_requires_new_stage）。 */
export const SHARE_LOCKED_HINT = "本案已有入帳，直接加人或改分潤會追溯到之前的入帳。請到「變更歷程」複製新階段，在新階段設定新的分潤；本階段已入帳的部分照原分潤結算。"

/** 分潤改版 #6：只有老闆可以改分潤的錯誤碼（I-2 加「須複製新階段」）。 */
export function humanizeBonusEditError(msg: string): string {
  if (msg.includes("boss_not_configured")) return "尚未指定老闆。分潤比例僅老闆可修改，請先到「公司設定 → 簽核」指定老闆。"
  if (msg.includes("bonus_edit_boss_only")) return "分潤比例僅老闆可修改。"
  if (msg.includes("share_change_requires_new_stage")) return SHARE_LOCKED_HINT
  if (msg.includes("reason_required")) return "本案已有核准或發放過的獎金紀錄，請填寫變更原因。"
  if (msg.includes("bonus_rate_required")) return "此專案原為指定金額，請先填寫獎金比例再儲存。"
  if (msg.includes("share_mode_fixed_amount_retired")) return "「指定金額」分潤模式已停用，請改用獎金比例 × 各成員％。"
  if (msg.includes("share_pct_exceeds_100")) return "分潤比例合計不可超過 100%。"
  if (msg.includes("duplicate_employee")) return "同一位員工只能出現一次。"
  if (msg.includes("invalid_member")) return "成員資料已變動，請重新整理頁面後再試。"
  return friendlyMessageText(msg, "儲存失敗")
}

/** 建案後補建報價單／審迄還款失敗（2026-12-10）：專案已自動撤銷就請重試；撤銷不成功要告知序號去處理。 */
function projectFollowupFailedText(err: unknown): string {
  const body = (err as { body?: { compensated?: boolean; code?: string | null; step?: string | null } } | null)?.body;
  // 後端回哪一步失敗（project-creation.ts ProjectFollowupError.step）：只講實際沒存成的那一項。
  const what = body?.step === "quotation" ? "報價單" : body?.step === "guild_repayment_note" ? "審迄還款" : "報價單／審迄還款";
  const fix = body?.step === "quotation" ? "補勾「報價單」並填銷售金額（審迄還款排在報價單之後，有填的話也要補填）" : body?.step === "guild_repayment_note" ? "補填審迄還款" : "補勾「報價單」與審迄還款";
  if (body && body.compensated === false) {
    return `專案已建立${body.code ? `（${body.code}）` : ""}，但${what}沒存成，且系統無法自動撤銷：請到該專案的申請單${fix}，或刪除該專案後重建。`;
  }
  return `建立失敗：${what}沒存成，系統已撤銷這次建立的專案，請再按一次「建立專案並開啟明細」。`;
}

/** 建立／編輯專案共用的錯誤碼人性化（P3 案型與客戶）。 */
export function humanizeProjectExtError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : fallback
  // 母案是選填（業主 2026-09-30 會議），後端不再回 parent_required；有帶母案才驗 invalid_parent。
  if (msg.includes("invalid_parent")) return "母案不合法：必須是同租戶的主案、不能是自己；主案本身也不能再掛母案。"
  if (msg.includes("has_child_projects")) return "這個主案底下還有追加／變更／代墊案，不能改成其他案型。請先把那些案的母案移走或清空。"
  if (msg.includes("must_bind_vendor")) return mustBindVendorText(err) ?? "協力廠商名稱與名冊廠商名稱相同，請在下拉選擇該廠商。"
  if (msg.includes("vendor_name_similar")) return similarNameErrorText(err) ?? "協力廠商名稱與名冊廠商相近；若是同一家請在下拉選擇該廠商，若是不同公司請填寫說明。"
  if (msg.includes("invalid_subcontract_vendor_name")) return invalidSubcontractVendorNameText(err)
  if (msg.includes("invalid_client")) return "選到的客戶不存在或已刪除。"
  if (msg.includes("invalid_company")) return "選到的承接公司不存在或不屬於本租戶，請重新選擇。"
  if (msg.includes("company_inactive")) return "選到的承接公司已停用，請改選其他公司。"
  if (msg.includes("code_immutable")) return "專案序號不可變更。"
  if (msg.includes("unknown_discipline")) return "協力技師的科別不在專案設定的科別清單裡。請先到「專案設定 → 科別」新增。"
  if (msg.includes("forbidden_bonus")) return "分潤（獎金池／成員趴數）不在您的權限範圍內。"
  if (msg.includes("bonus_edit_boss_only") || msg.includes("boss_not_configured")) return humanizeBonusEditError(msg)
  if (msg.includes("billing_percentage_total_exceeded")) return "一般期款百分比合計不可超過 100%。"
  if (msg.includes("negative_installment_amount")) return "期款設定會使末期金額小於 0，請降低前期百分比或指定金額。"
  if (msg.includes("invalid_billing_total")) return "期款有效金額合計與合約金額不一致。"
  if (msg.includes("project_followup_failed")) return projectFollowupFailedText(err)
  if (msg.includes("contract_amount_required")) return "訂單選了合約書，請填銷售金額（未稅）；還沒有金額請改選報價單。"
  if (msg.includes("migration_required")) return "這個欄位需要先套用資料庫遷移才能儲存（各角色預設趴數 0050、本案各角色分潤趴數 0075、審迄還款 0077）。"
  return apiErrorMessage(err, fallback)
}

/** 輕量 P3 租戶設定（`/project-settings` 的子集，供科別建議、稅率顯示）。 */
export interface P3SettingsLite {
  vatRate: number
  disciplines: string[]
}
export function getP3SettingsLite() {
  return getDirectoryCached<{ settings: P3SettingsLite & Record<string, unknown> }>("/project-settings")
}

/* -------------------------------------------------------------- 專案列表匯出 -- */

/**
 * 專案列表「下載 Excel」：與原「專案申請單總表」Excel 一模一樣（後端 layout=register：
 * 無請款進度%／收款進度%／狀態／期數、I:N 隱藏）。`year` 省略＝後端依租戶時區取今年。
 */
export function downloadProjectRegisterXlsx(params: { year?: number | null; includeArchived?: boolean; companyId?: string | null; companyName?: string | null }) {
  const q = new URLSearchParams()
  if (params.year != null) q.set("year", String(params.year))
  if (params.includeArchived) q.set("includeArchived", "1")
  q.set("format", "xlsx")
  q.set("layout", "register")
  if (params.companyId) q.set("companyId", params.companyId)
  const label = params.year != null ? `民國${params.year >= 1911 ? params.year - 1911 : params.year}` : "今年度"
  return apiDownload(`/projects/annual?${q.toString()}`, `專案申請單總表_${label}${params.companyName ? `_${params.companyName}` : ""}.xlsx`)
}

/* -------------------------------------------------------------- 未收款 -- */

/** B5：請款三段狀態＋逾期。已入帳 > 逾期 > 已開票未入帳 > 已請款未開票 > 未請款。 */
export type ReceivableState = "unbilled" | "billed" | "invoiced" | "overdue" | "received"

export const RECEIVABLE_STATE_LABELS: Record<ReceivableState, string> = {
  unbilled: "未請款",
  billed: "已請款未開票",
  invoiced: "已開票未入帳",
  overdue: "逾期",
  received: "已入帳",
}

/**
 * B5 狀態 badge 顏色：billed 琥珀／invoiced 橘／overdue 紅／received 綠。
 * `/admin/projects/receivables` 與專案詳情頁 BillingsCard 共用同一套，兩處看起來要是同一件事。
 */
export const RECEIVABLE_STATE_BADGE_CLASS: Record<ReceivableState, string> = {
  unbilled: "bg-gray-100 text-gray-500",
  billed: "bg-amber-50 text-amber-700",
  invoiced: "bg-orange-50 text-orange-700",
  overdue: "bg-red-50 text-red-700",
  received: "bg-green-50 text-green-700",
}

/** I-5：請款走到哪一步（不看逾期）。逾期另外標，兩件事分開顯示。 */
export type ReceivableStage = Exclude<ReceivableState, "overdue">

type ReceivableBadgeInput = {
  state: ReceivableState
  stage?: ReceivableStage
  billedOn?: string | null
  invoicedOn?: string | null
  invoiceNo?: string | null
  overdueDays?: number | null
}

/** API 有回 stage 就用；舊版 API 或前端自算時由開票／請款日推（有發票號碼也算已開票，同後端 receivableStage）。 */
export function receivableStageOf(r: ReceivableBadgeInput): ReceivableStage {
  if (r.stage) return r.stage
  if (r.state !== "overdue" && r.state !== "unbilled" && r.state !== "billed") return r.state
  if (r.invoicedOn || r.invoiceNo) return "invoiced"
  return r.billedOn ? "billed" : "unbilled"
}

/** 狀態標籤：第一個是請款進度（例如「已開票未入帳」），逾期再多一個紅色「逾期 N 天」。 */
export function receivableBadges(r: ReceivableBadgeInput): Array<{ key: ReceivableState; label: string; className: string }> {
  const stage = receivableStageOf(r)
  const out: Array<{ key: ReceivableState; label: string; className: string }> = [
    { key: stage, label: RECEIVABLE_STATE_LABELS[stage], className: RECEIVABLE_STATE_BADGE_CLASS[stage] },
  ]
  if (r.state === "overdue") {
    out.push({ key: "overdue", label: r.overdueDays ? `逾期 ${r.overdueDays} 天` : "逾期", className: RECEIVABLE_STATE_BADGE_CLASS.overdue })
  }
  return out
}

/** I-6：催款清單排序。 */
export type ReceivableSort = "unreceived_pct" | "time" | "name" | "date"
export const RECEIVABLE_SORT_LABELS: Record<ReceivableSort, string> = {
  time: "拖欠時間",
  unreceived_pct: "未收比例",
  name: "專案名稱",
  date: "開案日期",
}
/** 選了排序欄位先用的方向（與後端 DEFAULT_RECEIVABLE_DIR 相同）。 */
export const RECEIVABLE_SORT_DEFAULT_DIR: Record<ReceivableSort, "asc" | "desc"> = { unreceived_pct: "desc", time: "desc", name: "asc", date: "desc" }

export interface ReceivableRow {
  projectId: string
  code: string | null
  /** 合約編號（自由輸入，≠ code 專案序號）；舊版 API 沒回＝缺席。 */
  projectNo?: string | null
  projectName: string
  clientName: string | null
  billingId: string
  installmentNo: number
  kind: BillingKind
  milestone: string | null
  /** 預計收款日（付款階段的「預計日」）；只供顯示。舊版 API 沒回＝缺席。 */
  plannedOn?: string | null
  percentage: number | null
  amount: number | null
  billedOn: string | null
  invoiceNo: string | null
  invoicedOn: string | null
  receivedOn: string | null
  receivedAmount: number | null
  unreceived: number | null
  overdueDays: number | null
  /** B5：後端已依租戶的逾期基準算好。 */
  state: ReceivableState
  /** I-5：請款進度（不看逾期）；舊版 API 沒回＝缺席，用 receivableStageOf 推。 */
  stage?: ReceivableStage
  /** 該筆所屬專案整體的未收比例，用於解讀為何排序在前面。 */
  projectUnreceivedPct: number | null
  projectCode: string | null
  /** 該案已封存但仍有未收（C2 複製封存原案後，未收期別照追）；列上打灰標。 */
  archived?: boolean
  /** 歸屬年度。 */
  fiscalYear?: number | null
  /** 開案日期（沒填退回建立日）。 */
  projectOpenedOn?: string | null
  /** 還沒建付款階段的案（只有 includeNoBillings 才會有）：billingId 是空字串、整案一列。 */
  noBillings?: boolean
}

export interface ReceivablesResponse {
  today: string
  status: "open" | "all"
  /** B5：本次套用的 state 篩選，'all' = 沒篩。 */
  state: ReceivableState | "all"
  /** B5：本次逾期天數用的基準，讀自 tenants.features.receivable.overdueBasis（沒設＝'billed'）。 */
  basis: "billed" | "invoiced"
  /** "mine" = 非 HR 只看得到自己 finance 權限內的專案；HR 一律 "all"。 */
  scope: "all" | "mine"
  receivables: ReceivableRow[]
  summary: { count: number; unreceivedTotal: number; overdueCount: number }
  /** I-6：可選的歸屬年度（新到舊，不受年度篩選影響）。 */
  years?: number[]
}

export function getReceivables(status: "open" | "all" = "open", state: ReceivableState | "all" = "all", companyId?: string | null, opts: { sort?: ReceivableSort; dir?: "asc" | "desc"; year?: number | null; includeNoBillings?: boolean } = {}) {
  const q = new URLSearchParams({ status })
  if (state !== "all") q.set("state", state)
  if (companyId) q.set("companyId", companyId)
  if (opts.sort) q.set("sort", opts.sort)
  if (opts.dir) q.set("dir", opts.dir)
  if (opts.year) q.set("year", String(opts.year))
  if (opts.includeNoBillings) q.set("includeNoBillings", "1")
  // 沒建付款階段的案 billingId 是 null → 轉空字串，畫面只拿它當 key（見 noBillings）。
  return apiFetch<ReceivablesResponse>(`/projects/receivables?${q.toString()}`).then((res) => ({
    ...res,
    receivables: (res.receivables ?? []).map((r) => (r.billingId === null ? { ...r, billingId: "" } : r)),
  }))
}

/**
 * 今天（台北日界）。給 computeReceivableState 用；不可用 UTC 切片，否則台北 00:00–08:00
 * 會少算一天，把已經逾期一天的東西畫成沒逾期的顏色。
 */
export const localTodayKey = (): string => todayKey(TAIPEI_TZ)

/**
 * 入帳金額一律填**未稅**（2026-10-11）：專案收入、年度總表、集團總覽都以未稅計；有人把銀行入帳的含稅金額填進來，
 * 收入就會多算 5%（集團總覽的資料品質提醒會抓「實收大於應收（未稅）」）。所以輸入框的標籤、placeholder 與說明
 * 都明寫「未稅」。留空＝後端依該期應收（未稅）金額入帳（POST /billings/:id/receive）。
 */
export const RECEIVED_AMOUNT_LABEL = "入帳金額（未稅）"
export const RECEIVED_AMOUNT_HINT = "請填未稅金額，不要填含稅的銀行入帳金額；留空＝依應收未稅金額入帳。"

/** 入帳金額輸入框的 placeholder：「未稅 12,000」（帶該期應收未稅金額）；金額未知只寫「未稅金額」。 */
export function receivedAmountPlaceholder(effectiveAmount: number | null | undefined): string {
  // 固定 en-US 千分位（同 ess-format 的 fmtMoney）：不吃執行環境的語系，畫面與測試都穩定。
  return effectiveAmount == null ? "未稅金額" : `未稅 ${effectiveAmount.toLocaleString("en-US")}`
}

/**
 * 「已收足」——前端版，規則同後端 `services/project-money.isFullyReceived`：
 * `/billings/:id/receive` 支援部分入帳，有入帳日不等於收完。實收 ≥ 有效金額才算收足；
 * 有效金額未知（沒合約也沒報價單、算不出該期金額）時有入帳日就當收足——本來就無從標欠多少。
 */
export function isFullyReceived(input: { receivedOn: string | null; receivedAmount: number | null; effectiveAmount: number | null }): boolean {
  if (!input.receivedOn) return false
  if (input.effectiveAmount === null) return true
  return (input.receivedAmount ?? 0) >= input.effectiveAmount
}

/**
 * BillingsCard（專案詳情頁的請款卡）用的**退路**：那支 schedule API 目前沒有 basis／state
 * 欄位，這裡在前端算一份。**API 若有回 `state` 就優先用 API 的**（後端已依租戶的逾期
 * 基準與收足規則算好，兩處算出不同結論時以後端為準），這支只在沒有 `state` 時用。
 *
 * 規則對齊後端 `services/project-money.overdueDays`／`receivableState`：
 *   • `basis` 預設 'billed'（目前系統唯一的預設；逾期基準設定 UI 還沒做，見 B5 交付說明），
 *     可傳 'invoiced' 改從開票日起算。之後詳情頁要吃租戶自訂基準，呼叫端傳進來即可。
 *   • basis='billed' 但沒有請款日時退回開票日（先開票才補請款、或請款撤銷但開票沒撤——
 *     同後端 c6bef9c 的修正），不能讓已經跑出去的錢從逾期消失。
 *   • 部分入帳（有入帳日但實收 < 有效金額）不算 received，維持 billed／invoiced／overdue
 *     的判斷，逾期起算日不變；`receivedAmount`／`effectiveAmount` 沒帶時相容舊呼叫
 *     （有入帳日即 received）。
 * `today` 請傳 `localTodayKey()`（台北日界，見上方註解）。
 */
export function computeReceivableState(input: {
  billedOn: string | null
  invoicedOn: string | null
  receivedOn: string | null
  today: string
  /** 逾期起算基準；省略＝'billed'。 */
  basis?: "billed" | "invoiced"
  /** 實收與該期有效金額（未稅）；兩者都帶才會套「部分入帳不算已收」的規則。 */
  receivedAmount?: number | null
  effectiveAmount?: number | null
}): ReceivableState {
  const fullyReceived =
    input.receivedAmount === undefined || input.effectiveAmount === undefined
      ? !!input.receivedOn
      : isFullyReceived({ receivedOn: input.receivedOn, receivedAmount: input.receivedAmount, effectiveAmount: input.effectiveAmount })
  if (fullyReceived) return "received"
  const basis = input.basis ?? "billed"
  const startOn = basis === "billed" ? (input.billedOn ?? input.invoicedOn) : input.invoicedOn
  const overdue = !!startOn && daysBetween(startOn, input.today) > 0
  if (overdue) return "overdue"
  if (input.invoicedOn) return "invoiced"
  if (input.billedOn) return "billed"
  return "unbilled"
}

function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number)
  const [by, bm, bd] = b.split("-").map(Number)
  const days = Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000)
  return days < 0 ? 0 : days
}

/* ---------------------------------------------------------- 民國年工具 -- */

const ROC_EPOCH = 1911

export function adYearToRoc(adYear: number): number {
  return adYear - ROC_EPOCH
}
export function rocYearToAd(rocYear: number): number {
  return rocYear + ROC_EPOCH
}
export function currentRocYear(): number {
  return adYearToRoc(new Date().getFullYear())
}

/** 西元日期（YYYY-MM-DD）轉「民國YYY年M月D日」；空值原樣放行。 */
export function formatRocDate(iso: string | null | undefined): string {
  if (!iso) return "—"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `民國${adYearToRoc(d.getFullYear())}年${d.getMonth() + 1}月${d.getDate()}日`
}

/* ======================================================== C2 複製專案 == */
/**
 * 合約變更（1000 萬 → 2000 萬）不改原案：把原案複製成新案 `{根案 code}-{n}`
 * （`AT-115-013` → `AT-115-013-1`），新案依 amount 新建一筆合約，原案封存但保留。
 * 後端 apps/api/src/routes/project-duplicate.ts、services/project-duplicate.ts。
 */

export type DuplicateKind = "change" | "addition"

/** 對話框用的說法（客戶口語：追加減／加做），括號內對應既有 PROJECT_KIND_LABELS。 */
export const DUPLICATE_KIND_LABELS: Record<DuplicateKind, string> = {
  change: "追加減（變更設計）",
  addition: "加做（追加）",
}

export interface DuplicateCopyOptions {
  engineers?: boolean
  subcontracts?: boolean
  billings?: boolean
  members?: boolean
}

export interface DuplicateProjectBody {
  kind: DuplicateKind
  /** 新案的合約金額（未稅）。 */
  amount: number
  reason: string
  /** 預設 true；demo／要保留舊案時帶 false。 */
  archiveOriginal?: boolean
  copy?: DuplicateCopyOptions
  /** 原案還有未發放獎金時強制複製並封存（只有老闆可以）。 */
  force?: boolean
}

export interface DuplicateProjectResponse {
  project: {
    id: string
    code: string
    name: string
    kind: DuplicateKind
    /** 新案的母案（根 main 案）；來源是沒有母案的非主案時為 null（子案不可掛子案，要補母案走 PATCH）。 */
    parentProjectId: string | null
    rootCode: string
  }
  archived: { id: string; code: string | null } | null
  /**
   * 複製副委託的廠商綁定提示（2026-11-17）：ambiguous＝撞多家同名未綁定；deleted_vendor＝原綁廠商已刪、改未綁定；
   * autobound＝自動綁定唯一同名名冊廠商（請確認）；similar＝與名冊廠商名稱相近、未自動綁定（第八輪）。舊後端沒有 kind（＝ambiguous）。
   */
  subcontractWarnings?: Array<{
    vendorName: string
    candidates: number
    kind?: "ambiguous" | "deleted_vendor" | "autobound" | "similar"
    boundVendorName?: string
    similarVendorNames?: string[]
    message: string
  }>
}

/** 複製完成後要提醒的副委託警告文字（沒有＝null）。 */
export function duplicateSubcontractWarningText(res: Pick<DuplicateProjectResponse, "subcontractWarnings">): string | null {
  const list = res.subcontractWarnings ?? []
  if (list.length === 0) return null
  return list.map((w) => w.message).join("\n")
}

/** 新階段合約金額的預帶值：原合約 − 已請款（未稅；不含公會代墊）。 */
export interface DuplicateDefaults {
  contractTotal: number | null
  claimedTotal: number
  suggestedAmount: number | null
}

export function getDuplicateDefaults(id: string) {
  return apiFetch<DuplicateDefaults>(`/projects/${id}/duplicate-defaults`)
}

export function duplicateProject(id: string, body: DuplicateProjectBody) {
  return apiFetch<DuplicateProjectResponse>(`/projects/${id}/duplicate`, {
    method: "POST",
    body: JSON.stringify(body),
  })
}

export interface LineageEntry {
  id: string
  code: string | null
  name: string
  kind: ProjectKind
  status: string
  parentProjectId: string | null
  openedOn: string | null
  archivedAt: string | null
  archiveReason: string | null
  /** 已被新階段取代並封存（舊 API 沒有）。 */
  locked?: boolean
  /** 合約總額（未稅）；非 finance 或沒合約時 null。 */
  contractTotal: number | null
  createdAt: string
}

export interface LineageResponse {
  projectId: string
  rootId: string
  finance: boolean
  /** 根案＋所有同源後代，依編號排。 */
  projects: LineageEntry[]
}

export function getProjectLineage(id: string) {
  return apiFetch<LineageResponse>(`/projects/${id}/lineage`)
}

export function humanizeDuplicateError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : fallback
  if (msg.includes("project_already_replaced")) return "此專案已被新階段取代，不能再複製一次，請到新階段操作。"
  if (msg.includes("bonus_check_unavailable")) return "暫時無法確認原案獎金是否已發清。請改選「不封存原案」，或由老闆強制複製並封存。"
  if (msg.includes("original_has_unpaid_bonus")) return "原案還有未發放的獎金，請先發放原案獎金再複製並封存，或改為不封存原案。"
  if (msg.includes("bonus_edit_boss_only") || msg.includes("boss_not_configured")) return humanizeBonusEditError(msg)
  if (msg.includes("reserved_project")) return "這是還沒有內容的空案，無法複製。"
  if (msg.includes("root_code_missing")) return "根案沒有編號，無法產生複製案編號。"
  if (msg.includes("code_generation_failed")) return "編號產生失敗（併發撞號），請再試一次。"
  if (msg.includes("forbidden")) return "沒有權限複製此專案（需 HR／會計，或本案負責人／部門主管）。"
  if (msg.includes("invalid_body")) return "請確認類型、金額與理由都有填。"
  return apiErrorMessage(err, fallback)
}
