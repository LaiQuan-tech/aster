import { Router, type Request, type Response, type NextFunction } from "express"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireFinance } from "../middleware/role.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { todayKey } from "../lib/tz.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { resolveSelf } from "../middleware/scope.js"
import { financeProjectIds } from "../services/project-scope.js"
import { parseYearParam, overdueDays, receivableState, receivableStage, receivableComparator, RECEIVABLE_SORTS, DEFAULT_RECEIVABLE_DIR, type OverdueBasis, type ReceivableSort } from "../services/project-money.js"
import { buildAnnualTable, buildReceivables, loadP3Settings } from "../services/project-application-store.js"
import { annualFilename, annualWorkbookBuffer } from "../lib/xlsx/projects-annual.js"
import { companyProjectIds, readCompanyScope } from "../services/company-scope.js"
import { readTenantFeatures } from "../lib/tenant-features.js"

export const projectsAnnualRouter = Router()

/**
 * 年度總表與未收款清單（P3）。
 * 路徑是 /projects/annual、/projects/receivables —— 必須掛在 projectsRouter
 * 之前，否則會被 /projects/:id 吃掉（同 project-overview.ts 的理由）。
 */

// ── GET /projects/annual?year=115|2026&sort=code|unreceived_pct&format=json|xlsx&view=totals&layout=register|annual ──
/**
 * 老闆的 Excel「年度專案申請單總表」：一列一案（含舊的預先取號空列，若有），
 * 依建立月份分區塊小計，最後年度總計。HR 才能看——整年的金額都在上面。
 * 封存的結案／解約案預設就計入（I-4，不然年度總額少算）；被新階段取代的舊階段只計已請款，新舊相加＝原合約。
 * year 省略時取租戶當地的今年；< 1911 視為民國年。
 *
 * `view=totals`（選填，2026-09-30 效能；後台首頁「本年合約總額」卡片用）：只回
 * `{ today, year, rocYear, totals }`，不回每案明細與月份小計。合計照樣由同一個
 * buildAnnualTable 算，數字與完整表保證一致；只能配 format=json（配 xlsx → 400）。
 *
 * `companyId=`（選填，後台公司切換）：只列那家公司承接的專案（null＝預設公司），xlsx 的公司名也換成那家。
 */
projectsAnnualRouter.get(
  "/projects/annual",
  requireAuth,
  requireTenant,
  requireFinance,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      // 參數驗證全部在查 DB 之前（錯誤碼的先後與以前相同：year → sort → view）。
      const explicitYear = req.query.year === undefined ? undefined : parseYearParam(req.query.year)
      if (explicitYear === null) {
        res.status(400).json({ error: "invalid_year" })
        return
      }
      const sort = req.query.sort === "unreceived_pct" ? "unreceived_pct" : "code"
      if (req.query.sort !== undefined && req.query.sort !== "code" && req.query.sort !== "unreceived_pct") {
        res.status(400).json({ error: "invalid_sort" })
        return
      }
      const format = req.query.format === "xlsx" ? "xlsx" : "json"
      const totalsOnly = req.query.view === "totals"
      if ((req.query.view !== undefined && !totalsOnly) || (totalsOnly && format === "xlsx")) {
        res.status(400).json({ error: "invalid_view" })
        return
      }
      const includeArchived = req.query.includeArchived === "1"
      // 版面（2026-10-27）：layout=register＝專案列表「下載 Excel」，與原 Excel 一模一樣（無系統欄、I:N 隱藏）；
      // 省略＝年度總表頁的原本版面（科別後接請款進度%／收款進度%／狀態／期數）。只對 xlsx 有意義。
      if (req.query.layout !== undefined && req.query.layout !== "register" && req.query.layout !== "annual") {
        res.status(400).json({ error: "invalid_layout" })
        return
      }
      const layout = req.query.layout === "register" ? "register" : "annual"

      const company = await readCompanyScope(tenantId, req.query.companyId)
      if (!company.ok) {
        res.status(400).json({ error: "invalid_company" })
        return
      }
      const scope = company.scope
      const projectIds = scope ? await companyProjectIds(tenantId, scope) : undefined

      // 時區與 P3 設定互不相依：一起查（以前是串行兩趟，冷啟動時各要等一趟 DB）。
      const [tz, settings] = await Promise.all([getTenantTimezone(tenantId), loadP3Settings(tenantId)])
      const today = todayKey(tz)
      const year = explicitYear ?? Number(today.slice(0, 4))
      const table = await buildAnnualTable(tenantId, year, { sort, includeArchived, settings, projectIds })

      if (totalsOnly) {
        res.status(200).json({ today, year: table.year, rocYear: table.rocYear, totals: table.totals })
        return
      }
      if (format === "json") {
        res.status(200).json({ today, ...table })
        return
      }

      // A2 的公司名：companies 的預設主體 → 租戶名稱。
      const companyName = scope?.companies.find((c) => c.id === scope.companyId)?.name ?? (await defaultCompanyName(tenantId))
      const buffer = await annualWorkbookBuffer(table, { companyName, today, layout })
      const filename = annualFilename(settings.codeFormat.prefix, table.rocYear)
      res
        .status(200)
        .setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        .setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
        .send(buffer)
    } catch (err) {
      next(err)
    }
  },
)

