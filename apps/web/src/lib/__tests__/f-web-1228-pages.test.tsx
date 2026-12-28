import { act, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount, propsOf, type Mounted } from "@/test-utils/mini-dom";

// 2026-12-28 前端修正：換月份／換條件的舊資料、連點、讀取失敗。實際畫出來操作。全部假資料。
const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<object>()), apiFetch: h.fetch }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({}), usePathname: () => "/" }));
vi.mock("@/app/admin/leave-types/_statutory-presets", () => ({ StatutoryPresetsCard: () => null, deductRateErrorText: () => null }));
vi.mock("@/app/admin/leave-balances/_overview", () => ({ LeaveOverviewPanel: () => null }));
vi.mock("@/lib/ess-state", async (orig) => ({ ...(await orig<object>()), getMeCached: async () => null, useEssState: () => ({ me: { id: "boss" } }) }));
vi.mock("next/link", () => ({ default: ({ children }: { children: ReactNode }) => <a>{children}</a> }));
vi.mock("@/components/EmployeeCombobox", () => ({ EmployeeCombobox: () => null }));
vi.mock("@/components/admin-ui", async (orig) => {
  const mod = await orig<object>();
  // portal 與動畫不在測試範圍：開著就直接畫內容。
  return { ...mod, useToast: () => ({ show: () => {} }), BottomSheet: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null) };
});

const emp = (id: string, name: string, dept_id: string | null, status = "active") => ({ id, name, dept_id, status, emp_no: null, role: "employee" });
const EMPLOYEES = [emp("boss", "主管甲", "d1"), emp("a", "員工乙", "d1"), emp("b", "員工丙", null)];
const routes: Record<string, (url: URL, body: Record<string, unknown>) => unknown> = {};
let writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
let reads: string[] = [];

beforeEach(() => {
  writes = [];
  reads = [];
  for (const k of Object.keys(routes)) delete routes[k];
  Object.assign(routes, {
    "/employees": () => ({ employees: EMPLOYEES }),
    "/departments": () => ({ departments: [{ id: "d1", parent_id: null, name: "設計", manager_emp_ids: ["boss"] }] }),
    "/approval-flows": () => ({ flows: [] }),
    "/api/tenant/branding": () => ({ branding: null, features: {} }),
  });
  h.fetch.mockReset().mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    const url = new URL(path, "http://x");
    const body = init?.body ? JSON.parse(init.body) : {};
    if (init?.method) writes.push({ method: init.method, path: url.pathname, body });
    else reads.push(path);
    const route = routes[url.pathname];
    if (route) return route(url, body);
    if (init?.method) return { id: "x" };
    throw new Error(`沒有準備 ${path}`);
  });
});

type Node = Parameters<typeof propsOf>[0];
const labelled = (m: Mounted, tag: string, label: string): Node =>
  m.all((n) => n.nodeName === tag && (n.getAttribute("aria-label") === label || !!n.parentNode?.childNodes.some((c) => c !== n && c.nodeName === "LABEL" && c.textContent === label)))[0]!;
const click = (m: Mounted, text: string) =>
  act(async () => {
    await propsOf(m.all((n) => n.nodeName === "BUTTON" && n.textContent.trim() === text)[0]!).onClick!({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 0));
  });
const change = (node: Node, target: object) =>
  act(async () => {
    propsOf(node).onChange!({ target });
    await new Promise((r) => setTimeout(r, 0));
  });


/** 手動放行的回應：模擬慢回來的舊回應。 */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const button = (m: Mounted, text: string | RegExp) => m.all((n) => n.nodeName === "BUTTON" && (typeof text === "string" ? n.textContent.trim() === text : text.test(n.textContent)))[0]!;
const day = (employee_id: string, created_at: string | null) => ({ id: employee_id, employee_id, work_date: "2026-02-07", worked_minutes: 60, late_minutes: 0, overtime_minutes: 0, night_minutes: 0, day_type: "workday", anomaly: null, created_at });

