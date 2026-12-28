import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/test-utils/mini-dom";

// 假資料；api-client 換成替身，用 h.mutated() 模擬「剛寫入成功」。
const h = vi.hoisted(() => ({ listeners: [] as Array<() => void>, apiFetch: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<object>()),
  apiFetch: h.apiFetch,
  onApiMutation: (fn: () => void) => (h.listeners.push(fn), () => {}),
}));
const { clearPageCache, fetchPage, peekPage, PAGE_MAX_AGE_MS } = await import("../page-cache");
const { resetEssState } = await import("../ess-state");
const { setCompanyScope, startCompanyScope } = await import("../company-scope");
const wrote = () => h.listeners.forEach((fn) => fn());

beforeEach(() => clearPageCache());
afterEach(() => vi.useRealTimers());

describe("page-cache", () => {
  it("讀過就先給舊的；每次都重抓", async () => {
    expect(peekPage("/a")).toBeUndefined();
    const fetcher = vi.fn().mockResolvedValueOnce({ n: 1 }).mockResolvedValueOnce({ n: 2 });
    await fetchPage("/a", fetcher);
    expect(peekPage("/a")).toEqual({ n: 1 });
    expect(await fetchPage("/a", fetcher)).toEqual({ n: 2 });
    expect(peekPage("/a")).toEqual({ n: 2 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("寫入後立刻清空；寫入前發出、寫入後才回來的讀取也不留", async () => {
    await fetchPage("/a", async () => "舊");
    const slow = deferred<string>();
    const p = fetchPage("/b", () => slow.promise);
    wrote();
    expect(peekPage("/a")).toBeUndefined();
    slow.resolve("寫入前的值");
    await p;
    expect(peekPage("/b")).toBeUndefined();
  });

  it("登出／換帳號清空（含還在路上的）", async () => {
    await fetchPage("/a", async () => "甲的資料");
    const slow = deferred<string>();
    const p = fetchPage("/b", () => slow.promise);
    resetEssState();
    slow.resolve("甲的資料");
    await p;
    expect(peekPage("/a")).toBeUndefined();
    expect(peekPage("/b")).toBeUndefined();
  });

  it("切換公司清空", async () => {
    h.apiFetch.mockResolvedValue({ companies: [{ id: "c1", name: "甲" }, { id: "c2", name: "乙" }] });
    startCompanyScope("boss");
    await new Promise((r) => setTimeout(r, 0));
    await fetchPage("/a", async () => "全部公司");
    setCompanyScope("c1");
    expect(peekPage("/a")).toBeUndefined();
    await fetchPage("/a", async () => "c1");
    setCompanyScope(null);
    expect(peekPage("/a")).toBeUndefined();
  });

  it("競態：先發後到的舊回應不蓋過新的", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const a = fetchPage("/a", () => first.promise);
    const b = fetchPage("/a", () => second.promise);
    second.resolve("新");
    await b;
    first.resolve("舊");
    await a;
    expect(peekPage("/a")).toBe("新");
  });

  it("失敗照樣丟出、不動原本的；拿到的是拷貝；太舊不給", async () => {
    vi.useFakeTimers();
    await fetchPage("/a", async () => ({ rows: [1] }));
    await expect(fetchPage("/a", async () => Promise.reject(new Error("斷線")))).rejects.toThrow("斷線");
    peekPage<{ rows: number[] }>("/a")!.rows.push(2);
    expect(peekPage("/a")).toEqual({ rows: [1] });
    vi.advanceTimersByTime(PAGE_MAX_AGE_MS);
    expect(peekPage("/a")).toBeUndefined();
  });
});
