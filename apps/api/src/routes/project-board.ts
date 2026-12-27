import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { columnsExist, tablesExist } from "../lib/schema-compat.js"
import { isBossOrPlatformAdmin } from "../lib/boss.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { todayKey } from "../lib/tz.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { selectAllPages } from "../lib/select-all-pages.js"
import { isHrRole, resolveSelf, type SelfEmployee } from "../middleware/scope.js"
import { financeProjectIds, loadProjectBossEmpId } from "../services/project-scope.js"
import { taipeiToday, type ProjectStatus } from "../services/project-status.js"
import {
  BOARD_COLUMN_MAX,
  DEFAULT_BOARD_COLUMNS,
  checkColumnInput,
  columnIdForProject,
  isCardOverdue,
  planColumnReorder,
  planDeleteColumn,
  resolveBoardMove,
  sortBoardColumns,
  virtualBoardColumns,
  type BoardColumn,
} from "../services/project-board.js"
import {
  ANNUAL_PROJECT_COLS,
  buildAnnualRows,
  buildReceivables,
  loadP3Settings,
  type AnnualProjectRow,
} from "../services/project-application-store.js"
import { buildPayables } from "../services/disbursements.js"
import { overdueDays, type OverdueBasis } from "../services/project-money.js"
import { isReplacedLocked } from "../services/project-lock.js"
import { recomputeDraftRunsAfterWrite } from "../services/project-bonus-recompute.js"
import { writeAuditLog } from "../services/audit.js"
import { loadScope } from "./projects.js"

export const projectBoardRouter = Router()

/**
 * 專案看板（Trello 式）＋自訂狀態欄位（2026-12-27，sql/0202）。
 * 路徑 /projects/board、/projects/statuses* 必須掛在 projectsRouter 之前，
 * 否則會被 GET /projects/:id 吃掉（同 projects-annual 的理由）。
 *
 * 權限：
 *   • 看板讀取：全租戶（專案資訊本來就全員可讀）；金額比照專案列表總表，
 *     只給對該案有 finance 權限的人（financeProjectIds），其餘遮罩為 null。
 *   • 欄位 CRUD／排序：老闆（設定老闆或 platform_admin）或 HR（hr_admin）。
 *   • 拖曳換欄：該專案的編輯權限（loadScope().canManage＝HR／會計／老闆／
 *     該案 lead／部門主管），與 PATCH /projects/:id 改狀態同一條。
 *
 * sql/0202 未套用：看板以四個系統欄位虛擬呈現、卡片依案情分欄（照常可讀），
 * 欄位 CRUD／拖曳回 409 migration_required（比照 sql/0200／0201）。
 */

const MIGRATION_REQUIRED = {
  error: "migration_required",
  migration: "0202",
  message: "專案看板欄位尚未啟用（資料庫遷移 0202 未套用），請洽管理者套用後再自訂欄位或拖曳。",
} as const

async function boardMigrationApplied(): Promise<boolean> {
  const [table, column] = await Promise.all([
    tablesExist("project_statuses"),
    columnsExist("projects", "board_status_id"),
  ])
  return table && column
}

type ColumnRow = {
  id: string
  name: string
  sort_order: number
  color: string | null
  system_key: string | null
}

function toColumn(row: ColumnRow): BoardColumn {
  return {
    id: row.id,
    name: row.name,
    sortOrder: row.sort_order,
    color: row.color,
    systemKey: (row.system_key as ProjectStatus | null) ?? null,
  }
}

async function loadColumns(tenantId: string): Promise<BoardColumn[]> {
  const { data, error } = await supabaseAdmin
    .from("project_statuses")
    .select("id, name, sort_order, color, system_key")
    .eq("tenant_id", tenantId)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true })
  if (error) throw new Error(`project-board (columns): ${error.message}`)
  return sortBoardColumns(((data ?? []) as ColumnRow[]).map(toColumn))
}

/**
 * 欄位清單；租戶還沒有任何欄位（0202 套用後才建立的新租戶）就 lazy 種子
 * 預設四欄。種子競態（兩請求同時）撞名稱唯一索引時重讀即可。
 */
async function ensureColumns(tenantId: string, actorEmpId: string): Promise<BoardColumn[]> {
  const existing = await loadColumns(tenantId)
  if (existing.length > 0) return existing
  const { error } = await supabaseAdmin.from("project_statuses").insert(
    DEFAULT_BOARD_COLUMNS.map((c) => ({
      tenant_id: tenantId,
      name: c.name,
      sort_order: c.sortOrder,
      color: c.color,
      system_key: c.systemKey,
      created_by_emp_id: actorEmpId,
    })),
  )
  if (error && error.code !== "23505") {
    throw new Error(`project-board (seed columns): ${error.message}`)
  }
  return loadColumns(tenantId)
}