describe("出勤結算", () => {
  it("狀態來自 API、重開頁面不會變回未結算；沒有「拋轉」字眼；篩選正確", async () => {
    routes["/attendance-days"] = () => ({ attendanceDays: [day("a", "2026-03-01T00:00:00Z")] });
    const { default: Page } = await import("@/app/admin/attendance-settlement/page");
    const m = await mount(<Page />);
    const cells = () => m.all((n) => n.nodeName === "TD").map((n) => n.textContent);
    expect(cells()).toContain("已結算");
    expect(m.text()).toContain("下載全部結算 CSV");
    expect(m.text()).not.toContain("拋轉");
    const status = m.all((n) => n.nodeName === "SELECT" && n.childNodes.some((o) => o.textContent === "未結算"))[0]!;
    await change(status, { value: "unsettled" });
    expect(cells()).toEqual([]);
    await change(status, { value: "settled" });
    expect(cells()).toContain("已結算");
    await m.unmount();
  });

  it("結算連送兩次只送一次，送出中停用", async () => {
    routes["/attendance-days"] = () => ({ attendanceDays: [] });
    const wait = deferred<unknown>();
    routes["/attendance-days/settle"] = () => wait.promise;
    routes["/attendance/settle"] = () => wait.promise;
    const { default: Page } = await import("@/app/admin/attendance-settlement/page");
    const m = await mount(<Page />);
    const form = m.all((n) => n.nodeName === "FORM")[0]!;
    const submit = () => act(async () => void propsOf(form).onSubmit!({ preventDefault() {} }));
    await submit();
    await submit();
    expect(writes).toHaveLength(1);
    expect(propsOf(button(m, "結算中…")).disabled).toBe(true);
    await act(async () => wait.reject(new Error("[500] x")));
    await flush();
    expect(propsOf(button(m, "執行結算")).disabled).toBeFalsy();
    expect(m.text()).toContain("系統暫時有問題");
    await m.unmount();
  });

  it("換月份：慢回來的舊月份不蓋掉新月份；失敗時清掉舊數字、不寫成查無資料", async () => {
    const old = deferred<unknown>();
    let mode: "old" | "new" | "fail" = "old";
    routes["/attendance-days"] = () => {
      if (mode === "old") return old.promise;
      if (mode === "fail") throw new Error("[500] x");
      return { attendanceDays: [day("a", "2026-03-01T00:00:00Z")] };
    };
    const { default: Page } = await import("@/app/admin/attendance-settlement/page");
    const m = await mount(<Page />);
    const month = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).type as unknown) === "month")[0]!;
    mode = "new";
    await change(month, { value: "2026-02" });
    await act(async () => old.resolve({ attendanceDays: [day("b", null), day("boss", null)] }));
    await flush();
    const cells = () => m.all((n) => n.nodeName === "TD").map((n) => n.textContent).join("|");
    expect(cells()).toContain("員工乙");
    expect(cells()).not.toContain("員工丙");
    mode = "fail";
    await change(month, { value: "2026-01" });
    expect(cells()).toBe("");
    expect(m.text()).toContain("讀不到結算資料");
    expect(m.text()).not.toContain("查無結算資料");
    await m.unmount();
  });
});

