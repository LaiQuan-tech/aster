import { randomUUID } from "node:crypto"
import { supabaseAdmin } from "../../lib/supabase.js"
import { logger } from "../../lib/logger.js"
import { tablesExist } from "../../lib/schema-compat.js"
import { enqueue } from "../notify.js"
import { getBuiltinStatutoryInfo, officialAhead } from "./builtin.js"
import { fetchOfficialPage, LawFetchError, type FetchLike } from "./fetch.js"
import { diffSnapshots, LawParseError, mergeSnapshot, nhiFileUrl, nhiPremiumBasis, parseSource, sha, textEdits, type LawDiff, type LawItem, type LawSnapshot } from "./parse.js"
import { LAW_SOURCE_BY_KEY, LAW_SOURCES, type LawSource, type LawSourceGroup } from "./sources.js"

/**
 * 法規更新監測的執行（Vercel Cron 與後台「立即檢查」共用）。
 *
 *   • 頻率：每月一次（台北日期每月 1 日；2026-12-24 起）。失敗的隔天補查，補到滿 3 天為止，之後等下個月。
 *     Cron 每天早上隔一小時打四次，但沒有到期的來源就不會連任何網站；1 日第一次跑全部，後面只補還沒成功的（分批續跑）。
 *   • 每次有實際查詢就在 law_watch_runs 留一筆紀錄（誰觸發、每個來源讀到什麼）。
 *   • 失敗（連不上、逾時、版面改變）記 failed，**保留上次基準**，絕不當成沒有變動；連續失敗以「天」計。
 *   • 變動先寫 law_watch_changes（來源＋內容指紋唯一）再更新基準；中途中斷，下次重跑不會漏也不會重複。
 *   • 只寫 law_watch_* 表與站內通知，不碰任何費率、假別或計薪資料。
 */

const LEASE_MS = 90_000
/** 抓取截止（從開始算）；其後留給收尾寫入與通知，整體約 50 秒內結束。 */
const FETCH_DEADLINE_MS = 46_000
export const MANUAL_THROTTLE_MS = 10 * 60_000
export const FAILURE_ALERT_DAYS = 3
/** 一直失敗：大約每個月再提醒一次（28＝最短的月份，下個月又補查滿 3 天都失敗就會再提醒）。 */
export const FAILURE_REPEAT_DAYS = 28
/** law_watch_locks 裡記「排程最後執行時間」的那一列（updated_at）。 */
export const CRON_RUN_ID = "cron"
/** 每個網站同時最多幾個請求。 */
const GROUP_CONCURRENCY: Record<LawSourceGroup, number> = { moj: 2, bli: 2, mol: 1, laws_mol: 1, dot: 1, nhi: 2 }
/** 剩不到這麼多時間就不開始，留給下一批。 */
const MIN_FETCH_MS = 3_000
const RECIPIENT_ROLES = ["hr_admin", "platform_admin"]

export interface SourceRow {
  id: string
  /** pending＝已列入清單、還沒有任何一次結果。 */
  status: "pending" | "ok" | "failed"
  created_at: string
  last_attempt_at: string | null
  last_success_at: string | null
  amended_on: string | null
  snapshot: LawSnapshot | null
  consecutive_failures: number
  last_failed_on: string | null
  last_error: string | null
  failure_alerted_at: string | null
}
const SOURCE_COLS =
  "id, status, created_at, last_attempt_at, last_success_at, amended_on, snapshot, consecutive_failures, last_failed_on, last_error, failure_alerted_at"

export interface ChangeRow {
  id: string
  source_id: string
  fingerprint: string
  amended_on: string | null
  previous_amended_on: string | null
  summary: string
  items: LawItem[]
  official_url: string
  detected_at: string
  notified_at: string | null
  status: "open" | "resolved"
  resolved_at: string | null
  resolved_by_tenant_id: string | null
  resolved_by_emp_id: string | null
  resolve_note: string | null
}
export const CHANGE_COLS =
  "id, source_id, fingerprint, amended_on, previous_amended_on, summary, items, official_url, detected_at, notified_at, status, resolved_at, resolved_by_tenant_id, resolved_by_emp_id, resolve_note"

