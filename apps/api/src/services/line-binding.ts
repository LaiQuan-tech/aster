import { createHmac, randomInt } from "node:crypto"
import { logger } from "../lib/logger.js"
import { tablesExist } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { webUrl } from "./auth-invite.js"
import { lineFilesConfig } from "./line-files.js"
import { resolvePunchReminders } from "./punch-reminder-settings.js"

/**
 * LINE 通知自助綁定（2026-12-10 會議）。
 *
 *   1. 員工在系統按「產生綁定碼」→ 一次性、10 分鐘有效的碼（DB 只存 HMAC）。
 *   2. 員工把碼傳給公司官方帳號 → webhook 驗簽（x-line-signature）→ 把該 LINE 帳號寫進**產生那組碼的人**的
 *      employee_profiles.line_user_id。LINE 帳號由 LINE 簽章保證，員工無法指定別人的。
 *   • 同公司內一個 LINE 帳號只能綁一位員工；碼用過、過期、被新碼取代都失效。
 *   • 限流：產碼每人 20 秒一次；webhook 每個 LINE 帳號 3 秒處理一次（RPC rate_limit_touch）。
 *
 * 環境變數 LINE_CHANNEL_SECRET、LINE_CHANNEL_ACCESS_TOKEN 沒設齊＝整個功能關閉（lineBindingAvailable 回 null）；
 * 例外（2026-12-27 業主決定）：沒有設 LINE_CHANNEL_* 時沿用收檔的官方帳號（LINE_FILES_*），不必再設金鑰——只限
 * LINE_FILES_TENANT_ID 那個租戶、只發**打卡提醒**，而且要管理員在後台打開未打卡提醒並勾 LINE 才啟用；沒開之前收檔帳號
 * 的行為與以前完全相同（不回訊息、不能綁定）。webhook 走 routes/line-files.ts。
 * 金鑰只在伺服器端使用：不回傳、不寫 log。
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
  /** notify＝LINE_CHANNEL_*；files＝借用收檔的官方帳號（只能綁、只能推 tenantId 那個租戶）。 */
  account: "notify" | "files"
  tenantId: string | null
}

export function lineNotifyConfig(): LineNotifyConfig | null {
  const channelSecret = process.env.LINE_CHANNEL_SECRET?.trim()
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim()
  if (!channelSecret || !accessToken) return null
  return { channelSecret, accessToken, addFriendUrl: process.env.LINE_ADD_FRIEND_URL?.trim() || null, account: "notify", tenantId: null }
}

/** 收檔的官方帳號可不可以借給這個租戶用（金鑰齊、而且就是收檔的那個租戶）。不看提醒有沒有開。 */
export function filesAccountFor(tenantId: string): LineNotifyConfig | null {
  const files = lineFilesConfig()
  if (!files || files.tenantId.toLowerCase() !== tenantId.toLowerCase()) return null
  return { channelSecret: files.channelSecret, accessToken: files.accessToken, addFriendUrl: null, account: "files", tenantId: files.tenantId }
}

/** 這個租戶實際用哪個官方帳號：LINE_CHANNEL_* 優先；沒有才沿用收檔帳號（未打卡提醒有開、而且勾了 LINE）；都沒有 → null。 */
export async function lineNotifyConfigFor(tenantId: string): Promise<LineNotifyConfig | null> {
  const own = lineNotifyConfig()
  if (own) return own
  const files = filesAccountFor(tenantId)
  if (!files) return null
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`line-binding (tenant): ${error.message}`)
  const reminders = resolvePunchReminders(data?.features)
  return reminders.enabled && reminders.channels.includes("line") ? files : null
}

export async function lineBindingAvailable(tenantId: string): Promise<LineNotifyConfig | null> {
  const config = await lineNotifyConfigFor(tenantId)
  return config && (await tablesExist("line_bind_codes")) ? config : null
}