async function defaultCompanyName(tenantId: string): Promise<string> {
  const { data: company } = await supabaseAdmin
    .from("companies")
    .select("name, is_default")
    .eq("tenant_id", tenantId)
    .order("is_default", { ascending: false })
    .order("name", { ascending: true })
    .limit(1)
    .maybeSingle()
  if (company?.name) return company.name as string
  const { data: tenant } = await supabaseAdmin.from("tenants").select("name").eq("id", tenantId).maybeSingle()
  return (tenant?.name as string | undefined) ?? ""
}

// ── GET /projects/receivables?status=open|all&state=unbilled|billed|invoiced|overdue|all ──
/**
 * 每期一列的應收／未收清單。HR 看全部；其他人只看自己有 finance 權限的案
 * （lead／成員角色 lead／所屬部門主管），一個都沒有就回空陣列，不回 403——
 * 清單是「先追誰」的工具，沒東西可追不是錯誤。
 * 預設按專案未收比例 desc、再逾期天數 desc（見 project-money.compareReceivables）。
 *
 * B5：每列多回一個 `state`（unbilled／billed／invoiced／overdue／received）；
 * 逾期天數改用租戶設定的起算基準（`tenants.features.receivable.overdueBasis`，
 * 'billed'｜'invoiced'，沒設就 'billed'）重算——預設從請款日起算，已請款未開票
 * 的錢也算得出逾期，這是本批要修的問題（舊行為只從開票日算，未開票者永遠不逾期）。
 * `?state=` 可再篩一段狀態；`all`（預設）＝不篩。I-5（2026-12-27）：每列另回 `stage`（請款走到哪一步，不看逾期），
 * 篩 unbilled／billed／invoiced／received 依 stage——「已開票未入帳」含已逾期的，不會漏；篩 overdue＝所有逾期。
 * I-6：`?sort=unreceived_pct|time|name|date&dir=asc|desc`（省略＝未收比例高到低）；`?year=115|2026` 只看該歸屬年度
 * （回應 `years`＝可選年度，不受 year 影響）；`?includeNoBillings=1` 連還沒建付款階段的案也列（billingId=null）。
 * `?companyId=`（後台公司切換）：再縮到那家公司承接的專案，看得到的範圍只會變小。
 */