export type SourceOutcome = "baseline" | "unchanged" | "changed" | "failed" | "deferred"
export interface LawWatchResult {
  sources: Array<{ key: string; outcome: SourceOutcome; error?: string }>
  notified: number
}

/** 查詢紀錄裡，一個來源這次讀到的內容。 */
export interface LawReadDetail {
  amendedOn: string | null
  /** 修正日期／發布日期…；清單型＝最新日期。 */
  dateLabel: string
  /** 條數、點數或符合條件的項目數。 */
  count: number
  unit: "條" | "點" | "筆"
  effectiveNote: string | null
  attachments: string[]
  /** 清單型：最新的幾筆（標題含官方公布的金額或費率）。 */
  items: LawItem[]
}
export interface LawRunSource {
  key: string
  /** 當時的名稱與實際讀的網址（可能是備援）：來源以後改名、換網址，舊紀錄仍看得懂。 */
  name: string
  url: string
  outcome: SourceOutcome
  error: string | null
  ms: number | null
  read: LawReadDetail | null
  /** 這次發現的變動說明。 */
  change: string | null
}
export interface LawWatchActor {
  tenantId: string
  empId: string | null
}
type CheckedSource = LawWatchResult["sources"][number] & Pick<LawRunSource, "url" | "ms" | "read" | "change">

const DETAIL_ITEMS = 20
export function readDetail(s: LawSnapshot): LawReadDetail {
  if (s.mode === "law") {
    return {
      amendedOn: s.amendedOn,
      dateLabel: s.dateLabel,
      count: Object.keys(s.articles).length,
      unit: s.unit ?? "條",
      effectiveNote: s.effectiveNote || null,
      attachments: s.attachments.slice(0, DETAIL_ITEMS),
      items: [],
    }
  }
  return { amendedOn: s.amendedOn, dateLabel: "最新日期", count: s.items.length, unit: "筆", effectiveNote: null, attachments: [], items: s.items.slice(0, DETAIL_ITEMS) }
}
export type LawWatchRun =
  | { state: "not_migrated" }
  | { state: "busy" }
  | { state: "throttled"; retryAfterSeconds: number }
  | ({ state: "done" } & LawWatchResult)

export function lawWatchReady(): Promise<boolean> {
  return tablesExist("law_watch_sources", "law_watch_changes", "law_watch_locks")
}

// ── 台北日期（固定 UTC+8）───────────────────────────────────────────────
const DAY = 86_400_000
export function taipeiDate(now: Date): string {
  return new Date(now.getTime() + 8 * 3_600_000).toISOString().slice(0, 10)
}
const weekday = (key: string) => new Date(`${key}T00:00:00Z`).getUTCDay()
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY)
const mondayOf = (key: string) =>
  new Date(Date.parse(`${key}T00:00:00Z`) - ((weekday(key) + 6) % 7) * DAY).toISOString().slice(0, 10)

/** 每月查一次：這個月還沒查過就要查；查失敗的隔天補查，這個月失敗滿 3 天為止（第 3 天當天的後幾批照試）。 */
export function isDue(row: SourceRow | undefined, now: Date): boolean {
  if (!row?.last_attempt_at) return true
  const today = taipeiDate(now)
  if (taipeiDate(new Date(row.last_attempt_at)).slice(0, 7) !== today.slice(0, 7)) return true
  if (row.status !== "failed") return false
  return row.consecutive_failures < FAILURE_ALERT_DAYS || row.last_failed_on === today
}

// ── 租約鎖 ───────────────────────────────────────────────────────────
async function acquireLease(id: string, holder: string, ttlMs: number, now: Date): Promise<boolean> {
  const row = { holder, locked_until: new Date(now.getTime() + ttlMs).toISOString(), updated_at: now.toISOString() }
  const { error } = await supabaseAdmin.from("law_watch_locks").insert({ id, ...row })
  if (!error) return true
  if (error.code !== "23505") throw new Error(`law watch (lock): ${error.message}`)
  // 單一 UPDATE 帶過期條件：同時搶的兩個請求只有一個會命中。
  const { data, error: upErr } = await supabaseAdmin
    .from("law_watch_locks")
    .update(row)
    .eq("id", id)
    .lte("locked_until", now.toISOString())
    .select("id")
  if (upErr) throw new Error(`law watch (lock): ${upErr.message}`)
  return (data ?? []).length > 0
}

