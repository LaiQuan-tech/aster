/**
 * 稽核查詢的「翻譯層」：資料表／欄位的中文名、diff 計算、一句人話摘要。
 * 純函式，無 I/O，給 routes/audit-logs.ts 用。
 *
 * 對照表是人工維護的：新掛 audit trigger 的表記得來這裡補一行，沒補也不會壞
 * （fallback 顯示原始 table_name／欄位名）。
 */

/** project_share_adjustments.field 之中，值是趴數的項目（member_add／member_remove 的值也是該員的趴數）。 */
export const SHARE_PCT_ADJUSTMENT_FIELDS: ReadonlySet<string> = new Set(["pct", "member_add", "member_remove", "member_added", "member_removed"])

export type AuditAction = "INSERT" | "UPDATE" | "DELETE"

export interface AuditDiffEntry {
  field: string
  label: string
  before: unknown
  after: unknown
}

/** table_name → 中文名。順序＝後台篩選器的顯示順序（常用的排前面）。 */
export const AUDIT_TABLE_LABELS: Record<string, string> = {
  employees: "員工",
  employee_profiles: "員工個人資料",
  departments: "部門",
  tenants: "公司設定",
  salary_structures: "薪資結構",
  salary_adjustments: "薪資調整",
  payslips: "薪資單",
  payroll_adjustments: "薪資加減項（前期更正）",
  annual_leave_settlements: "特休到期處理",
  employee_fixed_allowances: "員工固定津貼",
  insured_salary_changes: "投保薪資調整歷程",
  project_application_versions: "專案申請單版本",
  project_billing_shares: "每期款獎金分潤（摘要，不含金額）",
  period_closes: "月結",
  rule_configs: "差勤／薪資規則",
  leave_requests: "申請單（假單／加班／補打卡／出差／預支）",
  approval_steps: "簽核關卡",
  approval_flows: "簽核流程",
  leave_types: "假別",
  leave_balances: "假別時數",
  leave_balance_adjustments: "假別時數手動調整",
  comp_time_ledger: "補休帳",
  punch_records: "打卡紀錄",
  attendance_days: "出勤日",
  attendance_sheets: "出勤月表",
  attendance_sheet_days: "出勤月表明細",
  shifts: "班別",
  schedules: "排班",
  tenant_calendar_days: "行事曆／假日",
  projects: "專案",
  project_settings: "專案設定",
  project_members: "專案成員",
  project_share_adjustments: "專案分潤調整",
  project_billings: "專案請款",
  project_documents: "專案文件",
  contract_file_access: "合約檔案開啟／下載",
  project_notes: "專案筆記本",
  project_tasks: "專案任務",
  project_task_comments: "專案任務留言",
  project_templates: "專案範本",
  project_client_links: "專案客戶分享連結",
  project_backup_records: "專案備份紀錄",
  project_subcontracts: "外包合約",
  project_subcontract_payments: "外包付款",
  contracts: "合約",
  clients: "客戶",
  companies: "我方公司主體",
  option_items: "選項清單",
  vendors: "廠商",
  vendor_bank_accounts: "廠商收款帳號",
  disbursements: "匯款單",
  disbursement_allocations: "匯款分攤",
  disbursement_attachments: "匯款附件",
  expense_claims: "費用申請",
  expense_settlements: "費用月結",
  expense_categories: "費用類別",
  expense_settings: "費用設定",
  advances: "員工預支",
  non_employee_income: "非員工所得",
  announcements: "公告",
  announcement_versions: "公告版本",
  announcement_signature_sheets: "公告簽名表",
  announcement_acknowledgements: "公告簽收",
  announcement_attachments: "公告附加檔",
  onboardings: "報到流程",
  kpi_reviews: "績效考核",
  kpi_templates: "考核模板",
  job_requisitions: "招募需求",
  employee_mailboxes: "員工專屬信箱",
  knowledge_chunks: "文件庫",
  notifications: "通知",
  request_attachments: "申請單附件",
  // 2026-12-27 稽核盤點：以下表早已掛 trigger／寫摘要稽核，但一直沒中文名，
  // 篩選器與列表只能顯示英文表名；一次補齊（防漏測試守門：掛 trigger 的表
  // 都要有中文名）。
  birthday_gifts: "生日禮金",
  bonus_runs: "獎金批次",
  bonus_run_items: "獎金批次明細",
  bonus_run_billing_items: "獎金批次每期分潤帶入（摘要，不含金額）",
  calendar_import_drafts: "國定假日匯入草稿",
  candidates: "招募候選人",
  company_pages: "公司規章／福利頁",
  disbursement_approval_steps: "匯款簽核關卡",
  duty_rosters: "值日／總機排班",
  duty_swap_requests: "值日／總機換班申請",
  employee_certifications: "員工證照",
  employee_educations: "員工學歷",
  employee_job_history: "員工職務歷程",
  employee_profile_change_requests: "員工個資變更申請",
  employee_work_history: "員工工作經歷",
  expense_claim_attachments: "費用申請附件",
  festival_bonuses: "三節獎金",
  payroll_payments: "發薪紀錄",
  income_tax_dependents: "所得稅扶養親屬",
  interviews: "招募面試",
  knowledge_documents: "文件庫文件",
  late_reports: "遲到說明",
  line_bind_codes: "LINE 綁定碼",
  line_file_backups: "LINE 收檔備份",
  nhi_dependents: "健保眷屬",
  offers: "招募錄用",
  overtime_settlements: "加班結算",
  project_billing_bonus_caps: "專案獎金上限（摘要，不含比例）",
  project_billing_bonus_dates: "每期款發獎金日（摘要）",
  project_statuses: "專案看板欄位",
  punch_notice_acks: "打卡宣導確認",
  punch_reminder_log: "未打卡提醒紀錄",
  salary_raises: "調薪",
  special_leave_days: "特殊假日",
  attendance_sheet_snapshots: "出勤月表快照",
  vendor_bank_change_requests: "廠商收款帳號變更申請",
  vehicles: "公務車",
  vehicle_bookings: "公務車預約",
  vehicle_maintenance_logs: "公務車保養紀錄",
  vehicle_reminder_log: "公務車提醒紀錄",
  vehicle_settings: "公務車設定",
  vehicle_trip_costs: "公務車行程費用",
  vehicle_trip_photos: "公務車行程照片",
  vehicle_trips: "公務車行程",
  work_logs: "工作日誌",
  work_plans: "每週計畫",
  worklog_interviews: "工作日誌面談",
  // 應用層摘要稽核（表本身不掛整列 trigger，見 sql/0205 檔頭豁免清單）
  law_watch_changes: "法規更新處理",
  mcp_calls: "AI 連接（MCP）寫入呼叫",
  mcp_grants: "AI 連接授權／金鑰",
  mcp_pending_actions: "AI 連接待確認操作",
}