describe("招募", () => {
  const cand = { id: "c1", name: "應徵者甲", status: "offered", requisition_id: null, email: null, phone: null, source: null, resume_url: null, note: null, created_at: "2026-12-01T00:00:00Z" };
  const setup = async () => {
    routes["/job-requisitions"] = () => ({ "job-requisitions": [] });
    routes["/candidates"] = () => ({ candidates: [cand] });
    routes["/interviews"] = () => ({ interviews: [{ id: "i1", candidate_id: "c1", interviewer_emp_id: null, stage: "一面", scheduled_at: null, result: "pending", notes: null }] });
    routes["/offers"] = () => ({ offers: [{ id: "o1", candidate_id: "c1", salary: null, start_date: null, status: "sent", note: null }] });
    const { default: Page } = await import("@/app/admin/recruitment/page");
    return mount(<Page />);
  };
  it("面試紀錄按取消＝不更新；留空確定才送", async () => {
    const m = await setup();
    Object.assign(globalThis.window, { prompt: () => null });
    await click(m, "通過");
    expect(writes).toEqual([]);
    Object.assign(globalThis.window, { prompt: () => "" });
    await click(m, "通過");
    expect(writes).toEqual([{ method: "PATCH", path: "/interviews/i1", body: { result: "pass", notes: null } }]);
    await m.unmount();
  });
  it("接受錄用：人才狀態那一段失敗 → 講清楚哪一段沒更新", async () => {
    const m = await setup();
    routes["/candidates/c1"] = () => { throw new Error("[500] x"); };
    const select = m.all((n) => n.nodeName === "SELECT" && propsOf(n).value === ("sent" as unknown))[0]!;
    await change(select, { value: "accepted" });
    await flush();
    expect(writes.map((w) => w.path)).toEqual(["/offers/o1", "/candidates/c1"]);
    expect(m.text()).toContain("錄用單已改為「已接受」，但「應徵者甲」的人才狀態沒有改成");
    await m.unmount();
  });
  it("錄用單本身失敗 → 顯示原因、不動人才", async () => {
    const m = await setup();
    routes["/offers/o1"] = () => { throw new Error("[403] forbidden"); };
    await change(m.all((n) => n.nodeName === "SELECT" && propsOf(n).value === ("sent" as unknown))[0]!, { value: "declined" });
    expect(writes).toHaveLength(1);
    expect(m.text()).toContain("沒有這個權限");
    await m.unmount();
  });
  it("新增人才連送兩次只建立一筆", async () => {
    const m = await setup();
    const wait = deferred<unknown>();
    h.fetch.mockImplementationOnce(async () => wait.promise);
    const form = m.all((n) => n.nodeName === "FORM" && /加入人才庫/.test(n.textContent))[0]!;
    const name = m.all((n) => n.nodeName === "INPUT" && n.parentNode?.textContent.includes("姓名") === true)[0]!;
    await change(name, { value: "應徵者乙" });
    const before = h.fetch.mock.calls.length;
    const submit = () => act(async () => void propsOf(form).onSubmit!({ preventDefault() {} }));
    await submit();
    await submit();
    expect(h.fetch.mock.calls.length - before).toBe(1);
    await act(async () => wait.resolve({ id: "c2" }));
    await flush();
    await m.unmount();
  });
});

describe("薪資換月份", () => {
  it("新月份還沒讀完：舊月份的張數與全體動作都不能用；讀取失敗也停用", async () => {
    const slip = (period: string, status: string) => ({ id: `p-${period}`, employee_id: "a", period, status, base: "30000", overtime_pay: "0", night_pay: "0", attendance_bonus: "0", gross: "30000", breakdown: { net: 28000 }, sent_at: null });
    const list = (period: string) => ({ period, status: "open", ready: true, summary: { total: 0, ready: 0, blocked: 0, withReminders: 0 }, employees: [] });
    const slow = deferred<unknown>();
    routes["/payroll-periods/2026-10/employees"] = () => list("2026-10");
    routes["/payroll-periods/2026-11/employees"] = () => slow.promise;
    routes["/payslips"] = (url) => ({ payslips: [slip(url.searchParams.get("period")!, "draft")] });
    const { default: Page } = await import("@/app/admin/payroll/page");
    const m = await mount(<Page embeddedPeriod="2026-10" />);
    await flush();
    await click(m, button(m, /^更多/).textContent.trim());
    expect(propsOf(button(m, /^全部定案（1）$/)).disabled).toBeFalsy();
    await act(async () => m.rerender(<Page embeddedPeriod="2026-11" />));
    await flush();
    const locked = () => m.all((n) => n.nodeName === "BUTTON" && /^(全部定案|批次寄送|執行薪資)/.test(n.textContent.trim())).map((n) => propsOf(n).disabled);
    expect(locked().length).toBeGreaterThan(1);
    expect(locked().every(Boolean)).toBe(true);
    expect(m.text()).not.toContain("全部定案（1）");
    await act(async () => slow.reject(new Error("[500] x")));
    await flush();
    expect(locked().every(Boolean)).toBe(true);
    expect(m.text()).toContain("重新讀取");
    await m.unmount();
  });
});

