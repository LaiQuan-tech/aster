/**
 * 放款專區（匯款紀錄 × 專案連動）的 typed API 呼叫。
 * 後端見 apps/api/src/routes/disbursements.ts、services/disbursement-approval.ts。
 * 刻意獨立成新檔、不改 admin-api.ts（後者已經很大，且此模組是獨立團隊在做）。
 *
 * M4（2026-09-23）加簽核鏈：`submit` → `approve`／`reject` → `pay`，
 * 以及 HR 的 `change-approver`／`withdraw`；「複製匯款資訊」的純函式已抽到
 * `lib/remittance.ts`（廠商頁也在用），這裡只 re-export 方便既有呼叫端。
 */
import { DISBURSEMENT_STATUS_LABELS as SHARED_STATUS_LABELS } from "../../../../packages/rules/src/disbursement-status"
import { apiErrorMessage, apiFetch, apiDownload } from "./api-client"
import { getDirectoryCached } from "./directory-cache"
import { localDateKey } from "./ess-format"

export { buildRemittanceText, copyText, formatBankLine, type RemittanceInfo } from "./remittance"

/* ---------------------------------------------------------------- 基本型別 -- */
export type DisbursementStatus = "draft" | "pending_approval" | "approved" | "paid" | "void"
export type PayeeKind = "vendor" | "other"
export type DisbursementMethod = "transfer" | "check" | "cash"

export interface Allocation {
  id?: string
  projectId: string
  projectCode?: string | null
  projectName?: string | null
  subcontractId?: string | null
  subcontractPaymentId?: string | null
  installmentNo?: number | null
  vendorName?: string | null
  /** ⚠️ 毛額（含代扣），跟頂層 Disbursement.amount（淨額）方向相反——已對過
   * 後端實作（services/disbursements.ts、packages/db/schema/disbursement-allocations.ts
   * 都註記「毛額」）。分攤合計檢核一律拿這欄位跟 Disbursement.grossAmount 比。 */
  amount: number
  withheldAmount?: number
  /** 唯讀，後端已算好 amount − withheldAmount。 */
  netAmount?: number
  /** 副委託描述性欄位，GET 回應才有。 */
  kind?: string | null
  discipline?: string | null
  item?: string | null
  note?: string | null
}

export interface AllocationInput {
  projectId: string
  subcontractId?: string | null
  subcontractPaymentId?: string | null
  /** 毛額（含代扣），見 Allocation.amount 的說明；後端 zod 要求 > 0。 */
  amount: number
  withheldAmount?: number
  note?: string | null
}

export interface Attachment {
  id: string
  fileName: string
  sizeBytes: number
  contentType: string | null
  createdAt: string
  /** signed URL，3600s 過期；GET /disbursements/:id 才會帶。 */
  url: string | null
}

