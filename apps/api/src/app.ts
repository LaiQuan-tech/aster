import express, { type Request, type Response, type NextFunction } from "express"
import cors from "cors"
import { logger } from "./lib/logger.js"
import { adminTenantsRouter } from "./routes/admin-tenants.js"
import { tenantRouter } from "./routes/tenant.js"
import { permissionsRouter } from "./routes/permissions.js"
import { employeesRouter } from "./routes/employees.js"
import { employeeStatementsRouter } from "./routes/employee-statements.js"
import { authAccountsRouter } from "./routes/auth-accounts.js"
import { departmentsRouter } from "./routes/departments.js"
import { shiftsRouter } from "./routes/shifts.js"
import { punchRouter } from "./routes/punch.js"
import { punchOverviewRouter } from "./routes/punch-overview.js"
import { leaveTypesRouter } from "./routes/leave-types.js"
import { approvalFlowsRouter } from "./routes/approval-flows.js"
import { requestsRouter } from "./routes/requests.js"
import { vehiclesRouter } from "./routes/vehicles.js"
import { worklogsRouter } from "./routes/worklogs.js"
import { announcementFilesRouter } from "./routes/announcement-files.js"
import { announcementsRouter } from "./routes/announcements.js"
import { payrollPaymentsRouter } from "./routes/payroll-payments.js"
import { meRouter } from "./routes/me.js"
import { ruleConfigRouter } from "./routes/rule-config.js"
import { salaryRouter } from "./routes/salary.js"
import { fixedAllowancesRouter } from "./routes/fixed-allowances.js"
import { salaryHistoryRouter } from "./routes/salary-history.js"
import { salaryRaisesRouter } from "./routes/salary-raises.js"
import { attendanceRouter } from "./routes/attendance.js"
import { attendanceSheetsRouter } from "./routes/attendance-sheets.js"
import { exportsRouter } from "./routes/exports.js"
import { calendarRouter } from "./routes/calendar.js"
import { calendarImportRouter } from "./routes/calendar-import.js"
import { payrollRouter } from "./routes/payroll.js"
import { payrollPeriodsRouter } from "./routes/payroll-periods.js"
import { payrollLiveRouter } from "./routes/payroll-live.js"
import { payrollAdjustmentsRouter } from "./routes/payroll-adjustments.js"
import { leaveBalancesRouter } from "./routes/leave-balances.js"
import { leaveExpiryRouter } from "./routes/leave-expiry.js"
import { rejectImplausibleDates } from "./middleware/date-guard.js"
import { leaveRegisterRouter } from "./routes/leave-register.js"
import { compTimeRouter } from "./routes/comp-time.js"
import { reportsRouter } from "./routes/reports.js"
import { detectionRouter } from "./routes/detection.js"
import { notificationsRouter } from "./routes/notifications.js"
import { aiRouter } from "./routes/ai.js"
import { demoRouter } from "./routes/demo.js"
import { kpiTemplatesRouter } from "./routes/kpi-templates.js"
import { kpiReviewsRouter } from "./routes/kpi-reviews.js"
import { employeeProfileRouter } from "./routes/employee-profile.js"
import { recruitmentRouter } from "./routes/recruitment.js"
import { payrollTaxRouter } from "./routes/payroll-tax.js"
import { dashboardRouter } from "./routes/dashboard.js"
import { expensesRouter } from "./routes/expenses.js"
import { advancesRouter } from "./routes/advances.js"
import { attachmentsRouter } from "./routes/attachments.js"
import { internalJobsRouter } from "./routes/internal-jobs.js"
import { personalNotesRouter } from "./routes/personal-notes.js"
import { preferencesRouter } from "./routes/preferences.js"
import { projectsRouter } from "./routes/projects.js"
import { projectTasksRouter } from "./routes/project-tasks.js"
import { projectDocumentsRouter } from "./routes/project-documents.js"
import { projectDuplicateRouter } from "./routes/project-duplicate.js"
import { contractsRouter } from "./routes/contracts.js"
import { applicationVersionsRouter } from "./routes/application-versions.js"
import { billingSharesRouter } from "./routes/billing-shares.js"
import { billingsRouter } from "./routes/billings.js"
import { projectsAnnualRouter } from "./routes/projects-annual.js"
import { projectBoardRouter } from "./routes/project-board.js"
import { projectNotebookRouter } from "./routes/project-notebook.js"
import { projectBackupsRouter } from "./routes/project-backups.js"
import { subcontractsRouter } from "./routes/subcontracts.js"
import { clientsRouter } from "./routes/clients.js"
import { companiesRouter } from "./routes/companies.js"
import { optionListsRouter } from "./routes/option-lists.js"
import { companyPagesRouter } from "./routes/company-pages.js"
import { employeeMailboxesRouter } from "./routes/employee-mailboxes.js"
import { vendorsRouter } from "./routes/vendors.js"
import { vendorBankAccountsRouter } from "./routes/vendor-bank-accounts.js"
import { vendorBankChangesRouter } from "./routes/vendor-bank-changes.js"
import { knowledgeRouter } from "./routes/knowledge.js"
import { disbursementsRouter } from "./routes/disbursements.js"
import { disbursementDraftsRouter } from "./routes/disbursement-drafts.js"
import { disbursementReportsRouter } from "./routes/disbursement-reports.js"
import { leaveSettlementRouter } from "./routes/leave-settlement.js"
import { auditLogsRouter } from "./routes/audit-logs.js"
import { bonusRunsRouter } from "./routes/bonus-runs.js"
import { importsRouter } from "./routes/imports.js"
// 2026-09-23 需求補齊（WP0 先掛空 router 與 no-op middleware，功能 WP 只填檔案內容）
import { overtimeSettlementsRouter } from "./routes/overtime-settlements.js"
import { festivalBonusesRouter } from "./routes/festival-bonuses.js"
import { dutyRostersRouter } from "./routes/duty-rosters.js"
import { dutySwapsRouter } from "./routes/duty-swaps.js"
import { specialLeaveDaysRouter } from "./routes/special-leave-days.js"
import { profileChangeRequestsRouter } from "./routes/profile-change-requests.js"
import { internalCronRouter } from "./routes/internal-cron.js"
// 2026-10-11 集團總覽
import { groupOverviewRouter } from "./routes/group-overview.js"
import { bonusSheetRouter } from "./routes/bonus-sheet.js"
import { essTabGuard } from "./middleware/ess-tab-guard.js"
import { periodClosedErrorHandler } from "./middleware/period-closed.js"
import { projectDeletedErrorHandler } from "./middleware/project-deleted.js"
import { privilegeErrorHandler } from "./middleware/privilege-error.js"
import { runWithRequestContext } from "./lib/request-context.js"
import { bearerOf, isInternalToken, isLoopbackAddress, resolveInternalIdentity } from "./lib/internal-identity.js"
import { mcpPublicRouter } from "./routes/mcp-oauth.js"
import { mcpRouter } from "./routes/mcp.js"
import { mcpKeysRouter } from "./routes/mcp-keys.js"
import { lineFilesRouter } from "./routes/line-files.js"
import { lineBindingRouter, lineNotifyWebhookRouter } from "./routes/line-binding.js"
import { punchNoticeRouter } from "./routes/punch-notice.js"
import { lawWatchRouter } from "./routes/law-watch.js"
import { DEFAULT_PENSION_WAGE_BRACKETS, STATUTORY_LEAVES, STATUTORY_TW } from "@hr/rules"
import { setStatutoryVersionProvider } from "./services/law-watch/builtin.js"
import { createBuiltinProvider } from "./services/law-watch/builtin-provider.js"