projectsAnnualRouter.get(
  "/projects/receivables",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const status = req.query.status === "all" ? "all" : "open"
    if (req.query.status !== undefined && req.query.status !== "open" && req.query.status !== "all") {
      res.status(400).json({ error: "invalid_status" })
      return
    }
    const state = req.query.state === undefined ? "all" : req.query.state
    if (!RECEIVABLE_STATE_FILTERS.includes(state as (typeof RECEIVABLE_STATE_FILTERS)[number])) {
      res.status(400).json({ error: "invalid_state" })
      return
    }
    const sort = (req.query.sort === undefined ? "unreceived_pct" : req.query.sort) as ReceivableSort
    if (!RECEIVABLE_SORTS.includes(sort)) {
      res.status(400).json({ error: "invalid_sort" })
      return
    }
    if (req.query.dir !== undefined && req.query.dir !== "asc" && req.query.dir !== "desc") {
      res.status(400).json({ error: "invalid_dir" })
      return
    }
    const dir = (req.query.dir as "asc" | "desc" | undefined) ?? DEFAULT_RECEIVABLE_DIR[sort]
    const year = req.query.year === undefined ? undefined : parseYearParam(req.query.year)
    if (year === null) {
      res.status(400).json({ error: "invalid_year" })
      return
    }
    const includeNoBillings = req.query.includeNoBillings === "1"
    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const company = await readCompanyScope(tenantId, req.query.companyId)
      if (!company.ok) {
        res.status(400).json({ error: "invalid_company" })
        return
      }
      const [tz, settings, visibleIds, basis] = await Promise.all([
        getTenantTimezone(tenantId),
        loadP3Settings(tenantId),
        financeProjectIds(tenantId, self),
        loadOverdueBasis(tenantId),
      ])
      const today = todayKey(tz)
      const ofCompany = company.scope ? await companyProjectIds(tenantId, company.scope) : null
      const projectIds = !ofCompany ? visibleIds : visibleIds === null ? ofCompany : new Set([...visibleIds].filter((id) => ofCompany.has(id)))
      const built = await buildReceivables(tenantId, { projectIds, status, today, settings, includeNoBillings })
      let rows = built.map((r) => {
        // unreceived 一併傳入：部分入帳（有入帳日但未收足）的期別仍要算逾期、
        // 狀態不是 received（B 批次問題 2；判讀規則見 project-money.isFullyReceived）。
        const od = overdueDays(r.invoicedOn, r.receivedOn, today, basis, r.billedOn, r.unreceived)
        return {
          ...r,
          overdueDays: od,
          state: receivableState({
            billedOn: r.billedOn,
            invoicedOn: r.invoicedOn,
            receivedOn: r.receivedOn,
            overdueDays: od,
            unreceived: r.unreceived,
          }),
          stage: receivableStage(r),
        }
      })
      const years = [...new Set(rows.map((r) => r.fiscalYear).filter((y): y is number => y !== null))].sort((a, b) => b - a)
      if (year !== undefined) rows = rows.filter((r) => r.fiscalYear === year)
      // buildReceivables 內部已經排序過，但用的是舊基準（永遠 invoiced-only）算出的
      // overdueDays；上面這段改寫了 overdueDays 之後排序可能已經不對，basis='billed'
      // 時尤其明顯，必須用新值重排一次，否則清單順序跟畫面上顯示的逾期天數對不起來。
      rows.sort(receivableComparator(sort, dir))
      if (state === "overdue") rows = rows.filter((r) => r.state === "overdue")
      else if (state !== "all") rows = rows.filter((r) => r.stage === state)
      const unreceivedTotal = rows.reduce((s, r) => s + (r.unreceived ?? 0), 0)
      res.status(200).json({
        today,
        status,
        state,
        sort,
        dir,
        year: year ?? null,
        years,
        basis,
        scope: visibleIds === null ? "all" : "mine",
        receivables: rows,
        summary: {
          count: rows.length,
          unreceivedTotal,
          overdueCount: rows.filter((r) => (r.overdueDays ?? 0) > 0).length,
          invoicedUnpaidCount: rows.filter((r) => r.stage === "invoiced").length,
        },
      })
    } catch (err) {
      next(err)
    }
  },
)

const RECEIVABLE_STATE_FILTERS = ["all", "unbilled", "billed", "invoiced", "overdue", "received"] as const

/** B5：租戶的逾期起算基準，沒設定就是 'billed'（見 project-money.overdueDays 的說明）。 */
async function loadOverdueBasis(tenantId: string): Promise<OverdueBasis> {
  const { data } = await readTenantFeatures(tenantId)
  const features = (data?.features ?? null) as { receivable?: { overdueBasis?: string } } | null
  return features?.receivable?.overdueBasis === "invoiced" ? "invoiced" : "billed"
}
