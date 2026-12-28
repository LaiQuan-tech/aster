/**
 * 打卡後工作日誌提示（2026-12-07）渲染測試：mustChoose 時沒有「稍後」。假資料。
 * 用 react-dom/server 畫對話框本體（BottomSheet 外框需要 document，不在這裡測）。
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));
vi.mock("@/lib/api-client", () => ({
  onApiMutation: () => () => {},
  apiFetch: () => Promise.reject(new Error("no network in tests")),
  apiErrorMessage: (_e: unknown, f: string) => f,
}));

import { WorklogPromptPanel, submitDailyLog } from "../WorklogPromptSheet";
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

describe("submitDailyLog（最後機會彈窗：本機檢查失敗不可放行關閉）", () => {
  const empty = { content: " ", rows: [{ project: "", note: "" }] };
  it("沒填內容 → 本機錯誤、apiFailure=false、不呼叫 API", async () => {
    const save = vi.fn(() => Promise.resolve());
    const res = await submitDailyLog({ form: empty, projects: [], date: "2026-12-04", save });
    expect(res).toEqual({ ok: false, error: "請至少寫一項工作內容", apiFailure: false });
    expect(save).not.toHaveBeenCalled();
  });
  it("API／網路失敗 → apiFailure=true（才放行關閉），錯誤碼轉中文", async () => {
    const save = vi.fn(() => Promise.reject(Object.assign(new Error("[400] invalid_dates"), { status: 400, code: "invalid_dates" })));
    const res = await submitDailyLog({ form: { content: "做事", rows: [] }, projects: [], date: "2026-12-04", save });
    expect(res).toEqual({ ok: false, error: "選的日期不需要或已填寫日誌", apiFailure: true });
  });
  it("成功 → ok，body 帶總述", async () => {
    const save = vi.fn((_date: string, _body: unknown) => Promise.resolve());
    expect(await submitDailyLog({ form: { content: "做事", rows: [] }, projects: [], date: "2026-12-04", save })).toEqual({ ok: true });
    expect(save).toHaveBeenCalledWith("2026-12-04", { content: "做事", items: [] });
  });
});