async function releaseLease(id: string, holder: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("law_watch_locks")
    .update({ locked_until: new Date(0).toISOString() })
    .eq("id", id)
    .eq("holder", holder)
  if (error) logger.warn({ error: error.message }, "law watch: release lock failed (lease will expire)")
}

async function leaseRemainingSeconds(id: string, now: Date): Promise<number> {
  const { data } = await supabaseAdmin.from("law_watch_locks").select("locked_until").eq("id", id).maybeSingle()
  const until = data ? Date.parse((data as { locked_until: string }).locked_until) : 0
  return Math.max(1, Math.ceil((until - now.getTime()) / 1000))
}

// ── 單一來源 ─────────────────────────────────────────────────────────
export async function loadSourceRows(): Promise<Map<string, SourceRow>> {
  const { data, error } = await supabaseAdmin.from("law_watch_sources").select(SOURCE_COLS)
  if (error) throw new Error(`law watch (sources): ${error.message}`)
  return new Map(((data ?? []) as unknown as SourceRow[]).map((r) => [r.id, r]))
}

async function saveSource(id: string, patch: Partial<SourceRow>, nowIso: string): Promise<void> {
  const { error } = await supabaseAdmin.from("law_watch_sources").upsert({ id, ...patch, updated_at: nowIso }, { onConflict: "id" })
  if (error) throw new Error(`law watch (save ${id}): ${error.message}`)
}

/** 還沒有列的來源先建一列：從沒輪到（時間不足被延後）的來源才算得出已經等了幾天。 */
async function ensureSourceRows(nowIso: string): Promise<void> {
  const rows = LAW_SOURCES.map((s) => ({ id: s.key, status: "pending", created_at: nowIso, updated_at: nowIso }))
  const { error } = await supabaseAdmin.from("law_watch_sources").upsert(rows, { onConflict: "id", ignoreDuplicates: true })
  if (error) throw new Error(`law watch (seed): ${error.message}`)
}

async function recordCronRun(holder: string, nowIso: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("law_watch_locks")
    .upsert({ id: CRON_RUN_ID, holder, locked_until: nowIso, updated_at: nowIso }, { onConflict: "id" })
  if (error) throw new Error(`law watch (cron run): ${error.message}`)
}

const TEXT_EDIT_NOTE = "舊項目的文字修訂，日期與金額沒有改變，系統自動留紀錄、不通知"

/** 寫入一筆變動；同一來源同一內容只會有一列（唯一索引）。textEdit＝只留紀錄，直接結案。 */
async function recordChange(source: LawSource, prev: SourceRow | undefined, diff: LawDiff, nowIso: string, textEdit = false): Promise<void> {
  const { error } = await supabaseAdmin.from("law_watch_changes").insert({
    source_id: source.key,
    fingerprint: diff.fingerprint,
    amended_on: diff.amendedOn,
    previous_amended_on: prev?.amended_on ?? null,
    summary: diff.summary,
    items: diff.items,
    status: textEdit ? "resolved" : "open",
    resolved_at: textEdit ? nowIso : null,
    resolve_note: textEdit ? TEXT_EDIT_NOTE : null,
    notified_at: null,
    official_url: diff.items.length === 1 ? (diff.items[0]!.url ?? source.url) : source.url,
    detected_at: nowIso,
  })
  if (error && error.code !== "23505") throw new Error(`law watch (change ${source.key}): ${error.message}`)
}

/** 首次建基準：官方已比系統內建版本新 → 直接列為待處理，不能只默默記成基準。 */
function baselineAhead(source: LawSource, next: LawSnapshot): LawDiff | null {
  const ahead = officialAhead(next, getBuiltinStatutoryInfo().bySource[source.key])
  if (!ahead) return null
  return { ...ahead, fingerprint: sha(`baseline|${ahead.amendedOn}|${ahead.items.map((i) => i.id).sort().join("|")}`) }
}

