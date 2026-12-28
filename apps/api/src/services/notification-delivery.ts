import { supabaseAdmin } from "../lib/supabase.js"
import { sendMail } from "../lib/resend.js"
import { webUrl } from "./auth-invite.js"
import { lineNotifyConfigFor } from "./line-binding.js"
import { absoluteAppUrl, notificationLinkOrFallback, notificationNeedsAction } from "@hr/rules"

type DeliveryChannel = "email" | "line"

export interface NotificationRow {
  id: string
  tenant_id: string
  employee_id: string
  type: string
  title: string
  body: string | null
  channel: string
  status: string
  payload: Record<string, unknown> | null
  created_at: string
}

interface EmployeeRow {
  id: string
  user_id: string | null
  name: string
}

interface ProfileRow {
  employee_id: string
  company_email: string | null
  personal_email: string | null
  line_user_id?: string | null
}

/**
 * 員工自選通知通道（M13）。`user_preferences` 的 key `notify.channels.v1`，
 * value `{ email?: boolean, line?: boolean }`——**只有明示 false 才停送**：
 * 沒設過（多數人）維持既有行為（依 payload.channels／env 預設投遞），
 * 不會因為新增這個設定就讓所有人突然收不到信。
 */
/** 真正的 LINE 使用者 id（U＋32 個十六進位）；個人資料裡手填的 LINE ID 不能推播。 */
const LINE_USER_ID_RE = /^U[0-9a-f]{32}$/
const CHANNEL_PREF_KEY = "notify.channels.v1"

interface ChannelPrefs {
  email?: boolean
  line?: boolean
}

export interface DeliveryResult {
  id: string
  channels: DeliveryChannel[]
  sent: DeliveryChannel[]
  failed: Array<{ channel: DeliveryChannel; error: string; reason?: LineFailReason }>
  skipped?: string
}

/** LINE 推播失敗的原因（寫進 payload.delivery.line.reason，後台統計用）。 */
export type LineFailReason = "quota_exceeded" | "rate_limited" | "auth_failed" | "blocked" | "error"

export class LineSendError extends Error {
  constructor(message: string, readonly reason: LineFailReason) {
    super(message)
    this.name = "LineSendError"
  }
  /** 再送別人也一樣會失敗（額度用完、限流、金鑰失效）→ 這一輪這個帳號不再打 LINE。 */
  get stopsRound(): boolean {
    return this.reason === "quota_exceeded" || this.reason === "rate_limited" || this.reason === "auth_failed"
  }
}

function lineFailReason(status: number, text: string): LineFailReason {
  if (status === 429) return /monthly limit/i.test(text) ? "quota_exceeded" : "rate_limited"
  if (status === 401 || status === 403) return "auth_failed"
  // 收件人不存在、沒加好友或封鎖（封鎖的人通常仍回 200，靠 webhook 的 unfollow 事件解除綁定）。
  if (status === 400 && /failed to send|not found|'to'/i.test(text)) return "blocked"
  return "error"
}

export interface DeliverySummary {
  scanned: number
  delivered: number
  failed: number
  skipped: number
  results: DeliveryResult[]
}

function csvEnv(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
}

export function deliveryChannels(row: NotificationRow): DeliveryChannel[] {
  if (row.channel === "email" || row.channel === "line") return [row.channel]
  // payload.channels 是陣列就照它（**空陣列＝只發站內**，例：公務車通知 2026-11-05）；沒有這個鍵才退回 env 預設。
  // 既有入列（notify.buildNotificationRows）只在 env 有值時才寫 channels，所以舊列行為不變。
  const raw = Array.isArray(row.payload?.channels) ? (row.payload.channels as unknown[]) : csvEnv("NOTIFICATION_DEFAULT_CHANNELS")
  return Array.from(
    new Set(raw.filter((item): item is DeliveryChannel => item === "email" || item === "line")),
  )
}

