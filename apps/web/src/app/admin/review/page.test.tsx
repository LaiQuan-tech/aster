/** 審核中心：先到先畫、單一來源失敗不影響其他、處理後只重抓該類。全部假資料。 */
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, installMiniDom, mount, propsOf, type Mounted } from "@/test-utils/mini-dom";

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("next/link", () => ({ default: ({ children }: { children: never }) => <a>{children}</a> }));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<object>()), apiFetch: h.fetch, onApiMutation: () => () => {} }));
vi.mock("@/lib/ess-state", async (orig) => ({ ...(await orig<object>()), getBrandingCached: async () => ({ features: null }) }));
installMiniDom();
const { default: Page } = await import("./page");
const { clearDirectoryCache } = await import("@/lib/directory-cache");

const form = (id: string, name: string) => ({
  id, kind: "leave", employee_name: name, department_name: "工程部", current_step: 1, total_steps: 1, created_at: "2026-12-01T00:00:00Z", payload: {},
});
const empty = (path: string): unknown => {
  if (path.startsWith("/attendance-sheets")) return { sheets: [] };
  if (path.startsWith("/late-reports")) return { canDecide: false, lateReports: [], scope: "all" };
  if (path.startsWith("/employees")) return { employees: [] };
  return { requests: [], disbursements: [], claims: [], items: [], runs: [], canApprove: false, offers: [], "job-requisitions": [], reviews: [], announcements: [], categories: [], candidates: [] };
};
let routes: Record<string, () => Promise<unknown>>;
const isForms = (path: string) => path.includes("pending-approval") && !path.includes("disbursement");
const paths = () => h.fetch.mock.calls.map((c) => String(c[0]));
const button = (m: Mounted, text: string) => m.all((n) => n.nodeName === "BUTTON" && n.textContent.trim() === text)[0];

beforeEach(() => {
  clearDirectoryCache();
  routes = {};
  h.fetch.mockReset();
  h.fetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") return {};
    if (isForms(path) && routes.forms) return routes.forms();
    if (path.startsWith("/vendor") && routes.vendor) return routes.vendor();
    return empty(path);
  });
});

describe("審核中心", () => {
  it("先到的先畫；還有類別沒到前不能按；到齊才開放", async () => {
    const slow = deferred<unknown>();
    routes = { forms: async () => ({ requests: [form("r1", "王小明")] }), vendor: () => slow.promise };
    const m = await mount(<Page />);
    expect(m.text()).toContain("王小明");
    expect(propsOf(button(m, "核准")!).disabled).toBe(true);
    await act(async () => slow.resolve({ requests: [] }));
    expect(propsOf(button(m, "核准")!).disabled).toBeFalsy();
    await m.unmount();
  });

  it("一類失敗：其他照常、講明是哪一類；不會說全部處理完", async () => {
    routes = { forms: async () => ({ requests: [form("r1", "王小明")] }), vendor: async () => Promise.reject(Object.assign(new Error("[500] x"), { status: 500 })) };
    const m = await mount(<Page />);
    expect(m.text()).toContain("王小明");
    expect(m.text()).toContain("載入失敗，請重新整理再試");
    await m.unmount();
    routes.forms = async () => ({ requests: [] });
    const again = await mount(<Page />);
    expect(again.text()).not.toContain("全部處理完了");
    await again.unmount();
  });

  it("核准後那一列立刻收掉，只重抓表單這一類", async () => {
    routes = { forms: async () => ({ requests: [form("r1", "王小明"), form("r2", "李小華")] }) };
    const m = await mount(<Page />);
    h.fetch.mockClear();
    const slow = deferred<unknown>();
    routes.forms = () => slow.promise;
    await act(async () => propsOf(button(m, "核准")!).onClick());
    expect(m.text()).not.toContain("王小明");
    expect(m.text()).toContain("李小華");
    expect(paths()).toHaveLength(2); // 核准＋重抓表單
    expect(isForms(paths()[1]!)).toBe(true);
    await act(async () => slow.resolve({ requests: [form("r2", "李小華")] }));
    expect(m.text()).toContain("李小華");
    await m.unmount();
  });
});
