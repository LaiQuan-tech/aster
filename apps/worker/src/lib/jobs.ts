import type { JobsOptions } from "bullmq";

/**
 * 排程表（單一來源）：每支排程的 cron、所在 queue、API 端點、逾時、重試次數。
 *
 * - 兩個 queue：`attendance`（長 job：結算、月表、月度快照…）與 `notifications`（每 5 分鐘派送）。
 *   各自一個 Worker，月初快照跑幾個小時也不會擋住通知派送。
 * - 每個 fetch 都有 AbortSignal.timeout：API 在 Vercel，maxDuration 60 秒，逾時一律 > 60 秒。
 *   逾時 → 丟錯 → job failed → 依 attempts 退避重試，不會讓 worker 永久卡住。
 * - attempts 只給 API 端註明冪等的 job；deliver-pending 不重試（5 分鐘後下一輪本來就會再跑，
 *   且重試可能跟還在 Vercel 上跑的上一個 request 重疊，造成重複寄送）。
 */

export const ATTENDANCE_QUEUE = "attendance";
export const NOTIFICATIONS_QUEUE = "notifications";
export type QueueName = typeof ATTENDANCE_QUEUE | typeof NOTIFICATIONS_QUEUE;

/** 已完成保留最近 1000 筆或 7 天、失敗保留最近 1000 筆或 30 天（先到者為準）。 */
export const RETENTION: Pick<JobsOptions, "removeOnComplete" | "removeOnFail"> = {
  removeOnComplete: { age: 7 * 86_400, count: 1000 },
  removeOnFail: { age: 30 * 86_400, count: 1000 },
};

const DEFAULT_TIMEOUT_MS = 90_000;
const RETRY: JobsOptions = { attempts: 3, backoff: { type: "exponential", delay: 60_000 } };

type JobData = Record<string, unknown> | undefined;

export interface ScheduledJob {
  id: string;
  queue: QueueName;
  pattern: string;
  data: Record<string, unknown>;
  endpoint: string;
  timeoutMs: number;
  opts: JobsOptions;
  body: (data: JobData) => Record<string, unknown>;
}

const str = (d: JobData, k: string) => (typeof d?.[k] === "string" ? { [k]: d[k] as string } : {});
const dateOnly = (d: JobData) => str(d, "date");

