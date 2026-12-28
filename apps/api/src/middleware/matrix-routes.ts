import type { PermissionLevel } from "@hr/rules"

/**
 * 權限矩陣 → 路由對照（2026-12-28）：「權限總覽」每一格管到哪些端點。
 *
 * 由 middleware/matrix-guard.ts 在 requireTenant 裡讀，**疊在既有角色守門之上、只會收緊**：
 * 等級不夠的人在這支端點上被當成一般員工——requireHrAdmin／requireFinance 會 403，員工自助共用的端點
 * （例如 GET /attendance-sheets、GET /payslips）則只剩自己的資料，部門主管、專案負責人、簽核人這些
 * 「不是靠角色拿到的權限」照舊。
 *
 * GET＝view、其餘＝edit（`!view` 標記的是「POST 但只是試算／查詢」）。只列「角色能看到或改到別人資料」的端點；
 * 純自助（/my/*、/me/*、打卡、送單、簽核）不列。路徑要跟 router 註冊的字串一模一樣，
 * __tests__/permission-matrix-routes.test.ts 會驗：每一條都真的存在，而且每支 HR／財務端點都有歸屬。
 */
const TABLE: Record<string, readonly string[]> = {
  "hr.employees": [
    "POST /employees", "PATCH /employees/:id", "POST /employees/assign-company", "POST /employees/:id/reset-password",
    "POST /employees/:id/deactivate", "POST /employees/bulk-invite", "POST /employees/:id/invite", "POST /employees/:id/send-reset",
    "GET /employees/:empId/profile", "PUT /employees/:empId/profile", "POST /employees/:empId/profile/photo",
    "DELETE /employees/:empId/profile/photo", "POST /employees/:empId/job-history",
    "POST /departments", "PATCH /departments/:id", "DELETE /departments/:id",
    "GET /employee-mailboxes", "PUT /employee-mailboxes/:employeeId", "GET /employee-mailboxes/export",
    "GET /profile-change-requests", "POST /profile-change-requests/:id/approve", "POST /profile-change-requests/:id/reject",
    "GET /dashboard/headcount", "GET /reports/headcount",
  ],
  "hr.attendance": [
    "POST /attendance-sheets/generate", "GET /attendance-sheets", "GET /attendance-sheets/:id",
    "PATCH /attendance-sheets/:id/days/:date", "POST /attendance-sheets/:id/submit", "POST /attendance-sheets/:id/review",
    "POST /attendance-sheets/:id/approve", "POST /attendance-sheets/batch-approve", "GET /attendance-sheets/anomaly-groups",
    "POST /attendance-sheets/batch-ack", "POST /attendance-sheets/batch-submit", "POST /attendance-sheets/:id/return",
    "POST /attendance-sheets/:id/reopen", "POST /attendance-sheets/:id/recompute", "GET /attendance-sheets/period-closes",
    "GET /attendance-sheets/:id/snapshots", "GET /attendance-sheets/:id/export.xlsx", "GET /attendance-sheets/export.xlsx",
    "GET /employees/:id/statements", "GET /employees/:id/attendance-statement.xlsx",
    "POST /attendance/settle", "GET /attendance-days", "POST /attendance/scan-missing-punch", "GET /attendance/anomalies",
    "GET /attendance/late-stats", "GET /attendance/punch-overview", "GET /attendance/punch-overview/export.xlsx",
    "GET /punch", "POST /punch/manual", "POST /punch/manual/import", "GET /punch/notice/acks",
    "GET /late-reports", "GET /worklogs", "GET /work-plans", "GET /worklog-interviews", "PATCH /worklog-interviews/:id",
    "PUT /calendar/days", "POST /calendar/generate", "DELETE /calendar/days/:date", "GET /calendar/readiness",
    "POST /calendar/import/fetch", "GET /calendar/import/drafts", "GET /calendar/import/drafts/:id",
    "PATCH /calendar/import/drafts/:id", "POST /calendar/import/drafts/:id/approve", "POST /calendar/import/regenerate",
    "POST /shifts", "PATCH /shifts/:id", "DELETE /shifts/:id",
    "POST /leave-types", "GET /leave-types/statutory-presets", "PATCH /leave-types/:id", "DELETE /leave-types/:id",
    "GET /leave-balances", "PUT /leave-balances", "POST /leave-balances/annual-grant", "GET /leave-balances/overview",
    "GET /leave-balances/overview/export.xlsx", "GET /leave-balances/employees/:employeeId", "POST /leave-balances/adjustments",
    "GET /leave-register", "GET /leave-register/export.xlsx",
    "GET /leave-settlement", "GET /leave-settlement/export.xlsx", "POST /leave-settlement/settle", "POST /leave-settlement/unsettle",
    "GET /comp-time", "POST /comp-time/adjust",
    "GET /special-leave-days", "POST /special-leave-days", "PATCH /special-leave-days/:id", "DELETE /special-leave-days/:id",
    "GET /reports/attendance", "GET /reports/leave", "GET /reports/unapproved-overtime",
  ],
  "hr.payroll": [
    "GET /salary/:employeeId", "PUT /salary/:employeeId", "GET /salary-structures/incomplete",
    "GET /salary/:employeeId/fixed-allowances", "POST /salary/:employeeId/fixed-allowances",
    "PATCH /fixed-allowances/:id", "DELETE /fixed-allowances/:id",
    "GET /salary/:employeeId/history", "POST /salary/:employeeId/salary-adjustments",
    "POST /salary/:employeeId/insured-changes", "DELETE /salary/:employeeId/insured-changes/:id",
    "GET /salary/:employeeId/raises", "POST /salary/:employeeId/raises",
    "POST /salary/:employeeId/raises/:id/complete", "POST /salary/:employeeId/raises/:id/cancel",
    "POST /payroll/run", "GET /payslips", "GET /payslips/:id", "GET /payslips/:id/finalize-check",
    "POST /payslips/:id/finalize", "POST /payslips/:id/send", "POST /payslips/send-batch",
    "GET /employees/:id/payslip-statement.xlsx",
    "GET /payroll-periods/:period/live-pay", "GET /payroll-periods/:period/checklist", "GET /payroll-periods/:period/employees",
    "GET /payroll-periods/:period/run-check", "POST /payroll-periods/:period/close", "POST /payroll-periods/:period/reopen",
    "GET /payroll-adjustments", "POST /payroll-adjustments", "PATCH /payroll-adjustments/:id", "DELETE /payroll-adjustments/:id",
    "GET /payroll-payments", "POST /payroll-payments/confirm", "PATCH /payroll-payments/:id", "POST /payroll-payments/:id/void",
    "GET /payroll-payments/annual", "GET /payroll-payments/annual.xlsx",
    "GET /nhi-dependents", "POST /nhi-dependents", "PATCH /nhi-dependents/:id", "DELETE /nhi-dependents/:id",
    "GET /nhi-dependents-count/:employeeId", "PUT /nhi-dependents-count/:employeeId",
    "POST /salary-adjustments/import", "GET /non-employee-income", "POST /non-employee-income", "PATCH /non-employee-income/:id",
    "GET /income-tax-dependents", "POST /income-tax-dependents", "PATCH /income-tax-dependents/:id", "DELETE /income-tax-dependents/:id",
    "GET /salary-adjustments", "POST /salary-adjustments", "PATCH /salary-adjustments/:id", "DELETE /salary-adjustments/:id",
    // AI 月報與問答會讀到薪資數字，跟著薪資這一格走。
    "POST /ai/report-summary !view", "POST /ai/ask !view",
    "POST /payroll/tax/compute", "GET /tax-filing/export", "GET /reports/payroll",
    "GET /leave-expiry", "POST /leave-expiry/:balanceId", "PATCH /leave-expiry/settlements/:id", "DELETE /leave-expiry/settlements/:id",
    "GET /overtime-settlements", "GET /overtime-settlements/export.xlsx", "POST /overtime-settlements",
    "PATCH /overtime-settlements/:id", "POST /overtime-settlements/:id/pay",
    "GET /festival-bonuses", "GET /festival-bonuses/export.xlsx", "POST /festival-bonuses/prepare",
    "POST /festival-bonuses/pay", "PATCH /festival-bonuses/:id",
    "POST /bonus-runs/preview !view", "GET /bonus-runs/summary", "GET /bonus-runs", "POST /bonus-runs", "GET /bonus-runs/:id",
    "GET /bonus-runs/:id/export.xlsx", "PATCH /bonus-runs/:id", "POST /bonus-runs/:id/pay", "POST /bonus-runs/:id/submit",
    "POST /bonus-runs/:id/withdraw", "POST /bonus-runs/:id/reverse", "DELETE /bonus-runs/:id",
  ],
  "hr.recruitment": ["job-requisitions", "candidates", "interviews", "offers"].flatMap((s) => [
    `GET /${s}`, `POST /${s}`, `PATCH /${s}/:id`, `DELETE /${s}/:id`,
  ]),
  "hr.kpi": [
    "GET /kpi-reviews", "POST /kpi-reviews", "PATCH /kpi-reviews/:id", "POST /kpi-reviews/:id/submit",
    "POST /kpi-reviews/:id/finalize", "GET /kpi-bonus-settings", "PUT /kpi-bonus-settings",
    "POST /kpi-templates", "PATCH /kpi-templates/:id", "DELETE /kpi-templates/:id",
  ],
  // 放款單本身（/disbursements*）由路由上的 requireCapability 守；這裡是請款／入帳／廠商期款。
  "finance.disbursements": [
    "GET /projects/:id/billings", "PUT /projects/:id/billings", "POST /billings/:id/bill", "POST /billings/:id/unbill",
    "POST /billings/:id/invoice", "POST /billings/:id/uninvoice", "POST /billings/:id/reinvoice",
    "POST /billings/:id/receive", "POST /billings/:id/unreceive",
    "GET /projects/:id/subcontracts", "PUT /projects/:id/subcontracts", "PUT /projects/:id/subcontracts/:sid/payments",
    "POST /projects/:id/subcontracts/:sid/payments/:installmentNo/accept",
    "GET /projects/annual", "GET /projects/receivables",
  ],
  "finance.expenses": [
    "GET /advances", "GET /advances/outstanding", "POST /advances/:id/pay", "GET /advances/:id/settlement-preview",
    "POST /advances/:id/settle", "POST /advances/:id/void",
    "GET /expenses", "PATCH /expenses/:id", "GET /expenses/:id/attachments", "PUT /expense-categories", "PUT /expense-settings",
    "GET /expense-settlements/:period/review", "POST /expense-settlements/:period/settle", "GET /expense-settlements",
  ],
  "finance.directory": [
    "POST /clients", "PATCH /clients/:id", "DELETE /clients/:id",
    "GET /vendors", "POST /vendors", "POST /vendors/reorder", "PUT /vendors/:id/contacts", "PATCH /vendors/:id",
    "DELETE /vendors/:id", "GET /vendors/:id/card", "POST /vendors/card-scan",
    "GET /vendors/:id/bank-accounts", "POST /vendors/:id/bank-accounts", "PATCH /vendors/:id/bank-accounts/:accountId",
    "POST /vendors/:id/bank-accounts/:accountId/disable", "GET /vendor-bank-changes",
    "PUT /companies", "DELETE /companies/:id",
  ],
  "projects.view": [
    "POST /projects", "PATCH /projects/:id", "PATCH /projects/:id/code", "DELETE /projects/:id",
    "POST /projects/:id/members", "PATCH /projects/:id/members/:memberId", "DELETE /projects/:id/members/:memberId",
    "PUT /project-settings", "POST /projects/:id/duplicate", "PUT /projects/:id/replaced-unpaid-bonus",
    "POST /projects/statuses", "POST /projects/statuses/reorder", "PATCH /projects/statuses/:id", "DELETE /projects/statuses/:id",
    "POST /projects/:id/board-move", "POST /projects/:id/notes", "DELETE /projects/:id/notes/:noteId",
    "POST /projects/:id/documents/upload-url", "POST /projects/:id/documents", "POST /projects/:id/documents/:docId/restore",
    "DELETE /projects/:id/documents/:docId", "POST /projects/:id/application-versions",
    "PUT /projects/:id/main-contract", "POST /projects/:id/contracts", "PATCH /contracts/:id", "DELETE /contracts/:id",
    "POST /contracts/:id/switch-to-quotation",
    "POST /project-templates", "POST /project-tasks/reminders/run",
  ],
  "admin.settings": [
    "PUT /api/tenant/settings", "GET /rule-config/versions", "PUT /rule-config", "GET /approval-flows", "PUT /approval-flows/:kind",
    "GET /notifications/channel-status", "POST /notifications/deliver-pending", "GET /punch-reminders/line-status",
    "GET /law-watch", "GET /law-watch/runs", "GET /law-watch/runs/:id",
    "POST /knowledge/documents/upload-url", "POST /knowledge/documents", "POST /knowledge/documents/:id/reindex",
    "DELETE /knowledge/documents/:id",
    "PUT /option-lists/:key", "POST /option-lists/:key/items", "DELETE /option-lists/:key/:code",
    "POST /demo/seed",
  ],
  "admin.audit": [
    "GET /audit-logs", "GET /audit-logs/tables",
    "GET /backups", "POST /backups/run", "GET /backups/:period/files/:name/url", "GET /backups/:period/runs/:run/files/:name/url",
    "GET /backups/:period/runs/:run/tables/:table/rows",
    "GET /project-backups", "POST /project-backups/run", "GET /project-backups/:id/view", "GET /project-backups/:id/files/:name/url",
  ],
}

