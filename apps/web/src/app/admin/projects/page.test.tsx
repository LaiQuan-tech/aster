import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, installMiniDom, mount, propsOf, type Mounted } from "@/test-utils/mini-dom";

// 全部假資料：換排序／年度只重抓列表、舊回應不蓋新的、失敗重試。
const h = vi.hoisted(() => ({ list: vi.fn(), clients: vi.fn(), settings: vi.fn(), me: vi.fn(), form: null as null | { disciplines: string[]; vatRate: number } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({ default: ({ children }: { children: string }) => <a>{children}</a> }));
vi.mock("next/dynamic", () => ({ default: () => (p: never) => ((h.form = p), <p>申請單內容</p>) }));
vi.mock("@/components/admin-ui", () => ({
  Card: ({ children }: { children: never }) => <div>{children}</div>,
  Empty: ({ children }: { children: never }) => <p>{children}</p>,
  ErrorText: ({ children }: { children: never }) => <p role="alert">{children}</p>,
  useToast: () => ({ show() {} }),
}));
vi.mock("@/lib/admin-api", () => ({ getDepartments: async () => ({ departments: [] }), getEmployees: async () => ({ employees: [] }) }));
vi.mock("@/lib/company-api", () => ({ listVendors: async () => ({ vendors: [] }) }));
vi.mock("@/lib/ess-state", () => ({ getMeCached: h.me }));
vi.mock("@/lib/projects-api", async (o) => ({ ...(await o<object>()), getProjectSettings: h.settings }));
vi.mock("@/lib/projects-ext-api", async (o) => ({
  ...(await o<object>()), listProjectsExt: h.list, listClients: h.clients, listCompanies: async () => ({ companies: [] }),
}));
installMiniDom();
const { default: Page } = await import("./page");
const { clearPageCache } = await import("@/lib/page-cache");

const rows = (name: string) => ({ projects: [{ id: name, name, code: name, kind: "main", status: "active", register: {} }], registerDisciplines: [] });
const pick = (m: Mounted, label: string, value: string) =>
  act(async () => {
    propsOf(m.all((n) => n.attrs["aria-label"] === label)[0]!).onChange({ target: { value } });
    await new Promise((r) => setTimeout(r, 0));
  });

beforeEach(() => {
  clearPageCache();
  h.list.mockReset();
  h.clients.mockReset().mockResolvedValue({ clients: [] });
  h.settings.mockReset().mockResolvedValue({ settings: { autoArchiveMonths: 6, vatRate: 0.08, disciplines: ["水電"] } });
  h.me.mockReset().mockResolvedValue({ role: "hr_admin" });
});

describe("專案列表頁", () => {
  it("換年度只重抓列表；/project-settings 只打一次；舊年度晚到的回應不蓋掉新的", async () => {
    h.list.mockResolvedValueOnce(rows("初始案"));
    const m = await mount(<Page />);
    expect(m.text()).toContain("初始案");
    const slow = deferred<never>();
    const fast = deferred<never>();
    h.list.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
    const year = String(new Date().getFullYear());
    await pick(m, "歸屬年度", year);
    await pick(m, "歸屬年度", "");
    expect(h.list.mock.calls.map((c) => c[0].year)).toEqual([null, Number(year), null]);
    await act(async () => fast.resolve(rows("新結果") as never));
    await act(async () => slow.resolve(rows("舊結果") as never));
    expect(m.text()).toContain("新結果");
    expect(m.text()).not.toContain("舊結果");
    expect(m.text()).not.toContain("載入中");
    expect([h.settings, h.clients, h.me].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
    await m.unmount();
  });

  it("列表先畫：名冊還沒回來也看得到專案", async () => {
    h.list.mockResolvedValue(rows("案A"));
    const slow = deferred<{ clients: never[] }>();
    h.clients.mockReturnValue(slow.promise);
    const m = await mount(<Page />);
    expect(m.text()).toContain("案A");
    await act(async () => slow.resolve({ clients: [] }));
    expect(m.text()).toContain("專案申請單");
    await m.unmount();
  });

  it("超過 100 列分批顯示：筆數以全部計算，按「顯示更多」補上", async () => {
    const projects = Array.from({ length: 130 }, (_, i) => ({ id: `p${i}`, name: `批次案${i}`, code: `C${i}`, kind: "main", status: "active", register: {} }));
    h.list.mockResolvedValue({ projects, registerDisciplines: [] });
    const m = await mount(<Page />);
    const count = () => m.all((n) => n.nodeName === "TR").length - 1;
    expect(count()).toBe(100);
    expect(m.text()).toContain("共 130 個專案");
    await act(async () => void propsOf(m.all((n) => n.nodeName === "BUTTON" && n.textContent.startsWith("顯示更多"))[0]!).onClick());
    expect(count()).toBe(130);
    await m.unmount();
  });

  it("離開再回來：先顯示上次的列表、背景重抓後換成新的；清空（寫入、登出、切公司）後不再顯示舊的", async () => {
    h.list.mockResolvedValueOnce(rows("舊內容"));
    await (await mount(<Page />)).unmount();
    const slow = deferred<never>();
    h.list.mockReturnValueOnce(slow.promise);
    const m = await mount(<Page />);
    expect(m.text()).toContain("舊內容");
    await act(async () => slow.resolve(rows("新內容") as never));
    expect(m.text()).toContain("新內容");
    expect(m.text()).not.toContain("舊內容");
    await m.unmount();
    clearPageCache();
    h.list.mockReturnValueOnce(deferred<never>().promise);
    const again = await mount(<Page />);
    expect(again.text()).not.toContain("新內容");
    expect(again.text()).toContain("載入中");
    await again.unmount();
  });

  it("名冊載入失敗 → 換條件時會一起重試；之後列表失敗會顯示錯誤、留著原本的列表", async () => {
    h.list.mockResolvedValue(rows("案A"));
    h.clients.mockRejectedValueOnce(new Error("[500] clients"));
    const m = await mount(<Page />);
    expect(m.text()).toContain("案A"); // 名冊失敗不擋列表，但看得到錯誤
    expect(m.text()).toContain("系統暫時有問題，請稍後再試");
    expect(m.text()).not.toContain("尚無專案");
    await pick(m, "歸屬年度", String(new Date().getFullYear()));
    expect(m.text()).toContain("案A");
    expect(h.clients).toHaveBeenCalledTimes(2);
    h.list.mockRejectedValueOnce(new Error("[500] list"));
    await pick(m, "歸屬年度", "");
    expect(m.text()).toContain("系統暫時有問題，請稍後再試");
    expect(m.text()).toContain("案A");
    expect(h.clients).toHaveBeenCalledTimes(2);
    await m.unmount();
  });

  it("沒有財務權限的人：第一次列表失敗、之後列表失敗都看得到錯誤；真的沒有專案才說「尚無專案」", async () => {
    h.me.mockResolvedValue({ role: "manager" });
    h.list.mockRejectedValueOnce(new Error("[500] list"));
    const m = await mount(<Page />);
    expect(m.text()).toContain("系統暫時有問題，請稍後再試");
    expect(m.text()).not.toContain("尚無專案");
    h.list.mockResolvedValueOnce(rows("案A")).mockRejectedValueOnce(new Error("[503] list")).mockResolvedValueOnce({ projects: [] });
    const year = String(new Date().getFullYear());
    await pick(m, "歸屬年度", year);
    expect(m.text()).toContain("案A");
    await pick(m, "歸屬年度", "");
    expect(m.text()).toMatch(/系統暫時有問題，請稍後再試[\s\S]*案A/);
    await pick(m, "歸屬年度", year);
    expect(m.text()).toContain("尚無專案");
    expect(m.all((n) => n.attrs.role === "alert")).toEqual([]);
    await m.unmount();
  });

  it("財務：第一次列表失敗，錯誤只出現一次、不說「尚無專案」", async () => {
    h.list.mockRejectedValueOnce(new Error("[500] list"));
    const m = await mount(<Page />);
    expect(m.all((n) => n.attrs.role === "alert").map((n) => n.textContent)).toEqual(["系統暫時有問題，請稍後再試"]);
    expect(m.text()).not.toContain("尚無專案");
    await m.unmount();
  });

  it("申請單第一次展開才掛載，收起後不卸載；科別與稅率取自同一份設定", async () => {
    h.list.mockResolvedValue(rows("案A"));
    const m = await mount(<Page />);
    const toggle = () => act(async () => void propsOf(m.all((n) => n.attrs["aria-controls"] === "project-application-form")[0]!).onClick());
    expect(m.text()).not.toContain("申請單內容");
    await toggle();
    expect(m.text()).toContain("申請單內容");
    expect(h.form).toMatchObject({ disciplines: ["水電"], vatRate: 0.08 });
    await toggle();
    expect(m.text()).toContain("申請單內容");
    await m.unmount();
  });
});
