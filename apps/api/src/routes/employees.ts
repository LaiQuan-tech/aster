import { Router, type Request, type Response, type NextFunction } from "express"
import { revokeMcpAccessSafely } from "../services/mcp/revoke.js"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireFinance, requireHrAdmin } from "../middleware/role.js"
import { requireCapability } from "../middleware/capability.js"
import { isFinanceRole, isHrRole, resolveSelf } from "../middleware/scope.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { early } from "../lib/parallel.js"
import { todayKey } from "../lib/tz.js"
import { isRealDateKey } from "../services/period-lock.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { writeAuditLog, writeAuditLogStrict } from "../services/audit.js"
import { REACTIVATE_CONTEXT } from "../services/employment-warnings.js"
import { belongsToTenant } from "../services/auth-invite.js"
import { emailsByUserId } from "../services/employee-emails.js"
import { allowWeakInitialPassword, createUserPasswordAttributes, setPasswordDirect } from "../services/password-policy.js"
import { seedHireAcknowledgements } from "../services/hire-acknowledgements.js"
import {
  assertCanAssignRole,
  assertCanChangeRole,
  assertCanChangeStatus,
  assertCanManageCredentials,
  assertNotLastAdmin,
  canonicalRole,
  isPlatformAdminPromotion,
  type PrivilegeCaller,
} from "../services/privileged-accounts.js"
import { isPlatformAdminEmail } from "../middleware/platform.js"
import { employeesHavePersonalSettings } from "../services/employee-shifts.js"
import { normalizeEmployeeFeatures } from "../services/employee-features.js"
import { canGrantGroupFinancials } from "../services/financial-visibility.js"
import { loadProjectBossEmpId } from "../services/project-scope.js"
import { employeesHaveCompany } from "../lib/schema-compat.js"
import { checkProjectCompany, loadTenantCompanies } from "../services/project-company.js"
import { recordDeptChange, recordHire, type JobHistoryOutcome } from "../services/job-history-auto.js"
import { empNoTakenBody, isEmpNoTaken, normalizeEmpNo } from "../services/emp-no.js"
import { companyInsertPatch, defaultCompanyIdForNewEmployee } from "../services/employee-company.js"
import { canonicalEmployeeStatus, deriveEmploymentState } from "@hr/rules"

export const employeesRouter = Router()

const createSchema = z.object({
  email: z.string().trim().email("email must be a valid email"),
  name: z.string().trim().min(1, "name is required"),
  password: z.string().min(8, "password must be at least 8 characters"),
  role: z.string().trim().min(1).optional(),
  deptId: z.string().uuid().nullish(),
  empNo: z.string().trim().min(1).optional(),
  employmentType: z.string().trim().min(1).optional(),
  hireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), // null＝未填到職日（與 PATCH 一致）
  // 所屬公司（migration 0072）：省略＝租戶恰好一家啟用中公司時自動帶入，否則未指派；null＝明確未指派。
  companyId: z.string().uuid().nullable().optional(),
})

const updateSchema = z
  .object({
    deptId: z.string().uuid().nullable().optional(),
    // 單位有變時自動記的「調部門」職務經歷生效日；省略＝今天（公司時區）。只跟 deptId 一起用，不存在員工列上。
    deptEffectiveDate: z.string().refine(isRealDateKey, "YYYY-MM-DD").optional(),
    role: z.string().trim().min(1).optional(),
    // status＝帳號／權限開關，只認 active/inactive（舊同義字 terminated 等收斂成
    // inactive，見 @hr/rules canonicalEmployeeStatus）；認不得的值擋下，
    // 不要存進去變成「打錯字就默默停用權限」的怪狀態。在職階段由日期推導，不存。
    status: z
      .string()
      .trim()
      .min(1)
      .transform((v, ctx) => {
        const canonical = canonicalEmployeeStatus(v)
        if (!canonical) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "status must be active or inactive" })
          return z.NEVER
        }
        return canonical
      })
      .optional(),
    name: z.string().trim().min(1).optional(),
    empNo: z.string().trim().min(1).nullable().optional(),
    employmentType: z.string().trim().min(1).optional(),
    hireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    terminatedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    // 2026-10-13 員工個人設定（migration 0068）：個人預設班別（null＝依公司規則／彈性上班）與功能開關。
    defaultShiftId: z.string().uuid().nullable().optional(),
    features: z
      .object({
        wfhPunch: z.boolean().optional(),
        // 2026-12-24 不提示遲到理由（遲到照算，只是不強制填）。
        skipLateReason: z.boolean().optional(),
        noNightPremium: z.boolean().optional(),
        // 2026-12-11 勞健保自付額由公司負擔（薪資列顯示 0、備註寫金額）。
        employerPaysInsurance: z.boolean().optional(),
        // 2026-12-24 不適用就業保險（勞保費不含就保；例：雇主。已領勞保老年給付者要把勞保設為不在本公司投保）。
        employmentInsuranceExempt: z.boolean().optional(),
        // 2026-12-11 凌晨 00–06 全額 ×2、取代加班倍率（預設關；services/employee-features.ts applyNightPolicy）。
        earlyMorningDouble: z.boolean().optional(),
        // 2026-12-11 個人加班最低門檻（分鐘；null＝清除、照公司規則 overtime.rounding.minimumMinutes）。
        overtimeMinimumMinutes: z.number().int().min(0).max(480).nullable().optional(),
        // 一例一休個人例假／休息日（0＝週日…6＝週六）；null＝清除、回到公司設定（services/day-type.ts）。
        regularLeaveWeekday: z.number().int().min(0).max(6).nullable().optional(),
        restDayWeekday: z.number().int().min(0).max(6).nullable().optional(),
        // 2026-10-26 可看集團財務：只有老闆／platform_admin 能改（HR 帶這個鍵 → 403 group_financials_grant_forbidden）。
        seeGroupFinancials: z.boolean().optional(),
      })
      .strict()
      .optional(),
    // 2026-10-25 員工所屬公司（migration 0072）：null＝未指派（集團總覽另列、人事成本不分攤）。
    companyId: z.string().uuid().nullable().optional(),
  })
  .refine((b) => Object.keys(b).some((k) => k !== "deptEffectiveDate"), { message: "no fields to update" })

/** POST /employees/assign-company：一次把多位員工指派到同一家公司（companyId null＝改回未指派）。 */
const assignCompanySchema = z.object({
  // 上限 200：id 清單放在 PostgREST 的 URL（每個 uuid 約 39 字元），200 個約 8 KB，再多會撞反向代理的網址長度上限。
  employeeIds: z.array(z.string().uuid()).min(1, "employeeIds is required").max(200),
  companyId: z.string().uuid().nullable(),
})

const SCHEMA_NOT_READY_COMPANY = { error: "schema_not_ready", detail: "employees.company_id (migration 0072)" } as const

