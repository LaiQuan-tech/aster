import { act, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount, propsOf, type Mounted } from "@/test-utils/mini-dom";

// 後台少輸入：假別、班別、出勤結算、值日、考核、年度給假各頁，實際畫出來操作，看送出去的內容。全部假資料。
const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<object>()), apiFetch: h.fetch }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({}), usePathname: () => "/" }));
vi.mock("@/app/admin/leave-types/_statutory-presets", () => ({ StatutoryPresetsCard: () => null, deductRateErrorText: () => null }));
vi.mock("@/app/admin/leave-balances/_overview", () => ({ LeaveOverviewPanel: () => null }));
vi.mock("@/lib/ess-state", () => ({ getMeCached: async () => null }));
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

describe("假別", () => {
  it("只改名稱：給薪、特殊假別都不送，既有值不動；改成半薪才送", async () => {
    routes["/leave-types"] = () => ({ leaveTypes: [{ id: "t1", code: "x1", name: "志工假", paid: false, special: true, deduct_rate: "0.00", requiresAttachment: false, statutoryKind: null }] });
    const { default: Page } = await import("@/app/admin/leave-types/page");
    const m = await mount(<Page />);
    expect(m.text()).toContain("志工假法定假別x1全薪");
    expect(m.text()).not.toContain("特殊假別");
    await click(m, "編輯");
    await click(m, "儲存");
    expect(writes).toEqual([{ method: "PATCH", path: "/leave-types/t1", body: { name: "志工假", requiresAttachment: false, statutoryKind: null, appliesTo: "all", color: "#ef7d22", departmentIds: [], employeeIds: [], note: null, quotaDays: null, quotaPeriod: null } }]);
    await click(m, "編輯");
    await change(m.all((n) => n.getAttribute("aria-label") === "給薪").at(-1)!, { value: "half" });
    await click(m, "儲存");
    expect(writes[1]!.body).toMatchObject({ paid: true, deductRate: 0.5 });
  });
});

describe("班別", () => {
  it("標籤看時段、不看勾選；存檔不送夜班欄位", async () => {
    const shift = { break_minutes: 60, break_start: null };
    routes["/shifts"] = () => ({ shifts: [{ ...shift, id: "s1", name: "大夜", start_time: "22:00:00", end_time: "06:00:00", is_night_shift: false }, { ...shift, id: "s2", name: "日班", start_time: "09:00:00", end_time: "18:00:00", is_night_shift: true }] });
    const { default: Page } = await import("@/app/admin/shifts/page");
    const m = await mount(<Page />);
    expect(m.text()).toContain("大夜夜班");
    expect(m.text()).not.toContain("日班夜班");
    await click(m, "編輯");
    await click(m, "儲存");
    expect(writes[0]!.path).toBe("/shifts/s1");
    expect(writes[0]!.body).not.toHaveProperty("isNightShift");
  });
});

describe("出勤結算", () => {
  it("選月份帶出整月起迄；日別是中文下拉", async () => {
    routes["/attendance-days"] = () => ({ attendanceDays: [{ id: "r", employee_id: "a", work_date: "2026-02-07", worked_minutes: 60, late_minutes: 0, overtime_minutes: 0, night_minutes: 0, day_type: "rest_day", anomaly: null }] });
    const { default: Page } = await import("@/app/admin/attendance-settlement/page");
    const m = await mount(<Page />);
    expect(m.text()).not.toContain("截止日");
    expect(m.all((n) => n.nodeName === "TD").map((n) => n.textContent)).toContain("休息日");
    await change(m.all((n) => n.nodeName === "INPUT" && (propsOf(n).type as unknown) === "month")[0]!, { value: "2026-02" });
    expect(reads.at(-1)).toMatch(/from=2026-02-01&to=2026-02-28$/);
    await change(labelled(m, "SELECT", "日別"), { value: "workday" });
    expect(m.text()).toContain("查無結算資料");
  });
});