/** 抓一個來源並解析。主要網址連不上時改讀備援（同一份官方資料）；整個來源共用 timeoutMs。 */
async function readSource(source: LawSource, timeoutMs: number, now: Date, fetchImpl?: FetchLike): Promise<{ snapshot: LawSnapshot; url: string }> {
  const until = Date.now() + timeoutMs
  let page: string
  let primary = true
  try {
    page = await fetchOfficialPage(source.url, source.fallbackUrl ? timeoutMs / 2 : timeoutMs, fetchImpl)
  } catch (err) {
    if (!source.fallbackUrl || !(err instanceof LawFetchError)) throw err
    primary = false
    try {
      page = await fetchOfficialPage(source.fallbackUrl, until - Date.now(), fetchImpl)
    } catch (second) {
      if (!(second instanceof LawFetchError)) throw second
      throw new LawFetchError(`${err.message}；備援網址也讀不到：${second.message}`)
    }
  }
  const snapshot = parseSource(page, source, now)
  // 負擔金額表的檔案只放在健保署主機：主機連不上（正在用備援目錄）就只看有沒有新表。
  if (primary && source.parser.kind === "nhi_dataset" && source.parser.premium && snapshot.mode === "additive") {
    const table = snapshot.items[0]!
    snapshot.items.unshift(nhiPremiumBasis(await fetchOfficialPage(nhiFileUrl(table.id), until - Date.now(), fetchImpl), table))
  }
  return { snapshot, url: primary ? source.url : source.fallbackUrl! }
}

async function checkSource(
  source: LawSource,
  rows: Map<string, SourceRow>,
  timeoutMs: number,
  now: Date,
  fetchImpl?: FetchLike,
): Promise<Omit<CheckedSource, "key" | "ms">> {
  const nowIso = now.toISOString()
  const prev = rows.get(source.key)
  try {
    const { snapshot: next, url } = await readSource(source, timeoutMs, now, fetchImpl)
    const base = prev?.snapshot ?? null
    const diff = base ? diffSnapshots(base, next) : baselineAhead(source, next)
    const edits = base ? textEdits(base, next) : null
    if (diff) await recordChange(source, prev, diff, nowIso)
    if (edits) await recordChange(source, prev, edits, nowIso, true)
    const merged = mergeSnapshot(base, next)
    const saved: Omit<SourceRow, "id" | "created_at"> = {
      status: "ok",
      last_attempt_at: nowIso,
      last_success_at: nowIso,
      amended_on: merged.amendedOn,
      snapshot: merged,
      consecutive_failures: 0,
      last_failed_on: null,
      last_error: null,
      failure_alerted_at: null,
    }
    await saveSource(source.key, saved, nowIso)
    rows.set(source.key, { id: source.key, created_at: prev?.created_at ?? nowIso, ...saved })
    return { outcome: diff ? "changed" : base ? "unchanged" : "baseline", url, read: readDetail(next), change: (diff ?? edits)?.summary ?? null }
  } catch (err) {
    // 只有「抓不到／讀不懂」算檢查失敗；資料庫錯誤往外丟。
    if (!(err instanceof LawFetchError) && !(err instanceof LawParseError)) throw err
    const today = taipeiDate(now)
    // 每月重新起算：上個月的失敗不能吃掉這個月的補查次數。
    const sameMonth = prev?.last_failed_on?.slice(0, 7) === today.slice(0, 7)
    const failures = (sameMonth ? prev!.consecutive_failures : 0) + (prev?.last_failed_on === today ? 0 : 1)
    await saveSource(
      source.key,
      { status: "failed", last_attempt_at: nowIso, consecutive_failures: failures, last_failed_on: today, last_error: err.message.slice(0, 300) },
      nowIso,
    )
    return { outcome: "failed", error: err.message, url: source.url, read: null, change: null }
  }
}

