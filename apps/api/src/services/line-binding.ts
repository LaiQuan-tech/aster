import { createHmac, randomInt } from "node:crypto"
import { logger } from "../lib/logger.js"
import { tablesExist } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"

/**
 * LINE 通知自助綁定（2026-12-10 會議）。
 *
 *   1. 員工在系統按「產生綁定碼」→ 一次性、10 分鐘有效的碼（DB 只存 HMAC）。
 *   2. 員工把碼傳給公司官方帳號 → webhook 驗簽（x-line-signature）→ 把該 LINE 帳號寫進**產生那組碼的人**的
 *      employee_profiles.line_user_id。LINE 帳號由 LINE 簽章保證，員工無法指定別人的。
 *   • 同公司內一個 LINE 帳號只能綁一位員工；碼用過、過期、被新碼取代都失效。
 *   • 限流：產碼每人 20 秒一次；webhook 每個 LINE 帳號 3 秒處理一次（RPC rate_limit_touch）。
 *
 * 環境變數 LINE_CHANNEL_SECRET、LINE_CHANNEL_ACCESS_TOKEN 沒設齊＝整個功能關閉（lineBindingAvailable 回 false）。
 * 收檔備份用的是另一個 channel（LINE_FILES_*）；若兩者其實是同一個官方帳號（secret 相同），LINE 只能設一個
 * webhook 網址，由 routes/line-files.ts 在收檔處理完之後順便呼叫 handleBindingEvents。
 */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const CODE_TTL_MS = 10 * 60_000
export const LINE_USER_ID_RE = /^U[0-9a-f]{32}$/

export interface LineNotifyConfig {
  channelSecret: string
  accessToken: string
  /** 加好友連結（選填）。 */
  addFriendUrl: string | null
}

export function lineNotifyConfig(): LineNotifyConfig | null {
  const channelSecret = process.env.LINE_CHANNEL_SECRET?.trim()
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim()
  if (!channelSecret || !accessToken) return null
  return { channelSecret, accessToken, addFriendUrl: process.env.LINE_ADD_FRIEND_URL?.trim() || null }
}

export async function lineBindingAvailable(): Promise<LineNotifyConfig | null> {
  const config = lineNotifyConfig()
  return config && (await tablesExist("line_bind_codes")) ? config : null
}

/** 從訊息文字取出綁定碼（ASTER-XXXX-XXXX，大小寫與空白、連字號不拘）；不是綁定碼 → null（不回應，不打擾一般對話）。 */
export function parseBindCode(text: unknown): string | null {
  if (typeof text !== "string") return null
  const m = /^(?:綁定)?ASTER([A-HJ-NP-Z2-9]{8})$/.exec(text.trim().toUpperCase().replace(/[\s-]/g, ""))
  return m ? m[1]! : null
}

const hashOf = (config: LineNotifyConfig, code: string) => createHmac("sha256", config.channelSecret).update(`line-bind:${code}`).digest("hex")

async function allow(key: string, seconds: number): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc("rate_limit_touch", { p_key: key, p_window_seconds: seconds })
  if (error) throw new Error(`rate_limit_touch: ${error.message}`)
  return data === true
}

async function profileLineId(tenantId: string, employeeId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin
    .from("employee_profiles")
    .select("line_user_id")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .maybeSingle()
  if (error) throw new Error(`line-binding (profile): ${error.message}`)
  return ((data as { line_user_id?: string | null } | null)?.line_user_id ?? "").trim() || null
}

export async function lineBindingStatus(tenantId: string, employeeId: string) {
  const config = await lineBindingAvailable()
  if (!config) return { available: false as const, bound: false, addFriendUrl: null }
  const id = await profileLineId(tenantId, employeeId)
  // 個人資料裡手填的 LINE ID（非 U＋32 碼）收不到推播，視為未綁定。
  return { available: true as const, bound: !!id && LINE_USER_ID_RE.test(id), addFriendUrl: config.addFriendUrl }
}

export async function createBindCode(
  tenantId: string,
  employeeId: string,
): Promise<{ ok: true; code: string; expiresAt: string } | { ok: false; error: "line_not_configured" | "too_many_requests" }> {
  const config = await lineBindingAvailable()
  if (!config) return { ok: false, error: "line_not_configured" }
  if (!(await allow(`line-bind-code:${employeeId}`, 20))) return { ok: false, error: "too_many_requests" }
  const now = new Date()
  // 舊碼一律作廢：同時只有一組有效。
  const { error: oldErr } = await supabaseAdmin
    .from("line_bind_codes")
    .update({ used_at: now.toISOString() })
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .is("used_at", null)
  if (oldErr) throw new Error(`line-binding (expire old): ${oldErr.message}`)
  const code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("")
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS).toISOString()
  const { error } = await supabaseAdmin
    .from("line_bind_codes")
    .insert({ tenant_id: tenantId, employee_id: employeeId, code_hash: hashOf(config, code), expires_at: expiresAt })
  if (error) throw new Error(`line-binding (create): ${error.message}`)
  return { ok: true, code: `ASTER-${code.slice(0, 4)}-${code.slice(4)}`, expiresAt }
}