describe("慢回來的舊回應與讀取失敗", () => {
  it("客戶：讀取失敗不寫成「尚無客戶」", async () => {
    routes["/option-lists"] = () => ({ lists: [] });
    routes["/clients"] = () => { throw new Error("[500] x"); };
    const { default: Page } = await import("@/app/admin/clients/page");
    const m = await mount(<Page />);
    await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
    expect(m.text()).toContain("讀不到資料，請重試");
    expect(m.text()).not.toContain("尚無客戶");
    await m.unmount();
  });
  it("行事曆：失敗時不顯示預設例假當成真的", async () => {
    routes["/calendar"] = () => { throw new Error("[500] x"); };
    const { default: Page } = await import("@/app/admin/calendar/page");
    const m = await mount(<Page />);
    await flush();
    expect(m.text()).toMatch(/讀不到 \d{4} 年的行事曆/);
    expect(m.text()).toContain("國定假日 — 天");
    await m.unmount();
  });
  it("考核：換期間後慢回來的舊結果不蓋掉新的", async () => {
    const review = (id: string, employee_id: string) => ({ id, employee_id, reviewer_emp_id: "boss", template_id: "k1", period: "x", scores: [], total_score: null, status: "draft", created_at: "", updated_at: "" });
    const old = deferred<unknown>();
    let first = true;
    routes["/kpi-templates"] = () => ({ templates: [] });
    routes["/kpi-reviews"] = () => { if (first) { first = false; return old.promise; } return { reviews: [review("n", "a")] }; };
    const { default: Page } = await import("@/app/admin/kpi/page");
    const m = await mount(<Page />);
    const period = m.all((n) => n.nodeName === "INPUT" && /期間/.test(n.parentNode?.textContent ?? ""))[0]!;
    await change(period, { value: "2026-Q1" });
    await act(async () => old.resolve({ reviews: [review("o", "b")] }));
    await flush();
    const cells = m.all((n) => n.nodeName === "TD").map((n) => n.textContent).join("|");
    expect(cells).toContain("員工乙");
    expect(cells).not.toContain("員工丙");
    await m.unmount();
  });
  it("專案任務：讀不到就說讀不到，重試成功才顯示", async () => {
    let ok = false;
    routes["/projects/p1/tasks"] = () => { if (!ok) throw new Error("[500] x"); return { tasks: [], comments: [] }; };
    routes["/project-templates"] = () => ({ templates: [] });
    const { ProjectTasksCard } = await import("@/app/admin/projects/[id]/_sections/ProjectTasksCard");
    const m = await mount(<ProjectTasksCard projectId="p1" />);
    expect(m.text()).toContain("讀不到，請重試");
    expect(m.text()).not.toContain("尚無任務");
    ok = true;
    await click(m, "重試");
    await flush();
    expect(m.text()).toContain("尚無任務");
    await m.unmount();
  });
  it("員工端考核：顯示受評者姓名，沒有姓名不顯示代碼", async () => {
    const review = (id: string, employee_name: string | null) => ({ id, employee_id: `1234abcd-${id}`, employee_name, reviewer_emp_id: "boss", template_id: "k1", period: "2026", scores: [], total_score: null, status: "draft", created_at: "", updated_at: "" });
    routes["/kpi-templates"] = () => ({ templates: [] });
    routes["/kpi-reviews"] = () => ({ reviews: [review("1", "員工乙"), review("2", null)] });
    const { default: Page } = await import("@/app/ess/kpi/page");
    const m = await mount(<Page />);
    expect(m.text()).toContain("員工乙");
    expect(m.text()).toContain("（無法顯示姓名）");
    expect(m.text()).not.toContain("1234abcd");
    await m.unmount();
  });
});
