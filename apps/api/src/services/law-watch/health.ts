import { supabaseAdmin } from "../../lib/supabase.js"
import { logger } from "../../lib/logger.js"
import { CRON_RUN_ID, isDailySeason, lawWatchReady, taipeiDate, type SourceRow } from "./run.js"
import type { LawSnapshot } from "./parse.js"
import { LAW_SOURCES, type LawSource } from "./sources.js"

/**
 * 法規監測有沒有停擺。刻意不靠排程自己回報：排程沒跑、時間不足一直被延後，都從「多久沒成功」看出來，
 * 由「法規更新」頁與後台首頁（GET /dashboard/boss-summary）載入時檢查。
 */
const DAY = 86_400_000
/** 每天查的來源超過 3 天、每週查的超過 10 天沒有成功＝逾期。 */
export const OVERDUE_DAILY_DAYS = 3
export const OVERDUE_WEEKLY_DAYS = 10
/** 排程每天都會跑（沒有到期來源的日子也會留下執行時間）。 */
export const CRON_STALE_DAYS = 3
const NOTICE_TTL_MS = 10 * 60_000
/** 首頁最多等這麼久；逾時就先不顯示，1 分鐘後再試。 */
export const NOTICE_TIMEOUT_MS = 1_500
const NOTICE_RETRY_MS = 60_000

type Freshness = Pick<SourceRow, "last_success_at" | "created_at">

export const lawWatchEnabled = () => process.env.ENABLE_INTERNAL_JOBS === "true"

const olderThan = (iso: string, days: number, now: Date) => now.getTime() - Date.parse(iso) > days * DAY

export function isOverdue(row: Freshness | undefined, source: Pick<LawSource, "cadence">, now: Date): boolean {
  // 沒有列＝剛加入清單、還沒跑過第一次；排程停擺另由 cronStatus 判斷。
  if (!row) return false
  // 剛從每週改成每天的頭幾天（10 月初），仍用每週的期限。
  const daily =
    source.cadence === "daily" ||
    (source.cadence !== "weekly" && isDailySeason(taipeiDate(now)) && isDailySeason(taipeiDate(new Date(now.getTime() - OVERDUE_DAILY_DAYS * DAY))))
  return olderThan(row.last_success_at ?? row.created_at, daily ? OVERDUE_DAILY_DAYS : OVERDUE_WEEKLY_DAYS, now)
}

/** 每年出新表的來源：應該已經公布、清單裡卻還沒有的西元年度；沒有就 null。12/20 起看次年度，其餘看當年度。 */
export function awaitedYear(source: Pick<LawSource, "yearly">, snapshot: LawSnapshot | null | undefined, now: Date): number | null {
  if (!source.yearly || snapshot?.mode !== "additive") return null
  const today = taipeiDate(now)
  const year = Number(today.slice(0, 4)) + (today.slice(5) >= "12-20" ? 1 : 0)
  return snapshot.items.some((i) => Number(source.yearly!.exec(i.title)?.[1]) + 1911 === year) ? null : year
}

export interface CronStatus {
  /** ENABLE_INTERNAL_JOBS 是否開啟。 */
  enabled: boolean
  lastRunAt: string | null
  /** 太久沒執行（從沒執行過、且來源已建立超過期限也算）。 */
  stale: boolean
}

export async function cronStatus(rows: Iterable<Freshness>, now: Date): Promise<CronStatus> {
  const { data, error } = await supabaseAdmin.from("law_watch_locks").select("updated_at").eq("id", CRON_RUN_ID).maybeSingle()
  if (error) throw new Error(`law watch (cron status): ${error.message}`)
  const lastRunAt = (data as { updated_at: string } | null)?.updated_at ?? null
  const since = lastRunAt ?? [...rows].map((r) => r.created_at).sort()[0]
  return { enabled: lawWatchEnabled(), lastRunAt, stale: !!since && olderThan(since, CRON_STALE_DAYS, now) }
}

async function buildNotice(now: Date): Promise<string | null> {
  if (!(await lawWatchReady())) return null
  const { data, error } = await supabaseAdmin.from("law_watch_sources").select("id, last_success_at, created_at")
  if (error) throw new Error(`law watch (notice): ${error.message}`)
  const rows = new Map(((data ?? []) as Array<Freshness & { id: string }>).map((r) => [r.id, r]))
  const cron = await cronStatus(rows.values(), now)
  const overdue = LAW_SOURCES.filter((s) => isOverdue(rows.get(s.key), s, now)).length
  // 從沒執行過就直接提示，不等 3 天：密鑰沒設時排程永遠不會來。
  if (cron.lastRunAt && overdue === 0 && !cron.stale) return null
  const parts = [
    !cron.enabled ? `法規自動檢查已關閉${rows.size === 0 ? "、尚未檢查過" : ""}` : !cron.lastRunAt ? "法規自動檢查尚未執行過" : cron.stale ? "法規自動檢查已停擺" : null,
    overdue > 0 ? `${overdue} 個法規來源逾期未檢查` : null,
  ]
  const tail = rows.size === 0 || overdue > 0 ? "目前無法確認法規有沒有變動" : "請確認排程設定"
  return `${parts.filter(Boolean).join("，")}，${tail}`
}

let cached: { until: number; text: string | null } | null = null
export function resetLawWatchNoticeCache(): void {
  cached = null
}

/**
 * 後台首頁用的一句提示；正常回 null。每個執行個體 10 分鐘才查一次資料庫。
 * 查不到只記 log、太慢（超過 timeoutMs）就先不顯示，都不影響首頁。
 */
export async function lawWatchNotice(now: Date = new Date(), timeoutMs: number = NOTICE_TIMEOUT_MS): Promise<string | null> {
  const at = now.getTime()
  if (cached && at < cached.until) return cached.text
  const query = buildNotice(now).then(
    (text) => (cached = { until: at + NOTICE_TTL_MS, text }).text,
    (err: unknown) => {
      logger.warn({ err }, "law watch: 首頁逾期檢查失敗")
      return (cached = { until: at + NOTICE_RETRY_MS, text: cached?.text ?? null }).text
    },
  )
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      // 先記成「沒有」，接下來一分鐘的首頁都不必再等；查詢若之後完成會覆蓋。
      cached = { until: at + NOTICE_RETRY_MS, text: null }
      logger.warn({ timeoutMs }, "law watch: 首頁逾期檢查逾時，先不顯示")
      resolve(null)
    }, timeoutMs)
  })
  try {
    return await Promise.race([query, timeout])
  } finally {
    clearTimeout(timer)
  }
}
