import { chunk } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"

/** 同時更新幾張草稿。 */
const UPDATE_CONCURRENCY = 10

/**
 * 薪資執行寫草稿（2026-12-28）：**不可把已定案的薪資單蓋回草稿**。
 * 以前是「先讀哪些已定案、最後整批 upsert」，中間有人定案就會被蓋掉。改成兩步，條件都在寫入的那一句裡，不靠先前讀到的狀態：
 *   1. 沒有薪資單的人：INSERT … ON CONFLICT DO NOTHING（回傳真的新增的列）。
 *   2. 已經有薪資單的人：UPDATE … WHERE status <> 'finalized'。定案與更新同時發生時，資料庫會等對方寫完再重新比對條件。
 * 更新到 0 列＝剛被定案 → 回在 blockedEmployeeIds，由呼叫端列給 HR。sql/0231 的 trigger 是資料庫層的另一道防線。
 */
export async function writeDraftPayslips(
  tenantId: string,
  period: string,
  rows: Array<Record<string, unknown>>,
): Promise<{ blockedEmployeeIds: string[] }> {
  const inserted = new Set<string>()
  for (const part of chunk(rows, 200)) {
    const { data, error } = await supabaseAdmin
      .from("payslips")
      .upsert(part, { onConflict: "tenant_id,employee_id,period", ignoreDuplicates: true })
      .select("employee_id")
    if (error) throw new Error(`POST /payroll/run (insert): ${error.message}`)
    for (const r of (data ?? []) as Array<{ employee_id: string }>) inserted.add(r.employee_id)
  }
  const blockedEmployeeIds: string[] = []
  for (const part of chunk(rows.filter((r) => !inserted.has(String(r.employee_id))), UPDATE_CONCURRENCY)) {
    const results = await Promise.all(
      part.map((row) =>
        supabaseAdmin
          .from("payslips")
          .update(row)
          .eq("tenant_id", tenantId)
          .eq("employee_id", String(row.employee_id))
          .eq("period", period)
          .neq("status", "finalized")
          .select("id"),
      ),
    )
    results.forEach(({ data, error }, i) => {
      if (error) throw new Error(`POST /payroll/run (update): ${error.message}`)
      if ((data ?? []).length === 0) blockedEmployeeIds.push(String(part[i]!.employee_id))
    })
  }
  return { blockedEmployeeIds }
}