const LINE_API = "https://api.line.me/v2/bot"
const BOT_ID_TTL_MS = 6 * 60 * 60_000
const BOT_ID_RETRY_MS = 60_000
const botIds = new Map<string, { id: string | null; at: number }>()

/** 官方帳號 ID（@xxxx；GET /v2/bot/info）。程序內快取 6 小時；查不到 → null，1 分鐘後才再查。 */
export async function lineAccountId(config: LineNotifyConfig): Promise<string | null> {
  const hit = botIds.get(config.accessToken)
  if (hit && Date.now() - hit.at < (hit.id ? BOT_ID_TTL_MS : BOT_ID_RETRY_MS)) return hit.id
  const info = await lineGet<{ basicId?: unknown; premiumId?: unknown }>(config, "/info")
  const id = [info?.premiumId, info?.basicId].find((v): v is string => typeof v === "string" && /^@[\w.-]+$/.test(v)) ?? null
  botIds.set(config.accessToken, { id, at: Date.now() })
  return id
}

/** 測試用：清掉官方帳號 ID 快取。 */
export function clearLineAccountCache(): void {
  botIds.clear()
}

/** 讀 LINE API；任何失敗都回 null（這些資料只是顯示用）。 */
async function lineGet<T>(config: LineNotifyConfig, path: string): Promise<T | null> {
  try {
    const r = await fetch(`${LINE_API}${path}`, { headers: { authorization: `Bearer ${config.accessToken}` }, signal: AbortSignal.timeout(4_000) })
    if (r.ok) return (await r.json()) as T
    logger.warn({ status: r.status, path }, "line-binding: LINE read failed")
  } catch (err) {
    logger.warn({ path, err: err instanceof Error ? err.message : "failed" }, "line-binding: LINE read failed")
  }
  return null
}

/** 本月已用則數與額度（含官方帳號後台自己群發的）；limit null＝沒有上限；查不到 → null（畫面不顯示）。 */
export async function lineQuota(config: LineNotifyConfig): Promise<{ used: number; limit: number | null } | null> {
  const [quota, usage] = await Promise.all([
    lineGet<{ type?: string; value?: unknown }>(config, "/message/quota"),
    lineGet<{ totalUsage?: unknown }>(config, "/message/quota/consumption"),
  ])
  if (typeof usage?.totalUsage !== "number" || !quota) return null
  if (quota.type === "none") return { used: usage.totalUsage, limit: null }
  return typeof quota.value === "number" ? { used: usage.totalUsage, limit: quota.value } : null
}

/** 開 LINE 並把綁定碼預填在與官方帳號的聊天室（LINE URL scheme：/R/oaMessage/{ID}/?{文字}，沒有參數名）。 */
export function bindMessageUrl(accountId: string, code: string): string {
  return `https://line.me/R/oaMessage/${encodeURIComponent(accountId)}/?${encodeURIComponent(code)}`
}

export function addFriendUrlOf(accountId: string): string {
  return `https://line.me/R/ti/p/${encodeURIComponent(accountId)}`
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
  const config = await lineBindingAvailable(tenantId)
  if (!config) return { available: false as const, bound: false, addFriendUrl: null }
  const [id, tenant] = await Promise.all([profileLineId(tenantId, employeeId), readTenantFeatures(tenantId)])
  // 個人資料裡手填的 LINE ID（非 U＋32 碼）收不到推播，視為未綁定。
  const bound = !!id && LINE_USER_ID_RE.test(id)
  let addFriendUrl = config.addFriendUrl
  if (!bound && !addFriendUrl) {
    const accountId = await lineAccountId(config)
    if (accountId) addFriendUrl = addFriendUrlOf(accountId)
  }
  const reminders = resolvePunchReminders(tenant.data?.features)
  /** 打卡提醒有開、會用 LINE 發、而且本人不在排除名單 → 員工端才提示他去綁定。 */
  const remind = reminders.enabled && reminders.channels.includes("line") && !reminders.excludeEmpIds.includes(employeeId.toLowerCase())
  return { available: true as const, bound, addFriendUrl, remind }
}