/** 欄位名 → 中文。跨表共用同名欄位就給通用的字（如 method → 方式）。 */
export const AUDIT_FIELD_LABELS: Record<string, string> = {
  name: "名稱／姓名",
  title: "標題",
  body: "內容",
  code: "代碼",
  status: "狀態",
  role: "角色",
  dept_id: "部門",
  emp_no: "員工編號",
  employment_type: "僱用類型",
  hire_date: "到職日",
  terminated_at: "離職日",
  user_id: "登入帳號",
  must_change_password: "首次登入須改密碼",
  employee_id: "員工",
  manager_emp_id: "主管",
  manager_emp_ids: "主管（依簽核順序）",
  parent_id: "上層",
  email: "Email",
  phone: "電話",
  address: "地址",
  birth_date: "生日",
  national_id: "身分證字號",
  method: "方式",
  base_salary: "底薪",
  daily_wage: "日薪",
  hourly_wage: "時薪",
  allowances: "津貼",
  labor_insured_salary: "勞保投保薪資",
  labor_premium_override: "勞保自付額（手填）",
  health_premium_override: "健保自付額（手填）",
  premium_override_reason: "手填原因",
  company_paid_ticket: "公司代刷車票",
  handler_name: "承辦簽收人",
  handler_signed_at: "承辦簽收時間",
  invoice_status: "發票狀態",
  deposit_status: "入帳狀態",
  health_insured_salary: "健保投保薪資",
  pension_voluntary_rate: "勞退自提比例",
  pension_wage: "勞退月提繳工資",
  pension_new_system: "適用勞退新制",
  agreed_hours_per_week: "約定每週時數",
  agreed_days_per_week: "約定每週天數",
  changed_by_emp_id: "調整人",
  effective_from: "生效日",
  period: "期別",
  gross: "應發",
  net: "實發",
  deductions: "扣款",
  items: "明細",
  finalized_at: "定稿時間",
  config: "規則內容",
  version: "版本",
  active: "啟用",
  scope: "適用範圍",
  kind: "類型",
  type: "類型",
  leave_type_id: "假別",
  start_at: "開始時間",
  end_at: "結束時間",
  hours: "時數",
  reason: "事由",
  agent_name: "代理人",
  payout: "折現",
  remark: "備註",
  note: "備註",
  notes: "備註",
  description: "說明",
  current_step: "目前關卡",
  step_order: "關卡順序",
  decision: "決定",
  comment: "意見",
  approver_emp_id: "簽核者",
  acted_by_emp_id: "實際簽核者",
  acted_at: "簽核時間",
  approver_emp_ids: "簽核名單",
  candidate_emp_ids: "候選簽核人",
  step_kind: "關卡來源",
  applies_to: "適用",
  mode: "模式",
  punch_at: "打卡時間",
  source: "來源",
  lat: "緯度",
  lng: "經度",
  device_id: "裝置",
  work_date: "日期",
  late_minutes: "遲到分鐘",
  early_leave_minutes: "早退分鐘",
  overtime_minutes: "加班分鐘",
  absent: "缺勤",
  paid: "給薪",
  granted: "給假時數",
  used: "已用時數",
  balance: "餘額",
  amount: "金額",
  total: "總額",
  currency: "幣別",
  counterparty: "對方",
  signed_on: "簽約日",
  copies: "份數",
  our_role: "我方角色",
  doc_type: "文件類型",
  stamp_duty_required: "應貼印花",
  stamp_duty_rate: "印花稅率",
  stamp_duty_amount: "印花稅額",
  stamp_duty_paid_on: "貼花日",
  stamp_duty_note: "印花稅備註",
  project_id: "專案",
  client_id: "客戶",
  company_id: "公司主體",
  vendor_id: "廠商",
  contract_id: "合約",
  payee_kind: "收款方類型",
  payee_name: "收款方",
  disbursement_no: "匯款單號",
  paid_on: "匯款日",
  due_on: "到期日",
  invoice_no: "發票號碼",
  invoice_kind: "發票／收據",
  bank_code: "銀行代碼",
  bank_account: "銀行帳號",
  opened_on: "開案日",
  closed_on: "結案日",
  deleted_at: "刪除時間",
  deleted_reason: "刪除理由",
  share_pct: "分潤比例",
  share_amount: "分潤金額",
  lead_emp_id: "專案負責人",
  audience: "對象",
  published_at: "發布時間",
  current_version_id: "目前版本",
  is_default: "預設",
  is_active: "啟用",
  features: "功能設定",
  branding: "品牌設定",
  timezone: "時區",
  tax_id: "統一編號",
  unit_price: "單價",
  quantity: "數量",
  category_id: "類別",
  list_key: "清單",
  label: "顯示名稱",
  sort_order: "排序",
  settled_at: "結算時間",
  sheet_locked: "月表已鎖",
  // 發薪鎖定（period_closes；2026-10-11）
  closed_at: "結算時間",
  closed_by_emp_id: "結算者",
  reopened_at: "重新開放時間",
  reopened_by_emp_id: "重新開放者",
  reopen_reason: "重新開放理由",
  sheet_count: "月表張數",
  locked_count: "已鎖定張數",
  lockedNow: "本次鎖定月表張數",
  unlockedSheets: "解鎖月表張數",
  revertedPayslips: "回復草稿的薪資單張數",
  payroll: "薪資設定（可重新開放月結的人）",
  // 特權帳號邊界（2026-10-11）：換老闆的稽核 payload 是 { approval: { fallbackApproverEmpId } }
  approval: "簽核設定（老闆）",
  // 薪資加減項（payroll_adjustments；2026-10-11）
  taxable: "課稅（併入薪資所得）",
  related_period: "更正月份",
  bonus_run_id: "季獎金批次來源",
  payroll_period: "寫入薪資月份",
  payroll_rows: "寫入薪資列數",
  // 員工固定津貼（employee_fixed_allowances；2026-11-08）
  insurable: "計入投保薪資",
  tax_type: "課稅方式",
  effective_to: "生效迄日",
  created_by_emp_id: "建立者",
  created_at: "建立時間",
  updated_at: "更新時間",
  // 調薪／投保調整歷程（2026-11-10）
  prev_salary: "原本薪",
  effective_on: "生效日",
  prev_labor_insured_salary: "原勞保投保薪資",
  prev_health_insured_salary: "原健保投保薪資",
  prev_pension_wage: "原勞退月提繳工資",
  // 專案申請單版本（2026-11-10）
  version_no: "版號",
  amount_before: "原合約金額（未稅）",
  amount_after: "新合約金額（未稅）",
  superseded_at: "被取代時間",
  // 摘要稽核（分潤／MCP／法規；2026-12-27）
  people: "人數",
  items_count: "明細列數",
  has_cap: "有設獎金上限",
  has_bonus_paid_on: "有設發獎金日",
  has_bonus_amount: "有設本期獎金",
  has_formula_note: "有設計算說明",
  client_name: "AI 用戶端",
  grant_id: "授權／金鑰",
  tool: "工具",
  path: "端點路徑",
  confirmed: "確認方式",
  pending_action_id: "待確認操作",
  summary: "摘要",
  revoked: "已撤銷",
  run_id: "獎金批次",
  billing_id: "請款期別",
  source_id: "法規來源",
  resolved_by_emp_id: "處理者",
  resolve_note: "處理備註",
}