export const SCHEDULED_JOBS: ScheduledJob[] = [
  // 每日結算：這支只是「扇出」——向 API 取租戶清單，每個租戶各排一個 DAILY_SETTLE_TENANT job。
  { id: "daily-attendance-settle", queue: ATTENDANCE_QUEUE, pattern: "0 2 * * *", data: {},
    endpoint: "/internal/attendance/daily-settle/plan", timeoutMs: 30_000, opts: RETRY, body: dateOnly },
  { id: "deliver-pending-notifications", queue: NOTIFICATIONS_QUEUE, pattern: "*/5 * * * *", data: { limit: 50 },
    endpoint: "/internal/notifications/deliver-pending", timeoutMs: 60_000, opts: { attempts: 1 },
    body: (d) => ({ limit: typeof d?.limit === "number" ? d.limit : 50 }) },
  { id: "detect-and-notify-attendance", queue: ATTENDANCE_QUEUE, pattern: "0 3 * * *", data: { anomalyDays: 7 },
    endpoint: "/internal/attendance/detect-and-notify", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY,
    body: (d) => ({ ...dateOnly(d), anomalyDays: typeof d?.anomalyDays === "number" ? d.anomalyDays : 7 }) },
  // 自動封存終止已久的專案（門檻是「月」，排在出勤那幾支之後）。
  { id: "auto-archive-projects", queue: ATTENDANCE_QUEUE, pattern: "0 4 * * *", data: {},
    endpoint: "/internal/projects/auto-archive", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY, body: dateOnly },
  // 每月 1 日 05:00：所有租戶上個月的出勤月表草稿（排在每日結算之後）。
  { id: "generate-attendance-sheets", queue: ATTENDANCE_QUEUE, pattern: "0 5 1 * *", data: {},
    endpoint: "/internal/attendance-sheets/generate", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY,
    body: (d) => str(d, "period") },
  // 每月 1 日 06:00 月度快照（分頁續打，見 runMonthlySnapshot）。重試＝新一輪（新的 run 資料夾），只重試一次。
  { id: "monthly-snapshot", queue: ATTENDANCE_QUEUE, pattern: "0 6 1 * *", data: {},
    endpoint: "/internal/backups/monthly-snapshot", timeoutMs: DEFAULT_TIMEOUT_MS,
    opts: { attempts: 2, backoff: { type: "fixed", delay: 5 * 60_000 } }, body: () => ({}) },
  // 每月 1 日 06:30 專案明細備份（接在 06:00 全表快照之後）：全專案明細 Excel 總表＋
  // JSON 快照＋備份紀錄（sql/0207）。API 端冪等（同月已有 auto 完成紀錄就略過），可重試。
  // 部署提醒：worker 在 Railway、不是 GitHub 自動部署，改完要手動 `railway up -s worker -c`。
  { id: "monthly-project-backup", queue: ATTENDANCE_QUEUE, pattern: "30 6 1 * *", data: {},
    endpoint: "/internal/project-backups/monthly", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY, body: () => ({}) },
  // 特休週年制年度給假：01:30，排在每日結算之前；service 冪等。基準日這支叫 asOf。
  { id: "annual-leave-grant", queue: ATTENDANCE_QUEUE, pattern: "30 1 * * *", data: {},
    endpoint: "/internal/leave/annual-grant", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY, body: (d) => str(d, "asOf") },
  // 國定假日年度匯入：只建草稿、從不自動核准。
  { id: "holiday-calendar-import", queue: ATTENDANCE_QUEUE, pattern: "30 7 * * *", data: {},
    endpoint: "/internal/calendar/holiday-import", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY,
    body: (d) => ({ ...dateOnly(d), ...(d?.force === true ? { force: true } : {}) }) },
  // 每日待辦摘要、專案任務到期提醒（2026-12-28）：租戶開關 features.scheduledNotices 預設關，沒開 API 回 skipped；同日去重。
  { id: "daily-digest", queue: ATTENDANCE_QUEUE, pattern: "30 8 * * *", data: {},
    endpoint: "/internal/daily-digest", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY, body: () => ({}) },
  { id: "project-task-reminders", queue: ATTENDANCE_QUEUE, pattern: "40 8 * * *", data: {},
    endpoint: "/internal/project-tasks/reminders", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY, body: () => ({}) },
  // 公務車到期提醒：API 以 vehicle_reminder_log 去重。
  { id: "vehicle-reminders", queue: ATTENDANCE_QUEUE, pattern: "0 8 * * *", data: {},
    endpoint: "/internal/vehicles/reminders", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY, body: dateOnly },
  // 工作日誌：週二 12:00 週計畫提醒；每日 07:30 缺寫掃描（同人同週／同段只發一次）。
  { id: "worklog-weekly-reminder", queue: ATTENDANCE_QUEUE, pattern: "0 12 * * 2", data: {},
    endpoint: "/internal/worklog/weekly-reminder", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY, body: dateOnly },
  { id: "worklog-overdue-scan", queue: ATTENDANCE_QUEUE, pattern: "30 7 * * *", data: {},
    endpoint: "/internal/worklog/overdue-scan", timeoutMs: DEFAULT_TIMEOUT_MS, opts: RETRY, body: dateOnly },
  // 未打卡提醒：每 5 分鐘觸發，到點與去重由 API 判斷（後台可調時間）；與 Vercel Cron 同時跑也只發一次。
  { id: "punch-reminders", queue: ATTENDANCE_QUEUE, pattern: "*/5 * * * *", data: {},
    endpoint: "/internal/attendance/punch-reminders", timeoutMs: DEFAULT_TIMEOUT_MS,
    opts: { attempts: 2, backoff: { type: "fixed", delay: 60_000 } }, body: () => ({}) },
];

/** 每日結算的單租戶 job（由 daily-attendance-settle 扇出，不是排程）。 */
export const DAILY_SETTLE_TENANT = "daily-attendance-settle-tenant";
const DAILY_SETTLE_ENDPOINT = "/internal/attendance/daily-settle";

