import { describe, expect, it, vi } from "vitest";
import { deferred } from "@/test-utils/mini-dom";
import { loadDayWithLate } from "../day-late-reports";

function setup(from: string, guessMonth = "2026-12") {
  const overview = deferred<{ from: string }>();
  const log: string[] = [];
  let current = true;
  let decided = 0;
  const fetchLate = vi.fn(async (m: string) => `late-${m}`);
  const run = loadDayWithLate({
    guessMonth, fetchOverview: () => overview.promise, fetchLate, decisions: () => decided, isCurrent: () => current,
    onOverview: (o) => log.push(`overview ${o.from}`), onLate: (m, r) => log.push(`${m} ${r}`),
  });
  return { overview, log, fetchLate, run, from, stale: () => (current = false), decide: () => (decided += 1) };
}

describe("當日總覽：遲到說明跟總覽並行", () => {
  it("總覽還沒回來就已發出；月份相同不重抓；總覽先畫", async () => {
    const t = setup("2026-12-26");
    expect(t.fetchLate).toHaveBeenCalledExactlyOnceWith("2026-12");
    await Promise.resolve();
    expect(t.log).toEqual([]); // 遲到說明先到也不先套用
    t.overview.resolve({ from: t.from });
    await t.run;
    expect(t.log).toEqual(["overview 2026-12-26", "2026-12 late-2026-12"]);
    expect(t.fetchLate).toHaveBeenCalledTimes(1);
  });
  it("伺服器的月份不同 → 丟掉猜的、改抓正確月份", async () => {
    const t = setup("2027-01-01");
    t.overview.resolve({ from: t.from });
    await t.run;
    expect(t.log).toEqual(["overview 2027-01-01", "2027-01 late-2027-01"]);
  });
  it("遲到說明失敗 → null，不影響總覽", async () => {
    const onLate = vi.fn();
    await loadDayWithLate({
      guessMonth: "2026-12", fetchOverview: async () => ({ from: "2026-12-26" }), fetchLate: async () => { throw new Error("x"); },
      decisions: () => 0, isCurrent: () => true, onOverview: () => {}, onLate,
    });
    expect(onLate).toHaveBeenCalledWith("2026-12", null);
  });
  it("總覽失敗 → 丟出，遲到說明不動；作廢的那一輪什麼都不套用", async () => {
    const bad = setup("");
    bad.overview.reject(new Error("總覽失敗"));
    await expect(bad.run).rejects.toThrow("總覽失敗");
    expect(bad.log).toEqual([]);
    const old = setup("2026-12-26");
    old.stale();
    old.overview.resolve({ from: old.from });
    await old.run;
    expect(old.log).toEqual([]);
  });
  it("重新整理途中做了決定 → 丟掉決定前發出的那份、重抓；重抓途中又決定就再抓", async () => {
    const t = setup("2026-12-26");
    let server = "尚未決定";
    t.fetchLate.mockImplementation(async () => server); // 第一支在 setup 時已發出（決定前）
    server = "不影響";
    t.decide();
    const second = deferred<string>();
    t.fetchLate.mockReturnValueOnce(second.promise);
    t.overview.resolve({ from: t.from });
    await vi.waitFor(() => expect(t.fetchLate).toHaveBeenCalledTimes(2));
    server = "影響";
    t.decide();
    second.resolve("不影響");
    await t.run;
    expect(t.log).toEqual(["overview 2026-12-26", "2026-12 影響"]);
    expect(t.fetchLate).toHaveBeenCalledTimes(3);
  });
});