export function tableLabel(table: string): string {
  return AUDIT_TABLE_LABELS[table] ?? table
}

export function fieldLabel(field: string): string {
  return AUDIT_FIELD_LABELS[field] ?? field
}

type Row = Record<string, unknown> | null | undefined

/**
 * 顯示遮罩的敏感欄位（2026-12-27 稽核盤點）：audit_logs 整列存證據不變，
 * 但稽核頁／抽屜回傳 diff 時，身分證與銀行帳號只留末 4 碼——看得出「有改、
 * 改成哪個帳戶的尾碼」，不把完整號碼再散佈一份。薪資欄位不遮：稽核頁只有
 * HR／platform_admin 看得到，薪資作業本來就是 HR 權限，「誰把誰的薪水從
 * 多少改成多少」正是稽核要回答的問題；利潤類金額則走既有慣例（摘要稽核
 * 不含金額，見 sql/0081）。巢狀 jsonb（features／snapshot 等）裡的同名鍵
 * 一併遮罩。
 */
const SENSITIVE_KEYS = new Set([
  "national_id",
  "bank_account",
  "bank_account_number",
  "payee_bank_account",
  "payee_bank_account_number",
  "paying_bank_account",
  "token_hash",
  "client_secret_hash",
  "code_hash",
  "args_hash",
  "password",
  "password_hash",
])

