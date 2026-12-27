import { chunk, selectAllPages } from "../lib/select-all-pages.js"
import { tablesExist } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { dayWindowUtc, localParts, type DateKey } from "../lib/tz.js"
import { deliverRows, type NotificationRow } from "./notification-delivery.js"
import { buildNotificationRows } from "./notify.js"
import { buildPunchOverview, type OverviewDay } from "./punch-overview.js"
import { dueInAttempt, minutesOf, outDue, resolvePunchReminders, type PunchReminderSettings } from "./punch-reminder-settings.js"

export * from "./punch-reminder-settings.js"

/**
 * 未打卡每日提醒（2026-12-10 會議；2026-12-27 改成 LINE 連續提醒）。
 *
 * 上班：第一次時間＋間隔＋次數（預設 09:00 起每 5 分鐘、共 3 次），到當下還沒打卡的人才發，打了卡就停。
 *   有排班／個人預設班別、而且比設定時間晚上班的人，從他的上班時間起算；沒班別（彈性、公司預設）的人一律用設定時間——
 *   總覽在彈性上班的「最晚上班時間」之前給的是「尚未上班」，所以上班提醒把「尚未上班」也當成還沒打卡。
 * 下班：18:00 一次（後台可調）；班別較晚下班的人從他的下班時間起算。
 *
 * 誰要提醒沿用後台「打卡總覽」的當日狀態（services/punch-overview.ts）：工作日、在職、沒有請假（含半天）／出差／公出／
 *   在家上班單、不是假日或颱風假；兼職不排班者是「未排班」，不會出現。上班提醒另外略過今天已送出、還在簽核中的
 *   補卡、請假、出差／公出、在家上班單。
 *
 * 觸發：每 5 分鐘。POST /internal/notifications/deliver-pending 開頭會跑一次，worker 的 punch-reminders 與 Vercel Cron
 *   可以同時存在：每人每天每一次先在 punch_reminder_log 佔位（唯一索引），佔到的人才發。
 *
 * 站內通知一人一天只留一則（第一次建立）；之後每一次只另外推 LINE／Email，結果寫回同一則的 payload.delivery。
 * 這裡自己投遞、不放進 pending 佇列：不會被其他待送通知擠到下一輪，兩個觸發同時跑也不會重複寄。
 *
 * 預設開啟（2026-12-27）：沒設定過的租戶也會發；管理員可在「模組設定」關掉（enabled:false）。
 */

/** 這天的狀態要不要提醒（只看狀態，不看時間到了沒）。純函式。 */
export function needsReminder(day: OverviewDay, type: "in" | "out", nowHm: string): boolean {
  if (day.dayType !== "workday") return false
  // 當天有核准的請假（含半天）不提醒：上午請假的人本來就還沒來。
  if (day.leaveMinutes > 0) return false
  if (type === "in") {
    if (day.in || day.out) return false
    if (day.status !== "absent" && day.status !== "not_yet") return false
    // 班別已經下班了（例如凌晨班）才提醒「請立即打卡」沒有意義。
    return !(ownShiftStart(day) && day.shift.end && !day.shift.crossesMidnight && day.shift.end <= nowHm)
  }
  if (day.status !== "absent" && day.status !== "working" && day.status !== "missing_out") return false
  if (day.tags.some((t) => t.code === "business_trip" || t.code === "outing")) return false
  return !(day.shift.end && (day.shift.crossesMidnight || day.shift.end > nowHm))
}

/** 本人班別（排班或個人預設）的上班時間；彈性上班的 start 是「最晚」時間，不算。 */
function ownShiftStart(day: OverviewDay): string | null {
  return day.shift.source === "schedule" || day.shift.source === "default" ? day.shift.start : null
}