async function checkAll(
  sources: readonly LawSource[],
  rows: Map<string, SourceRow>,
  now: Date,
  deadline: number,
  fetchImpl?: FetchLike,
): Promise<{ checked: CheckedSource[]; error: unknown }> {
  const groups = new Map<LawSourceGroup, LawSource[]>()
  // 快的先跑；同樣快的，最久沒試的先跑（萬一時間不夠，下一批會從剩下的接著跑）。
  const ordered = [...sources].sort(
    (a, b) => a.timeoutMs - b.timeoutMs || (rows.get(a.key)?.last_attempt_at ?? "").localeCompare(rows.get(b.key)?.last_attempt_at ?? ""),
  )
  for (const s of ordered) groups.set(s.group, [...(groups.get(s.group) ?? []), s])
  const results: CheckedSource[] = []
  const errors: unknown[] = []
  const worker = async (queue: LawSource[]) => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const remaining = deadline - Date.now()
      if (remaining < MIN_FETCH_MS) {
        results.push({ key: s.key, outcome: "deferred", url: s.url, ms: null, read: null, change: null })
        continue
      }
      try {
        const began = Date.now()
        const checked = await checkSource(s, rows, Math.min(s.timeoutMs, remaining), now, fetchImpl)
        results.push({ key: s.key, ...checked, ms: Date.now() - began })
      } catch (err) {
        errors.push(err)
      }
    }
  }
  await Promise.all([...groups].flatMap(([group, queue]) => Array.from({ length: GROUP_CONCURRENCY[group] }, () => worker(queue))))
  const order = new Map(LAW_SOURCES.map((s, i) => [s.key, i]))
  return { checked: results.sort((a, b) => order.get(a.key)! - order.get(b.key)!), error: errors[0] }
}

// ── 通知（站內；channels:[] ＝ 不寄 Email／LINE）─────────────────────────
interface Audience {
  tenantId: string
  employeeIds: string[]
}

async function loadAudience(): Promise<Audience[]> {
  const { data: tenants, error } = await supabaseAdmin.from("tenants").select("id").eq("status", "active")
  if (error) throw new Error(`law watch (tenants): ${error.message}`)
  const out: Audience[] = []
  for (const t of (tenants ?? []) as Array<{ id: string }>) {
    const { data, error: empErr } = await supabaseAdmin
      .from("employees")
      .select("id")
      .eq("tenant_id", t.id)
      .eq("status", "active")
      .in("role", RECIPIENT_ROLES)
    if (empErr) throw new Error(`law watch (recipients): ${empErr.message}`)
    out.push({ tenantId: t.id, employeeIds: ((data ?? []) as Array<{ id: string }>).map((e) => e.id) })
  }
  return out
}

/** 同一 dedupeKey 每人只發一次。回 { sent, complete }；complete=false 表示有人沒寫進去，下次補發。 */
async function notifyOnce(
  audience: Audience[],
  msg: { type: string; title: string; body: string; dedupeKey: string; payload?: Record<string, unknown> },
): Promise<{ sent: number; complete: boolean }> {
  let sent = 0
  let complete = true
  for (const { tenantId, employeeIds } of audience) {
    if (employeeIds.length === 0) continue
    const { data, error } = await supabaseAdmin
      .from("notifications")
      .select("employee_id")
      .eq("tenant_id", tenantId)
      .eq("type", msg.type)
      .contains("payload", { dedupeKey: msg.dedupeKey })
    if (error) throw new Error(`law watch (sent): ${error.message}`)
    const already = new Set(((data ?? []) as Array<{ employee_id: string }>).map((n) => n.employee_id))
    const todo = employeeIds.filter((id) => !already.has(id))
    if (todo.length === 0) continue
    const n = await enqueue({
      tenantId,
      employeeIds: todo,
      type: msg.type,
      title: msg.title,
      body: msg.body,
      payload: { ...msg.payload, dedupeKey: msg.dedupeKey, recipientRole: "hr", channels: [] },
    })
    sent += n
    if (n < todo.length) complete = false
  }
  return { sent, complete }
}

const NO_AUTO = "系統不會自動更改費率、假別或計薪，請人工核對後再由系統更新內建數值。"

