import { early } from "../lib/parallel.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { addDaysKey, todayKey, type DateKey } from "../lib/tz.js"
import { enqueue } from "./notify.js"
import {
  OVERDUE_INTERVIEW_THRESHOLD,
  WORKLOG_LOOKBACK_DAYS,
  dailyMissing,
  loadLoggedDates,
  loadRequiredDates,
  mondayOf,
} from "./worklog-status.js"
import { createWorklogInterview, doneDailyInterviewDates } from "./worklog-store.js"

/**
 * 工作日誌排程（2026-12-07；worker 打 routes/internal-cron.ts 的兩支端點）。
 *
 *   runWorklogWeeklyReminder  週二 12:00 台北：本週（週一起）有上班打卡、但本週計畫還沒交的在職員工 →
 *                             站內＋LINE／Email（依 NOTIFICATION_DEFAULT_CHANNELS）提醒。
 *                             去重：同人同週已有 type='worklog_reminder'、payload {kind:'weekly_plan', weekStart} 的通知就不再發。
 *   runWorklogOverdueScan     每天 07:30 台北：近 14 天（不含今天）從最近一個要寫的日子往回連續缺寫「超過 2 日」→
 *                             自動建面談紀錄（trigger='overdue_2days'）並通知直屬主管＋老闆。
 *                             去重：同人 daily **未結案**（pending／scheduled）面談日期有交集就不再建（含員工自己選的
 *                             「至主管辦公室」）；部分唯一索引 worklog_interviews_open_uq＋寫入後的 race 檢查擋同時建立。
 *                             面談完成（done）後又繼續缺寫：已被 done 面談涵蓋、仍未補寫的舊日期**不算進新一段**
 *                             （從連續缺寫裡扣掉後再看是否「超過 2 日」），所以面談完要再缺滿 3 個上班日才會再建一筆，
 *                             新紀錄的 ref_dates 也只有新缺的日子。
 * 呼叫端（internal-cron）負責：只跑模組開著的 active 租戶、逐租戶 try/catch。
 */

export interface WorklogJobResult {
  date: DateKey
  sent: number
  skipped: number
}

async function activeEmployees(tenantId: string): Promise<Array<{ id: string; name: string }>> {
  const { data, error } = await supabaseAdmin.from("employees").select("id, name, status").eq("tenant_id", tenantId).eq("status", "active")
  if (error) throw new Error(`worklog job (employees): ${error.message}`)
  return ((data ?? []) as Array<{ id: string; name: string | null }>).map((e) => ({ id: e.id, name: (e.name ?? "").trim() || "同仁" }))
}

export async function runWorklogWeeklyReminder(
  tenantId: string,
  opts: { date?: DateKey; dryRun?: boolean } = {},
): Promise<WorklogJobResult> {
  const tz = await getTenantTimezone(tenantId)
  const today = opts.date ?? todayKey(tz)
  const weekStart = mondayOf(today)
  const employees = await activeEmployees(tenantId)
  if (employees.length === 0) return { date: today, sent: 0, skipped: 0 }
  const ids = employees.map((e) => e.id)
  // 三項讀取彼此不依賴 → 一起發出，照原順序 await。
  const requiredP = early(() => loadRequiredDates(tenantId, ids, weekStart, today, tz))
  const plansP = early(() => supabaseAdmin.from("work_plans").select("employee_id").eq("tenant_id", tenantId).eq("week_start", weekStart))
  const sentP = early(() =>
    supabaseAdmin
      .from("notifications")
      .select("employee_id")
      .eq("tenant_id", tenantId)
      .eq("type", "worklog_reminder")
      .contains("payload", { kind: "weekly_plan", weekStart }),
  )
  const required = await requiredP
  const { data: plans, error: pErr } = await plansP
  if (pErr) throw new Error(`worklog weekly (plans): ${pErr.message}`)
  const submitted = new Set((plans ?? []).map((p) => p.employee_id as string))
  const { data: sentRows, error: nErr } = await sentP
  if (nErr) throw new Error(`worklog weekly (sent): ${nErr.message}`)
  const already = new Set((sentRows ?? []).map((n) => n.employee_id as string))

  let sent = 0
  let skipped = 0
  for (const e of employees) {
    if (!required.has(e.id) || submitted.has(e.id)) continue
    if (already.has(e.id)) {
      skipped++
      continue
    }
    if (opts.dryRun) {
      sent++
      continue
    }
    const n = await enqueue({
      tenantId,
      employeeIds: [e.id],
      type: "worklog_reminder",
      title: "請填寫本週工作計畫",
      body: "本週工作計畫還沒填寫。今天下班前請完成，否則需於明早至主管辦公室填寫。",
      payload: { kind: "weekly_plan", weekStart, recipientRole: "self" },
    })
    sent += n
  }
  return { date: today, sent, skipped }
}

export async function runWorklogOverdueScan(
  tenantId: string,
  opts: { date?: DateKey; dryRun?: boolean } = {},
): Promise<WorklogJobResult> {
  const tz = await getTenantTimezone(tenantId)
  const today = opts.date ?? todayKey(tz)
  const from = addDaysKey(today, -WORKLOG_LOOKBACK_DAYS)
  const yesterday = addDaysKey(today, -1)
  const employees = await activeEmployees(tenantId)
  if (employees.length === 0) return { date: today, sent: 0, skipped: 0 }
  const ids = employees.map((e) => e.id)
  const [required, logged, done] = await Promise.all([
    loadRequiredDates(tenantId, ids, from, yesterday, tz),
    loadLoggedDates(tenantId, ids, from, yesterday),
    doneDailyInterviewDates(tenantId, ids),
  ])
  let sent = 0
  let skipped = 0
  for (const e of employees) {
    const req = required.get(e.id)
    if (!req || req.size === 0) continue
    const { streak } = dailyMissing({ today, requiredDates: req, loggedDates: logged.get(e.id) ?? [] })
    const interviewed = done.get(e.id)
    const fresh = interviewed ? streak.filter((d) => !interviewed.has(d)) : streak
    if (fresh.length <= OVERDUE_INTERVIEW_THRESHOLD) continue
    if (opts.dryRun) {
      sent++
      continue
    }
    const { created } = await createWorklogInterview({
      tenantId,
      employeeId: e.id,
      kind: "daily",
      trigger: "overdue_2days",
      refDates: fresh,
    })
    if (created) sent++
    else skipped++
  }
  return { date: today, sent, skipped }
}