/** 今天已送出、待簽核的單（員工|in／out）：補卡照卡別（舊單沒卡別＝兩種都算）；請假、出差／公出、在家上班只略過上班提醒。 */
async function pendingToday(tenantId: string, date: DateKey, tz: string): Promise<Set<string>> {
  const { startIso, endIso } = dayWindowUtc(date, tz)
  const { data, error } = await supabaseAdmin
    .from("leave_requests")
    .select("employee_id, kind, segments")
    .eq("tenant_id", tenantId)
    .in("kind", ["fix_punch", "leave", "business_trip", "wfh"])
    .eq("status", "pending")
    .is("deleted_at", null)
    .gte("end_at", startIso)
    .lt("start_at", endIso)
  if (error) throw new Error(`punch-reminders (pending requests): ${error.message}`)
  const out = new Set<string>()
  for (const r of (data ?? []) as Array<{ employee_id: string; kind: string; segments: Array<{ date?: string; type?: string }> | null }>) {
    if (r.kind !== "fix_punch") {
      out.add(`${r.employee_id}|in`)
      continue
    }
    const typed = (r.segments ?? []).filter((s) => s.type)
    if (typed.length === 0) out.add(`${r.employee_id}|in`).add(`${r.employee_id}|out`)
    for (const s of typed) if (s.date === date) out.add(`${r.employee_id}|${s.type}`)
  }
  return out
}

/** 有沒有任何人可能輪到上班／下班提醒：先用設定時間與公司所有班別粗篩，免得每 5 分鐘都算一次全公司出勤。 */
async function anyoneDue(tenantId: string, settings: PunchReminderSettings, minutes: number): Promise<{ in: boolean; out: boolean }> {
  const due = { in: dueInAttempt(settings, null, minutes) !== null, out: outDue(settings, minutes) }
  const maybeIn = !due.in && minutes >= minutesOf(settings.startTime)
  const maybeOut = !due.out && minutes >= minutesOf(settings.outTime)
  if (!maybeIn && !maybeOut) return due
  const { data, error } = await supabaseAdmin.from("shifts").select("start_time, end_time").eq("tenant_id", tenantId)
  if (error) throw new Error(`punch-reminders (shifts): ${error.message}`)
  const shifts = (data ?? []) as Array<{ start_time: string; end_time?: string | null }>
  return {
    in: due.in || (maybeIn && shifts.some((s) => dueInAttempt(settings, s.start_time.slice(0, 5), minutes) !== null)),
    out: due.out || (maybeOut && shifts.some((s) => !!s.end_time && outDue(settings, minutes, s.end_time.slice(0, 5)))),
  }
}

const IN_TITLE = "今天還沒有上班打卡"
const IN_BODY = "系統還沒有收到你今天的上班打卡。若已上班請立即打卡；忘記打卡請當天送出補卡申請（上班時間以送出時間認定）。今天請假請補送假單。"
const OUT_TITLE = "今天還沒有下班打卡"
const OUT_BODY = "系統還沒有收到你今天的下班打卡。若已下班請送出下班補卡申請；若仍在工作，請在離開時打卡，並記得申請加班。"

/** LINE 短訊息。純函式。 */
export function inLineText(attempt: number, total: number, hour: number): string {
  return `${hour < 12 ? "早安" : "你好"}，你今天還沒打上班卡（第 ${attempt}／${total} 次）。已到請立即打卡；請假請補假單。`
}

interface Batch {
  slot: string
  type: "in" | "out"
  employeeIds: string[]
  lineText?: string
}

const ROW_COLS = "id, tenant_id, employee_id, type, title, body, channel, status, payload, created_at"

/** 還沒發出任何東西就失敗 → 放掉佔位，下一輪再試。 */
async function release(tenantId: string, date: DateKey, slot: string, employeeIds: string[]): Promise<void> {
  await supabaseAdmin.from("punch_reminder_log").delete().eq("tenant_id", tenantId).eq("work_date", date).eq("slot", slot).in("employee_id", employeeIds)
}

