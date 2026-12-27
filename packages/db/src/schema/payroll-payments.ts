import { pgTable, uuid, text, numeric, date, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"
import { tenants } from "./tenants"
import { employees } from "./employees"
import { payslips } from "./payslips"

/**
 * 發薪紀錄（0219）：某人某月薪資的一次給付（哪天、現金或匯款、多少）。同月可拆多筆；記錯作廢再重記。
 * 只記錢怎麼付出去，不影響薪資計算與定案。年度加總以 paidOn（給付日）歸年。
 */
export const payrollPayments = pgTable(
  "payroll_payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").notNull().references(() => tenants.id),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    /** 'YYYY-MM' 薪資所屬月份。 */
    period: text("period").notNull(),
    payslipId: uuid("payslip_id").references(() => payslips.id),
    paidOn: date("paid_on").notNull(),
    /** 'cash'｜'transfer'（CHECK 見 sql/0219）。 */
    method: text("method").notNull(),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    note: text("note"),
    createdByEmpId: uuid("created_by_emp_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedByEmpId: uuid("voided_by_emp_id"),
    voidReason: text("void_reason"),
  },
  (table) => ({
    activeUnique: uniqueIndex("payroll_payments_active_uq")
      .on(table.tenantId, table.employeeId, table.period, table.method, table.paidOn)
      .where(sql`${table.voidedAt} IS NULL`),
    periodIdx: index("payroll_payments_period_idx").on(table.tenantId, table.period),
    paidOnIdx: index("payroll_payments_paid_on_idx").on(table.tenantId, table.paidOn),
  }),
)
