import { createClient } from "@supabase/supabase-js"
import { createHash } from "node:crypto"
import { supabaseAdmin } from "../lib/supabase.js"
import { companyInsertPatch, defaultCompanyIdForNewEmployee } from "./employee-company.js"
import { normalizeEmpNo } from "./emp-no.js"
import { recordHire } from "./job-history-auto.js"
import { isMailConfigured, sendMail } from "../lib/resend.js"
import { parseCsv } from "../lib/csv.js"
import { logger } from "../lib/logger.js"
import { writeAuditLog } from "./audit.js"
import { isPlatformAdminEmail } from "../middleware/platform.js"
import { loadPeriodUnlockPolicy } from "./period-lock.js"
import { passwordUpdateRejectionFrom } from "./password-update-error.js"
import {
  CREDENTIALS_MESSAGE,
  PLATFORM_ADMIN_ROLE,
  assertCanAssignRole,
  canManageCredentialsOf,
  canonicalRole,
  isProtectedAccount,
  loadActor,
  normalizeRole,
} from "./privileged-accounts.js"

/**
 * 帳號邀請／重設密碼／改密碼（A1）。
 *
 * 寄信路徑刻意**不用** Supabase 的 action_link（會經 Supabase 的 /verify 再
 * redirect，受 redirect allow list 管），而是拿 `generateLink` 回的
 * `hashed_token` 自組 `${WEB_URL}/auth/set-password?token_hash=…&type=…`，
 * 前端再用 `verifyOtp({ token_hash, type })` 換 session、`updateUser({ password })`
 * 設密碼。信件由我們自己（Resend）寄，Supabase 的 SMTP 完全不碰。
 *
 * `RESEND_API_KEY` 未設或呼叫端指定 dryRun → 不寄信、把連結回給 HR 手動轉交。
 *
 * 帳號存在與否的判斷：先 `generateLink({ type: "recovery" })`——存在就直接拿到
 * recovery token（要寄的就是它）；回 404 `user_not_found` 才走 `invite`（會建
 * auth user）。`invite` 的 `options.data` 只會進 user_metadata，`app_metadata.tenant_id`
 * （requireTenant／RLS 讀的那個）要再用 `updateUserById` 補上，跟 `POST /employees`
 * 的 `createUser({ app_metadata: { tenant_id } })` 對齊。
 *
 * ## 誰能拿到連結（安全邊界）
 *
 * 連結（invite／recovery）等於「設這個帳號的密碼」，所以只有兩種情況會發：
 *   (a) auth user 是**本次呼叫新建**的（`generateLink invite`）→ invite 連結；
 *   (b) auth user 已存在，**且** `app_metadata.tenant_id === 呼叫方租戶`，**且**
 *       已綁到本租戶的 employees 列（或正要綁的那一列 `user_id is null`）→ recovery。
 * 其餘一律 409 `email_in_other_tenant`：tenant_id 為空或不同、或 email 在
 * PLATFORM_ADMIN_EMAILS 白名單（平台操作員沒有 tenant_id、沒有 employees 列，
 * 白名單只認 email）。訊息不透露是哪個租戶，也**絕不改寫既有帳號的
 * app_metadata**——只有全新建立的帳號才寫 tenant_id。曾經的「tenant_id 為空就
 * 認領成本租戶」是帳號接管漏洞（任一租戶 HR 知道操作員 email 就能拿 recovery
 * 連結設新密碼）。
 */

export type LinkType = "invite" | "recovery"

export class AccountError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message?: string,
    /** 附加進 HTTP 回應 JSON 的欄位（例如 password_rejected 的 reasons）；回應時不會蓋掉 error／message。 */
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message ?? code)
    this.name = "AccountError"
  }
}

const DEFAULT_WEB_URL = "https://aster-system.vercel.app"
const DEFAULT_APP_NAME = "亞斯特系統"

export function webUrl(): string {
  return (process.env.WEB_URL?.trim() || DEFAULT_WEB_URL).replace(/\/+$/, "")
}

export function buildSetPasswordLink(hashedToken: string, type: LinkType): string {
  return `${webUrl()}/auth/set-password?token_hash=${encodeURIComponent(hashedToken)}&type=${type}`
}

export interface AuthUserLite {
  id: string
  email: string | null
  appMetadata: Record<string, unknown>
}

interface LinkToken {
  user: AuthUserLite
  hashedToken: string
  type: LinkType
}

function liteUser(user: { id: string; email?: string | null; app_metadata?: Record<string, unknown> }): AuthUserLite {
  return { id: user.id, email: user.email ?? null, appMetadata: user.app_metadata ?? {} }
}

/**
 * 依 email 查 auth user，**不產生任何 token**（sql/0035 的 auth_user_by_email）。
 * 用在所有「先看看這個 email 是誰的」的地方——generateLink 探測會輪替該帳號的
 * recovery token，對不屬於本租戶的帳號造成副作用（見 resolveAuthUserForEmail）。
 */