async function notifyChanges(audience: Audience[], nowIso: string): Promise<number> {
  const { data, error } = await supabaseAdmin
    .from("law_watch_changes")
    .select(CHANGE_COLS)
    .is("notified_at", null)
    .eq("status", "open")
    .order("detected_at", { ascending: true })
    .limit(30)
  if (error) throw new Error(`law watch (changes): ${error.message}`)
  let sent = 0
  for (const c of (data ?? []) as unknown as ChangeRow[]) {
    const source = LAW_SOURCE_BY_KEY.get(c.source_id)
    const lines = [
      c.summary,
      c.amended_on ? `最新日期：${c.amended_on}` : null,
      source ? `可能影響：${source.impacts.join("、")}` : null,
      `官方連結：${c.official_url}`,
      NO_AUTO,
    ]
    const r = await notifyOnce(audience, {
      type: "law_watch_change",
      title: `法規有更新：${source?.name ?? c.source_id}`,
      body: lines.filter(Boolean).join("\n"),
      dedupeKey: `change:${c.id}`,
      payload: { changeId: c.id, sourceKey: c.source_id, officialUrl: c.official_url },
    })
    sent += r.sent
    if (!r.complete) continue
    const { error: upErr } = await supabaseAdmin.from("law_watch_changes").update({ notified_at: nowIso }).eq("id", c.id)
    if (upErr) throw new Error(`law watch (mark notified): ${upErr.message}`)
  }
  return sent
}

/** 只在當天真的查過又失敗時提醒，不拿舊結果發通知。 */
async function notifyFailures(audience: Audience[], now: Date): Promise<number> {
  const today = taipeiDate(now)
  const due = (r: SourceRow) => !r.failure_alerted_at || daysBetween(taipeiDate(new Date(r.failure_alerted_at)), today) >= FAILURE_REPEAT_DAYS
  const failing = [...(await loadSourceRows()).values()]
    .filter((r) => r.status === "failed" && r.last_failed_on === today && r.consecutive_failures >= FAILURE_ALERT_DAYS && LAW_SOURCE_BY_KEY.has(r.id) && due(r))
    .sort((a, b) => a.id.localeCompare(b.id))
  if (failing.length === 0) return 0
  const list = failing.map((r) => `・${LAW_SOURCE_BY_KEY.get(r.id)!.name}（連續 ${r.consecutive_failures} 天）：${r.last_error ?? "原因不明"}`)
  const keys = failing.map((f) => f.id)
  const r = await notifyOnce(audience, {
    type: "law_watch_failed",
    title: `法規檢查連續失敗（${failing.length} 個來源）`,
    body: [...list, "這段期間無法確認這些法規有沒有變動，請先到官方網站人工查看。"].join("\n"),
    // 含來源：同一天稍晚才失敗滿 3 天的其他來源，不會被前一則擋掉。
    dedupeKey: `failed:${today}:${keys.join(",")}`,
    payload: { sourceKeys: keys },
  })
  if (r.complete) {
    const { error } = await supabaseAdmin.from("law_watch_sources").update({ failure_alerted_at: now.toISOString() }).in("id", keys)
    if (error) throw new Error(`law watch (mark alerted): ${error.message}`)
  }
  return r.sent
}

/**
 * 年度防呆：12 月看次年、1～11 月看當年。還沒內建該年數值或仍有「待正式公告」項目 → 要提醒。
 * 不需提醒回 null。內建版本還沒接上時只在頁面提示，不發通知（notifyAnnual）。
 */
export function annualGap(now: Date): { year: number; reasons: string[] } | null {
  const today = taipeiDate(now)
  const year = Number(today.slice(0, 4)) + (today.slice(5, 7) === "12" ? 1 : 0)
  const info = getBuiltinStatutoryInfo()
  if (!info.connected) return { year, reasons: [`系統內建版本尚未接上，無法判斷 ${year} 年的法定數值是否齊備，請人工確認`] }
  const reasons: string[] = []
  if (!info.coveredYears.includes(year)) reasons.push(`系統尚未內建 ${year} 年的法定數值`)
  const pending = info.pending.filter((p) => p.year === year)
  if (pending.length > 0) reasons.push(`仍待政府正式公告：${pending.map((p) => p.label).join("、")}`)
  for (const p of pending) if (p.confirm) reasons.push(`需人工確認－${p.confirm}`)
  return reasons.length > 0 ? { year, reasons } : null
}

