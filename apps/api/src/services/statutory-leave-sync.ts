/**
 * 法定假別自動建立（2026-12-24）。讀假別清單、跑薪資時呼叫 ensureStatutoryLeaveTypes：
 * 把 asOf 當天已生效、但租戶還沒有的法定假別補進 leave_types。
 *   • 只新增：既有同 code／同名／HR 已指定的假別一律不改、不重複建立，停用的也不會建回來（規則見 statutory-leave-presets.ts）。
 *   • 冪等：upsert(onConflict tenant_id,code, ignoreDuplicates)；多個請求同時觸發只會有一份。
 *   • 不動任何既有假單、餘額。
 *   • 失敗只記 warn（讀假別、跑薪資照常），下次再補。
 * 同一個程序內每個租戶每天只檢查一次；HR 刪除假別時由呼叫端 forgetStatutorySync 清掉記錄。
 */
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { localDateKey } from "../lib/tz.js"
import { leaveTypeColsWithKind, leaveTypesHaveStatutoryKind } from "./menstrual-leave.js"
import { presetRowsToInsert, type ExistingLeaveTypeLike } from "./statutory-leave-presets.js"

const checkedOn = new Map<string, string>()

export function forgetStatutorySync(tenantId: string): void {
  checkedOn.delete(tenantId)
}

export async function tenantToday(tenantId: string): Promise<string> {
  return localDateKey(new Date().toISOString(), await getTenantTimezone(tenantId))
}

/** 補齊缺的法定假別；回這次新增的筆數。asOf 省略＝今天（租戶時區）。 */
export async function ensureStatutoryLeaveTypes(tenantId: string, asOf?: string): Promise<number> {
  try {
    const day = asOf ?? (await tenantToday(tenantId))
    if (checkedOn.get(tenantId) === day) return 0
    const { data, error } = await supabaseAdmin.from("leave_types").select(await leaveTypeColsWithKind("id, code, name, paid, deduct_rate")).eq("tenant_id", tenantId)
    if (error) throw new Error(error.message)
    const rows = presetRowsToInsert(tenantId, (data ?? []) as unknown as ExistingLeaveTypeLike[], day, await leaveTypesHaveStatutoryKind())
    let created = 0
    if (rows.length > 0) {
      const { data: inserted, error: insErr } = await supabaseAdmin
        .from("leave_types")
        .upsert(rows, { onConflict: "tenant_id,code", ignoreDuplicates: true })
        .select("id")
      if (insErr) throw new Error(insErr.message)
      created = (inserted ?? []).length
      logger.info({ tenantId, asOf: day, created }, "statutory leave types created")
    }
    checkedOn.set(tenantId, day)
    return created
  } catch (err) {
    logger.warn({ err, tenantId }, "ensureStatutoryLeaveTypes failed — 法定假別未補齊，下次讀取時再試")
    return 0
  }
}
