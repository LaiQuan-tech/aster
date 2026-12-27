import { pgTable, uuid, text, timestamp, integer, numeric, jsonb, boolean, date, index } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { employees } from "./employees"
import { leaveTypes } from "./leave-types"

/**
 * Leave requests — a single application of `kind` ('leave' | 'ot' | 'fix_punch')
 * filed by `employeeId`. For 'leave' it carries a `leaveTypeId`; `startAt`/
 * `endAt` bound the period and optional `hours` records the duration. `status`
 * is the request-level state machine (pending → approved | rejected | cancelled)
 * and `currentStep` points at the approval_steps.step_order awaiting a decision.
 * Approval routing lives in the sibling approval_steps rows.
 *
 * 表單一旦建立即不再實體刪除 —— 出勤與請假單據是勞資爭議的證據，尤其
 * 被駁回的申請（員工主張「我有申請、公司不准」時的唯一反證）。HR 的
 * 「刪除」改為軟刪除：`deletedAt` / `deletedByEmpId` / `deleteReason` 三欄
 * 同時寫入，列表與動作端點以 `deleted_at IS NULL` 過濾，附件與簽核軌跡
 * 一併保留。`deleteReason` 為必填 —— 無理由的刪除正是本機制要防的事。
 *
 * ── 假單核銷（B 批次）─────────────────────────────────────────────
 * `settledAt`／`settledByEmpId`／`settledPeriod` 記錄這張假單何時、由誰
 * 併入哪一個薪資計算期間核銷（比照 `advances` 核銷的凍結概念：核銷後
 * 這張單就從「待核銷」清單消失）。`settledPeriod` 為 'YYYY-MM' 字串，
 * 三欄同時寫入；未核銷時皆為 null。
 *
 * ── 月加班上限標記（M1，2026-09-23）─────────────────────────────────
 * kind='ot' 送單時，若「本月已核准加班分鐘＋本張分鐘」超過規則
 * `overtime.monthlyCapHours`（預設 40 小時），`beyondCap` 為 true、
 * `beyondCapDetail` 存 `{ approvedBeforeMinutes, requestedMinutes, capMinutes }`
 * （services/overtime-cap.ts beyondCapCheck 的輸出）。只是標記，不擋單：
 * 超額分鐘在月表核准時歸入 overtime_settlements 另行給付。
 * kind='wfh'（在家工作）同樣走本表，只用 startAt／endAt／hours／reason。
 */
export const leaveRequests = pgTable("leave_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id),
  employeeId: uuid("employee_id")
    .notNull()
    .references(() => employees.id),
  kind: text("kind").notNull(),
  leaveTypeId: uuid("leave_type_id").references(() => leaveTypes.id),
  startAt: timestamp("start_at", { withTimezone: true }).notNull(),
  endAt: timestamp("end_at", { withTimezone: true }).notNull(),
  hours: numeric("hours"),
  reason: text("reason"),
  // 表單延伸欄位 (all optional, per kind):
  //   leave: agentName 代理人.  ot: payout 給付方式 ('pay'|'comp_time').
  //   business_trip: tripType 類型 ('trip'|'business_trip' 公出/出差),
  //   location 地點, remark 備註 (+agentName).
  agentName: text("agent_name"),
  payout: text("payout"),
  tripType: text("trip_type"),
  location: text("location"),
  remark: text("remark"),
  // ── 出差申請（模組三第 2 條）— 僅 kind='business_trip' 使用 ──────────
  /**
   * 出差範圍：'local'（市內）／'domestic_intercity'（跨縣市）／'overseas'（海外）。
   *
   * 用下拉而非從 `location` 猜：自由文字比對縣市不可靠，GPS 距離則過度設計。
   * 「跨縣市」是否需要老闆簽核應為可設定門檻——台北公司去桃園與高雄公司去
   * 桃園，性質不同。
   */
  tripScope: text("trip_scope"),
  /** 預估此趟出差的總花費，供簽核者判斷。與下方「申請預支金額」不同。 */
  estimatedCost: numeric("estimated_cost"),
  /**
   * 申請預支的金額（客戶確認：核准後**先撥一筆錢給同仁帶著去**）。
   * 核准時據此建立 `advances` 一列；本欄只是申請表上的數字，
   * 實際金流一律記在那張表。
   */
  advanceRequested: numeric("advance_requested"),
  /** 公司代刷車票註記（migration 0223）；只是提醒，不影響金額。 */
  companyPaidTicket: text("company_paid_ticket"),
  /**
   * 回程出差報告。營所稅查核準則 §74 要求出差旅費須有**出差報告單**；
   * 申請單已有 location / start_at / end_at / reason，補此欄即可同時
   * 滿足該憑證要求。客戶未要求，但幾乎不用多做。
   */
  tripReport: text("trip_report"),
  // 多段日期 (新增列)：[{date, startTime, endTime, hours}]; null → 單段
  // (start_at/end_at 為整體範圍，hours 為各段加總)。
  segments: jsonb("segments"),
  status: text("status").notNull().default("pending"),
  currentStep: integer("current_step").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // 軟刪除（見上方說明）。三欄一起寫，null 代表未刪除。
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  deletedByEmpId: uuid("deleted_by_emp_id").references(() => employees.id),
  deleteReason: text("delete_reason"),
  // 假單核銷（見上方說明）。三欄一起寫，null 代表尚未核銷。
  settledAt: timestamp("settled_at", { withTimezone: true }),
  settledByEmpId: uuid("settled_by_emp_id").references(() => employees.id),
  /** 核銷所屬薪資期間，'YYYY-MM'。 */
  settledPeriod: text("settled_period"),
  // 月加班上限標記（見上方說明）；只對 kind='ot' 有意義。
  beyondCap: boolean("beyond_cap").notNull().default(false),
  beyondCapDetail: jsonb("beyond_cap_detail"),
  /**
   * 生理假（migration 0102）：最終核准時「超過全年 3 日、併入病假」記到病假餘額桶的時數
   * `[{ bucketId, hours }]`；撤銷／退回時照這份沖回後清成 null。null＝沒有併入。
   */
  menstrualSickMerge: jsonb("menstrual_sick_merge"),
  /**
   * 法定假附加資料（migration 0150）：relation（往生者關係）、confirmed（員工確認過的拆分）、
   * 以及最終核准時寫入的 `{ kind, toLeaveTypeId, entries: [{date, hours}], hours, debits }`（改以事假計的部分，退回時沖回）。
   */
  statutorySplit: jsonb("statutory_split"),
  /** 事件日期（結婚登記、往生、預產／分娩）：用來判斷是不是同一次事件。 */
  statutoryEventDate: date("statutory_event_date"),
}, (table) => ({
  tenantSettledPeriodIdx: index("leave_requests_tenant_settled_period_idx").on(
    table.tenantId,
    table.settledPeriod,
  ),
  // migration 0125：員工＋期間（加班重疊、額度檢查、ESS）與跨員工列表／核准匣。
  tenantEmployeeStartIdx: index("leave_requests_tenant_employee_start_idx").on(
    table.tenantId,
    table.employeeId,
    table.startAt,
  ),
  tenantKindStatusStartIdx: index("leave_requests_tenant_kind_status_start_idx").on(
    table.tenantId,
    table.kind,
    table.status,
    table.startAt,
  ),
}))