async function notifyAnnual(audience: Audience[], now: Date): Promise<number> {
  const gap = getBuiltinStatutoryInfo().connected ? annualGap(now) : null
  if (!gap) return 0
  const r = await notifyOnce(audience, {
    type: "law_watch_annual",
    title: `${gap.year} 年法定數值尚未齊備`,
    body: [...gap.reasons, `請在計算 ${gap.year} 年薪資前確認。${NO_AUTO}`].join("\n"),
    dedupeKey: `annual:${gap.year}:${mondayOf(taipeiDate(now))}`,
    payload: { year: gap.year },
  })
  return r.sent
}

// ── 查詢紀錄 ─────────────────────────────────────────────────────────
export const OUTCOMES: readonly SourceOutcome[] = ["changed", "unchanged", "baseline", "failed", "deferred"]

/** 留一筆查詢紀錄。表還沒建立或寫入失敗只記 log：紀錄寫不進去不能讓檢查結果與通知跟著失敗。 */
async function recordRun(trigger: "cron" | "manual", actor: LawWatchActor | undefined, startedAt: string, checked: CheckedSource[]): Promise<void> {
  if (checked.length === 0) return
  const results: LawRunSource[] = checked.map((c) => {
    const s = LAW_SOURCE_BY_KEY.get(c.key)!
    return { key: c.key, name: s.name, url: c.url, outcome: c.outcome, error: c.error ?? null, ms: c.ms, read: c.read, change: c.change }
  })
  try {
    if (!(await tablesExist("law_watch_runs"))) return
    const { error } = await supabaseAdmin.from("law_watch_runs").insert({
      trigger,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      actor_tenant_id: actor?.tenantId ?? null,
      actor_emp_id: actor?.empId ?? null,
      counts: Object.fromEntries(OUTCOMES.map((o) => [o, checked.filter((c) => c.outcome === o).length])),
      results,
    })
    if (error) throw new Error(error.message)
  } catch (err) {
    logger.error({ err }, "law watch: 查詢紀錄寫入失敗")
  }
}

// ── 進入點 ───────────────────────────────────────────────────────────
export async function runLawWatch(opts: {
  trigger: "cron" | "manual"
  /** 「立即檢查」是誰按的。 */
  actor?: LawWatchActor
  now?: Date
  fetchImpl?: FetchLike
  /** 測試用：縮短抓取截止時間。 */
  fetchDeadlineMs?: number
}): Promise<LawWatchRun> {
  const started = Date.now()
  const now = opts.now ?? new Date()
  if (!(await lawWatchReady())) return { state: "not_migrated" }
  const holder = randomUUID()
  if (!(await acquireLease("run", holder, LEASE_MS, now))) return { state: "busy" }
  try {
    if (opts.trigger === "manual" && !(await acquireLease("manual", holder, MANUAL_THROTTLE_MS, now))) {
      return { state: "throttled", retryAfterSeconds: await leaseRemainingSeconds("manual", now) }
    }
    const nowIso = now.toISOString()
    if (opts.trigger === "cron") await recordCronRun(holder, nowIso)
    await ensureSourceRows(nowIso)
    const rows = await loadSourceRows()
    const due = LAW_SOURCES.filter((s) => opts.trigger === "manual" || isDue(rows.get(s.key), now))
    const { checked, error } = await checkAll(due, rows, now, started + (opts.fetchDeadlineMs ?? FETCH_DEADLINE_MS), opts.fetchImpl)
    // 途中資料庫出錯也先留下已經查完的，再往外丟。
    await recordRun(opts.trigger, opts.actor, nowIso, checked)
    if (error) throw error
    const sources = checked.map(({ key, outcome, error }) => ({ key, outcome, ...(error ? { error } : {}) }))
    const audience = await loadAudience()
    const notified =
      (await notifyChanges(audience, nowIso)) + (await notifyFailures(audience, now)) + (await notifyAnnual(audience, now))
    return { state: "done", sources, notified }
  } finally {
    await releaseLease("run", holder)
  }
}