/** 欄位管理權：老闆或 HR。非在職者 role 已降級、老闆判斷也擋（lib/boss.ts）。 */
async function canManageColumns(tenantId: string, self: SelfEmployee): Promise<boolean> {
  if (isHrRole(self.role)) return true
  return isBossOrPlatformAdmin(await loadProjectBossEmpId(tenantId), self)
}

async function requireColumnManager(
  req: Request,
  res: Response,
): Promise<{ tenantId: string; self: SelfEmployee } | null> {
  const tenantId = res.locals.tenantId as string
  const userId = req.auth?.userId
  if (!userId) {
    res.status(401).json({ error: "unauthorized" })
    return null
  }
  const self = await resolveSelf(tenantId, userId)
  if (!self) {
    res.status(403).json({ error: "forbidden" })
    return null
  }
  if (!(await canManageColumns(tenantId, self))) {
    res.status(403).json({
      error: "board_columns_boss_or_hr_only",
      message: "看板欄位只有老闆或 HR 可以新增、改名、排序或刪除。",
    })
    return null
  }
  if (!(await boardMigrationApplied())) {
    res.status(409).json(MIGRATION_REQUIRED)
    return null
  }
  return { tenantId, self }
}

function serializeColumn(c: BoardColumn) {
  return { id: c.id, name: c.name, sortOrder: c.sortOrder, color: c.color, systemKey: c.systemKey }
}

/* ── GET /projects/statuses — 欄位清單 ─────────────────────────────── */
projectBoardRouter.get(
  "/projects/statuses",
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
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const applied = await boardMigrationApplied()
      const [columns, canManage] = await Promise.all([
        applied ? ensureColumns(tenantId, self.id) : Promise.resolve(virtualBoardColumns()),
        canManageColumns(tenantId, self),
      ])
      res.status(200).json({
        columns: columns.map(serializeColumn),
        canManageColumns: canManage,
        migrationApplied: applied,
      })
    } catch (err) {
      next(err)
    }
  },
)

/* ── GET /projects/board — 看板資料（欄位＋卡片） ────────────────────── */
/**
 * 卡片金額重用既有彙總，不另算一套：
 *   收款進度／已收／未收／客戶／負責人 ← buildAnnualRows（專案列表總表同一套）
 *   待付（未付廠商期款淨額）           ← buildPayables（應付清單同一套）
 *   應收逾期筆數／最近到期             ← buildReceivables（未收款清單同一套，
 *                                        逾期天數用租戶 overdueBasis 重算）
 * 金額遮罩同總表：financeProjectIds 之外一律 null（moneyVisible=false）。
 * 封存案預設不進看板（可見性軸）；?includeArchived=1 才列。
 */
