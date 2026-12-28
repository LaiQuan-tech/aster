import { describe, expect, it, vi } from "vitest";
import {
  DAILY_SETTLE_TENANT,
  NOTIFICATIONS_QUEUE,
  RETENTION,
  SCHEDULED_JOBS,
  jobOptions,
  postInternal,
  processJob,
  settleTenantJobId,
} from "../lib/jobs.js";
import { HealthTracker, STALL_MS, healthReport } from "../lib/health.js";

const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

/** 永遠不回應、但會遵守 AbortSignal 的 fetch（模擬半開連線）。 */
const hangingFetch: typeof fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("postInternal timeout", () => {
  it("rejects with a timeout error instead of hanging forever", async () => {
    await expect(postInternal("http://api", "t", "/x", {}, 50, hangingFetch)).rejects.toThrow(/timed out after 50ms/);
  });

  it("every scheduled job has a finite timeout above Vercel's 60s cap (except the short plan/deliver calls)", () => {
    for (const j of SCHEDULED_JOBS) {
      expect(j.timeoutMs).toBeGreaterThan(0);
      expect(j.timeoutMs).toBeLessThanOrEqual(90_000);
    }
  });

  it("a timed-out job fails (so BullMQ retries it per attempts)", async () => {
    await expect(
      processJob(
        { id: "1", name: "annual-leave-grant", data: {} },
        { baseUrl: "http://api", token: "t", fetchImpl: hangingFetch, enqueue: vi.fn(), log, timeoutOverrideMs: 30 },
      ),
    ).rejects.toThrow(/timed out/);
  });
});

describe("job options", () => {
  it("every scheduler template carries removeOnComplete/removeOnFail", () => {
    for (const j of SCHEDULED_JOBS) {
      const opts = jobOptions(j.opts);
      expect(opts.removeOnComplete).toEqual(RETENTION.removeOnComplete);
      expect(opts.removeOnFail).toEqual(RETENTION.removeOnFail);
    }
    expect(RETENTION.removeOnComplete).toEqual({ age: 7 * 86_400, count: 1000 });
  });

  it("idempotent jobs retry; deliver-pending runs alone on the notifications queue", () => {
    for (const j of SCHEDULED_JOBS) {
      if (j.id === "deliver-pending-notifications") {
        expect(j.queue).toBe(NOTIFICATIONS_QUEUE);
        expect(j.opts.attempts).toBe(1);
      } else {
        expect(j.queue).toBe("attendance");
        expect(j.opts.attempts).toBeGreaterThanOrEqual(2);
        expect(j.opts.backoff).toBeTruthy();
      }
    }
  });

  it("scheduler ids are unique", () => {
    expect(new Set(SCHEDULED_JOBS.map((j) => j.id)).size).toBe(SCHEDULED_JOBS.length);
  });
});

describe("daily settle fan-out", () => {
  it("plans once, then enqueues one retrying job per tenant with a stable jobId", async () => {
    const fetchImpl = vi.fn(async () => json(200, { date: "2026-12-15", tenantIds: ["a", "b"] })) as unknown as typeof fetch;
    const enqueue = vi.fn(async () => undefined);
    await processJob({ id: "1", name: "daily-attendance-settle", data: {} }, { baseUrl: "http://api", token: "t", fetchImpl, enqueue, log });
    expect((fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0]).toBe("http://api/internal/attendance/daily-settle/plan");
    const jobs = (enqueue.mock.calls[0] as unknown[])[0] as Array<{ name: string; data: unknown; opts: { jobId: string; attempts: number; removeOnComplete: unknown } }>;
    expect(jobs.map((j) => j.data)).toEqual([
      { date: "2026-12-15", tenantId: "a" },
      { date: "2026-12-15", tenantId: "b" },
    ]);
    expect(jobs.every((j) => j.name === DAILY_SETTLE_TENANT && j.opts.attempts === 3 && j.opts.removeOnComplete)).toBe(true);
    expect(jobs[0].opts.jobId).toBe(settleTenantJobId("2026-12-15", "a"));
    expect(jobs[0].opts.jobId).not.toContain(":");
  });

  it("a per-tenant job posts only that tenant and fails on non-2xx", async () => {
    const fetchImpl = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body));
      return b.tenantId === "bad" ? json(500, { failed: 1 }) : json(200, { settled: 3 });
    }) as unknown as typeof fetch;
    const deps = { baseUrl: "http://api", token: "t", fetchImpl, enqueue: vi.fn(), log };
    await expect(processJob({ name: DAILY_SETTLE_TENANT, data: { date: "2026-12-15", tenantId: "ok" } }, deps)).resolves.toEqual({ settled: 3 });
    await expect(processJob({ name: DAILY_SETTLE_TENANT, data: { date: "2026-12-15", tenantId: "bad" } }, deps)).rejects.toThrow(/500/);
  });
});

