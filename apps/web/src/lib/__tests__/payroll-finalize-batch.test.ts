import { describe, expect, it } from "vitest";
import { FINALIZE_CONCURRENCY, finalizePayslipsBatch } from "../payroll-finalize-batch";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 模擬後端：每張獨立；狀態存在 server map；已定案再送 → 409 already_finalized。 */
function fakeServer(failIds: Set<string> = new Set()) {
  const status = new Map<string, string>();
  let inFlight = 0;
  let maxInFlight = 0;
  const calls: string[] = [];
  const finalize = async (id: string) => {
    calls.push(id);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await sleep(Math.random() * 5);
    inFlight--;
    if (failIds.has(id)) throw Object.assign(new Error("[409] adjustments_stale"), { code: "adjustments_stale" });
    if (status.get(id) === "finalized") throw Object.assign(new Error("[409] already_finalized"), { code: "already_finalized" });
    status.set(id, "finalized");
    return { id, status: "finalized" };
  };
  return { finalize, status, calls, get maxInFlight() { return maxInFlight; } };
}

/** 對照組：序列逐張、失敗略過。 */
async function sequential(ids: string[], finalize: (id: string) => Promise<unknown>) {
  const ok: string[] = [];
  const bad: string[] = [];
  for (const id of ids) {
    try { await finalize(id); ok.push(id); } catch { bad.push(id); }
  }
  return { ok, bad };
}

const ids = Array.from({ length: 23 }, (_, i) => `p${i + 1}`);

describe("finalizePayslipsBatch", () => {
  it("並行數不超過上限 3，每張只送一次", async () => {
    const s = fakeServer();
    const r = await finalizePayslipsBatch(ids, s.finalize);
    expect(FINALIZE_CONCURRENCY).toBe(3);
    expect(s.maxInFlight).toBeLessThanOrEqual(3);
    expect(s.maxInFlight).toBeGreaterThan(1);
    expect([...s.calls].sort()).toEqual([...ids].sort());
    expect(r.succeeded).toEqual(ids);
    expect(r.failed).toEqual([]);
  });

  it("最終結果（哪些定案）與序列逐張完全相同；部分失敗時列出成功與失敗", async () => {
    const fail = new Set(["p3", "p10", "p22"]);
    const a = fakeServer(fail);
    const b = fakeServer(fail);
    const par = await finalizePayslipsBatch(ids, a.finalize);
    const seq = await sequential(ids, b.finalize);
    expect(par.succeeded).toEqual(seq.ok);
    expect(par.failed.map((f) => f.id)).toEqual(seq.bad);
    expect([...a.status.entries()].sort()).toEqual([...b.status.entries()].sort());
    expect((par.failed[0]!.error as { code: string }).code).toBe("adjustments_stale");
  });

  it("失敗的單獨重試：只重送失敗那幾張；已定案的再送視為成功（409 already_finalized 狀態不變）", async () => {
    const fail = new Set(["p5"]);
    const s = fakeServer(fail);
    const first = await finalizePayslipsBatch(ids, s.finalize);
    expect(first.failed.map((f) => f.id)).toEqual(["p5"]);
    fail.clear();
    const retry = await finalizePayslipsBatch(["p5", "p6"], s.finalize); // p6 早已定案
    expect(retry).toEqual({ succeeded: ["p5", "p6"], failed: [] });
    expect([...s.status.values()].every((v) => v === "finalized")).toBe(true);
    expect(s.status.size).toBe(ids.length);
  });

  it("上限最多 5；空清單不打 API", async () => {
    const s = fakeServer();
    await finalizePayslipsBatch(ids, s.finalize, 99);
    expect(s.maxInFlight).toBeLessThanOrEqual(5);
    const t = fakeServer();
    expect(await finalizePayslipsBatch([], t.finalize)).toEqual({ succeeded: [], failed: [] });
    expect(t.calls).toEqual([]);
  });
});