projectBoardRouter.get(
  "/projects/board",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const includeArchived = req.query.includeArchived === "1"
    try {
      const self = await resolveSelf(tenantId, userId)
      if (!self) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const applied = await boardMigrationApplied()
      const [columns, canManage, tz, settings, moneyIds, basis] = await Promise.all([
        applied ? ensureColumns(tenantId, self.id) : Promise.resolve(virtualBoardColumns()),
        canManageColumns(tenantId, self),
        getTenantTimezone(tenantId),
        loadP3Settings(tenantId),
        financeProjectIds(tenantId, self),
        loadOverdueBasis(tenantId),
      ])
      const today = todayKey(tz)

      type BoardProjectRow = AnnualProjectRow & {
        starts_on: string | null
        ends_on: string | null
        board_status_id?: string | null
      }
      const cols = applied
        ? `${ANNUAL_PROJECT_COLS}, starts_on, ends_on, board_status_id`
        : `${ANNUAL_PROJECT_COLS}, starts_on, ends_on`
      const projects = await selectAllPages<BoardProjectRow>((from, to) => {
        let q = supabaseAdmin
          .from("projects")
          .select(cols)
          .eq("tenant_id", tenantId)
          .is("deleted_at", null)
          .is("reserved_at", null)
        if (!includeArchived) q = q.is("archived_at", null)
        return q.order("created_at", { ascending: false }).order("id", { ascending: true }).range(from, to)
      }, "project-board (projects)")

      const moneyVisible = (id: string) => moneyIds === null || moneyIds.has(id)
      const [annualRows, receivables, payables] = await Promise.all([
        buildAnnualRows(tenantId, projects, settings, tz),
        // 應收只抓看得到金額的案（遮罩的案不查、不回，逾期標示也一併遮）。
        buildReceivables(tenantId, { projectIds: moneyIds, status: "open", today, settings }),
        // 待付同理：一個案都看不到就不打 buildPayables（它整租戶掃描）。
        moneyIds === null || moneyIds.size > 0
          ? buildPayables(tenantId, { settings })
          : Promise.resolve(null),
      ])
      const annualById = new Map(annualRows.map((r) => [r.projectId, r]))

      const receivableAgg = new Map<string, { overdueCount: number; nextDueOn: string | null }>()
      for (const r of receivables) {
        if ((r.unreceived ?? 0) <= 0) continue
        const agg: { overdueCount: number; nextDueOn: string | null } =
          receivableAgg.get(r.projectId) ?? { overdueCount: 0, nextDueOn: null }
        if ((overdueDays(r.invoicedOn, r.receivedOn, today, basis, r.billedOn, r.unreceived) ?? 0) > 0) {
          agg.overdueCount += 1
        }
        const nextDue = agg.nextDueOn
        if (r.plannedOn && (!nextDue || r.plannedOn < nextDue)) agg.nextDueOn = r.plannedOn
        receivableAgg.set(r.projectId, agg)
      }
      const payableAgg = new Map<string, { amount: number; count: number }>()
      for (const p of payables?.payables ?? []) {
        if (!moneyVisible(p.projectId)) continue
        const agg = payableAgg.get(p.projectId) ?? { amount: 0, count: 0 }
        agg.amount += p.netAmount
        agg.count += 1
        payableAgg.set(p.projectId, agg)
      }

      const cards = projects.map((p) => {
        const annual = annualById.get(p.id)
        const visible = moneyVisible(p.id)
        const recv = receivableAgg.get(p.id)
        const payable = payableAgg.get(p.id)
        return {
          id: p.id,
          code: p.code,
          projectNo: p.project_no ?? null,
          name: p.name,
          clientName: annual?.clientName ?? null,
          leadName: annual?.leadName ?? null,
          status: p.status,
          columnId: columnIdForProject(columns, {
            boardStatusId: p.board_status_id ?? null,
            status: p.status,
          }),
          /** I-6：建立日／開案日／歸屬年度，給看板排序與年度篩選。 */
          createdAt: p.created_at,
          openedOn: p.opened_on ?? null,
          fiscalYear: p.fiscal_year ?? null,
          startsOn: p.starts_on,
          endsOn: p.ends_on,
          /** 預定結束日已過且未終止（金額遮罩者也看得到——這是進度不是錢）。 */
          overdue: isCardOverdue({ endsOn: p.ends_on, status: p.status }, today),
          archived: p.archived_at !== null,
          /** 拖曳權＝專案編輯權（canManage），與 finance 可見集合同一條規則。 */
          canMove: visible,
          moneyVisible: visible,
          receiptProgressPct: visible ? (annual?.receiptProgressPct ?? null) : null,
          receivedTotal: visible ? (annual?.receivedTotal ?? null) : null,
          unreceived: visible ? (annual?.unreceived ?? null) : null,
          payableAmount: visible ? (payable?.amount ?? 0) : null,
          payableCount: visible ? (payable?.count ?? 0) : null,
          receivableOverdueCount: visible ? (recv?.overdueCount ?? 0) : null,
          nextDueOn: visible ? (recv?.nextDueOn ?? null) : null,
        }
      })
      // 欄內排序：到期日近的先（沒填的最後），再依編號。
      cards.sort(
        (a, b) =>
          (a.endsOn ?? "9999-12-31").localeCompare(b.endsOn ?? "9999-12-31") ||
          (a.code ?? "").localeCompare(b.code ?? "", "zh-Hant", { numeric: true }),
      )

      res.status(200).json({
        today,
        columns: columns.map(serializeColumn),
        cards,
        canManageColumns: canManage,
        migrationApplied: applied,
      })
    } catch (err) {
      next(err)
    }
  },
)

