import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"

/**
 * LINE 官方帳號收檔 → NAS 備份（2026-12-04 業主拍板；表與 bucket 見 packages/db/sql/0113_line_file_backups.sql）。
 *
 *   1. LINE 打 POST /line/files/webhook（routes/line-files.ts）：驗簽 → 每則檔案／圖片／影片／語音訊息先登記一列
 *      （message_id 唯一，LINE 重送不會重複）→ 立刻從 LINE 下載（LINE 只保留一陣子）→ 存進私有 bucket。
 *   2. NAS 上的同步程式（tools/line-nas-sync）往外打 GET /line-files/sync/pending 拿短效下載網址與 NAS 相對路徑，
 *      存好、比對 sha256 後 POST /line-files/sync/:id/ack。NAS 不必對外開放。
 *   3. 每次 NAS 來拉時順手：重試下載失敗的（最多 MAX_ATTEMPTS 次）、刪掉已收到且超過保留天數的雲端檔。
 *      不另開排程，NAS 的輪詢就是排程。
 *
 * 用一組獨立的 LINE channel（LINE_FILES_*），不跟 notification-delivery 的通知 channel 共用：
 * 先用測試官方帳號，之後要換正式帳號只改環境變數。
 */

export const LINE_FILES_BUCKET = "line-file-backups"
export const MAX_ATTEMPTS = 5
const DEFAULT_MAX_MB = 100
const DEFAULT_RETENTION_DAYS = 7

export type LineMessageType = "file" | "image" | "video" | "audio"
export type LineSourceType = "user" | "group" | "room"

export interface LineFilesConfig {
  channelSecret: string
  accessToken: string
  tenantId: string
  maxBytes: number
  retentionDays: number
}

/** webhook 需要的設定；缺任何一個 → null（路由回 404，對外裝作沒有這條路）。 */
export function lineFilesConfig(env: NodeJS.ProcessEnv = process.env): LineFilesConfig | null {
  const channelSecret = env.LINE_FILES_CHANNEL_SECRET?.trim()
  const accessToken = env.LINE_FILES_CHANNEL_ACCESS_TOKEN?.trim()
  const tenantId = env.LINE_FILES_TENANT_ID?.trim()
  if (!channelSecret || !accessToken || !tenantId) return null
  const maxMb = Number(env.LINE_FILES_MAX_MB)
  const retention = Number(env.LINE_FILES_RETENTION_DAYS)
  return {
    channelSecret,
    accessToken,
    tenantId,
    maxBytes: Math.round((Number.isFinite(maxMb) && maxMb > 0 ? maxMb : DEFAULT_MAX_MB) * 1024 * 1024),
    retentionDays: Number.isFinite(retention) && retention >= 0 ? retention : DEFAULT_RETENTION_DAYS,
  }
}

// ── 純函式 ─────────────────────────────────────────────────────────────

/** LINE 簽章：x-line-signature ＝ base64(HMAC-SHA256(channel secret, 原始 body))。一定要用原始 bytes 驗。 */
export function verifyLineSignature(rawBody: Buffer, signature: string | undefined, channelSecret: string): boolean {
  if (!signature) return false
  const expected = createHmac("sha256", channelSecret).update(rawBody).digest()
  let given: Buffer
  try {
    given = Buffer.from(signature, "base64")
  } catch {
    return false
  }
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** 固定長度比對 token（長度不同直接 false，不洩漏時間差）。 */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** token 的指紋（sha256 前 8 碼）：排錯時兩邊對照用，不洩漏 token 本身。 */
export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 8)
}

export interface LineFileEvent {
  messageId: string
  webhookEventId: string | null
  messageType: LineMessageType
  sourceType: LineSourceType
  /** 群組／聊天室 id；私訊＝傳送人的 userId。 */
  sourceId: string
  senderUserId: string | null
  /** 只有 file 類型有。 */
  fileName: string | null
  fileSize: number | null
  sentAt: string
}

const MEDIA_TYPES = new Set<LineMessageType>(["file", "image", "video", "audio"])

