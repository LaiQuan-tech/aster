import { pgTable, uuid, text, integer, timestamp, index } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { announcementVersions } from "./announcement-versions"
import { employees } from "./employees"

/**
 * 公告附加檔（0218）：跟著內容版本；發新版時由 API 把仍有效的附檔帶到新版（同一個 storagePath）。
 * 移除只標記 removedAt，檔案不刪。檔案放私有 bucket `announcement-sheets` 的 `{tenant}/attachments/`。
 */
export const announcementAttachments = pgTable(
  "announcement_attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").notNull().references(() => tenants.id),
    versionId: uuid("version_id").notNull().references(() => announcementVersions.id),
    fileName: text("file_name").notNull(),
    storagePath: text("storage_path").notNull(),
    sizeBytes: integer("size_bytes").notNull().default(0),
    contentType: text("content_type"),
    contentHash: text("content_hash"),
    uploadedByEmpId: uuid("uploaded_by_emp_id").references(() => employees.id),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removedByEmpId: uuid("removed_by_emp_id").references(() => employees.id),
  },
  (table) => ({
    versionIdx: index("announcement_attachments_version_idx").on(table.tenantId, table.versionId),
  }),
)
