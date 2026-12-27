import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";

/** 下拉旁的「管理選項」小視窗。選項名稱都是假的。 */
const h = vi.hoisted(() => ({ canManage: true, calls: [] as unknown[][], failPut: false }));
vi.mock("@/lib/option-lists-api", async (original) => ({
  ...(await original<typeof import("@/lib/option-lists-api")>()),
  useOptionList: () => ({ items: [], canManage: h.canManage, loading: false, error: null, reload: () => {} }),
  getOptionList: async () => ({
    key: "k", title: "", description: "", canManage: true, maxItems: 5, labelMax: 20,
    items: [
      { code: "a", label: "選項甲", sortOrder: 10, isActive: true },
      { code: "b", label: "選項乙", sortOrder: 20, isActive: true },
    ],
    usage: { a: 3, b: 0 },
  }),
  deleteOptionItem: async (...args: unknown[]) => void h.calls.push(["delete", ...args]),
  putOptionList: async (...args: unknown[]) => {
    h.calls.push(["put", ...args]);
    if (h.failPut) throw new Error("label_taken");
  },
  invalidateOptionList: (...args: unknown[]) => void h.calls.push(["invalidate", ...args]),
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
  const button = view.all((n) => n.nodeName === "BUTTON").find((b) => String(b.textContent) === name || (propsOf(b)["aria-label"] as unknown) === name)!;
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
});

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
      ["invalidate", "k"],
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
});
