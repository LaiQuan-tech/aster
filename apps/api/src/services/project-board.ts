/**
 * 專案看板（Trello 式）＋自訂狀態欄位的純規則（2026-12-27，sql/0202）。
 *
 * ── 自訂的是欄位，不是案情 ──────────────────────────────────────────
 * `projects.status`（active／suspended／closed／terminated）寫死不動：
 * 獎金表終止分組、自動封存、換案鎖定都依賴它（services/project-status.ts）。
 * 看板欄位（project_statuses）以 `systemKey` 對應案情：
 *   • 拖到有 systemKey 的欄 → 同步 status（走 resolveStatusPatch，
 *     改案情必填理由、轉回 active 自動解除封存，規則與 PATCH 完全一致）。
 *   • 拖到 systemKey=null 的自訂欄 → 只動 board_status_id，案情不變。
 * 路由（routes/project-board.ts）只搬運，規則集中在這裡比照 project-status.ts。
 */
import {
  PROJECT_STATUSES,
  isProjectStatus,
  isTerminal,
  resolveStatusPatch,
  type ProjectStatus,
} from "./project-status.js"

export type BoardColumn = {
  id: string
  name: string
  sortOrder: number
  color: string | null
  systemKey: ProjectStatus | null
}

/** 欄位名稱上限（DB CHECK project_statuses_name_chk 同步）。 */
export const BOARD_COLUMN_NAME_MAX = 40
/** 一個租戶最多幾欄——看板橫排捲動的合理上限，也擋濫建。 */
export const BOARD_COLUMN_MAX = 30

export const BOARD_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/**
 * 每租戶的預設四欄（sql/0202 種子與 API lazy 種子共用同一份定義；
 * 改這裡要同步 sql/0202 的種子值）。
 */
export const DEFAULT_BOARD_COLUMNS: ReadonlyArray<{
  name: string
  sortOrder: number
  color: string
  systemKey: ProjectStatus
}> = [
  { name: "進行中", sortOrder: 0, color: "#2563eb", systemKey: "active" },
  { name: "暫停", sortOrder: 10, color: "#d97706", systemKey: "suspended" },
  { name: "結案", sortOrder: 20, color: "#16a34a", systemKey: "closed" },
  { name: "已解約", sortOrder: 30, color: "#dc2626", systemKey: "terminated" },
]

/**
 * sql/0202 未套用時的虛擬欄位：id 用 `default:<systemKey>`，卡片依 status 分欄，
 * 看板照常可讀；CRUD／拖曳由路由回 409 migration_required。
 */
export function virtualBoardColumns(): BoardColumn[] {
  return DEFAULT_BOARD_COLUMNS.map((c) => ({
    id: `default:${c.systemKey}`,
    name: c.name,
    sortOrder: c.sortOrder,
    color: c.color,
    systemKey: c.systemKey,
  }))
}

export function sortBoardColumns(columns: BoardColumn[]): BoardColumn[] {
  return [...columns].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, "zh-Hant") || a.id.localeCompare(b.id),
  )
}

/**
 * 卡片該進哪一欄：
 *   1. board_status_id 指到現存欄位 → 那一欄。
 *   2. 否則（新建專案還沒指派、欄位被刪移出、0202 回填前）退回
 *      systemKey＝案情的排序最前欄。
 *   3. 都沒有 → null（未分類）。
 * 指到不存在的欄（別租戶／已刪）不信任，照樣走退回——顯示不能因為壞參照就消失。
 */
export function columnIdForProject(
  columns: BoardColumn[],
  project: { boardStatusId: string | null; status: string },
): string | null {
  if (project.boardStatusId && columns.some((c) => c.id === project.boardStatusId)) {
    return project.boardStatusId
  }
  const fallback = sortBoardColumns(columns).find((c) => c.systemKey === project.status)
  return fallback?.id ?? null
}

export type MoveInput = {
  /** 資料庫現況 */
  currentStatus: string
  currentArchivedAt: string | null
  currentBoardStatusId: string | null
  /** 目標欄；null＝拖到未分類 */
  target: BoardColumn | null
  /** 改案情必填（resolveStatusPatch 規則）；只換自訂欄時可省略 */
  statusReason?: string | null
  statusEffectiveOn?: string | null
  today: string
  nowIso: string
  actorEmpId: string
}

export type MoveResult =
  | {
      ok: true
      /** 要寫進 projects 的欄位（snake_case，同 resolveStatusPatch.patch） */
      patch: Record<string, unknown>
      /** 這次拖曳有沒有改到案情（前端據此提示／路由據此重算獎金草稿） */
      statusChanged: boolean
      /** 封存可見性有沒有翻轉（轉回 active 自動解除封存） */
      archiveChanged: boolean
    }
  | { ok: false; error: "status_reason_required" | "invalid_status" | "archive_requires_non_active" }

/**
 * 把一次拖曳換算成 projects 的 patch。
 * 目標欄有 systemKey 且與現況案情不同 → 比照 PATCH 改案情（必填理由）；
 * 相同或 systemKey=null → 只換欄位，案情、封存都不動。
 */
