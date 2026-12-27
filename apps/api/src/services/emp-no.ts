/**
 * 工號重複檢查（2026-12-27）。資料庫沒有唯一索引，新增、修改、單筆邀請都靠這裡先擋。
 * 比對不分大小寫、去前後空白；空白工號不算重複。離職的人也算（工號不重複使用）。
 */
import { selectAllPages } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"

export function normalizeEmpNo(empNo: string | null | undefined): string {
  return (empNo ?? "").trim().toLowerCase()
}

/** 同公司是否已有別人用這個工號。比對放在程式裡：資料庫裡的舊值可能帶空白，ilike 也會把 `_`、`%` 當萬用字元。 */
export async function isEmpNoTaken(tenantId: string, empNo: string, exceptEmployeeId?: string): Promise<boolean> {
  const key = normalizeEmpNo(empNo)
  if (!key) return false
  const rows = await selectAllPages<{ id: string; emp_no: string | null }>(
    (from, to) =>
      supabaseAdmin
        .from("employees")
        .select("id, emp_no")
        .eq("tenant_id", tenantId)
        .not("emp_no", "is", null)
        .order("id")
        .range(from, to),
    "employees (emp_no)",
  )
  return rows.some((r) => r.id !== exceptEmployeeId && normalizeEmpNo(r.emp_no) === key)
}

export const empNoTakenBody = (empNo: string) => ({ error: "emp_no_taken", message: `工號 ${empNo} 已經有人使用` })
