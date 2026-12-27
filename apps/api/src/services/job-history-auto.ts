/**
 * 職務經歷（employee_job_history）的自動紀錄（2026-12-27）：
 *   • 建立員工 → 一筆「新進」（生效日＝到職日；沒填到職日不寫，避免記成錯的日期）
 *   • 後台改員工「單位」→ 一筆「調部門」（生效日預設今天）
 * 只是紀錄，員工資料已經存好：這裡**永不 throw**，失敗回 "failed" 由呼叫端提示人工補一筆。不補舊資料。
 */
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"

export const HIRE_ACTION = "新進"
export const TRANSFER_ACTION = "調部門"

/** recorded＝寫了一筆；exists＝已經有同一筆（不重複寫）；skipped＝沒有到職日，不寫；failed＝沒寫成。 */
export type JobHistoryOutcome = "recorded" | "exists" | "skipped" | "failed"

/** 先在經歷手動加「調部門」、再回頭改單位：這段時間內加的、生效日又相近，才視為同一次異動，不再自動多寫一筆。 */
const DAY_MS = 24 * 60 * 60 * 1000
const MANUAL_ENTRY_WINDOW_MS = 7 * DAY_MS
const NEAR_EFFECTIVE_DAYS = 31

const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY_MS

async function deptNameOf(tenantId: string, deptId: string | null): Promise<string | null> {
  if (!deptId) return null
  const { data, error } = await supabaseAdmin
    .from("departments")
    .select("name")
    .eq("tenant_id", tenantId)
    .eq("id", deptId)
    .maybeSingle()
  if (error) throw new Error(`departments: ${error.message}`)
  return (data?.name as string | undefined) ?? null
}

async function insertEntry(tenantId: string, employeeId: string, action: string, effectiveDate: string, deptId: string | null) {
  const { error } = await supabaseAdmin.from("employee_job_history").insert({
    tenant_id: tenantId,
    employee_id: employeeId,
    effective_date: effectiveDate,
    action,
    dept_id: deptId,
    dept_name: await deptNameOf(tenantId, deptId),
    grade: null,
    title: null,
  })
  if (error) throw new Error(`employee_job_history insert: ${error.message}`)
}

/** 新員工建立後記一筆「新進」；已經有「新進」就不再寫。 */
export async function recordHire(
  tenantId: string,
  employeeId: string,
  hire: { hireDate: string | null | undefined; deptId: string | null | undefined },
): Promise<JobHistoryOutcome> {
  if (!hire.hireDate) return "skipped"
  try {
    const { data, error } = await supabaseAdmin
      .from("employee_job_history")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("employee_id", employeeId)
      .eq("action", HIRE_ACTION)
      .limit(1)
    if (error) throw new Error(`employee_job_history: ${error.message}`)
    if ((data ?? []).length > 0) return "exists"
    await insertEntry(tenantId, employeeId, HIRE_ACTION, hire.hireDate, hire.deptId ?? null)
    return "recorded"
  } catch (err) {
    logger.warn({ err, tenantId, employeeId }, "job history: 新進紀錄寫入失敗（員工已建立）")
    return "failed"
  }
}

/** 單位已經改好後記一筆「調部門」。呼叫端先確認單位真的有變。 */
export async function recordDeptChange(
  tenantId: string,
  employeeId: string,
  change: { deptId: string | null; effectiveDate: string },
  now: Date = new Date(),
): Promise<JobHistoryOutcome> {
  try {
    const { data, error } = await supabaseAdmin
      .from("employee_job_history")
      .select("dept_id, effective_date, created_at")
      .eq("tenant_id", tenantId)
      .eq("employee_id", employeeId)
      .eq("action", TRANSFER_ACTION)
      .order("created_at", { ascending: false })
      .limit(1)
    if (error) throw new Error(`employee_job_history: ${error.message}`)
    const last = (data ?? [])[0] as { dept_id: string | null; effective_date: string; created_at: string } | undefined
    if (last && (last.dept_id ?? null) === change.deptId) {
      const apart = daysApart(String(last.effective_date).slice(0, 10), change.effectiveDate)
      const recent = now.getTime() - new Date(last.created_at).getTime() < MANUAL_ENTRY_WINDOW_MS
      if (apart === 0 || (recent && apart <= NEAR_EFFECTIVE_DAYS)) return "exists"
    }
    await insertEntry(tenantId, employeeId, TRANSFER_ACTION, change.effectiveDate, change.deptId)
    return "recorded"
  } catch (err) {
    logger.warn({ err, tenantId, employeeId }, "job history: 調部門紀錄寫入失敗（單位已儲存）")
    return "failed"
  }
}