const WEB_ORIGINS = (process.env.WEB_ORIGINS ?? "http://localhost:3000")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean)

export const app = express()

// API 不給搜尋引擎收錄（2026-12-05 業主要求）：所有回應帶 X-Robots-Tag。/robots.txt 刻意「允許爬取」——
// 若 Disallow，Googlebot 讀不到 noindex，已收錄網址反而下不了架；擋收錄靠的是 X-Robots-Tag。
// 掛在最前面，MCP 路由與錯誤回應也都會帶到；Vercel 靜態的 public/index.html 由 vercel.json headers 補上。
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow")
  next()
})
app.get("/robots.txt", (_req: Request, res: Response) => {
  res.type("text/plain").send("User-agent: *\nAllow: /\n")
})

// MCP 連接（2026-11-02）：OAuth 中繼資料／DCR／token／撤銷與 /mcp 端點要給 claude.ai、ChatGPT 等外部用戶端打，
// CORS 與 body parser 自己處理（routes/mcp-oauth.ts、routes/mcp.ts），所以掛在全站 CORS（只放行 WEB_ORIGINS）之前。
app.use(mcpPublicRouter)
app.use(mcpRouter)
// LINE 收檔 → NAS 備份（2026-12-04）：webhook 要原始 body 驗簽、呼叫端是 LINE 與 NAS（不是瀏覽器），
// 所以同樣掛在全站 CORS 與 express.json 之前（routes/line-files.ts）。
app.use(lineFilesRouter)
// LINE 通知綁定的 webhook（2026-12-24）：同樣要原始 body 驗簽。
app.use(lineNotifyWebhookRouter)

