/**
 * 打卡後工作日誌提示（2026-12-07）渲染測試：mustChoose 時沒有「稍後」。假資料。
 * 用 react-dom/server 畫對話框本體（BottomSheet 外框需要 document，不在這裡測）。
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));
vi.mock("@/lib/api-client", () => ({
  apiFetch: () => Promise.reject(new Error("no network in tests")),
  apiErrorMessage: (_e: unknown, f: string) => f,
}));

import { WorklogPromptPanel } from "../WorklogPromptSheet";
import type { WorklogPrompt } from "@/lib/worklog";

const noop = () => undefined;
function html(prompt: WorklogPrompt): string {
  return renderToStaticMarkup(<WorklogPromptPanel prompt={prompt} projects={[]} onClose={noop} onGoPlan={noop} onNotify={noop} />);
}

describe("WorklogPromptPanel", () => {
  it("一般提示：「現在填寫」「稍後」，沒有主管辦公室", () => {
    const out = html({ kind: "daily_today", dates: ["2026-12-07"], weekStart: null, mustChoose: false });
    expect(out).toContain("現在填寫");
    expect(out).toContain("稍後");
    expect(out).not.toContain("明早至主管辦公室填寫</button>");
  });

  it("mustChoose（日誌最後機會）：只有「現在填寫」「明早至主管辦公室填寫」，沒有「稍後」", () => {
    const out = html({ kind: "daily_last_chance", dates: ["2026-12-04"], weekStart: null, mustChoose: true });
    expect(out).toContain("現在填寫");
    expect(out).toContain("明早至主管辦公室填寫");
    expect(out).not.toContain("稍後");
    expect(out).toContain("12/4");
  });

  it("mustChoose（週計畫最後機會）：一樣沒有「稍後」", () => {
    const out = html({ kind: "weekly_last_chance", dates: [], weekStart: "2026-12-07", mustChoose: true });
    expect(out).not.toContain("稍後");
    expect(out).toContain("明早至主管辦公室填寫");
  });
});