/** 佔到位的人 → 站內通知（已有當天那則就沿用）→ 立刻投遞 Email／LINE。回傳發到幾個人。 */
async function send(tenantId: string, date: DateKey, startIso: string, batch: Batch, channels: string[], deadline?: number): Promise<number> {
  const { slot, type, employeeIds } = batch
  const context = { date, punchType: type, slot, recipientRole: "self", channels, ...(batch.lineText ? { lineText: batch.lineText } : {}) }
  const { data: found, error: findErr } = await supabaseAdmin
    .from("notifications")
    .select(ROW_COLS)
    .eq("tenant_id", tenantId)
    .eq("type", "punch_reminder")
    .in("employee_id", employeeIds)
    .gte("created_at", startIso)
  if (findErr) {
    await release(tenantId, date, slot, employeeIds)
    throw new Error(`punch-reminders (existing): ${findErr.message}`)
  }
  const existing = ((found ?? []) as NotificationRow[]).filter((r) => r.payload?.date === date && r.payload?.punchType === type)
  const have = new Set(existing.map((r) => r.employee_id))
  const missing = employeeIds.filter((id) => !have.has(id))
  let created: NotificationRow[] = []
  if (missing.length > 0) {
    const rows = buildNotificationRows({
      tenantId,
      employeeIds: missing,
      type: "punch_reminder",
      title: type === "in" ? IN_TITLE : OUT_TITLE,
      body: type === "in" ? IN_BODY : OUT_BODY,
      payload: context,
      // 'skipped'＝不在 pending 佇列；投遞完由 deliverRows 改成 sent／failed。站內顯示不看這一欄。
    }).map((r) => ({ ...r, status: "skipped" }))
    const { data, error } = await supabaseAdmin.from("notifications").insert(rows).select(ROW_COLS)
    if (error) {
      await release(tenantId, date, slot, employeeIds)
      throw new Error(`punch-reminders (notify): ${error.message}`)
    }
    created = (data ?? []) as NotificationRow[]
  }
  if (channels.length > 0) {
    // 前幾次的投遞結果留在 deliveryHistory（後台統計失敗原因用），delivery 清空才會再送這一次。
    const again = existing.map((r) => {
      const { delivery, deliveryHistory, ...rest } = r.payload ?? {}
      const history = [...(Array.isArray(deliveryHistory) ? deliveryHistory : []), ...(delivery ? [{ slot: rest.slot, ...(delivery as object) }] : [])]
      return { ...r, payload: { ...rest, ...context, deliveryHistory: history } }
    })
    await deliverRows([...created, ...again], { deadline, concurrency: 5 })
  }
  return created.length + existing.length
}

export interface PunchReminderResult {
  date: DateKey
  slots: string[]
  sent: number
}