// CORS — restrict to the configured web origins.
app.use(
  cors({
    origin: WEB_ORIGINS,
    credentials: true,
    // 預檢結果讓瀏覽器快取 2 小時（Chrome 上限 7200 秒）；沒帶時預設只有 5 秒，幾乎每個請求都要先多打一次 OPTIONS。
    maxAge: 7200,
  }),
)

// 12mb 是本機／非 Vercel 環境的保險。線上跑在 Vercel serverless，request body 上限約 4.5MB（超過平台直接回
// 413，到不了這裡），所以專案文件經 API 的 base64 上傳只收 ≤3MiB，更大的檔走簽名網址直傳 Storage
// （見 project-documents.ts 的 BASE64_MAX_BYTES／MAX_BYTES）。
app.use(express.json({ limit: "12mb" }))
app.use(rejectImplausibleDates) // 民國年誤填防呆（middleware/date-guard.ts）

// 稽核操作者情境：每個請求開一份 AsyncLocalStorage store（lib/request-context.ts），
// 後續 middleware／handler 查到呼叫者 employee 時 setActor()，supabaseAdmin 的
// fetch 就會自動夾 x-actor-emp-id／x-actor-route 給 DB trigger audit_row() 讀。
// `next()` 必須在 run() 內呼叫，Express 5 之後的 middleware／async handler 才會
// 落在同一個 store。route 延遲解析：req.route.path（'/employees/:id' 這種 pattern）
// 要到 route 層 match 後才有。
app.use((req: Request, res: Response, next: NextFunction) => {
  // MCP 程序內派送（lib/internal-identity.ts）：稽核 context 前面標 [mcp:<用戶端>]，DB trigger audit_row() 與
  // writeAuditLog 記的 context 因此都看得出「經由 MCP、哪個用戶端」。
  // 注意：下面的 loopback 來源檢查**不是防線**（Vercel 等平台上外部請求的 remoteAddress 也可能是 127.0.0.1），
  // 只是多一道便宜的過濾；真正的防線是內部 token 只存在本程序記憶體、256 bit 隨機、派送完立刻刪除（查無即 401）。
  const bearer = bearerOf(req.headers.authorization)
  let via: string | null = null
  if (isInternalToken(bearer)) {
    const identity = resolveInternalIdentity(bearer)
    if (!identity || !isLoopbackAddress(req.socket?.remoteAddress)) {
      res.status(401).json({ error: "invalid_token" })
      return
    }
    via = identity.via
  }
  runWithRequestContext(
    {
      route: () => {
        const pattern = (req.route as { path?: unknown } | undefined)?.path
        const route = `${req.method} ${typeof pattern === "string" ? pattern : req.path}`
        return via ? `[mcp:${via}] ${route}` : route
      },
    },
    () => next(),
  )
})

app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok" })
})

// ESS 分頁限縮的 API 層守門（M20）：所有 feature router 之前；WP0 為 no-op，WP2 填實。
app.use(essTabGuard)

