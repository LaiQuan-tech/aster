import { supabaseAdmin } from "./supabase.js"
import { forgetRequestMemo, requestMemo } from "./request-context.js"

type PgError = { message: string; code?: string }

/**
 * `tenants.features`（租戶設定 jsonb）讀取。**同一個請求只查一次**（lib/request-context.ts requestMemo）：
 * 以前 /me 讀 2 次、打卡讀 3 次、各服務各自讀。只做請求內 memo、不跨請求——HR 改了設定，下一個請求一定讀到新值。
 *
 * 回傳與原本 `supabaseAdmin.from("tenants").select("features").eq("id", tenantId).maybeSingle()` 完全相同的形狀
 * `{ data: { features } | null, error }`，各呼叫端原本的錯誤處理照舊。每次回傳**深複本**：呼叫端改了拿到的物件
 * 也不會影響同一請求內其他呼叫端看到的值。查詢錯誤不留在 memo（下一次呼叫重查）。
 */
export async function readTenantFeatures(
  tenantId: string,
): Promise<{ data: { features: unknown } | null; error: PgError | null }> {
  const res = await requestMemo(
    `tenantFeatures|${tenantId}`,
    async () => {
      const { data, error } = await supabaseAdmin.from("tenants").select("features").eq("id", tenantId).maybeSingle()
      return { data: (data as { features: unknown } | null) ?? null, error: (error as PgError | null) ?? null }
    },
    (r) => !r.error,
  )
  return { data: res.data ? structuredClone(res.data) : null, error: res.error }
}

/** 本請求內改寫了 tenants.features（PATCH 租戶設定）→ 丟掉請求內 memo。 */
export function forgetTenantFeatures(tenantId: string): void {
  forgetRequestMemo(`tenantFeatures|${tenantId}`)
}
