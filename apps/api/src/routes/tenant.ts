import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { loadPlatformAdminEmpIds } from "../lib/boss.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { resolveSelf } from "../middleware/scope.js"
import { writeAuditLog } from "../services/audit.js"
import { canEditUnlockList, sameEmployeeSet, unlockPolicyOf } from "../services/period-lock.js"
import { BOSS_SETTING_MESSAGE, bossChanged, canChangeBoss } from "../services/privileged-accounts.js"
import { tenantWeekendPolicy, type WeekendPolicy } from "../services/day-type.js"
import { parseBonusPoolBasis } from "../services/bonus-run.js"
import { scheduleBonusRecompute } from "../services/bonus-run-store.js"
import { forgetTenantFeatures } from "../lib/tenant-features.js"

/**
 * 改了例假／休息日（features.attendance.regularLeaveWeekday／restDayWeekday）→ 既有行事曆是依舊週休產生的，
 * 回應附上「重新產生未結算月份行事曆」的提示與動作（POST /calendar/import/regenerate）。不自動執行：
 * 由 HR 確認後按鈕觸發（已結算月份不動）。純函式。
 */
export function weekendChangeHint(before: WeekendPolicy, after: WeekendPolicy) {
  if (before.regularLeaveWeekday === after.regularLeaveWeekday && before.restDayWeekday === after.restDayWeekday) return null
  return {
    reason: "weekend_policy_changed" as const,
    before,
    after,
    message:
      "例假／休息日設定已變更。行事曆仍是依舊設定產生的，請按「重新產生未結算月份行事曆」套用新設定" +
      "（已結算月份不會變更；HR 手動設定的日子不動）。",
    action: { method: "POST" as const, path: "/calendar/import/regenerate", label: "重新產生未結算月份行事曆" },
  }
}

export const tenantRouter = Router()

/**
 * GET /api/tenant/branding — white-label config for the caller's own tenant.
 * Returns { branding, features }. Tenant is resolved from the JWT, so a user
 * can only ever read their own tenant's branding.
 * 未打卡提醒的「不提醒名單」是員工 id，只有 HR／平台管理員的設定頁需要 → 其他人的回應拿掉這個欄位。
 */
