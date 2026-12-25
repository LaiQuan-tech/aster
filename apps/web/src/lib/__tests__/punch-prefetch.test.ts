import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PREFETCH_MAX_AGE_MS,
  pendingFixPunchWithPrefetch,
  prefetchPendingFixPunch,
  prefetchPunchToday,
  punchTodayWithPrefetch,
  takePrefetchedPunchToday,
} from "../punch-prefetch";

beforeEach(() => {
  takePrefetchedPunchToday("clear");
});

describe("打卡首頁預抓（只讀）", () => {
  it("有新鮮預抓 → 直接用，不再打第二次", async () => {
    const fetcher = vi.fn(async () => ({ records: [1] }));
    prefetchPunchToday("u1", fetcher);
    const live = vi.fn(async () => ({ records: [2] }));
    expect(await punchTodayWithPrefetch("u1", live)).toEqual({ records: [1] });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(live).not.toHaveBeenCalled();
  });

  it("只能用一次：第二次（背景對齊等）一律現抓", async () => {
    prefetchPunchToday("u1", async () => "pre");
    await punchTodayWithPrefetch("u1", async () => "live");
    expect(await punchTodayWithPrefetch("u1", async () => "live")).toBe("live");
  });

  it("預抓失敗 → 退回現抓，不擋", async () => {
    prefetchPunchToday("u1", async () => {
      throw new Error("[401] unauthorized");
    });
    expect(await punchTodayWithPrefetch("u1", async () => "live")).toBe("live");
  });

  it("太舊或換了登入者 → 不用", async () => {
    const t0 = Date.now();
    prefetchPunchToday("u1", async () => "pre", t0 - PREFETCH_MAX_AGE_MS - 1);
    expect(await punchTodayWithPrefetch("u1", async () => "live")).toBe("live");
    prefetchPunchToday("u1", async () => "pre");
    expect(await punchTodayWithPrefetch("u2", async () => "live")).toBe("live");
  });

  it("預抓的只有讀取函式：模組不提供任何打卡寫入／時間戳產生", async () => {
    const mod = await import("../punch-prefetch");
    expect(Object.keys(mod).sort()).toEqual(["PREFETCH_MAX_AGE_MS", "pendingFixPunchWithPrefetch", "prefetchPendingFixPunch", "prefetchPunchToday", "punchTodayWithPrefetch", "takePrefetchedPunchToday"]);
  });
});

describe("待簽核補卡單預抓（同一套規則）", () => {
  const err = (status: number) => Object.assign(new Error(`[${status}]`), { status });

  it("新鮮、同一人 → 用預抓，只用一次", async () => {
    const live = vi.fn(async () => "live");
    prefetchPendingFixPunch("u1", async () => "pre");
    expect(await pendingFixPunchWithPrefetch("u1", live)).toBe("pre");
    expect(live).not.toHaveBeenCalled();
    expect(await pendingFixPunchWithPrefetch("u1", live)).toBe("live");
  });

  it("換人、沒有登入者、太舊 → 現抓，而且預抓作廢（之後也拿不到上一位的）", async () => {
    prefetchPendingFixPunch("u1", async () => "pre");
    expect(await pendingFixPunchWithPrefetch("u2", async () => "live")).toBe("live");
    expect(await pendingFixPunchWithPrefetch("u1", async () => "live")).toBe("live");
    prefetchPendingFixPunch("u1", async () => "pre");
    expect(await pendingFixPunchWithPrefetch(null, async () => "live")).toBe("live");
    prefetchPendingFixPunch("u1", async () => "pre", Date.now() - PREFETCH_MAX_AGE_MS - 1);
    expect(await pendingFixPunchWithPrefetch("u1", async () => "live")).toBe("live");
  });

  it("403（沒開請假分頁）→ 直接丟出，不重打；其他失敗 → 現抓", async () => {
    const live = vi.fn(async () => "live");
    prefetchPendingFixPunch("u1", async () => { throw err(403); });
    await expect(pendingFixPunchWithPrefetch("u1", live)).rejects.toMatchObject({ status: 403 });
    expect(live).not.toHaveBeenCalled();
    prefetchPendingFixPunch("u1", async () => { throw err(500); });
    expect(await pendingFixPunchWithPrefetch("u1", live)).toBe("live");
  });

  it("跟今日打卡的預抓互不影響", async () => {
    prefetchPunchToday("u1", async () => "today");
    prefetchPendingFixPunch("u1", async () => "pending");
    expect(await punchTodayWithPrefetch("u1", async () => "live")).toBe("today");
    expect(await pendingFixPunchWithPrefetch("u1", async () => "live")).toBe("pending");
  });
});