export async function unbindLine(tenantId: string, employeeId: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("employee_profiles")
    .update({ line_user_id: null, updated_at: new Date().toISOString() })
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
  if (error) throw new Error(`line-binding (unbind): ${error.message}`)
}

export type BindOutcome = "bound" | "invalid" | "taken" | "throttled"

export async function bindWithCode(config: LineNotifyConfig, code: string, lineUserId: string, now = new Date()): Promise<BindOutcome> {
  if (!(await allow(`line-bind-try:${lineUserId}`, 3))) return "throttled"
  const { data, error } = await supabaseAdmin
    .from("line_bind_codes")
    .select("id, tenant_id, employee_id, expires_at, used_at")
    .eq("code_hash", hashOf(config, code))
    .maybeSingle()
  if (error) throw new Error(`line-binding (find): ${error.message}`)
  const row = data as { id: string; tenant_id: string; employee_id: string; expires_at: string; used_at: string | null } | null
  if (!row || row.used_at || new Date(row.expires_at).getTime() <= now.getTime()) return "invalid"

  const [emp, others] = await Promise.all([
    supabaseAdmin.from("employees").select("id, status").eq("tenant_id", row.tenant_id).eq("id", row.employee_id).maybeSingle(),
    supabaseAdmin.from("employee_profiles").select("employee_id").eq("tenant_id", row.tenant_id).eq("line_user_id", lineUserId).neq("employee_id", row.employee_id).limit(1),
  ])
  if (emp.error || others.error) throw new Error(`line-binding (check): ${(emp.error ?? others.error)!.message}`)
  if ((emp.data as { status?: string } | null)?.status !== "active") return "invalid"
  if ((others.data ?? []).length > 0) return "taken"

  // 單次使用：只有把 used_at 從 null 改掉的那一次算數（同一則訊息重送、兩個人同時傳都只成功一次）。
  const { data: claimed, error: claimErr } = await supabaseAdmin
    .from("line_bind_codes")
    .update({ used_at: now.toISOString() })
    .eq("id", row.id)
    .is("used_at", null)
    .select("id")
  if (claimErr) throw new Error(`line-binding (claim): ${claimErr.message}`)
  if ((claimed ?? []).length === 0) return "invalid"

  const { error: upErr } = await supabaseAdmin
    .from("employee_profiles")
    .upsert(
      { tenant_id: row.tenant_id, employee_id: row.employee_id, line_user_id: lineUserId, updated_at: now.toISOString() },
      { onConflict: "tenant_id,employee_id" },
    )
  if (upErr) throw new Error(`line-binding (save): ${upErr.message}`)
  return "bound"
}

const REPLY: Record<BindOutcome, string> = {
  bound: "綁定成功，之後系統通知會傳到這裡。可在系統的「更多 → 通知偏好」關閉。",
  invalid: "綁定碼無效或已過期，請回系統重新產生一組。",
  taken: "這個 LINE 帳號已綁定其他同仁，無法重複綁定。請先由原帳號解除綁定。",
  throttled: "操作太頻繁，請幾秒後再傳一次。",
}

async function reply(config: LineNotifyConfig, replyToken: unknown, text: string): Promise<void> {
  if (typeof replyToken !== "string" || !replyToken) return
  try {
    const r = await fetch("https://api.line.me/v2/bot/message/reply", {
      method: "POST",
      headers: { authorization: `Bearer ${config.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ replyToken, messages: [{ type: "text", text }] }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!r.ok) logger.warn({ status: r.status }, "line-binding: reply failed")
  } catch (err) {
    logger.warn({ err }, "line-binding: reply failed")
  }
}

/** 處理 webhook 裡的綁定訊息（**一對一**文字訊息才看；群組訊息一律略過）。body 必須已驗簽。單筆失敗不影響其他。 */
export async function handleBindingEvents(body: unknown, config: LineNotifyConfig): Promise<number> {
  const events = (body as { events?: unknown } | null)?.events
  if (!Array.isArray(events)) return 0
  let handled = 0
  for (const raw of events) {
    const e = raw as { type?: string; replyToken?: string; source?: { type?: string; userId?: string }; message?: { type?: string; text?: string } } | null
    if (e?.type !== "message" || e.source?.type !== "user" || e.message?.type !== "text") continue
    const code = parseBindCode(e.message.text)
    const userId = e.source.userId
    if (!code || !userId || !LINE_USER_ID_RE.test(userId)) continue
    handled++
    try {
      await reply(config, e.replyToken, REPLY[await bindWithCode(config, code, userId)])
    } catch (err) {
      logger.warn({ err }, "line-binding: bind failed")
      await reply(config, e.replyToken, "系統忙線中，請稍後重新產生綁定碼再試一次。")
    }
  }
  return handled
}
