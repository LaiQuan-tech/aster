import { flexShiftDef, resolveDefaultLunch } from "@hr/rules"
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { addDaysKey, dayWindowUtc, localDateKey, localParts, todayKey, zonedTimeToUtc, type DateKey } from "../lib/tz.js"
import { dayTypeForDayMemoKey, loadDayTypeResolver } from "./day-type.js"
import { requestMemo } from "../lib/request-context.js"
import { loadShiftResolver } from "./employee-shifts.js"
import { loadRuleConfigFor } from "./payroll-inputs.js"
import { pairPunchesTz } from "./punch-pairing.js"
import { lateMinutesForArrival, type ArrivalLateness } from "./settlement.js"

/**
 * 補卡規則（2026-12-10 會議）。
 *
 * 上班補卡：以「申請送出時間」當上班點、不上溯到 09:00——
 *   • 當日送的 → 時間由後端取送出當下，前端送什麼都不採用（timeSource='submission'）。
 *   • 隔日以後補前一天的 → 送出時間不可能是那天的上班點，員工填實際時間，標示「事後補卡」（timeSource='backfill'），
 *     簽核畫面同時顯示送出時間與填寫時間。
 *   • 當日但**今天已經打過下班卡、沒有上班卡** → 送出時間會落在下班之後，配不成一段出勤；
 *     視同事後補卡（員工填時間、同樣標示、由主管判斷）。
 *   • 同一張單的下班時間不晚於上班時間（當日上班以送出時間計）→ 回 400 fix_punch_out_before_in，請員工分開送。
 *     （前一晚加班跨午夜的下班卡屬於前一個出勤日，不算今天的下班卡。）
 *   • 同一天已有待簽核的上班補卡 → 回 409 fix_punch_duplicate_pending，不重複建單。
 * 下班補卡：不可填未來的時間（回 400 fix_punch_future_time）；預設帶員工本人班別的下班時間；沒班別＝當天上班時間往後滿 8 小時（碰到午休順延）；都沒有才 18:00。
 * HR 手動補登（POST /punch/manual）不走這裡、不受限。已送出的舊單沒有 timeSource，核准時照單上的時間，不變。
 */

export type FixPunchTimeSource = "submission" | "backfill"

/** 補卡單的一段（leave_requests.segments jsonb）。 */
export interface FixPunchSegment {
  date: string
  startTime: string
  endTime: string
  hours: number
  type?: string
  /** 上班補卡才有：時間是送出當下，還是員工填的（事後補卡）。 */
  timeSource?: FixPunchTimeSource
  /** 遲到理由與送出當下算出的遲到分鐘（核准時寫進 late_reports）。 */
  lateReason?: string
  lateMinutes?: number
  lateThreshold?: string | null
}

const pad2 = (n: number) => String(n).padStart(2, "0")
const hmOf = (minutes: number) => `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`
const minutesOf = (hm: string) => {
  const [h, m] = hm.split(":").map(Number)
  return h * 60 + m
}

export const DEFAULT_OUT_TIME = "18:00"
const LAST_MINUTE = 23 * 60 + 59

export type OutDefaultSource = "shift" | "punch_in" | "fallback"

/** 純函式：下班補卡的預設時間（規則見檔頭）。 */
export function defaultOutTime(input: {
  /** 員工本人當天的班別下班時間 HH:MM（排班／個人預設班別）；沒有＝null。 */
  shiftEnd: string | null
  /** 當天第一張上班卡（租戶時區的 HH:MM；沒有＝null）。 */
  firstIn: string | null
  /** 彈性上班最早起算（早於它的分鐘不算工時）；沒有彈性＝null。 */
  startFrom: string | null
  /** 正常工時（分；不含午休）。 */
  workMinutes: number
  lunch: { start: string; minutes: number }
}): { time: string; source: OutDefaultSource } {
  if (input.shiftEnd) return { time: input.shiftEnd.slice(0, 5), source: "shift" }
  if (input.firstIn) {
    const start = Math.max(minutesOf(input.firstIn), input.startFrom ? minutesOf(input.startFrom) : 0)
    let end = start + input.workMinutes
    const lunchStart = minutesOf(input.lunch.start)
    const lunchEnd = lunchStart + input.lunch.minutes
    if (start < lunchEnd && end > lunchStart) end += lunchEnd - Math.max(start, lunchStart)
    return { time: hmOf(Math.min(end, LAST_MINUTE)), source: "punch_in" }
  }
  return { time: DEFAULT_OUT_TIME, source: "fallback" }
}

