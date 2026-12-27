import { pgTable, uuid, text, boolean, date, timestamp } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { employees } from "./employees"

/** 健保眷屬投保資料 — an employee's NHI-enrolled dependents (眷口數 → 健保費). */
export const nhiDependents = pgTable("nhi_dependents", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id),
  employeeId: uuid("employee_id")
    .notNull()
    .references(() => employees.id),
  name: text("name").notNull(),
  relationship: text("relationship"),
  idNumber: text("id_number"),
  insured: boolean("insured").notNull().default(true),
  /** 加保日（sql/0210）；null＝一直都在保。加保當月起計入薪資健保自付額。 */
  enrolledFrom: date("enrolled_from"),
  /** 退保日（sql/0210，當日仍在保）；null＝仍在保。退保當月免計，月底最後一日退保當月照計。 */
  enrolledTo: date("enrolled_to"),
  /** 備註（migration 0221）；不影響計費。 */
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
})