export interface Disbursement {
  id: string
  disbursementNo: string
  status: DisbursementStatus
  payeeKind: PayeeKind
  vendorId: string | null
  /** 廠商的其他收款帳號（快照名稱）；null／缺席＝主要帳戶。 */
  vendorBankAccountId?: string | null
  vendorBankAccountLabel?: string | null
  payeeName: string
  payeeBankName: string | null
  payeeBankAccount: string | null
  /** 收款方銀行代碼，與 payeeBankName／payeeBankAccount 同組快照。 */
  payeeBankCode: string | null
  /** 0106：收款帳號（只含數字）分欄；簽核端點為 null。舊單／舊 API 沒有。 */
  payeeBankAccountNumber?: string | null
  /** 分欄是否實存（false＝舊單或名冊帳號含非數字，前端改解析 payeeBankAccount 快照）。 */
  payeeAccountSplit?: boolean
  /** 2026-11-17：帳號末 4 碼（****1234，後端遮好）。簽核端點的 payeeBankAccount 一律 null，只有這個。舊 API 沒帶。 */
  payeeAccountMasked?: string | null
  /** 帳戶來源：roster＝照名冊／manual＝手動輸入（非登錄廠商）。 */
  payeeAccountSource?: "roster" | "manual"
  /** 登錄廠商的名冊收款帳戶 30 天內變更或確認過的時間（否則 null／缺席）。 */
  payeeBankChangedAt?: string | null
  /** 登錄廠商有「帳戶變更待覆核」（覆核完成前不能送審／核准／付款）。 */
  vendorBankChangePending?: boolean
  /** 真正的帳戶戶名（登錄廠商＝名冊戶名；手動＝快照戶名段）。 */
  payeeAccountHolder?: string | null
  /** 登錄廠商的名冊帳戶是否經老闆／platform_admin 確認（未確認＝送審／核准／付款會被擋）。 */
  vendorBankVerified?: boolean
  /** 驗收 S2：手動收款分攤到曾解除／改綁名冊廠商的副委託 → 紅框。 */
  payeeRebindWarning?: { message: string; subcontractIds: string[] }
  payingCompanyId: string | null
  payingCompanyName: string | null
  payingBankAccount: string | null
  method: DisbursementMethod
  paidOn: string | null
  /** 實付（淨額）。 */
  amount: number
  /** 代扣合計。 */
  withheldAmount: number
  /** 毛額 = amount + withheldAmount；應用層算，回應才有，不用送。 */
  grossAmount: number
  receiptIssuerCompanyId: string | null
  /** 收據抬頭公司名稱（快照/join），GET 回應才有。 */
  receiptIssuerCompanyName?: string | null
  receiptRef: string | null
  /** 收款方是否已開立發票（B2）。 */
  hasInvoice: boolean
  invoiceNo: string | null
  purpose: string | null
  note: string | null
  voidReason: string | null
  paidByEmpId: string | null
  createdByEmpId?: string | null
  /** 承辦簽收（I-13）：員工端建單時確認已收到貨／服務的人與時間；會計建的單沒有。 */
  handlerName?: string | null
  handlerSignedAt?: string | null
  createdAt: string
  updatedAt?: string
  /* ── M4 簽核（欄位尚未套用時後端一律回 null／0）── */
  currentStep?: number | null
  approvalRound?: number
  submittedAt?: string | null
  submittedByEmpId?: string | null
  approvedAt?: string | null
  /** 簽核軌跡（含舊輪）；只有 GET /disbursements/:id 會帶。 */
  approvalSteps?: DisbursementApprovalStep[]
  /** 「AT-115-001 第1,2期」這類分攤摘要字串，列表／明細／匯出共用。 */
  allocationLabel?: string
  allocations: Allocation[]
  attachments?: Attachment[]
  /** 第六輪：登錄廠商零分攤單曾確認「非期款支出」（只在單筆 GET 帶；核准頁標示用）。 */
  nonInstallmentConfirmed?: boolean
  /** 第八輪：「其他」收款名稱與名冊廠商相近（單筆 GET 與待簽清單帶；核准頁醒目標示）。 */
  payeeSimilarWarning?: PayeeSimilarWarning
  /** 只在詳情、「其他」收款且已核准時有值；false＝最後簽核人非老闆／平台管理員（舊核准由 HR 代簽）。 */
  otherPayeeApprovedByBoss?: boolean
}

/**
 * 第八輪：收款名稱與名冊廠商相近的標示。reason 為 null＝開單後名冊才新增相近廠商、沒有說明紀錄。
 * 第九輪：unknown＝後端比對查詢失敗（message「無法確認收款名稱比對，請人工核對收款對象」）；
 * unconfirmedVendorNames＝目前相近但未經說明的廠商。
 */
export interface PayeeSimilarWarning {
  unknown?: true
  matchedVendorName: string
  matchedVendorNames: string[]
  unconfirmedVendorNames?: string[]
  reason: string | null
  confirmedByName: string | null
  /** 「收款名稱與名冊廠商『Y』相近，已由 XXX 說明：…」 */
  message: string
}

/** 第九輪 M-1：比對查詢失敗時的紅框文字。 */
export const PAYEE_SIMILAR_UNKNOWN_TEXT = "無法確認收款名稱比對，請人工核對收款對象"

/** 紅框要顯示的文字：unknown 一律顯示「無法確認…」，其餘用後端組好的 message。 */
export function payeeSimilarWarningText(w: PayeeSimilarWarning): string {
  return w.unknown ? PAYEE_SIMILAR_UNKNOWN_TEXT : w.message
}

/** 一關簽核（disbursement_approval_steps）。 */
export interface DisbursementApprovalStep {
  id: string
  round: number
  stepOrder: number
  /** 'manager' | 'accountant' | 'fallback'（老闆）| 'list' | 'hr_admin'。 */
  stepKind: string | null
  approverEmpId: string
  approverName: string | null
  candidateEmpIds: string[]
  candidateNames: string[]
  decision: "pending" | "approved" | "rejected"
  comment: string | null
  actedAt: string | null
  actedByEmpId: string | null
  actedByName: string | null
}

/** GET /disbursements/pending-approvals 的一列（匯款單本身 ＋ 現行關卡資訊）。 */
export interface PendingDisbursementApproval extends Disbursement {
  currentStepOrder: number
  totalSteps: number
  stepKind: string | null
  stepKindLabel: string | null
  candidateEmpIds: string[]
  candidateNames: string[]
  createdByName: string | null
  submittedByName: string | null
  /** 是否輪到「我」簽（scope=all 時才可能 false）。 */
  mine: boolean
  /** 「其他」收款卡在老闆關且沒有可簽的老闆／平台管理員（HR 不能代簽）時的提示。 */
  otherPayeeNoBossHint?: string
}

