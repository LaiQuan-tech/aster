/** 表單紀錄：日期防抖、更新完成前批次停用、超過 100 列分批。全部假資料。 */
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred, installMiniDom, mount, propsOf, type Mounted } from "@/test-utils/mini-dom";

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace() {}, push() {} }), useSearchParams: () => new URLSearchParams(""), usePathname: () => "/admin/approvals" }));
vi.mock("next/link", () => ({ default: ({ children }: { children: never }) => <a>{children}</a> }));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<object>()), apiFetch: h.fetch, onApiMutation: () => () => {} }));
installMiniDom();
const { default: Page } = await import("./page");
const { clearPageCache } = await import("@/lib/page-cache");
const { clearDirectoryCache } = await import("@/lib/directory-cache");

const row = (i: number) => ({ id: `r${i}`, kind: "leave", status: "pending", employee_id: "e1", current_approver_id: "me", created_at: "2026-12-01T00:00:00Z", payload: {} });
let requests: () => Promise<unknown>;
const requestCalls = () => h.fetch.mock.calls.map((c) => String(c[0])).filter((p) => p.startsWith("/requests"));
const button = (m: Mounted, starts: string) => m.all((n) => n.nodeName === "BUTTON" && n.textContent.trim().startsWith(starts))[0];
const boxes = (m: Mounted) => m.all((n) => n.nodeName === "INPUT" && propsOf(n).type === ("checkbox" as never));

beforeEach(() => {
  clearPageCache();
  clearDirectoryCache();
  h.fetch.mockReset();
  h.fetch.mockImplementation(async (path: string) => {
    if (path.startsWith("/requests")) return requests();
    if (path.startsWith("/me")) return { id: "me", role: "platform_admin" };
    if (path.startsWith("/employees")) return { employees: [{ id: "e1", name: "王小明", emp_no: "001" }] };
    return { departments: [], flows: [] };
  });
});
afterEach(() => vi.useRealTimers());

it("日期連續改動只查最後一次", async () => {
  requests = async () => ({ requests: [] });
  const m = await mount(<Page />);
  const before = requestCalls().length;
  vi.useFakeTimers();
  const date = () => m.all((n) => n.nodeName === "INPUT" && propsOf(n).type === ("date" as never))[0]!;
  for (const value of ["2026-01-01", "2026-02-01", "2026-03-01"]) await act(async () => propsOf(date()).onChange({ target: { value }, currentTarget: { value } }));
  await act(async () => vi.advanceTimersByTime(200));
  expect(requestCalls().length).toBe(before);
  await act(async () => vi.advanceTimersByTime(60));
  const after = requestCalls().slice(before);
  expect(after.length).toBeGreaterThan(0);
  expect(after.every((p) => p.includes("from=2026-03-01"))).toBe(true);
  await m.unmount();
});

it("超過 100 列先畫 100 列；回到本頁先畫上次的，更新完成前（含失敗）勾選了也不能批次核准", async () => {
  requests = async () => ({ requests: Array.from({ length: 130 }, (_, i) => row(i)) });
  const first = await mount(<Page />);
  expect(first.text()).toContain("顯示更多（還有 30 筆）");
  await first.unmount();

  const slow = deferred<unknown>();
  requests = () => slow.promise;
  const m = await mount(<Page />);
  expect(m.text()).toContain("王小明");
  await act(async () => propsOf(boxes(m)[1]!).onChange({ target: { checked: true }, currentTarget: { checked: true } }));
  expect(button(m, "批次核准")!.textContent).toContain("（1）");
  expect(propsOf(button(m, "批次核准")!).disabled).toBe(true);
  await act(async () => slow.reject(new Error("[500] x")));
  expect(propsOf(button(m, "批次核准")!).disabled).toBe(true);
  await m.unmount();
});