export async function findAuthUserByEmail(email: string): Promise<AuthUserLite | null> {
  const { data, error } = await supabaseAdmin.rpc("auth_user_by_email", { p_email: email })
  if (error) throw new Error(`auth_user_by_email: ${error.message}`)
  const row = (Array.isArray(data) ? data[0] : data) as { id: string; email: string | null; app_metadata: Record<string, unknown> | null } | undefined
  if (!row?.id) return null
  return { id: row.id, email: row.email ?? null, appMetadata: row.app_metadata ?? {} }
}

/** 既有 auth user → recovery token；查無（404 user_not_found）→ null。
 * ⚠️ 會輪替該帳號的 recovery token：只在已確認歸屬／綁定、真的要寄之後呼叫。 */
export async function recoveryLinkFor(email: string): Promise<LinkToken | null> {
  const { data, error } = await supabaseAdmin.auth.admin.generateLink({ type: "recovery", email })
  if (error) {
    if (error.status === 404 || error.code === "user_not_found") return null
    throw new Error(`generateLink(recovery): ${error.message}`)
  }
  if (!data?.user || !data.properties?.hashed_token) throw new Error("generateLink(recovery): empty response")
  return { user: liteUser(data.user), hashedToken: data.properties.hashed_token, type: "recovery" }
}

/** 建 auth user（未確認、無密碼）並取 invite token；同時把 app_metadata.tenant_id 補齊。 */
export async function inviteLinkFor(email: string, tenantId: string): Promise<LinkToken> {
  const { data, error } = await supabaseAdmin.auth.admin.generateLink({
    type: "invite",
    email,
    options: { data: { tenant_id: tenantId } },
  })
  if (error || !data?.user || !data.properties?.hashed_token) {
    throw new Error(`generateLink(invite): ${error?.message ?? "empty response"}`)
  }
  const userId = data.user.id
  const { data: updated, error: metaErr } = await supabaseAdmin.auth.admin.updateUserById(userId, {
    app_metadata: { tenant_id: tenantId },
  })
  if (metaErr) {
    await supabaseAdmin.auth.admin.deleteUser(userId)
    throw new Error(`invite: set app_metadata failed: ${metaErr.message}`)
  }
  return {
    user: liteUser(updated.user ?? data.user),
    hashedToken: data.properties.hashed_token,
    type: "invite",
  }
}

const OTHER_TENANT_MESSAGE = "此 Email 已屬於其他公司的帳號"

/** `app_metadata.tenant_id` 是否正好等於呼叫方租戶（空值、非字串都算不是）。 */
export function belongsToTenant(user: AuthUserLite, tenantId: string): boolean {
  const userTenant = user.appMetadata.tenant_id
  return typeof userTenant === "string" && userTenant.length > 0 && userTenant === tenantId
}

/**
 * 既有 auth user 必須歸本租戶所有才能對它發連結：`app_metadata.tenant_id` 等於
 * 呼叫方租戶，且 email 不在平台操作員白名單。不符一律 409 `email_in_other_tenant`
 * ——同一個 code、同一句訊息，不透露對方是別的租戶、沒 tenant_id 還是平台帳號；
 * 也不動對方任何資料。
 */
function assertOwnedByTenant(user: AuthUserLite, tenantId: string): void {
  if (isPlatformAdminEmail(user.email) || !belongsToTenant(user, tenantId)) {
    throw new AccountError("email_in_other_tenant", 409, OTHER_TENANT_MESSAGE)
  }
}

/**
 * 依 email 決定該寄 invite 還是 recovery，並確保 auth user 屬於本租戶且尚未
 * 綁到本租戶其他員工列。回傳的 `fresh` 表示 auth user 是這次新建的（呼叫端
 * 之後若寫 employees 失敗要把它刪掉，避免留下孤兒帳號）。
 *
 * 既有帳號只在 `app_metadata.tenant_id` 已經是本租戶時才回 recovery（呼叫端接著
 * 把它綁到 `user_id is null` 的那一列）；tenant_id 為空／不同、或 email 在
 * PLATFORM_ADMIN_EMAILS → 409 `email_in_other_tenant`，且**不改寫**對方的
 * app_metadata。白名單 email 連「尚無帳號」都擋——否則租戶 HR 能建出一個
 * 白名單 email 的帳號，直接變成平台操作員。
 */
