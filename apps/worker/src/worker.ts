import http from "http";
import "dotenv/config";
import pino from "pino";
import { Worker, type Job } from "bullmq";
// NB: explicit .js extension — this is an ESM package ("type":"module") and the
// `start` script runs the compiled output under Node ESM, which requires
// extensions on relative imports. TS (moduleResolution: bundler) accepts it.
import { attendanceQueue, notificationsQueue, maybeRedis } from "./lib/queue.js";
import { ATTENDANCE_QUEUE, NOTIFICATIONS_QUEUE, processJob, type QueueName } from "./lib/jobs.js";
import { syncSchedulers } from "./lib/schedulers.js";
import { HealthTracker, healthReport } from "./lib/health.js";

const logger = pino({
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty" }
      : undefined,
});

// Worker 是時鐘：排程表在 lib/jobs.ts，API 擁有租戶範圍的 DB 存取與 @hr/rules 結算實作。
const workers: Worker[] = [];
const tracker = new HealthTracker();

function makeProcessor(queueName: QueueName) {
  return async (job: Job) => {
    const apiUrl = process.env.API_INTERNAL_URL ?? process.env.API_URL;
    const token = process.env.INTERNAL_JOB_TOKEN;
    if (!apiUrl || !token) {
      logger.warn(
        { jobId: job.id, name: job.name, hasApiUrl: !!apiUrl, hasToken: !!token },
        "internal API job skipped: API_INTERNAL_URL/API_URL or INTERNAL_JOB_TOKEN missing",
      );
      return;
    }
    tracker.start(queueName, job.id, job.name);
    try {
      return await processJob(job, {
        baseUrl: apiUrl.replace(/\/$/, ""),
        token,
        enqueue: (jobs) => attendanceQueue!.addBulk(jobs),
        onProgress: () => tracker.progress(queueName),
        log: logger,
      });
    } finally {
      tracker.finish(queueName);
    }
  };
}

async function registerSchedulers() {
  if (!attendanceQueue || !notificationsQueue || !maybeRedis) return;
  const enabled = process.env.ENABLE_WORKER_SCHEDULERS === "true";
  const ids = await syncSchedulers(
    { [ATTENDANCE_QUEUE]: attendanceQueue, [NOTIFICATIONS_QUEUE]: notificationsQueue },
    enabled,
    logger,
  );
  if (!enabled) return;

  for (const name of [ATTENDANCE_QUEUE, NOTIFICATIONS_QUEUE] as const) {
    const w = new Worker(name, makeProcessor(name), { connection: maybeRedis });
    w.on("failed", (job, err) =>
      logger.error(
        { queue: name, jobId: job?.id, name: job?.name, attemptsMade: job?.attemptsMade, attempts: job?.opts.attempts, err: err.message },
        "job failed",
      ),
    );
    w.on("error", (err) => logger.error({ queue: name, err: err.message }, "worker error"));
    workers.push(w);
  }

  logger.info({ schedulers: ids }, `Job schedulers registered (${ids.length}): ${ids.join(", ")}`);
}

// Railway 的 /health：反映實際狀況（job 卡住、Worker 沒在跑、Redis 連線結束 → 503），見 lib/health.ts。
const healthServer = http.createServer((req, res) => {
  if (req.url === "/health") {
    const { status, body } = healthReport({
      skeleton: !maybeRedis,
      redisStatus: maybeRedis?.status,
      workersRunning: workers.map((w) => w.isRunning()),
      tracker,
    });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
    return;
  }
  res.writeHead(404);
  res.end();
});

const port = Number(process.env.PORT ?? 4001);
healthServer.listen(port, () => logger.info({ port }, "worker health server listening"));

if (process.env.REDIS_URL) {
  registerSchedulers().catch((err) => {
    logger.error({ err: err.message }, "failed to register job schedulers");
    process.exit(1);
  });
  logger.info("Worker process started (queues: attendance, notifications)");
} else {
  // Skeleton mode: no broker, so we only run the health server. This keeps the
  // worker bootable on a bare laptop without Redis.
  logger.warn("REDIS_URL not set — running health server only, schedulers disabled");
}

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down worker");
  healthServer.close();
  await Promise.allSettled(workers.map((w) => w.close()));
  await Promise.allSettled([attendanceQueue?.close(), notificationsQueue?.close()]);
  await maybeRedis?.quit().catch(() => undefined);
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