/** 當天（租戶時區）真的打過的上班／下班卡；配到前一天上班卡的下班卡（跨午夜）屬於前一個出勤日，不列入。 */
async function dayPunches(tenantId: string, employeeId: string, date: DateKey, tz: string): Promise<Array<{ type: string; punch_at: string }>> {
  const { startIso } = dayWindowUtc(addDaysKey(date, -1), tz)
  const { endIso } = dayWindowUtc(date, tz)
  const { data, error } = await supabaseAdmin
    .from("punch_records")
    .select("type, punch_at")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .in("type", ["in", "out"])
    .gte("punch_at", startIso)
    .lt("punch_at", endIso)
    .order("punch_at", { ascending: true })
  if (error) throw new Error(`fix-punch (punch_records): ${error.message}`)
  const rows = (data ?? []) as Array<{ type: string; punch_at: string }>
  // 與結算同一支配對（上下班卡歸屬上班那天）。
  const previous = pairPunchesTz(rows, tz).get(addDaysKey(date, -1))
  const ownedByPrevious = new Set((previous?.segments ?? []).map((s) => new Date(s.outAt).getTime()))
  return rows.filter((p) => localDateKey(p.punch_at, tz) === date && !(p.type === "out" && ownedByPrevious.has(new Date(p.punch_at).getTime())))
}

/** 本人這一天是否已有待簽核的上班補卡。沒有卡別的舊單：start_at 就是上班時間（ledger.fixPunchCandidates）。 */
async function hasPendingInFix(tenantId: string, employeeId: string, date: DateKey, tz: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("leave_requests")
    .select("start_at, segments")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("kind", "fix_punch")
    .eq("status", "pending")
    .is("deleted_at", null)
    .gte("end_at", dayWindowUtc(addDaysKey(date, -1), tz).startIso)
    .lt("start_at", dayWindowUtc(addDaysKey(date, 1), tz).endIso)
  if (error) throw new Error(`fix-punch (pending): ${error.message}`)
  return ((data ?? []) as Array<{ start_at: string; segments: FixPunchSegment[] | null }>).some((r) => {
    const typed = (r.segments ?? []).filter((s) => !!s.type)
    if (typed.length === 0) return localDateKey(r.start_at, tz) === date
    return typed.some((s) => s.type === "in" && s.date === date)
  })
}

/** 純函式：這天的上班補卡採送出時間還是員工填的時間。 */
export function inTimeSourceFor(input: { date: DateKey; today: DateKey; punches: ReadonlyArray<{ type: string }> }): FixPunchTimeSource {
  if (input.date !== input.today) return "backfill"
  const hasIn = input.punches.some((p) => p.type === "in")
  const hasOut = input.punches.some((p) => p.type === "out")
  return hasOut && !hasIn ? "backfill" : "submission"
}

export interface FixPunchContext {
  date: DateKey
  today: DateKey
  /** 上班補卡：submission＝時間由系統取送出當下（唯讀）；backfill＝員工填實際時間、標示事後補卡。 */
  inTimeSource: FixPunchTimeSource
  /** 下班補卡的預設時間與來源。 */
  outDefault: string
  outDefaultSource: OutDefaultSource
}

