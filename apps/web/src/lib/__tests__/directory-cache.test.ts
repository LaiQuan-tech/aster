import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "../api-client";
import { clearDirectoryCache, DIRECTORY_TTL_MS, getDepartmentsCached, getDirectoryCached, getEmployeesCached } from "../directory-cache";
import { listVendors } from "../company-api";
import { listClients, listCompanies } from "../projects-ext-api";

let calls: { url: string; method: string }[];
let fail = false;
beforeEach(() => {
  clearDirectoryCache();
  calls = [];
  fail = false;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET" });
    if (fail) return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
    const body = url.endsWith("/employees") ? { employees: [{ id: "e1" }, { id: "e2" }] } : url.endsWith("/departments") ? { departments: [{ id: "d1" }] } : { ok: true };
    return new Response(JSON.stringify(body), { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const gets = (suffix: string) => calls.filter((c) => c.method === "GET" && c.url.endsWith(suffix)).length;

describe("directory-cache：員工／部門跨頁快取", () => {
  it("同時多個呼叫只打一支；TTL 內換頁不重抓；過期重抓", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [a, b] = await Promise.all([getEmployeesCached(), getEmployeesCached()]);
    expect(a.employees).toEqual(b.employees);
    await getEmployeesCached();
    expect(gets("/employees")).toBe(1);
    vi.setSystemTime(Date.now() + DIRECTORY_TTL_MS + 1);
    await getEmployeesCached();
    expect(gets("/employees")).toBe(2);
  });

  it("本分頁任何寫入（非 GET）→ 立刻失效", async () => {
    await getEmployeesCached();
    await getDepartmentsCached();
    await apiFetch("/employees/e1", { method: "PATCH", body: "{}" });
    await getEmployeesCached();
    await getDepartmentsCached();
    expect(gets("/employees")).toBe(2);
    expect(gets("/departments")).toBe(2);
    // GET 不會讓快取失效
    await apiFetch("/something");
    await getEmployeesCached();
    expect(gets("/employees")).toBe(2);
  });

  it("寫入失敗也失效（可能已部分寫入）；讀取失敗不快取", async () => {
    await getEmployeesCached();
    fail = true;
    await expect(apiFetch("/departments", { method: "POST", body: "{}" })).rejects.toThrow();
    await expect(getEmployeesCached()).rejects.toThrow();
    fail = false;
    const r = await getEmployeesCached();
    expect(r.employees).toHaveLength(2);
    expect(gets("/employees")).toBe(3);
  });

  it("每次回傳新陣列：呼叫端就地排序／增刪不汙染快取；登出（clear）後重抓", async () => {
    const a = await getEmployeesCached();
    a.employees.reverse();
    a.employees.push({ id: "x" } as never);
    const b = await getEmployeesCached();
    expect(b.employees.map((e) => e.id)).toEqual(["e1", "e2"]);
    clearDirectoryCache();
    await getEmployeesCached();
    expect(gets("/employees")).toBe(2);
  });

  it("回傳深拷貝：呼叫端改員工／部門物件的欄位不汙染快取，兩次呼叫拿到的不是同一個物件", async () => {
    const a = await getEmployeesCached();
    (a.employees[0] as { name?: string }).name = "被改掉";
    (a.employees[1] as { id: string }).id = "zz";
    const b = await getEmployeesCached();
    expect(b.employees).toEqual([{ id: "e1" }, { id: "e2" }]);
    expect(b.employees[0]).not.toBe(a.employees[0]);
    const d1 = await getDepartmentsCached();
    (d1.departments[0] as { id: string }).id = "dz";
    const d2 = await getDepartmentsCached();
    expect(d2.departments).toEqual([{ id: "d1" }]);
    expect(gets("/employees")).toBe(1);
    expect(gets("/departments")).toBe(1);
  });

  it("選項清單（廠商、公司、客戶）同樣共用一份、寫入後重抓；關鍵字搜尋不走快取；fresh 一定重抓", async () => {
    await Promise.all([listVendors(), listVendors(), listCompanies(), listCompanies(), listClients(), listClients()]);
    expect([gets("/vendors"), gets("/companies"), gets("/clients")]).toEqual([1, 1, 1]);
    await apiFetch("/vendors", { method: "POST", body: "{}" });
    await listVendors();
    expect(gets("/vendors")).toBe(2);
    await listVendors("甲");
    await listVendors("甲");
    expect(calls.filter((c) => c.url.includes("/vendors?")).length).toBe(2);
    await getDirectoryCached("/clients", { fresh: true });
    await listClients(undefined, { fresh: true });
    expect(gets("/clients")).toBe(3);
  });
});