/** POST /disbursements、PATCH /disbursements/:id 的 body。 */
export interface DisbursementInput {
  payeeKind: PayeeKind
  vendorId?: string | null
  /** 廠商的其他收款帳號 id；null＝主要帳戶。後端只收該廠商名下的。 */
  vendorBankAccountId?: string | null
  payeeName?: string
  payeeBankName?: string | null
  payeeBankAccount?: string | null
  /** 驗收第三輪：「其他」收款分欄送帳號與戶名（API 分欄存：帳號正規化、戶名原樣）。 */
  payeeBankAccountNumber?: string | null
  payeeAccountHolder?: string | null
  payeeBankCode?: string | null
  payingCompanyId: string
  method: DisbursementMethod
  paidOn?: string | null
  amount: number
  withheldAmount?: number
  receiptIssuerCompanyId?: string | null
  receiptRef?: string | null
  /** 是否已取得發票／收據；paid 狀態下仍可用 PATCH 補（見 DisbursementPatchInput 註記）。 */
  hasInvoice?: boolean
  invoiceNo?: string | null
  purpose?: string | null
  note?: string | null
  status: "draft" | "paid"
  allocations: AllocationInput[]
  /** HR 跳過簽核直接建已匯款單，或強制放行未驗收期款的理由（寫稽核）。 */
  forceReason?: string | null
  /** HR 勾「未驗收仍要放款」（M5）。 */
  forceAcceptance?: boolean
  /** 登錄廠商零分攤、廠商仍有未付期款時確認「不是付期款」（後端寫稽核，2026-11-17）。 */
  confirmNonInstallment?: boolean
  /** 第八輪：「其他」收款名稱與名冊廠商相近（409 payee_name_similar）但確為不同公司的說明（寫嚴格稽核、核准頁標示）。 */
  confirmDistinctReason?: string
}

/** PATCH：draft 全欄可改（allocations 整批覆蓋，列數變少可能 409
 * allocation_not_removable）。paid 狀態下 note/receiptRef/purpose/hasInvoice/invoiceNo
 * 可正常改（已匯款後補發票號是常態）；其餘欄位「省略不送」沒事、「送了但值跟現存
 * 相同」也沒事，只有「送了且值不同」才會 409 paid（帶 field）——所以呼叫端請只送
 * 這五個欄位，別把整張表單原樣回傳。 */
export type DisbursementPatchInput = Partial<Omit<DisbursementInput, "status">>

export interface Payable {
  subcontractPaymentId: string
  subcontractId: string
  projectId: string
  projectCode: string | null
  /** 合約編號（自由輸入）；舊版 API 沒回＝缺席。 */
  projectNo?: string | null
  projectName: string
  vendorId: string | null
  vendorName: string | null
  installmentNo: number
  dueWhen: string | null
  grossAmount: number
  withheldAmount: number
  netAmount: number
  /** 該專案收款進度%（「收到款才放款」提示用）；查不到給 null。 */
  projectReceiptProgressPct: number | null
  /** 副委託描述性欄位。 */
  kind?: string
  discipline?: string | null
  item?: string | null
  /** 可用來預填建單表單的預設值。 */
  payingCompanyId?: string | null
  receiptIssuerCompanyId?: string | null
  /** 專案承接公司；期款沒填放款公司時用它帶入。舊版 API 沒回＝缺席。 */
  projectCompanyId?: string | null
  /** 收款進度%的分子／分母，可做 tooltip。 */
  projectReceivedTotal?: number
  projectAmountUntaxed?: number | null
  /** 該案已封存但期款未付（C2 複製封存原案後仍要付）；列上打灰標。 */
  archived?: boolean
  /** 驗收日（M5）；null＝未驗收。舊 API 沒這欄位時 undefined（視同不檢查，見 getPayables 的 acceptanceTracked）。 */
  acceptedOn?: string | null
}

/** 依廠商分組的應付清單彙總（GET /disbursements/payables 的 groups）。 */
export interface PayableGroup {
  key: string
  vendorId: string | null
  vendorName: string | null
  count: number
  grossTotal: number
  withheldTotal: number
  netTotal: number
  subcontractPaymentIds: string[]
}