describe("值日輪播", () => {
  it("打開就帶入上次名單，從下一位開始；可以直接產生", async () => {
    routes["/duty-rosters"] = (url) => ({
      rosters: url.searchParams.get("dutyType")
        ? ["a", "b", "a", "b", "a"].map((employee_id, i) => ({ id: `r${i}`, duty_type: "duty", work_date: `2026-01-0${i + 1}`, employee_id, batch_id: "b1", note: null, employeeName: null }))
        : [],
    });
    routes["/duty-rosters/generate"] = () => ({ batchId: "n", created: 1, skipped: 0, replaced: 0, workdays: 1 });
    const { default: Page } = await import("@/app/admin/duty-rosters/page");
    const m = await mount(<Page />);
    await click(m, "產生輪播");
    expect(m.text()).toContain("已帶入上次的名單與順序");
    await click(m, "產生");
    expect(writes[0]!.body).toMatchObject({ dutyType: "duty", participantEmpIds: ["a", "b"], startEmpId: "b" });
  });
});

describe("考核", () => {
  const TEMPLATE = { id: "k1", name: "年度", active: true, created_at: "", items: [{ key: "quality", label: "品質", weight: 100, maxScore: 10 }] };
  it("新項目自動有代碼、既有代碼不變", async () => {
    routes["/kpi-templates"] = () => ({ templates: [TEMPLATE] });
    routes["/kpi-reviews"] = () => ({ reviews: [] });
    const { default: Page } = await import("@/app/admin/kpi/page");
    const m = await mount(<Page />);
    await click(m, "範本");
    await click(m, "編輯");
    expect(m.text()).not.toContain("代碼");
    await click(m, "＋ 項目");
    await change(m.all((n) => n.nodeName === "INPUT" && n.getAttribute("placeholder") === "工作品質")[1]!, { value: "態度" });
    await click(m, "儲存");
    const items = writes[0]!.body.items as { key: string; label: string }[];
    expect(items[0]).toEqual(TEMPLATE.items[0]);
    expect(items[1]).toMatchObject({ label: "態度", key: expect.stringMatching(/^item_[0-9a-f]{12}$/) });
  });

  it("考核者自動帶部門主管；找不到主管的列出來、不送", async () => {
    routes["/kpi-templates"] = () => ({ templates: [TEMPLATE] });
    routes["/kpi-reviews"] = () => ({ reviews: [] });
    const { default: Page } = await import("@/app/admin/kpi/page");
    const m = await mount(<Page />);
    // 受評者是可搜尋多選：聚焦打開清單，逐一點選員工乙、員工丙。
    const multi = () => m.all((n) => n.getAttribute("aria-label") === "受評者（可多選）")[0]!;
    await act(async () => void propsOf(multi()).onFocus({}));
    for (const name of ["員工乙", "員工丙"]) {
      const opt = m.all((n) => n.attrs.role === "option" && n.textContent.includes(name))[0]!;
      await act(async () => void propsOf(opt).onClick({}));
    }
    expect(m.text()).toContain("員工乙：由 主管甲 評分");
    expect(m.text()).toContain("員工丙：找不到部門主管");
    await click(m, "指派 2 人");
    expect(writes.map((w) => w.body)).toEqual([expect.objectContaining({ employeeId: "a", reviewerEmpId: "boss" })]);
    expect(m.text()).toContain("已指派 1 筆；略過 1 筆");
  });
});