/**
 * 從 webhook body 挑出要備份的訊息。只收內容放在 LINE 上的（contentProvider.type 缺或＝'line'）；
 * 'external' 是對方 App 給的外部網址，LINE 沒有檔案可下載，略過。其他事件（文字、貼圖、加好友…）一律略過。
 */
export function extractFileEvents(body: unknown): LineFileEvent[] {
  const events = (body as { events?: unknown })?.events
  if (!Array.isArray(events)) return []
  const out: LineFileEvent[] = []
  for (const raw of events) {
    const e = raw as {
      type?: string
      webhookEventId?: string
      timestamp?: number
      source?: { type?: string; userId?: string; groupId?: string; roomId?: string }
      message?: { id?: string; type?: string; fileName?: string; fileSize?: number; contentProvider?: { type?: string } }
    }
    if (e?.type !== "message" || !e.message?.id) continue
    const messageType = e.message.type as LineMessageType
    if (!MEDIA_TYPES.has(messageType)) continue
    if (e.message.contentProvider?.type && e.message.contentProvider.type !== "line") continue
    const sourceType = e.source?.type as LineSourceType
    const sourceId =
      sourceType === "group" ? e.source?.groupId : sourceType === "room" ? e.source?.roomId : sourceType === "user" ? e.source?.userId : undefined
    if (!sourceId) continue
    out.push({
      messageId: String(e.message.id),
      webhookEventId: e.webhookEventId ?? null,
      messageType,
      sourceType,
      sourceId,
      senderUserId: e.source?.userId ?? null,
      fileName: typeof e.message.fileName === "string" && e.message.fileName.trim() ? e.message.fileName.trim() : null,
      fileSize: typeof e.message.fileSize === "number" ? e.message.fileSize : null,
      sentAt: new Date(typeof e.timestamp === "number" ? e.timestamp : Date.now()).toISOString(),
    })
  }
  return out
}

/**
 * NAS 上的資料夾／檔名一段：去掉 Windows／macOS／Linux 不收的字元與控制字元，頭尾的點與空白，
 * 截到 max 個字（以字元算，中文不會切半）；剩空字串就用 fallback。
 */
export function safeNameSegment(value: string | null | undefined, fallback: string, max = 60): string {
  const cleaned = (value ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "")
  const chars = Array.from(cleaned)
  const cut = chars.length > max ? chars.slice(0, max).join("").trim() : cleaned
  return cut || fallback
}

const CONTENT_TYPE_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "audio/m4a": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/mpeg": ".mp3",
  "application/pdf": ".pdf",
}

const DEFAULT_EXT: Record<LineMessageType, string> = { file: "", image: ".jpg", video: ".mp4", audio: ".m4a" }
const MEDIA_LABEL: Record<LineMessageType, string> = { file: "檔案", image: "圖片", video: "影片", audio: "語音" }

/** 副檔名（含點、小寫、只留英數，最多 10 字）：先看原始檔名，再看 content-type，最後用訊息類型預設。 */
export function extensionFor(fileName: string | null, contentType: string | null, messageType: LineMessageType): string {
  const fromName = fileName?.match(/\.([A-Za-z0-9]{1,10})$/)?.[1]
  if (fromName) return `.${fromName.toLowerCase()}`
  const ct = contentType?.split(";")[0]?.trim().toLowerCase()
  if (ct && CONTENT_TYPE_EXT[ct]) return CONTENT_TYPE_EXT[ct]
  return DEFAULT_EXT[messageType]
}

/** 雲端物件鍵（Supabase Storage 只收 ASCII）：{tenant}/{YYYY-MM}/{message_id}{ext}。 */
export function storagePathFor(tenantId: string, sentAtLocal: LocalStamp, messageId: string, ext: string): string {
  const safeId = messageId.replace(/[^A-Za-z0-9_-]/g, "_")
  return `${tenantId}/${sentAtLocal.month}/${safeId}${ext}`
}

export interface LocalStamp {
  /** 'YYYY-MM' */
  month: string
  /** 'YYYYMMDD-HHmmss' */
  stamp: string
}