/** manualPaid=1 時 GET /disbursements 改列的「已付但無匯款單」期款列。 */
export interface ManualPaidPayment {
  subcontractPaymentId: string
  subcontractId: string
  projectId: string
  projectCode: string | null
  projectName: string
  vendorId: string | null
  vendorName: string | null
  /** 副委託描述，GET 回應才有。 */
  kind?: string
  installmentNo: number
  paidOn: string | null
  paidAmount: number | null
  withheldAmount: number | null
  payingCompanyId: string | null
  payingCompanyName: string | null
  receiptIssuerCompanyId: string | null
  receiptRef: string | null
}

export interface DisbursementSummaryGroup {
  key: string
  label: string
  total: number
  count: number
}

export interface DisbursementSummary {
  today?: string
  from: string
  to: string
  /** 期間（from~to）放款總額／筆數／代扣／毛額。 */
  periodTotal: number
  periodCount: number
  periodWithheldTotal?: number
  periodGrossTotal?: number
  monthTotal: number
  monthCount?: number
  monthWithheldTotal?: number
  yearTotal: number
  yearCount?: number
  /** 應付未付：未付期款 Σnet（筆數／毛額／代扣為對應細項）。 */
  unpaidPayableTotal: number
  unpaidPayableCount?: number
  unpaidPayableGrossTotal?: number
  unpaidPayableWithheldTotal?: number
  yearWithheldTotal: number
  byCompany: DisbursementSummaryGroup[]
  byVendorTop5: DisbursementSummaryGroup[]
  byProjectTop5: Array<DisbursementSummaryGroup & { projectCode: string | null; projectName: string }>
}

/* -------------------------------------------------------------------- 查詢 -- */
function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue
    qs.set(k, String(v))
  }
  const s = qs.toString()
  return s ? `?${s}` : ""
}

// A `type` alias (not `interface`) so it structurally satisfies buildQuery's
// `Record<string, ...>` parameter without needing an explicit index signature.
export type DisbursementListParams = {
  from?: string
  to?: string
  vendorId?: string
  projectId?: string
  companyId?: string
  status?: DisbursementStatus
  q?: string
}

/** 匯款紀錄列表；預設近 90 天、排除 void 除非 status=void（後端行為，見規劃 §三）。 */
/** 匯款清單 API 一次最多回的筆數（apps/api services/disbursements listDisbursements）。 */
export const DISBURSEMENT_LIST_LIMIT = 1000;

export function listDisbursements(params: DisbursementListParams = {}) {
  return apiFetch<{
    from: string
    to: string
    status?: string
    disbursements: Disbursement[]
    totals: { count: number; amount: number; withheldAmount: number; grossAmount: number }
  }>(`/disbursements${buildQuery(params)}`)
}

/** 同一端點但 manualPaid=1：改列「已付但無匯款單」的期款，供老闆補建匯款單。 */
export function listManualPaidPayments(params: Omit<DisbursementListParams, "status"> = {}) {
  return apiFetch<{ mode: "manualPaid"; from: string; to: string; items: ManualPaidPayment[] }>(
    `/disbursements${buildQuery({ ...params, manualPaid: 1 })}`,
  )
}

export function getDisbursementSummary(params: { from?: string; to?: string; companyId?: string } = {}) {
  return apiFetch<DisbursementSummary>(`/disbursements/summary${buildQuery(params)}`)
}

export function getPayables(params: { vendorId?: string; projectId?: string } = {}) {
  return apiFetch<{
    today: string
    /** false／缺欄位＝驗收欄位未套用或舊 API：acceptedOn 不可信，不檢查驗收。 */
    acceptanceTracked?: boolean
    payables: Payable[]
    groups: PayableGroup[]
    summary: { count: number; grossTotal: number; withheldTotal: number; netTotal: number }
  }>(`/disbursements/payables${buildQuery(params)}`)
}

export function getDisbursement(id: string) {
  return apiFetch<{ disbursement: Disbursement }>(`/disbursements/${id}`)
}

