import { act, useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, installMiniDom, mount, propsOf, type Mounted } from "@/test-utils/mini-dom";

// 全部假資料。各卡片換成最小替身，只看頁面層：何時換資料、草稿、失敗與競態。
const h = vi.hoisted(() => ({
  id: "p1",
  load: vi.fn(),
  update: vi.fn(async () => ({})),
  sheet: null as null | Record<string, never>,
  status: null as null | Record<string, never>,
  contracts: null as null | Record<string, never>,
  renders: { status: 0, contracts: 0, billings: 0, share: 0, documents: 0 } as Record<string, number>,
  mounts: { status: 0 },
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: h.id }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({ default: ({ children }: { children: unknown }) => <a>{children as string}</a> }));
vi.mock("next/dynamic", () => ({
  default: (loader: () => unknown) => {
    const name = /_sections\/(\w+)/.exec(String(loader))?.[1];
    return function Dyn() {
      if (name === "BonusShareCard") h.renders.share += 1;
      return null;
    };
  },
}));
vi.mock("@/lib/project-detail-load", () => ({ loadProjectDetailData: h.load }));
vi.mock("@/lib/projects-ext-api", async (orig) => ({ ...(await orig<object>()), updateProjectFields: h.update }));
vi.mock("@/components/useUnsavedChangesGuard", () => ({ useUnsavedChangesGuard: () => {} }));
vi.mock("./_sections/ApplicationSheet", () => ({
  ApplicationSheet: (p: Record<string, never>) => {
    h.sheet = p;
    return <p>地址={(p.draft as { siteAddress: string }).siteAddress}</p>;
  },
}));
vi.mock("./_sections/StatusCard", () => ({
  StatusCard: (p: Record<string, never>) => {
    h.status = p;
    h.renders.status += 1;
    useEffect(() => { h.mounts.status += 1; }, []);
    return null;
  },
}));
vi.mock("./_sections/ContractsCard", () => ({ ContractsCard: (p: Record<string, never>) => { h.contracts = p; h.renders.contracts += 1; return null; } }));
vi.mock("./_sections/BillingsCard", () => ({ BillingsCard: () => { h.renders.billings += 1; return null; } }));
vi.mock("./_sections/DocumentsCard", () => ({ DocumentsCard: () => { h.renders.documents += 1; return null; } }));
vi.mock("./_sections/SubcontractsCard", () => ({ SubcontractsCard: () => null }));
vi.mock("./_sections/ProjectSettingsCard", () => ({ ProjectSettingsCard: () => null }));
vi.mock("./_sections/ReplacedStageLock", () => ({
  ReplacedUnpaidCard: () => null, LockedBonusDatesCard: () => null, ReplacedStageBanner: () => null, missingBonusRate: () => false,
}));

installMiniDom();
const { default: Page } = await import("./page");

function data(id: string, name: string, over: Record<string, unknown> = {}) {
  return {
    detail: {
      project: { id, name, code: null, kind: "main", siteAddress: "舊地址", designScope: [], engineers: [], client: null, clientId: null, ...over },
      access: { finance: true, bonus: false },
      money: { amountUntaxed: 100, vatRate: 0.05 },
    },
    members: { members: [], bonusPool: null }, adjustments: { adjustments: [] }, documents: { documents: [], canSeeContractDocs: false },
    contracts: [], schedule: { installments: [] }, subcontracts: { subcontracts: [] }, departments: { departments: [] }, employees: { employees: [] },
    vendors: { vendors: [] }, companies: { companies: [] }, settings: null, mains: { projects: [] }, clients: { clients: [] },
    me: { role: "hr_admin" }, versions: null, shares: null,
    reuse: { tag: `reuse-${name}` },
  } as never;
}
const wrapper = (m: Mounted) => m.all((n) => "aria-busy" in n.attrs)[0];
const type = (siteAddress: string) =>
  act(async () => (h.sheet!.onDraftChange as (f: unknown) => void)((d: object) => ({ ...d, siteAddress })));
/** 按下存檔並讓它跑到「重新載入」；重抓可能還沒回來，所以不等它。 */
const save = () => act(async () => void (h.status!.saveProjectField as (p: object) => Promise<void>)({ name: "x" }));

beforeEach(() => {
  h.id = "p1";
  h.load.mockReset();
  h.mounts.status = 0;
});

describe("專案明細頁：存檔後重新載入", () => {
  it("重抓期間留著舊畫面並鎖住；新資料到了才換、卡片重掛；沿用上次的名冊", async () => {
    h.load.mockResolvedValueOnce(data("p1", "甲案"));
    const m = await mount(<Page />);
    expect(m.text()).toContain("甲案");
    expect(h.load.mock.calls[0]![1].reuse).toBeNull();
    const d = deferred<never>();
    h.load.mockReturnValueOnce(d.promise);
    await save();
    expect(m.text()).toContain("甲案");
    expect(m.text()).not.toContain("載入中");
    expect(wrapper(m)!.hasAttribute("inert")).toBe(true);
    expect(h.load.mock.calls[1]![1].reuse).toEqual({ tag: "reuse-甲案" });
    await act(async () => d.resolve(data("p1", "甲案改名")));
    expect(m.text()).toContain("甲案改名");
    expect(wrapper(m)!.hasAttribute("inert")).toBe(false);
    expect(h.mounts.status).toBe(2);
    await m.unmount();
  });

  it("只改專案欄位：沿用不受影響的部分；其他重抓、或上一次沒讀完時整份重抓", async () => {
    const first = data("p1", "甲案");
    h.load.mockResolvedValueOnce(first);
    const m = await mount(<Page />);
    h.load.mockRejectedValueOnce(new Error("[500] boom"));
    await save();
    expect(h.load.mock.calls[1]![1].keep).toBe(first);
    h.load.mockResolvedValue(data("p1", "甲案"));
    await save();
    expect(h.load.mock.calls[2]![1].keep).toBeUndefined();
    await act(async () => void (h.status!.load as () => Promise<void>)());
    expect(h.load.mock.calls[3]![1].keep).toBeUndefined();
    await m.unmount();
  });

  it("未儲存的申請單輸入：重抓後保留；別欄換成新值；跟新資料一致就清掉", async () => {
    h.load.mockResolvedValueOnce(data("p1", "甲案"));
    const m = await mount(<Page />);
    await type("新地址");
    h.load.mockResolvedValueOnce(data("p1", "甲案", { projectNo: "N-1" }));
    await save();
    expect(m.text()).toContain("地址=新地址");
    expect((h.sheet!.draft as { projectNo: string }).projectNo).toBe("N-1");
    h.load.mockResolvedValueOnce(data("p1", "甲案", { siteAddress: "別人改的" }));
    await type("舊地址"); // 改回原值＝沒動過
    await save();
    expect(m.text()).toContain("地址=別人改的");
    await m.unmount();
  });

  it("重新載入失敗：明講畫面是更新前的資料、保留未存輸入，可再試一次", async () => {
    h.load.mockResolvedValueOnce(data("p1", "甲案"));
    const m = await mount(<Page />);
    await type("打到一半");
    h.load.mockRejectedValueOnce(new Error("[500] boom"));
    await save();
    const alert = m.all((n) => n.attrs.role === "alert")[0]!;
    expect(alert.textContent).toContain("以下仍是更新前的資料");
    expect(m.text()).toContain("地址=打到一半");
    expect(wrapper(m)!.hasAttribute("inert")).toBe(false);
    h.load.mockResolvedValueOnce(data("p1", "甲案新"));
    await act(async () => void propsOf(m.all((n) => n.localName === "button" && n.textContent === "重新載入")[0]!).onClick());
    expect(m.text()).toContain("甲案新");
    expect(m.text()).toContain("地址=打到一半");
    expect(m.text()).not.toContain("以下仍是更新前的資料");
    await m.unmount();
  });

  it("換專案：先整頁載入中；舊專案晚到的回應、舊卡片的重抓都不會蓋掉新專案", async () => {
    h.load.mockResolvedValueOnce(data("p1", "甲案"));
    const m = await mount(<Page />);
    const oldLoad = h.status!.load as () => Promise<void>;
    const late = deferred<never>();
    h.load.mockReturnValueOnce(late.promise);
    await save();
    const next = deferred<never>();
    h.load.mockReturnValueOnce(next.promise);
    h.id = "p2";
    await m.rerender(<Page />);
    expect(m.text()).toBe("載入中…");
    await act(async () => late.resolve(data("p1", "甲案晚到")));
    expect(m.text()).toBe("載入中…");
    await act(async () => next.resolve(data("p2", "乙案")));
    expect(m.text()).toContain("乙案");
    const calls = h.load.mock.calls.length;
    await act(async () => oldLoad());
    expect(h.load.mock.calls.length).toBe(calls);
    expect(m.text()).toContain("乙案");
    await m.unmount();
  });

  it("申請單存檔後：重抓期間告訴申請單「更新中」，成功才放行結果；失敗講明是舊資料，結果仍保留", async () => {
    h.load.mockResolvedValueOnce(data("p1", "甲案"));
    const m = await mount(<Page />);
    const report = { steps: [{ section: "project", label: "專案", status: "ok" }], notices: [] };
    const sheetSave = () => act(async () => {
      (h.sheet!.onSaveReport as (r: unknown) => void)(report);
      void (h.sheet!.load as () => Promise<void>)();
    });
    const d = deferred<never>();
    h.load.mockReturnValueOnce(d.promise);
    expect(h.sheet!.reloadState).toBeNull();
    await sheetSave();
    expect(h.sheet).toMatchObject({ reloadState: "loading", saveReport: report });
    await act(async () => d.resolve(data("p1", "甲案")));
    expect(h.sheet).toMatchObject({ reloadState: null, saveReport: report });
    h.load.mockRejectedValueOnce(new Error("[500] boom"));
    await sheetSave();
    expect(h.sheet).toMatchObject({ reloadState: "failed", saveReport: report });
    await m.unmount();
  });

  it("第一次載入失敗：只顯示錯誤", async () => {
    h.load.mockRejectedValueOnce(new Error("[404] not_found"));
    const m = await mount(<Page />);
    expect(m.text()).toBe("[404] not_found");
    await m.unmount();
  });

  it("申請單打字：下方卡片不重畫；卡片自己的 state 變動照常重畫", async () => {
    h.load.mockResolvedValueOnce(data("p1", "甲案"));
    const m = await mount(<Page />);
    const before = { ...h.renders };
    await type("一");
    await type("一二");
    expect(m.text()).toContain("地址=一二");
    expect(h.renders).toEqual(before);
    await act(async () => (h.contracts!.setCTitle as (v: string) => void)("報價"));
    expect(h.renders.contracts).toBe(before.contracts! + 1);
    expect(h.contracts!.cTitle).toBe("報價");
    expect(h.renders.status).toBe(before.status);
    await m.unmount();
  });
});
