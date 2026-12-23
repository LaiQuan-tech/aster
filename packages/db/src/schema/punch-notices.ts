import { pgTable, uuid, text, date, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { employees } from "./employees"

/** 打卡宣導彈窗告知紀錄、未打卡提醒去重、LINE 綁定碼（migration 0130 ＝ sql/0130，2026-12-24）。RLS 開啟不給 policy。 */
export const punchNoticeAcks = pgTable(
  "punch_notice_acks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").notNull().references(() => tenants.id),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    /** 內容雜湊（services/punch-notice.ts）。 */
    version: text("version").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }).notNull().defaultNow(),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    empVersionUnique: uniqueIndex("punch_notice_acks_emp_version_uq").on(table.tenantId, table.employeeId, table.version),
  }),
)

export const punchReminderLog = pgTable(
  "punch_reminder_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").notNull().references(() => tenants.id),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    workDate: date("work_date").notNull(),
    slot: text("slot").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    empDateSlotUnique: uniqueIndex("punch_reminder_log_emp_date_slot_uq").on(table.tenantId, table.employeeId, table.workDate, table.slot),
  }),
)

export const lineBindCodes = pgTable(
  "line_bind_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").notNull().references(() => tenants.id),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    /** HMAC-SHA256(channel secret, 綁定碼)；不存明碼。 */
    codeHash: text("code_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    hashUnique: uniqueIndex("line_bind_codes_hash_uq").on(table.codeHash),
    empIdx: index("line_bind_codes_emp_idx").on(table.tenantId, table.employeeId, table.createdAt),
  }),
)
