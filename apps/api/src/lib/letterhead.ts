import { supabaseAdmin } from "./supabase.js"
import { logger } from "./logger.js"
import { getTenantTimezone } from "./tenant-tz.js"
import { loadDailyRegularHours } from "../services/daily-regular-hours.js"

/**
 * 報表信頭（公司名稱／地址／電話）——出勤統計表 xlsx（routes/exports.ts）與員工內頁的出勤統計表／薪資明細表
 * （services/employee-statements.ts）共用。
 *
 * tenants.branding（jsonb）的 address／phone／fax／taxId 目前沒有設定頁（2026-12-27 業主移除「站台與內部連結」），有值照印；
 * 地址沒設定退回 DEFAULT_ADDRESS。電話傳真整行照公司 Excel：「T:{phone} F:{fax}」（沒設定的那半不印）。
 */

export const DEFAULT_COMPANY_NAME = "亞斯特設計顧問有限公司"
export const DEFAULT_ADDRESS = "新北市三重區新北大道二段260號5樓之2"

interface TenantBranding {
  address?: string
  phone?: string
  fax?: string
  taxId?: string
  appName?: string
}

/** 抬頭第三行「T:{phone} F:{fax}」；兩者都沒有＝""。純函式。 */
export function phoneFaxLine(phone: string | null | undefined, fax: string | null | undefined): string {
  const p = (phone ?? "").trim()
  const f = (fax ?? "").trim()
  return [p ? `T:${p}` : "", f ? `F:${f}` : ""].filter(Boolean).join(" ")
}

export interface Letterhead {
  companyName: string
  address: string
  /** 電話傳真整行（「T:… F:…」）。 */
  phone: string
  /** 公司統編（備註「發票請打公司統編NO.…」）；公司空間沒填就用預設公司主檔的，都沒有＝""。 */
  taxId: string
  tz: string
  /** 1 天 ＝ 幾小時（規則 payroll.dailyRegularHours）：彙總區「請假合計(天時)」的換算基準，讀不到＝8。 */
  hoursPerDay: number
}

/** 預設公司主檔（公司主體頁）的統編；沒有預設公司、沒填或查不到都回 ""（抬頭少一行，不擋報表）。 */
export async function loadDefaultCompanyTaxId(tenantId: string): Promise<string> {
  const { data, error } = await supabaseAdmin.from("companies").select("tax_id").eq("tenant_id", tenantId).eq("is_default", true).limit(1).maybeSingle()
  if (error) {
    logger.warn({ err: error.message, tenantId }, "letterhead: default company tax id")
    return ""
  }
  return ((data?.tax_id as string | null | undefined) ?? "").trim()
}

export async function resolveLetterhead(tenantId: string): Promise<Letterhead> {
  const [tenantRes, tz, hoursPerDay] = await Promise.all([
    supabaseAdmin.from("tenants").select("name, branding").eq("id", tenantId).maybeSingle(),
    getTenantTimezone(tenantId),
    loadDailyRegularHours(tenantId),
  ])
  if (tenantRes.error) throw new Error(`exports (tenant): ${tenantRes.error.message}`)
  const branding = (tenantRes.data?.branding ?? {}) as TenantBranding
  return {
    companyName: tenantRes.data?.name || branding.appName || DEFAULT_COMPANY_NAME,
    address: branding.address || DEFAULT_ADDRESS,
    phone: phoneFaxLine(branding.phone, branding.fax),
    taxId: (branding.taxId ?? "").trim() || (await loadDefaultCompanyTaxId(tenantId)),
    tz,
    hoursPerDay,
  }
}
