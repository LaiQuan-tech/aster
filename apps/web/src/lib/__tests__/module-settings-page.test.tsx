import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount, propsOf, type Mounted } from "@/test-utils/mini-dom";

// 規則參數頁：實際畫出整頁、按「儲存」，看送出去的內容。全部假資料。
const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<object>()), apiFetch: h.fetch }));
vi.mock("@/app/admin/module-settings/_components/PunchReminderSettings", () => ({ PunchReminderSettings: () => null }));
vi.mock("@/app/admin/module-settings/StatutoryInsuranceCard", () => ({ StatutoryInsuranceCard: () => null }));
const { default: Page } = await import("@/app/admin/module-settings/page");

const config = (over: object) => ({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: {
    holidayPricing: "rule",
    rules: [
      { when: "weekday_ot", multiplier: 1.334, tiers: [{ uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.666667 }] },
      { when: "rest_day", multiplier: 1.67, minChargeHours: 4 },
    ],
  },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "monthly", dailyRegularHours: 8 },
  ...over,
});
const NOW = config({});
const LATER = config({ allowance: { mealTaxFreeMonthly: 2000 } });
let puts: { path: string; body: Record<string, unknown> }[] = [];
let features: Record<string, unknown> = {};

beforeEach(() => {
  puts = [];
  features = {};
  h.fetch.mockReset().mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(init.body!);
      puts.push({ path, body });
      return path === "/rule-config" ? { id: "r", version: 3, effectiveFrom: body.effectiveFrom ?? "2090-01-01" } : { branding: null, features: { ...features, ...body.features } };
    }
    if (path === "/rule-config") return { config: NOW, version: 1, isDefault: false, effectiveFrom: "2020-01-01" };
    if (path.startsWith("/rule-config/versions")) {
      const row = { createdAt: null, active: false, configValid: true };
      return [{ ...row, version: 1, effectiveFrom: "2020-01-01", config: NOW }, { ...row, version: 2, effectiveFrom: "2098-05-01", config: LATER }];
    }
    if (path.startsWith("/leave-types")) return { leaveTypes: [{ id: "t", code: "annual", name: "特休", paid: true, deduct_rate: null }] };
    if (path === "/api/tenant/branding") return { branding: null, features };
    throw new Error(`沒有準備 ${path}`);
  });
});

const button = (m: Mounted, text: string) => m.all((n) => n.nodeName === "BUTTON" && n.textContent === text)[0]!;
const click = (m: Mounted, text: string) => act(async () => { await propsOf(button(m, text)).onClick!({}); });
const field = (m: Mounted, label: string) => m.all((n) => n.nodeName === "INPUT" && n.getAttribute("aria-label") === label)[0]!;

describe("規則參數頁", () => {
  it("年度狀態卡已拿掉；沒改就按儲存不會存新版", async () => {
    const m = await mount(<Page />);
    expect(m.text()).not.toContain("年度狀態與差勤參數");
    await click(m, "儲存加班與計薪參數");
    await click(m, "儲存特休設定");
    expect(m.text()).toContain("沒有要儲存的修改");
    expect(puts).toEqual([]);
  });

  it("改平日第二段倍率：只差那一個數字；提醒已排定的下一版不含這次修改", async () => {
    const m = await mount(<Page />);
    await act(async () => { propsOf(field(m, "加班分段倍率 · 平日延長工時 第 2 段倍率")).onChange!({ target: { value: "1.7" } }); });
    await click(m, "儲存加班與計薪參數");
    const expected = structuredClone(NOW);
    expected.overtime.rules[0]!.tiers![1]!.multiplier = 1.7;
    expect(puts).toEqual([{ path: "/rule-config", body: expected }]);
    expect(m.text()).toContain("第 2 版已排定 2098-05-01 生效");
  });

  it("進階收著時，裡面填錯的原因看得到", async () => {
    const m = await mount(<Page />);
    await click(m, "勞健保");
    const rate = m.all((n) => n.getAttribute("data-testid") === "employer-pension-rate")[0]!;
    await act(async () => { propsOf(rate).onChange!({ target: { value: "3" } }); });
    let p = rate.parentNode;
    while (p && !p.hasAttribute("hidden")) p = p.parentNode;
    expect(p).not.toBeNull(); // 欄位在收合的區塊裡
    const shown = m.all((n) => n.textContent === "雇主提撥率不得低於 6%（勞工退休金條例 §14）" && !p!.contains(n));
    expect(shown.length).toBeGreaterThan(0);
  });

  it("表單參數：沒設定過＝不送審、匯款帳號不亮；只送改過的鍵，讀最新的值合併", async () => {
    const m = await mount(<Page />);
    await click(m, "表單參數");
    const pressed = () => m.all((n) => n.getAttribute("aria-pressed") === "true").map((n) => n.textContent);
    expect(pressed()).not.toContain("匯款帳號");
    expect(pressed()).toContain("通訊資料");
    features = { formParameters: { attachmentLimitKb: 500 }, approval: { fallbackApproverEmpId: "x" } };
    const box = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).type as unknown) === "checkbox")[0]!;
    await act(async () => { propsOf(box).onChange!({ target: { checked: true } }); });
    expect(pressed()).toContain("匯款帳號");
    await click(m, "儲存表單參數");
    expect(puts).toEqual([{ path: "/api/tenant/settings", body: { features: { formParameters: { attachmentLimitKb: 500, myDataRequiresApproval: true } } } }]);
  });
});