export async function runPunchReminders(tenantId: string, opts: { now?: Date; dryRun?: boolean; deadline?: number } = {}): Promise<PunchReminderResult> {
  const now = opts.now ?? new Date()
  const tz = await getTenantTimezone(tenantId)
  const { date, hh, mm, minutesOfDay } = localParts(now, tz)
  const nowHm = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`punch-reminders (tenant): ${error.message}`)
  const settings = resolvePunchReminders(data?.features)
  if (!settings.enabled) return { date, slots: [], sent: 0 }
  // 沒到點就到此為止：每 5 分鐘觸發一次，絕大多數不必算出勤。
  const { in: checkIn, out: checkOut } = await anyoneDue(tenantId, settings, minutesOfDay)
  if (!checkIn && !checkOut) return { date, slots: [], sent: 0 }

  const [overview, pending, active] = await Promise.all([
    buildPunchOverview({ tenantId, from: date, to: date, employeeIds: null, includeIp: false, now }),
    pendingToday(tenantId, date, tz),
    // 總覽會列出今天離職、期間內離職的人；提醒只發給狀態是在職的（離職、停用都不發）。
    selectAllPages<{ id: string }>(
      (from, to) => supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).eq("status", "active").order("id", { ascending: true }).range(from, to),
      "punch-reminders (active)",
    ),
  ])
  const activeIds = new Set(active.map((e) => e.id))
  const exclude = new Set(settings.excludeEmpIds)
  const bySlot = new Map<string, Batch>()
  const add = (batch: Omit<Batch, "employeeIds">, id: string) => {
    const entry = bySlot.get(batch.slot) ?? { ...batch, employeeIds: [] }
    entry.employeeIds.push(id)
    bySlot.set(batch.slot, entry)
  }
  for (const e of overview.employees) {
    if (!activeIds.has(e.id) || exclude.has(e.id.toLowerCase())) continue
    const day = e.days.find((d) => d.date === date)
    if (!day) continue
    const attempt = checkIn ? dueInAttempt(settings, ownShiftStart(day), minutesOfDay) : null
    if (attempt && !pending.has(`${e.id}|in`) && needsReminder(day, "in", nowHm)) {
      add({ slot: `in${attempt}`, type: "in", lineText: inLineText(attempt, settings.offsets.length, hh) }, e.id)
    }
    if (checkOut && outDue(settings, minutesOfDay, day.shift.crossesMidnight ? null : day.shift.end) && !pending.has(`${e.id}|out`) && needsReminder(day, "out", nowHm)) add({ slot: "out1", type: "out" }, e.id)
  }

  const { startIso } = dayWindowUtc(date, tz)
  let sent = 0
  for (const batch of bySlot.values()) {
    for (const ids of chunk(batch.employeeIds, 100)) {
      if (opts.dryRun) {
        sent += ids.length
        continue
      }
      // 先佔位再發：同時跑兩個觸發也只有一個佔得到。
      const { data: claimed, error: claimErr } = await supabaseAdmin
        .from("punch_reminder_log")
        .upsert(
          ids.map((employeeId) => ({ tenant_id: tenantId, employee_id: employeeId, work_date: date, slot: batch.slot })),
          { onConflict: "tenant_id,employee_id,work_date,slot", ignoreDuplicates: true },
        )
        .select("employee_id")
      if (claimErr) throw new Error(`punch-reminders (claim): ${claimErr.message}`)
      const fresh = ((claimed ?? []) as Array<{ employee_id: string }>).map((r) => r.employee_id)
      if (fresh.length > 0) sent += await send(tenantId, date, startIso, { ...batch, employeeIds: fresh }, settings.channels, opts.deadline)
    }
  }
  return { date, slots: [...bySlot.keys()], sent }
}

export interface PunchRemindersSummary {
  dryRun: boolean
  tenants: number
  sent: number
  failed: number
  results: Array<{ tenantId: string; ok: boolean; slots?: string[]; sent?: number; error?: string }>
}
export type PunchRemindersRun = PunchRemindersSummary | { skipped: "punch_reminders_not_migrated" }

/** 所有 active 租戶跑一輪；一個租戶失敗不影響其他。可重入（見檔頭）。 */
export async function runPunchRemindersForAll(opts: { dryRun?: boolean; deadline?: number } = {}): Promise<PunchRemindersRun> {
  if (!(await tablesExist("punch_reminder_log"))) return { skipped: "punch_reminders_not_migrated" as const }
  const { data, error } = await supabaseAdmin.from("tenants").select("id, features").eq("status", "active")
  if (error) throw new Error(`punch-reminders (tenants): ${error.message}`)
  const results: PunchRemindersSummary["results"] = []
  for (const { id: tenantId, features } of (data ?? []) as Array<{ id: string; features: unknown }>) {
    if (!resolvePunchReminders(features).enabled) continue
    try {
      const r = await runPunchReminders(tenantId, opts)
      results.push({ tenantId, ok: true, slots: r.slots, sent: r.sent })
    } catch (err) {
      results.push({ tenantId, ok: false, error: err instanceof Error ? err.message : "punch_reminders_failed" })
    }
  }
  return {
    dryRun: opts.dryRun === true,
    tenants: results.length,
    sent: results.reduce((sum, r) => sum + (r.sent ?? 0), 0),
    failed: results.filter((r) => !r.ok).length,
    results,
  }
}