const resetPasswordSchema = z.object({
  // 帶了＝管理員指定這組密碼（後台「設定密碼」）；未帶則後端產生隨機暫時密碼。長度下限與建帳號一致。
  password: z.string().min(8, "password must be at least 8 characters").optional(),
})

/** 產生一組人類可讀但夠強的隨機密碼（供 HR 配發）。 */
function generatePassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"
  const bytes = crypto.getRandomValues(new Uint8Array(14))
  let out = ""
  for (const b of bytes) out += alphabet[b % alphabet.length]
  return `Aster-${out}`
}

/**
 * 薪資條件類的個人開關（2026-12-11 驗收）：會影響本人領多少，非 HR 角色（會計）的員工列表拿掉、任何人都不能改自己的。
 * employerPaysInsurance 另外只有老闆／platform_admin 能改（employerPaysInsuranceGrant）。
 */
export const PAY_FEATURE_KEYS = ["employerPaysInsurance", "employmentInsuranceExempt", "earlyMorningDouble", "overtimeMinimumMinutes", "noNightPremium"] as const
type PayFeatureKey = (typeof PAY_FEATURE_KEYS)[number]

/** 非 HR 角色看員工列表：拿掉薪資條件類的個人開關（PAY_FEATURE_KEYS）。純函式。 */
export function withoutPayFeatures<F extends object>(f: F): Omit<F, PayFeatureKey> {
  const out = { ...f } as Record<string, unknown>
  for (const k of PAY_FEATURE_KEYS) delete out[k]
  return out as Omit<F, PayFeatureKey>
}

/** PATCH 帶了薪資條件類開關、而且改的是自己 → 403 body；否則 null。純函式。 */
export function selfPayFeatureChange(
  callerEmpId: string | null | undefined,
  targetEmpId: string,
  features: Record<string, unknown> | undefined,
): { error: string; message: string } | null {
  if (!features || !callerEmpId || callerEmpId.toLowerCase() !== targetEmpId.toLowerCase()) return null
  const touched = PAY_FEATURE_KEYS.filter((k) => features[k] !== undefined)
  if (touched.length === 0) return null
  return { error: "pay_feature_self_forbidden", message: "不能替自己設定薪資相關的個人開關（凌晨加班、加班門檻、夜間加給、勞健保負擔、就業保險）" }
}

/**
 * 能不能改某員工的「勞健保自付額由公司負擔」：老闆／platform_admin 才行，且不能改自己。可以＝null；不行＝403 body。純函式。
 */
export function employerPaysInsuranceGrant(
  caller: PrivilegeCaller | null,
  targetEmpId: string,
  bossEmpId: string | null | undefined,
  label = "勞健保自付額由公司負擔",
): { error: string; message: string } | null {
  if (!caller || !canGrantGroupFinancials(caller, bossEmpId)) {
    return { error: "employer_pays_insurance_forbidden", message: `只有平台管理員（老闆）可以設定「${label}」` }
  }
  if (caller.id.toLowerCase() === targetEmpId.toLowerCase()) {
    return { error: "employer_pays_insurance_self_forbidden", message: `不能替自己設定「${label}」` }
  }
  return null
}

/** 呼叫者的 {id, role}（權限邊界要看是不是老闆／platform_admin，見 services/privileged-accounts.ts）；查無回 null。 */
async function callerOf(req: Request, tenantId: string): Promise<PrivilegeCaller | null> {
  const userId = req.auth?.userId
  const self = userId ? await resolveSelf(tenantId, userId) : null
  return self ? { id: self.id, role: self.role, active: self.active } : null
}

/**
 * GET /employees 可選帶出的個資欄位（`?include=profile`，僅 HR／平台管理員／會計）：
 * `employee_profiles` 欄名 → 回應鍵名（camelCase，與 PUT /employees/:empId/profile 的請求鍵一致）。
 * 全部是個資或金融帳號，**只有**下面 GET handler 的財務層分支會讀、會回。
 * 這七欄是財務層共用的；HR／平台管理員另外多 HR_PROFILE_EXTRA_FIELDS 兩欄。
 */
// 2026-12-27 會計最小權限：只給付款需要的匯款帳戶四欄，不給身分證／戶籍地／生日。
const PROFILE_EXTRA_FIELDS = {
  bank_code: "bankCode",
  bank_name: "bankName",
  bank_account: "bankAccount",
  account_holder: "accountHolder",
} as const
const HR_IDENTITY_FIELDS = {
  id_number: "idNumber",
  registered_address: "registeredAddress",
  birthday: "birthday",
} as const

/**
 * 只有 HR／平台管理員多拿的欄位：第二、三證號（薪資作業頁的證號搜尋要用）。單人的
 * GET /employees/:empId/profile（routes/employee-profile.ts 的 authorize）只給本人或 HR，
 * 看別人的第二、三證號本來就只限 HR（本人只看得到自己的）；清單照同一個權限矩陣——會計拿得到第一證號（上面七欄之一），
 * 第二、三證號整組不給、連 select 都不讀。
 */
const HR_PROFILE_EXTRA_FIELDS = {
  id_number2: "idNumber2",
  id_number3: "idNumber3",
} as const

/** HR／平台管理員的有效欄位對照：共用七欄＋第二、三證號。 */
const HR_PROFILE_FIELDS = { ...HR_IDENTITY_FIELDS, ...PROFILE_EXTRA_FIELDS, ...HR_PROFILE_EXTRA_FIELDS }

type ProfileExtraKey =
  | (typeof PROFILE_EXTRA_FIELDS)[keyof typeof PROFILE_EXTRA_FIELDS]
  | (typeof HR_IDENTITY_FIELDS)[keyof typeof HR_IDENTITY_FIELDS]
  | (typeof HR_PROFILE_EXTRA_FIELDS)[keyof typeof HR_PROFILE_EXTRA_FIELDS]

/** 欄名 → 回應鍵名。依呼叫者角色二選一：會計＝PROFILE_EXTRA_FIELDS，HR／平台管理員＝HR_PROFILE_FIELDS。 */
type ProfileFieldMap = Readonly<Record<string, ProfileExtraKey>>

type ProfileExtras = Partial<Record<ProfileExtraKey, string | null>>

/**
 * 沒有 employee_profiles 列（或該欄是空的）的員工：欄位對照裡的鍵照樣都在、值為 null
 * （會計七個、HR／平台管理員九個）——鍵存在＝呼叫者有權限，null＝沒資料。
 */
function emptyProfileExtras(fields: ProfileFieldMap): ProfileExtras {
  return Object.fromEntries(Object.values(fields).map((key) => [key, null])) as ProfileExtras
}

/**
 * `.in("employee_id", ids)` 每批上限。PostgREST 把 id 清單放在 URL 的 query string（每個 uuid 約 39 字元），
 * 一次塞幾百個會撞反向代理的 URL 長度上限；一批 100 個（約 4 KB）安全，一般租戶就是一次查詢。
 */
