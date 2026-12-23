/**
 * 同一位員工的請假單一次只核准一張（2026-12-24；leave_approval_locks，migration 0150）。
 *
 * 事假 14 日的主管同意、超額拆段都要「看完其他已核准的單才決定」；兩張同時核准會各自以為沒超過，或重複拆。
 * 鎖是一列資料（tenant_id, employee_id 主鍵）：寫得進去＝拿到，核准完刪掉；程序中斷留下的列過期後可接手。
 * 表還沒套用 → 不上鎖直接執行（寫入後另有重查，見 routes/requests.ts），記一次 warn。
 */
import { randomUUID } from "node:crypto"
import { logger } from "../lib/logger.js"
import { isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"

const TABLE = "leave_approval_locks"
const TTL_MS = 60_000
const WAIT_MS = 15_000

export class LeaveLockBusyError extends Error {
  constructor() {
    super("leave approval lock busy")
  }
}

/** true＝拿到；false＝別人持有；null＝表不存在。 */
async function tryAcquire(tenantId: string, employeeId: string, token: string): Promise<boolean | null> {
  const expires_at = new Date(Date.now() + TTL_MS).toISOString()
  const { error } = await supabaseAdmin.from(TABLE).insert({ tenant_id: tenantId, employee_id: employeeId, token, expires_at })
  if (!error) return true
  if (isMissingTableError(error)) {
    warnSchemaGapOnce(TABLE, error)
    return null
  }
  if (error.code !== "23505") throw new Error(`leave approval lock: ${error.message}`)
  const { data, error: stealErr } = await supabaseAdmin
    .from(TABLE)
    .update({ token, expires_at })
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .lt("expires_at", new Date().toISOString())
    .select("token")
  if (stealErr) throw new Error(`leave approval lock (expired): ${stealErr.message}`)
  return (data ?? []).length > 0
}

export async function withEmployeeLeaveLock<T>(tenantId: string, employeeId: string, fn: () => Promise<T>): Promise<T> {
  const token = randomUUID()
  const deadline = Date.now() + WAIT_MS
  let held: boolean | null
  while ((held = await tryAcquire(tenantId, employeeId, token)) === false) {
    if (Date.now() >= deadline) throw new LeaveLockBusyError()
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 80))
  }
  try {
    return await fn()
  } finally {
    if (held) {
      const { error } = await supabaseAdmin.from(TABLE).delete().eq("tenant_id", tenantId).eq("employee_id", employeeId).eq("token", token)
      if (error) logger.warn({ err: error, tenantId, employeeId }, "leave approval lock release failed — 到期後自動可用")
    }
  }
}
