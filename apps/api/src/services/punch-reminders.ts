import { chunk } from "../lib/select-all-pages.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { dayWindowUtc, localParts, type DateKey } from "../lib/tz.js"
import { enqueue } from "./notify.js"
import { buildPunchOverview, type OverviewDay } from "./punch-overview.js"

/**
 * 未打卡每日提醒（2026-12-10 會議）：上班未打卡 10:05、11:00，下班未打卡 20:00（後台可調）。
 *
 * 誰要提醒——直接用後台「打卡總覽」的當日狀態（services/punch-overview.ts），不另寫一套口徑：
 *   上班：狀態＝未打卡（工作日、在職、已過應上班時間、沒有整天請假／出差／公出／在家上班單、不是公司放假；
 *         含彈性上班的人；兼職不排班者的狀態是「未排班」，不會出現在這裡）。
 *   下班：狀態＝上班中／未打下班卡，或整天未打卡；班別還沒下班的人（晚班、跨夜班）不提醒。出差／公出中不提醒。
 *   已經送出、待簽核的補卡單（同一種卡）→ 不再提醒。
 *
 * 觸發：每 5–15 分鐘打一次（Vercel Cron 或 worker 都行，可同時），由這裡判斷是否到點：
 *   到點後 45 分鐘內的第一次觸發會發；同一人同一天同一時段只發一次（punch_reminder_log 唯一索引），可重入。
 *
 * 預設關閉：管理員在「模組設定」打開（features.punchReminders.enabled === true）才會發，沒設定過的租戶一則都不發。
 * 打開後預設只發站內通知；Email／LINE 要另外勾（channels）。
 */
export interface PunchReminderSettings {
  enabled: boolean
  /** 上班未打卡的提醒時間（HH:MM，租戶時區）。 */
  inTimes: string[]
  /** 下班未打卡的提醒時間。 */
  outTime: string
  /** 不提醒的員工（例如不打卡的老闆）。 */
  excludeEmpIds: string[]
  /** 站內以外還要發哪些通道；預設空＝只發站內（不看 NOTIFICATION_DEFAULT_CHANNELS），管理員勾了才寄 Email／推 LINE。 */
  channels: Array<"email" | "line">
}

export const DEFAULT_PUNCH_REMINDERS: PunchReminderSettings = { enabled: false, inTimes: ["10:05", "11:00"], outTime: "20:00", excludeEmpIds: [], channels: [] }
/** 到點後多久內仍補發（排程晚到、漏一輪）。 */
export const REMINDER_WINDOW_MINUTES = 45

const HM = /^([01]\d|2[0-3]):[0-5]\d$/
const isHm = (v: unknown): v is string => typeof v === "string" && HM.test(v)
const minutesOf = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5))

/** 租戶設定 → 提醒設定（缺的、壞的用預設）。純函式。 */
export function resolvePunchReminders(features: unknown): PunchReminderSettings {
  const raw = (features as Record<string, unknown> | null)?.punchReminders
  const cfg = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const inTimes = Array.isArray(cfg.inTimes) ? Array.from(new Set(cfg.inTimes.filter(isHm))).sort() : null
  return {
    enabled: cfg.enabled === true,
    inTimes: inTimes && inTimes.length > 0 ? inTimes : [...DEFAULT_PUNCH_REMINDERS.inTimes],
    outTime: isHm(cfg.outTime) ? cfg.outTime : DEFAULT_PUNCH_REMINDERS.outTime,
    excludeEmpIds: Array.isArray(cfg.excludeEmpIds) ? cfg.excludeEmpIds.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase()) : [],
    channels: (["email", "line"] as const).filter((c) => Array.isArray(cfg.channels) && cfg.channels.includes(c)),
  }
}

export interface ReminderSlot {
  slot: string
  type: "in" | "out"
}

/** 現在到點的時段；上班的兩個時段都還在補發窗內時只取最晚那個（不會同時發兩則）。純函式。 */
export function dueSlots(settings: PunchReminderSettings, minutesOfDay: number): ReminderSlot[] {
  if (!settings.enabled) return []
  const due = (hm: string) => minutesOfDay >= minutesOf(hm) && minutesOfDay < minutesOf(hm) + REMINDER_WINDOW_MINUTES
  const out: ReminderSlot[] = []
  const lastIn = settings.inTimes.map((t, i) => ({ t, i })).filter(({ t }) => due(t)).pop()
  if (lastIn) out.push({ slot: `in${lastIn.i + 1}`, type: "in" })
  if (due(settings.outTime)) out.push({ slot: "out1", type: "out" })
  return out
}