async function loadOverdueBasis(tenantId: string): Promise<OverdueBasis> {
  // 與 GET /projects/receivables 同一條（routes/projects-annual.ts loadOverdueBasis）。
  const { data } = await readTenantFeatures(tenantId)
  const features = (data?.features ?? null) as { receivable?: { overdueBasis?: string } } | null
  return features?.receivable?.overdueBasis === "invoiced" ? "invoiced" : "billed"
}

/* ── POST /projects/statuses — 新增欄位（老闆／HR） ─────────────────── */
const columnBodySchema = z.object({
  name: z.string().max(200),
  color: z.string().max(20).nullish(),
  systemKey: z.string().max(20).nullish(),
})

projectBoardRouter.post(
  "/projects/statuses",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const parsed = columnBodySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body" })
      return
    }
    try {
      const ctx = await requireColumnManager(req, res)
      if (!ctx) return
      const columns = await ensureColumns(ctx.tenantId, ctx.self.id)
      if (columns.length >= BOARD_COLUMN_MAX) {
        res.status(409).json({ error: "too_many_columns", message: `看板欄位最多 ${BOARD_COLUMN_MAX} 欄。` })
        return
      }
      const checked = checkColumnInput(parsed.data, columns)
      if (!checked.ok) {
        res.status(checked.error === "duplicate_name" ? 409 : 400).json({ error: checked.error })
        return
      }
      const sortOrder = columns.reduce((m, c) => Math.max(m, c.sortOrder), -10) + 10
      const { data, error } = await supabaseAdmin
        .from("project_statuses")
        .insert({
          tenant_id: ctx.tenantId,
          name: checked.name,
          sort_order: sortOrder,
          color: checked.color,
          system_key: checked.systemKey,
          created_by_emp_id: ctx.self.id,
        })
        .select("id, name, sort_order, color, system_key")
        .single()
      if (error) {
        if (error.code === "23505") {
          res.status(409).json({ error: "duplicate_name" })
          return
        }
        throw new Error(`POST /projects/statuses: ${error.message}`)
      }
      const column = toColumn(data as ColumnRow)
      await writeAuditLog({
        tenantId: ctx.tenantId,
        tableName: "project_statuses",
        recordId: column.id,
        action: "INSERT",
        newRow: { name: column.name, system_key: column.systemKey, color: column.color },
        actorEmpId: ctx.self.id,
        context: "新增專案看板欄位",
      })
      res.status(201).json({ column: serializeColumn(column) })
    } catch (err) {
      next(err)
    }
  },
)

/* ── POST /projects/statuses/reorder — 欄位排序（老闆／HR） ─────────── */
projectBoardRouter.post(
  "/projects/statuses/reorder",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await requireColumnManager(req, res)
      if (!ctx) return
      const columns = await ensureColumns(ctx.tenantId, ctx.self.id)
      const plan = planColumnReorder(columns, (req.body as { orderedIds?: unknown })?.orderedIds)
      if (!plan.ok) {
        res.status(400).json({ error: plan.error })
        return
      }
      for (const u of plan.updates) {
        const { error } = await supabaseAdmin
          .from("project_statuses")
          .update({ sort_order: u.sortOrder, updated_at: new Date().toISOString() })
          .eq("tenant_id", ctx.tenantId)
          .eq("id", u.id)
        if (error) throw new Error(`POST /projects/statuses/reorder: ${error.message}`)
      }
      res.status(200).json({ columns: (await loadColumns(ctx.tenantId)).map(serializeColumn) })
    } catch (err) {
      next(err)
    }
  },
)

/* ── PATCH /projects/statuses/:id — 改名／顏色／系統對應（老闆／HR） ── */
/**
 * 改 systemKey 只影響**之後**拖進來的卡片，不回頭改既有卡片的案情——
 * 回頭改等於一次把整欄專案結案／解約卻沒有逐案理由，不做。
 */
const columnPatchSchema = z
  .object({
    name: z.string().max(200).optional(),
    color: z.string().max(20).nullable().optional(),
    systemKey: z.string().max(20).nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: "no fields to update" })

