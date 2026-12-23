import { supabaseAdmin } from "../lib/supabase.js"
import { columnsExist } from "../lib/schema-compat.js"
import { selectAllPages } from "../lib/select-all-pages.js"

/**
 * 廠商多收款帳號（2026-12-10 會議；packages/db migration 0127 ＝ sql/0117）。
 *
 * - 主要帳戶＝vendors 上那組（不搬資料）；這張表只放主要帳戶「以外」的帳號。放款單 vendor_bank_account_id 為空＝主要帳戶。
 * - 登錄與變更一律走既有雙人覆核（services/vendor-bank-change.ts）：核准前四個帳戶欄位不變（新帳號是空的），
 *   核准後才由 decide_vendor_bank_change 寫入並標已確認。未確認、停用、覆核中的帳號不能收款（services/disbursements.ts）。
 * - 0127 未套用：清單只有主要帳戶、放款照舊；要新增或選用額外帳號 → 409 migration_required。
 */

export const VENDOR_BANK_ACCOUNT_COLS =
  "id, vendor_id, label, bank_code, bank_name, bank_account, account_holder, is_default, disabled_at, bank_changed_at, bank_verified_at, bank_verified_by, created_at"

export type VendorBankAccountRow = {
  id: string
  vendor_id: string
  label: string
  bank_code: string | null
  bank_name: string | null
  bank_account: string | null
  account_holder: string | null
  is_default: boolean
  disabled_at: string | null
  bank_changed_at: string | null
  bank_verified_at: string | null
  bank_verified_by: string | null
  created_at: string
}

export const VENDOR_BANK_ACCOUNTS_MIGRATION = {
  error: "migration_required",
  message: "廠商多銀行帳號尚未套用資料庫更新（migration 0127），目前只能使用主要帳戶",
} as const

/** disbursements 已有帳號選擇欄位（0127）。 */
export function disbursementsHaveVendorBankAccount(): Promise<boolean> {
  return columnsExist("disbursements", "vendor_bank_account_id, vendor_bank_account_label")
}

/** 0127 整份已套用。覆核申請的欄位是檔案最後一步，它在＝新版 decide_vendor_bank_change 也在。 */
export async function vendorBankAccountsReady(): Promise<boolean> {
  return (await disbursementsHaveVendorBankAccount()) && (await columnsExist("vendor_bank_change_requests", "vendor_bank_account_id"))
}

/** 這家廠商的額外帳號（含停用），依建立順序。未套用 → 空陣列。 */
export async function listVendorBankAccounts(tenantId: string, vendorId: string): Promise<VendorBankAccountRow[]> {
  if (!(await vendorBankAccountsReady())) return []
  const { data, error } = await supabaseAdmin
    .from("vendor_bank_accounts")
    .select(VENDOR_BANK_ACCOUNT_COLS)
    .eq("tenant_id", tenantId)
    .eq("vendor_id", vendorId)
    .order("created_at", { ascending: true })
  if (error) throw new Error(`listVendorBankAccounts: ${error.message}`)
  return (data ?? []) as unknown as VendorBankAccountRow[]
}

/** 單一額外帳號：租戶與廠商都要相符，否則 null（別家廠商或別租戶的 id 一律當作不存在）。 */
export async function loadVendorBankAccount(tenantId: string, vendorId: string, accountId: string): Promise<VendorBankAccountRow | null> {
  const { data, error } = await supabaseAdmin
    .from("vendor_bank_accounts")
    .select(VENDOR_BANK_ACCOUNT_COLS)
    .eq("tenant_id", tenantId)
    .eq("vendor_id", vendorId)
    .eq("id", accountId)
    .maybeSingle()
  if (error) throw new Error(`loadVendorBankAccount: ${error.message}`)
  return (data ?? null) as unknown as VendorBankAccountRow | null
}

/** 本租戶已確認、未停用的額外帳號戶名（「其他」收款、名冊重名、副委託的相近名稱比對用）。未套用 → 空陣列。 */
export async function activeExtraAccountHolders(tenantId: string): Promise<Array<{ vendor_id: string; account_holder: string }>> {
  if (!(await vendorBankAccountsReady())) return []
  const rows = await selectAllPages<{ vendor_id: string; account_holder: string | null }>(
    (from, to) =>
      supabaseAdmin
        .from("vendor_bank_accounts")
        .select("id, vendor_id, account_holder")
        .eq("tenant_id", tenantId)
        .is("disabled_at", null)
        .order("id")
        .range(from, to),
    "vendor_bank_accounts (holders)",
  )
  return rows.filter((r): r is { vendor_id: string; account_holder: string } => !!r.account_holder?.trim())
}

/** 把額外帳號的戶名掛到名冊廠商上（extra_account_holders），名冊重名與副委託比對共用。 */
export async function withExtraAccountHolders<T extends { id: string }>(tenantId: string, vendors: T[]): Promise<Array<T & { extra_account_holders?: string[] }>> {
  const byVendor = new Map<string, string[]>()
  for (const a of await activeExtraAccountHolders(tenantId)) {
    const key = a.vendor_id.toLowerCase()
    byVendor.set(key, [...(byVendor.get(key) ?? []), a.account_holder])
  }
  if (byVendor.size === 0) return vendors
  return vendors.map((v) => {
    const holders = byVendor.get(v.id.toLowerCase())
    return holders ? { ...v, extra_account_holders: holders } : v
  })
}