export async function createBindCode(
  tenantId: string,
  employeeId: string,
): Promise<{ ok: true; code: string; expiresAt: string; openUrl: string | null } | { ok: false; error: "line_not_configured" | "too_many_requests" }> {
  const config = await lineBindingAvailable(tenantId)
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
  const display = `ASTER-${code.slice(0, 4)}-${code.slice(4)}`
  const accountId = await lineAccountId(config)
  return { ok: true, code: display, expiresAt, openUrl: accountId ? bindMessageUrl(accountId, display) : null }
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
  // 借用收檔帳號時只能綁收檔的那個租戶。
  if (config.tenantId && row.tenant_id.toLowerCase() !== config.tenantId.toLowerCase()) return "invalid"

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
  bound: "綁定成功，之後的提醒會傳到這裡。可在系統的「更多 → 通知偏好」關閉。",
  invalid: "綁定碼無效或已過期，請回系統重新產生一組。",
  taken: "這個 LINE 帳號已綁定其他同仁，無法重複綁定。請先由原帳號解除綁定。",
  throttled: "操作太頻繁，請幾秒後再傳一次。",
}

async function reply(config: LineNotifyConfig, replyToken: unknown, text: string): Promise<void> {
  if (typeof replyToken !== "string" || !replyToken) return
  try {
    const r = await fetch(`${LINE_API}/message/reply`, {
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

function followText(): string {
  return [
    "歡迎加入！同仁請照下面步驟綁定，才收得到打卡提醒：",
    `1. 打開公司系統的「更多 → 通知偏好」：${webUrl()}/ess/more?openExternalBrowser=1#line`,
    "2. 按「用 LINE 綁定」，LINE 會打開並填好綁定碼",
    "3. 按送出就完成",
    "",
    "已經有綁定碼的話，直接傳到這裡即可。",
    "（非本公司同仁請略過這則訊息）",
  ].join("\n")
}

/**
 * 員工封鎖官方帳號（unfollow）→ 解除綁定。推播給封鎖的人 LINE 仍回 200、訊息不會送達，只有這個事件知道；
 * 解除後後台的未綁定名單就會列出他，解除封鎖時（follow）會收到怎麼重新綁定的說明。
 */
async function clearBlocked(config: LineNotifyConfig, lineUserId: string): Promise<void> {
  let query = supabaseAdmin
    .from("employee_profiles")
    .update({ line_user_id: null, updated_at: new Date().toISOString() })
    .eq("line_user_id", lineUserId)
  if (config.tenantId) query = query.eq("tenant_id", config.tenantId)
  const { error } = await query
  if (error) throw new Error(`line-binding (unfollow): ${error.message}`)
}

/**
 * 處理 webhook 裡的綁定訊息（**一對一**文字訊息才看；群組訊息一律略過）、加好友（回綁定說明）與封鎖（解除綁定）。
 * body 必須已驗簽。單筆失敗不影響其他。
 */
export async function handleBindingEvents(body: unknown, config: LineNotifyConfig): Promise<number> {
  const events = (body as { events?: unknown } | null)?.events
  if (!Array.isArray(events)) return 0
  let handled = 0
  for (const raw of events) {
    const e = raw as { type?: string; replyToken?: string; source?: { type?: string; userId?: string }; message?: { type?: string; text?: string } } | null
    if (e?.source?.type === "user" && e.source.userId && LINE_USER_ID_RE.test(e.source.userId)) {
      if (e.type === "follow") {
        handled++
        await reply(config, e.replyToken, followText())
        continue
      }
      if (e.type === "unfollow") {
        handled++
        await clearBlocked(config, e.source.userId).catch((err: unknown) => logger.warn({ err }, "line-binding: unfollow failed"))
        continue
      }
    }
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
