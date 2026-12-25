import { actorRoleOf, isActiveStatus } from "../lib/actor-status.js"
import { isBossOrPlatformAdmin } from "../lib/boss.js"
import { Router, type Request, type Response, type NextFunction } from "express"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { departmentsHaveManagerList, employeesHaveCompany } from "../lib/schema-compat.js"
import { employeesHavePersonalSettings, isPartTimeType } from "../services/employee-shifts.js"
import { normalizeEmployeeFeatures } from "../services/employee-features.js"
import { canGrantGroupFinancials, canSeeGroupFinancials, canSeeGroupOverview } from "../services/financial-visibility.js"
import { loadProjectBossEmpId } from "../services/project-scope.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { early } from "../lib/parallel.js"
import { essTabsFor } from "../middleware/ess-tab-guard.js"

export const meRouter = Router()

/**
 * 本人可用的 ESS 分頁清單（null＝不限縮）。與 API 層守門（middleware/ess-tab-guard.ts）共用同一支 essTabsFor
 * （intern 預設清單也只有那一份）——前端看得到什麼分頁與 API 放不放行不會再不同步。
 */
async function resolveEssTabs(tenantId: string, employmentType: string | null): Promise<string[] | null> {
  const { data } = await readTenantFeatures(tenantId)
  const cfg = (data?.features as Record<string, unknown> | null)?.essTabs
  return essTabsFor(cfg && typeof cfg === "object" && !Array.isArray(cfg) ? (cfg as Record<string, unknown>) : null, employmentType)
}

/**
 * B7：是否為任一部門的主管（manager_emp_id，或在多級簽核的 manager_emp_ids 任一順位）；
 * 前台據此判斷要不要顯示「待我簽核」等主管功能。manager_emp_ids 欄位尚未套用
 * （migration 0049）時退回只看 manager_emp_id。
 */
async function isDeptManager(tenantId: string, empId: string): Promise<boolean> {
  const multi = await departmentsHaveManagerList()
  let q = supabaseAdmin.from("departments").select("id", { count: "exact", head: true }).eq("tenant_id", tenantId)
  q = multi ? q.or(`manager_emp_id.eq.${empId},manager_emp_ids.cs.{${empId}}`) : q.eq("manager_emp_id", empId)
  const { count, error } = await q
  if (error) throw new Error(`isDeptManager: ${error.message}`)
  return (count ?? 0) > 0
}

/**
 * 本人的所屬公司（migration 0072）：`companyId` 來自員工列（欄位未套＝null），名稱查公司名冊（小表，整張讀回再對）。
 * 任何查詢錯誤 → 兩個都 null＋warn（只是顯示用，不能讓 /me 整支 500、把人擋在登入後）。
 */
async function loadOwnCompany(
  tenantId: string,
  empId: string,
  companyId: string | null,
): Promise<{ companyId: string | null; companyName: string | null }> {
  const none = { companyId: null, companyName: null }
  if (!companyId) return none
  try {
    const roster = await supabaseAdmin.from("companies").select("id, name").eq("tenant_id", tenantId)
    if (roster.error) {
      logger.warn({ tenantId, empId, companiesError: roster.error.message }, "GET /me: 讀所屬公司失敗，回 null")
      return none
    }
    const company = ((roster.data ?? []) as Array<{ id: string; name: string }>).find((c) => c.id === companyId)
    return { companyId, companyName: company?.name ?? null }
  } catch (err) {
    logger.warn({ tenantId, empId, err: err instanceof Error ? err.message : String(err) }, "GET /me: 讀所屬公司失敗，回 null")
    return none
  }
}

/**
 * 時薪／兼職（同 services/attendance-sheets.ts isSparseDaysEmployee(…, true)，身分類別直接用已讀到的員工列）。
 * 讀不到 → false（照月薪員工的顯示）。
 */
async function isSparseDays(tenantId: string, empId: string, employmentType: string | null): Promise<boolean> {
  if (isPartTimeType(employmentType)) return true
  const { data, error } = await supabaseAdmin
    .from("salary_structures")
    .select("method")
    .eq("tenant_id", tenantId)
    .eq("employee_id", empId)
    .limit(1)
  if (error) return false
  return ((data ?? []) as Array<{ method: string | null }>)[0]?.method === "hourly"
}

/** 個人預設班別（employees.default_shift_id → shifts）；沒設或班別已刪 → null。 */
async function loadDefaultShift(tenantId: string, shiftId: string | null): Promise<{ id: string; name: string; start: string; end: string } | null> {
  if (!shiftId) return null
  const { data: shift, error } = await supabaseAdmin
    .from("shifts")
    .select("id, name, start_time, end_time")
    .eq("tenant_id", tenantId)
    .eq("id", shiftId)
    .maybeSingle()
  if (error) throw new Error(`GET /me (default shift): ${error.message}`)
  if (!shift) return null
  return { id: shift.id as string, name: shift.name as string, start: shift.start_time as string, end: shift.end_time as string }
}