/** 這天的狀態要不要提醒。純函式。 */
export function needsReminder(day: OverviewDay, type: "in" | "out", nowHm: string): boolean {
  if (day.dayType !== "workday") return false
  // 當天有核准的請假（含半天）不提醒：上午請假的人 10:05 本來就還沒來。
  if (day.leaveMinutes > 0) return false
  if (type === "in") return day.status === "absent"
  if (day.status !== "absent" && day.status !== "working" && day.status !== "missing_out") return false
  if (day.tags.some((t) => t.code === "business_trip" || t.code === "outing")) return false
  return !(day.shift.end && (day.shift.crossesMidnight || day.shift.end > nowHm))
}

/** 今天已送出、待簽核的補卡（員工|卡別）。 */
async function pendingFixPunches(tenantId: string, date: DateKey, tz: string): Promise<Set<string>> {
  const { startIso, endIso } = dayWindowUtc(date, tz)
  const { data, error } = await supabaseAdmin
    .from("leave_requests")
    .select("employee_id, segments")
    .eq("tenant_id", tenantId)
    .eq("kind", "fix_punch")
    .eq("status", "pending")
    .is("deleted_at", null)
    .gte("end_at", startIso)
    .lt("start_at", endIso)
  if (error) throw new Error(`punch-reminders (pending fix_punch): ${error.message}`)
  const out = new Set<string>()
  for (const r of (data ?? []) as Array<{ employee_id: string; segments: Array<{ date?: string; type?: string }> | null }>) {
    for (const s of r.segments ?? []) if (s.date === date && s.type) out.add(`${r.employee_id}|${s.type}`)
  }
  return out
}

export interface PunchReminderResult {
  date: DateKey
  slots: string[]
  sent: number
}

export async function runPunchReminders(tenantId: string, opts: { now?: Date; dryRun?: boolean } = {}): Promise<PunchReminderResult> {
  const now = opts.now ?? new Date()
  const tz = await getTenantTimezone(tenantId)
  const { date, hh, mm } = localParts(now, tz)
  const nowHm = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`punch-reminders (tenant): ${error.message}`)
  const settings = resolvePunchReminders(data?.features)
  // 沒到點就到此為止：每 5 分鐘觸發一次，絕大多數不必算出勤。
  const slots = dueSlots(settings, hh * 60 + mm)
  if (slots.length === 0) return { date, slots: [], sent: 0 }

  const [overview, pending] = await Promise.all([
    buildPunchOverview({ tenantId, from: date, to: date, employeeIds: null, includeIp: false, now }),
    pendingFixPunches(tenantId, date, tz),
  ])
  const exclude = new Set(settings.excludeEmpIds)
  let sent = 0
  for (const { slot, type } of slots) {
    const targets = overview.employees
      .filter((e) => !exclude.has(e.id.toLowerCase()) && !pending.has(`${e.id}|${type}`))
      .filter((e) => e.days.some((d) => d.date === date && needsReminder(d, type, nowHm)))
      .map((e) => e.id)
    for (const ids of chunk(targets, 100)) {
      if (opts.dryRun) {
        sent += ids.length
        continue
      }
      // 先佔位再發：同時跑兩個觸發也只有一個佔得到。
      const { data: claimed, error: claimErr } = await supabaseAdmin
        .from("punch_reminder_log")
        .upsert(
          ids.map((employeeId) => ({ tenant_id: tenantId, employee_id: employeeId, work_date: date, slot })),
          { onConflict: "tenant_id,employee_id,work_date,slot", ignoreDuplicates: true },
        )
        .select("employee_id")
      if (claimErr) throw new Error(`punch-reminders (claim): ${claimErr.message}`)
      const fresh = ((claimed ?? []) as Array<{ employee_id: string }>).map((r) => r.employee_id)
      if (fresh.length === 0) continue
      const n = await enqueue({
        tenantId,
        employeeIds: fresh,
        type: "punch_reminder",
        title: type === "in" ? "今天還沒有上班打卡" : "今天還沒有下班打卡",
        body:
          type === "in"
            ? "系統還沒有收到你今天的上班打卡。若已上班請立即打卡；忘記打卡請當天送出補卡申請（上班時間以送出時間認定）。今天請假請補送假單。"
            : "系統還沒有收到你今天的下班打卡。若已下班請送出下班補卡申請；若仍在工作，請在離開時打卡，並記得申請加班。",
        payload: { date, punchType: type, slot, recipientRole: "self", channels: settings.channels },
      })
      if (n === 0) {
        // 通知沒寫成 → 放掉佔位，下一輪再試。
        await supabaseAdmin.from("punch_reminder_log").delete().eq("tenant_id", tenantId).eq("work_date", date).eq("slot", slot).in("employee_id", fresh)
      }
      sent += n
    }
  }
  return { date, slots: slots.map((s) => s.slot), sent }
}