describe("request bodies are unchanged from the old worker", () => {
  const cases: Array<[string, Record<string, unknown>, unknown]> = [
    ["deliver-pending-notifications", { limit: 50 }, { limit: 50 }],
    ["detect-and-notify-attendance", { anomalyDays: 7 }, { anomalyDays: 7 }],
    ["generate-attendance-sheets", { period: "2026-11" }, { period: "2026-11" }],
    ["annual-leave-grant", { asOf: "2026-12-01" }, { asOf: "2026-12-01" }],
    ["holiday-calendar-import", { date: "2026-12-01", force: true }, { date: "2026-12-01", force: true }],
    ["vehicle-reminders", {}, {}],
    ["daily-digest", {}, {}],
    ["project-task-reminders", {}, {}],
    ["worklog-overdue-scan", { date: "2026-12-01" }, { date: "2026-12-01" }],
  ];
  it.each(cases)("%s", async (name, data, expected) => {
    const fetchImpl = vi.fn(async () => json(200, { ok: true })) as unknown as typeof fetch;
    await processJob({ name, data }, { baseUrl: "http://api", token: "t", fetchImpl, enqueue: vi.fn(), log });
    const init = (fetchImpl as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0][1];
    expect(JSON.parse(String(init.body))).toEqual(expected);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("unknown / retired job names never hit an endpoint", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await processJob({ name: "birthday-reminder", data: {} }, { baseUrl: "http://api", token: "t", fetchImpl, enqueue: vi.fn(), log });
    await processJob({ name: "nope", data: {} }, { baseUrl: "http://api", token: "t", fetchImpl, enqueue: vi.fn(), log });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("health", () => {
  it("is 200 while idle or progressing, 503 once a job stalls", () => {
    const t = new HealthTracker();
    const base = { skeleton: false, redisStatus: "ready", workersRunning: [true, true], tracker: t };
    expect(healthReport({ ...base, now: 0 }).status).toBe(200);
    t.start("attendance", "1", "monthly-snapshot", 0);
    t.progress("attendance", STALL_MS);
    expect(healthReport({ ...base, now: STALL_MS * 2 - 1 }).status).toBe(200);
    expect(healthReport({ ...base, now: STALL_MS * 2 + 1 }).status).toBe(503);
    t.finish("attendance");
    expect(healthReport({ ...base, now: STALL_MS * 3 }).status).toBe(200);
  });

  it("is 503 when a worker stopped or redis ended; skeleton mode stays 200", () => {
    const t = new HealthTracker();
    expect(healthReport({ skeleton: false, redisStatus: "ready", workersRunning: [true, false], tracker: t }).status).toBe(503);
    expect(healthReport({ skeleton: false, redisStatus: "end", workersRunning: [true], tracker: t }).status).toBe(503);
    expect(healthReport({ skeleton: false, redisStatus: "reconnecting", workersRunning: [true], tracker: t }).status).toBe(200);
    expect(healthReport({ skeleton: true, workersRunning: [], tracker: t }).status).toBe(200);
  });
});
