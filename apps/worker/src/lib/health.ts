/**
 * Worker 健康狀態：不再一律回 200。
 *
 * - 每個 queue 記「目前執行中的 job 與最後一次進度時間」；每次 API 呼叫前後都會更新進度。
 *   每個 fetch 都有逾時（≤ 90 秒），所以超過 STALL_MS 沒有任何進度＝真的卡住了 → 503。
 *   月度快照會跑好幾個小時，但每一段呼叫都會更新進度，不會被誤判。
 * - Worker 沒在跑（被關掉／啟動失敗）或 Redis 連線已永久結束（status 'end'）→ 503。
 *   Redis 短暫重連（'reconnecting'）不算，避免網路抖一下就被平台重啟。
 */
export const STALL_MS = 10 * 60_000;

export interface ActiveJob {
  jobId: string | undefined;
  name: string;
  startedAt: number;
  lastProgressAt: number;
}

export class HealthTracker {
  private active = new Map<string, ActiveJob>();

  start(queue: string, jobId: string | undefined, name: string, now = Date.now()) {
    this.active.set(queue, { jobId, name, startedAt: now, lastProgressAt: now });
  }

  progress(queue: string, now = Date.now()) {
    const a = this.active.get(queue);
    if (a) a.lastProgressAt = now;
  }

  finish(queue: string) {
    this.active.delete(queue);
  }

  snapshot() {
    return Object.fromEntries(this.active);
  }

  stalled(now = Date.now(), stallMs = STALL_MS) {
    return [...this.active.entries()]
      .filter(([, a]) => now - a.lastProgressAt > stallMs)
      .map(([queue, a]) => ({ queue, jobId: a.jobId, name: a.name, idleMs: now - a.lastProgressAt }));
  }
}

export interface HealthInput {
  /** 沒設 REDIS_URL 的骨架模式：只有 health server，一律健康。 */
  skeleton: boolean;
  redisStatus?: string;
  /** 已建立的 Worker 是否在跑（排程暫停時不建 Worker，傳空陣列）。 */
  workersRunning: boolean[];
  tracker: HealthTracker;
  now?: number;
}

export function healthReport(input: HealthInput): { status: number; body: Record<string, unknown> } {
  const timestamp = new Date(input.now ?? Date.now()).toISOString();
  if (input.skeleton) return { status: 200, body: { status: "ok", role: "worker", mode: "skeleton", timestamp } };
  const problems: string[] = [];
  if (input.redisStatus === "end") problems.push("redis_connection_ended");
  if (input.workersRunning.some((r) => !r)) problems.push("worker_not_running");
  const stalled = input.tracker.stalled(input.now);
  if (stalled.length > 0) problems.push("job_stalled");
  return {
    status: problems.length ? 503 : 200,
    body: {
      status: problems.length ? "unhealthy" : "ok",
      role: "worker",
      problems,
      stalled,
      redis: input.redisStatus,
      active: input.tracker.snapshot(),
      timestamp,
    },
  };
}
