import { sql } from "drizzle-orm"
import { pgTable, uuid, text, date, timestamp, boolean, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { employees } from "./employees"

/**
 * 工作日誌＋每週工作計畫＋面談紀錄（migration 0123 ＝ sql/0113，2026-12-07）。
 *
 * - 只有「當天有上班打卡」的日子要寫日誌；連續缺寫的判斷在 API（services/worklog-status.ts）。
 * - 補寫一律允許：`filledLate`＝事後補填；`filledInMeeting`＝在主管辦公室（有未結案面談涵蓋那天／那週時）填的。
 * - RLS 開啟不給 policy，只走 API 的 service role；三張表都有 audit_all trigger。
 */
export const workLogs = pgTable(
  "work_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    workDate: date("work_date").notNull(),
    content: text("content").notNull().default(""),
    /** `[{ project_id, project_code, project_name, note, hours? }]`（@hr/rules WorkLogItem）。 */
    items: jsonb("items").notNull().default([]),
    filledLate: boolean("filled_late").notNull().default(false),
    filledInMeeting: boolean("filled_in_meeting").notNull().default(false),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantEmpDateUnique: uniqueIndex("work_logs_tenant_emp_date_uq").on(table.tenantId, table.employeeId, table.workDate),
    tenantDateIdx: index("work_logs_tenant_date_idx").on(table.tenantId, table.workDate),
  }),
)

export const workPlans = pgTable(
  "work_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    /** 該週週一（CHECK isodow = 1）。 */
    weekStart: date("week_start").notNull(),
    /** `[{ project_id, code, name, tasks: [{ text, done }] }]`（@hr/rules PlanProjectItem）。 */
    projectItems: jsonb("project_items").notNull().default([]),
    /** `[{ text, done, due? }]`（@hr/rules PlanTodo）。 */
    todos: jsonb("todos").notNull().default([]),
    filledLate: boolean("filled_late").notNull().default(false),
    filledInMeeting: boolean("filled_in_meeting").notNull().default(false),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantEmpWeekUnique: uniqueIndex("work_plans_tenant_emp_week_uq").on(table.tenantId, table.employeeId, table.weekStart),
    tenantWeekIdx: index("work_plans_tenant_week_idx").on(table.tenantId, table.weekStart),
  }),
)

/**
 * 面談紀錄：員工選「至主管辦公室填寫」（trigger='chose_office'）或每日排程掃到連續缺寫超過 2 日
 * （trigger='overdue_2days'）。kind：daily（ref_dates＝缺寫日）／weekly（ref_dates＝[週一]）。
 * status：pending → scheduled（主管安排時間）→ done（完成）；cancelled 不算數。永久保留。
 * 防重複索引只看未結案（pending／scheduled，migration 0124）。
 */
export const worklogInterviews = pgTable(
  "worklog_interviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    kind: text("kind").notNull(),
    refDates: date("ref_dates").array().notNull().default(sql`'{}'::date[]`),
    trigger: text("trigger").notNull(),
    status: text("status").notNull().default("pending"),
    managerEmpId: uuid("manager_emp_id"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    note: text("note"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedBy: uuid("completed_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    openUnique: uniqueIndex("worklog_interviews_open_uq")
      .on(table.tenantId, table.employeeId, table.kind, table.refDates)
      .where(sql`${table.status} in ('pending', 'scheduled')`),
    tenantStatusIdx: index("worklog_interviews_tenant_status_idx").on(table.tenantId, table.status),
    tenantEmpIdx: index("worklog_interviews_tenant_emp_idx").on(table.tenantId, table.employeeId),
  }),
)