projectBoardRouter.patch(
  "/projects/statuses/:id",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const parsed = columnPatchSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body" })
      return
    }
    try {
      const ctx = await requireColumnManager(req, res)
      if (!ctx) return
      const columns = await ensureColumns(ctx.tenantId, ctx.self.id)
      const current = columns.find((c) => c.id === req.params.id)
      if (!current) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const checked = checkColumnInput(
        {
          name: parsed.data.name ?? current.name,
          color: parsed.data.color !== undefined ? parsed.data.color : current.color,
          systemKey: parsed.data.systemKey !== undefined ? parsed.data.systemKey : current.systemKey,
        },
        columns,
        current.id,
      )
      if (!checked.ok) {
        res.status(checked.error === "duplicate_name" ? 409 : 400).json({ error: checked.error })
        return
      }
      const { data, error } = await supabaseAdmin
        .from("project_statuses")
        .update({
          name: checked.name,
          color: checked.color,
          system_key: checked.systemKey,
          updated_at: new Date().toISOString(),
        })
        .eq("tenant_id", ctx.tenantId)
        .eq("id", current.id)
        .select("id, name, sort_order, color, system_key")
        .maybeSingle()
      if (error) {
        if (error.code === "23505") {
          res.status(409).json({ error: "duplicate_name" })
          return
        }
        throw new Error(`PATCH /projects/statuses/${current.id}: ${error.message}`)
      }
      if (!data) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const column = toColumn(data as ColumnRow)
      await writeAuditLog({
        tenantId: ctx.tenantId,
        tableName: "project_statuses",
        recordId: column.id,
        action: "UPDATE",
        oldRow: { name: current.name, system_key: current.systemKey, color: current.color },
        newRow: { name: column.name, system_key: column.systemKey, color: column.color },
        actorEmpId: ctx.self.id,
        context: "修改專案看板欄位",
      })
      res.status(200).json({ column: serializeColumn(column) })
    } catch (err) {
      next(err)
    }
  },
)

/* ── DELETE /projects/statuses/:id?moveTo=<欄位id> — 刪欄位（老闆／HR） ── */
/**
 * 卡片先移到 moveTo 指定欄；沒帶 moveTo＝未分類（board_status_id=NULL，
 * 顯示時依案情退回對應欄，沒有對應欄才真的進未分類）。案情一律不動。
 * 最後一欄不可刪（planDeleteColumn）。
 */
projectBoardRouter.delete(
  "/projects/statuses/:id",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await requireColumnManager(req, res)
      if (!ctx) return
      const columns = await ensureColumns(ctx.tenantId, ctx.self.id)
      const current = columns.find((c) => c.id === req.params.id)
      if (!current) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const moveToRaw = typeof req.query.moveTo === "string" && req.query.moveTo !== "" ? req.query.moveTo : null
      const plan = planDeleteColumn(columns, current.id, moveToRaw)
      if (!plan.ok) {
        res.status(plan.error === "last_column" ? 409 : 400).json({
          error: plan.error,
          message:
            plan.error === "last_column"
              ? "看板至少要保留一欄，最後一欄不能刪除。"
              : "卡片要移到的欄位不存在。",
        })
        return
      }
      // 先移卡（含封存案，解除封存後才不會掉進未分類；已刪除案靠 FK SET NULL）。
      const { data: moved, error: moveErr } = await supabaseAdmin
        .from("projects")
        .update({ board_status_id: plan.moveToColumnId })
        .eq("tenant_id", ctx.tenantId)
        .eq("board_status_id", current.id)
        .is("deleted_at", null)
        .select("id")
      if (moveErr) throw new Error(`DELETE /projects/statuses/${current.id} (move cards): ${moveErr.message}`)
      const { error } = await supabaseAdmin
        .from("project_statuses")
        .delete()
        .eq("tenant_id", ctx.tenantId)
        .eq("id", current.id)
      if (error) throw new Error(`DELETE /projects/statuses/${current.id}: ${error.message}`)
      await writeAuditLog({
        tenantId: ctx.tenantId,
        tableName: "project_statuses",
        recordId: current.id,
        action: "DELETE",
        oldRow: { name: current.name, system_key: current.systemKey },
        newRow: { movedCards: (moved ?? []).length, moveToColumnId: plan.moveToColumnId },
        actorEmpId: ctx.self.id,
        context: "刪除專案看板欄位",
      })
      res.status(200).json({ deleted: current.id, movedCards: (moved ?? []).length })
    } catch (err) {
      next(err)
    }
  },
)

/* ── POST /projects/:id/board-move — 拖曳換欄 ───────────────────────── */
/**
 * body：{ columnId: string | null, statusReason?, statusEffectiveOn? }
 * columnId=null＝拖到未分類。權限＝專案編輯權（canManage）。
 * 目標欄有 systemKey 且案情會變 → 必填 statusReason（同 PATCH 改案情規則），
 * 沒帶回 400 status_reason_required，前端跳理由輸入後重送。
 */
