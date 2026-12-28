import { logger } from "./logger.js"
import { mapLimit } from "./map-limit.js"

/**
 * Schema-compatibility helpers for the P0 attendance columns/tables added by
 * packages/db migration 0038 (`tenants.timezone`, `tenant_calendar_days`,
 * `leave_types.deduct_rate`, `punch_records.request_id`,
 * `attendance_days.leave_minutes / leave_breakdown / outing_minutes /
 * early_leave_minutes`).
 *
 * Deploy order in this repo is "migration first, then code" (see memory:
 * PostgREST 500s when code selects a column the live DB lacks). Because the
 * API can ship before an operator applies 0038, every P0 read/write is
 * written to *degrade* when the column/table is missing — fall back to the
 * pre-P0 behaviour, log once, and carry on — instead of failing the whole
 * settlement / approval. Once 0038 is applied the fallbacks are never taken.
 *
 * PostgREST error codes:
 *   42703   Postgres "column does not exist" (select / filter on a column)
 *   PGRST204 "Could not find the '<col>' column of '<table>' in the schema
 *            cache" (insert / upsert payload has an unknown column)
 *   PGRST205 "Could not find the table" (whole table missing)
 *   42P01   Postgres "relation does not exist"
 */

export interface PgErrorLike {
  code?: string | null
  message?: string | null
}

export function isMissingColumnError(err: PgErrorLike | null | undefined): boolean {
  if (!err) return false
  return err.code === "42703" || err.code === "PGRST204"
}

export function isMissingTableError(err: PgErrorLike | null | undefined): boolean {
  if (!err) return false
  return err.code === "PGRST205" || err.code === "42P01"
}

const warned = new Set<string>()

/** Log a schema-gap warning once per process per feature key. */
export function warnSchemaGapOnce(key: string, err: PgErrorLike | null | undefined): void {
  if (warned.has(key)) return
  warned.add(key)
  logger.warn(
    { key, code: err?.code ?? null, message: err?.message ?? null },
    "schema not applied yet (packages/db migration 0038 / 0049) — degrading to pre-migration behaviour",
  )
}

/* ── 欄位探測（多級簽核 migration 0049）──────────────────────────────
 * 上面的 try/fallback 寫法每個查詢點都要寫兩份 query；多級簽核有十幾個讀寫點
 * （departments.manager_emp_ids、approval_steps.candidate_emp_ids／step_kind），
 * 改成「探測一次、之後分支」：第一次呼叫打一次 `select <cols> limit 1`，
 * 「有」永久快取；「沒有」只快取 60 秒——遷移套完不必重啟 API 就會自動切到
 * 新行為。探測本身出錯（非 42703／PGRST204，例如連線失敗）這一次視為「有」但不快取，
 * 讓後面真正的查詢把原始錯誤丟出來，不要在這裡吞掉；下次呼叫重新探測。
 */

const NEGATIVE_TTL_MS = 60_000
/**
 * 延遲載入 lib/supabase（見下方探測）：共用同一個 import promise。2026-12-16 讀取並行化後，幾個探測會在同一刻發出；
 * vitest 的 vi.mock 在「同一個被 mock 的模組被並行動態 import」時會載到真模組（測試才有的問題），共用一個 promise 就不會。
 * 正式環境 ES module 本來就只載入一次，行為不變；載入失敗不快取，下次重試。
 */
let supabaseModule: Promise<typeof import("./supabase.js")> | null = null
const loadSupabaseModule = () =>
  (supabaseModule ??= import("./supabase.js").catch((err: unknown) => {
    supabaseModule = null
    throw err
  }))
const probeCache = new Map<string, { exists: boolean; at: number }>()
const probeInflight = new Map<string, Promise<boolean>>()

/**
 * 某表是否已有這些欄位（逗號分隔，一次探測）。呼叫端用它決定 select／insert
 * 要不要帶新欄位、filter 要用 `.or(...cs.{})` 還是退回 `.eq()`。
 */
export async function columnsExist(table: string, columns: string): Promise<boolean> {
  const key = `${table}.${columns}`
  const cached = probeCache.get(key)
  if (cached && (cached.exists || Date.now() - cached.at < NEGATIVE_TTL_MS)) return cached.exists
  let inflight = probeInflight.get(key)
  if (!inflight) {
    inflight = (async () => {
      // 延遲載入：schema-compat 是 lib 底層，避免與 lib/supabase 形成載入環。
      const { supabaseAdmin } = await loadSupabaseModule()
      const { error } = await supabaseAdmin.from(table).select(columns).limit(1)
      const exists = !error || !isMissingColumnError(error)
      if (!exists) warnSchemaGapOnce(key, error)
      // 只快取明確結果（查得到／明確缺欄位）；連線失敗等不確定的不快取，下次重新探測。
      if (!error || !exists) probeCache.set(key, { exists, at: Date.now() })
      return exists
    })().finally(() => probeInflight.delete(key))
    probeInflight.set(key, inflight)
  }
  return inflight
}

/**
 * 冷啟動預熱（入口檔 api/index.js、src/index.ts 啟動時呼叫一次，不等它）：常用欄位照資料表合併，一張表只查一次。
 * 查得到＝這張表列出的欄位都有，全部記成「有」（永久）；缺任何一欄或查詢失敗＝不下結論，交給 columnsExist 逐項探測，
 * 所以「沒有」仍只快取 60 秒，套完遷移會自動生效。預熱進行中有請求來問同一組欄位時，等同一次查詢。
 */