/** 某時刻在租戶時區的「月份」與「YYYYMMDD-HHmmss」。 */
export function localStamp(iso: string, timeZone: string): LocalStamp {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00"
  return { month: `${get("year")}-${get("month")}`, stamp: `${get("year")}${get("month")}${get("day")}-${get("hour")}${get("minute")}${get("second")}` }
}

/**
 * NAS 上的相對路徑（同步程式把它接在 NAS 的備份根目錄後面）：
 *   群組／聊天室：群組/<群組名>/<YYYY-MM>/<YYYYMMDD-HHmmss>_<傳送人>_<檔名>
 *   私訊：        私訊/<傳送人>/<YYYY-MM>/<YYYYMMDD-HHmmss>_<檔名>
 * 圖片／影片／語音沒有檔名，用「圖片.jpg」這種。群組名／傳送人查不到時用 id 末 6 碼，至少分得開。
 */
export function nasPathFor(input: {
  sourceType: LineSourceType
  sourceId: string
  sourceName: string | null
  senderUserId: string | null
  senderName: string | null
  messageType: LineMessageType
  fileName: string | null
  ext: string
  local: LocalStamp
}): string {
  const tail = (id: string | null) => (id ? id.slice(-6) : "未知")
  const sender = safeNameSegment(input.senderName, `使用者-${tail(input.senderUserId)}`, 30)
  const baseName = input.fileName
    ? safeNameSegment(input.fileName.replace(/\.[A-Za-z0-9]{1,10}$/, ""), MEDIA_LABEL[input.messageType], 80)
    : MEDIA_LABEL[input.messageType]
  if (input.sourceType === "user") {
    return `私訊/${sender}/${input.local.month}/${input.local.stamp}_${baseName}${input.ext}`
  }
  const label = input.sourceType === "room" ? "聊天室" : "群組"
  const group = safeNameSegment(input.sourceName, `${label}-${tail(input.sourceId)}`, 40)
  return `群組/${group}/${input.local.month}/${input.local.stamp}_${sender}_${baseName}${input.ext}`
}

// ── LINE API ───────────────────────────────────────────────────────────

/** 下載失敗但值得再試（網路、LINE 5xx、影片還在轉檔 202）。 */
export class RetryableDownloadError extends Error {}
/** 不會再有內容（LINE 已不提供、超過大小上限）→ skipped。 */
export class PermanentDownloadError extends Error {}

