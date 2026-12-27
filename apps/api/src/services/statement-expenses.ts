import { supabaseAdmin } from "../lib/supabase.js"
import type { StatementExpense } from "../lib/statements/types.js"
import { paysViaMonthlyPayroll } from "./payroll-claims.js"

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * 該月隨薪資給付的報銷（與薪資作業同一個判準：沒綁預支、實報實銷——定額補貼進應發不算支出）。
 * 2026-11-10 業主：已送出（submitted）但 HR 尚未月結核銷的也列出，標 pending（支出表備註「待核銷」）；
 * 已核銷 settled 照舊；rejected／cancelled／draft 不列。
 * 說明＝報銷備註，沒有備註用類別名稱；專案名稱＝申請時選的專案（2026-12-27 起）。
 *
 * 出勤統計表（services/employee-statements.ts）與出勤月表（SheetView.expenseItems，紙本下方「支出明細」）共用同一份。
 */
export async function loadStatementExpenses(tenantId: string, employeeId: string, period: string): Promise<StatementExpense[]> {
  const query = (cols: string) =>
    supabaseAdmin
      .from("expense_claims")
      .select(cols as "*")
      .eq("tenant_id", tenantId)
      .eq("employee_id", employeeId)
      .eq("period", period)
      .in("status", ["settled", "submitted"])
  let { data, error } = await query("id, category_id, nature, amount, incurred_on, note, advance_id, status, project_id")
  // migration 0215 未套用（project_id 欄不存在）→ 降級查舊欄位，支出明細照常顯示、專案欄空白。
  if (error && /project_id/.test(error.message))
    ({ data, error } = await query("id, category_id, nature, amount, incurred_on, note, advance_id, status"))
  if (error) throw new Error(error.message)
  const rows = ((data ?? []) as Array<{
    category_id: string | null
    nature: string
    amount: string | number
    incurred_on: string
    note: string | null
    advance_id: string | null
    status: string
    project_id?: string | null
  }>).filter((r) => (r.status === "settled" || r.status === "submitted") && r.nature !== "allowance" && paysViaMonthlyPayroll(r))
  const categoryIds = [...new Set(rows.map((r) => r.category_id).filter((id): id is string => !!id))]
  const categoryName = new Map<string, string>()
  if (categoryIds.length > 0) {
    const { data: cats } = await supabaseAdmin
      .from("expense_categories")
      .select("id, name")
      .eq("tenant_id", tenantId)
      .in("id", categoryIds)
    for (const c of (cats ?? []) as Array<{ id: string; name: string }>) categoryName.set(c.id, c.name)
  }
  // 專案歸屬（2026-12-27）：支出明細「專案名稱」帶申請時選的專案（以前寫死 null）。
  const projectIds = [...new Set(rows.map((r) => r.project_id).filter((id): id is string => !!id))]
  const projectName = new Map<string, string>()
  if (projectIds.length > 0) {
    const { data: projs } = await supabaseAdmin.from("projects").select("id, name").eq("tenant_id", tenantId).in("id", projectIds)
    for (const pr of (projs ?? []) as Array<{ id: string; name: string }>) projectName.set(pr.id, pr.name)
  }
  return rows
    .map((r) => ({
      date: String(r.incurred_on).slice(0, 10),
      amount: num(r.amount),
      description: (r.note ?? "").trim() || (r.category_id ? (categoryName.get(r.category_id) ?? "") : ""),
      project: r.project_id ? (projectName.get(r.project_id) ?? null) : null,
      pending: r.status === "submitted",
    }))
    .sort((a, b) => a.date.localeCompare(b.date))
}