describe("年度給假：搬舊曆年列", () => {
  it.each([[0, false], [2, true]])("還能搬 %i 人 → 顯示：%s；查詢只用預覽", async (n, shown) => {
    routes["/leave-types"] = () => ({ leaveTypes: [] });
    routes["/requests"] = () => ({ requests: [] });
    routes["/leave-balances"] = () => ({ balances: [], dailyRegularHours: 8 });
    routes["/leave-balances/annual-grant"] = () => ({ asOf: "2026-12-27", dryRun: true, basis: "anniversary", leaveTypeCode: "annual", dailyRegularHours: 8, granted: [], skipped: [], migrated: Array.from({ length: n }, () => ({})) });
    const { default: Page } = await import("@/app/admin/leave-balances/page");
    const m = await mount(<Page />);
    await click(m, m.all((x) => x.nodeName === "BUTTON" && x.textContent.includes("給假"))[0]!.textContent.trim());
    expect(m.text().includes("舊的曆年列搬成週年期")).toBe(shown);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((w) => w.body.dryRun === true)).toBe(true);
  });

  const setup = async (grant: (body: Record<string, unknown>) => unknown) => {
    routes["/leave-types"] = () => ({ leaveTypes: [] });
    routes["/requests"] = () => ({ requests: [] });
    routes["/leave-balances"] = () => ({ balances: [], dailyRegularHours: 8 });
    routes["/leave-balances/annual-grant"] = (_url, body) => grant(body);
    const { default: Page } = await import("@/app/admin/leave-balances/page");
    const m = await mount(<Page />);
    await click(m, m.all((x) => x.nodeName === "BUTTON" && x.textContent.includes("給假"))[0]!.textContent.trim());
    return m;
  };
  const result = (body: Record<string, unknown>, n = 1) => ({ asOf: body.asOf ?? "2026-12-27", dryRun: body.dryRun, basis: "anniversary", leaveTypeCode: "annual", dailyRegularHours: 8, granted: [], skipped: [], migrated: Array.from({ length: n }, () => ({})) });
  const run = (m: Mounted) => m.all((n) => n.nodeName === "BUTTON" && n.textContent.trim() === "正式執行")[0]!;
  const previewText = (m: Mounted) => m.all((n) => n.nodeName === "BUTTON" && n.textContent.trim().startsWith("預覽"))[0]!.textContent.trim();
  const real = () => writes.filter((w) => w.body.dryRun === false).map((w) => w.body);

  it("換日期、改搬遷選項都要重新預覽；正式執行沿用預覽的參數", async () => {
    const m = await setup((body) => result(body));
    const box = () => m.all((n) => n.nodeName === "INPUT" && (propsOf(n).type as unknown) === "checkbox")[0]!;
    await click(m, previewText(m));
    expect(propsOf(run(m)).disabled).toBe(false);
    await change(labelled(m, "INPUT", "基準日"), { value: "2027-03-01" });
    expect(propsOf(run(m)).disabled).toBe(true);
    await click(m, previewText(m));
    await change(box(), { checked: true });
    expect(propsOf(run(m)).disabled).toBe(true);
    await click(m, "正式執行"); // 就算繞過按鈕狀態也不會送
    expect(real()).toEqual([]);
    await click(m, previewText(m));
    await click(m, "正式執行");
    expect(real()).toEqual([{ asOf: "2027-03-01", migrate: true, dryRun: false }]);
  });

  it("沒選日期：執行沿用預覽回傳的日期，跨午夜也不會變", async () => {
    const m = await setup((body) => result(body, 0));
    await change(labelled(m, "INPUT", "基準日"), { value: "" });
    await click(m, previewText(m));
    await click(m, "正式執行");
    expect(real()).toEqual([{ asOf: "2026-12-27", migrate: false, dryRun: false }]);
  });

  it("搬遷查詢未完成或失敗：不能執行；再查一次成功才放行", async () => {
    let mode: "pending" | "fail" | "ok" = "pending";
    const m = await setup((body) => {
      if (body.migrate !== true || mode === "ok") return result(body);
      if (mode === "fail") throw new Error("斷線");
      return new Promise(() => {});
    });
    const button = (text: string) => m.all((n) => n.nodeName === "BUTTON" && n.textContent.trim() === text)[0]!;
    const calls = () => writes.length;
    expect(propsOf(button("檢查中…")).disabled).toBe(true);
    const before = calls();
    await click(m, "檢查中…"); // 繞過按鈕狀態也不會送
    expect(calls()).toBe(before);
    expect(propsOf(run(m)).disabled).toBe(true);
    mode = "fail";
    await change(labelled(m, "INPUT", "基準日"), { value: "2027-03-01" });
    expect(m.text()).toContain("暫時不能預覽與執行（斷線）");
    expect(propsOf(button("預覽")).disabled).toBe(true);
    expect(propsOf(run(m)).disabled).toBe(true);
    mode = "ok";
    await click(m, "再查一次");
    await click(m, "預覽");
    expect(propsOf(run(m)).disabled).toBe(false);
  });
});