export async function resolveAuthUserForEmail(
  tenantId: string,
  email: string,
): Promise<LinkToken & { fresh: boolean }> {
  // 先擋白名單，連 recovery token 都不替平台操作員產生。
  if (isPlatformAdminEmail(email)) throw new AccountError("email_in_other_tenant", 409, OTHER_TENANT_MESSAGE)
  // 順序刻意：查帳號（無副作用）→ 驗歸屬 → 驗綁定 → **最後**才 generateLink。
  // 2026-09-20 前是先 generateLink 再驗歸屬，別租戶的 email 被拿來試一次，
  // 對方帳號的 recovery token 就被輪替一次。
  const found = await findAuthUserByEmail(email)
  if (found) {
    assertOwnedByTenant(found, tenantId)
    const { data: bound, error: boundErr } = await supabaseAdmin
      .from("employees")
      .select("id, name")
      .eq("tenant_id", tenantId)
      .eq("user_id", found.id)
      .maybeSingle()
    if (boundErr) throw new Error(`resolveAuthUserForEmail (bound): ${boundErr.message}`)
    if (bound) {
      throw new AccountError("email_already_bound", 409, `此 Email 已綁定員工「${bound.name as string}」`)
    }
    const existing = await recoveryLinkFor(email)
    if (!existing) throw new AccountError("auth_user_missing", 409, "登入帳號在查詢後消失，請重試")
    return { ...existing, fresh: false }
  }
  const created = await inviteLinkFor(email, tenantId)
  return { ...created, fresh: true }
}

/**
 * 把 auth user 綁到員工列（只綁 `user_id is null` 的列；同時清 must_change_password，
 * 因為 invite／recovery 路徑是員工自己設密碼）。撞到 employees_user_id_uq → 409。
 */
export async function bindEmployeeUser(opts: {
  tenantId: string
  employeeId: string
  userId: string
  extra?: Record<string, unknown>
  actorEmpId?: string | null
  context: string
}): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from("employees")
    .update({ user_id: opts.userId, must_change_password: false, ...(opts.extra ?? {}) })
    .eq("tenant_id", opts.tenantId)
    .eq("id", opts.employeeId)
    .is("user_id", null)
    .select("id")
    .maybeSingle()
  if (error) {
    if (error.code === "23505") throw new AccountError("user_already_bound", 409, "此帳號已綁定其他員工")
    throw new Error(`bindEmployeeUser: ${error.message}`)
  }
  if (!data) throw new AccountError("already_bound", 409, "此員工已綁定登入帳號")
  await writeAuditLog({
    tenantId: opts.tenantId,
    tableName: "employees",
    recordId: opts.employeeId,
    action: "UPDATE",
    oldRow: { user_id: null },
    newRow: { user_id: opts.userId, must_change_password: false, ...(opts.extra ?? {}) },
    actorEmpId: opts.actorEmpId ?? null,
    context: opts.context,
  })
}

/* ── 信件 ─────────────────────────────────────────────────────────── */

export interface DeliverInput {
  to: string
  name: string | null
  type: LinkType
  hashedToken: string
  dryRun: boolean
  appName?: string | null
}

