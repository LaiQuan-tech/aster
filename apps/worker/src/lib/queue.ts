import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { ATTENDANCE_QUEUE, NOTIFICATIONS_QUEUE, RETENTION } from "./jobs.js";

/**
 * Lazy Redis connection.
 *
 * Realreal's worker hard-connects at import time (falling back to
 * redis://localhost:6379). That crashes the skeleton on a machine with no
 * Redis. Here the connection is only created when REDIS_URL is set, so the
 * health server can still come up on a bare laptop.
 *
 * BullMQ needs `maxRetriesPerRequest: null` on its blocking connections.
 */
export const maybeRedis: Redis | null = process.env.REDIS_URL
  ? new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null })
  : null;

if (maybeRedis) {
  maybeRedis.on("error", (err) => {
    console.error("[queue] Redis connection error (non-fatal):", err.message);
  });
}

/**
 * 兩個 queue（各自一個 Worker）：`attendance` 跑結算、月表、月度快照等長 job；`notifications`
 * 只跑每 5 分鐘的通知派送，月初快照跑再久也不會擋住它。
 *
 * defaultJobOptions 設保留上限，避免已完成／失敗的 job 在 Redis 無限累積（排程 template 與扇出
 * job 也各自帶同一組 RETENTION，見 jobs.ts）。只在有 Redis 連線時建立。
 */
export const attendanceQueue: Queue | null = maybeRedis
  ? new Queue(ATTENDANCE_QUEUE, { connection: maybeRedis, defaultJobOptions: RETENTION })
  : null;

export const notificationsQueue: Queue | null = maybeRedis
  ? new Queue(NOTIFICATIONS_QUEUE, { connection: maybeRedis, defaultJobOptions: RETENTION })
  : null;