/** GET /requests/fix-punch-context：補卡表單要的規則（本人）。 */
export async function loadFixPunchContext(tenantId: string, employeeId: string, date: DateKey, now = new Date()): Promise<FixPunchContext> {
  const tz = await getTenantTimezone(tenantId)
  const today = todayKey(tz, now)
  const [punches, dayTypes, resolver, { rules }] = await Promise.all([
    dayPunches(tenantId, employeeId, date, tz),
    requestMemo(dayTypeForDayMemoKey(tenantId, employeeId, date), () =>
      loadDayTypeResolver({ tenantId, from: date, to: date, employeeIds: [employeeId] }),
    ),
    loadShiftResolver({ tenantId, from: date, to: date, employeeIds: [employeeId] }),
    loadRuleConfigFor(tenantId, date.slice(0, 7)),
  ])
  const resolved = resolver.forDay(employeeId, date, dayTypes.forDay(employeeId, date))
  const firstIn = punches.find((p) => p.type === "in")
  const parts = firstIn ? localParts(firstIn.punch_at, tz) : null
  const flex = resolved.unscheduledPartTime ? null : (flexShiftDef(rules, date)?.flex ?? null)
  const out = defaultOutTime({
    shiftEnd: resolved.shift?.end ?? null,
    firstIn: parts ? `${pad2(parts.hh)}:${pad2(parts.mm)}` : null,
    startFrom: flex?.startFrom ?? null,
    workMinutes: Math.round(rules.payroll.dailyRegularHours * 60),
    lunch: resolveDefaultLunch(rules),
  })
  return {
    date,
    today,
    inTimeSource: inTimeSourceFor({ date, today, punches }),
    outDefault: out.time,
    outDefaultSource: out.source,
  }
}

export type FixPunchPrepared =
  | {
      ok: true
      startAt: string
      endAt: string
      segments: FixPunchSegment[] | undefined
      /** 需要遲到理由卻沒帶（呼叫端決定要不要擋：個人開關「不提示遲到理由」）。 */
      lateness: (ArrivalLateness & { punchTime: string }) | null
    }
  | {
      ok: false
      error: "fix_punch_future_date" | "fix_punch_future_time" | "fix_punch_out_before_in" | "fix_punch_duplicate_pending"
      message: string
    }

/**
 * POST /requests（kind='fix_punch'）送出時的整理：上班補卡依規則改寫時間、標示來源、算遲到。
 * 沒有上班段的單（下班、休息、外出補卡）只檢查時間不是未來，其餘原樣回傳。
 */
