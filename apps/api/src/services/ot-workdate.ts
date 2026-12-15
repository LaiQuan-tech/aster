/**
 * 加班單的分鐘歸到哪個「出勤日」（2026-12-15 驗收 N1）：與 attendance_days 同口徑——跨夜的打卡段歸上班那天
 * （punch-pairing：cross-midnight pairs belong to the 'in' day），所以加班單也依「與哪個出勤日的打卡段重疊」歸日，
 * 不是照日曆日切。只有真的落在兩個不同出勤日的打卡段時才拆開（例如加班單跨 24 小時、隔天另有上班打卡）。
 * 沒有任何重疊（沒打卡、打卡在別的時段）→ 整張歸加班開始時間的本地日（舊行為）。
 *
 * 結算（settlement：每天的 compTimeMinutes）、核准入帳與結算對帳（ledger：補休目標值）共用這一支。
 */
import type { SupabaseClient } from "@supabase/supabase-js"
import { pairPunchesTz, type PairedDay, type PunchLike } from "./punch-pairing.js"
import { localDateKey } from "../lib/tz.js"

export interface WorkSpan {
  workDate: string
  inMs: number
  outMs: number
}

/** pairPunchesTz 的結果 → 打卡段（[in, out) 與所屬出勤日）。 */
export function workSpansOf(paired: Iterable<[string, PairedDay]>): WorkSpan[] {
  const out: WorkSpan[] = []
  for (const [date, day] of paired) {
    for (const seg of day.segments) {
      const inMs = new Date(seg.inAt).getTime()
      const outMs = new Date(seg.outAt).getTime()
      if (Number.isFinite(inMs) && Number.isFinite(outMs) && outMs > inMs) out.push({ workDate: seg.workDate || date, inMs, outMs })
    }
  }
  return out.sort((a, b) => a.inMs - b.inMs)
}

/**
 * 加班單 [start, end) 的 `minutes` 分鐘依出勤日分配：與各出勤日打卡段的重疊分鐘等比例分配（尾差給重疊最多的那天）。
 * 回傳依時間先後排序；第一個就是這張單的「歸屬出勤日」（加班開始落在的那天）。
 */
export function allocateOtToWorkDates(
  r: { start_at: string; end_at: string },
  minutes: number,
  spans: readonly WorkSpan[],
  tz: string,
): Array<[string, number]> {
  const s = new Date(r.start_at).getTime()
  const e = new Date(r.end_at).getTime()
  const overlap = new Map<string, number>()
  const order: string[] = []
  if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
    for (const sp of spans) {
      const o = Math.min(e, sp.outMs) - Math.max(s, sp.inMs)
      if (o <= 0) continue
      if (!overlap.has(sp.workDate)) order.push(sp.workDate)
      overlap.set(sp.workDate, (overlap.get(sp.workDate) ?? 0) + o)
    }
  }
  const total = [...overlap.values()].reduce((a, b) => a + b, 0)
  if (order.length === 0 || total <= 0) return [[localDateKey(r.start_at, tz), minutes]]
  if (order.length === 1) return [[order[0]!, minutes]]
  const out: Array<[string, number]> = order.map((d) => [d, Math.round((minutes * overlap.get(d)!) / total)])
  const drift = minutes - out.reduce((a, [, m]) => a + m, 0)
  if (drift !== 0) {
    let max = 0
    for (let i = 1; i < out.length; i += 1) if (overlap.get(out[i]![0])! > overlap.get(out[max]![0])!) max = i
    out[max]![1] += drift
  }
  return out.filter(([, m]) => m > 0)
}

/** 這張單的分配中「非特休出勤日」的分鐘（轉補休的部分；特休出勤日那段付現）。結算 flags 與補休帳目標值同一口徑。 */
export function nonPtoCompMinutes(alloc: ReadonlyArray<[string, number]>, isPto: (date: string) => boolean): number {
  return alloc.reduce((acc, [d, m]) => acc + (isPto(d) ? 0 : m), 0)
}

/**
 * 讀某位員工在 [startIso, endIso) 前後各一天的打卡，配對成打卡段（核准入帳、補休對帳用；結算本身已有，直接傳）。
 * 讀不到 → 空陣列（allocateOtToWorkDates 退回「開始時間的本地日」）。
 */
export async function loadWorkSpans(
  supabase: SupabaseClient,
  tenantId: string,
  employeeId: string,
  startIso: string,
  endIso: string,
  tz: string,
): Promise<WorkSpan[]> {
  const from = new Date(new Date(startIso).getTime() - 36 * 3_600_000).toISOString()
  const to = new Date(new Date(endIso).getTime() + 36 * 3_600_000).toISOString()
  const { data, error } = await supabase
    .from("punch_records")
    .select("employee_id, type, punch_at")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .gte("punch_at", from)
    .lt("punch_at", to)
    .order("punch_at", { ascending: true })
  if (error || !data) return []
  return workSpansOf(pairPunchesTz(data as PunchLike[], tz))
}
