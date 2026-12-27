import { pgTable, uuid, text, timestamp, index } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { employees } from "./employees"
import { projects } from "./projects"

/**
 * Project notes — 專案筆記本備註記事（sql/0207）。
 * 一列一則、軟刪除；合約／數字／撥款／分潤歷程在各自的表，
 * 筆記本頁（/admin/projects/[id]）集中呈現成時間軸。
 */
export const projectNotes = pgTable(
  "project_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    body: text("body").notNull(),
    createdByEmpId: uuid("created_by_emp_id").references(() => employees.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedByEmpId: uuid("deleted_by_emp_id").references(() => employees.id),
  },
  (table) => ({
    projectIdx: index("project_notes_project_idx").on(table.tenantId, table.projectId, table.createdAt),
  }),
)
