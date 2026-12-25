import { describe, expect, it } from "vitest";
import { findLatestNonEmptyPeriod, prevPeriod } from "../latest-sheet-period";

/** 舊版：1..12 個月前逐支序列。 */
async function sequential(period: string, fetch: (p: string) => Promise<unknown[]>) {
  for (let back = 1; back <= 12; back += 1) {
    const c = prevPeriod(period, back);
    if ((await fetch(c)).length > 0) return c;
  }
  return null;
}

describe("findLatestNonEmptyPeriod", () => {
  it("選到的月份與序列版完全相同（各種有資料的月份組合）", async () => {
    const cases: string[][] = [[], ["2026-11"], ["2026-10"], ["2026-09", "2026-05"], ["2026-08"], ["2025-12"], ["2026-03", "2026-11"], ["2024-01"]];
    for (const nonEmpty of cases) {
      const f = async (p: string) => (nonEmpty.includes(p) ? [1] : []);
      expect((await findLatestNonEmptyPeriod("2026-12", f))?.period ?? null, nonEmpty.join(",")).toBe(await sequential("2026-12", f));
    }
  });

  it("每批 3 個並行，同時在途不超過 3；找到就停", async () => {
    let inFlight = 0, max = 0;
    const asked: string[] = [];
    const f = async (p: string) => {
      asked.push(p); inFlight++; max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return p === "2026-07" ? [1] : [];
    };
    expect(await findLatestNonEmptyPeriod("2026-12", f)).toEqual({ period: "2026-07", items: [1] });
    expect(max).toBe(3);
    expect(asked.length).toBe(6); // 兩批
  });

  it("全空 → 12 支、null；跨年月份計算正確", async () => {
    const asked: string[] = [];
    expect(await findLatestNonEmptyPeriod("2026-02", async (p) => (asked.push(p), []))).toBeNull();
    expect(asked.length).toBe(12);
    expect(asked[0]).toBe("2026-01");
    expect(asked[1]).toBe("2025-12");
    expect(asked[11]).toBe("2025-02");
  });

  it("isStale（已換月份／重抓）→ 丟棄結果", async () => {
    expect(await findLatestNonEmptyPeriod("2026-12", async () => [1], { isStale: () => true })).toBeNull();
  });

  it("同一批較舊月份失敗、較新月份有資料 → 照序列版回傳較新月份（不丟錯）", async () => {
    const f = async (p: string) => {
      if (p === "2026-10" || p === "2026-09") throw new Error(`boom ${p}`);
      return p === "2026-11" ? [1] : [];
    };
    expect(await findLatestNonEmptyPeriod("2026-12", f)).toEqual({ period: "2026-11", items: [1] });
  });

  it("較新月份失敗 → 丟錯（與序列版相同，即使同批較舊月份有資料）", async () => {
    const f = async (p: string) => {
      if (p === "2026-11") throw new Error("boom newer");
      return p === "2026-10" ? [1] : [];
    };
    await expect(findLatestNonEmptyPeriod("2026-12", f)).rejects.toThrow("boom newer");
  });

  it("較新月份空、中間月份有資料、最舊月份失敗 → 回中間月份", async () => {
    const f = async (p: string) => {
      if (p === "2026-09") throw new Error("boom oldest");
      return p === "2026-10" ? [1] : [];
    };
    expect(await findLatestNonEmptyPeriod("2026-12", f)).toEqual({ period: "2026-10", items: [1] });
  });
});