const PROFILE_EXTRA_BATCH = 100

/**
 * 批次讀這批員工的個資欄位（每批一次查詢，不是每人一次）。tenant_id 條件是真正的租戶守門
 * （supabaseAdmin 繞過 RLS）。select 只列 `fields` 裡的欄（會計那份不含第二、三證號）。
 * 回傳 employee_id → `fields` 的每個鍵；沒有 profile 列的員工不在 Map 內。
 */
async function loadProfileExtras(
  tenantId: string,
  employeeIds: string[],
  fields: ProfileFieldMap,
): Promise<Map<string, ProfileExtras>> {
  const select = ["employee_id", ...Object.keys(fields)].join(", ")
  const batches: string[][] = []
  for (let i = 0; i < employeeIds.length; i += PROFILE_EXTRA_BATCH) {
    batches.push(employeeIds.slice(i, i + PROFILE_EXTRA_BATCH))
  }
  const results = await Promise.all(
    batches.map((ids) =>
      supabaseAdmin
        .from("employee_profiles")
        .select(select)
        .eq("tenant_id", tenantId)
        .in("employee_id", ids),
    ),
  )
  const byEmployee = new Map<string, ProfileExtras>()
  for (const { data, error } of results) {
    if (error) throw new Error(`GET /employees (profile extras): ${error.message}`)
    for (const row of (data ?? []) as unknown as Array<Record<string, unknown>>) {
      const extras = emptyProfileExtras(fields)
      for (const [col, key] of Object.entries(fields)) {
        const value = row[col]
        extras[key] = typeof value === "string" && value !== "" ? value : null
      }
      byEmployee.set(row.employee_id as string, extras)
    }
  }
  return byEmployee
}

/** `?include=profile`（可逗號分隔多個值）。 */
function wantsProfileExtras(query: Request["query"]): boolean {
  const raw = query.include
  return (Array.isArray(raw) ? raw : [raw]).some(
    (value) => typeof value === "string" && value.split(",").some((part) => part.trim() === "profile"),
  )
}

/**
 * 員工清單與單筆共用的讀取（GET /employees、GET /employees/:id）：租戶條件、欄位遮蔽、個資欄位只有這一份規則。
 * `employeeId` 省略＝全部；給了＝同樣的查詢多一個 id 條件，查無（含別的租戶）→ 空陣列。
 * `sensitive`＝帶了個資，回應要 no-store。
 */
async function loadEmployeeRows(
  req: Request,
  tenantId: string,
  employeeId?: string,
): Promise<{ employees: Array<Record<string, unknown>>; sensitive: boolean }> {
  // 個資分支的唯一入口：呼叫者要求了 include=profile「且」是財務層角色。
  // 欄位範圍再依角色分：會計＝共用七欄；HR／平台管理員多第二、三證號（見 HR_PROFILE_EXTRA_FIELDS）。
  let profileFields: ProfileFieldMap | null = null
  const userId = req.auth?.userId
  const self = userId ? await resolveSelf(tenantId, userId) : null
  // 「勞健保自付額由公司負擔」是薪資條件：只有 HR／平台管理員看得到這個鍵（會計等非 HR 角色拿掉，2026-12-11 驗收）。
  const canSeePayFeatures = isHrRole(self?.role)
  if (wantsProfileExtras(req.query)) {
    if (self && isFinanceRole(self.role)) {
      profileFields = isHrRole(self.role) ? HR_PROFILE_FIELDS : PROFILE_EXTRA_FIELDS
    }
  }

  // 員工個人設定（0068）：套了才多撈 default_shift_id、features（features 只吐已知鍵）。
  // 員工所屬公司（0072）：套了才多撈 company_id；公司名稱另查名冊（小表，一次查完）。
  const [personal, hasCompany] = await Promise.all([employeesHavePersonalSettings(), employeesHaveCompany()])
  // 2026-12-26 效能：員工列、公司名冊、帳號 email（auth listUsers 第 1 頁）一起發出（lib/parallel.ts early），照原順序 await。
  // 走到這裡已通過 requireFinance；個資欄位（profile extras）仍等員工列回來才查。
  const employeesP = early(() => {
    const query = supabaseAdmin
      .from("employees")
      .select(
        `id, tenant_id, user_id, name, role, dept_id, emp_no, employment_type, hire_date, terminated_at, status, created_at${personal ? ", default_shift_id, features" : ""}${hasCompany ? ", company_id" : ""}`,
      )
      .eq("tenant_id", tenantId)
    return employeeId === undefined ? query.order("created_at", { ascending: true }) : query.eq("id", employeeId)
  })
  const companiesP = hasCompany ? early(() => loadTenantCompanies(tenantId)) : null
  const emailsP = early(() =>
    emailsByUserId(
      employeesP.then((r) => ((r.data ?? []) as unknown as Array<{ user_id: string | null }>).map((row) => row.user_id).filter((id): id is string => !!id)),
    ),
  )
  const { data, error } = await employeesP

  if (error) throw new Error(`GET /employees: ${error.message}`)
  // email 在 auth.users 不在 employees 表：一次撈回本租戶員工綁定的帳號 email 補到每列，
  // user_id 為 null 或帳號已不存在 → null。
  const companyName = new Map(
    companiesP ? (await companiesP).map((c) => [c.id, c.name] as const) : [],
  )
  // employment_state：由 status＋到職日＋離職日推導的生命週期階段
  // （pre_hire/active/leaving/deactivated/terminated，@hr/rules
  // deriveEmploymentState），不存 DB；純新增欄位，舊前端忽略即可。
  // 時區讀不到就用預設台北，不要讓列表掛掉。
  const today = todayKey(await getTenantTimezone(tenantId).catch(() => "Asia/Taipei"))
  const rows: Array<Record<string, unknown>> = ((data ?? []) as unknown as Array<Record<string, unknown>>).map((row) => {
    const companyId = (row.company_id as string | null | undefined) ?? null
    return {
      ...row,
      employment_state: deriveEmploymentState(
        {
          status: (row.status as string | null | undefined) ?? null,
          hire_date: (row.hire_date as string | null | undefined) ?? null,
          terminated_at: (row.terminated_at as string | null | undefined) ?? null,
        },
        today,
      ),
      default_shift_id: (row.default_shift_id as string | null | undefined) ?? null,
      features: canSeePayFeatures ? normalizeEmployeeFeatures(row.features) : withoutPayFeatures(normalizeEmployeeFeatures(row.features)),
      // 未套 0072 → 一律 null；存的 id 不在本租戶名冊（理論上不會發生）→ 名稱 null。
      company_id: companyId,
      company_name: companyId ? (companyName.get(companyId) ?? null) : null,
    }
  })
  const [emails, extras] = await Promise.all([
    emailsP,
    profileFields
      ? loadProfileExtras(tenantId, rows.map((row) => row.id as string), profileFields)
      : Promise.resolve(null),
  ])
  // 沒有 profile 列的員工也是整組鍵、全 null；鍵集合跟著呼叫者角色的欄位對照走。
  const noProfile = profileFields ? emptyProfileExtras(profileFields) : {}
  const employees: Array<Record<string, unknown>> = rows.map((row) => ({
    ...row,
    email: row.user_id ? (emails.get(row.user_id as string) ?? null) : null,
    // 財務層＋include=profile 才展開個資；其餘情況不加任何鍵。
    ...(extras ? (extras.get(row.id as string) ?? noProfile) : {}),
  }))
  return { employees, sensitive: extras !== null }
}

