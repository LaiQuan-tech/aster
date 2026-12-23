import { describe, expect, it } from "vitest";
import { FINALIZE_CONCURRENCY, finalizeBatchWithConfirm, finalizePayslipsBatch, finalizeWithConfirm } from "../payroll-finalize-batch";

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

describe("和月表核准時金額不同（409 approved_amount_changed）", () => {
  const diff = { employeeId: "e1", approvedNet: 42000, currentNet: 40299, items: [{ label: "勞保", approved: 0, current: 1050 }, { label: "實發", approved: 42000, current: 40299 }] };
  const nameOf = (id: string) => `測試${id}`;
  function server() {
    const calls: Array<[string, unknown]> = [];
    const finalize = async (id: string, opts?: { confirmApprovedDiff?: unknown }) => {
      calls.push([id, opts?.confirmApprovedDiff]);
      if (id === "stale") throw Object.assign(new Error("[409] payslip_outdated"), { code: "payslip_outdated" });
      if (id === "changed" && !opts?.confirmApprovedDiff) throw Object.assign(new Error("[409]"), { code: "approved_amount_changed", body: { differences: [diff] } });
    };
    return { calls, finalize };
  }

  it("全部定案：列出誰、核准時、現在；確認後只重送那幾張", async () => {
    const s = server();
    let text = "";
    const r = await finalizeBatchWithConfirm(["ok", "changed", "stale"], s.finalize, nameOf, (t) => ((text = t), true));
    expect(text).toContain("測試e1：實發 核准時 42,000、現在 40,299（勞保 0→1,050）");
    expect(r.succeeded).toEqual(["ok", "changed"]);
    expect(r.failed.map((f) => f.id)).toEqual(["stale"]);
    expect(s.calls.filter(([, c]) => c)).toEqual([["changed", diff]]);
  });

  it("不確認 → 不重送、留在失敗清單；沒有差異就不問", async () => {
    const s = server();
    const r = await finalizeBatchWithConfirm(["changed"], s.finalize, nameOf, () => false);
    expect(r.failed.map((f) => f.id)).toEqual(["changed"]);
    expect(s.calls).toHaveLength(1);
    await finalizeBatchWithConfirm(["ok", "stale"], s.finalize, nameOf, () => { throw new Error("不該問"); });
  });

  it("確認後金額又變（再回 409）→ 用新的差異再問一次，不沿用舊的確認", async () => {
    const newer = { ...diff, currentNet: 57000 };
    const sent: unknown[] = [];
    const finalize = async (_id: string, opts?: { confirmApprovedDiff?: { currentNet: number } }) => {
      sent.push(opts?.confirmApprovedDiff?.currentNet);
      if (opts?.confirmApprovedDiff?.currentNet === 57000) return;
      throw Object.assign(new Error("[409]"), { code: "approved_amount_changed", body: { differences: [opts ? newer : diff] } });
    };
    const asked: string[] = [];
    expect(await finalizeWithConfirm("p", finalize, nameOf, (t) => asked.push(t) > 0)).toBe(true);
    expect(sent).toEqual([undefined, 40299, 57000]);
    expect(asked[0]).toContain("現在 40,299");
    expect(asked[1]).toContain("現在 57,000");
    asked.length = 0;
    expect(await finalizeWithConfirm("p", finalize, nameOf, (t) => asked.push(t) < 2)).toBe(false);
  });

  it("單張：確認才定案；其他錯誤照丟", async () => {
    expect(await finalizeWithConfirm("changed", server().finalize, nameOf, () => true)).toBe(true);
    expect(await finalizeWithConfirm("changed", server().finalize, nameOf, () => false)).toBe(false);
    await expect(finalizeWithConfirm("stale", server().finalize, nameOf, () => true)).rejects.toThrow("payslip_outdated");
  });
});

describe("日薪制請假重複扣（409 daily_wage_leave_unconfirmed）", () => {
  const diff = { employeeId: "e1", approvedNet: 100, currentNet: 90, items: [{ label: "實發", approved: 100, current: 90 }] };
  const leave = { employeeId: "e1", doubleDeducted: 1600, added: 0 };
  const nameOf = (id: string) => `測試${id}`;

  it("列出多扣金額，確認後帶回看過的內容；同時有核准金額差異就兩項都要確認", async () => {
    const sent: unknown[] = [];
    const finalize = async (_id: string, opts?: { confirmApprovedDiff?: unknown; confirmDailyWageLeave?: unknown }) => {
      sent.push(opts);
      if (!opts?.confirmApprovedDiff) throw Object.assign(new Error("[409]"), { code: "approved_amount_changed", body: { differences: [diff] } });
      if (!opts.confirmDailyWageLeave) throw Object.assign(new Error("[409]"), { code: "daily_wage_leave_unconfirmed", body: { dailyWageLeave: leave } });
    };
    const asked: string[] = [];
    expect(await finalizeWithConfirm("p", finalize, nameOf, (t) => asked.push(t) > 0)).toBe(true);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("測試e1：多扣 1,600 元，本期加減項已補發 0 元");
    expect(sent.at(-1)).toEqual({ confirmApprovedDiff: diff, confirmDailyWageLeave: leave });
    expect(await finalizeWithConfirm("p", finalize, nameOf, () => false)).toBe(false);
  });
});
