import { supabaseAdmin } from "../lib/supabase.js"
import { selectAllPages } from "../lib/select-all-pages.js"
import { employeesHaveCompany } from "../lib/schema-compat.js"
import { companyResolver } from "./group-overview.js"
import { isTenantCompany, loadTenantCompanies, type CompanyLite } from "./project-company.js"

/**
 * 後台「公司切換」（側欄左下角）的伺服器端篩選。只是檢視範圍，不是權限：端點原本的守門完全不變，
 * 帶了 `?companyId=` 才縮小，沒帶＝全集團、輸出與以前相同。
 *
 * 歸屬口徑沿用集團總覽，不另立規則：專案 null＝預設公司；放款看付款公司；沒走放款單的付款看期款的付款公司，
 * 沒填才看專案；員工看 company_id，null＝未指派（不歸任何公司，只在全集團看得到）。
 */

export type CompanyScope = { companyId: string; companies: CompanyLite[] }

/** 沒帶（或空字串）→ scope null；不是本租戶的公司 → ok:false（呼叫端回 400 invalid_company）。 */
export async function readCompanyScope(tenantId: string, raw: unknown): Promise<{ ok: true; scope: CompanyScope | null } | { ok: false }> {
  if (raw === undefined || raw === "") return { ok: true, scope: null }
  if (typeof raw !== "string") return { ok: false }
  const companies = await loadTenantCompanies(tenantId)
  return isTenantCompany(companies, raw) ? { ok: true, scope: { companyId: raw, companies } } : { ok: false }
}

/** 這筆存的公司（null＝預設公司）是不是目前選的公司。 */
export function inCompany(scope: CompanyScope): (stored: string | null | undefined) => boolean {
  const resolve = companyResolver(scope.companies)
  return (stored) => resolve(stored) === scope.companyId
}

/** 這家公司承接的全部專案（含封存、結案）。 */
export async function companyProjectIds(tenantId: string, scope: CompanyScope): Promise<Set<string>> {
  const mine = inCompany(scope)
  const rows = await selectAllPages<{ id: string; company_id: string | null }>(
    (from, to) => supabaseAdmin.from("projects").select("id, company_id").eq("tenant_id", tenantId).order("id", { ascending: true }).range(from, to),
    "company-scope (projects)",
  )
  return new Set(rows.filter((r) => mine(r.company_id)).map((r) => r.id))
}

/** 目前所屬這家公司的員工（含離職）；0072 未套＝沒有人有指派。 */
export async function companyEmployeeIds(tenantId: string, companyId: string): Promise<Set<string>> {
  if (!(await employeesHaveCompany())) return new Set()
  const rows = await selectAllPages<{ id: string }>(
    (from, to) => supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).eq("company_id", companyId).order("id", { ascending: true }).range(from, to),
    "company-scope (employees)",
  )
  return new Set(rows.map((r) => r.id))
}