const boardMoveSchema = z.object({
  columnId: z.string().uuid().nullable(),
  statusReason: z.string().trim().min(1).max(2000).optional(),
  statusEffectiveOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
})

projectBoardRouter.post(
  "/projects/:id/board-move",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const userId = req.auth?.userId
    if (!userId) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    const parsed = boardMoveSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body" })
      return
    }
    try {
      const scope = await loadScope(tenantId, userId, req.params.id as string)
      if (!scope.ok) {
        res.status(scope.status).json({ error: scope.error })
        return
      }
      if (!scope.canManage) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      if (!(await boardMigrationApplied())) {
        res.status(409).json(MIGRATION_REQUIRED)
        return
      }
      const columns = await ensureColumns(tenantId, scope.self.id)
      const target =
        parsed.data.columnId === null
          ? null
          : (columns.find((c) => c.id === parsed.data.columnId) ?? undefined)
      if (target === undefined) {
        res.status(400).json({ error: "invalid_column" })
        return
      }
      const { data: cur, error: curErr } = await supabaseAdmin
        .from("projects")
        .select("board_status_id")
        .eq("tenant_id", tenantId)
        .eq("id", scope.project.id)
        .is("deleted_at", null)
        .maybeSingle()
      if (curErr) throw new Error(`board-move (current): ${curErr.message}`)
      if (!cur) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const currentBoardStatusId = (cur as { board_status_id: string | null }).board_status_id

      // 舊階段鎖定：拖曳若會改案情（等於取消封存／改狀態），只有老闆／平台管理員，
      // 與 PATCH /projects/:id 同一條（只換自訂欄、不動案情則不受限）。
      const wouldChangeStatus = !!target?.systemKey && target.systemKey !== scope.project.status
      if (isReplacedLocked(scope.project) && wouldChangeStatus && !scope.bonusEdit.canEdit) {
        res.status(403).json({
          error: "project_unlock_boss_only",
          message: "此專案已被新階段取代並封存，只有老闆或平台管理員可以取消封存",
        })
        return
      }

      const move = resolveBoardMove({
        currentStatus: scope.project.status,
        currentArchivedAt: scope.project.archived_at,
        currentBoardStatusId,
        target,
        statusReason: parsed.data.statusReason,
        statusEffectiveOn: parsed.data.statusEffectiveOn,
        today: taipeiToday(),
        nowIso: new Date().toISOString(),
        actorEmpId: scope.self.id,
      })
      if (!move.ok) {
        res.status(400).json({
          error: move.error,
          message:
            move.error === "status_reason_required"
              ? `拖到「${target?.name}」會把案情改成「${target?.systemKey}」，請填變更理由。`
              : undefined,
        })
        return
      }
      if (Object.keys(move.patch).length === 0) {
        res.status(200).json({
          id: scope.project.id,
          columnId: target?.id ?? null,
          status: scope.project.status,
          statusChanged: false,
        })
        return
      }
      const { data, error } = await supabaseAdmin
        .from("projects")
        .update(move.patch)
        .eq("tenant_id", tenantId)
        .eq("id", scope.project.id)
        .is("deleted_at", null)
        .select("id, status, board_status_id")
        .maybeSingle()
      if (error) throw new Error(`board-move: ${error.message}`)
      if (!data) {
        res.status(404).json({ error: "not_found" })
        return
      }
      await writeAuditLog({
        tenantId,
        tableName: "projects",
        recordId: scope.project.id,
        action: "UPDATE",
        oldRow: { board_status_id: currentBoardStatusId, status: scope.project.status },
        newRow: {
          board_status_id: (data as { board_status_id: string | null }).board_status_id,
          status: (data as { status: string }).status,
          column_name: target?.name ?? "未分類",
        },
        actorEmpId: scope.self.id,
        context: move.statusChanged ? "看板拖曳換欄（同步案情）" : "看板拖曳換欄",
      })
      // 案情進出終止／封存翻轉會改變獎金批次納入（bonus-sheet 終止分組）→ 重算草稿，
      // 比照 PATCH 的 archiveChanged 處理（best-effort）。
      if (move.statusChanged || move.archiveChanged) {
        await recomputeDraftRunsAfterWrite(tenantId, [scope.project.id], "POST /projects/:id/board-move")
      }
      res.status(200).json({
        id: scope.project.id,
        columnId: (data as { board_status_id: string | null }).board_status_id,
        status: (data as { status: string }).status,
        statusChanged: move.statusChanged,
      })
    } catch (err) {
      next(err)
    }
  },
)
