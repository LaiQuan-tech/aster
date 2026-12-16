import type { Queue } from "bullmq";
import { RETIRED_SCHEDULER_IDS, SCHEDULED_JOBS, jobOptions, type QueueName } from "./jobs.js";

type Log = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

/**
 * 依 SCHEDULED_JOBS 同步排程（upsertJobScheduler 冪等：重新部署、多個 replica 都不會疊出重複排程）。
 *
 * - 每個排程只存在於它自己的 queue；另一個 queue 上同名的舊排程會被清掉
 *   （deliver-pending-notifications 原本在 attendance queue，現在搬到 notifications queue）。
 * - 已停用的排程 id 一律清掉。
 * - enabled=false（ENABLE_WORKER_SCHEDULERS 不是 'true'）時清掉所有排程。
 */
export async function syncSchedulers(queues: Record<QueueName, Queue>, enabled: boolean, log: Log) {
  const all = Object.entries(queues) as Array<[QueueName, Queue]>;

  const removals: Array<Promise<unknown>> = [];
  const labels: string[] = [];
  for (const [name, queue] of all) {
    for (const id of RETIRED_SCHEDULER_IDS) {
      removals.push(queue.removeJobScheduler(id));
      labels.push(`${name}:${id}`);
    }
    for (const job of SCHEDULED_JOBS) {
      if (enabled && job.queue === name) continue;
      removals.push(queue.removeJobScheduler(job.id));
      labels.push(`${name}:${job.id}`);
    }
  }
  const results = await Promise.allSettled(removals);
  results.forEach((r, i) => {
    if (r.status === "rejected") log.warn({ scheduler: labels[i], err: String(r.reason) }, "job scheduler cleanup failed");
    else if (r.value) log.info({ scheduler: labels[i] }, "job scheduler removed");
  });

  if (!enabled) {
    log.warn({}, "ENABLE_WORKER_SCHEDULERS is not true — job schedulers are paused");
    return [];
  }

  for (const job of SCHEDULED_JOBS) {
    await queues[job.queue].upsertJobScheduler(
      job.id,
      { pattern: job.pattern, tz: "Asia/Taipei" },
      { name: job.id, data: job.data, opts: jobOptions(job.opts) },
    );
  }
  return SCHEDULED_JOBS.map((j) => j.id);
}
