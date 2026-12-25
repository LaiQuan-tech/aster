import { describe, expect, it } from "vitest";
import { loadLateReportsData } from "../late-reports-loader";

const r = (id: string) => ({ id }) as never;
const month = (canDecide: boolean) => ({ lateReports: [r("a"), r("b")], canDecide }) as never;
const undecided = { lateReports: [r("b"), r("c"), r("d")], canDecide: true } as never;
const tick = (ms: number) => new Promise((res) => setTimeout(res, ms));

/** 舊版（改前 LateReportsSection.load）照抄：本月 → canDecide 才序列抓未決定。 */
async function oldLoad(fetchMonth: () => Promise<never>, fetchUndecided: () => Promise<never>) {
  const m = (await fetchMonth()) as { lateReports: { id: string }[]; canDecide: boolean };
  let list = m.lateReports;
  if (m.canDecide) {
    const u = (await fetchUndecided()) as { lateReports: { id: string }[] };
    const seen = new Set(list.map((x) => x.id));
    list = [...list, ...u.lateReports.filter((x) => !seen.has(x.id))];
  }
  return { reports: list, canDecide: m.canDecide };
}

describe("loadLateReportsData：結果與舊版序列相同、老闆時兩支並行", () => {
  for (const canDecide of [true, false]) {
    for (const boss of [true, false]) {
      it(`canDecide=${canDecide} 猜老闆=${boss}`, async () => {
        const calls: string[] = [];
        let inFlight = 0, max = 0;
        const busy = async () => { max = Math.max(max, ++inFlight); await tick(20); inFlight--; };
        const fm = async () => (calls.push("month"), await busy(), month(canDecide));
        const fu = async () => (calls.push("undecided"), await busy(), undecided);
        const got = await loadLateReportsData({ fetchMonth: fm, fetchUndecided: fu, looksLikeBoss: async () => boss });
        if (canDecide && boss) expect(max).toBe(2); // 兩支同時在途：約 1 個 RTT，不是 2 個（不量時間，機器忙時會誤判）
        if (!boss) expect(calls.filter((c) => c === "undecided").length).toBe(canDecide ? 1 : 0);
        expect(got).toEqual(await oldLoad(fm as never, fu as never));
      });
    }
  }

  it("未決定那支失敗：是老闆 → 整段報錯（同舊版）；不是老闆 → 不影響", async () => {
    const fail = async () => { throw new Error("boom"); };
    await expect(loadLateReportsData({ fetchMonth: async () => month(true), fetchUndecided: fail, looksLikeBoss: async () => true })).rejects.toThrow("boom");
    await expect(loadLateReportsData({ fetchMonth: async () => month(false), fetchUndecided: fail, looksLikeBoss: async () => true })).resolves.toEqual({ reports: [r("a"), r("b")], canDecide: false });
  });

  it("判斷老闆失敗 → 當不是老闆，照舊序列補抓", async () => {
    const got = await loadLateReportsData({ fetchMonth: async () => month(true), fetchUndecided: async () => undecided, looksLikeBoss: async () => { throw new Error("me 401"); } });
    expect(got.reports.map((x: { id: string }) => x.id)).toEqual(["a", "b", "c", "d"]);
  });
});