// Feature routes.
app.use(adminTenantsRouter)
app.use(tenantRouter)
app.use(permissionsRouter) // /permissions 權限總覽矩陣（2026-12-27）
app.use(authAccountsRouter) // /employees/bulk-invite、/employees/:id/invite|send-reset、/auth/forgot-password、/me/password*
app.use(employeesRouter)
app.use(employeeStatementsRouter) // /employees/:id/statements、出勤統計表／薪資明細表 xlsx、/my/payslip-statement(s)
app.use(departmentsRouter)
app.use(shiftsRouter)
// 班表（/schedules）2026-10-11 隨班表功能移除（業主：不需要）：端點取消註冊 → 落到下面的 404。
app.use(punchRouter)
app.use(punchNoticeRouter) // /punch/notice*（打卡後宣導彈窗；2026-12-24）
app.use(lineBindingRouter) // /me/line-binding*（LINE 通知自助綁定；2026-12-24）
app.use(punchOverviewRouter) // /attendance/punch-overview*（打卡紀錄頁的當日總覽／週表，2026-10-27）
app.use(leaveTypesRouter)
app.use(approvalFlowsRouter)
app.use(requestsRouter)
app.use(announcementsRouter)
app.use(announcementFilesRouter)
app.use(meRouter)
app.use(ruleConfigRouter)
app.use(salaryRouter)
app.use(fixedAllowancesRouter) // /salary/:employeeId/fixed-allowances、/fixed-allowances/:id（員工固定津貼；2026-11-08）
app.use(salaryHistoryRouter) // /salary/:employeeId/history、salary-adjustments、insured-changes（調薪／投保調整歷程；2026-11-10）
app.use(salaryRaisesRouter) // /salary/:employeeId/raises（調薪中：新本薪＋舊投保，完成／取消；2026-11-17）
app.use(attendanceRouter)
app.use(attendanceSheetsRouter)
app.use(exportsRouter)
app.use(calendarRouter)
app.use(calendarImportRouter) // /calendar/import/*、/calendar/readiness（國定假日年度匯入，services/holiday-import.ts）
app.use(payrollRouter)
app.use(payrollPeriodsRouter) // /payroll-periods*（發薪鎖定：完成本月發薪／重新開放；2026-10-11）
app.use(payrollLiveRouter) // /payroll-periods/:period/live-pay（即時薪資：只算不存，HR 核對用；2026-12-27）
app.use(payrollAdjustmentsRouter) // /payroll-adjustments*（薪資一次性加減項＝前期更正：下月補發或扣回；2026-10-11）
app.use(leaveBalancesRouter)
app.use(leaveExpiryRouter) // /leave-expiry*（特休到期與未休折現；2026-12-27）
app.use(leaveRegisterRouter)
app.use(compTimeRouter)
app.use(reportsRouter)
app.use(detectionRouter)
app.use(notificationsRouter)
app.use(aiRouter)
app.use(demoRouter)
app.use(kpiTemplatesRouter)
app.use(kpiReviewsRouter)
app.use(employeeProfileRouter)
app.use(recruitmentRouter)
app.use(payrollTaxRouter)
app.use(dashboardRouter)
app.use(expensesRouter)
app.use(advancesRouter)
app.use(attachmentsRouter)
app.use(internalJobsRouter)
app.use(personalNotesRouter)
app.use(preferencesRouter)
app.use(projectsAnnualRouter) // /projects/annual、/projects/receivables 要在 /projects/:id 之前
app.use(projectBoardRouter) // /projects/board、/projects/statuses* 同上，要在 /projects/:id 之前
app.use(projectNotebookRouter) // /projects/:id/notebook、/projects/:id/notes（專案筆記本，sql/0207）
app.use(projectBackupsRouter) // /project-backups*、/internal/project-backups/monthly（專案明細每月備份）
app.use(projectTasksRouter)
app.use(projectsRouter)
app.use(projectDuplicateRouter) // /projects/:id/duplicate、/projects/:id/lineage（C2 複製專案）
app.use(projectDocumentsRouter)
app.use(contractsRouter)
app.use(applicationVersionsRouter) // /projects/:id/application-versions（申請單版本；2026-11-10）
app.use(billingSharesRouter) // /projects/:id/billing-shares（每期款獎金分潤；2026-11-11）
app.use(billingsRouter)
app.use(subcontractsRouter)
app.use(clientsRouter)
app.use(companiesRouter)
app.use(optionListsRouter) // /option-lists*（全站共用的選項清單：客戶分類等，登記表在 services/option-lists.ts）
app.use(companyPagesRouter)
app.use(employeeMailboxesRouter)
app.use(vendorsRouter)
app.use(vendorBankAccountsRouter)
app.use(vendorBankChangesRouter)
app.use(knowledgeRouter)
app.use(disbursementReportsRouter) // /disbursements/pivot、/disbursements/pivot.xlsx 要在 /disbursements/:id 之前
app.use(disbursementsRouter)
app.use(disbursementDraftsRouter) // /my/disbursement-drafts：承辦／經理建放款草稿並簽收
app.use(leaveSettlementRouter)
app.use(auditLogsRouter)
app.use(bonusRunsRouter) // /bonus-runs/preview、/bonus-runs/summary 要在 /bonus-runs/:id 之前（D1 獎金季發放批次）
app.use(importsRouter) // /imports/:kind/template、/imports/:kind（批次匯入：Excel 範本下載＋上傳）
// 2026-09-23 需求補齊
app.use(overtimeSettlementsRouter) // /my/overtime-cap、/overtime-settlements*（M1 加班超額另計；WP1）
app.use(payrollPaymentsRouter) // /payroll-payments*（發薪紀錄、全年加總；2026-12-27）
app.use(festivalBonusesRouter) // /festival-bonuses*（M6 三節獎金；WP7）
app.use(dutyRostersRouter) // /duty-rosters*（M8 值日／總機；WP8）
app.use(dutySwapsRouter) // /duty-swaps*（值日／總機換班，sql/0206）
app.use(specialLeaveDaysRouter) // /special-leave-days*（2026-11-17 特殊假日：颱風假等，有薪／無薪）
app.use(profileChangeRequestsRouter) // /profile-change-requests*（W6 員工改資料審核；WP8）
app.use(internalCronRouter) // /internal/leave/annual-grant、/internal/calendar/holiday-import（WP9；排程端點）
// 法規監測的「系統內建版本」：勞健保（statutory-tw）、勞退分級表、法定假別（statutory-leave-tw）。
setStatutoryVersionProvider(createBuiltinProvider({ insurance: STATUTORY_TW, pension: DEFAULT_PENSION_WAGE_BRACKETS, leaves: STATUTORY_LEAVES }))
app.use(lawWatchRouter) // /internal/cron/law-watch（Vercel Cron）、/law-watch*（後台「法規更新」；2026-12-24）
// 2026-10-11 集團總覽
app.use(groupOverviewRouter) // /group-overview、/group-overview/detail（跨公司入帳收入／放款支出／專案毛利；只有在職 platform_admin）
// 2026-10-27 獎金分潤總表（版面同公司「專案獎金總表」；集團財務權限）
app.use(bonusSheetRouter) // /bonus-sheet、/bonus-sheet/export.xlsx
// 2026-12-07 工作日誌＋每週計畫＋面談紀錄
app.use(worklogsRouter) // /my/worklog*、/my/worklogs*、/my/work-plans*、/worklogs、/work-plans、/worklog-interviews*（工作日誌；2026-12-07）
// 2026-11-05 公務車
app.use(vehiclesRouter) // /vehicles*、/vehicle-bookings*、/vehicle-trips*、/vehicle-settings（預約建立走 POST /requests kind='vehicle_booking'）
// 2026-11-02 MCP 連接：個人存取金鑰、已授權的 AI 應用（本人自助；MCP 自己不能打這組）
app.use(mcpKeysRouter) // /me/mcp/keys*、/me/mcp/grants*

// 404 fallback.
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "not_found" })
})

// 發薪鎖定：任何寫入端點或服務層丟出的 PeriodClosedError 一律回 409 { error: "period_closed", period }
// （services/period-lock.ts）；其他錯誤交給下面的 500。
app.use(periodClosedErrorHandler)
// 特權帳號邊界（services/privileged-accounts.ts）：PrivilegeError 一律回 403 { error: "not_boss" | "platform_admin_required", message }。
app.use(privilegeErrorHandler)
// 已刪除專案的子表寫入（DB 觸發器 assert_project_not_deleted，PD409）：一律回 409 { error: "project_deleted" }。
app.use(projectDeletedErrorHandler)

// Centralised error handler — must be last and have 4 args for Express to
// recognise it as an error handler.
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  logger.error({ err }, "unhandled error")
  res.status(500).json({ error: "internal_server_error" })
})
