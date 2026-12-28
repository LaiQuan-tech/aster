import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";

/** 左下角公司切換與「目前公司」狀態（lib/company-scope.ts）。公司名稱與 id 都是假的。 */
const api = vi.hoisted(() => ({ companies: [] as unknown[], calls: 0, fail: false }));
vi.mock("@/lib/api-client", () => ({
  onApiMutation: () => () => {},
  apiFetch: async () => {
    api.calls += 1;
    if (api.fail) throw new Error("boom");
    return { companies: api.companies };
  },
}));
vi.mock("next/link", () => ({ default: ({ children, ...props }: React.ComponentProps<"a">) => <a {...props}>{children}</a> }));

import { installMiniDom, mount, propsOf } from "@/test-utils/mini-dom";
import { clearDirectoryCache } from "@/lib/directory-cache";
import { CompanyHiddenNote, CompanyScopeBadge, CompanySwitcher, WholeGroupNote } from "@/components/CompanySwitcher";
import {
  belongsToCompany, companyScopeKey, companyStaffIds, isCompanyScopedPath, resetCompanyScope, setCompanyScope, startCompanyScope,
  switchableCompanies, useCompanyScope, useOnCompanyChange, validSelection, waitsForCompanyScope, type CompanyScopeState,
} from "@/lib/company-scope";

const A = { id: "a", name: "測試甲公司", isDefault: true, isActive: true };
const B = { id: "b", name: "測試乙公司", isActive: true };
const OLD = { id: "x", name: "測試停用公司", isActive: false, usage: { total: 3 } };
const GONE = { id: "y", name: "測試空的停用公司", isActive: false, usage: { total: 0 } };

installMiniDom();
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});

let seen: CompanyScopeState;
const Probe = () => {
  seen = useCompanyScope();
  return null;
};
type View = Awaited<ReturnType<typeof mount>>;
type Node = View["container"];
const all = (n: Node, name: string): Node[] => n.childNodes.flatMap((c) => [...(c.nodeName === name ? [c] : []), ...all(c, name)]);
const click = async (v: View, text: string) => {
  const node = [...all(v.container, "BUTTON"), ...all(v.container, "A")].find((n) => n.textContent.includes(text))!;
  await act(async () => void (propsOf(node) as { onClick: () => void }).onClick());
};
const start = async (owner = "me-1") => act(async () => startCompanyScope(owner));

beforeEach(async () => {
  await act(async () => resetCompanyScope());
  clearDirectoryCache();
  store.clear();
  api.companies = [B, OLD, A, GONE];
  api.fail = false;
  api.calls = 0;
});

describe("純函式", () => {
  it("停用但有資料的排最後，停用又沒資料的不列；只有一家時不能選", () => {
    expect(switchableCompanies([OLD, A, GONE, B]).map((c) => c.id)).toEqual(["a", "b", "x"]);
    expect(validSelection([A, B], "b")).toBe("b");
    expect(validSelection([A, B], "deleted")).toBeNull();
    expect(validSelection([A, GONE], "a")).toBeNull();
  });
  it("沒填公司算預設公司；沒有預設公司時不屬於任何一家；員工沒指派不算進任何公司", () => {
    const at = (companyId: string | null, companies: CompanyScopeState["companies"] = [A, B]) => ({ companyId, companies });
    expect([null, "a", "b"].map((id) => belongsToCompany(at("a"), id))).toEqual([true, true, false]);
    expect(belongsToCompany(at("b"), null)).toBe(false);
    expect(belongsToCompany(at("a", [{ ...A, isDefault: false }, B]), null)).toBe(false);
    expect(belongsToCompany(at(null), "zzz")).toBe(true);
    const staff = [{ id: "1", company_id: "a" }, { id: "2", company_id: null }, { id: "3", company_id: "b" }];
    expect([...companyStaffIds(staff, "a")!]).toEqual(["1"]);
    expect(companyStaffIds(staff, null)).toBeNull();
  });
  it("只有套用的列表頁標示公司；首頁等名冊但不標；設定、內頁、集團總覽都不標", () => {
    expect(isCompanyScopedPath("/admin/projects/")).toBe(true);
    for (const p of ["/admin", "/admin/projects/123", "/admin/companies", "/admin/group-overview", "/admin/law-watch"]) expect([p, isCompanyScopedPath(p)]).toEqual([p, false]);
    expect(waitsForCompanyScope("/admin")).toBe(true);
    expect(waitsForCompanyScope("/admin/group-overview")).toBe(false);
  });
});

