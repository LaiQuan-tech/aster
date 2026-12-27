import { selectAllPages } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { filesAccountFor, LINE_USER_ID_RE, lineAccountId, lineBindingAvailable, lineQuota } from "./line-binding.js"
import { resolvePunchReminders } from "./punch-reminder-settings.js"

/** 後台「未打卡提醒」的 LINE 狀態。只回帳號 ID（公開資訊）與統計，**不回任何金鑰**。 */
export interface LineReminderStatus {
  /** 會用哪個官方帳號：notify＝通知專用；files＝沿用收檔的官方帳號；none＝尚未接。 */
  account: "notify" | "files" | "none"
  /** 這個帳號現在能不能綁定與推播（files 要先打開提醒並勾 LINE）。 */
  active: boolean
  accountId: string | null
  /** 在職、不在「不提醒」名單、已綁定的人數。 */
  boundCount: number
  /** 其中自己關掉 LINE 通知的人數（收不到）。 */
  optedOutCount: number
  unbound: Array<{ id: string; name: string }>
  /** 本月已用則數／額度（limit null＝沒有上限）；查不到 → null。 */
  quota: { used: number; limit: number | null } | null
  /** 最近 7 天 LINE 沒送成的次數，依原因。 */
  failures: Record<string, number>
}

export async function lineReminderStatus(tenantId: string): Promise<LineReminderStatus> {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString()
  const [active, tenant, employees, profiles, prefs, recent] = await Promise.all([
    lineBindingAvailable(tenantId),
    readTenantFeatures(tenantId),
    selectAllPages<{ id: string; name: string }>(
      (from, to) => supabaseAdmin.from("employees").select("id, name").eq("tenant_id", tenantId).eq("status", "active").order("id", { ascending: true }).range(from, to),
      "line-reminder-status (employees)",
    ),
    selectAllPages<{ employee_id: string; line_user_id: string | null }>(
      (from, to) => supabaseAdmin.from("employee_profiles").select("employee_id, line_user_id").eq("tenant_id", tenantId).order("employee_id", { ascending: true }).range(from, to),
      "line-reminder-status (profiles)",
    ),
    selectAllPages<{ employee_id: string; value: { line?: boolean } | null }>(
      (from, to) =>
        supabaseAdmin.from("user_preferences").select("employee_id, value").eq("tenant_id", tenantId).eq("key", "notify.channels.v1").order("employee_id", { ascending: true }).range(from, to),
      "line-reminder-status (preferences)",
    ),
    selectAllPages<{ id: string; payload: Record<string, unknown> | null }>(
      (from, to) =>
        supabaseAdmin
          .from("notifications")
          .select("id, payload")
          .eq("tenant_id", tenantId)
          .eq("type", "punch_reminder")
          .gte("created_at", since)
          .order("id", { ascending: true })
          .range(from, to),
      "line-reminder-status (recent)",
    ),
  ])
  if (tenant.error) throw new Error(`line-reminder-status (tenant): ${tenant.error.message}`)
  const exclude = new Set(resolvePunchReminders(tenant.data?.features).excludeEmpIds)
  const lineIds = new Map(profiles.map((p) => [p.employee_id, p.line_user_id?.trim() ?? ""]))
  const muted = new Set(prefs.filter((p) => p.value?.line === false).map((p) => p.employee_id))
  const targets = employees.filter((e) => !exclude.has(e.id.toLowerCase()))
  const bound = targets.filter((e) => LINE_USER_ID_RE.test(lineIds.get(e.id) ?? ""))
  const boundIds = new Set(bound.map((e) => e.id))

  const failures: Record<string, number> = {}
  for (const { payload } of recent) {
    const history = Array.isArray(payload?.deliveryHistory) ? (payload.deliveryHistory as unknown[]) : []
    for (const d of [payload?.delivery, ...history] as Array<{ line?: { status?: string; reason?: string } } | undefined>) {
      if (d?.line?.status === "failed") failures[d.line.reason ?? "error"] = (failures[d.line.reason ?? "error"] ?? 0) + 1
    }
  }
  // 還沒打開時也先查帳號 ID 與額度（只讀），讓管理員開之前就看得到。
  const config = active ?? filesAccountFor(tenantId)
  const [accountId, quota] = config ? await Promise.all([lineAccountId(config), lineQuota(config)]) : [null, null]
  return {
    account: config?.account ?? "none",
    active: active !== null,
    accountId,
    boundCount: bound.length,
    optedOutCount: bound.filter((e) => muted.has(e.id)).length,
    unbound: targets.filter((e) => !boundIds.has(e.id)).map((e) => ({ id: e.id, name: e.name })),
    quota,
    failures,
  }
}