export interface DeliverResult {
  sent: boolean
  dryRun: boolean
  type: LinkType
  /** 只在 dryRun 回傳（HR 複製後手動轉交）。 */
  link?: string
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

export function composeMail(input: { name: string | null; type: LinkType; link: string; appName?: string | null }) {
  const app = input.appName?.trim() || DEFAULT_APP_NAME
  const greeting = input.name ? `${input.name} 您好：` : "您好："
  const isInvite = input.type === "invite"
  const subject = isInvite ? "亞斯特系統帳號啟用" : "亞斯特系統重設密碼"
  const lead = isInvite
    ? `HR 已為您在「${app}」建立登入帳號，請點下方連結設定您的登入密碼：`
    : `我們收到了重設「${app}」登入密碼的請求，請點下方連結設定新密碼：`
  const tail = isInvite
    ? "連結 24 小時內有效；逾期請洽 HR 重新寄送邀請信。"
    : "連結 24 小時內有效；若您沒有提出這項請求，請忽略此信，密碼不會被更動。"
  const text = [greeting, "", lead, "", input.link, "", tail, "", "此信由系統自動寄出，請勿直接回覆。"].join("\n")
  const html = [
    `<div style="font-family:-apple-system,'Noto Sans TC',sans-serif;font-size:15px;line-height:1.7;color:#1f2937">`,
    `<p>${escapeHtml(greeting)}</p>`,
    `<p>${escapeHtml(lead)}</p>`,
    `<p><a href="${escapeHtml(input.link)}" style="display:inline-block;padding:10px 18px;background:#1F4E79;color:#fff;border-radius:6px;text-decoration:none">${isInvite ? "設定密碼並啟用帳號" : "設定新密碼"}</a></p>`,
    `<p style="font-size:13px;color:#6b7280">按鈕無法點擊時，請複製下列網址到瀏覽器開啟：<br><a href="${escapeHtml(input.link)}">${escapeHtml(input.link)}</a></p>`,
    `<p style="font-size:13px;color:#6b7280">${escapeHtml(tail)}</p>`,
    `<p style="font-size:12px;color:#9ca3af">此信由系統自動寄出，請勿直接回覆。</p>`,
    `</div>`,
  ].join("")
  return { subject, text, html }
}

export async function deliverAccountLink(input: DeliverInput): Promise<DeliverResult> {
  const link = buildSetPasswordLink(input.hashedToken, input.type)
  const dryRun = input.dryRun || !isMailConfigured()
  if (dryRun) {
    return { sent: false, dryRun: true, type: input.type, link }
  }
  const mail = composeMail({ name: input.name, type: input.type, link, appName: input.appName })
  await sendMail({ to: input.to, ...mail })
  return { sent: true, dryRun: false, type: input.type }
}

async function tenantAppName(tenantId: string): Promise<string | null> {
  const { data } = await supabaseAdmin.from("tenants").select("name, branding").eq("id", tenantId).maybeSingle()
  const branding = (data?.branding as Record<string, unknown> | null) ?? null
  const appName = branding?.appName
  if (typeof appName === "string" && appName.trim()) return appName.trim()
  return (data?.name as string | null) ?? null
}

/* ── 單筆：邀請 / 重設 ─────────────────────────────────────────────── */

export interface EmployeeAccountRow {
  id: string
  user_id: string | null
  name: string
}

export interface LinkOutcome extends DeliverResult {
  email: string
  /** created＝新建員工列；bound＝既有列綁上帳號；existing＝本來就有帳號（只寄信）。 */
  action: "created" | "bound" | "existing"
}

async function profileEmail(tenantId: string, employeeId: string): Promise<string | null> {
  const { data } = await supabaseAdmin
    .from("employee_profiles")
    .select("company_email, personal_email")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .maybeSingle()
  const company = (data?.company_email as string | null)?.trim()
  const personal = (data?.personal_email as string | null)?.trim()
  return company || personal || null
}

/**
 * 對一位員工寄帳號信：已綁帳號 → recovery；未綁但 email 已有本租戶的 auth user →
 * 綁上後 recovery；都沒有 → invite（建 auth user、回填 user_id）。`forceRecovery`
 * （HR 的「寄重設密碼信」）對沒帳號的員工回 409 no_account，不會偷建帳號。
 *
 * 已綁帳號的那條路也要驗 `app_metadata.tenant_id === tenantId` 且 email 不在平台
 * 白名單——employees.user_id 若被指到別人的帳號（資料層被動手腳），不能因為
 * 「列在本租戶」就替它發 recovery 連結。
 */
export async function sendEmployeeAccountLink(opts: {
  tenantId: string
  employee: EmployeeAccountRow
  email?: string | null
  dryRun?: boolean
  forceRecovery?: boolean
  /**
   * 未綁帳號的列一定要由呼叫者明確給收件信箱（`email`），不退回 My Data 的公司／私人信箱。
   * 用在受保護帳號（老闆、解鎖人、hr_admin、platform_admin）：HR 能改 My Data 的信箱，若邀請信照那個信箱寄，
   * HR 先把信箱改成自己的，老闆再按「寄邀請信」，連結就寄到 HR 手上、帳號被 HR 接管。
   */
  requireExplicitEmail?: boolean
  actorEmpId?: string | null
  context: string
}): Promise<LinkOutcome> {
  const { tenantId, employee } = opts
  const appName = await tenantAppName(tenantId)

  if (employee.user_id) {
    const { data, error } = await supabaseAdmin.auth.admin.getUserById(employee.user_id)
    if (error || !data.user) throw new AccountError("auth_user_missing", 409, "員工綁定的登入帳號已不存在")
    const email = data.user.email ?? null
    if (!email) throw new AccountError("no_email", 409, "登入帳號沒有 Email")
    // 先驗歸屬再產 token：不替不屬於本租戶的帳號產生任何 recovery token。
    assertOwnedByTenant(liteUser(data.user), tenantId)
    const token = await recoveryLinkFor(email)
    if (!token) throw new AccountError("auth_user_missing", 409, "員工綁定的登入帳號已不存在")
    const delivered = await deliverAccountLink({
      to: email,
      name: employee.name,
      type: "recovery",
      hashedToken: token.hashedToken,
      dryRun: !!opts.dryRun,
      appName,
    })
    await writeAuditLog({
      tenantId,
      tableName: "employees",
      recordId: employee.id,
      action: "UPDATE",
      newRow: { account_link: "recovery", sent: delivered.sent, dryRun: delivered.dryRun },
      actorEmpId: opts.actorEmpId ?? null,
      context: opts.context,
    })
    return { ...delivered, email, action: "existing" }
  }

  if (opts.forceRecovery) throw new AccountError("no_account", 409, "此員工尚未綁定登入帳號")
  if (opts.requireExplicitEmail && !opts.email?.trim()) {
    throw new AccountError(
      "email_required",
      400,
      "這是老闆、HR、平台管理員或老闆指定的人：寄邀請信前請明確輸入收件信箱（不使用 My Data 裡的信箱）",
    )
  }

  const email = opts.email?.trim().toLowerCase() || (await profileEmail(tenantId, employee.id))
  if (!email) throw new AccountError("no_email", 409, "此員工沒有 Email（請在 My Data 填公司或私人信箱，或在邀請時指定）")

  const resolved = await resolveAuthUserForEmail(tenantId, email)
  try {
    await bindEmployeeUser({
      tenantId,
      employeeId: employee.id,
      userId: resolved.user.id,
      actorEmpId: opts.actorEmpId,
      context: opts.context,
    })
  } catch (err) {
    if (resolved.fresh) await supabaseAdmin.auth.admin.deleteUser(resolved.user.id)
    throw err
  }
  const delivered = await deliverAccountLink({
    to: email,
    name: employee.name,
    type: resolved.type,
    hashedToken: resolved.hashedToken,
    dryRun: !!opts.dryRun,
    appName,
  })
  return { ...delivered, email, action: "bound" }
}

/* ── 批次：CSV ─────────────────────────────────────────────────────── */

export interface BulkRowResult {
  line: number
  name: string | null
  email: string | null
  action: "created" | "bound" | "skipped"
  type?: LinkType
  sent?: boolean
  link?: string
  warning?: string
  error?: string
}

export interface BulkInviteSummary {
  created: number
  bound: number
  invited: number
  sent: number
  skipped: number
  dryRun: boolean
  errors: Array<{ line: number; error: string }>
  rows: BulkRowResult[]
}

const squashName = (v: string) => v.replace(/\s+/g, "").toLowerCase()
const sameName = (a: string, b: string) => squashName(a) === squashName(b)

interface EmployeeLite {
  id: string
  name: string
  emp_no: string | null
  user_id: string | null
  dept_id: string | null
  hire_date: string | null
  status: string
  role: string
}

const HEADER_ALIASES: Record<string, string> = {
  name: "name",
  姓名: "name",
  email: "email",
  "e-mail": "email",
  信箱: "email",
  empno: "empNo",
  emp_no: "empNo",
  工號: "empNo",
  deptname: "deptName",
  dept: "deptName",
  部門: "deptName",
  單位: "deptName",
  employmenttype: "employmentType",
  employment_type: "employmentType",
  身分類別: "employmentType",
  hiredate: "hireDate",
  hire_date: "hireDate",
  到職日: "hireDate",
  role: "role",
  角色: "role",
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * 批次建立帳號（CSV）。
 *
 * 權限邊界（2026-10-11，services/privileged-accounts.ts），**在建任何 auth 帳號、輪替任何 token 之前**：
 *   • CSV 任何一列的角色欄是 platform_admin → 只有 platform_admin 能指派，否則整份 CSV 丟 PrivilegeError
 *     （403 `platform_admin_required`），一列都不處理（不留下做到一半的批次）；
 *   • 綁到既有的未綁帳號列，而那一列是受保護帳號（老闆、老闆指定的解鎖人、hr_admin、platform_admin）→
 *     只有老闆或 platform_admin 能綁，否則該列 skipped（`not_boss: …`），其餘列照常——不然 HR 填一個自己的
 *     Email 就能認領「尚未開通的老闆列」。
 * 操作者由 `actorEmpId` 查角色；沒帶（系統呼叫）視為沒有特權。
 */
export async function bulkInviteFromCsv(opts: {
  tenantId: string
  csv: string
  dryRun?: boolean
  /**
   * 後台「新增員工」單筆邀請（2026-12-27）：填的是新人的工號，命中既有員工時姓名也要相同才綁定，
   * 不同人就擋下，避免把新人的帳號綁到別人身上；比對不分大小寫。批次匯入不帶，仍以工號為準。
   */
  singleCreate?: boolean
  /** 新建員工的所屬公司（呼叫端已驗證）；undefined＝照預設規則。 */
  companyId?: string | null
  actorEmpId?: string | null
  context: string
}): Promise<BulkInviteSummary> {
  const { tenantId } = opts
  const table = parseCsv(opts.csv)
  const headerIdx = table.findIndex((r) => r.length > 0)
  if (headerIdx < 0) throw new AccountError("empty_csv", 400, "CSV 沒有內容")
  const headers = table[headerIdx].map((h) => HEADER_ALIASES[h.trim().toLowerCase()] ?? h.trim())
  if (!headers.includes("name") || !headers.includes("email")) {
    throw new AccountError("invalid_header", 400, "表頭至少要有 name 與 email 兩欄")
  }
  // 同一個欄位不能出現兩次（`role` 與別名 `角色` 算同一欄）：兩欄都有值時會以後面的覆蓋前面的，權限檢查與實際寫入看到的
  // 就可能是不同欄——曾經因此能用「第一欄 employee、第二欄 platform_admin」繞過 platform_admin 的檢查。
  const knownKeys = new Set(Object.values(HEADER_ALIASES))
  const repeated = headers.find((h, i) => knownKeys.has(h) && headers.indexOf(h) !== i)
  if (repeated) {
    throw new AccountError("invalid_header", 400, `表頭有重複的欄位：${repeated}（中文與英文別名算同一欄）`)
  }
  // 一列的欄位 → 物件（空白欄略過）。權限檢查與逐列處理用同一份，檢查看到的就是要寫入的。
  const rawOf = (cells: string[]): Record<string, string> => {
    const raw: Record<string, string> = {}
    headers.forEach((h, col) => {
      const v = (cells[col] ?? "").trim()
      if (v) raw[h] = v
    })
    return raw
  }

  const [{ data: empRows, error: empErr }, { data: deptRows, error: deptErr }, policy, actor] = await Promise.all([
    supabaseAdmin
      .from("employees")
      .select("id, name, emp_no, user_id, dept_id, hire_date, status, role")
      .eq("tenant_id", tenantId),
    supabaseAdmin.from("departments").select("id, name").eq("tenant_id", tenantId),
    loadPeriodUnlockPolicy(tenantId),
    loadActor(tenantId, opts.actorEmpId),
  ])
  if (empErr) throw new Error(`bulk-invite (employees): ${empErr.message}`)
  if (deptErr) throw new Error(`bulk-invite (departments): ${deptErr.message}`)
  const employees = (empRows ?? []) as EmployeeLite[]
  const deptByName = new Map<string, string>()
  for (const d of deptRows ?? []) deptByName.set((d.name as string).trim(), d.id as string)

  // 任何一列要寫入的角色是 platform_admin 而操作者不是 platform_admin → 整份拒絕（先於任何副作用）。
  for (let i = headerIdx + 1; i < table.length; i++) {
    if (table[i].length === 0) continue
    if (normalizeRole(rawOf(table[i]).role) === PLATFORM_ADMIN_ROLE) assertCanAssignRole(actor, PLATFORM_ADMIN_ROLE)
  }

  const appName = await tenantAppName(tenantId)
  // 新建員工的所屬公司（0072）：整份共用一次查詢——恰好一家啟用中公司 → 帶入；否則未指派；未套 0072 不帶欄位。
  // 綁定既有員工（action=bound）不動他原本的公司。
  const newEmployeeCompany = companyInsertPatch(opts.companyId !== undefined ? opts.companyId : await defaultCompanyIdForNewEmployee(tenantId))
  const dryRun = !!opts.dryRun || !isMailConfigured()
  const summary: BulkInviteSummary = {
    created: 0,
    bound: 0,
    invited: 0,
    sent: 0,
    skipped: 0,
    dryRun,
    errors: [],
    rows: [],
  }

  const skip = (line: number, name: string | null, email: string | null, error: string) => {
    summary.skipped += 1
    summary.errors.push({ line, error })
    summary.rows.push({ line, name, email, action: "skipped", error })
  }

  for (let i = headerIdx + 1; i < table.length; i++) {
    const cells = table[i]
    if (cells.length === 0) continue
    const line = i + 1
    const raw = rawOf(cells)
    const name = raw.name ?? null
    const email = raw.email?.toLowerCase() ?? null
    try {
      if (!name) {
        skip(line, name, email, "name 必填")
        continue
      }
      if (!email || !EMAIL_RE.test(email)) {
        skip(line, name, email, "email 必填且須為有效格式")
        continue
      }
      if (raw.hireDate && !DATE_RE.test(raw.hireDate)) {
        skip(line, name, email, "hireDate 須為 YYYY-MM-DD")
        continue
      }
      const empNo = raw.empNo ?? null
      let warning: string | undefined
      let deptId: string | null = null
      if (raw.deptName) {
        deptId = deptByName.get(raw.deptName) ?? null
        if (!deptId) warning = `dept_not_found: 找不到部門「${raw.deptName}」，已留空`
      }

      // ── 找既有列：工號 → 唯一同名 → 新建 ──
      let target: EmployeeLite | null = null
      if (empNo) {
        const hits = opts.singleCreate
          ? employees.filter((e) => normalizeEmpNo(e.emp_no) === normalizeEmpNo(empNo))
          : employees.filter((e) => e.emp_no === empNo)
        const free = hits.filter((e) => !e.user_id && (!opts.singleCreate || sameName(e.name, name)))
        if (opts.singleCreate && free.length === 0 && hits.length > 0) {
          skip(line, name, email, `emp_no_taken: 工號 ${empNo} 已經有人使用，請換一個`)
          continue
        }
        if (free.length === 1) target = free[0]
        else if (free.length > 1) {
          skip(line, name, email, `ambiguous_emp_no: 工號 ${empNo} 有 ${free.length} 列未綁帳號`)
          continue
        } else if (hits.length > 0) {
          skip(line, name, email, `emp_no_already_bound: 工號 ${empNo} 的員工已有登入帳號`)
          continue
        }
      }
      if (!target) {
        const namesakes = employees.filter((e) => e.name === name && !e.user_id && e.status === "active")
        if (namesakes.length === 1) target = namesakes[0]
        else if (namesakes.length > 1) {
          skip(line, name, email, `ambiguous_name: 有 ${namesakes.length} 位同名且未綁帳號的員工，請補工號`)
          continue
        }
      }

      // 權限邊界：綁到受保護的既有列要老闆或 platform_admin；先於 resolveAuthUserForEmail（它會建帳號／輪替 recovery token）。
      if (target) {
        const account = { id: target.id, role: target.role }
        if (isProtectedAccount(account, policy) && !(actor && canManageCredentialsOf(actor, account, policy))) {
          skip(line, name, email, `not_boss: ${CREDENTIALS_MESSAGE}`)
          continue
        }
      }

      const resolved = await resolveAuthUserForEmail(tenantId, email)
      let action: "created" | "bound"
      try {
        if (target) {
          // 只補空值，不覆蓋既有資料。
          const extra: Record<string, unknown> = {}
          if (empNo && !target.emp_no) extra.emp_no = empNo
          if (deptId && !target.dept_id) extra.dept_id = deptId
          if (raw.hireDate && !target.hire_date) extra.hire_date = raw.hireDate
          await bindEmployeeUser({
            tenantId,
            employeeId: target.id,
            userId: resolved.user.id,
            extra,
            actorEmpId: opts.actorEmpId,
            context: opts.context,
          })
          target.user_id = resolved.user.id
          if (extra.emp_no) target.emp_no = extra.emp_no as string
          action = "bound"
        } else {
          const insert = {
            tenant_id: tenantId,
            user_id: resolved.user.id,
            name,
            role: canonicalRole(raw.role ?? "employee"),
            dept_id: deptId,
            emp_no: empNo,
            employment_type: raw.employmentType ?? "regular",
            hire_date: raw.hireDate ?? null,
            status: "active",
            must_change_password: false,
            ...newEmployeeCompany,
          }
          const { data: created, error: insErr } = await supabaseAdmin
            .from("employees")
            .insert(insert)
            .select("id")
            .single()
          if (insErr || !created) {
            if (insErr?.code === "23505") throw new AccountError("user_already_bound", 409, "此帳號已綁定其他員工")
            throw new Error(`bulk-invite insert: ${insErr?.message}`)
          }
          const employeeId = created.id as string
          employees.push({
            id: employeeId,
            name,
            emp_no: empNo,
            user_id: resolved.user.id,
            dept_id: deptId,
            hire_date: raw.hireDate ?? null,
            status: "active",
            role: insert.role,
          })
          await writeAuditLog({
            tenantId,
            tableName: "employees",
            recordId: employeeId,
            action: "INSERT",
            newRow: insert,
            actorEmpId: opts.actorEmpId ?? null,
            context: opts.context,
          })
          await recordHire(tenantId, employeeId, { hireDate: raw.hireDate, deptId })
          action = "created"
        }
      } catch (err) {
        if (resolved.fresh) await supabaseAdmin.auth.admin.deleteUser(resolved.user.id)
        throw err
      }

      if (action === "created") summary.created += 1
      else summary.bound += 1
      summary.invited += 1

      const row: BulkRowResult = { line, name, email, action, type: resolved.type, warning }
      try {
        const delivered = await deliverAccountLink({
          to: email,
          name,
          type: resolved.type,
          hashedToken: resolved.hashedToken,
          dryRun,
          appName,
        })
        row.sent = delivered.sent
        if (delivered.link) row.link = delivered.link
        if (delivered.sent) summary.sent += 1
      } catch (err) {
        // 列已建立／綁定，只是信沒寄出：保留 action，另外回報錯誤。
        const msg = err instanceof Error ? err.message : "mail_failed"
        row.sent = false
        row.error = `mail_failed: ${msg}`
        summary.errors.push({ line, error: row.error })
      }
      summary.rows.push(row)
    } catch (err) {
      const msg = err instanceof AccountError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : "failed"
      skip(line, name, email, msg)
    }
  }

  return summary
}

/* ── 忘記密碼（未登入） ─────────────────────────────────────────────── */

/** 同一 email 60 秒內只處理一次。節流狀態在 DB（rate_limits，sql/0035），跨 instance 有效。 */
const FORGOT_WINDOW_SECONDS = 60

async function allowForgot(email: string): Promise<boolean> {
  const key = `forgot:${createHash("sha256").update(email).digest("hex")}`
  const { data, error } = await supabaseAdmin.rpc("rate_limit_touch", { p_key: key, p_window_seconds: FORGOT_WINDOW_SECONDS })
  if (error) throw new Error(`rate_limit_touch: ${error.message}`)
  return data === true
}

export interface PasswordResetOutcome {
  sent: boolean
  found: boolean
  throttled: boolean
  /** 通過歸屬檢查、進入寄信流程（dryRun 時 sent 仍為 false）。 */
  eligible: boolean
}

/**
 * 找得到帳號、**且**帳號有 `app_metadata.tenant_id`、**且**該租戶的 employees 有一列
 * 綁著這個 user_id，才寄 recovery；平台操作員白名單 email 一律不寄。其餘
 * （不存在、無 tenant_id、租戶沒綁、白名單）都靜默不寄。同一 email 60 秒內只寄
 * 一次。回傳值只給呼叫端做 log／測試用，端點一律回 `{ ok: true }`，不透露帳號
 * 是否存在、也不透露為什麼沒寄。
 */
export async function requestPasswordReset(emailRaw: string): Promise<PasswordResetOutcome> {
  const email = emailRaw.trim().toLowerCase()
  if (!(await allowForgot(email))) return { sent: false, found: false, throttled: true, eligible: false }

  // 平台操作員不走這條（沒有 tenant_id、沒有 employees 列）；連 token 都不產生。
  if (isPlatformAdminEmail(email)) return { sent: false, found: false, throttled: false, eligible: false }

  // 先查（無副作用）、確認有資格寄，最後才產 recovery token——
  // 不然「不存在／沒 tenant／沒綁定」這些不會寄信的情況也會白白輪替對方的 token。
  const found = await findAuthUserByEmail(email)
  if (!found) return { sent: false, found: false, throttled: false, eligible: false }
  const tenantId = found.appMetadata.tenant_id
  if (typeof tenantId !== "string" || !tenantId) {
    return { sent: false, found: true, throttled: false, eligible: false }
  }
  const { data: bound, error: boundErr } = await supabaseAdmin
    .from("employees")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("user_id", found.id)
    .maybeSingle()
  if (boundErr) throw new Error(`requestPasswordReset (bound): ${boundErr.message}`)
  if (!bound) return { sent: false, found: true, throttled: false, eligible: false }

  const token = await recoveryLinkFor(email)
  if (!token) return { sent: false, found: false, throttled: false, eligible: false }

  const appName = await tenantAppName(tenantId)
  const delivered = await deliverAccountLink({
    to: email,
    name: null,
    type: "recovery",
    hashedToken: token.hashedToken,
    dryRun: false,
    appName,
  })
  if (delivered.dryRun) {
    // 沒設 RESEND_API_KEY：不寄信。連結只在 debug level 記（本機除錯用）。
    logger.warn({ email }, "forgot-password: RESEND_API_KEY not set, mail not sent (dryRun)")
    logger.debug({ link: delivered.link }, "forgot-password dryRun link")
  }
  return { sent: delivered.sent, found: true, throttled: false, eligible: true }
}

/* ── 已登入：改密碼 / 清旗標 ───────────────────────────────────────── */

/** 用舊密碼登入一次驗證身分，再以 admin 改密碼並清 must_change_password。 */
export async function changeOwnPassword(opts: {
  tenantId: string
  userId: string
  email: string
  currentPassword: string
  newPassword: string
}): Promise<void> {
  const url = process.env.SUPABASE_URL ?? ""
  const anonKey = process.env.SUPABASE_ANON_KEY ?? ""
  const anon = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await anon.auth.signInWithPassword({ email: opts.email, password: opts.currentPassword })
  if (error || !data.session || data.user?.id !== opts.userId) {
    throw new AccountError("invalid_current_password", 401, "目前密碼不正確")
  }
  // 驗證用的那個 session 立刻登出，不留多餘的 refresh token。
  await supabaseAdmin.auth.admin.signOut(data.session.access_token, "local").catch(() => undefined)

  const { error: updErr } = await supabaseAdmin.auth.admin.updateUserById(opts.userId, { password: opts.newPassword })
  if (updErr) {
    // GoTrue 擋下新密碼（太短／字元不足／在外洩名單）或與舊密碼相同 → 4xx，畫面才顯示得出中文原因，
    // 不是 500 internal_server_error（services/password-update-error.ts）。其他錯誤維持原樣往上丟（500）。
    const rejected = passwordUpdateRejectionFrom(updErr)
    if (rejected) throw new AccountError(rejected.code, rejected.status, rejected.message, rejected.extra)
    throw new Error(`changeOwnPassword: ${updErr.message}`)
  }
  await clearMustChangePassword({ tenantId: opts.tenantId, userId: opts.userId, context: "POST /me/password" })
}

/** 清掉自己的 must_change_password（只動 (tenant_id, user_id) 是本人的那一列）。 */
export async function clearMustChangePassword(opts: {
  tenantId: string
  userId: string
  context: string
}): Promise<{ employeeId: string | null; cleared: boolean }> {
  const { data: emp, error } = await supabaseAdmin
    .from("employees")
    .select("id, must_change_password")
    .eq("tenant_id", opts.tenantId)
    .eq("user_id", opts.userId)
    .maybeSingle()
  if (error) throw new Error(`clearMustChangePassword (load): ${error.message}`)
  if (!emp) return { employeeId: null, cleared: false }
  if (!emp.must_change_password) return { employeeId: emp.id as string, cleared: false }
  const { error: updErr } = await supabaseAdmin
    .from("employees")
    .update({ must_change_password: false })
    .eq("tenant_id", opts.tenantId)
    .eq("id", emp.id)
  if (updErr) throw new Error(`clearMustChangePassword (update): ${updErr.message}`)
  await writeAuditLog({
    tenantId: opts.tenantId,
    tableName: "employees",
    recordId: emp.id as string,
    action: "UPDATE",
    oldRow: { must_change_password: true },
    newRow: { must_change_password: false },
    actorEmpId: emp.id as string,
    context: opts.context,
  })
  return { employeeId: emp.id as string, cleared: true }
}