describe("記住的選擇", () => {
  it("重新整理後保留；每個人分開；登出後下一位不受影響", async () => {
    const v = await mount(<Probe />);
    await start("me-1");
    await act(async () => setCompanyScope("b"));
    expect(seen).toMatchObject({ companyId: "b", companyName: "測試乙公司" });
    await act(async () => resetCompanyScope());
    expect(seen.companyId).toBeNull();
    await start("me-2");
    expect(seen).toMatchObject({ ready: true, companyId: null });
    await act(async () => resetCompanyScope());
    // 有記住的選擇：驗證名冊之前不算 ready，頁面不會拿舊 id 去打 API。
    act(() => startCompanyScope("me-1"));
    expect(seen).toMatchObject({ ready: false, companyId: null });
    await act(async () => undefined);
    expect(seen).toMatchObject({ ready: true, companyId: "b" });
    await v.unmount();
  });
  it("公司被刪 → 回全集團並忘掉；名冊讀不到 → 先看全集團、不忘掉；名冊沒有的 id 不採用", async () => {
    const v = await mount(<Probe />);
    store.set(companyScopeKey("me-1"), "deleted");
    await start();
    expect(seen).toMatchObject({ ready: true, companyId: null });
    expect(store.size).toBe(0);
    await act(async () => setCompanyScope("not-mine"));
    expect(seen.companyId).toBeNull();

    await act(async () => resetCompanyScope());
    clearDirectoryCache(); // 登出時 resetEssState 會一起清
    store.set(companyScopeKey("me-1"), "b");
    api.fail = true;
    await start();
    expect(seen).toMatchObject({ ready: true, companyId: null });
    expect(store.get(companyScopeKey("me-1"))).toBe("b");
    await v.unmount();
  });
});

describe("切換按鈕", () => {
  it("列出全集團與各公司，停用的標示；選了之後標題與提示跟著變", async () => {
    await start();
    const v = await mount(
      <>
        <CompanySwitcher canManage />
        <p><CompanyScopeBadge /></p>
        <WholeGroupNote>會處理全集團所有人</WholeGroupNote>
        <CompanyHiddenNote>另有 2 位</CompanyHiddenNote>
      </>,
    );
    expect(v.container.textContent).not.toContain("會處理全集團");
    await click(v, "公司全集團");
    expect(all(v.container, "LI").map((n) => n.textContent)).toEqual(["全集團", "測試乙公司", "測試甲公司", "測試停用公司已停用"]);
    expect(all(v.container, "A").map((n) => n.textContent)).toEqual(["新增公司"]);
    await click(v, "測試甲公司");
    expect(all(v.container, "LI")).toHaveLength(0);
    expect(all(v.container, "P").map((n) => n.textContent)).toEqual(["測試甲公司", "會處理全集團所有人", "另有 2 位看全集團"]);
    await click(v, "看全集團");
    expect(all(v.container, "P").map((n) => n.textContent)).toEqual(["全集團"]);
    await v.unmount();
  });
  it("只有一家：顯示公司名稱；沒有公司設定權限的人看不到「新增公司」", async () => {
    api.companies = [A];
    await start();
    for (const canManage of [true, false]) {
      const v = await mount(<CompanySwitcher canManage={canManage} />);
      expect(v.container.textContent).toContain("測試甲公司");
      await click(v, "測試甲公司");
      expect(all(v.container, "LI").map((n) => n.textContent)).toEqual(["測試甲公司"]);
      expect(all(v.container, "A")).toHaveLength(canManage ? 1 : 0);
      await v.unmount();
    }
  });
  it("useOnCompanyChange：掛載不跑，切換才跑（清勾選）", async () => {
    await start();
    const Page = () => {
      const [picked, setPicked] = useState(["1"]);
      useOnCompanyChange(() => setPicked([]));
      return <p>{picked.length}</p>;
    };
    const v = await mount(<Page />);
    expect(v.container.textContent).toBe("1");
    await act(async () => setCompanyScope("b"));
    expect(v.container.textContent).toBe("0");
    await v.unmount();
  });
});
