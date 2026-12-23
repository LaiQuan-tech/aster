/** 補卡表單、LINE 綁定、登入頁 Google 按鈕的渲染（2026-12-24）。假資料，不連網。 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, replace: () => undefined }) }));
vi.mock("@/lib/api-client", () => ({
  apiFetch: () => Promise.reject(new Error("no network in tests")),
  apiErrorMessage: (_e: unknown, f: string) => f,
}));

import LoginPage from "@/app/login/page";
import { LineBindingBlock } from "@/app/ess/more/_components/LineBindingBlock";
import { FixPunchForm } from "@/app/ess/requests/_components/FixPunchForm";
import { SheetContent } from "@/components/ess-ui";
import { todayKey } from "@/lib/ess-format";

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
  expect(renderToStaticMarkup(<LineBindingBlock status={status} onChange={() => undefined} />)).toContain("產生綁定碼");
  expect(renderToStaticMarkup(<LineBindingBlock status={{ ...status, bound: true }} onChange={() => undefined} />)).toContain("解除綁定");
});

describe("登入頁 Google 按鈕", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("預設不顯示，開關開了才顯示", () => {
    expect(renderToStaticMarkup(<LoginPage />)).not.toContain("Google");
    vi.stubEnv("NEXT_PUBLIC_GOOGLE_LOGIN", "true");
    expect(renderToStaticMarkup(<LoginPage />)).toContain("使用 Google 帳號登入");
  });
});