/**
 * 已停用的排程 id（2026-10-26 生日紅包、2026-10-27 專案示警功能移除）。Redis 裡可能還留著舊的 repeat 設定，
 * 啟動時一律清掉。
 */
export const RETIRED_SCHEDULER_IDS = ["birthday-reminder", "project-alerts"];

/** 月度快照續打次數上限（防迴圈跑不完）。 */
export const MONTHLY_SNAPSHOT_MAX_CALLS = 300;

export function jobOptions(base: JobsOptions): JobsOptions {
  return { ...RETENTION, ...base };
}

export interface PostResult {
  status: number;
  ok: boolean;
  text: string;
  payload: unknown;
}

export async function postInternal(
  baseUrl: string,
  token: string,
  endpoint: string,
  body: unknown,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<PostResult> {
  let response: Response;
  let text: string;
  try {
    // 連 body 一起讀完才算完成：signal 也涵蓋讀 response body 的時間。
    response = await fetchImpl(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-job-token": token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new Error(`${endpoint} timed out after ${timeoutMs}ms`);
    }
    throw err;
  }
  let payload: unknown = text;
  try {
    payload = JSON.parse(text);
  } catch {
    /* keep text payload */
  }
  return { status: response.status, ok: response.ok, text, payload };
}

export interface ProcessorDeps {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** 把扇出的單租戶 job 排進 attendance queue。 */
  enqueue: (jobs: Array<{ name: string; data: Record<string, unknown>; opts: JobsOptions }>) => Promise<unknown>;
  /** 每次 API 呼叫前後回報進度（health 依此判斷是否卡住）。 */
  onProgress?: () => void;
  log: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void; debug: (obj: object, msg: string) => void };
  /** 測試用：覆寫逾時。 */
  timeoutOverrideMs?: number;
}

interface JobLike {
  id?: string;
  name: string;
  data: JobData;
}

const BY_ID = new Map(SCHEDULED_JOBS.map((j) => [j.id, j]));

export function settleTenantJobId(date: string, tenantId: string): string {
  // BullMQ 自訂 jobId 不可含 ':'。同一天同租戶只排一次（重跑扇出不會疊出重複 job）。
  return `daily-settle-${date}-${tenantId}`;
}

export async function processJob(job: JobLike, deps: ProcessorDeps): Promise<unknown> {
  const call = async (endpoint: string, body: unknown, timeoutMs: number) => {
    deps.onProgress?.();
    try {
      return await postInternal(deps.baseUrl, deps.token, endpoint, body, deps.timeoutOverrideMs ?? timeoutMs, deps.fetchImpl);
    } finally {
      deps.onProgress?.();
    }
  };
  const mustOk = (r: PostResult, label: string) => {
    if (!r.ok) throw new Error(`${label} API failed ${r.status}: ${r.text.slice(0, 500)}`);
    return r.payload;
  };

  if (job.name === DAILY_SETTLE_TENANT) {
    const tenantId = job.data?.tenantId;
    const date = job.data?.date;
    if (typeof tenantId !== "string" || typeof date !== "string") {
      throw new Error(`${job.name} missing tenantId/date`);
    }
    const payload = mustOk(await call(DAILY_SETTLE_ENDPOINT, { date, tenantId }, DEFAULT_TIMEOUT_MS), `${job.name} ${tenantId}`);
    deps.log.info({ jobId: job.id, name: job.name, tenantId, date, result: payload }, `${job.name} completed`);
    return payload;
  }

  const spec = BY_ID.get(job.name);
  if (!spec) {
    // 絕不預設打任何端點：未知名稱可能是已移除功能殘留在 Redis 的舊排程。
    if (RETIRED_SCHEDULER_IDS.includes(job.name)) {
      deps.log.info({ jobId: job.id, name: job.name }, "retired job skipped (feature removed)");
    } else {
      deps.log.warn({ jobId: job.id, name: job.name }, "unknown job name skipped (no endpoint mapping)");
    }
    return undefined;
  }

  if (spec.id === "monthly-snapshot") return runMonthlySnapshot(job, spec, call, deps);

  const payload = mustOk(await call(spec.endpoint, spec.body(job.data), spec.timeoutMs), job.name);

  if (spec.id === "daily-attendance-settle") {
    const p = (payload ?? {}) as { date?: string; tenantIds?: string[] };
    if (typeof p.date !== "string" || !Array.isArray(p.tenantIds)) {
      throw new Error(`${job.name} plan returned unexpected payload`);
    }
    const date = p.date;
    await deps.enqueue(
      p.tenantIds.map((tenantId) => ({
        name: DAILY_SETTLE_TENANT,
        data: { date, tenantId },
        opts: jobOptions({ ...RETRY, jobId: settleTenantJobId(date, tenantId) }),
      })),
    );
    deps.log.info({ jobId: job.id, date, tenants: p.tenantIds.length }, `${job.name} fanned out per tenant`);
    return { date, tenants: p.tenantIds.length };
  }

  deps.log.info({ jobId: job.id, name: job.name, result: payload }, `${job.name} completed`);
  return payload;
}

