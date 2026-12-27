import { pgTable, uuid, text, integer, bigint, jsonb, timestamp, index } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { employees } from "./employees"

/**
 * Project backup records — 專案明細每月備份紀錄（sql/0207）。
 * 一列一次備份（auto＝每月排程、manual＝管理員手動，created_by_emp_id 記誰）。
 * 檔案本體在 Storage tenant-snapshots/{tenantId}/project-backups/{period}/{id}/
 * （年度總表 Excel＋JSON 快照＋manifest.json）。無刪除端點，一般使用者不可刪。
 */
export const projectBackupRecords = pgTable(
  "project_backup_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    /** 'YYYY-MM' */
    period: text("period").notNull(),
    /** 'auto'｜'manual' */
    trigger: text("trigger").notNull(),
    createdByEmpId: uuid("created_by_emp_id").references(() => employees.id),
    /** 'running'｜'complete'｜'failed' */
    status: text("status").notNull().default("running"),
    scope: text("scope").notNull().default(""),
    projectCount: integer("project_count").notNull().default(0),
    totalRows: integer("total_rows").notNull().default(0),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
    rowCounts: jsonb("row_counts").notNull().default({}),
    files: jsonb("files").notNull().default([]),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    tenantIdx: index("project_backup_records_tenant_idx").on(table.tenantId, table.createdAt),
    autoIdx: index("project_backup_records_auto_idx").on(
      table.tenantId,
      table.period,
      table.trigger,
      table.status,
    ),
  }),
)
