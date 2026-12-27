/** 補卡表單、LINE 綁定、登入頁 Google 按鈕的渲染（2026-12-24）。假資料，不連網。 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, replace: () => undefined }) }));
vi.mock("@/lib/api-client", () => ({
  apiFetch: () => Promise.reject(new Error("no network in tests")),
  apiErrorMessage: (_e: unknown, f: string) => f,
  onApiMutation: () => undefined,
}));

import LoginPage from "@/app/login/page";
import { LineBindingBlock } from "@/app/ess/more/_components/LineBindingBlock";
import { LineReminderPanel } from "@/app/admin/module-settings/_components/PunchReminderSettings";
import { LineBindHintCard, lineRemindersOn } from "@/app/ess/_components/LineBindHint";
import { FixPunchForm } from "@/app/ess/requests/_components/FixPunchForm";
import { SheetContent } from "@/components/ess-ui";
import { todayKey } from "@/lib/ess-format";
import { punchSettingsFrom } from "@/lib/punch-settings";

const form = (props: Partial<Parameters<typeof FixPunchForm>[0]> = {}) =>
  renderToStaticMarkup(
    <FixPunchForm initialDate={todayKey()} submitting={false} submitError={null} onSubmit={async () => undefined} {...props} />,
  );

describe("FixPunchForm", () => {
  it("今天補上班：沒有時間欄，說明以送出時間認定", () => {
    const out = form();
    expect(out).toContain("以申請送出的時間認定");
    expect(out).not.toContain('type="time"');
  });
  it("補以前的上班：可填時間並標示事後補卡", () => {
    const out = form({ initialDate: "2026-01-05" });
    expect(out).toContain("事後補卡");
    expect(out).toContain('type="time"');
  });
  it("下班：可填時間；API 要求遲到理由時才出現理由欄（只限那一天的上班卡）", () => {
    expect(form({ initialPunchType: "out" })).toContain("實際下班時間");
    const late = { lateMinutes: 30, threshold: "10:00", punchTime: "10:30", workDate: todayKey() };
    expect(form({ lateRequired: late })).toContain("遲到原因");
    expect(form({ lateRequired: { ...late, workDate: "2026-01-01" } })).not.toContain("遲到原因");
    expect(form({ lateRequired: late, initialPunchType: "out" })).not.toContain("遲到原因");
  });
});

it("BottomSheet 的 footer 在捲動區外面；沒給就不畫", () => {
  const out = renderToStaticMarkup(<SheetContent footer={<button>我知道了</button>}><p>很長的內文</p></SheetContent>);
  expect(out).toMatch(/<div class="[^"]*overflow-y-auto[^"]*"><p>很長的內文<\/p><\/div><div class="shrink-0[^"]*"><button>我知道了/);
  expect(renderToStaticMarkup(<SheetContent>x</SheetContent>)).not.toContain("shrink-0");
});

it("LineBindingBlock：未綁定可產碼、已綁定可解除", () => {
  const status = { available: true, bound: false, addFriendUrl: null };
  expect(renderToStaticMarkup(<LineBindingBlock status={status} onChange={() => undefined} />)).toContain("用 LINE 綁定");
  expect(renderToStaticMarkup(<LineBindingBlock status={{ ...status, bound: true }} onChange={() => undefined} />)).toContain("解除綁定");
});

it("首頁 LINE 提示：只有公司開了 LINE 提醒才算開；可關閉、連到綁定區", () => {
  expect(lineRemindersOn(null)).toBe(false);
  expect(lineRemindersOn({ punchReminders: { enabled: false, channels: ["line"] } })).toBe(false);
  expect(lineRemindersOn({ punchReminders: { enabled: true, channels: [] } })).toBe(false);
  expect(lineRemindersOn({ punchReminders: { enabled: true, channels: ["line"] } })).toBe(true);
  const out = renderToStaticMarkup(<LineBindHintCard onDismiss={() => undefined} />);
  expect(out).toContain('href="/ess/more#line"');
  expect(out).toContain("不再提示");
});

it("後台 LINE 狀態：未接／沿用收檔／已接、未綁定名單、額度與每月最多則數", () => {
  const form = punchSettingsFrom(null);
  const base = { account: "none" as const, active: false, accountId: null, boundCount: 0, optedOutCount: 0, unbound: [{ id: "x", name: "員工甲" }], quota: null, failures: {} };
  const html = (status: Parameters<typeof LineReminderPanel>[0]["status"]) => renderToStaticMarkup(<LineReminderPanel status={status} form={form} />);
  const none = html(base);
  expect(none).toContain("尚未接官方帳號");
  const files = html({ ...base, account: "files", accountId: "@fake" });
  expect(files).toContain("沿用收檔的官方帳號（@fake）");
  expect(files).toContain("不需要再設定金鑰");
  expect(files).toContain("員工才能綁定");
  expect(html({ ...base, account: "files", active: true })).not.toContain("員工才能綁定");
  expect(none).toContain("員工甲");
  expect(none).not.toContain("本月 LINE 已用");
  const on = html({ ...base, account: "notify", active: true, accountId: "@fake", boundCount: 28, unbound: [], quota: { used: 57, limit: 200 }, failures: { quota_exceeded: 2 } });
  expect(on).toContain("已接官方帳號（@fake）");
  expect(on).toContain("2,464");
  expect(on).toContain("額度 200 則");
  expect(on).toContain("超過本月剩餘額度");
  expect(on).toContain("本月額度已用完 2 次");
  expect(on).not.toContain("收檔");
});

describe("登入頁 Google 按鈕", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("預設不顯示，開關開了才顯示", () => {
    expect(renderToStaticMarkup(<LoginPage />)).not.toContain("Google");
    vi.stubEnv("NEXT_PUBLIC_GOOGLE_LOGIN", "true");
    expect(renderToStaticMarkup(<LoginPage />)).toContain("使用 Google 帳號登入");
  });
});
