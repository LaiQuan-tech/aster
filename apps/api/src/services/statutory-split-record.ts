/**
 * leave_requests.statutory_split（migration 0150）的讀取：超過法定額度、改以事假計的逐日時數。
 * 寫入與沖回在 statutory-leave-split.ts；這裡只有解析，給月結、年度請假表用。
 */
import type { StatutoryLeaveKind } from "@hr/rules"
import { columnsExist } from "../lib/schema-compat.js"

const round2 = (n: number) => Math.round(n * 100) / 100

export interface StatutorySplitRecord {
  kind: StatutoryLeaveKind
  toLeaveTypeId: string
  /** 超過額度、改以事假計的逐日時數。 */
  entries: Array<{ date: string; hours: number }>
  hours: number
  /** 已記到哪些事假餘額桶（沖回用）。 */
  debits: Array<{ bucketId: string; hours: number }>
}

/** 讀 leave_requests.statutory_split；格式不對 → null。 */
export function parseStatutorySplit(raw: unknown): StatutorySplitRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Partial<StatutorySplitRecord>
  if (typeof r.toLeaveTypeId !== "string" || !Array.isArray(r.entries)) return null
  const entries = r.entries.filter((e) => e && typeof e.date === "string" && Number(e.hours) > 0).map((e) => ({ date: e.date, hours: Number(e.hours) }))
  const debits = (Array.isArray(r.debits) ? r.debits : [])
    .filter((d) => d && typeof d.bucketId === "string" && Number(d.hours) > 0)
    .map((d) => ({ bucketId: d.bucketId, hours: Number(d.hours) }))
  return { kind: r.kind as StatutoryLeaveKind, toLeaveTypeId: r.toLeaveTypeId, entries, hours: round2(entries.reduce((s, e) => s + e.hours, 0)), debits }
}

export function leaveRequestsHaveStatutorySplit(): Promise<boolean> {
  return columnsExist("leave_requests", "statutory_split, statutory_event_date")
}

/** 把某天某假單的分鐘依拆段分成〔原假別、事假〕；over 會隨取用遞減（同一天可能有多段）。 */
export function takeSplitMinutes(over: Map<string, number>, date: string, minutes: number): number {
  const left = over.get(date) ?? 0
  const take = Math.min(minutes, left)
  if (take > 0) over.set(date, left - take)
  return take
}

/** 拆段的逐日「分鐘」。 */
export function splitMinutesByDate(raw: unknown): { toLeaveTypeId: string; minutes: Map<string, number> } | null {
  const r = parseStatutorySplit(raw)
  if (!r || r.entries.length === 0) return null
  const minutes = new Map<string, number>()
  for (const e of r.entries) minutes.set(e.date, (minutes.get(e.date) ?? 0) + Math.round(e.hours * 60))
  return { toLeaveTypeId: r.toLeaveTypeId, minutes }
}