export async function downloadLineContent(
  messageId: string,
  config: Pick<LineFilesConfig, "accessToken" | "maxBytes">,
): Promise<{ bytes: Buffer; contentType: string | null }> {
  let res: Response
  try {
    res = await fetch(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`, {
      headers: { Authorization: `Bearer ${config.accessToken}` },
    })
  } catch (err) {
    throw new RetryableDownloadError(`連不到 LINE：${err instanceof Error ? err.message : String(err)}`)
  }
  if (res.status === 202) throw new RetryableDownloadError("LINE 還在準備內容（影片轉檔中）")
  if (res.status === 404 || res.status === 410) throw new PermanentDownloadError(`LINE 已不提供這則內容（${res.status}）`)
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    const msg = `LINE ${res.status}：${text.slice(0, 200)}`
    if (res.status === 401 || res.status === 403 || res.status >= 500 || res.status === 429) throw new RetryableDownloadError(msg)
    throw new PermanentDownloadError(msg)
  }
  const declared = Number(res.headers.get("content-length"))
  if (Number.isFinite(declared) && declared > config.maxBytes) {
    await res.body?.cancel().catch(() => undefined)
    throw new PermanentDownloadError(tooLargeMessage(declared, config.maxBytes))
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.length > config.maxBytes) throw new PermanentDownloadError(tooLargeMessage(bytes.length, config.maxBytes))
  return { bytes, contentType: res.headers.get("content-type") }
}

function tooLargeMessage(size: number, max: number): string {
  return `檔案 ${(size / 1024 / 1024).toFixed(1)} MB 超過上限 ${(max / 1024 / 1024).toFixed(0)} MB（LINE_FILES_MAX_MB）`
}

async function lineGetJson<T>(path: string, accessToken: string): Promise<T | null> {
  try {
    const res = await fetch(`https://api.line.me${path}`, { headers: { Authorization: `Bearer ${accessToken}` } })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}

/** 群組名／傳送人顯示名稱。查不到（對方沒加好友、權限不足）回 null，路徑改用 id 末碼，不擋備份。 */
export async function resolveNames(
  event: Pick<LineFileEvent, "sourceType" | "sourceId" | "senderUserId">,
  accessToken: string,
): Promise<{ sourceName: string | null; senderName: string | null }> {
  const { sourceType, sourceId, senderUserId } = event
  const id = encodeURIComponent(sourceId)
  const uid = senderUserId ? encodeURIComponent(senderUserId) : null
  const [summary, profile] = await Promise.all([
    sourceType === "group" ? lineGetJson<{ groupName?: string }>(`/v2/bot/group/${id}/summary`, accessToken) : Promise.resolve(null),
    !uid
      ? Promise.resolve(null)
      : lineGetJson<{ displayName?: string }>(
          sourceType === "group"
            ? `/v2/bot/group/${id}/member/${uid}`
            : sourceType === "room"
              ? `/v2/bot/room/${id}/member/${uid}`
              : `/v2/bot/profile/${uid}`,
          accessToken,
        ),
  ])
  return { sourceName: summary?.groupName?.trim() || null, senderName: profile?.displayName?.trim() || null }
}

// ── 資料庫＋Storage ─────────────────────────────────────────────────────

export interface LineFileRow {
  id: string
  tenant_id: string
  message_id: string
  message_type: LineMessageType
  source_type: LineSourceType
  source_id: string
  source_name: string | null
  sender_user_id: string | null
  sender_name: string | null
  original_file_name: string | null
  content_type: string | null
  size_bytes: number | null
  sha256: string | null
  sent_at: string
  status: "pending" | "stored" | "skipped"
  attempts: number
  last_error: string | null
  storage_path: string | null
  nas_path: string | null
  synced_at: string | null
  purged_at: string | null
}

const ROW_COLS =
  "id, tenant_id, message_id, message_type, source_type, source_id, source_name, sender_user_id, sender_name, original_file_name, content_type, size_bytes, sha256, sent_at, status, attempts, last_error, storage_path, nas_path, synced_at, purged_at"

/**
 * webhook 一則訊息：登記（重送的就拿既有那列）→ 還沒存好就下載。回處理後的狀態。
 * 例外不往外丟：一則失敗不影響同一批的其他則，失敗原因記在列上，等 NAS 輪詢時重試。
 */
export async function handleFileEvent(event: LineFileEvent, config: LineFilesConfig): Promise<LineFileRow["status"] | "error"> {
  try {
    const { data: existing, error: selErr } = await supabaseAdmin
      .from("line_file_backups")
      .select(ROW_COLS)
      .eq("tenant_id", config.tenantId)
      .eq("message_id", event.messageId)
      .maybeSingle()
    if (selErr) throw new Error(`line-files (load): ${selErr.message}`)
    let row = existing as LineFileRow | null
    if (!row) {
      const names = await resolveNames(event, config.accessToken)
      const { data: inserted, error: insErr } = await supabaseAdmin
        .from("line_file_backups")
        .upsert(
          {
            tenant_id: config.tenantId,
            message_id: event.messageId,
            webhook_event_id: event.webhookEventId,
            message_type: event.messageType,
            source_type: event.sourceType,
            source_id: event.sourceId,
            source_name: names.sourceName,
            sender_user_id: event.senderUserId,
            sender_name: names.senderName,
            original_file_name: event.fileName,
            size_bytes: event.fileSize,
            sent_at: event.sentAt,
            status: "pending",
            attempts: 0,
          },
          { onConflict: "tenant_id,message_id", ignoreDuplicates: true },
        )
        .select(ROW_COLS)
      if (insErr) throw new Error(`line-files (insert): ${insErr.message}`)
      row = ((inserted as LineFileRow[] | null) ?? [])[0] ?? null
      if (!row) return "pending" // 同時有另一個請求（LINE 重送）剛登記：交給它
    }
    if (row.status !== "pending") return row.status
    return await attemptStore(row, config)
  } catch (err) {
    logger.error({ err, messageId: event.messageId }, "line-files: handle event failed")
    return "error"
  }
}

/** 一次 webhook 的所有檔案事件（/line/files/webhook 與共用官方帳號時的 /line/notify/webhook 走同一段）。 */
export async function handleFileEvents(body: unknown, config: LineFilesConfig): Promise<{ received: number; results: Record<string, number> }> {
  const events = extractFileEvents(body)
  const results: Record<string, number> = {}
  for (const event of events) {
    const status = await handleFileEvent(event, config)
    results[status] = (results[status] ?? 0) + 1
  }
  if (events.length) logger.info({ results }, "line-files: webhook processed")
  return { received: events.length, results }
}

/** 下載並存進 bucket（一次嘗試）。成功 → stored；永久失敗或試滿 MAX_ATTEMPTS → skipped；否則留 pending。 */
export async function attemptStore(row: LineFileRow, config: LineFilesConfig): Promise<LineFileRow["status"]> {
  const attempts = row.attempts + 1
  const now = new Date().toISOString()
  try {
    const { bytes, contentType } = await downloadLineContent(row.message_id, config)
    const tz = await getTenantTimezone(row.tenant_id)
    const local = localStamp(row.sent_at, tz)
    const ext = extensionFor(row.original_file_name, contentType, row.message_type)
    const storagePath = storagePathFor(row.tenant_id, local, row.message_id, ext)
    const nasPath = nasPathFor({
      sourceType: row.source_type,
      sourceId: row.source_id,
      sourceName: row.source_name,
      senderUserId: row.sender_user_id,
      senderName: row.sender_name,
      messageType: row.message_type,
      fileName: row.original_file_name,
      ext,
      local,
    })
    const { error: upErr } = await supabaseAdmin.storage
      .from(LINE_FILES_BUCKET)
      .upload(storagePath, bytes, { contentType: contentType ?? "application/octet-stream", upsert: true })
    if (upErr) throw new RetryableDownloadError(`存進雲端失敗：${upErr.message}`)
    await updateRow(row.id, {
      status: "stored",
      attempts,
      last_error: null,
      storage_path: storagePath,
      nas_path: nasPath,
      content_type: contentType,
      size_bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      updated_at: now,
    })
    return "stored"
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const give_up = err instanceof PermanentDownloadError || attempts >= MAX_ATTEMPTS
    const last_error = give_up && !(err instanceof PermanentDownloadError) ? `重試 ${attempts} 次仍失敗：${message}` : message
    logger.warn({ messageId: row.message_id, attempts, err: message }, "line-files: store attempt failed")
    await updateRow(row.id, { status: give_up ? "skipped" : "pending", attempts, last_error: last_error.slice(0, 500), updated_at: now })
    return give_up ? "skipped" : "pending"
  }
}

async function updateRow(id: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin.from("line_file_backups").update(patch).eq("id", id)
  if (error) throw new Error(`line-files (update): ${error.message}`)
}

/** 重試還沒存好的（webhook 那次失敗的）。只挑登記超過 1 分鐘的，避免跟正在跑的 webhook 搶。 */
export async function retryPending(config: LineFilesConfig, limit = 3): Promise<number> {
  const cutoff = new Date(Date.now() - 60_000).toISOString()
  const { data, error } = await supabaseAdmin
    .from("line_file_backups")
    .select(ROW_COLS)
    .eq("tenant_id", config.tenantId)
    .eq("status", "pending")
    .lt("created_at", cutoff)
    .order("created_at", { ascending: true })
    .limit(limit)
  if (error) throw new Error(`line-files (pending): ${error.message}`)
  let stored = 0
  for (const row of (data ?? []) as LineFileRow[]) if ((await attemptStore(row, config)) === "stored") stored++
  return stored
}

/** 刪掉 NAS 已收到、超過保留天數的雲端檔（列保留、記 purged_at）。 */
export async function purgeSynced(config: LineFilesConfig, limit = 50): Promise<number> {
  const cutoff = new Date(Date.now() - config.retentionDays * 86_400_000).toISOString()
  const { data, error } = await supabaseAdmin
    .from("line_file_backups")
    .select("id, storage_path")
    .eq("tenant_id", config.tenantId)
    .not("synced_at", "is", null)
    .is("purged_at", null)
    .lte("synced_at", cutoff)
    .limit(limit)
  if (error) throw new Error(`line-files (purge list): ${error.message}`)
  const rows = (data ?? []) as Array<{ id: string; storage_path: string | null }>
  if (rows.length === 0) return 0
  const paths = rows.map((r) => r.storage_path).filter((p): p is string => !!p)
  if (paths.length) {
    const { error: rmErr } = await supabaseAdmin.storage.from(LINE_FILES_BUCKET).remove(paths)
    if (rmErr) throw new Error(`line-files (purge remove): ${rmErr.message}`)
  }
  const { error: updErr } = await supabaseAdmin
    .from("line_file_backups")
    .update({ purged_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .in(
      "id",
      rows.map((r) => r.id),
    )
  if (updErr) throw new Error(`line-files (purge mark): ${updErr.message}`)
  return rows.length
}

export interface PendingSyncFile {
  id: string
  nasPath: string
  sizeBytes: number | null
  sha256: string | null
  sentAt: string
  downloadUrl: string
}

/** NAS 該拉的：已存進雲端、NAS 還沒回報收到的，舊到新；各附 15 分鐘有效的下載網址。 */
export async function listPendingSync(tenantId: string, limit: number): Promise<PendingSyncFile[]> {
  const { data, error } = await supabaseAdmin
    .from("line_file_backups")
    .select("id, nas_path, storage_path, size_bytes, sha256, sent_at")
    .eq("tenant_id", tenantId)
    .eq("status", "stored")
    .is("synced_at", null)
    .order("created_at", { ascending: true })
    .limit(limit)
  if (error) throw new Error(`line-files (sync list): ${error.message}`)
  const rows = (data ?? []) as Array<{
    id: string
    nas_path: string
    storage_path: string
    size_bytes: number | null
    sha256: string | null
    sent_at: string
  }>
  if (rows.length === 0) return []
  const { data: signed, error: signErr } = await supabaseAdmin.storage
    .from(LINE_FILES_BUCKET)
    .createSignedUrls(
      rows.map((r) => r.storage_path),
      900,
    )
  if (signErr) throw new Error(`line-files (sign): ${signErr.message}`)
  const urlOf = new Map((signed ?? []).map((s) => [s.path, s.signedUrl] as const))
  const out: PendingSyncFile[] = []
  for (const r of rows) {
    const url = urlOf.get(r.storage_path)
    if (!url) continue
    out.push({ id: r.id, nasPath: r.nas_path, sizeBytes: r.size_bytes, sha256: r.sha256, sentAt: r.sent_at, downloadUrl: url })
  }
  return out
}

export class SyncAckNotFoundError extends Error {}
export class SyncAckMismatchError extends Error {}

/** NAS 回報收到：sha256 要對得上（NAS 存的跟雲端那份一樣）才記 synced_at。重複回報不改時間。 */
export async function ackSynced(tenantId: string, id: string, sha256: string): Promise<{ syncedAt: string }> {
  const { data, error } = await supabaseAdmin
    .from("line_file_backups")
    .select("id, status, sha256, synced_at")
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .maybeSingle()
  if (error) throw new Error(`line-files (ack load): ${error.message}`)
  const row = data as { status: string; sha256: string | null; synced_at: string | null } | null
  if (!row || row.status !== "stored") throw new SyncAckNotFoundError()
  if (!row.sha256 || row.sha256.toLowerCase() !== sha256.toLowerCase()) throw new SyncAckMismatchError()
  if (row.synced_at) return { syncedAt: row.synced_at }
  const syncedAt = new Date().toISOString()
  await updateRow(id, { synced_at: syncedAt, updated_at: syncedAt })
  return { syncedAt }
}
