import {
  pgTable, uuid, text, date, timestamp, index,
} from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { employees } from "./employees"
import { dutyRosters } from "./duty-rosters"

/**
 * Duty swap requests — 值日生／總機換班申請（sql/0206）。
 *
 * 三種 mode：`swap_date` 跟同事互換日期（target_roster_id）、`ask_person`
 * 請特定同事代班（target_emp_id）、`open_claim` 開放認領（target 皆 NULL）。
 * status：pending → accepted／rejected／cancelled；過期由 API 以
 * work_date < 今天判讀，不寫入。同意走 DB 函式 duty_swap_accept()
 * （單一交易鎖列換格子），API 不直接 UPDATE duty_rosters 做換班。
 * 同一格同時只能有一筆 pending（partial unique index，見 sql/0206）。
 */
export const dutySwapRequests = pgTable(
  "duty_swap_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    /** 'duty' 值日｜'reception' 總機（CHECK 見 sql/0206）。 */
    dutyType: text("duty_type").notNull(),
    /** 'swap_date'｜'ask_person'｜'open_claim'。 */
    mode: text("mode").notNull(),
    rosterId: uuid("roster_id")
      .notNull()
      .references(() => dutyRosters.id),
    workDate: date("work_date").notNull(),
    requesterEmpId: uuid("requester_emp_id")
      .notNull()
      .references(() => employees.id),
    targetRosterId: uuid("target_roster_id").references(() => dutyRosters.id),
    targetWorkDate: date("target_work_date"),
    targetEmpId: uuid("target_emp_id").references(() => employees.id),
    note: text("note"),
    status: text("status").notNull().default("pending"),
    acceptedByEmpId: uuid("accepted_by_emp_id").references(() => employees.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantStatusIdx: index("duty_swap_requests_tenant_status_idx").on(
      table.tenantId,
      table.status,
      table.workDate,
    ),
  }),
)
