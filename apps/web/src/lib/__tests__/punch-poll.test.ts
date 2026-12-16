import { describe, expect, it, vi } from "vitest";
import { PENDING_FIX_POLL_EVERY, PUNCH_POLL_MS, pendingFixDueOnPoll } from "../punch-poll";
import { runWhileVisible } from "../visible-interval";

function fakeDoc(state: "visible" | "hidden") {
  let l: (() => void) | null = null;
  return {
    visibilityState: state as string,
    addEventListener: (_: "visibilitychange", f: () => void) => void (l = f),
    removeEventListener: () => void (l = null),
    fire(s: "visible" | "hidden") { this.visibilityState = s; l?.(); },
  };
}

describe("打卡首頁輪詢降頻", () => {
  it("可見 30 分鐘：請求數 60 → 30（今日打卡 20＋補卡單 10）", () => {
    vi.useFakeTimers();
    const doc = fakeDoc("visible");
    let n = 0, punch = 0, pending = 0;
    const stop = runWhileVisible(doc, PUNCH_POLL_MS, () => {
      punch++;
      if (pendingFixDueOnPoll(n++)) pending++;
    });
    vi.advanceTimersByTime(30 * 60_000);
    stop();
    vi.useRealTimers();
    expect(punch).toBe(20);
    expect(pending).toBe(10);
    expect(punch + pending).toBe(30); // 舊版：60 秒一次 × 2 支 = 60
    expect(PENDING_FIX_POLL_EVERY).toBe(2);
  });

  it("隱藏時不打；切回前景立刻抓一次（不等下一輪）", () => {
    vi.useFakeTimers();
    const doc = fakeDoc("visible");
    const tick = vi.fn();
    const onVisible = vi.fn();
    const stop = runWhileVisible(doc, PUNCH_POLL_MS, tick, onVisible);
    doc.fire("hidden");
    vi.advanceTimersByTime(10 * PUNCH_POLL_MS);
    expect(tick).not.toHaveBeenCalled();
    doc.fire("visible");
    expect(onVisible).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PUNCH_POLL_MS);
    expect(tick).toHaveBeenCalledTimes(1);
    stop();
    vi.useRealTimers();
  });
});
