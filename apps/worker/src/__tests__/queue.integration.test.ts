/**
 * 用真的 redis-server（本機有才跑）＋ BullMQ 驗證：逾時 → job 失敗 → 重試；單一租戶失敗不影響其他租戶；
 * removeOnComplete 生效；排程同步把 deliver-pending 搬到 notifications queue。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Queue, QueueEvents, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import {
  ATTENDANCE_QUEUE,
  DAILY_SETTLE_TENANT,
  NOTIFICATIONS_QUEUE,
  RETENTION,
  jobOptions,
  processJob,
} from "../lib/jobs.js";
import { syncSchedulers } from "../lib/schedulers.js";

const hasRedis = spawnSync("redis-server", ["--version"]).status === 0;
const port = 16_000 + Math.floor(Math.random() * 1000);
let server: ChildProcess | undefined;
let conn: Redis;
const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe.skipIf(!hasRedis)("BullMQ integration (local redis-server)", () => {
  beforeAll(async () => {
    server = spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no"], { stdio: "ignore" });
    conn = new Redis({ port, maxRetriesPerRequest: null, lazyConnect: true });
    for (let i = 0; i < 50; i++) {
      try {
        await conn.connect();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });
  afterAll(async () => {
    await conn?.quit().catch(() => undefined);
    server?.kill();
  });

  it("a fetch timeout fails the job and BullMQ retries it until it succeeds", async () => {
    const name = `t-timeout-${Date.now()}`;
    const queue = new Queue(name, { connection: conn });
    let calls = 0;
    const fetchImpl: typeof fetch = (_u, init) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason)));
      }
      return Promise.resolve(json(200, { granted: 1 }));
    };
    const worker = new Worker(name, (job: Job) =>
      processJob(job, { baseUrl: "http://api", token: "t", fetchImpl, enqueue: vi.fn(), log, timeoutOverrideMs: 50 }), { connection: conn });
    const events = new QueueEvents(name, { connection: conn });
    await events.waitUntilReady();
    const failedOnce = new Promise<string>((r) => worker.once("failed", (_j, err) => r(err.message)));
    const job = await queue.add("annual-leave-grant", {}, jobOptions({ attempts: 3, backoff: { type: "fixed", delay: 10 } }));
    await expect(failedOnce).resolves.toMatch(/timed out/);
    await job.waitUntilFinished(events, 5000);
    const done = await queue.getJob(job.id!);
    expect(calls).toBe(2);
    expect(done?.attemptsMade).toBeGreaterThanOrEqual(1);
    expect(done?.returnvalue).toEqual({ granted: 1 });
    await worker.close();
    await events.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it("one tenant failing does not block the others; the failing one is retried on its own", async () => {
    const name = `t-settle-${Date.now()}`;
    const queue = new Queue(name, { connection: conn, defaultJobOptions: RETENTION });
    const hits: string[] = [];
    let badCalls = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/plan")) return json(200, { date: "2026-12-15", tenantIds: ["a", "bad", "c"] });
      const { tenantId } = JSON.parse(String(init?.body));
      hits.push(tenantId);
      if (tenantId === "bad") {
        badCalls += 1;
        return json(500, { failed: 1 });
      }
      return json(200, { settled: 1 });
    };
    const enqueue = (jobs: Array<{ name: string; data: Record<string, unknown>; opts: object }>) =>
      queue.addBulk(jobs.map((j) => ({ ...j, opts: { ...j.opts, backoff: { type: "fixed", delay: 10 } } })));
    const worker = new Worker(name, (job: Job) => processJob(job, { baseUrl: "http://api", token: "t", fetchImpl, enqueue, log }), { connection: conn });

    const plan = await queue.add("daily-attendance-settle", {});
    const events = new QueueEvents(name, { connection: conn });
    await events.waitUntilReady();
    await plan.waitUntilFinished(events, 5000);
    // 等三個單租戶 job 都落定（兩個完成、bad 用完 3 次失敗）。
    for (let i = 0; i < 100; i++) {
      const counts = await queue.getJobCounts("completed", "failed");
      if (counts.completed >= 3 && counts.failed >= 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const failed = await queue.getFailed();
    expect(failed.map((j) => j.data.tenantId)).toEqual(["bad"]);
    expect(failed[0].name).toBe(DAILY_SETTLE_TENANT);
    expect(failed[0].attemptsMade).toBe(3);
    expect(badCalls).toBe(3);
    expect(hits.filter((t) => t !== "bad").sort()).toEqual(["a", "c"]);
    await worker.close();
    await events.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it("removeOnComplete keeps at most `count` completed jobs", async () => {
    const name = `t-retention-${Date.now()}`;
    const queue = new Queue(name, { connection: conn, defaultJobOptions: { removeOnComplete: { count: 3 } } });
    const worker = new Worker(name, async () => "ok", { connection: conn });
    await queue.addBulk(Array.from({ length: 8 }, (_, i) => ({ name: "x", data: { i } })));
    for (let i = 0; i < 100 && (await queue.getWaitingCount()) + (await queue.getActiveCount()) > 0; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(await queue.getCompletedCount()).toBeLessThanOrEqual(3);
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it("syncSchedulers puts deliver-pending on the notifications queue with retention opts", async () => {
    const suffix = Date.now();
    const att = new Queue(`${ATTENDANCE_QUEUE}-${suffix}`, { connection: conn });
    const notif = new Queue(`${NOTIFICATIONS_QUEUE}-${suffix}`, { connection: conn });
    // 舊部署留在 attendance queue 的通知排程
    await att.upsertJobScheduler("deliver-pending-notifications", { pattern: "*/5 * * * *" }, { name: "deliver-pending-notifications" });
    await syncSchedulers({ attendance: att, notifications: notif }, true, log);
    const attIds = (await att.getJobSchedulers()).map((s) => s.key);
    const notifSchedulers = await notif.getJobSchedulers();
    expect(attIds).not.toContain("deliver-pending-notifications");
    expect(attIds).toContain("daily-attendance-settle");
    expect(notifSchedulers.map((s) => s.key)).toEqual(["deliver-pending-notifications"]);
    expect(notifSchedulers[0].template?.opts?.removeOnComplete).toEqual(RETENTION.removeOnComplete);
    // 暫停時兩邊清空
    await syncSchedulers({ attendance: att, notifications: notif }, false, log);
    expect(await att.getJobSchedulersCount()).toBe(0);
    expect(await notif.getJobSchedulersCount()).toBe(0);
    await att.obliterate({ force: true });
    await notif.obliterate({ force: true });
    await att.close();
    await notif.close();
  });
});
