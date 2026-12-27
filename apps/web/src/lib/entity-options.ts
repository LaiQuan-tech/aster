/**
 * 實體名單 → SearchableSelect 選項的共用組裝（廠商／客戶／專案／部門／公司主體）。
 * 顯示文字維持各頁原本的樣子；searchText 把簡稱、全名、編號、統編都放進去，
 * 打哪一個都找得到。員工用 lib/employee-combobox.ts 的 employeeOptionsOf。
 */
import { vendorOptionLabel, type Vendor } from "./company-api";
import { companyOptions, type SelectableCompany } from "./company-options";
import type { Client } from "./projects-ext-api";
import type { SearchableOption } from "./searchable-select";

const join = (parts: Array<string | null | undefined>) => parts.filter(Boolean).join(" ");

/** 廠商：顯示「簡稱（全名）」；簡稱、全名、編號、統編、類別都可搜尋。 */
export function vendorOptionsOf(vendors: readonly Vendor[]): SearchableOption[] {
  return vendors.map((v) => ({
    id: v.id,
    label: vendorOptionLabel(v),
    searchText: join([v.shortName, v.name, v.code, v.taxId, v.category]),
    ...(v.category ? { note: v.category } : {}),
  }));
}

/** 客戶：顯示「簡稱（全名）」（同廠商規則）；簡稱、全名、編號、統編都可搜尋。 */
export function clientOptionsOf(clients: readonly Client[]): SearchableOption[] {
  return clients.map((c) => ({
    id: c.id,
    label: c.shortName && c.shortName !== c.name ? `${c.shortName}（${c.name}）` : c.name,
    searchText: join([c.shortName, c.name, c.code, c.taxId]),
  }));
}

/** 專案：顯示「編號 名稱」（沒有編號只顯示名稱）；編號與名稱都可搜尋。 */
export function projectOptionsOf(
  projects: readonly { id: string; code?: string | null; name: string }[],
): SearchableOption[] {
  return projects.map((p) => ({
    id: p.id,
    label: p.code ? `${p.code} ${p.name}` : p.name,
    searchText: join([p.code, p.name]),
  }));
}

/** 部門：顯示名稱。 */
export function departmentOptionsOf(
  departments: readonly { id: string; name: string }[],
): SearchableOption[] {
  return departments.map((d) => ({ id: d.id, label: d.name, searchText: d.name }));
}

/**
 * 公司主體：沿用 lib/company-options.ts 的規則（停用的不列、已選的停用公司保留並標記）。
 * `selectedId`／`markDefault` 語意同 companyOptions。
 */
export function companySearchOptions(
  companies: readonly SelectableCompany[],
  selectedId?: string | null,
  options: { markDefault?: boolean } = {},
): SearchableOption[] {
  return companyOptions(companies, selectedId, options).map((o) => ({
    id: o.id,
    label: o.label,
    searchText: o.label,
  }));
}
