import { sql } from "drizzle-orm"
import { pgTable, uuid, text, boolean, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { vendors } from "./vendors"

/**
 * 廠商的額外收款帳號（0127）。主要帳戶仍在 vendors 上，不在這張表。
 * 帳戶四欄在雙人覆核核准前是空的（要登錄的值在 vendor_bank_change_requests），核准後由
 * decide_vendor_bank_change 寫入並記 bankVerifiedAt／By；未確認或停用的帳號不能收款。
 */
export const vendorBankAccounts = pgTable(
  "vendor_bank_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").notNull().references(() => tenants.id),
    vendorId: uuid("vendor_id").notNull().references(() => vendors.id),
    label: text("label").notNull(),
    bankCode: text("bank_code"),
    bankName: text("bank_name"),
    bankAccount: text("bank_account"),
    accountHolder: text("account_holder"),
    /** 放款單預先帶入的帳號；沒有任何一筆為 true＝預設主要帳戶。 */
    isDefault: boolean("is_default").notNull().default(false),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    bankChangedAt: timestamp("bank_changed_at", { withTimezone: true }),
    bankVerifiedAt: timestamp("bank_verified_at", { withTimezone: true }),
    bankVerifiedBy: uuid("bank_verified_by"),
    createdByEmpId: uuid("created_by_emp_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantVendorIdx: index("vendor_bank_accounts_tenant_vendor_idx").on(table.tenantId, table.vendorId),
    oneDefaultUq: uniqueIndex("vendor_bank_accounts_one_default_uq").on(table.tenantId, table.vendorId).where(sql`is_default`),
  }),
)
