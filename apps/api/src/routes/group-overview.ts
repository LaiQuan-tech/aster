import { Router, type Request, type Response, type NextFunction } from "express"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { loadGroupOverviewAccess } from "../services/financial-visibility.js"
import { todayKey } from "../lib/tz.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import {
  buildGroupModel,
  detailGroupOverview,
  loadGroupOverviewData,
  parseExcludeIds,
  parseOverviewMonth,
  parseOverviewYear,
  summarizeGroupOverview,
  type DetailKind,
} from "../services/group-overview.js"

export const groupOverviewRouter = Router()

/**
 * 集團總覽（2026-10-11 業主拍板第一版）：跨公司彙總入帳收入、放款支出與專案毛利。
 * 口徑（未稅、入帳日／匯款日歸月、關係企業剔除、公司歸屬）與查證過程寫在 services/group-overview.ts 檔頭。
 *
 * 權限（2026-10-27 業主：「集團總覽的內容直接放到首頁，並且只有平台管理員才看得到」）：只有在職的
 * platform_admin（role 精確比對＋status='active'）；其他人——包括不是 platform_admin 的老闆、被授權看集團財務的
 * hr_admin（features.seeGroupFinancials）、會計、離職的 platform_admin——一律 403 `group_overview_forbidden`。
 * 見 services/financial-visibility.ts canSeeGroupOverview。前端：明細在 /admin/group-overview；首頁與款項往來走 routes/dashboard.ts 的
 * /dashboard/group-status、/dashboard/cashflow，權限共用這裡的 requireGroupOverview。
 *
 *   GET /group-overview?year=YYYY[&month=MM][&exclude=<companyId,...>]
 *     各公司入帳收入／已開票（參考）／放款支出／毛利／毛利率／其中關係企業往來，集團合計（剔除關係企業
 *     與被排除的公司），以及該年 12 個月的月趨勢（每家公司與集團）。`year` 省略取租戶當地今年。
 *     另有 `dataQuality`：不改任何數字，只攤出可疑的列（有入帳金額沒入帳日、實收大於未稅應收）讓人核對。
 *   GET /group-overview/detail?companyId=&year=&month=&kind=revenue|expense
 *     下鑽：revenue 列專案（編號、名稱、客戶、入帳金額）、expense 列廠商（廠商、放款金額、筆數），
 *     依金額排序、最多 50 筆。
 */
export async function requireGroupOverview(req: Request, res: Response, next: NextFunction): Promise<void> {
  const tenantId = res.locals.tenantId as string
  const userId = req.auth?.userId
  try {
    if (!userId || !(await loadGroupOverviewAccess(tenantId, userId))) {
      res.status(403).json({ error: "group_overview_forbidden" })
      return
    }
    next()
  } catch (err) {
    next(err)
  }
}

const guards = [requireAuth, requireTenant, requireGroupOverview] as const

/** 共用的 year／month 參數解析；year 省略時取租戶當地今年。 */
export async function resolvePeriod(
  tenantId: string,
  query: Request["query"],
): Promise<{ ok: true; year: number; month: number | null; today: string } | { ok: false; error: "invalid_year" | "invalid_month" }> {
  // 租戶當地今天：沒帶 year 時取今年，在職人數也用它（與首頁人事區同一個「今天」）。
  const today = todayKey(await getTenantTimezone(tenantId))
  const year = parseOverviewYear(query.year, Number(today.slice(0, 4)))
  if (year === null) return { ok: false, error: "invalid_year" }
  const month = parseOverviewMonth(query.month)
  if (month === undefined) return { ok: false, error: "invalid_month" }
  return { ok: true, year, month, today }
}

// ── GET /group-overview ────────────────────────────────────────────────
groupOverviewRouter.get("/group-overview", ...guards, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    const period = await resolvePeriod(tenantId, req.query)
    if (!period.ok) {
      res.status(400).json({ error: period.error })
      return
    }
    const model = buildGroupModel(await loadGroupOverviewData(tenantId, period.year, period.today))
    res.status(200).json(summarizeGroupOverview(model, { month: period.month, excluded: parseExcludeIds(req.query.exclude) }))
  } catch (err) {
    next(err)
  }
})

// ── GET /group-overview/detail ─────────────────────────────────────────
groupOverviewRouter.get("/group-overview/detail", ...guards, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    const kind = req.query.kind
    if (kind !== "revenue" && kind !== "expense") {
      res.status(400).json({ error: "invalid_kind" })
      return
    }
    const companyId = typeof req.query.companyId === "string" ? req.query.companyId.trim() : ""
    if (!companyId) {
      res.status(400).json({ error: "invalid_company" })
      return
    }
    const period = await resolvePeriod(tenantId, req.query)
    if (!period.ok) {
      res.status(400).json({ error: period.error })
      return
    }
    const model = buildGroupModel(await loadGroupOverviewData(tenantId, period.year, period.today))
    const detail = detailGroupOverview(model, { companyId, month: period.month, kind: kind as DetailKind })
    if (!detail) {
      res.status(404).json({ error: "company_not_found" })
      return
    }
    res.status(200).json(detail)
  } catch (err) {
    next(err)
  }
})
