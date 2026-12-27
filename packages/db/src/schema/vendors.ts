import { pgTable, uuid, text, boolean, integer, timestamp, index, jsonb } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"

/**
 * Vendors — 廠商名冊。一筆一家（或一個窗口），來源可以是手 key 或名片辨識。
 *
 * 名片辨識：影像存私有 bucket `vendor-cards`（`cardStoragePath`），由 API 送
 * Gemini 抽欄位後回填，人再確認——辨識結果永遠是「建議值」，`source='card_ocr'`
 * 只記錄來源，不代表內容經過驗證。統編（`taxId`）8 碼，格式在 API 驗。
 * 軟刪除（`deletedAt`）：名冊是往來紀錄，不實體刪。
 */
export const vendors = pgTable(
  "vendors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    name: text("name").notNull(),
    /** 簡稱：列表、下拉與搜尋用，可空。 */
    shortName: text("short_name"),
    /** 關係企業（姊妹公司）：集團總覽合計時剔除與它的往來。 */
    isAffiliate: boolean("is_affiliate").notNull().default(false),
    /** 名冊類別＝Excel「客供商基本資料」的工作表：'supplier' 供應商資料 | 'engineer' 技師資料 |
     * 'review_unit' 送審相關單位（0076；合法值見 sql/0066 的 vendors_roster_kind_chk）。 */
    rosterKind: text("roster_kind").notNull().default("supplier"),
    /** Excel「序」。 */
    seq: integer("seq"),
    /** 列表拖曳排序（0200；2026-12-27 業主：序不顯示、上下拖曳）。空＝未排過，排在有值者之後依名稱。 */
    sortOrder: integer("sort_order"),
    /** Excel「類別」（自由文字）。 */
    category: text("category"),
    /** Excel「細目」。 */
    subCategory: text("sub_category"),
    /** Excel「編號」。 */
    code: text("code"),
    contactName: text("contact_name"),
    /** 多筆承辦窗口（0201；2026-12-27 業主一筆一筆新增）：[{name,title,mobile}]。
     * contact_name/title/mobile 保留＝第一筆的同步值（搜尋與舊畫面相容）。 */
    contacts: jsonb("contacts"),
    title: text("title"),
    phone: text("phone"),
    /** Excel「FAX」（0076）。 */
    fax: text("fax"),
    mobile: text("mobile"),
    email: text("email"),
    address: text("address"),
    taxId: text("tax_id"),
    website: text("website"),
    /** Excel「付款方式」，自由文字（0076）。 */
    paymentTerms: text("payment_terms"),
    /** 收款帳戶——放款專區建立匯款時預填收款方銀行資訊。 */
    bankName: text("bank_name"),
    bankCode: text("bank_code"),
    bankAccount: text("bank_account"),
    accountHolder: text("account_holder"),
    /** 收款帳戶最後一次變更時間（0103；核准放款畫面 30 天內黃色警示）。 */
    bankChangedAt: timestamp("bank_changed_at", { withTimezone: true }),
    /** 收款帳戶經第二人（老闆／HR）確認的時間與確認人（0104）；空＝未確認，放款送審／核准／付款會擋。 */
    bankVerifiedAt: timestamp("bank_verified_at", { withTimezone: true }),
    bankVerifiedBy: uuid("bank_verified_by"),
    note: text("note"),
    cardStoragePath: text("card_storage_path"),
    source: text("source").notNull().default("manual"),
    createdByEmpId: uuid("created_by_emp_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => ({
    tenantNameIdx: index("vendors_tenant_name_idx").on(table.tenantId, table.name),
  }),
)