function alreadyDelivered(row: NotificationRow, channel: DeliveryChannel): boolean {
  const delivery = row.payload?.delivery
  if (!delivery || typeof delivery !== "object") return false
  const channelResult = (delivery as Record<string, unknown>)[channel]
  if (!channelResult || typeof channelResult !== "object") return false
  const status = (channelResult as Record<string, unknown>).status
  // 'skipped'＝收件人關掉了這個通道；和已送出一樣不再重試（每 5 分鐘的 job
  // 否則會對同一列永遠重掃）。之後把通道打開也不會補送舊的積壓通知。
  return status === "sent" || status === "skipped"
}

/**
 * 一列處理完（本輪送出／失敗／收件人關掉／先前已送）之後在佇列裡的最終狀態。
 * 看的是合併後的 payload.delivery：任一通道 sent → 'sent'；否則有 failed → 'failed'；
 * 其餘（全部 skipped，或這列根本沒有外部通道）→ 'skipped'。
 *
 * 2026-09-30 修：原本只有 channel='email'／'line' 的列會離開 pending，站內通知列
 * （channel='inapp'）寄完 Email 仍停在 pending；掃描只取最舊 50 筆，結果每 5 分鐘
 * 都卡在同一批已寄過的列（already_delivered），之後的新通知一封都沒寄出去。
 * 站內顯示與未讀數看的是 payload.read，不看這個狀態欄，所以改狀態不影響員工端。
 */
export function queueStatusFor(
  channels: readonly string[],
  delivery: Record<string, unknown> | undefined,
): "sent" | "failed" | "skipped" {
  const states = channels.map((channel) => {
    const entry = delivery?.[channel]
    return entry && typeof entry === "object" ? (entry as Record<string, unknown>).status : undefined
  })
  if (states.some((status) => status === "sent")) return "sent"
  if (states.some((status) => status === "failed")) return "failed"
  return "skipped"
}

/** 依收件人偏好過濾通道：只有明示 false 的才拿掉。 */
export function allowedChannels(
  channels: DeliveryChannel[],
  prefs: ChannelPrefs | undefined,
): DeliveryChannel[] {
  if (!prefs) return channels
  return channels.filter((channel) => prefs[channel] !== false)
}

type MessageRow = Pick<NotificationRow, "type" | "title" | "body" | "payload">

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

/**
 * Email／LINE 的內容（2026-11-09）：標題＋內文＋「前往處理：<完整網址>」（非待辦類用「查看：」）。
 * 連結由 @hr/rules notificationLink 決定（與 web 通知列表同一份），沒有對應頁時退回 /ess/notifications；
 * 網址根用 WEB_URL（auth-invite.webUrl，與帳號邀請信同源）。未登入點開會先到登入頁，登入後回到這一頁。
 */
