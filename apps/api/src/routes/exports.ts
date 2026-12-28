import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { canSeePayrollMoney } from "../middleware/capability.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireFinance } from "../middleware/role.js"
import { isFinanceRole, isHrRole, resolveSelf } from "../middleware/scope.js"
import { resolveLetterhead } from "../lib/letterhead.js"
import { mapLimit } from "../lib/map-limit.js"
import { early } from "../lib/parallel.js"
import { buildAttendanceWorkbook, workbookToBuffer, toRocYear } from "../lib/xlsx/index.js"
import { companyEmployeeIds, readCompanyScope } from "../services/company-scope.js"
import { getSheetView, listSheets, loadSheetLayoutContext, SheetError } from "../services/attendance-sheets.js"
import { SHEET_TRANSITIONS, type SheetStatus, type SheetView } from "../services/attendance-sheet-types.js"

export const exportsRouter = Router()

/**
 * xlsx 匯出端點 — 出勤統計表（P1 出勤月表）。實際的 SheetView 組裝／授權規則
 * 全部在 services/attendance-sheets.ts；這裡只負責：認人（HR 或本人）、決定
 * 要不要含 money、組信頭（lib/letterhead.ts：tenants.name/branding，沒有地址就用常數）、呼叫
 * lib/xlsx 產生 workbook、回傳 xlsx 附件。
 */

/** 'YYYY-MM' → '115-06'（民國年，檔名用）。 */
function periodLabel(period: string): string {
  const [y, m] = period.split("-")
  return `${toRocYear(Number(y))}-${m}`
}

function sendXlsx(res: Response, buffer: Buffer, filename: string): void {
  res
    .status(200)
    .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    .setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
  res.send(buffer)
}

function handleError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof SheetError) {
    res.status(err.httpStatus).json({ error: err.code, ...(err.details ?? {}) })
    return
  }
  next(err)
}

/**
 * GET /attendance-sheets/:id/export.xlsx — 單一員工的月表。**兩道各自獨立的判斷**：
 * ①看得到誰＝財務層（HR／平台管理員／會計，isFinanceRole）可下載任何人的，其他人只能下載
 * 自己的——非本人又非財務層一律 404（不是 403，跟 routes/payroll.ts 的 /payslips/:id 一樣，
 * 不用 403 洩漏「這張月表存在」）；②看不看得到金額＝只有 HR／平台管理員（isHrRole），
 * 會計拿到的檔案不含 money 欄位（比照 routes/attendance-sheets.ts 的 canSeeMoney）。
 */
exportsRouter.get(
  "/attendance-sheets/:id/export.xlsx",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const { id } = req.params
    if (typeof id !== "string") {
      res.status(400).json({ error: "invalid_id" })
      return
    }

    try {
      const self = await resolveSelf(tenantId, userId)
      const canSeeAll = isFinanceRole(self?.role)
      const canSeeMoney = await canSeePayrollMoney(tenantId, userId, self?.role)

      const view = await getSheetView(tenantId, id, { includeMoney: canSeeMoney, hourlyLayout: true })
      if (!canSeeAll && view.employeeId !== self?.id) {
        res.status(404).json({ error: "not_found" })
        return
      }

      const letterhead = await resolveLetterhead(tenantId)
      const wb = await buildAttendanceWorkbook([view], letterhead)
      const buffer = await workbookToBuffer(wb)

      sendXlsx(res, buffer, `${periodLabel(view.period)} 出勤統計表-${view.employeeName}.xlsx`)
    } catch (err) {
      handleError(err, res, next)
    }
  },
)

/** 全員匯出同時組幾張月表（每張約 20 次讀取，不一次全開）。 */
const VIEW_CONCURRENCY = 5

const STATUS_VALUES = Object.keys(SHEET_TRANSITIONS) as [SheetStatus, ...SheetStatus[]]

const listQuerySchema = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/, "period must be YYYY-MM"),
  status: z.enum(STATUS_VALUES).optional(),
})

/**
 * GET /attendance-sheets/export.xlsx?period=YYYY-MM&status= — 財務層（HR／平台管理員／
 * 會計）可匯出全員一檔：listSheets 篩出這個月份（＋可選狀態）的月表，逐張 getSheetView
 * 組成同一個 workbook，一人一 sheet。**金額另判**：只有 HR／平台管理員拿得到 money 欄位，
 * 會計匯出的檔案不含金額（includeMoney: canSeeMoney）。
 */
exportsRouter.get(
  "/attendance-sheets/export.xlsx",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = listQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const { period, status } = parsed.data

    try {
      // 後台公司切換：只匯出這家公司的人；沒帶＝全員。
      const company = await readCompanyScope(tenantId, req.query.companyId)
      if (!company.ok) {
        res.status(400).json({ error: "invalid_company" })
        return
      }
      const scope = company.scope
      const staff = scope ? await companyEmployeeIds(tenantId, scope.companyId) : null
      const self = await resolveSelf(tenantId, userId)
      const canSeeMoney = await canSeePayrollMoney(tenantId, userId, self?.role)
      const items = (await listSheets(tenantId, { period, status })).filter((i) => !staff || staff.has(i.employeeId))
      const letterheadP = early(() => resolveLetterhead(tenantId))
      // 版型資料（規則、時區、薪資制度）整批讀一次，不逐張查。
      const layoutContext =
        items.length > 0
          ? await loadSheetLayoutContext(tenantId, period, [...new Set(items.map((i) => i.employeeId))], canSeeMoney)
          : undefined
      // 同時組 5 張；結果照 listSheets 的順序（一人一 sheet 的順序不變）。
      const views: SheetView[] = await mapLimit(items, VIEW_CONCURRENCY, (item) =>
        getSheetView(tenantId, item.id, { includeMoney: canSeeMoney, layoutContext }),
      )

      const letterhead = await letterheadP
      const wb = await buildAttendanceWorkbook(views, letterhead)
      const buffer = await workbookToBuffer(wb)

      sendXlsx(res, buffer, `${periodLabel(period)} 出勤統計表-${scope?.companies.find((c) => c.id === scope.companyId)?.name ?? "全員"}.xlsx`)
    } catch (err) {
      handleError(err, res, next)
    }
  },
)