/**
 * 月度快照分頁續打：API 回 nextTenantId/nextTable/nextOffset/nextRun 就原樣帶回去，直到 done。
 * 續打必須把上一段回的 `nextRun` 原樣帶回（契約見 apps/api/src/routes/internal-jobs.ts 檔頭）；
 * 換下一個租戶時 API 不回 `nextRun`（新一輪由 API 配號）→ 展開式剛好不帶 `run`。
 */
async function runMonthlySnapshot(
  job: JobLike,
  spec: ScheduledJob,
  call: (endpoint: string, body: unknown, timeoutMs: number) => Promise<PostResult>,
  deps: ProcessorDeps,
) {
  const singleTenant = typeof job.data?.tenantId === "string";
  let body: Record<string, unknown> = {
    ...str(job.data, "period"),
    ...(singleTenant ? { tenantId: job.data!.tenantId, allTenants: false } : {}),
  };
  let calls = 0;
  let rowsWritten = 0;
  let tablesCompleted = 0;
  const tenantsDone: Array<{ tenantId: string; run: number }> = [];
  for (;;) {
    calls += 1;
    const r = await call(spec.endpoint, body, spec.timeoutMs);
    if (!r.ok) throw new Error(`${job.name} API failed ${r.status} (call ${calls}): ${r.text.slice(0, 500)}`);
    const p = (r.payload ?? {}) as {
      done?: boolean; tenantId?: string | null; period?: string; run?: number; table?: string | null;
      rowsWritten?: number; tablesCompleted?: number; manifestPath?: string;
      nextTenantId?: string; nextTable?: string; nextOffset?: number; nextRun?: number;
    };
    rowsWritten += p.rowsWritten ?? 0;
    tablesCompleted += p.tablesCompleted ?? 0;
    if (p.manifestPath && p.tenantId) tenantsDone.push({ tenantId: p.tenantId, run: p.run ?? 0 });
    deps.log.debug(
      { jobId: job.id, call: calls, tenantId: p.tenantId, run: p.run, table: p.table, rowsWritten: p.rowsWritten, next: p.nextTable ?? p.nextTenantId ?? null },
      "monthly-snapshot step",
    );
    if (p.done) break;
    if (calls >= MONTHLY_SNAPSHOT_MAX_CALLS) {
      throw new Error(`${job.name} exceeded ${MONTHLY_SNAPSHOT_MAX_CALLS} calls without done (last tenant ${p.tenantId}, table ${p.nextTable ?? p.table})`);
    }
    body = {
      ...(p.period ? { period: p.period } : {}),
      tenantId: p.nextTenantId ?? p.tenantId,
      ...(p.nextTable ? { table: p.nextTable } : {}),
      ...(typeof p.nextOffset === "number" ? { offset: p.nextOffset } : {}),
      ...(typeof p.nextRun === "number" ? { run: p.nextRun } : {}),
      allTenants: !singleTenant,
    };
  }
  const summary = { calls, rowsWritten, tablesCompleted, tenants: tenantsDone };
  deps.log.info({ jobId: job.id, name: job.name, ...summary }, `${job.name} completed`);
  return summary;
}
