import { date, index, numeric, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"
import { employees } from "./employees"
import { leaveBalances } from "./leave-balances"
import { tenants } from "./tenants"

/** 特休到期處理紀錄（sql/0204）：折現 payout／延期 defer／不需處理 dismiss；同一餘額桶只能有一筆有效紀錄。 */
export const annualLeaveSettlements = pgTable(
  "annual_leave_settlements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").notNull().references(() => tenants.id),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    balanceId: uuid("balance_id").notNull().references(() => leaveBalances.id),
    periodStart: date("period_start").notNull(),
    periodEnd: date("period_end").notNull(),
    /** 年度終結日；離職者＝離職日。 */
    dueDate: date("due_date").notNull(),
    action: text("action").notNull(),
    hours: numeric("hours", { precision: 8, scale: 2 }).notNull(),
    dailyWage: numeric("daily_wage", { precision: 12, scale: 4 }),
    /** 最終折現金額（放進薪資的數字）。 */
    amount: numeric("amount", { precision: 12, scale: 2 }),
    /** 系統依勞基法 §38 試算的金額（sql/0211）；沒有薪資資料算不出來時為 null。舊資料為 null＝沒改過。 */
    calculatedAmount: numeric("calculated_amount", { precision: 12, scale: 2 }),
    /** 人工改金額的原因；null＝沒改過。 */
    overrideReason: text("override_reason"),
    overriddenByEmpId: uuid("overridden_by_emp_id"),
    overriddenAt: timestamp("overridden_at", { withTimezone: true }),
    payrollPeriod: text("payroll_period"),
    /** 對應的 payroll_adjustments.id（折現才有；軟參照）。 */
    adjustmentId: uuid("adjustment_id"),
    deferredBalanceId: uuid("deferred_balance_id").references(() => leaveBalances.id),
    note: text("note"),
    createdByEmpId: uuid("created_by_emp_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledByEmpId: uuid("cancelled_by_emp_id"),
  },
  (table) => ({
    activeUnique: uniqueIndex("annual_leave_settlements_active_uq").on(table.balanceId).where(sql`${table.cancelledAt} is null`),
    tenantIdx: index("annual_leave_settlements_tenant_idx").on(table.tenantId, table.createdAt),
  }),
)