export function composeNotificationMessage(row: MessageRow, baseUrl: string = webUrl()) {
  const url = absoluteAppUrl(baseUrl, notificationLinkOrFallback(row))
  const action = notificationNeedsAction(row)
  const linkLabel = action ? "前往處理" : "查看"
  const head = row.body ? `${row.title}\n\n${row.body}` : row.title
  const text = `${head}\n\n${linkLabel}：${url}`
  const bodyHtml = row.body
    ? row.body
        .split("\n")
        .map((line) => escapeHtml(line))
        .join("<br>")
    : ""
  const html = [
    `<div style="font-family:-apple-system,'Noto Sans TC',sans-serif;font-size:15px;line-height:1.7;color:#1f2937">`,
    `<p style="font-size:17px;font-weight:600">${escapeHtml(row.title)}</p>`,
    bodyHtml ? `<p>${bodyHtml}</p>` : "",
    `<p><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 18px;background:#1F4E79;color:#fff;border-radius:6px;text-decoration:none">${linkLabel}</a></p>`,
    `<p style="font-size:13px;color:#6b7280">按鈕無法點擊時，請複製下列網址到瀏覽器開啟：<br><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
    `<p style="font-size:12px;color:#9ca3af">此信由系統自動寄出，請勿直接回覆。</p>`,
    `</div>`,
  ].join("")
  // LINE 單則上限 5000 字：截內文，網址一定保留在最後。
  const tail = `\n\n${linkLabel}：${url}`
  // 打卡提醒的 LINE 訊息另有短版（payload.lineText）；openExternalBrowser＝用手機瀏覽器開，已登入的人不必在 LINE 裡重登。
  const short = row.type === "punch_reminder" && typeof row.payload?.lineText === "string" ? row.payload.lineText : null
  if (short) {
    const punchUrl = new URL(url)
    punchUrl.searchParams.set("openExternalBrowser", "1")
    return { url, text, html, lineText: `${short}\n打卡：${punchUrl.toString()}` }
  }
  const lineText = head.length + tail.length > 5000 ? `${head.slice(0, 5000 - tail.length - 1)}…${tail}` : `${head}${tail}`
  return { url, text, html, lineText }
}

async function authEmail(userId: string | null): Promise<string | null> {
  if (!userId) return null
  const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId)
  if (error) return null
  return data.user?.email ?? null
}

export async function sendNotificationEmail(to: string, row: MessageRow): Promise<void> {
  // 走 lib/resend.ts 的唯一 Resend 呼叫點（帳號邀請信也用同一個）；純文字＋HTML 兩版都送。
  const { text, html } = composeNotificationMessage(row)
  await sendMail({ to, subject: row.title, text, html })
}

export async function sendNotificationLine(to: string, row: MessageRow, token = process.env.LINE_CHANNEL_ACCESS_TOKEN): Promise<void> {
  if (!token) throw new Error("LINE_CHANNEL_ACCESS_TOKEN missing")

  const response = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      to,
      messages: [{ type: "text", text: composeNotificationMessage(row).lineText }],
    }),
    signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new LineSendError(`LINE ${response.status}: ${text.slice(0, 300)}`, lineFailReason(response.status, text))
  }
}

async function resolveRecipients(rows: NotificationRow[]) {
  const employeeIds = Array.from(new Set(rows.map((row) => row.employee_id)))
  if (employeeIds.length === 0) {
    return {
      employees: new Map<string, EmployeeRow>(),
      profiles: new Map<string, ProfileRow>(),
      prefs: new Map<string, ChannelPrefs>(),
    }
  }

  const [
    { data: employees, error: employeesErr },
    { data: profiles, error: profilesErr },
    { data: preferences, error: preferencesErr },
  ] = await Promise.all([
    supabaseAdmin.from("employees").select("id, user_id, name").in("id", employeeIds),
    supabaseAdmin
      .from("employee_profiles")
      .select("employee_id, company_email, personal_email, line_user_id")
      .in("employee_id", employeeIds),
    supabaseAdmin
      .from("user_preferences")
      .select("employee_id, value")
      .eq("key", CHANNEL_PREF_KEY)
      .in("employee_id", employeeIds),
  ])
  if (employeesErr) throw new Error(`deliver notifications employees: ${employeesErr.message}`)
  if (profilesErr) throw new Error(`deliver notifications profiles: ${profilesErr.message}`)
  // 偏好讀不到就當作沒人設過：通知照送，不要因為一個附屬設定表讓投遞整條停擺。
  if (preferencesErr) {
    console.warn(`[notify] channel preferences unavailable: ${preferencesErr.message}`)
  }

  const prefs = new Map<string, ChannelPrefs>()
  for (const item of preferences ?? []) {
    const value = item.value
    if (value && typeof value === "object" && !Array.isArray(value)) {
      prefs.set(item.employee_id as string, value as ChannelPrefs)
    }
  }

  return {
    employees: new Map((employees ?? []).map((item) => [item.id as string, item as EmployeeRow])),
    profiles: new Map(
      (profiles ?? []).map((item) => [item.employee_id as string, item as ProfileRow]),
    ),
    prefs,
  }
}

function lineUserId(row: NotificationRow, profile?: ProfileRow): string | null {
  const value = row.payload?.lineUserId ?? row.payload?.line_user_id
  if (typeof value === "string" && value.trim()) return value.trim()
  const id = profile?.line_user_id?.trim()
  return id && LINE_USER_ID_RE.test(id) ? id : null
}

async function updateDeliveryState(
  row: NotificationRow,
  result: DeliveryResult,
  optedOut: DeliveryChannel[] = [],
  notBound: DeliveryChannel[] = [],
  notBoundReason = "not_bound",
) {
  const now = new Date().toISOString()
  const delivery = {
    ...((row.payload?.delivery as Record<string, unknown> | undefined) ?? {}),
  }
  for (const channel of result.sent) {
    delivery[channel] = { status: "sent", at: now }
  }
  for (const item of result.failed) {
    delivery[item.channel] = { status: "failed", at: now, error: item.error, ...(item.reason ? { reason: item.reason } : {}) }
  }
  for (const channel of optedOut) {
    delivery[channel] = { status: "skipped", at: now, reason: "opt_out" }
  }
  for (const channel of notBound) {
    delivery[channel] = { status: "skipped", at: now, reason: notBoundReason }
  }
  const payload = { ...(row.payload ?? {}), delivery }

  // 不分 channel（email／line／inapp），處理過就離開 pending 佇列（見 queueStatusFor）。
  // 整列都被收件人關掉時不能標 'sent'（什麼都沒送出去），會落在 'skipped'。
  const patch: Record<string, unknown> = {
    payload,
    status: queueStatusFor(deliveryChannels(row), delivery),
    sent_at: now,
  }

  const { error } = await supabaseAdmin
    .from("notifications")
    .update(patch)
    .eq("tenant_id", row.tenant_id)
    .eq("id", row.id)
  if (error) throw new Error(`update notification delivery state: ${error.message}`)
}

/** 佇列同時投遞幾則。 */
const DELIVERY_CONCURRENCY = 5

export async function deliverPendingNotifications(
  limit = 50,
  options: { tenantId?: string; deadline?: number } = {},
): Promise<DeliverySummary> {
  const cappedLimit = Math.min(Math.max(limit, 1), 200)
  let query = supabaseAdmin
    .from("notifications")
    .select("id, tenant_id, employee_id, type, title, body, channel, status, payload, created_at")
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(cappedLimit)

  if (options.tenantId) query = query.eq("tenant_id", options.tenantId)

  const { data, error } = await query
  if (error) throw new Error(`deliver pending notifications: ${error.message}`)

  const scanned = (data ?? []) as NotificationRow[]
  const rows = scanned.filter((row) => deliveryChannels(row).length > 0)
  // 沒有任何外部通道的列也要離開 pending，否則會永遠佔住最舊那一批的名額。
  for (const row of scanned) {
    if (deliveryChannels(row).length === 0) {
      await updateDeliveryState(row, { id: row.id, channels: [], sent: [], failed: [] })
    }
  }
  const results = await deliverRows(rows, { deadline: options.deadline, concurrency: DELIVERY_CONCURRENCY })

  return {
    scanned: data?.length ?? 0,
    delivered: results.filter((item) => item.sent.length > 0).length,
    failed: results.filter((item) => item.failed.length > 0).length,
    skipped: (data?.length ?? 0) - rows.length + results.filter((item) => item.skipped).length,
    results,
  }
}

/**
 * 投遞一批通知（佇列與打卡提醒共用）。
 *   • LINE 回額度用完／限流／金鑰失效 → 這一批同一租戶的 LINE 不再打，其餘的人直接記同一個原因。
 *   • deadline（毫秒時刻）過了就不再開始新的一則；沒處理的列不動、也不在回傳結果裡（佇列的列留在 pending，下一輪再送）。
 *   • 失敗的列標成 failed 離開佇列，不會自動重試。
 */
export async function deliverRows(rows: NotificationRow[], options: { deadline?: number; concurrency?: number } = {}): Promise<DeliveryResult[]> {
  const { employees, profiles, prefs } = await resolveRecipients(rows)
  const results: Array<DeliveryResult | undefined> = []
  const accounts = new Map<string, ReturnType<typeof lineNotifyConfigFor>>()
  const lineStopped = new Map<string, LineSendError>()

  const deliverOne = async (row: NotificationRow): Promise<DeliveryResult> => {
    const pending = deliveryChannels(row).filter((channel) => !alreadyDelivered(row, channel))
    // M13：收件人明示關掉的通道直接不送，並在 payload 記 'skipped' 免得每輪重掃。
    const channels = allowedChannels(pending, prefs.get(row.employee_id))
    const optedOut = pending.filter((channel) => !channels.includes(channel))
    const result: DeliveryResult = { id: row.id, channels, sent: [], failed: [] }
    if (channels.length === 0) {
      result.skipped = optedOut.length > 0 ? "opted_out" : "already_delivered"
      // 先前已送過的列也要寫回狀態離開佇列（原本只寫 opted_out，already_delivered 會每輪重掃）。
      await updateDeliveryState(row, result, optedOut)
      return result
    }

    const employee = employees.get(row.employee_id)
    const profile = profiles.get(row.employee_id)
    const notBound: DeliveryChannel[] = []
    let notBoundReason = "not_bound"
    for (const channel of channels) {
      try {
        if (channel === "email") {
          const to =
            profile?.company_email ??
            profile?.personal_email ??
            (await authEmail(employee?.user_id ?? null))
          if (!to) throw new Error("recipient email missing")
          await sendNotificationEmail(to, row)
        } else {
          const to = lineUserId(row, profile)
          // 沒綁定 LINE 的人不是投遞失敗：略過這個通道就好（其他通道照送）。
          if (!to) {
            notBound.push(channel)
            continue
          }
          let account = accounts.get(row.tenant_id)
          if (!account) accounts.set(row.tenant_id, (account = lineNotifyConfigFor(row.tenant_id)))
          const config = await account
          const isReminder = row.type === "punch_reminder"
          // 借用收檔帳號只發打卡提醒；其他通知不從那裡送。提醒沒有帳號可用也只是略過。
          if ((config?.account === "files" && !isReminder) || (!config && isReminder && !process.env.LINE_CHANNEL_ACCESS_TOKEN)) {
            notBound.push(channel)
            notBoundReason = "line_not_enabled"
            continue
          }
          const stopped = lineStopped.get(row.tenant_id)
          if (stopped) throw stopped
          await sendNotificationLine(to, row, config?.accessToken)
        }
        result.sent.push(channel)
      } catch (err) {
        const line = err instanceof LineSendError ? err : null
        if (line?.stopsRound) lineStopped.set(row.tenant_id, line)
        result.failed.push({
          channel,
          error: err instanceof Error ? err.message : "delivery_failed",
          ...(line ? { reason: line.reason } : channel === "line" ? { reason: "error" as const } : {}),
        })
      }
    }
    if (notBound.length > 0 && result.sent.length === 0 && result.failed.length === 0) result.skipped = notBoundReason
    await updateDeliveryState(row, result, optedOut, notBound, notBoundReason)
    return result
  }

  // 每則只會被一個 worker 取走一次（next++ 是同步的）；同一位收件人的通知仍照順序一則一則送。
  // 有一則回寫狀態失敗：不再開始新的，但要等進行中的都送完、寫回狀態才丟錯——不然已寄出的列會留在 pending、下一輪重寄。
  const lastOfRecipient = new Map<string, Promise<void>>()
  let next = 0
  const failures: Array<{ index: number; error: unknown }> = []
  const worker = async () => {
    while (failures.length === 0 && next < rows.length) {
      const index = next++
      const row = rows[index]!
      const before = lastOfRecipient.get(row.employee_id)
      const run = (async () => {
        await before
        if (failures.length > 0 || (options.deadline !== undefined && Date.now() >= options.deadline)) return
        try {
          results[index] = await deliverOne(row)
        } catch (error) {
          failures.push({ index, error })
        }
      })()
      lastOfRecipient.set(row.employee_id, run)
      await run
    }
  }
  await Promise.all(Array.from({ length: options.concurrency ?? 1 }, worker))
  if (failures.length > 0) throw failures.reduce((a, b) => (b.index < a.index ? b : a)).error
  // 照輸入順序；到期沒處理的不在回傳裡。
  return results.filter((r) => r !== undefined)
}
