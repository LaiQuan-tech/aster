import { localDateKey } from "../lib/tz.js"
import { resolveHours } from "./ledger.js"

/**
 * 一張假單逐日的時數（租戶時區）。有逐日時段 → 照各段；沒有（舊資料、非網頁送出）→ 從起日起每個平日最多
 * hoursPerDay 小時依序攤，超出迄日的餘數算在最後一天。
 */
export function spreadLeaveHours(
  req: { hours: string | number | null; start_at: string; end_at: string; segments?: unknown },
  tz: string,
  hoursPerDay: number,
): Map<string, number> {
  const round2 = (n: number) => Math.round(n * 100) / 100
  const out = new Map<string, number>()
  for (const s of Array.isArray(req.segments) ? (req.segments as Array<Record<string, unknown> | null>) : []) {
    const h = Number(s?.hours)
    if (s && typeof s.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && h > 0) out.set(s.date, round2((out.get(s.date) ?? 0) + h))
  }
  if (out.size > 0) return out

  const hpd = hoursPerDay > 0 ? hoursPerDay : 8
  const first = localDateKey(req.start_at, tz)
  const last = localDateKey(req.end_at, tz)
  let left = resolveHours(req)
  if (left <= 0) return out
  const dates: string[] = []
  for (let d = new Date(`${first}T00:00:00Z`); dates.length < 400; d.setUTCDate(d.getUTCDate() + 1)) {
    const key = d.toISOString().slice(0, 10)
    if (key > last) break
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.push(key)
  }
  if (dates.length === 0) dates.push(first)
  for (const d of dates) {
    const h = Math.min(hpd, left)
    if (h <= 0) break
    out.set(d, round2(h))
    left = round2(left - h)
  }
  const tail = dates[dates.length - 1]!
  if (left > 0) out.set(tail, round2((out.get(tail) ?? 0) + left))
  return out
}
