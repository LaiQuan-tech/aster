/**
 * leave_requests.statutory_split（migration 0150）的讀取。同一欄放三種資料，互不覆蓋：
 *   • relation：往生者與員工的關係（喪假）；
 *   • confirmed：員工確認過的拆分（statutory-leave-split.ts 核准時比對）；asked＝已通知員工確認的內容（避免重複通知）；
 *   • toLeaveTypeId／entries…：最終核准時實際改以事假計的逐日時數（StatutorySplitRecord）。
 * 寫入與沖回在 statutory-leave-split.ts；這裡只有解析，給月結、年度請假表、核銷頁用。
 */
import { bereavementRelation, type BereavementRelation, type StatutoryLeaveKind } from "@hr/rules"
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

/** 員工確認過的拆分。 */
export interface SplitConfirmation {
  at: string
  byEmpId: string
  toLeaveTypeId: string
  entries: Array<{ date: string; hours: number }>
  hours: number
}

export interface SplitMeta {
  relation?: BereavementRelation
  confirmed?: SplitConfirmation
  /** 已通知員工確認的拆分內容（splitKey）。 */
  asked?: string
}

const isObject = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === "object" && !Array.isArray(raw)
const parseEntries = (raw: unknown): Array<{ date: string; hours: number }> =>
  (Array.isArray(raw) ? (raw as Array<{ date?: unknown; hours?: unknown } | null>) : [])
    .filter((e): e is { date: string; hours: unknown } => !!e && typeof e.date === "string" && Number(e.hours) > 0)
    .map((e) => ({ date: e.date, hours: Number(e.hours) }))

export function parseSplitMeta(raw: unknown): SplitMeta {
  if (!isObject(raw)) return {}
  const relation = bereavementRelation(raw.relation)?.value
  const c = isObject(raw.confirmed) ? raw.confirmed : null
  const entries = parseEntries(c?.entries)
  return {
    ...(relation ? { relation } : {}),
    ...(c && typeof c.toLeaveTypeId === "string"
      ? {
          confirmed: {
            at: String(c.at ?? ""),
            byEmpId: String(c.byEmpId ?? ""),
            toLeaveTypeId: c.toLeaveTypeId,
            entries,
            hours: round2(entries.reduce((s, e) => s + e.hours, 0)),
          },
        }
      : {}),
    ...(typeof raw.asked === "string" ? { asked: raw.asked } : {}),
  }
}

/** 拆分內容的比對鍵：轉到哪個假別、哪幾天、各幾小時。 */
export function splitKey(s: { toLeaveTypeId: string; entries: Array<{ date: string; hours: number }> }): string {
  return `${s.toLeaveTypeId}|${[...s.entries].sort((a, b) => (a.date < b.date ? -1 : 1)).map((e) => `${e.date}:${round2(e.hours)}`).join(",")}`
}

/** 讀已核准的拆段；沒有（含只有關係／確認紀錄）→ null。 */
export function parseStatutorySplit(raw: unknown): StatutorySplitRecord | null {
  if (!isObject(raw)) return null
  const r = raw as Partial<StatutorySplitRecord>
  if (typeof r.toLeaveTypeId !== "string" || !Array.isArray(r.entries)) return null
  const entries = parseEntries(r.entries)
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