function maskSensitiveValue(v: unknown): unknown {
  if (typeof v !== "string" || v === "") return v
  const tail = v.slice(-4)
  return v.length > 4 ? `••••${tail}` : "••••"
}

/** 依鍵名遮罩敏感值（遞迴進巢狀物件／陣列）；非敏感原樣回傳。 */
export function maskAuditValue(field: string, v: unknown): unknown {
  if (SENSITIVE_KEYS.has(field)) return maskSensitiveValue(v)
  if (Array.isArray(v)) return v.map((item) => maskAuditValue("", item))
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = maskAuditValue(k, val)
    return out
  }
  return v
}

/** 永遠不列進 diff 的欄位（自動維護、無稽核價值）。 */
const SKIP_ALWAYS = new Set(["updated_at"])
/** INSERT／DELETE 列欄位時再多略過的（列 id／租戶／建立時間只是雜訊，時間另有 at）。 */
const SKIP_IN_LISTING = new Set(["id", "tenant_id", "created_at"])
const LISTING_MAX = 20

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || v === ""
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (isEmpty(a) && isEmpty(b)) return true
  return JSON.stringify(a) === JSON.stringify(b)
}

function asRow(v: unknown): Row {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/**
 * old_row / new_row → 變動欄位清單。
 * UPDATE：兩邊值不同的欄位（排除 updated_at）。
 * INSERT：new_row 非空欄位前 20 個；DELETE：old_row 非空欄位前 20 個。
 * 應用層 writeAuditLog 的列（new_row 是語意 payload、old_row 多半 null）也適用：
 * UPDATE 且無 old_row 時就把 new_row 全列出來，before 皆 null。
 */
export function computeAuditDiff(action: string, oldRow: unknown, newRow: unknown): AuditDiffEntry[] {
  const o = asRow(oldRow)
  const n = asRow(newRow)
  if (action === "UPDATE") {
    const keys = new Set<string>([...Object.keys(o ?? {}), ...Object.keys(n ?? {})])
    const out: AuditDiffEntry[] = []
    for (const k of [...keys].sort()) {
      if (SKIP_ALWAYS.has(k)) continue
      const before = o?.[k]
      const after = n?.[k]
      if (same(before, after)) continue
      out.push({
        field: k,
        label: fieldLabel(k),
        before: maskAuditValue(k, before ?? null),
        after: maskAuditValue(k, after ?? null),
      })
    }
    return out
  }
  const src = action === "INSERT" ? n : o
  return Object.entries(src ?? {})
    .filter(([k, v]) => !SKIP_ALWAYS.has(k) && !SKIP_IN_LISTING.has(k) && !isEmpty(v))
    .slice(0, LISTING_MAX)
    .map(([k, v]) =>
      action === "INSERT"
        ? { field: k, label: fieldLabel(k), before: null, after: maskAuditValue(k, v) }
        : { field: k, label: fieldLabel(k), before: maskAuditValue(k, v), after: null },
    )
}

/** 獎金趴數欄位（I-1，2026-12-27）：只有老闆＋算獎金的人看得到，其他 HR 在稽核頁只看得到「有改」。 */
const SHARE_PCT_KEYS = new Set([
  "share_pct",
  "share_pct_by_role",
  "default_share_pct_by_role",
  "sharePct",
  "sharePctByRole",
  "defaultSharePctByRole",
  "unallocatedPct",
])
export const SHARE_PCT_HIDDEN = "（獎金趴數僅老闆與算獎金的人可見）"

function hideShareValue(field: string, v: unknown): unknown {
  if (isEmpty(v)) return v
  if (SHARE_PCT_KEYS.has(field)) return SHARE_PCT_HIDDEN
  if (Array.isArray(v)) return v.map((item) => hideShareValue("", item))
  if (typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, hideShareValue(k, x)]))
  return v
}

