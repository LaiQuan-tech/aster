import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";

/** 下拉旁的「管理選項」小視窗。選項名稱都是假的。 */
const h = vi.hoisted(() => ({ canManage: true, calls: [] as unknown[][], failPut: false, usedA: 3 }));
vi.mock("@/lib/option-lists-api", async (original) => ({
  ...(await original<typeof import("@/lib/option-lists-api")>()),
  useOptionList: () => ({ items: [], canManage: h.canManage, loading: false, error: null, reload: () => {} }),
  getOptionList: async () => ({
    key: "k", title: "", description: "", canManage: true, maxItems: 5, labelMax: 20,
    items: [
      { code: "a", label: "選項甲", sortOrder: 10, isActive: true },
      { code: "b", label: "選項乙", sortOrder: 20, isActive: true },
    ],
    usage: { a: h.usedA, b: 0 },
  }),
  deleteOptionItem: async (...args: unknown[]) => void h.calls.push(["delete", ...args]),
  putOptionList: async (...args: unknown[]) => {
    h.calls.push(["put", ...args]);
    if (h.failPut) throw new Error("label_taken");
    return { items: (args[1] as { code?: string; label: string }[]).map((i, n) => ({ code: i.code ?? `n${n}`, label: i.label, sortOrder: n, isActive: true })) };
  },
  refreshOptionList: (...args: unknown[]) => void h.calls.push(["refresh", ...args]),
}));
vi.mock("@/components/admin-ui", async (original) => ({
  ...(await original<typeof import("@/components/admin-ui")>()),
  BottomSheet: ({ footer, children }: { footer?: ReactNode; children: ReactNode }) => <div>{children}{footer}</div>,
}));

import { installMiniDom, mount, propsOf } from "@/test-utils/mini-dom";
import { ManageOptionsButton, ManageOptionsSheet } from "@/components/ManageOptions";

installMiniDom();
type View = Awaited<ReturnType<typeof mount>>;
const click = async (view: View, name: string) => {
  const button = view.all((n) => n.nodeName === "BUTTON").find((b) => b.textContent === name || (propsOf(b)["aria-label"] as unknown) === name)!;
  await act(async () => (propsOf(button).onClick as () => void)());
  await act(async () => {});
};
const open = async (onClose = () => {}) => {
  const view = await mount(<ManageOptionsSheet listKey="k" title="管理" onClose={onClose} />);
  await act(async () => {});
  return view;
};

beforeEach(() => {
  h.canManage = true;
  h.calls = [];
  h.failPut = false;
  h.usedA = 3;
});
const type = async (view: View, name: string, value: string) => {
  const input = view.all((n) => n.nodeName === "INPUT").find((n) => (propsOf(n)["aria-label"] as unknown) === name)!;
  await act(async () => (propsOf(input).onChange as (e: unknown) => void)({ target: { value } }));
};

describe("ManageOptions", () => {
  it("沒有管理權限就不顯示按鈕", async () => {
    expect((await mount(<ManageOptionsButton listKey="k" />)).all((n) => n.nodeName === "BUTTON")).toHaveLength(1);
    h.canManage = false;
    expect((await mount(<ManageOptionsButton listKey="k" />)).all((n) => n.nodeName === "BUTTON")).toHaveLength(0);
  });

  it("移除：用過的停用、沒用過的刪除；先刪再存，存完關閉並更新下拉", async () => {
    const onClose = vi.fn();
    const view = await open(onClose);
    await click(view, "移除「選項甲」");
    await click(view, "移除「選項乙」");
    expect(h.calls).toEqual([]);
    await click(view, "儲存");
    expect(h.calls).toEqual([
      ["delete", "k", "b"],
      ["put", "k", [{ code: "a", label: "選項甲", sortOrder: 10, isActive: false }]],
      ["refresh", "k"],
    ]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("存檔失敗：視窗不關、說明原因；已刪掉的重試時不再刪一次", async () => {
    const onClose = vi.fn();
    h.failPut = true;
    const view = await open(onClose);
    await click(view, "移除「選項乙」");
    await click(view, "儲存");
    expect(onClose).not.toHaveBeenCalled();
    expect(view.all((n) => n.nodeName === "P").map((p) => p.textContent).join()).toContain("名稱重複");
    h.failPut = false;
    await click(view, "儲存");
    expect(h.calls.filter((c) => c[0] === "delete")).toHaveLength(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("全部換新：先存再刪（刪到空的話後端會把預設選項種回來）；和剛移除的同名就沿用原本那筆", async () => {
    h.usedA = 0;
    const view = await open();
    await click(view, "移除「選項甲」");
    await click(view, "移除「選項乙」");
    await click(view, "儲存");
    expect(h.calls).toEqual([]);
    expect(view.text()).toContain("至少要留一個選項");
    await click(view, "＋ 新增選項");
    await type(view, "第 1 個選項", "選項丙");
    await click(view, "儲存");
    expect(h.calls.map((c) => c[0])).toEqual(["put", "delete", "delete", "refresh"]);

    h.calls = [];
    const again = await open();
    await click(again, "移除「選項甲」");
    await click(again, "移除「選項乙」");
    await click(again, "＋ 新增選項");
    await type(again, "第 1 個選項", "選項乙");
    await click(again, "儲存");
    expect(h.calls).toEqual([["delete", "k", "a"], ["put", "k", [{ code: "b", label: "選項乙", sortOrder: 10, isActive: true }]], ["refresh", "k"]]);
  });

  it("視窗開著時清單暫時讀不到權限，也不會被關掉（填到一半不能不見）", async () => {
    const view = await mount(<ManageOptionsButton listKey="k" />);
    await click(view, "管理選項");
    h.canManage = false;
    await view.rerender(<ManageOptionsButton listKey="k" />);
    expect(view.all((n) => n.nodeName === "INPUT")).toHaveLength(2);
  });
});
