import { actorRoleOf } from "../lib/actor-status.js"
import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireFinance } from "../middleware/role.js"
import { isFinanceRole, isHrRole } from "../middleware/scope.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { setActor } from "../lib/request-context.js"
import { resolveLetterhead } from "../lib/letterhead.js"
import { buildAttendanceWorkbook, workbookToBuffer, toRocYear } from "../lib/xlsx/index.js"
import { getSheetView, listSheets, loadSheetLayoutContext, SheetError } from "../services/attendance-sheets.js"
import { SHEET_TRANSITIONS, type SheetStatus, type SheetView } from "../services/attendance-sheet-types.js"

export const exportsRouter = Router()

/**
 * xlsx 匯出端點 — 出勤統計表（P1 出勤月表）。實際的 SheetView 組裝／授權規則
 * 全部在 services/attendance-sheets.ts；這裡只負責：認人（HR 或本人）、決定
 * 要不要含 money、組信頭（lib/letterhead.ts：tenants.name/branding，沒有地址就用常數）、呼叫
 * lib/xlsx 產生 workbook、回傳 xlsx 附件。
 */

// Resolve the caller's own employee row (id + role) in this tenant, or null.
// 保留本地版（不用 middleware/scope.js 的 resolveSelf）是因為這裡順手 setActor；
// 角色判斷則一律用 scope.js 的 isFinanceRole／isHrRole，不再自己複製一份清單。
async function resolveSelf(tenantId: string, userId: string): Promise<{ id: string; role: string } | null> {
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, role, status")
    .eq("tenant_id", tenantId)
    .eq("user_id", userId)
    .maybeSingle()
  if (error) throw new Error(`exports (resolve self): ${error.message}`)
  if (data) setActor(data.id as string) // 稽核：本請求後續 DB 寫入由 trigger 記 actor
  return data
    ? { id: data.id as string, role: actorRoleOf(data.id as string, data.role as string, (data as { status?: string | null }).status) }
    : null
}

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
      const canSeeMoney = isHrRole(self?.role)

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
      const self = await resolveSelf(tenantId, userId)
      const canSeeMoney = isHrRole(self?.role)
      const items = await listSheets(tenantId, { period, status })
      const views: SheetView[] = []
      // 版型資料（規則、時區、薪資制度）整批讀一次，不逐張查。
      const layoutContext =
        items.length > 0
          ? await loadSheetLayoutContext(tenantId, period, [...new Set(items.map((i) => i.employeeId))], canSeeMoney)
          : undefined
      for (const item of items) {
        views.push(await getSheetView(tenantId, item.id, { includeMoney: canSeeMoney, layoutContext }))
      }

      const letterhead = await resolveLetterhead(tenantId)
      const wb = await buildAttendanceWorkbook(views, letterhead)
      const buffer = await workbookToBuffer(wb)

      sendXlsx(res, buffer, `${periodLabel(period)} 出勤統計表-全員.xlsx`)
    } catch (err) {
      handleError(err, res, next)
    }
  },
)