/** 稽核 diff 給看不到趴數的人：趴數換成說明文字（欄位仍列出，看得出有改）；分潤調整表的新舊值依 field 判斷。 */
export function hideSharePctInDiff(table: string, diff: AuditDiffEntry[], oldRow: unknown, newRow: unknown): AuditDiffEntry[] {
  const adjusted = String((asRow(newRow) ?? asRow(oldRow))?.field ?? "")
  const valueIsPct = table === "project_share_adjustments" && SHARE_PCT_ADJUSTMENT_FIELDS.has(adjusted)
  return diff.map((d) => {
    const key = valueIsPct && (d.field === "old_value" || d.field === "new_value") ? "share_pct" : d.field
    return { ...d, before: hideShareValue(key, d.before), after: hideShareValue(key, d.after) }
  })
}

/** 給列表用的「這筆是誰」：姓名／標題／單號／代碼擇一。 */
export function recordLabelOf(oldRow: unknown, newRow: unknown): string | null {
  const row = asRow(newRow) ?? asRow(oldRow)
  if (!row) return null
  for (const k of ["name", "title", "disbursement_no", "code", "emp_no", "period", "payee_name"]) {
    const v = row[k]
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 40)
  }
  return null
}

const ACTION_VERB: Record<string, string> = { INSERT: "新增", UPDATE: "更新", DELETE: "刪除" }

/** 一句人話：「更新員工「王小明」：姓名、部門」／「新增匯款單「D-2026-001」」。 */
export function summarizeAudit(
  action: string,
  table: string,
  diff: AuditDiffEntry[],
  recordLabel: string | null,
): string {
  const verb = ACTION_VERB[action] ?? action
  const who = recordLabel ? `「${recordLabel}」` : ""
  const head = `${verb}${tableLabel(table)}${who}`
  if (action !== "UPDATE" || diff.length === 0) return head
  const names = diff.map((d) => d.label)
  const shown = names.slice(0, 4).join("、")
  return names.length > 4 ? `${head}：${shown} 等 ${names.length} 個欄位` : `${head}：${shown}`
}