/**
 * GET /me — the authenticated caller's own employee profile in their tenant.
 *
 * Resolves the employees row from req.auth.userId + res.locals.tenantId (both
 * derived from the JWT, so a user can only ever read themselves). Returns
 * { id, name, role, deptId, empNo, status, email, mustChangePassword,
 *   employmentType, essTabs, isManager } — email comes from the auth user,
 * the rest from the employees row (isManager 另查 departments，見 isDeptManager)．
 * 404 when the token's user has no employee row in this tenant (e.g. a
 * platform operator with no staff record).
 *
 * `mustChangePassword`：HR 配發暫時密碼時為 true，前端 AuthGate 據此把人導去
 * /auth/set-password?mode=change。`essTabs`：由 `tenants.features.essTabs[employment_type]`
 * 取；沒設定時 intern 用預設清單，其他身分回 null（＝全部分頁）。
 *
 * 員工個人設定（2026-10-13，migration 0068；未套 → features 全關、defaultShift null）：
 *   `features: { wfhPunch }`——員工端據此決定要不要顯示「在家上班」勾選框；
 *   `defaultShift: { id, name, start, end } | null`——個人預設班別（沒有＝依公司規則／彈性上班）。
 *
 * 員工所屬公司（2026-10-25，migration 0072；未套 → 兩個都 null）：`companyId`、`companyName`。
 *
 * `canSeeGroupFinancials`（2026-10-26）：看不看得到集團財務（專案毛利、獎金批次毛利、獎金分潤總表）——
 * 老闆／platform_admin／被授權的 hr_admin（features.seeGroupFinancials）。`canGrantGroupFinancials`：
 * 能不能在員工編輯頁授權別人（老闆／platform_admin）。見 services/financial-visibility.ts。
 * `canSeeGroupOverview`（2026-10-27）：看不看得到首頁的集團總覽區塊與本年收入／毛利率——只有在職 platform_admin
 * （業主：「只有平台管理員才看得到」；與 GET /group-overview 的 403 同一條規則 canSeeGroupOverview）。
 *
 * Open to any authenticated tenant member: the ESS uses it to detect HR admins
 * (to surface the back-office link) and the admin console uses it as its gate.
 */
meRouter.get(
  "/me",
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
      // 2026-12-26 效能：老闆設定（租戶 features，請求內 memo）與員工列一起讀；查無員工列 → 照舊 404，結果不用。
      const bossP = early(() => loadProjectBossEmpId(tenantId))
      // 員工列只讀一次：個人設定（0068）與所屬公司（0072）的欄位探測到已套才加進 select，未套不會讓整支 /me 500。
      const [hasPersonal, hasCompany] = await Promise.all([employeesHavePersonalSettings(), employeesHaveCompany()])
      const { data: row, error } = await supabaseAdmin
        .from("employees")
        .select(
          `id, name, role, dept_id, emp_no, status, employment_type, must_change_password${hasPersonal ? ", features, default_shift_id" : ""}${hasCompany ? ", company_id" : ""}`,
        )
        .eq("tenant_id", tenantId)
        .eq("user_id", userId)
        .maybeSingle()

      if (error) {
        next(new Error(`GET /me: ${error.message}`))
        return
      }
      if (!row) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const data = row as unknown as Record<string, unknown>
      const empId = data.id as string
      const employmentType = (data.employment_type as string | null) ?? null
      // 有效角色：非在職（停用／離職）降成 employee——前端導覽只剩 ESS，老闆／集團財務旗標也一律 false（lib/actor-status.ts）。
      const active = isActiveStatus(data.status as string | null)
      const self = { id: empId, role: actorRoleOf(empId, data.role as string, data.status as string | null), active }
      const features = normalizeEmployeeFeatures(hasPersonal ? data.features : null)

      // 其餘讀取只依賴員工列 → 一起發出（lib/parallel.ts early），下面照原順序 await。
      const defaultShiftP = early(() => loadDefaultShift(tenantId, (data.default_shift_id as string | null | undefined) ?? null))
      const companyP = early(() => loadOwnCompany(tenantId, empId, (data.company_id as string | null | undefined) ?? null))
      const sparseDaysP = early(() => isSparseDays(tenantId, empId, employmentType))
      const isManagerP = early(async () => active && (await isDeptManager(tenantId, empId)))

      const defaultShift = await defaultShiftP
      const { companyId, companyName } = await companyP
      // 查老闆失敗 → 兩個集團財務旗標降級為 false＋warn，不讓 /me 500（只是導覽可見性，API 各自守門）。
      let bossLookupOk = true
      let bossEmpId: string | null = null
      try {
        bossEmpId = await bossP
      } catch (err) {
        bossLookupOk = false
        logger.warn({ tenantId, empId, err: err instanceof Error ? err.message : String(err) }, "GET /me: 讀老闆設定失敗，集團財務旗標回 false")
      }
      // 時薪／兼職：月表與打卡紀錄頁預設只列有紀錄的日子（2026-12-24）。讀不到 → false（照月薪員工的顯示）。
      const sparseDays = await sparseDaysP.catch(() => false)
      res.status(200).json({
        id: data.id,
        name: data.name,
        role: self.role,
        deptId: data.dept_id,
        empNo: data.emp_no,
        status: data.status,
        email: req.auth?.email ?? null,
        mustChangePassword: data.must_change_password === true,
        employmentType,
        essTabs: await resolveEssTabs(tenantId, employmentType),
        isManager: await isManagerP,
        features,
        sparseDays,
        defaultShift,
        companyId,
        companyName,
        canSeeGroupFinancials: bossLookupOk && canSeeGroupFinancials(self, bossEmpId, features),
        canGrantGroupFinancials: bossLookupOk && canGrantGroupFinancials(self, bossEmpId),
        canSeeGroupOverview: canSeeGroupOverview({ role: data.role as string, status: data.status as string | null }),
        // 2026-11-17 驗收 S1／F5：能不能覆核廠商收款帳戶變更（在職的設定老闆或 platform_admin）；前端據此才顯示覆核區塊。
        canReviewVendorBankChanges: bossLookupOk && isBossOrPlatformAdmin(bossEmpId, self),
        // 2026-11-17 S2 擴大：能不能解除／改綁／刪除已綁定名冊廠商的副委託（同上：在職的設定老闆或 platform_admin）。
        canManageBoundSubcontracts: bossLookupOk && isBossOrPlatformAdmin(bossEmpId, self),
      })
    } catch (err) {
      next(err)
    }
  },
)
