import { pgTable, uuid, text, boolean, numeric, timestamp, uniqueIndex } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"

/**
 * Leave types — the catalogue of leave categories a tenant offers (e.g. "annual"
 * /特休, "sick"/病假). `code` is a short stable key unique per tenant; `name` is
 * the human label; `paid` flags whether the leave is paid. `special` marks a
 * statutory 特殊假別 (生理假/公傷病假/家庭照顧假/婚假/喪假…) so the ESS 特殊假別申請
 * entry can list them apart from ordinary leave. Only used by requests of kind
 * 'leave'. The unique (tenant_id, code) index lets a tenant reuse a code another
 * tenant already took while keeping it unique within their own org.
 *
 * `deductRate` is how much of a leave day counts against attendance-based pay
 * (0 = no deduction … 1 = full-day deduction; e.g. 病假半薪 = 0.50). NULL means
 * "derive from `paid`": paid=true → 0, paid=false → 1. Kept nullable rather
 * than backfilled so existing rows keep falling back to the `paid` flag until
 * someone explicitly sets a rate.
 */
export const leaveTypes = pgTable(
  "leave_types",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    paid: boolean("paid").notNull().default(true),
    special: boolean("special").notNull().default(false),
    /** 假別必附憑證：申請此假別時 ESS 端要求至少一筆附件（如病假的診斷證明）。 */
    requiresAttachment: boolean("requires_attachment").notNull().default(false),
    deductRate: numeric("deduct_rate", { precision: 3, scale: 2 }),
    /**
     * 對應的法定假別（migration 0102；0150 擴為全部種類，值＝@hr/rules StatutoryLeaveKind，DB 有 CHECK）。
     * null＝沒有指定：只有內建 code 或精確名稱才視為法定假別，其餘照公司設定。
     */
    statutoryKind: text("statutory_kind"),
    /** 停用時間（migration 0150）；null＝使用中。法定假別只停用、不刪除。 */
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    /**
     * 公司自訂假別（sql/0204）：額度期間 'month'|'year'，null＝不限額（與 quotaDays 同進同出）。
     * 法定假別不套用額度與適用對象（@hr/rules custom-leave.ts），給薪照 deductRate。
     */
    quotaPeriod: text("quota_period"),
    /** 每期可請天數（可小數）；null＝不限額。 */
    quotaDays: numeric("quota_days", { precision: 6, scale: 2 }),
    /** 適用對象：'all' 全公司｜'departments' 指定部門｜'employees' 指定員工。 */
    appliesTo: text("applies_to").notNull().default("all"),
    departmentIds: uuid("department_ids").array().notNull().default([]),
    employeeIds: uuid("employee_ids").array().notNull().default([]),
    /** 行事曆標記顏色 #rrggbb；null＝前端預設色。 */
    color: text("color"),
    /** 假別說明（ESS 請假時顯示）；null＝不顯示。 */
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCodeUnique: uniqueIndex("leave_types_tenant_code_uq").on(table.tenantId, table.code),
  }),
)
