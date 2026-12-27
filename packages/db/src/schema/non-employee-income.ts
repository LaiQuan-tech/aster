import { pgTable, uuid, text, numeric, date, timestamp } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"

/**
 * 非員工所得 — payments to non-employees (講師費/稿費/執行業務所得…) needing
 * withholding + possible 2nd-gen NHI supplementary premium. Not linked to an
 * employees row.
 */
export const nonEmployeeIncome = pgTable("non_employee_income", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id),
  payeeName: text("payee_name").notNull(),
  idNumber: text("id_number"),
  incomeType: text("income_type"),
  amount: numeric("amount").notNull(),
  /** 最終扣繳稅額／補充保費（申報匯出讀這兩欄）。 */
  taxWithheld: numeric("tax_withheld").notNull().default("0"),
  supplementaryPremium: numeric("supplementary_premium").notNull().default("0"),
  /** 系統算的數字（sql/0213）；改金額或扣繳率時只重算這兩欄。舊資料為 null＝沒改過。 */
  calculatedTaxWithheld: numeric("calculated_tax_withheld"),
  calculatedSupplementaryPremium: numeric("calculated_supplementary_premium"),
  withholdRate: numeric("withhold_rate"),
  /** 人工改扣繳或補充保費的原因；null＝沒改過。 */
  overrideReason: text("override_reason"),
  overriddenByEmpId: uuid("overridden_by_emp_id"),
  overriddenAt: timestamp("overridden_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
  payDate: date("pay_date"),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
})