export function createDisbursement(body: DisbursementInput) {
  return apiFetch<{ disbursement: Disbursement }>("/disbursements", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

export function patchDisbursement(id: string, body: DisbursementPatchInput) {
  return apiFetch<{ disbursement: Disbursement }>(`/disbursements/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  })
}

/** approved → paid。draft 直接付款要 HR ＋ `forceReason`（否則 409 approval_required）。 */
export function payDisbursement(
  id: string,
  body: { paidOn?: string; forceReason?: string; forceAcceptance?: boolean } = {},
) {
  return apiFetch<{ disbursement: Disbursement }>(`/disbursements/${id}/pay`, {
    method: "POST",
    body: JSON.stringify(body),
  })
}

/** 打勾放款（「請款與放款」頁）：逐筆走單筆付款規則，回逐筆結果；成功的不要重送。 */
export interface BatchPayResponse {
  results: Array<
    | { id: string; ok: true; disbursement: Disbursement }
    | { id: string; ok: false; status: number; error: string; details?: Record<string, unknown> }
  >
  summary: { total: number; succeeded: number; failed: number }
}

export function batchPayDisbursements(body: { paidOn: string; items: Array<{ id: string; amount?: number }> }) {
  return apiFetch<BatchPayResponse>("/disbursements/batch-pay", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

/** 後端附的中文說明（details.message／hint）；沒有回 null。 */
function serverDetailText(details?: Record<string, unknown>): string | null {
  for (const k of ["message", "hint"] as const) {
    const v = details?.[k]
    if (typeof v === "string" && v.trim()) return v
  }
  return null
}

/** 批次付款逐筆錯誤碼 → 中文（精準比對；找不到對照時顯示後端 message／hint，再退回原碼）。 */
export function describeBatchPayError(code: string, details?: Record<string, unknown>): string {
  if (code === "acceptance_required" && typeof details?.installmentNo === "number") {
    return `第 ${details.installmentNo} 期尚未驗收，請先在專案頁按「驗收確認」。`
  }
  if (code === "approval_required") return "放款單尚未簽核完成（草稿或送簽中），核准後才能放款。"
  // 需人工確認：後端附了含單號的中文說明（2026-11-12）。
  if ((code === "manual_check_required" || code === "payee_is_registered_vendor") && typeof details?.message === "string" && details.message.trim()) {
    return details.message
  }
  return DISBURSEMENT_ERRORS[code] ?? serverDetailText(details) ?? code
}

/* ------------------------------------------------------------ M4 簽核鏈 -- */

/** draft → pending_approval：建單人主管鏈 → 會計 → 老闆，通知第 1 關。 */
export function submitDisbursement(id: string, body: { forceReason?: string; forceAcceptance?: boolean } = {}) {
  return apiFetch<{
    disbursement: Disbursement
    approvalSource: string
    steps: Array<{ stepOrder: number; kind: string; candidateEmpIds: string[]; candidateNames: string[] }>
    notified: number
  }>(`/disbursements/${id}/submit`, { method: "POST", body: JSON.stringify(body) })
}

export interface DisbursementDecisionResult {
  status: "pending_approval" | "approved" | "draft"
  currentStep: number | null
  notified: number
  disbursement: Disbursement
}

export function approveDisbursement(id: string, comment?: string) {
  return apiFetch<DisbursementDecisionResult>(`/disbursements/${id}/approve`, {
    method: "POST",
    body: JSON.stringify({ comment: comment ?? null }),
  })
}

export function rejectDisbursement(id: string, comment: string) {
  return apiFetch<DisbursementDecisionResult>(`/disbursements/${id}/reject`, {
    method: "POST",
    body: JSON.stringify({ comment }),
  })
}

/** HR：把現行關卡換人。 */
export function changeDisbursementApprover(id: string, approverEmpId: string) {
  return apiFetch<{ stepOrder: number; previousApproverEmpId: string; notified: number }>(
    `/disbursements/${id}/change-approver`,
    { method: "POST", body: JSON.stringify({ approverEmpId }) },
  )
}

/** HR：撤回送簽（pending_approval → draft，理由必填）。 */
export function withdrawDisbursement(id: string, reason: string) {
  return apiFetch<{ disbursement: Disbursement }>(`/disbursements/${id}/withdraw`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  })
}

/** 輪到我簽的放款單；`scope='all'`（限 finance 角色）改列全租戶送簽中的單。 */
export function getPendingDisbursementApprovals(params: { scope?: "mine" | "all" } = {}) {
  return apiFetch<{ scope: "mine" | "all"; disbursements: PendingDisbursementApproval[] }>(
    `/disbursements/pending-approvals${buildQuery(params)}`,
  )
}

/**
 * 輪到我簽的放款單，只給「顯示件數」用（首頁待處理、審核中心徽章）：兩處共用，30 秒內不重打，本分頁有任何寫入就重抓。
 * 要簽核的頁面一律用上面那支，不拿快取。
 */
export function getMyPendingDisbursementsShared() {
  return getDirectoryCached<{ scope: "mine" | "all"; disbursements: PendingDisbursementApproval[] }>("/disbursements/pending-approvals", { ttlMs: 30_000 })
}

/* ------------------------------------------------------- M5 複委託驗收 -- */

/** 專案頁每期的「驗收確認」；`acceptedOn` 省略＝今天。回傳整個副委託（含期款）。 */
export function acceptSubcontractPayment(
  projectId: string,
  subcontractId: string,
  installmentNo: number,
  body: { acceptedOn?: string; note?: string } = {},
) {
  return apiFetch<{ subcontract: unknown; acceptedOn: string }>(
    `/projects/${projectId}/subcontracts/${subcontractId}/payments/${installmentNo}/accept`,
    { method: "POST", body: JSON.stringify(body) },
  )
}

export function voidDisbursement(id: string, reason: string) {
  return apiFetch<{ disbursement: Disbursement }>(`/disbursements/${id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  })
}

/* ---------------------------------------------------------------- 附件 -- */
async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

/** ≤5 檔、≤5MB：檔數超過第 6 個回 409 max_files_reached，單檔超過 5MB 或空檔回 413
 * file_too_large；前端也可先擋一次減少無謂上傳。 */
export async function uploadDisbursementAttachment(id: string, file: File) {
  const dataBase64 = await fileToBase64(file)
  return apiFetch<{ id: string; sizeBytes: number }>(`/disbursements/${id}/attachments`, {
    method: "POST",
    body: JSON.stringify({ fileName: file.name, contentType: file.type || "application/octet-stream", dataBase64 }),
  })
}

export function deleteDisbursementAttachment(id: string, attachmentId: string) {
  return apiFetch<{ id: string }>(`/disbursements/${id}/attachments/${attachmentId}`, {
    method: "DELETE",
  })
}

/** 匯出跟列表共用同一組篩選參數（後端 parseListQuery 共用），可以把畫面上目前的
 * 篩選條件原樣帶進來，匯出列數才會等於畫面上看到的列數。 */
export function exportDisbursementsXlsx(params: DisbursementListParams = {}, filename = "放款紀錄.xlsx") {
  return apiDownload(`/disbursements/export.xlsx${buildQuery(params)}`, filename)
}

/* -------------------------------------------------------------------- 顯示 -- */
/** 與放款紀錄 Excel 共用同一份（packages/rules）。 */
export const DISBURSEMENT_STATUS_LABELS: Record<DisbursementStatus, string> = SHARED_STATUS_LABELS

/** 列表／明細的狀態色（草稿與待簽核都是「還沒付錢」，但待簽核不能再改）。 */
export const DISBURSEMENT_STATUS_TONE: Record<DisbursementStatus, string> = {
  draft: "text-amber-700",
  pending_approval: "text-blue-700",
  approved: "text-emerald-700",
  paid: "text-green-700",
  void: "text-gray-400",
}

/** 簽核關卡的中文（stepKind → 標籤）。 */
export const DISBURSEMENT_STEP_KIND_LABELS: Record<string, string> = {
  manager: "主管",
  accountant: "會計",
  fallback: "老闆",
  hr: "HR 覆核",
  hr_admin: "HR",
  list: "指定簽核人",
}
export const PAYEE_KIND_LABELS: Record<PayeeKind, string> = {
  vendor: "廠商",
  other: "其他",
}
export const DISBURSEMENT_METHOD_LABELS: Record<DisbursementMethod, string> = {
  transfer: "轉帳",
  check: "支票",
  cash: "現金",
}

/** 「王小明（12/27 簽收）」；沒有承辦簽收 → null。 */
export function handlerSignText(d: Pick<Disbursement, "handlerName" | "handlerSignedAt">): string | null {
  if (!d.handlerSignedAt) return null
  const [, month, day] = localDateKey(d.handlerSignedAt).split("-").map(Number)
  return `${d.handlerName ?? "承辦"}（${month}/${day} 簽收）`
}

// ⚠️ 順序有意義：humanizeDisbursementError 用 msg.includes(code) 逐一比對，
// 命中就回傳，所以較長／較具體的 code（如 payment_already_paid、paid_on_required）
// 必須排在會被它們的字串「包含」的較短 code（如 already_paid、paid）前面，
// 否則短 code 會先誤判命中。新增 code 時請留意這點，別直接塞在最前面。
export const DISBURSEMENT_ERRORS: Record<string, string> = {
  // M4／M5（放在最前面：都是完整字串，不會被其他 code 包含）
  amount_locked: "實付與核准金額不同：已核准的金額不能直接改，請撤回簽核、改單後重新送簽。",
  duplicate_item: "同一張放款單在這批出現兩次，只處理第一次。",
  internal_error: "伺服器處理這筆時發生錯誤，請稍後再試。",
  acceptance_force_forbidden: "只有 HR 可以強制放行未驗收的期款。",
  acceptance_not_available: "驗收功能所需的資料庫欄位尚未套用，請聯絡管理員。",
  acceptance_required: "分攤到的複委託期款還沒驗收確認，請先在專案頁按「驗收確認」。",
  approval_not_available: "放款簽核所需的資料表尚未套用，請聯絡管理員。",
  force_reason_required: "這個動作需要填寫理由（會寫進稽核紀錄）。",
  no_approver_available: "找不到可以簽核的人，請先在「簽核流程」設定或指定老闆。",
  not_current_approver: "這張放款單目前不是輪到你簽核。",
  own_request: "不能簽核或變更自己建立、送簽或編輯過的放款單。",
  approver_is_requester: "不能把簽核人改成這張單的建單人、送簽人或編輯人。",
  cannot_assign_self: "不能把簽核人改成自己。",
  boss_step_boss_only: "老闆關只有平台管理員（老闆）能變更簽核人。",
  boss_step_target_not_boss: "老闆關只能改派給在職平台管理員（老闆）。",
  non_boss_step_target_boss: "平台管理員（老闆）只在老闆關簽核，其他關卡不能改派給他們。",
  conflict_retry: "資料已被其他人更新，請重新整理後再試",
  conflict: "這張放款單剛被其他人修改、送簽或核准，請重新整理後再改。",
  already_signed_step: "你已經簽過這張放款單前面的關卡，同一輪不能再簽下一關，請由其他簽核人處理。",
  current_step_not_found: "找不到目前的簽核關卡，請重新整理。",
  invalid_approver: "選到的簽核人不存在或已離職。",
  acceptance_locked: "已付款的期別不能取消驗收。",
  approval_required: "放款要先送簽核准才能付款（HR 可填理由直接付款）。",
  pending_approval: "送簽中的放款單不可修改，要改請先撤回簽核。",
  not_pending: "這張單目前不在送簽中，請重新整理。",
  not_draft: "只有草稿可以送簽，請重新整理。",
  status_changed: "這張放款單剛被別人改了狀態（例如撤回簽核），沒有付款；請重新整理後再確認。",
  approved: "已核准的單只能改用途／收據編號／發票資訊／備註；要改其他欄位請先撤回簽核。",
  allocation_mismatch: "分攤合計金額與毛額不符。",
  allocation_vendor_mismatch: "分攤的副委託廠商與收款廠商不同，請確認收款對象。",
  payee_name_mismatch: "收款戶名與登錄廠商名稱不同；若要付給其他對象請改為非登錄收款方。",
  payee_bank_mismatch: "收款帳戶與登錄廠商名冊不同；若帳戶已變更請先到廠商名冊更新（需財務權限）。",
  allocation_vendor_changed: "分攤的副委託廠商已變更，請重新確認放款單。",
  vendor_bank_missing: "名冊尚未登錄此廠商的收款帳戶，請先到廠商名冊補上帳戶。",
  payee_is_registered_vendor: "收款對象與名冊廠商名稱相同，請改選登錄廠商；若專案副委託尚未綁定，請先在副委託下拉選擇該廠商。",
  payee_name_similar: "收款名稱與名冊廠商相近；若是同一家請改選登錄廠商，若確為不同公司請填寫說明。",
  other_payee_requires_boss_approval: "「其他」收款（手動帳戶）的放款單須經老闆或平台管理員核准，不能直接付款或直接建成已匯款。",
  other_payee_approval_not_by_boss: "這張「其他」收款單的核准不是由老闆或平台管理員簽的（舊核准由 HR 代簽），不能付款；請作廢後重開送簽。",
  other_payee_no_boss_approver: "「其他」收款需由老闆或平台管理員（建單人以外）核准，目前沒有可核准的人；請改由他人建單送簽，或聯絡平台管理員。",
  use_split_account_fields: "「其他」收款的帳戶請分開填寫「帳號」與「帳戶戶名」兩欄（不再接受帳號與戶名寫在同一格）。",
  split_account_required: "這張單的舊收款帳號格式無法自動拆開，請同時填寫「帳號」與「帳戶戶名」兩欄後再儲存。",
  invalid_payee_bank_account: "收款帳號只能有數字（可含空白或連字號）。",
  invalid_payee_account_holder: "帳戶戶名不可含換行或不可見字元，最多 120 字。",
  vendor_bank_unverified: "此廠商的收款帳戶尚未確認，請老闆或平台管理員確認（在廠商名冊核准收款帳戶）後再送審、核准或付款。",
  vendor_bank_change_pending: "此廠商的收款帳戶變更正在等待覆核（老闆／平台管理員），覆核完成前不能送審、核准或付款。",
  invalid_vendor_bank_account: "選的收款帳號不屬於這家廠商或已停用，請重新選擇。",
  vendor_bank_account_unavailable: "放款單選的收款帳號已停用或找不到，請編輯放款單重新選擇帳號；已核准的單請先撤回簽核再編輯。",
  payee_bank_changed: "廠商名冊的收款帳戶已變更，請編輯放款單按『重新帶入名冊帳戶』後再送出；已核准的單請先撤回簽核再編輯。",
  invalid_payee_name: "名稱含有不可見字元或西里爾／希臘字母，請重新輸入。",
  vendor_has_unpaid_installments: "此廠商仍有未付期款，若要付期款請改用分攤；確定為非期款支出請勾選確認。",
  cannot_clear_allocations: "已分攤的放款單不能改成零分攤，請作廢後重開。",
  purpose_required: "登錄廠商不分攤期款（非專案支出）時，請填寫用途。",
  payment_already_paid: "選到的期款已由其他匯款標記為已付。",
  invalid_vendor: "選到的廠商不存在或已刪除。",
  invalid_company: "選到的公司主體不存在。",
  company_inactive: "選到的付款公司或收據抬頭已停用，請改選其他公司。",
  invalid_project: "選到的專案不存在。",
  project_deleted: "選到的專案已刪除，不能再新增或修改分攤。",
  subcontract_deleted: "這一期所屬的副委託已被刪除（或專案已刪除），不能付款；請重新整理後把這一筆分攤移除。",
  manual_check_required: "放款單與期款狀態可能不一致，需人工確認，請聯絡管理員。",
  paid_on_required: "標記已匯款必須填放款日。",
  void: "已作廢的匯款不能再修改。",
  invalid_allocation: "分攤列格式錯誤。",
  duplicate_payment: "同一期款被分攤了兩次。",
  invalid_payment: "選到的期款不存在或不屬於這個副委託。",
  invalid_subcontract: "選到的副委託不存在。",
  payee_name_required: "「其他」收款方必須填收款方名稱。",
  invalid_amount: "金額不可為負數。",
  allocation_not_removable: "草稿的分攤列數變少會撞到期款硬刪限制，請改金額而不要整列刪除。",
  code_conflict: "產生匯款單號時撞號，請重新送出一次。",
  file_too_large: "附件過大（上限 5MB）或是空檔。",
  max_files_reached: "附件已達上限（5 個）。",
  // 這個必須排在 payment_already_paid／paid_on_required 之後，見上方註記。
  already_paid: "這筆匯款已經是已匯款狀態，不能再標記一次。",
  paid: "已匯款的單只能改用途／收據編號／發票資訊／備註，其餘欄位維持原樣才會通過。",
  invalid_query: "查詢參數格式錯誤。",
  invalid_body: "送出的資料格式錯誤。",
  invalid_base64: "檔案內容編碼錯誤，請重新選擇檔案。",
  not_found: "找不到這筆資料，可能已被刪除。",
  // 權限不足（2026-12-28 財務總覽 403）：不要把 [403] forbidden 原文丟給使用者。
  forbidden: "你的帳號沒有這個權限。請款與放款的金額明細預設管理員（HR／老闆）與會計能看；需要看的話，請老闆到「管理 → 權限總覽」把你角色的「請款與放款（含金額明細）」打開。",
  unauthorized: "登入已過期，請重新登入。",
}

export function humanizeDisbursementError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : fallback
  // 後端附了具體說明（已自動作廢的單號、需人工確認的單號，2026-11-12）→ 直接顯示，比通用文案清楚。
  const body = (err as { body?: { autoVoided?: unknown; error?: unknown } } | null)?.body
  const server = (err as { serverMessage?: unknown } | null)?.serverMessage
  if (typeof server === "string" && server.trim() && (body?.autoVoided === true || msg.includes("manual_check_required"))) return server
  // 第六輪：撞名冊廠商、名稱不合法 → 後端訊息帶廠商名稱／具體原因，直接顯示。
  if (typeof server === "string" && server.trim() && (msg.includes("payee_is_registered_vendor") || msg.includes("invalid_payee_name"))) return server
  // 第八輪：相近名稱、使用者取消說明 → 顯示撞到的名冊名稱。
  if (typeof server === "string" && server.trim() && msg.includes("payee_name_similar")) return `${server}（未填說明，沒有儲存）`
  // 先精準比對錯誤碼（避免 conflict 子字串蓋掉 conflict_retry），再退回舊的包含比對。
  const exact = typeof body?.error === "string" ? DISBURSEMENT_ERRORS[body.error] : undefined
  if (exact) return exact
  if (DISBURSEMENT_ERRORS[msg]) return DISBURSEMENT_ERRORS[msg]
  for (const [code, text] of Object.entries(DISBURSEMENT_ERRORS)) {
    if (msg.includes(code)) return text
  }
  // 找不到對照 → 顯示後端 message（2026-11-17）。
  if (typeof server === "string" && server.trim()) return server
  const hint = (body as { hint?: unknown } | undefined)?.hint
  if (typeof hint === "string" && hint.trim()) return hint
  return apiErrorMessage(err, fallback)
}