export async function prepareFixPunch(input: {
  tenantId: string
  employeeId: string
  startAt: string
  endAt: string
  segments: FixPunchSegment[] | undefined
  now?: Date
}): Promise<FixPunchPrepared> {
  const { tenantId, employeeId } = input
  const now = input.now ?? new Date()
  const tz = await getTenantTimezone(tenantId)
  const today = todayKey(tz, now)
  const hmAt = (at: string | Date) => {
    const p = localParts(at, tz)
    return { date: p.date, hm: `${pad2(p.hh)}:${pad2(p.mm)}` }
  }

  // 沒帶卡別的舊式單（start_at＝上班、end_at 較晚＝下班；見 ledger.fixPunchCandidates）→ 轉成同樣意思的明確段落。
  const typed = (input.segments ?? []).some((s) => !!s.type)
  let segments: FixPunchSegment[]
  if (typed) segments = (input.segments ?? []).map((s) => ({ ...s }))
  else {
    const s = hmAt(input.startAt)
    segments = [{ date: s.date, startTime: s.hm, endTime: s.hm, hours: 0, type: "in" }]
    if (new Date(input.endAt).getTime() > new Date(input.startAt).getTime()) {
      const e = hmAt(input.endAt)
      segments.push({ date: e.date, startTime: e.hm, endTime: e.hm, hours: 0, type: "out" })
    }
  }
  // 用戶端不可自己宣稱來源或遲到分鐘。
  for (const s of segments) {
    delete s.timeSource
    delete s.lateMinutes
    delete s.lateThreshold
    delete s.lateReason
  }
  const ins = segments.filter((s) => s.type === "in")
  const timeOf = (s: FixPunchSegment) => zonedTimeToUtc(s.date, Number(s.startTime.slice(0, 2)), Number(s.startTime.slice(3, 5)), tz).getTime()
  // 還沒發生的時間不能補（當日上班段稍後改成送出當下，這裡不看；上班段的未來日期由下面擋）。
  if (segments.some((s) => s.type && s.type !== "in" && timeOf(s) > now.getTime()) || (ins.length === 0 && new Date(input.endAt).getTime() > now.getTime())) {
    return { ok: false, error: "fix_punch_future_time", message: "補卡時間不可以是未來；下班補卡請在實際下班後再送出" }
  }
  if (ins.length === 0) return { ok: true, startAt: input.startAt, endAt: input.endAt, segments: input.segments, lateness: null }

  if (ins.some((s) => s.date > today)) {
    return { ok: false, error: "fix_punch_future_date", message: "上班補卡的日期不可以是未來" }
  }

  for (const date of new Set(ins.map((s) => s.date))) {
    if (await hasPendingInFix(tenantId, employeeId, date, tz)) {
      return { ok: false, error: "fix_punch_duplicate_pending", message: `${date} 已有一張待簽核的上班補卡，不用重複送出；要修改請先撤回那一張` }
    }
  }

  let submitted = false
  let lateness: (ArrivalLateness & { punchTime: string }) | null = null
  for (const seg of ins) {
    const punches = await dayPunches(tenantId, employeeId, seg.date, tz)
    seg.timeSource = inTimeSourceFor({ date: seg.date, today, punches })
    if (seg.timeSource === "submission") {
      seg.startTime = hmAt(now).hm
      seg.endTime = seg.startTime
      submitted = true
    } else if (timeOf(seg) > now.getTime()) {
      return { ok: false, error: "fix_punch_future_time", message: "補卡時間不可以是未來" }
    }
    // 遲到只看當天第一張上班卡（與正常打卡同一套）：已有更早的上班卡 → 不判。
    const at = zonedTimeToUtc(seg.date, Number(seg.startTime.slice(0, 2)), Number(seg.startTime.slice(3, 5)), tz)
    const earlier = punches.some((p) => p.type === "in" && new Date(p.punch_at).getTime() <= at.getTime())
    if (earlier || lateness) continue
    try {
      const l = await lateMinutesForArrival({ tenantId, employeeId, arrivalAt: at })
      if (l.lateMinutes > 0) {
        lateness = { ...l, punchTime: seg.startTime }
        seg.lateMinutes = l.lateMinutes
        seg.lateThreshold = l.threshold
      }
    } catch (err) {
      logger.warn({ err, tenantId, employeeId }, "fix-punch: late check failed — request allowed without late reason")
    }
  }

  const outs = segments.filter((s) => s.type === "out")
  for (const i of ins) {
    if (outs.some((o) => o.date === i.date && o.startTime <= i.startTime)) {
      return {
        ok: false,
        error: "fix_punch_out_before_in",
        message:
          i.timeSource === "submission"
            ? `當日上班補卡以送出時間（${i.startTime}）為上班時間，同一張單的下班時間不可早於它；請分開送出`
            : "下班時間必須晚於上班時間",
      }
    }
  }

  let startAt = input.startAt
  let endAt = input.endAt
  if (submitted || !typed) {
    const times = segments.map(timeOf)
    startAt = new Date(Math.min(...times)).toISOString()
    endAt = new Date(Math.max(...times)).toISOString()
  }
  return { ok: true, startAt, endAt, segments, lateness }
}

/** 把遲到理由掛到算出遲到的那一段（核准時寫 late_reports 用）。 */
export function withLateReason(segments: FixPunchSegment[] | undefined, reason: string): FixPunchSegment[] | undefined {
  return segments?.map((s) => (s.lateMinutes ? { ...s, lateReason: reason } : s))
}

/** 給簽核者的補卡說明：「上班補卡 12/09 09:05（事後補卡，員工填寫）」；沒有上班段＝null。 */
export function fixPunchNote(segments: FixPunchSegment[] | undefined): string | null {
  const seg = segments?.find((s) => s.type === "in" && s.timeSource)
  if (!seg) return null
  const base =
    seg.timeSource === "submission"
      ? `上班時間 ${seg.startTime}＝申請送出時間`
      : `事後補卡：上班時間 ${seg.startTime} 為員工填寫，非送出時間`
  return seg.lateReason ? `${base}；遲到 ${seg.lateMinutes} 分，原因：${seg.lateReason}` : base
}