export interface MatrixRoute {
  capability: string
  min: PermissionLevel
}

export const MATRIX_ROUTES: ReadonlyMap<string, MatrixRoute> = new Map(
  Object.entries(TABLE).flatMap(([capability, routes]) =>
    routes.map((entry): [string, MatrixRoute] => {
      const viewOnly = entry.endsWith(" !view")
      const key = viewOnly ? entry.slice(0, -" !view".length) : entry
      return [key, { capability, min: viewOnly || key.startsWith("GET ") ? "view" : "edit" }]
    }),
  ),
)

/** 批次匯入依匯入的東西決定歸哪一格（/imports/:kind）。 */
const IMPORT_CAPABILITY: Record<string, string> = {
  employees: "hr.employees",
  "salary-adjustments": "hr.payroll",
  punches: "hr.attendance",
  holidays: "hr.attendance",
}

export function matrixRouteFor(method: string, routePath: unknown, params: Record<string, unknown>): MatrixRoute | null {
  if (typeof routePath !== "string") return null
  if (routePath.startsWith("/imports/:kind")) {
    const capability = IMPORT_CAPABILITY[String(params.kind)]
    return capability ? { capability, min: "edit" } : null
  }
  return MATRIX_ROUTES.get(`${method === "HEAD" ? "GET" : method} ${routePath}`) ?? null
}