tenantRouter.get(
  "/api/tenant/branding",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const { data, error } = await supabaseAdmin
        .from("tenants")
        .select("branding, features")
        .eq("id", tenantId)
        .single()

      if (error || !data) {
        res.status(404).json({ error: "tenant_not_found" })
        return
      }
      let features = data.features
      const reminders = asRecord(asRecord(features).punchReminders)
      // 大多數租戶沒有名單 → 不多查一次呼叫者。查身分失敗就回錯誤（不能悄悄拿掉：HR 拿到缺名單的設定再存檔會洗掉它）。
      if (reminders.excludeEmpIds !== undefined) {
        const self = await resolveSelf(tenantId, req.auth?.userId)
        if (self?.role !== "hr_admin" && self?.role !== "platform_admin") {
          const { excludeEmpIds: _hidden, ...visible } = reminders
          features = { ...asRecord(features), punchReminders: visible }
        }
      }
      res.status(200).json({ branding: data.branding, features })
    } catch (err) {
      next(err)
    }
  },
)

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export const tenantSettingsSchema = z.object({
  branding: z
    .object({
      appName: z.string().trim().min(1).optional(),
      primaryColor: z.string().trim().min(1).optional(),
      logoUrl: z.string().trim().url().optional().or(z.literal("")),
      // 2026-12-11 出勤統計表抬頭／備註（lib/letterhead.ts）：地址、電話、傳真、統編；""＝清除（地址退回預設）。
      address: z.string().trim().max(200).optional(),
      phone: z.string().trim().max(50).optional(),
      fax: z.string().trim().max(50).optional(),
      taxId: z.string().trim().regex(/^(\d{8})?$/, "統編為 8 位數字（或留空）").optional(),
    })
    .optional(),
  features: z
    .object({
      /**
       * 未收款追蹤（B5）：逾期天數起算基準。'billed'＝已請款未開票也算逾期（預設，
       * 沒設定時走這個）；'invoiced'＝維持舊行為，只從開票日起算。
       * 見 apps/api/src/services/project-money.ts 的 overdueDays。
       */
      receivable: z
        .object({
          overdueBasis: z.enum(["billed", "invoiced"]).optional(),
        })
        .optional(),
      permissions: z
        .array(
          z.object({
            module: z.string().trim().min(1),
            unit: z.string().trim().min(1),
            desc: z.string().trim().optional(),
            account: z.string().trim().optional(),
            enabled: z.boolean().optional(),
          }),
        )
        .optional(),
      internalLinks: z
        .array(
          z.object({
            name: z.string().trim().min(1),
            url: z.string().trim().url(),
            enabled: z.boolean().optional(),
            sort: z.number().int().optional(),
          }),
        )
        .optional(),
      dashboardWidgets: z.array(z.string().trim().min(1)).optional(),
      site: z
        .object({
          employeePortalPath: z.string().trim().min(1).optional(),
          adminPortalPath: z.string().trim().min(1).optional(),
        })
        .optional(),
      /** 專屬 Email 配發：公司網域與地址命名規則（後台「專屬 Email 配發」頁）。 */
      mail: z
        .object({
          domain: z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "domain 格式").optional(),
          /** 預設 local part 來源：emp_no（工號）或 manual（每人手填） */
          rule: z.enum(["emp_no", "manual"]).optional(),
          provider: z.enum(["google", "microsoft", "other"]).optional(),
        })
        .optional(),
      /**
       * 簽核（A2）：找不到直屬主管時的簽核者（老闆）。簽核鏈順序見
       * services/approval-chain.ts：固定名單 → 直屬主管 → 這裡 → 第一位 hr_admin。
       * null＝清除設定；沒帶這個鍵（含 `approval: {}`）＝維持原值（巢狀合併，不會洗掉老闆）。
       *
       * **誰是老闆就是誰能重新開放已結算的月份，所以換老闆是特權操作**（2026-10-11 業主拍板）：
       * 目前有老闆時，只有老闆本人（可以交棒給別人）或 platform_admin 能換／清除，其他人（含 HR）
       * 403 `not_boss`；**還沒設定老闆**（null）時任何 HR 可以做第一次設定（否則沒人能設）。
       * 判斷看合併後的有效值（不是只看請求有沒有帶這個鍵），見 PUT /api/tenant/settings。
       * 新老闆必須是本租戶員工（400 invalid_employee）；存進去的 id 一律小寫。
       */
      approval: z
        .object({
          fallbackApproverEmpId: z.string().uuid().nullable().optional(),
        })
        .optional(),
      /**
       * ESS 分頁限縮：employment_type → 可見的分頁 key 清單（例如
       * { intern: ["home","punches","requests","notifications","mydata"] }）。
       * 已移除的分頁 key（例如 2026-10-11 拿掉的個人班表 `schedule`）還存在設定裡也無妨：前端 visibleTabs
       * 忽略不認得的 key，middleware/ess-tab-guard.ts 的路由對照表也沒有它，留著無害。
       * 沒列的身分類別＝全部可見；tab key 定義見 apps/web/src/lib/ess-tabs.ts 的 ESS_TABS。
       */
      essTabs: z.record(z.string().trim().min(1), z.array(z.string().trim().min(1))).optional(),
      /**
       * 後台導覽的隱藏模組開關：module key → 是否列在分頁列（true 才顯示，缺席＝隱藏，直開網址不擋）。
       * key 定義見 apps/web/src/lib/admin-nav.ts 的 ADMIN_MODULES（前端只讀認得的 key）。
       */
      adminModules: z.record(z.string().trim().min(1), z.boolean()).optional(),
      /**
       * 出勤月表（B8 假單月底核銷）approve 關卡：預設 false（月表異常
       * unsettled_leave_in_period 只是 warn）；true 時升級為 error，approve
       * 前必須先核銷完當月已核准假單。見 routes/attendance-sheets.ts 的
       * approve 409 檢查與 services/attendance-sheets.ts 的 computeAnomalies。
       */
      attendance: z
        .object({
          blockApproveOnUnsettledLeave: z.boolean().optional(),
          /**
           * 一例一休（2026-10-17，services/day-type.ts）：例假是星期幾（0＝週日…6＝週六，預設 0）、
           * 休息日是星期幾（預設：例假週日→週六、例假週六→週日）。行事曆沒有列的日子依此判；
           * POST /calendar/generate 也依此產生例假／休息日。員工可在 employees.features 個人覆寫。
           */
          regularLeaveWeekday: z.number().int().min(0).max(6).optional(),
          restDayWeekday: z.number().int().min(0).max(6).optional(),
        })
        .optional(),
      /**
       * 發薪鎖定（2026-10-11）：`periodUnlockEmpIds`＝老闆指定「可以重新開放已結算月份」的員工（預設空陣列）。
       * 老闆（features.approval.fallbackApproverEmpId）本人永遠能解鎖，不必列在名單裡。
       * **只有老闆（或 platform_admin）能改這份名單**——其他人（含 HR）帶了不同的名單 → 403 `not_boss`
       * （見 PUT /api/tenant/settings）。名單裡的人必須是本租戶的員工。
       * ⚠️ 這支端點本身是 requireHrAdmin：老闆要是 hr_admin／platform_admin 才進得了（本系統的老闆就是 hr_admin，
       * 見 routes/group-overview.ts）。
       *
       * 權限邊界（2026-10-11 業主拍板，services/privileged-accounts.ts）——HR 不能靠下面三條路變成老闆：
       *   ① 換老闆設定（approval.fallbackApproverEmpId）→ 2026-11-17 起一律只限在職 platform_admin（老闆交棒、HR 第一次設定都不行）；
       *   ② 指派 platform_admin 角色（POST/PATCH /employees、批次建立帳號）→ 只有 platform_admin；
       *   ③ 重設／接管老闆、老闆指定的解鎖人、hr_admin、platform_admin 的密碼（重設密碼、寄重設／邀請信、
       *      批次建立綁到既有列）→ 只有老闆或 platform_admin。
       * 剩下 HR 能做、但**不會**變成老闆的事：停用／改名等員工維護、重設一般員工的密碼、建立新的 hr_admin 帳號。
       */
      payroll: z
        .object({
          periodUnlockEmpIds: z.array(z.string().uuid()).max(50).optional(),
          /** 發放確認後自動寄薪資條 Email（2026-12-27；沒設＝開）。 */
          autoEmailPayslips: z.boolean().optional(),
          /** 所得稅代扣（2026-12-27：預設啟用查表，管理員可關閉；flat5＝未填免稅額申報表 5%）。 */
          incomeTax: z
            .object({
              enabled: z.boolean().optional(),
              method: z.enum(["table", "flat5"]).optional(),
            })
            .optional(),
        })
        .optional(),
      /** 工作日誌主動通知（2026-12-25）：沒設＝暫停；見 @hr/rules isWorklogNotificationsEnabled。 */
      worklog: z.object({ notificationsEnabled: z.boolean().optional() }).optional(),
      /** 會主動通知同仁的排程（每日待辦摘要、專案任務到期提醒）：沒設＝關；見 @hr/rules isScheduledNoticeEnabled。 */
      scheduledNotices: z.object({ dailyDigest: z.boolean().optional(), projectTaskReminders: z.boolean().optional() }).optional(),
      /** 打卡後宣導彈窗（2026-12-24，services/punch-notice.ts）；title／body 空字串＝用預設文字。改內容＝新版，會再提示一次。 */
      punchNotice: z
        .object({
          enabled: z.boolean().optional(),
          title: z.string().trim().max(100).optional(),
          body: z.string().trim().max(3000).optional(),
        })
        .optional(),
      /** 未打卡提醒（2026-12-24，services/punch-reminders.ts）：時間為租戶時區 HH:MM。 */
      punchReminders: z
        .object({
          enabled: z.boolean().optional(),
          /** 舊格式（時間清單）；有 startTime 就不看它。 */
          inTimes: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).min(1).max(4).optional(),
          /** 上班提醒：第一次時間＋間隔（排程每 5 分鐘跑一次，最小 5）＋次數。 */
          startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
          intervalMinutes: z.number().int().min(5).max(60).optional(),
          count: z.number().int().min(1).max(6).optional(),
          outTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
          excludeEmpIds: z.array(z.string().uuid()).max(100).optional(),
          /** 站內以外的通道；沒設＝只發站內。 */
          channels: z.array(z.enum(["email", "line"])).max(2).optional(),
        })
        .optional(),
      /**
       * 專案獎金池口徑（2026-10-27 業主決定，services/bonus-run.ts BONUS_POOL_BASES）：
       *   tax_inclusive_receipts（預設，沒設＝這個）＝公司原 Excel：累計含稅入帳 × 比例 × 個人%，不扣成本；
       *   gross_profit＝毛利制（入帳−已發生成本）。只影響有設獎金比例的專案；舊制手填池、固定金額不變。
       * 改這個值會改變所有未發放批次的金額，**只有老闆（或 platform_admin）能改**（403 not_boss）。
       */
      bonus: z
        .object({
          poolBasis: z.enum(["tax_inclusive_receipts", "gross_profit"]).optional(),
        })
        .optional(),
      /**
       * 帳號安全：allowWeakInitialPassword=true 時，HR 配發的密碼略過 Supabase 的弱密碼／外洩
       * 密碼（HIBP）檢查——POST /employees（建帳號、帶 password）改以 bcrypt hash 交給 GoTrue
       * createUser（password_hash）；POST /employees/:id/reset-password 帶 password（後台「設定
       * 密碼」）則繞過 GoTrue 直接寫 auth.users（sql/0038 auth_set_user_password）。兩者都是
       * HR 知道、員工下次登入就會被強制改掉的密碼；員工自設密碼（/me/password、set-password）
       * 仍走 GoTrue 檢查。見 services/password-policy.ts。
       */
      accounts: z
        .object({
          allowWeakInitialPassword: z.boolean().optional(),
        })
        .optional(),
      /**
       * 規則參數頁「表單參數」與「差勤模組設定」兩張卡（module-settings/page.tsx）。
       * 2026-09-20 前這兩個鍵沒宣告在這裡，zod 會整個 strip 掉——前端存了、畫面顯示成功、
       * DB 裡卻沒有，下次進頁面又變回預設值。目前只有前端讀，API 端沒有邏輯依賴。
       */
      formParameters: z
        .object({
          myDataRequiresApproval: z.boolean().optional(),
          editableFields: z.array(z.string().trim().min(1)).max(50).optional(),
          attachmentLimitKb: z.number().int().min(1).max(50_000).optional(),
        })
        .optional(),
      attendanceModule: z
        .object({
          activeYear: z.string().trim().regex(/^\d{4}$/).optional(),
          yearStatus: z.enum(["draft", "published", "locked"]).optional(),
          workCalendar: z.string().trim().max(60).optional(),
          attendanceCutoffDay: z.number().int().min(1).max(31).optional(),
          allowEmployeeDispute: z.boolean().optional(),
          enableAutoSettlement: z.boolean().optional(),
        })
        .optional(),
      /**
       * 角色可用範圍（W4 會計角色；2026-09-22 業主決策 3「範圍做成進階功能可勾選」）。
       * `accountant.sections`：後台可見分區 key 清單；`accountant.tabs`：分區 key →
       * 可見分頁 key 清單（分區沒列＝該區全部）。key 定義見 apps/web/src/lib/admin-nav.ts
       * 的 ADMIN_SECTIONS／ADMIN_TABS；讀法（含側欄合併前的舊分區 key）在 @hr/rules accountantNavScope，沒設定時用
       * ACCOUNTANT_DEFAULT_SCOPE。設定頁整鍵覆蓋。API 端守門不讀這裡（requireFinance／
       * canSeeBonus 是寫死的），這只影響導覽可見性。
       */
      roles: z
        .object({
          accountant: z
            .object({
              sections: z.array(z.string().trim().min(1)).max(20).optional(),
              tabs: z.record(z.string().trim().min(1), z.array(z.string().trim().min(1)).max(40)).optional(),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
})

tenantRouter.put(
  "/api/tenant/settings",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = tenantSettingsSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }

    try {
      const { data: current, error: currentErr } = await supabaseAdmin
        .from("tenants")
        .select("branding, features")
        .eq("id", tenantId)
        .single()
      if (currentErr || !current) {
        res.status(404).json({ error: "tenant_not_found" })
        return
      }

      const branding = {
        ...((current.branding as Record<string, unknown>) ?? {}),
        ...((parsed.data.branding as Record<string, unknown> | undefined) ?? {}),
      }
      const currentFeatures = (current.features as Record<string, unknown>) ?? {}
      const incomingFeatures = (parsed.data.features as Record<string, unknown> | undefined) ?? {}
      const features: Record<string, unknown> = { ...currentFeatures, ...incomingFeatures }
      // payroll、approval 是巢狀設定：合併而不是整鍵覆蓋。payroll：之後在裡面加別的設定不會被只帶 periodUnlockEmpIds 的
      // 請求洗掉；approval：帶 `approval: {}` 不會把老闆洗成空（要清除老闆得明確帶 fallbackApproverEmpId: null）。
      // attendance 同理：只帶 regularLeaveWeekday 不會洗掉 blockApproveOnUnsettledLeave。
      for (const key of ["payroll", "approval", "attendance", "bonus", "punchNotice", "punchReminders", "scheduledNotices"] as const) {
        if (incomingFeatures[key] !== undefined) {
          features[key] = { ...asRecord(currentFeatures[key]), ...asRecord(incomingFeatures[key]) }
        }
      }
      // 老闆 id 一律存小寫（簽核鏈與解鎖權限都拿它跟員工 id 比對；uuid 大小寫不影響 DB，但字串比對會）。
      const incomingBoss = asRecord(incomingFeatures.approval).fallbackApproverEmpId
      if (typeof incomingBoss === "string") {
        features.approval = { ...asRecord(features.approval), fallbackApproverEmpId: incomingBoss.toLowerCase() }
      }

      // 呼叫者（員工列）：換老闆／改解鎖名單都要看是不是老闆或 platform_admin，最多查一次。
      let selfLoaded = false
      let selfRow: Awaited<ReturnType<typeof resolveSelf>> = null
      const loadSelf = async () => {
        if (!selfLoaded) {
          const userId = req.auth?.userId
          selfRow = userId ? await resolveSelf(tenantId, userId) : null
          selfLoaded = true
        }
        return selfRow
      }

      // 以「合併後的有效值」比對目前的設定（不是只看請求有沒有帶某個鍵——否則帶 `payroll: {}` 之類的請求也能改到）。
      const before = unlockPolicyOf(currentFeatures)
      const after = unlockPolicyOf(features)

      // 更換老闆設定（2026-10-11 業主拍板；2026-11-17 收緊）：設定／更換／清除老闆一律只限在職 platform_admin
      // （services/privileged-accounts.ts canChangeBoss）。否則 403 not_boss。
      const bossIsChanging = bossChanged(before, after)
      let bossActorId: string | null = null
      if (bossIsChanging) {
        const self = await loadSelf()
        // 第一次設定老闆：租戶有在職 platform_admin 時只限 platform_admin；HR 任何情況都不能把自己設成老闆（第二輪 M3）。
        const hasActivePlatformAdmin = before.bossEmpId === null ? (await loadPlatformAdminEmpIds(tenantId)).length > 0 : false
        if (!self || !canChangeBoss(before, self, { newBossEmpId: after.bossEmpId, hasActivePlatformAdmin })) {
          res.status(403).json({ error: "not_boss", message: BOSS_SETTING_MESSAGE })
          return
        }
        bossActorId = self.id
        if (after.bossEmpId) {
          const { data: boss, error: bossErr } = await supabaseAdmin
            .from("employees")
            .select("id")
            .eq("tenant_id", tenantId)
            .eq("id", after.bossEmpId)
            .maybeSingle()
          if (bossErr) {
            next(new Error(`PUT /api/tenant/settings (boss employee): ${bossErr.message}`))
            return
          }
          if (!boss) {
            res.status(400).json({ error: "invalid_employee", employeeIds: [after.bossEmpId] })
            return
          }
        }
      }

      // 發薪鎖定的解鎖名單（features.payroll.periodUnlockEmpIds）：名單有變更，呼叫者必須是老闆（或 platform_admin），
      // 否則 403 not_boss；老闆是以**目前**設定的人為準（同一個請求不能一邊換老闆一邊改名單）。
      const unlockListChanged = !sameEmployeeSet(before.designatedEmpIds, after.designatedEmpIds)
      let unlockActorId: string | null = null
      if (unlockListChanged) {
        const self = await loadSelf()
        if (!self || !canEditUnlockList(before, self)) {
          res.status(403).json({ error: "not_boss", message: "只有老闆可以指定誰能重新開放已結算的月份" })
          return
        }
        unlockActorId = self.id
        if (after.designatedEmpIds.length > 0) {
          const { data: found, error: foundErr } = await supabaseAdmin
            .from("employees")
            .select("id")
            .eq("tenant_id", tenantId)
            .in("id", after.designatedEmpIds)
          if (foundErr) {
            next(new Error(`PUT /api/tenant/settings (unlock employees): ${foundErr.message}`))
            return
          }
          const known = new Set(((found ?? []) as Array<{ id: string }>).map((r) => r.id.toLowerCase()))
          const unknown = after.designatedEmpIds.filter((id) => !known.has(id))
          if (unknown.length > 0) {
            res.status(400).json({ error: "invalid_employee", employeeIds: unknown })
            return
          }
        }
      }
      // 獎金池口徑（features.bonus.poolBasis）：有效值變了 → 只有老闆（或 platform_admin），以**目前**的老闆為準。
      const poolBasisOf = (f: Record<string, unknown>) => parseBonusPoolBasis(asRecord(f.bonus).poolBasis)
      const poolBasisChanged = poolBasisOf(currentFeatures) !== poolBasisOf(features)
      if (poolBasisChanged) {
        const self = await loadSelf()
        if (!self || !canEditUnlockList(before, self)) {
          res.status(403).json({ error: "not_boss", message: "只有老闆可以變更獎金計算方式" })
          return
        }
      }
      // 未打卡提醒的不提醒名單：有帶就必須全部是本租戶員工；存成去重、小寫。
      const incomingExclude = (incomingFeatures.punchReminders as { excludeEmpIds?: string[] } | undefined)?.excludeEmpIds
      if (incomingExclude !== undefined) {
        const ids = Array.from(new Set(incomingExclude.map((id) => id.toLowerCase())))
        if (ids.length > 0) {
          const { data: found, error: foundErr } = await supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).in("id", ids)
          if (foundErr) {
            next(new Error(`PUT /api/tenant/settings (reminder exclusions): ${foundErr.message}`))
            return
          }
          const known = new Set(((found ?? []) as Array<{ id: string }>).map((r) => r.id.toLowerCase()))
          const unknown = ids.filter((id) => !known.has(id))
          if (unknown.length > 0) {
            res.status(400).json({ error: "invalid_employee", employeeIds: unknown, message: "不提醒名單裡有不屬於本公司的員工，請重新整理後再存" })
            return
          }
        }
        features.punchReminders = { ...asRecord(features.punchReminders), excludeEmpIds: ids }
      }
      // 請求有帶名單就存成去重、小寫的 id（比對一律小寫）——沒變更時也一樣，不留大小寫不一的髒值。
      if ((incomingFeatures.payroll as { periodUnlockEmpIds?: unknown } | undefined)?.periodUnlockEmpIds !== undefined) {
        features.payroll = {
          ...((features.payroll as Record<string, unknown> | undefined) ?? {}),
          periodUnlockEmpIds: after.designatedEmpIds,
        }
      }

      const { data, error } = await supabaseAdmin
        .from("tenants")
        .update({ branding, features })
        .eq("id", tenantId)
        .select("branding, features")
        .single()
      if (error || !data) {
        next(new Error(`PUT /api/tenant/settings: ${error?.message}`))
        return
      }
      forgetTenantFeatures(tenantId) // 本請求之後再讀租戶設定要讀到新值（lib/tenant-features.ts 請求內 memo）
      if (bossIsChanging) {
        await writeAuditLog({
          tenantId,
          tableName: "tenants",
          recordId: tenantId,
          action: "UPDATE",
          oldRow: { approval: { fallbackApproverEmpId: before.bossEmpId } },
          newRow: { approval: { fallbackApproverEmpId: after.bossEmpId } },
          actorEmpId: bossActorId,
          context: before.bossEmpId === null ? "PUT /api/tenant/settings — 首次設定老闆" : "PUT /api/tenant/settings — 更換老闆設定",
        })
      }
      if (unlockListChanged) {
        await writeAuditLog({
          tenantId,
          tableName: "tenants",
          recordId: tenantId,
          action: "UPDATE",
          oldRow: { payroll: { periodUnlockEmpIds: before.designatedEmpIds } },
          newRow: { payroll: { periodUnlockEmpIds: after.designatedEmpIds } },
          actorEmpId: unlockActorId,
          context: "PUT /api/tenant/settings — 老闆指定可重新開放已結算月份的人",
        })
      }
      const calendarRegeneration = weekendChangeHint(tenantWeekendPolicy(currentFeatures), tenantWeekendPolicy(data.features))
      // 獎金計算方式改了 → 未發放批次排程重算（非同步、失敗只 log；送審中／已核准金額變了會退回草稿）。
      if (poolBasisChanged) scheduleBonusRecompute(tenantId, "PUT /api/tenant/settings (bonus.poolBasis)")
      res.status(200).json({ branding: data.branding, features: data.features, ...(calendarRegeneration ? { calendarRegeneration } : {}) })
    } catch (err) {
      next(err)
    }
  },
)
