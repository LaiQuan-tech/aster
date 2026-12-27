/** 健保眷屬：一份名單、一顆新增，直接寫出每月扣多少。假資料。 */
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  calls: [] as unknown[][],
  list: [] as { id: string; name: string; relationship: string | null; id_number: string | null; insured: boolean }[],
  override: null as number | null,
  failAdd: false,
}));
vi.mock("@/lib/admin-api", () => ({
  getNhiDependents: async () => ({ "nhi-dependents": [...h.list] }),
  addNhiDependent: async (body: { name: string; relationship?: string }) => {
    h.calls.push(["add", body]);
    if (h.failAdd) throw new Error("[500] boom");
    h.list.push({ id: `d${h.list.length}`, name: body.name, relationship: body.relationship ?? null, id_number: null, insured: true });
    return { id: "x" };
  },
  updateNhiDependent: async (id: string, body: { insured: boolean }) => {
    h.calls.push(["update", id, body]);
    h.list = h.list.map((d) => (d.id === id ? { ...d, ...body } : d));
    return { id };
  },
  deleteNhiDependent: async (id: string) => void h.calls.push(["delete", id]),
}));
vi.mock("@/lib/nhi-dependents-count", async (original) => {
  const count = () => {
    const detailCount = h.list.filter((d) => d.insured).length;
    const effective = h.override ?? detailCount;
    return { override: h.override, detailCount, effective, billable: Math.min(3, effective), available: true };
  };
  return {
    ...(await original<object>()),
    getNhiDependentsCount: async () => count(),
    saveNhiDependentsCount: async (_id: string, value: number | null) => {
      h.calls.push(["count", value]);
      h.override = value;
      return count();
    },
  };
});

import { installMiniDom, mount, propsOf } from "@/test-utils/mini-dom";
import { NhiDependentsCard, type NhiCardControl } from "../NhiDependentsCard";

installMiniDom();
type View = Awaited<ReturnType<typeof mount>>;
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const click = async (view: View, text: string) => {
  const button = view.all((n) => n.nodeName === "BUTTON").find((b) => String(b.textContent).startsWith(text))!;
  await act(async () => (propsOf(button).onClick as () => void)());
  await flush();
};
const type = (view: View, index: number, value: string) =>
  act(async () => (propsOf(view.all((n) => n.nodeName === "INPUT")[index]!).onChange as (e: unknown) => void)({ target: { value } }));
const submit = async (view: View) => {
  await act(async () => (propsOf(view.all((n) => n.nodeName === "FORM")[0]!).onSubmit as (e: unknown) => void)({ preventDefault() {} }));
  await flush();
};
const open = async () => {
  const view = await mount(<NhiDependentsCard employeeId="e" perPerson={592} />);
  await flush();
  return view;
};

beforeEach(() => {
  h.calls = [];
  h.list = [];
  h.override = null;
  h.failAdd = false;
});

describe("NhiDependentsCard", () => {
  it("新增一位：填姓名就能加入，金額馬上跟著變", async () => {
    const view = await open();
    expect(view.text()).toContain("每月健保自付 592 元（只有本人）");
    await click(view, "＋ 新增眷屬");
    await submit(view);
    expect(view.text()).toContain("請輸入眷屬姓名");
    expect(h.calls).toEqual([]);
    await type(view, 0, "測試眷屬");
    await submit(view);
    expect(h.calls).toEqual([["add", { employeeId: "e", name: "測試眷屬", relationship: undefined, idNumber: undefined, insured: true }]]);
    expect(view.text()).toContain("每月健保自付 1,184 元＝592 元 ×（本人＋1 位眷屬）");
    expect(view.text()).toContain("已加入測試眷屬");
  });

  it("新增失敗：原因寫出來，填到一半的內容還在", async () => {
    h.failAdd = true;
    const view = await open();
    await click(view, "＋ 新增眷屬");
    await type(view, 0, "測試眷屬");
    await submit(view);
    expect(view.text()).toContain("新增眷屬失敗");
    expect(propsOf(view.all((n) => n.nodeName === "INPUT")[0]!).value as unknown).toBe("測試眷屬");
  });

  it("停保：留在名單、不再計費", async () => {
    h.list = [{ id: "d0", name: "測試眷屬", relationship: "父親", id_number: null, insured: true }];
    const view = await open();
    await click(view, "停保");
    expect(h.calls).toEqual([["update", "d0", { insured: false }]]);
    expect(view.text()).toContain("已停保（不扣）");
    expect(view.text()).toContain("592 元（只有本人）");
  });

  it("用「只填人數」時新增：說清楚扣款沒有改變；填到一半會回報給頁面、可由底部儲存送出", async () => {
    h.override = 1;
    const pending: boolean[] = [];
    const control: { current: NhiCardControl | null } = { current: null };
    const view = await mount(<NhiDependentsCard employeeId="e" perPerson={592} control={control} onPendingChange={(p) => pending.push(p)} />);
    await flush();
    await click(view, "＋ 新增眷屬");
    expect(pending.at(-1)).toBe(false);
    await type(view, 0, "測試眷屬");
    expect(pending.at(-1)).toBe(true);
    let result: string | null = "x";
    await act(async () => void (result = await control.current!.submit()));
    await flush();
    expect(result).toBeNull();
    expect(h.calls).toHaveLength(1);
    expect(view.text()).toContain("扣款沒有改變");
    expect(pending.at(-1)).toBe(false);
  });

  it("只填人數時標明名單不影響扣款，一鍵改回名單", async () => {
    h.list = [{ id: "d0", name: "測試眷屬", relationship: "父親", id_number: null, insured: true }];
    h.override = 2;
    const view = await open();
    expect(view.text()).toContain("目前用「只填人數」計算（2 位）");
    await click(view, "改用名單計算（1 位）");
    expect(h.calls).toEqual([["count", null]]);
    expect(view.text()).toContain("本人＋1 位眷屬");
    expect(view.text()).not.toContain("目前用「只填人數」");
  });
});
