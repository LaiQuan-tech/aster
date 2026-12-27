import {
  pgTable, uuid, text, integer, timestamp, uniqueIndex, index,
} from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"
import { tenants } from "./tenants"

/**
 * ProjectStatuses — 專案看板（Trello 式）的自訂狀態欄位（2026-12-27，sql/0202）。
 *
 * 業主：「專案狀態要可以自訂」。但 `projects.status`（案情，寫死四值）**不**
 * 改成自訂：獎金表終止分組、自動封存、換案鎖定都依賴「closed／terminated
 * 算終止」這個寫死的判斷（見 schema/projects.ts 檔頭）。自訂的是看板欄位，
 * 用 `systemKey` 對應回系統案情：
 *   • `systemKey` 有值（active／suspended／closed／terminated，同一值可多欄，
 *     如「設計中」「送審中」都對應 active）→ 卡片拖進來時同步 `projects.status`。
 *   • `systemKey` 為 null（純自訂階段）→ 拖曳只動 `projects.board_status_id`，
 *     案情與財務判斷完全不受影響。
 *
 * `projects.board_status_id` 為 null＝未分類，API 顯示時退回
 * system_key＝projects.status 的第一欄（新建專案、刪欄移出都靠這個退回）。
 * 每租戶一組欄位；零欄位的租戶由 API lazy 種子四個系統欄（進行中／暫停／
 * 結案／已解約），最後一欄不可刪（API 擋），免得種子把刪光的欄位種回來。
 */
export const projectStatuses = pgTable(
  "project_statuses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    name: text("name").notNull(),
    /** 看板由左到右的順序（小在前）；拖曳排序寫位置×10，比照 vendors.sort_order。 */
    sortOrder: integer("sort_order").notNull().default(0),
    /** 欄位顏色 #rrggbb，選填；null＝前端預設色。 */
    color: text("color"),
    /** 對應的系統案情（projects.status 值域）；null＝純自訂欄，不動案情。 */
    systemKey: text("system_key"),
    createdByEmpId: uuid("created_by_emp_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantNameUnique: uniqueIndex("project_statuses_tenant_name_uq").on(
      table.tenantId,
      sql`lower(btrim(${table.name}))`,
    ),
    tenantSortIdx: index("project_statuses_tenant_sort_idx").on(
      table.tenantId,
      table.sortOrder,
      table.createdAt,
    ),
  }),
)