export function resolveBoardMove(input: MoveInput): MoveResult {
  const targetId = input.target?.id ?? null
  const patch: Record<string, unknown> = {}
  if (targetId !== input.currentBoardStatusId) patch.board_status_id = targetId

  const systemKey = input.target?.systemKey ?? null
  if (!systemKey || systemKey === input.currentStatus) {
    return { ok: true, patch, statusChanged: false, archiveChanged: false }
  }

  const status = resolveStatusPatch({
    currentStatus: input.currentStatus,
    currentArchivedAt: input.currentArchivedAt,
    status: systemKey,
    statusReason: input.statusReason,
    statusEffectiveOn: input.statusEffectiveOn,
    today: input.today,
    nowIso: input.nowIso,
    actorEmpId: input.actorEmpId,
  })
  if (!status.ok) return { ok: false, error: status.error }
  Object.assign(patch, status.patch)
  const archiveChanged =
    Object.prototype.hasOwnProperty.call(patch, "archived_at") &&
    !!patch.archived_at !== !!input.currentArchivedAt
  return { ok: true, patch, statusChanged: true, archiveChanged }
}

export type ColumnInputCheck =
  | { ok: true; name: string; color: string | null; systemKey: ProjectStatus | null }
  | { ok: false; error: "invalid_name" | "invalid_color" | "invalid_system_key" | "duplicate_name" }

/**
 * 新增／改欄位的輸入收斂（zod 之外的業務規則）：名稱去空白後 1–40 字、
 * 同租戶不可重名（大小寫不敏感，DB 唯一索引是最後防線）、顏色 #rrggbb、
 * systemKey 只能是四個案情之一或 null。`excludeId`＝改名時排除自己。
 */
export function checkColumnInput(
  input: { name: unknown; color?: unknown; systemKey?: unknown },
  existing: BoardColumn[],
  excludeId?: string,
): ColumnInputCheck {
  const name = typeof input.name === "string" ? input.name.trim() : ""
  if (name.length < 1 || name.length > BOARD_COLUMN_NAME_MAX) return { ok: false, error: "invalid_name" }
  const dup = existing.some(
    (c) => c.id !== excludeId && c.name.trim().toLowerCase() === name.toLowerCase(),
  )
  if (dup) return { ok: false, error: "duplicate_name" }

  let color: string | null = null
  if (input.color !== undefined && input.color !== null && input.color !== "") {
    if (typeof input.color !== "string" || !BOARD_COLOR_RE.test(input.color.trim())) {
      return { ok: false, error: "invalid_color" }
    }
    color = input.color.trim().toLowerCase()
  }

  let systemKey: ProjectStatus | null = null
  if (input.systemKey !== undefined && input.systemKey !== null && input.systemKey !== "") {
    if (typeof input.systemKey !== "string" || !isProjectStatus(input.systemKey)) {
      return { ok: false, error: "invalid_system_key" }
    }
    systemKey = input.systemKey
  }

  return { ok: true, name, color, systemKey }
}

export type DeleteColumnPlan =
  | { ok: true; moveToColumnId: string | null }
  | { ok: false; error: "last_column" | "invalid_move_target" }

/**
 * 刪欄位前置檢查：最後一欄不可刪（刪光會觸發 lazy 種子把預設欄種回來，
 * 與其假裝刪掉不如明說）；卡片移往的目標欄必須存在且不是被刪的那欄，
 * 省略＝未分類（board_status_id=NULL，顯示時依案情退回）。
 */
export function planDeleteColumn(
  columns: BoardColumn[],
  columnId: string,
  moveToColumnId: string | null | undefined,
): DeleteColumnPlan {
  if (columns.length <= 1) return { ok: false, error: "last_column" }
  if (moveToColumnId === undefined || moveToColumnId === null) {
    return { ok: true, moveToColumnId: null }
  }
  if (moveToColumnId === columnId || !columns.some((c) => c.id === moveToColumnId)) {
    return { ok: false, error: "invalid_move_target" }
  }
  return { ok: true, moveToColumnId }
}

/**
 * 欄位排序（拖曳欄位或左右移）：前端送完整順序的 id 陣列，
 * 必須恰好是現有欄位集合（不重不漏），寫入位置×10（比照 vendors reorder）。
 */
export function planColumnReorder(
  columns: BoardColumn[],
  orderedIds: unknown,
): { ok: true; updates: Array<{ id: string; sortOrder: number }> } | { ok: false; error: "invalid_order" } {
  if (!Array.isArray(orderedIds) || orderedIds.length !== columns.length) {
    return { ok: false, error: "invalid_order" }
  }
  const known = new Set(columns.map((c) => c.id))
  const seen = new Set<string>()
  const updates: Array<{ id: string; sortOrder: number }> = []
  for (const [i, id] of orderedIds.entries()) {
    if (typeof id !== "string" || !known.has(id) || seen.has(id)) {
      return { ok: false, error: "invalid_order" }
    }
    seen.add(id)
    updates.push({ id, sortOrder: i * 10 })
  }
  return { ok: true, updates }
}

/** 卡片逾期：預定結束日已過且案情未終止（結案／解約的舊日期不算逾期）。 */
export function isCardOverdue(
  project: { endsOn: string | null; status: string },
  today: string,
): boolean {
  return !!project.endsOn && project.endsOn < today && !isTerminal(project.status)
}

export { PROJECT_STATUSES }
