import { pgTable, uuid, text, numeric, boolean, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { employees } from "./employees"
import { bonusRuns } from "./bonus-runs"
import { projects } from "./projects"

/**
 * PayrollAdjustments — HR 在某員某月薪資加的一次性加減項（例如「前期更正：9 月加班費少算」）。
 * 已匯款的月份不改原薪資單，更正一律在下月以此補發（正數）或扣回（負數）。
 * `period`＝計入哪個月的薪資；`relatedPeriod`＝更正哪個月（選填）。`taxable`＝是否計入薪資所得。
 * 薪資單定稿或該月已結算後不可再改（API 擋）；刪除走 `deletedAt` 軟刪。
 *
 * 季獎金連動（sql/0208，2026-12-27）：獎金批次發放當下，系統把每位員工在每個專案的
 * 分潤寫成一筆加減項進發放月薪資，`bonusRunId`／`projectId` 記來源（手動加減項為 null）；
 * 唯一鍵 (bonus_run_id, employee_id, project_id) 防重複撥入（NULL 互不相等，手動列不受影響）。
 * 來自獎金批次的列不可在薪資頁改／刪，更正走沖銷批次（負數列同樣寫進薪資）。
 */
export const payrollAdjustments = pgTable(
  "payroll_adjustments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    period: text("period").notNull(),
    label: text("label").notNull(),
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    taxable: boolean("taxable").notNull().default(true),
    relatedPeriod: text("related_period"),
    note: text("note"),
    /** 季獎金批次來源（sql/0208）；null＝HR 手動加減項。 */
    bonusRunId: uuid("bonus_run_id").references(() => bonusRuns.id),
    /** 專案分潤來源（sql/0208）。 */
    projectId: uuid("project_id").references(() => projects.id),
    createdByEmpId: uuid("created_by_emp_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => ({
    tenantPeriodIdx: index("payroll_adjustments_tenant_period_idx").on(table.tenantId, table.period),
    tenantEmpIdx: index("payroll_adjustments_tenant_emp_idx").on(table.tenantId, table.employeeId),
    /** 同一批季獎金同一人同一案只能撥入一次（sql/0208）。 */
    bonusRunUnique: uniqueIndex("payroll_adjustments_bonus_run_uq").on(table.bonusRunId, table.employeeId, table.projectId),
  }),
)
