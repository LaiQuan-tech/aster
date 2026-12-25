import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/test-utils/mini-dom";

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../supabase-browser", () => ({ getSupabaseBrowser: () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));
vi.stubGlobal("fetch", h.fetch);
const { apiFetch } = await import("../api-client");
const { clearInflightShares, shareInflight } = await import("../inflight-share");
const { getPendingApprovals, getPendingApprovalsCount } = await import("../ess-api");
const { getFestivalBonusesOfYear, FESTIVALS } = await import("../cash-payouts-api");
const { apiOriginOf } = await import("../api-origin");
const { latestOnly } = await import("../latest-only");

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
beforeEach(() => {
  clearInflightShares();
  h.fetch.mockReset().mockImplementation(async () => json({}));
});

describe("shareInflight：只共用在途請求", () => {
  it("同時要同一支 → 一次；結束後（成功或失敗）再要 → 重打", async () => {
    const f = vi.fn(async () => 1);
    await Promise.all([shareInflight("a", f), shareInflight("a", f), shareInflight("b", f)]);
    expect(f).toHaveBeenCalledTimes(2);
    await shareInflight("a", f);
    expect(f).toHaveBeenCalledTimes(3);
    const bad = vi.fn(async () => { throw new Error("x"); });
    await expect(shareInflight("c", bad)).rejects.toThrow("x");
    await expect(shareInflight("c", bad)).rejects.toThrow("x");
    expect(bad).toHaveBeenCalledTimes(2);
  });

  it("寫入之後不共用寫入前發出、還在路上的讀取；舊的晚結束也不會清掉新的", async () => {
    const old = deferred<string>();
    const fresh = deferred<string>();
    const f = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const a = shareInflight<string>("k", f);
    await apiFetch("/x", { method: "POST" });
    const b = shareInflight<string>("k", f);
    old.resolve("舊");
    expect(await a).toBe("舊");
    const c = shareInflight<string>("k", f);
    fresh.resolve("新");
    expect([await b, await c]).toEqual(["新", "新"]);
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe("待簽筆數（countOnly）", () => {
  it("新 API：用 count，不看空的 requests", async () => {
    h.fetch.mockResolvedValue(json({ requests: [], count: 7 }));
    expect(await getPendingApprovalsCount()).toBe(7);
    expect(String(h.fetch.mock.calls[0]![0])).toMatch(/\/requests\/pending-approvals\?countOnly=1$/);
  });
  it("新 API 回 0 就是 0；舊 API 沒有 count → 用清單長度", async () => {
    h.fetch.mockResolvedValueOnce(json({ requests: [], count: 0 }));
    expect(await getPendingApprovalsCount()).toBe(0);
    h.fetch.mockResolvedValueOnce(json({ requests: [{}, {}] }));
    expect(await getPendingApprovalsCount()).toBe(2);
    h.fetch.mockResolvedValueOnce(json({ requests: [{}], count: null }));
    expect(await getPendingApprovalsCount()).toBe(1);
  });
  it("簽核頁仍要整份清單（不帶 countOnly）", async () => {
    await getPendingApprovals();
    expect(String(h.fetch.mock.calls[0]![0])).toMatch(/\/requests\/pending-approvals$/);
  });
});

describe("三節獎金：整年一支＝以前逐節四支接起來", () => {
  it("順序與內容相同、不認得的節別照舊不列、只打一支", async () => {
    // API 的整年回應依工號排序、各節交錯。
    const rows = ["E1", "E2", "E3"].flatMap((emp) =>
      ["mid_autumn", "unknown", "other", "lunar_new_year", "dragon_boat"].map((festival) => ({ id: `${emp}-${festival}`, festival, emp_no: emp })),
    );
    const legacy = FESTIVALS.flatMap((f) => rows.filter((r) => r.festival === f));
    h.fetch.mockResolvedValue(json({ bonuses: rows }));
    expect((await getFestivalBonusesOfYear(2026)).bonuses).toEqual(legacy);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(String(h.fetch.mock.calls[0]![0])).toMatch(/\/festival-bonuses\?year=2026$/);
  });
});

describe("latestOnly", () => {
  it("舊回應晚到、舊請求失敗都標成 stale；最後一次的失敗照丟", async () => {
    const run = latestOnly();
    const a = deferred<string>();
    const b = deferred<string>();
    const ra = run(() => a.promise);
    const rb = run(() => b.promise);
    const rc = run(async () => "最新");
    a.resolve("舊");
    b.reject(new Error("舊的失敗"));
    expect(await ra).toEqual({ stale: true });
    expect(await rb).toEqual({ stale: true });
    expect(await rc).toEqual({ stale: false, value: "最新" });
    await expect(run(async () => { throw new Error("新的失敗"); })).rejects.toThrow("新的失敗");
  });
});

describe("apiOriginOf", () => {
  it("只取 origin；沒設或不合法 → null", () => {
    expect(apiOriginOf("https://api.example.test/v1/")).toBe("https://api.example.test");
    expect(apiOriginOf("http://localhost:4000")).toBe("http://localhost:4000");
    for (const bad of [undefined, "", "api.example.test", "javascript:alert(1)"]) expect(apiOriginOf(bad)).toBeNull();
  });
});