/**
 * GET /employees — list this tenant's employees (HR／平台管理員／會計)。
 *
 * W4（2026-09-22 業主決策 3）：會計要填金流單據就得挑得到人（放款收款人、
 * 複委託承辦、報銷申請人…），所以**讀**人員基本資料放行到 requireFinance；
 * 建立／改角色／改狀態／重設密碼等**寫入**仍是 requireHrAdmin。本清單**預設**不含
 * 薪資、投保薪資或分潤趴數，放行不等於看得到錢。
 *
 * 個資欄位（`?include=profile`，2026-10-07）：員工管理頁要在列表顯示並列內編輯
 * 生日／身分證／戶籍地／匯款帳號（idNumber、registeredAddress、birthday、bankCode、
 * bankName、bankAccount、accountHolder，來自 employee_profiles）。
 * 薪資作業頁是第二個使用者：關鍵字搜尋與員工下拉下方的「證件號碼」原本是每位員工各打一次
 * GET /employees/:empId/profile 組出來的（1+N 個請求，業主反映後台頁面慢），改成這裡一次帶回。
 *   - **opt-in**：不帶 include 的回應跟以前完全一樣。後台其他二十幾個頁面與 ESS 的人員挑選
 *     （KPI 考核者姓名）都只是拿這支 GET 對照姓名，它們不會也不該順便拿到全員個資；
 *     只有員工管理頁與薪資作業頁帶 `?include=profile`。
 *   - **只有財務層回得出去**：路由層已有 requireFinance；handler 內再以 isFinanceRole 判一次
 *     （縱深防禦——日後有人把路由放寬成「全員可列同事」，個資欄位仍然不外流）。非財務層帶了
 *     include 也只得到不含個資的清單，整組鍵不存在。
 *   - **HR／平台管理員多兩鍵 idNumber2、idNumber3**（第二、三證號）：單人 profile 端點只給
 *     本人或 HR，看別人的第二、三證號本來就只限 HR，這裡照同一個權限矩陣——會計維持上面七鍵
 *     （見 HR_PROFILE_EXTRA_FIELDS）。
 *   - 一次批次查 employee_profiles（見 loadProfileExtras），不是每人一查。
 *
 * Tenant boundary is enforced TWICE: the API filters by res.locals.tenantId
 * (derived from the JWT) here, and DB RLS enforces it again at the row level
 * for any non-service_role access. This handler uses supabaseAdmin which
 * bypasses RLS, so the explicit tenant_id filter is the load-bearing guard.
 */