export async function warmColumnProbes(probes: Record<string, readonly string[]> = WARM_PROBES): Promise<void> {
  await mapLimit(Object.entries(probes), 5, async ([table, all]) => {
    const pending = all.filter((columns) => !probeCache.has(`${table}.${columns}`) && !probeInflight.has(`${table}.${columns}`))
    if (pending.length === 0) return
    const together = (async () => {
      const { supabaseAdmin } = await loadSupabaseModule()
      const { error } = await supabaseAdmin.from(table).select([...new Set(pending.flatMap((c) => c.split(", ")))].join(", ")).limit(1)
      return !error
    })().catch(() => false)
    await Promise.all(
      pending.map((columns) => {
        const key = `${table}.${columns}`
        const settled = together.then(async (ok) => {
          if (probeInflight.get(key) === settled) probeInflight.delete(key)
          if (!ok) return columnsExist(table, columns)
          probeCache.set(key, { exists: true, at: Date.now() })
          return true
        })
        probeInflight.set(key, settled)
        // 預熱失敗不影響任何人：有在等的請求自己會收到錯誤，沒有的話下次重新探測。
        return settled.catch(() => false)
      }),
    )
  })
}

/** 登入、打卡、申請、簽核、月表、薪資這些常走的路會問到的欄位；寫法要和呼叫端的 columnsExist 參數完全相同才接得上。 */
export const WARM_PROBES: Record<string, readonly string[]> = {
  approval_steps: ["candidate_emp_ids, step_kind"],
  attendance_days: ["dinner_taken"],
  departments: ["manager_emp_ids"],
  disbursements: ["current_step, approval_round, submitted_at, submitted_by_emp_id, approved_at", "payee_bank_account_number, payee_account_holder", "vendor_bank_account_id, vendor_bank_account_label", "edited_by_emp_ids"],
  employees: ["company_id", "default_shift_id, features"],
  leave_balances: ["period_start, period_end, source, note"],
  leave_requests: ["menstrual_sick_merge", "statutory_split, statutory_event_date", "company_paid_ticket"],
  leave_types: ["statutory_kind", "disabled_at"],
  payslips: ["sent_at", "sent_at, sent_to"],
  projects: ["share_pct_by_role", "guild_repayment_note", "board_status_id"],
  punch_records: ["wfh", "dinner_taken", "ip_address", "client_request_id"],
  vendors: ["sort_order", "contacts", "bank_verified_at"],
}

/** 測試用：清掉探測快取（例如同一程序內先後模擬「未套」與「已套」）。 */
export function resetColumnProbeCache(): void {
  probeCache.clear()
}

/** departments.manager_emp_ids（migration 0049）是否已在。 */
export function departmentsHaveManagerList(): Promise<boolean> {
  return columnsExist("departments", "manager_emp_ids")
}

/** approval_steps.candidate_emp_ids ＋ step_kind（migration 0049）是否已在。 */
export function approvalStepsHaveCandidates(): Promise<boolean> {
  return columnsExist("approval_steps", "candidate_emp_ids, step_kind")
}

/** punch_records.wfh（migration 0068，在家上班打卡）是否已在。 */
export function punchRecordsHaveWfh(): Promise<boolean> {
  return columnsExist("punch_records", "wfh")
}

/** employees.company_id（migration 0072，員工所屬公司）是否已在。 */
export function employeesHaveCompany(): Promise<boolean> {
  return columnsExist("employees", "company_id")
}

/** project_documents 軟刪除欄位（migration 0217）是否已在。 */
export function projectDocumentsHaveSoftDelete(): Promise<boolean> {
  return columnsExist("project_documents", "deleted_at, retain_until")
}

/** bonus_runs 送審／核准欄位（migration 0073，獎金批次核准）是否已在。 */
export function bonusRunsHaveApproval(): Promise<boolean> {
  return columnsExist("bonus_runs", "submitted_at, approved_fingerprint, return_reason")
}

/**
 * 某些資料表是否都已建立（2026-12-07 工作日誌 migration 0123 起）。與 columnsExist 同一份快取規則：
 * 「有」永久快取、「沒有」快取 60 秒；表不存在（PGRST205／42P01）或欄位不存在都算「沒有」，
 * 其他錯誤（連線失敗）視為「有」，讓後面真正的查詢把原始錯誤丟出來。
 */
export async function tablesExist(...tables: string[]): Promise<boolean> {
  for (const table of tables) {
    const key = `table:${table}`
    const cached = probeCache.get(key)
    if (cached && (cached.exists || Date.now() - cached.at < NEGATIVE_TTL_MS)) {
      if (!cached.exists) return false
      continue
    }
    let inflight = probeInflight.get(key)
    if (!inflight) {
      inflight = (async () => {
        const { supabaseAdmin } = await loadSupabaseModule()
        const { error } = await supabaseAdmin.from(table).select("id").limit(1)
        const exists = !error || (!isMissingTableError(error) && !isMissingColumnError(error))
        if (!exists) warnSchemaGapOnce(key, error)
        if (!error || !exists) probeCache.set(key, { exists, at: Date.now() })
        return exists
      })().finally(() => probeInflight.delete(key))
      probeInflight.set(key, inflight)
    }
    if (!(await inflight)) return false
  }
  return true
}

/** 工作日誌三張表（migration 0123 ＝ sql/0113）是否都已建立。 */
export function worklogTablesExist(): Promise<boolean> {
  return tablesExist("work_logs", "work_plans", "worklog_interviews")
}
