import { createHash } from "node:crypto"
import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { readTenantFeatures } from "../lib/tenant-features.js"

/**
 * 打卡成功後的宣導彈窗（2026-12-10 會議）：忘打卡認定原則＋加班需申請。
 *
 * 內容在 `tenants.features.punchNotice { enabled, title, body }`，沒設＝下面的預設文字（預設開）。
 * 版本＝標題＋內文的雜湊：後台改了文字就是新的一版，按過「不再提示」的人會再看到一次。
 * 彈窗與打卡完全分開（前端打卡成功後才來問），任何錯誤都不影響打卡。
 */
export const DEFAULT_PUNCH_NOTICE = {
  title: "打卡與加班提醒",
  body: [
    "1. 忘記打上班卡：請當天就送出補卡申請，上班時間以「申請送出的時間」認定，不會回溯到 09:00。",
    "2. 隔天以後才補的上班卡，會標示「事後補卡」，由主管確認實際時間後核准。",
    "3. 加班需事先提出加班申請並經主管核准；只有晚下班的打卡紀錄，不等於已申請加班。",
  ].join("\n"),
} as const

export interface PunchNotice {
  enabled: boolean
  title: string
  body: string
  version: string
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)

/** 租戶設定 → 目前這一版的內容。純函式。 */
export function resolvePunchNotice(features: unknown): PunchNotice {
  const raw = (features as Record<string, unknown> | null)?.punchNotice
  const cfg = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const title = text(cfg.title) ?? DEFAULT_PUNCH_NOTICE.title
  const body = text(cfg.body) ?? DEFAULT_PUNCH_NOTICE.body
  return {
    enabled: cfg.enabled !== false,
    title,
    body,
    version: createHash("sha256").update(`${title}\n${body}`).digest("hex").slice(0, 16),
  }
}

export async function loadPunchNotice(tenantId: string): Promise<PunchNotice> {
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`punch-notice (tenant): ${error.message}`)
  return resolvePunchNotice(data?.features)
}

/** 這位員工現在要不要看到彈窗。關閉、已按不再提示、表還沒建（留存不了）→ show=false。 */
export async function punchNoticeFor(tenantId: string, employeeId: string): Promise<{ show: boolean } & Partial<PunchNotice>> {
  const notice = await loadPunchNotice(tenantId)
  if (!notice.enabled) return { show: false }
  const { data, error } = await supabaseAdmin
    .from("punch_notice_acks")
    .select("id, dismissed_at")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("version", notice.version)
    .maybeSingle()
  if (error) {
    if (isMissingTableError(error)) {
      warnSchemaGapOnce("punch_notice_acks", error)
      return { show: false }
    }
    throw new Error(`punch-notice (find): ${error.message}`)
  }
  if ((data as { dismissed_at?: string | null } | null)?.dismissed_at) return { show: false }
  return { show: true, ...notice }
}

/**
 * 留存「已告知」：一人一版一列，第一次按下的時間不會被後來的覆蓋；「不再提示」另記時間。
 * version 不是目前這版（後台剛改過）→ changed，呼叫端回 409，下次打卡會看到新版。
 */
export async function acknowledgePunchNotice(
  tenantId: string,
  employeeId: string,
  input: { version: string; dismiss: boolean },
): Promise<"ok" | "changed" | "not_ready"> {
  const notice = await loadPunchNotice(tenantId)
  if (notice.version !== input.version) return "changed"
  const now = new Date().toISOString()
  const { error } = await supabaseAdmin.from("punch_notice_acks").upsert(
    { tenant_id: tenantId, employee_id: employeeId, version: notice.version, title: notice.title, body: notice.body, acknowledged_at: now },
    { onConflict: "tenant_id,employee_id,version", ignoreDuplicates: true },
  )
  if (error) {
    if (isMissingTableError(error)) {
      warnSchemaGapOnce("punch_notice_acks", error)
      return "not_ready"
    }
    throw new Error(`punch-notice (ack): ${error.message}`)
  }
  if (input.dismiss) {
    const { error: updErr } = await supabaseAdmin
      .from("punch_notice_acks")
      .update({ dismissed_at: now })
      .eq("tenant_id", tenantId)
      .eq("employee_id", employeeId)
      .eq("version", notice.version)
      .is("dismissed_at", null)
    if (updErr) throw new Error(`punch-notice (dismiss): ${updErr.message}`)
  }
  return "ok"
}