employeesRouter.get(
  "/employees",
  requireAuth,
  requireTenant,
  requireCapability("hr.employees", "view"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { employees, sensitive } = await loadEmployeeRows(req, res.locals.tenantId as string)
      // 帶了身分證／匯款帳號的回應不准被瀏覽器或中介快取落地。
      if (sensitive) res.setHeader("Cache-Control", "no-store")
      res.status(200).json({ employees })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * GET /employees/:id — 單一員工（員工內頁用，不必為了看一人把全公司名冊含個資抓下來）。
 * 權限、租戶條件、欄位遮蔽、`?include=profile` 與上面的清單完全相同（同一支 loadEmployeeRows）；
 * 查無、別的租戶、id 不是 uuid → 404 not_found。
 */
employeesRouter.get(
  "/employees/:id",
  requireAuth,
  requireTenant,
  requireCapability("hr.employees", "view"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = z.string().uuid().safeParse(req.params.id)
      const { employees, sensitive } = id.success
        ? await loadEmployeeRows(req, res.locals.tenantId as string, id.data)
        : { employees: [], sensitive: false }
      if (sensitive) res.setHeader("Cache-Control", "no-store")
      if (!employees[0]) {
        res.status(404).json({ error: "not_found" })
        return
      }
      res.status(200).json({ employee: employees[0] })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /employees — invite a new employee: create their Supabase Auth user with
 * app_metadata.tenant_id (drives the JWT → RLS), then insert the matching
 * employees row scoped to this tenant. Best-effort cleanup: if the row insert
 * fails we delete the just-created auth user so we don't leak orphaned accounts.
 *
 * 權限邊界（2026-10-11）：`role: "platform_admin"` 只有 platform_admin 能指派，其他人（含 HR）403
 * `platform_admin_required`——在建 auth 帳號**之前**檢查，被擋時不留下孤兒帳號。角色字串寫進去前統一成標準寫法
 * （canonicalRole：`Platform_Admin` 這類大小寫變體存成 platform_admin，不會變成一個沒有權限的怪角色）。
 * 平台操作員白名單（PLATFORM_ADMIN_EMAILS）的 email 不能拿來建租戶員工帳號（409 email_in_other_tenant，
 * 與邀請信流程同一個規則）——否則 HR 可以替還沒註冊的操作員 email 先建帳號、設好密碼。
 */
employeesRouter.post(
  "/employees",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = createSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { email, name, password, role, deptId, empNo, employmentType, hireDate } = parsed.data

    try {
      assertCanAssignRole(await callerOf(req, tenantId), role ?? "employee")
      // 所屬公司：在建 auth 帳號**之前**決定與驗證（被擋時不留孤兒帳號）。
      let companyId: string | null | undefined
      if (parsed.data.companyId !== undefined) {
        if (!(await employeesHaveCompany())) {
          res.status(409).json(SCHEMA_NOT_READY_COMPANY)
          return
        }
        companyId = parsed.data.companyId
        if (companyId) {
          const check = checkProjectCompany(await loadTenantCompanies(tenantId), companyId)
          if (!check.ok) {
            const { ok: _ok, ...body } = check
            res.status(400).json(body)
            return
          }
        }
      } else {
        companyId = await defaultCompanyIdForNewEmployee(tenantId)
      }
      // 工號重複先擋（資料庫沒有唯一索引；與批次邀請的 emp_no_already_bound 同樣意思），一樣在建帳號之前。
      if (empNo && (await isEmpNoTaken(tenantId, empNo))) {
        res.status(409).json(empNoTakenBody(empNo))
        return
      }
      if (isPlatformAdminEmail(email)) {
        res.status(409).json({ error: "email_in_other_tenant" })
        return
      }
      // 租戶允許簡單初始密碼時改帶 bcrypt 的 password_hash（GoTrue createUser 不對雜湊做 HIBP 檢查），
      // 否則維持明文 password（受 GoTrue 弱密碼防護）。見 services/password-policy.ts。
      const { data: created, error: userErr } = await supabaseAdmin.auth.admin.createUser({
        email,
        ...(await createUserPasswordAttributes(tenantId, password)),
        email_confirm: true,
        app_metadata: { tenant_id: tenantId },
      })
      if (userErr || !created?.user) {
        // Supabase Auth 的弱密碼／外洩密碼防護、或 email 已存在，都是呼叫方能處理的 4xx，不要包成 500。
        const code = (userErr as { code?: string } | null)?.code
        if (code === "weak_password") {
          // hint：前端據此提示「到設定 → 進階功能 → 帳號安全 開啟允許簡單初始密碼」；message 保留 GoTrue 原文。
          res.status(422).json({ error: "weak_password", message: userErr?.message, hint: "allow_weak_initial_password" })
          return
        }
        if (code === "email_exists") {
          res.status(409).json({ error: "email_exists" })
          return
        }
        next(new Error(`POST /employees: failed to create auth user: ${userErr?.message}`))
        return
      }
      const userId = created.user.id

      const { data: emp, error: empErr } = await supabaseAdmin
        .from("employees")
        .insert({
          tenant_id: tenantId,
          user_id: userId,
          name,
          role: canonicalRole(role ?? "employee"),
          dept_id: deptId ?? null,
          emp_no: empNo ?? null,
          employment_type: employmentType ?? "regular",
          hire_date: hireDate ?? null,
          status: "active",
          must_change_password: true, // HR 配發的初始密碼：首次登入強制改密碼
          ...companyInsertPatch(companyId),
        })
        .select("id")
        .single()

      if (empErr || !emp) {
        // Best-effort cleanup of the orphaned auth user.
        await supabaseAdmin.auth.admin.deleteUser(userId)
        next(new Error(`POST /employees: failed to insert employee row: ${empErr?.message}`))
        return
      }

      // 稽核（應用層補「為什麼」）：trigger 記到的 employees 列沒有 email（在 auth），這裡補上。
      await writeAuditLog({
        tenantId,
        tableName: "employees",
        recordId: emp.id as string,
        action: "INSERT",
        newRow: { name, email, role: canonicalRole(role ?? "employee"), dept_id: deptId ?? null, emp_no: empNo ?? null },
        context: "POST /employees — 建立員工帳號",
      })

      // W5：新人補簽——現行生效且需簽收的規章，到職即建待簽列。
      // 後台直接建的員工（正式租戶 19 人就是這樣建的）也要進待簽名單。best-effort，永不 throw。
      const seeded = await seedHireAcknowledgements(tenantId, emp.id as string, hireDate ?? undefined)

      const jobHistory = await recordHire(tenantId, emp.id as string, { hireDate, deptId })

      res.status(201).json({ employeeId: emp.id, userId, seeded, jobHistory })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * PATCH /employees/:id — update deptId/role/status/name/empNo/employmentType for
 * one of this tenant's employees. Tenant-scoped; 404 when the id is not in this
 * tenant.
 *
 * 權限邊界（2026-10-11）：
 *   • 把角色**變成** platform_admin 只有 platform_admin 能做（HR 不能指派，也不能升自己），其他人 403
 *     `platform_admin_required`。目標本來就是 platform_admin、帶著原值存檔（員工管理頁每次儲存都會帶 role）照常通過。
 *   • **變更受保護帳號（老闆、老闆指定的解鎖人、hr_admin、platform_admin）的角色——含降級**——只有老闆或 platform_admin
 *     （本人除外），其他人 403 `not_boss`。不擋的話 HR 可以把另一位 HR 降成一般員工、重設他的密碼、再升回去，
 *     重設密碼那條保護就白做了。角色沒變（只改姓名等）不受影響。
 *   • 角色字串寫進去前統一成標準寫法（canonicalRole）。
 *
 * 單位（deptId）真的有變 → 另寫一筆「調部門」職務經歷，回應帶 jobHistory（recorded／exists／failed；沒變就沒有這個鍵）。
 * 寫失敗不影響員工資料存檔（services/job-history-auto.ts）。
 *
 *   • features.seeGroupFinancials（可看集團財務，2026-10-26）只有老闆或 platform_admin 能改，HR 帶這個鍵（不論 true／false、
 *     改別人或自己）403 `group_financials_grant_forbidden`。其他 features 鍵 HR 照舊可改。
 */
employeesRouter.patch(
  "/employees/:id",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const { id } = req.params
    const parsed = updateSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    const patch: Record<string, unknown> = {}
    if (parsed.data.deptId !== undefined) patch.dept_id = parsed.data.deptId
    if (parsed.data.role !== undefined) patch.role = canonicalRole(parsed.data.role)
    if (parsed.data.status !== undefined) patch.status = parsed.data.status
    if (parsed.data.name !== undefined) patch.name = parsed.data.name
    if (parsed.data.empNo !== undefined) patch.emp_no = parsed.data.empNo
    if (parsed.data.employmentType !== undefined) patch.employment_type = parsed.data.employmentType
    if (parsed.data.hireDate !== undefined) patch.hire_date = parsed.data.hireDate
    if (parsed.data.terminatedAt !== undefined) patch.terminated_at = parsed.data.terminatedAt
    if (parsed.data.defaultShiftId !== undefined) patch.default_shift_id = parsed.data.defaultShiftId
    if (parsed.data.companyId !== undefined) patch.company_id = parsed.data.companyId
    let reactivated: { oldStatus: string; oldEnd: string } | null = null

    try {
      // 員工所屬公司（2026-10-25）：欄位未套（0072）→ 409 schema_not_ready。
      if (parsed.data.companyId !== undefined) {
        if (!(await employeesHaveCompany())) {
          res.status(409).json(SCHEMA_NOT_READY_COMPANY)
          return
        }
        // 必須是本租戶的公司（supabaseAdmin 繞過 RLS，FK 擋不住跨租戶 id）；停用的公司不能新選或改選，沿用原值放行。
        if (parsed.data.companyId) {
          const { data: current, error: curErr } = await supabaseAdmin
            .from("employees")
            .select("id, company_id")
            .eq("tenant_id", tenantId)
            .eq("id", id)
            .maybeSingle()
          if (curErr) {
            next(new Error(`PATCH /employees/${id} (company): ${curErr.message}`))
            return
          }
          if (!current) {
            res.status(404).json({ error: "not_found" })
            return
          }
          const check = checkProjectCompany(
            await loadTenantCompanies(tenantId),
            parsed.data.companyId,
            (current as { company_id?: string | null }).company_id ?? null,
          )
          if (!check.ok) {
            const { ok: _ok, ...body } = check
            res.status(400).json(body)
            return
          }
        }
      }
      // 員工個人設定（2026-10-13）：欄位未套（0068）→ 409 schema_not_ready，不要讓 PostgREST 回 500。
      const wantsPersonal = parsed.data.defaultShiftId !== undefined || parsed.data.features !== undefined
      if (wantsPersonal && !(await employeesHavePersonalSettings())) {
        res.status(409).json({ error: "schema_not_ready", detail: "employees.default_shift_id / features (migration 0068)" })
        return
      }
      // 預設班別必須是本租戶的班別（supabaseAdmin 繞過 RLS，FK 擋不住跨租戶 id）。
      if (parsed.data.defaultShiftId) {
        const { data: shift, error: shiftErr } = await supabaseAdmin
          .from("shifts")
          .select("id")
          .eq("tenant_id", tenantId)
          .eq("id", parsed.data.defaultShiftId)
          .maybeSingle()
        if (shiftErr) {
          next(new Error(`PATCH /employees/${id} (shift): ${shiftErr.message}`))
          return
        }
        if (!shift) {
          res.status(400).json({ error: "shift_not_found" })
          return
        }
      }
      // 可看集團財務（2026-10-26）：授權旗標只有老闆／platform_admin 能改，HR（含改自己）一律 403。
      if (parsed.data.features?.seeGroupFinancials !== undefined) {
        const caller = await callerOf(req, tenantId)
        if (!caller || !canGrantGroupFinancials(caller, await loadProjectBossEmpId(tenantId))) {
          res.status(403).json({ error: "group_financials_grant_forbidden", message: "只有平台管理員（老闆）可以設定「可看集團財務」" })
          return
        }
      }
      // 薪資條件類的個人開關（凌晨加班至少 2 倍、個人加班門檻、不計夜間加給）：HR 可以改別人的，不能改自己的（2026-12-11 驗收）。
      if (parsed.data.features !== undefined) {
        const caller = await callerOf(req, tenantId)
        const self = selfPayFeatureChange(caller?.id, String(id), parsed.data.features as Record<string, unknown>)
        if (self && parsed.data.features.employerPaysInsurance === undefined && parsed.data.features.employmentInsuranceExempt === undefined) {
          res.status(403).json(self)
          return
        }
      }
      // 勞健保自付額由公司負擔（2026-12-11 驗收）：等於加薪 → 比照「可看集團財務」只有老闆／platform_admin 能改，
      // 而且任何人（含老闆／platform_admin）都不能改自己的。
      if (parsed.data.features?.employerPaysInsurance !== undefined) {
        const caller = await callerOf(req, tenantId)
        const decision = employerPaysInsuranceGrant(caller, String(id), await loadProjectBossEmpId(tenantId))
        if (decision) {
          res.status(403).json(decision)
          return
        }
      }
      // 不適用就業保險（2026-12-24）：會改變實領，與「勞健保由公司負擔」同一道守門。
      if (parsed.data.features?.employmentInsuranceExempt !== undefined) {
        const caller = await callerOf(req, tenantId)
        const decision = employerPaysInsuranceGrant(caller, String(id), await loadProjectBossEmpId(tenantId), "不適用就業保險")
        if (decision) {
          res.status(403).json(decision)
          return
        }
      }
      // features 是合併寫入：只改帶來的鍵，其他鍵（含日後新增的）原樣保留。
      if (parsed.data.features !== undefined) {
        const { data: current, error: curErr } = await supabaseAdmin
          .from("employees")
          .select("features")
          .eq("tenant_id", tenantId)
          .eq("id", id)
          .maybeSingle()
        if (curErr) {
          next(new Error(`PATCH /employees/${id} (features): ${curErr.message}`))
          return
        }
        if (!current) {
          res.status(404).json({ error: "not_found" })
          return
        }
        const raw = (current as { features?: unknown }).features
        const base = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
        const merged: Record<string, unknown> = { ...base }
        // null＝清除該鍵（個人例假／休息日回到公司設定）。
        for (const [k, v] of Object.entries(parsed.data.features)) {
          if (v === null) delete merged[k]
          else if (v !== undefined) merged[k] = v
        }
        patch.features = merged
      }

      // 受保護帳號（老闆、老闆指定解鎖人、hr_admin、platform_admin）的在職狀態只有老闆或 platform_admin 能改（追加 G）。
      if (parsed.data.status !== undefined) {
        const { data: target, error: targetErr } = await supabaseAdmin
          .from("employees")
          .select("id, role, status, terminated_at")
          .eq("tenant_id", tenantId)
          .eq("id", id)
          .maybeSingle()
        if (targetErr) {
          next(new Error(`PATCH /employees/${id} (load status): ${targetErr.message}`))
          return
        }
        if (!target) {
          res.status(404).json({ error: "not_found" })
          return
        }
        await assertCanChangeStatus(
          tenantId,
          await callerOf(req, tenantId),
          { id: String(id), role: target.role as string, status: (target.status as string | null) ?? null },
          parsed.data.status,
        )
        await assertNotLastAdmin(
          tenantId,
          { id: String(id), role: target.role as string, status: (target.status as string | null) ?? null },
          { newStatus: parsed.data.status },
        )
        // 改回在職：清掉舊離職日（留著會被當成已離職、不扣勞健保與勞退）；同時帶了新離職日就用新的。
        const oldEnd = (target.terminated_at as string | null)?.slice(0, 10) ?? null
        if (parsed.data.status === "active" && target.status && target.status !== "active" && oldEnd) {
          if (parsed.data.terminatedAt === undefined) patch.terminated_at = null
          reactivated = { oldStatus: target.status as string, oldEnd }
        }
      }

      if (parsed.data.role !== undefined) {
        const { data: target, error: targetErr } = await supabaseAdmin
          .from("employees")
          .select("id, role, status")
          .eq("tenant_id", tenantId)
          .eq("id", id)
          .maybeSingle()
        if (targetErr) {
          next(new Error(`PATCH /employees/${id} (load): ${targetErr.message}`))
          return
        }
        if (!target) {
          res.status(404).json({ error: "not_found" })
          return
        }
        const caller = await callerOf(req, tenantId)
        if (isPlatformAdminPromotion(parsed.data.role, target.role as string)) {
          assertCanAssignRole(caller, parsed.data.role)
        }
        await assertCanChangeRole(tenantId, caller, { id: String(id), role: target.role as string }, parsed.data.role)
        await assertNotLastAdmin(
          tenantId,
          { id: String(id), role: target.role as string, status: (target as { status?: string | null }).status ?? null },
          { newRole: parsed.data.role, newStatus: parsed.data.status },
        )
      }
      // 工號真的有變才查重複：既有的重複資料只改別的欄位（或只改大小寫）照樣能存。
      if (parsed.data.empNo) {
        const { data: cur, error: curErr } = await supabaseAdmin
          .from("employees")
          .select("emp_no")
          .eq("tenant_id", tenantId)
          .eq("id", id)
          .maybeSingle()
        if (curErr) {
          next(new Error(`PATCH /employees/${id} (emp_no): ${curErr.message}`))
          return
        }
        const changed = cur && normalizeEmpNo(cur.emp_no as string | null) !== normalizeEmpNo(parsed.data.empNo)
        if (changed && (await isEmpNoTaken(tenantId, parsed.data.empNo, String(id)))) {
          res.status(409).json(empNoTakenBody(parsed.data.empNo))
          return
        }
      }
      // 單位有沒有真的變：改之前先記下原本的單位（讀不到不擋存檔，改完回 failed 讓畫面提示補記）。
      let deptBefore: { deptId: string | null } | "unknown" | null = null
      if (parsed.data.deptId !== undefined) {
        const { data: cur, error: curErr } = await supabaseAdmin
          .from("employees")
          .select("dept_id")
          .eq("tenant_id", tenantId)
          .eq("id", id)
          .maybeSingle()
        deptBefore = curErr ? "unknown" : { deptId: (cur?.dept_id as string | null | undefined) ?? null }
      }
      // 先寫稽核再改資料、寫不進去就不改：薪資執行靠這筆提醒「當月離職又再任」（services/employment-warnings.ts）。
      if (reactivated) {
        await writeAuditLogStrict({
          tenantId,
          tableName: "employees",
          recordId: String(id),
          action: "UPDATE",
          oldRow: { status: reactivated.oldStatus, terminated_at: reactivated.oldEnd },
          newRow: { status: "active", terminated_at: patch.terminated_at ?? null, reactivated_on: todayKey(await getTenantTimezone(tenantId)) },
          context: REACTIVATE_CONTEXT,
        })
      }
      const { data, error } = await supabaseAdmin
        .from("employees")
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .select("id")
        .maybeSingle()

      if (error) {
        next(new Error(`PATCH /employees/${id}: ${error.message}`))
        return
      }
      if (!data) {
        res.status(404).json({ error: "not_found" })
        return
      }
      let jobHistory: JobHistoryOutcome | undefined
      if (deptBefore === "unknown") jobHistory = "failed"
      else if (deptBefore && deptBefore.deptId !== parsed.data.deptId) {
        try {
          const effectiveDate = parsed.data.deptEffectiveDate ?? todayKey(await getTenantTimezone(tenantId))
          jobHistory = await recordDeptChange(tenantId, String(id), { deptId: parsed.data.deptId ?? null, effectiveDate })
        } catch {
          jobHistory = "failed" // 時區讀取失敗也不能讓已存好的員工資料變成錯誤
        }
      }
      res.status(200).json({ id: data.id, ...(jobHistory ? { jobHistory } : {}) })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /employees/assign-company — 批次指派員工所屬公司（2026-10-25，HR）。
 *   body: { employeeIds: uuid[1..200], companyId: uuid | null }；null＝改回未指派。
 *   • 欄位未套（migration 0072）→ 409 schema_not_ready。
 *   • 公司必須屬於本租戶（400 invalid_company）、不能是停用的公司（400 company_inactive）。
 *   • 每位員工都必須屬於本租戶：有任何一位查不到 → 400 employee_not_found（附 missing 清單），整批不寫。
 *   回 { companyId, updated }。稽核由 employees 的 audit trigger 逐列記錄。
 */
employeesRouter.post(
  "/employees/assign-company",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = assignCompanySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const employeeIds = [...new Set(parsed.data.employeeIds)]
    const { companyId } = parsed.data
    try {
      if (!(await employeesHaveCompany())) {
        res.status(409).json(SCHEMA_NOT_READY_COMPANY)
        return
      }
      if (companyId) {
        const check = checkProjectCompany(await loadTenantCompanies(tenantId), companyId)
        if (!check.ok) {
          const { ok: _ok, ...body } = check
          res.status(400).json(body)
          return
        }
      }
      const { data: found, error: foundErr } = await supabaseAdmin
        .from("employees")
        .select("id")
        .eq("tenant_id", tenantId)
        .in("id", employeeIds)
      if (foundErr) {
        next(new Error(`POST /employees/assign-company (load): ${foundErr.message}`))
        return
      }
      const foundIds = new Set(((found ?? []) as Array<{ id: string }>).map((row) => row.id))
      const missing = employeeIds.filter((empId) => !foundIds.has(empId))
      if (missing.length > 0) {
        res.status(400).json({ error: "employee_not_found", missing })
        return
      }
      const { data: updated, error: updErr } = await supabaseAdmin
        .from("employees")
        .update({ company_id: companyId })
        .eq("tenant_id", tenantId)
        .in("id", employeeIds)
        .select("id")
      if (updErr) {
        next(new Error(`POST /employees/assign-company: ${updErr.message}`))
        return
      }
      res.status(200).json({ companyId, updated: (updated ?? []).length })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /employees/:id/reset-password — HR 配發/重設某員工的登入密碼。
 *   - 帶 password（後台「設定密碼」）：租戶開著 features.accounts.allowWeakInitialPassword
 *     → 繞過 GoTrue 直接寫 auth.users（sql/0038 auth_set_user_password，見
 *     services/password-policy.ts setPasswordDirect），不做 HIBP 檢查；沒開 → GoTrue
 *     updateUserById，太常見的密碼回 422 weak_password＋hint=allow_weak_initial_password
 *     （與 POST /employees 建帳號一致，前端據此提示到設定開啟）。密碼不回傳（HR 自己知道）。
 *   - 未帶 password：後端產生一組隨機密碼並回傳一次（供 HR 轉交員工）；這條路不受開關影響。
 * 兩條路成功後都把 employees.must_change_password 設 true（員工下次登入被 AuthGate 要求改密碼）。
 * 更新的是該 employee 對應的 Supabase auth user；查無 user_id（尚未綁定帳號）回 409。
 *
 * 權限邊界（2026-10-11）：目標若是老闆、老闆指定的解鎖人、hr_admin 或 platform_admin，只有老闆或 platform_admin
 * 能重設（對自己例外），其他人（含 HR）403 `not_boss`；HR 重設一般員工照舊。HR 改自己的密碼走員工自助的
 * /me/password。見 services/privileged-accounts.ts。
 */
employeesRouter.post(
  "/employees/:id/reset-password",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const { id } = req.params
    const parsed = resetPasswordSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const { data: emp, error: empErr } = await supabaseAdmin
        .from("employees")
        .select("id, user_id, role")
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .maybeSingle()
      if (empErr) {
        next(new Error(`reset-password (load): ${empErr.message}`))
        return
      }
      if (!emp) {
        res.status(404).json({ error: "not_found" })
        return
      }
      // 受保護帳號（老闆／解鎖人／hr_admin／platform_admin）的密碼只有老闆或 platform_admin 能重設——
      // 在查 auth 帳號、動任何東西之前先擋（403 比 409 no_account 優先，免得被當成探測帳號的管道）。
      await assertCanManageCredentials(tenantId, await callerOf(req, tenantId), {
        id: emp.id as string,
        role: emp.role as string,
      })
      if (!emp.user_id) {
        res.status(409).json({ error: "no_account" })
        return
      }
      // 只准重設「真的屬於本租戶」的 auth 帳號：列上的 user_id 若指向別租戶／無租戶的帳號
      // （修補 ff60eef 之前被綁上的殘留列），這裡是最後一道閘，不能讓 HR 藉此接管。
      const { data: authUser, error: userErr } = await supabaseAdmin.auth.admin.getUserById(emp.user_id as string)
      if (userErr || !authUser?.user) {
        res.status(409).json({ error: "no_account" })
        return
      }
      const lite = { id: authUser.user.id, email: authUser.user.email ?? null, appMetadata: authUser.user.app_metadata ?? {} }
      if (!belongsToTenant(lite, tenantId)) {
        res.status(409).json({ error: "email_in_other_tenant" })
        return
      }
      const hrProvided = parsed.data.password !== undefined
      const password = parsed.data.password ?? generatePassword()
      // 管理員指定密碼＋租戶允許簡單密碼 → 繞過 GoTrue（updateUserById 不吃 password_hash、帶明文又必過 HIBP）
      // 直接寫 auth.users。後端產生的隨機密碼本來就過得了 HIBP，維持走 GoTrue 不看開關。
      const direct = hrProvided && (await allowWeakInitialPassword(tenantId))
      if (direct) {
        const ok = await setPasswordDirect(emp.user_id as string, password)
        if (!ok) {
          // getUserById 剛查到人、DB 函式卻沒更新到列：只可能是同時被刪／軟刪除。直接回清楚訊息，不包成 internal_server_error。
          res.status(500).json({ error: "set_password_failed", message: "找不到該員工的登入帳號（可能剛被刪除），密碼未變更" })
          return
        }
      } else {
        const { error: updErr } = await supabaseAdmin.auth.admin.updateUserById(emp.user_id as string, {
          password,
        })
        if (updErr) {
          // GoTrue 開著弱密碼／外洩密碼防護時會回 422 weak_password（HR 自填密碼才會遇到；後端亂數產生的不會）
          if ((updErr as { code?: string }).code === "weak_password") {
            // hint 與 POST /employees 一致：前端據此提示「到設定 → 進階功能 → 帳號安全 開啟允許簡單密碼」；message 保留 GoTrue 原文。
            res.status(422).json({ error: "weak_password", message: updErr.message, hint: "allow_weak_initial_password" })
            return
          }
          next(new Error(`reset-password (update): ${updErr.message}`))
          return
        }
      }
      // 密碼是 HR 知道的 → 員工下次登入強制改密碼（前端 AuthGate 讀 /me 的 mustChangePassword）。
      await supabaseAdmin.from("employees").update({ must_change_password: true }).eq("tenant_id", tenantId).eq("id", id)
      // 稽核（應用層補「為什麼」；不記密碼）：reason 區分「管理員指定」與「系統產生暫時密碼」，method 記走哪條路。
      await writeAuditLog({
        tenantId,
        tableName: "employees",
        recordId: emp.id as string,
        action: "UPDATE",
        newRow: {
          must_change_password: true,
          reason: hrProvided ? "hr_set_password" : "hr_temp_password",
          method: direct ? "auth_set_user_password" : "gotrue",
        },
        context: hrProvided
          ? "POST /employees/:id/reset-password — 管理員設定員工密碼"
          : "POST /employees/:id/reset-password — 產生暫時密碼",
      })
      // 重設密碼 → 撤銷該員工所有 MCP 授權與個人金鑰（資安驗收 L4）。
      await revokeMcpAccessSafely(tenantId, emp.user_id as string | null)
      // 只有後端產生時才回傳明碼（供 HR 配發）；HR 自填則不回傳。
      res.status(200).json({ id, password: hrProvided ? undefined : password })
    } catch (err) {
      next(err)
    }
  },
)

const deactivateSchema = z.object({ terminatedAt: z.string().refine(isRealDateKey, "YYYY-MM-DD").optional() })

/**
 * POST /employees/:id/deactivate — soft-disable an employee (status='inactive')
 * within this tenant. 404 when the id is not in this tenant.
 *
 * 離職日（2026-12-24；勞健保與勞退按它計日數）：body `{ terminatedAt }` 優先 → 已填的離職日保留 → 都沒有才用今天
 * （公司時區，預設台北）。已填的早於到職日＝上一段任職留下的，不採用。早於到職日的輸入 → 400 terminated_before_hire。
 */
employeesRouter.post(
  "/employees/:id/deactivate",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const { id } = req.params
    const parsed = deactivateSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      // 受保護帳號只有老闆或 platform_admin 能停用（追加 G）。
      const { data: target, error: targetErr } = await supabaseAdmin
        .from("employees")
        .select("id, role, status, hire_date, terminated_at")
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .maybeSingle()
      if (targetErr) {
        next(new Error(`POST /employees/${id}/deactivate (load): ${targetErr.message}`))
        return
      }
      if (!target) {
        res.status(404).json({ error: "not_found" })
        return
      }
      await assertCanChangeStatus(
        tenantId,
        await callerOf(req, tenantId),
        { id: String(id), role: target.role as string, status: (target.status as string | null) ?? null },
        "inactive",
      )
      await assertNotLastAdmin(
        tenantId,
        { id: String(id), role: target.role as string, status: (target.status as string | null) ?? null },
        { newStatus: "inactive" },
      )
      const hired = (target.hire_date as string | null)?.slice(0, 10) ?? ""
      const recorded = (target.terminated_at as string | null)?.slice(0, 10) ?? null
      const terminatedAt =
        parsed.data.terminatedAt ?? (recorded && recorded >= hired ? recorded : todayKey(await getTenantTimezone(tenantId)))
      if (parsed.data.terminatedAt && parsed.data.terminatedAt < hired) {
        res.status(400).json({ error: "terminated_before_hire", message: `離職日不能早於到職日 ${hired}` })
        return
      }
      const { data, error } = await supabaseAdmin
        .from("employees")
        .update({ status: "inactive", terminated_at: terminatedAt })
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .select("id")
        .maybeSingle()

      if (error) {
        next(new Error(`POST /employees/${id}/deactivate: ${error.message}`))
        return
      }
      if (!data) {
        res.status(404).json({ error: "not_found" })
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "employees",
        recordId: data.id as string,
        action: "UPDATE",
        oldRow: { status: target.status ?? "active", terminated_at: recorded },
        newRow: { status: "inactive", terminated_at: terminatedAt },
        context: "POST /employees/:id/deactivate — 停用員工",
      })
      res.status(200).json({ id: data.id, status: "inactive", terminatedAt })
    } catch (err) {
      next(err)
    }
  },
)
