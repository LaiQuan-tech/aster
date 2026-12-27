import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { installMiniDom, mount, propsOf, type Mounted } from "@/test-utils/mini-dom";

// 假資料：主管審月表，意見只在退回時出現；核可不帶意見。
const h = vi.hoisted(() => ({ review: vi.fn() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "s1" }) }));
vi.mock("next/link", () => ({ default: ({ children }: { children: string }) => <a>{children}</a> }));
vi.mock("@/components/AttendanceSheetTable", () => ({ AttendanceSheetTable: () => <p>月表</p> }));
vi.mock("@/lib/attendance-sheets-api", async (o) => ({
  ...(await o<object>()),
  getAttendanceSheet: async () => ({ sheet: { id: "s1", status: "submitted", employeeName: "測試員工", period: "2026-11" } }),
  reviewAttendanceSheet: h.review,
}));
installMiniDom();
const { default: Page } = await import("./page");

const tick = () => new Promise((r) => setTimeout(r, 0));
const click = (m: Mounted, text: string) =>
  act(async () => {
    propsOf(m.all((n) => n.nodeName === "BUTTON" && n.textContent === text)[0]!).onClick({});
    await tick();
  });
const boxes = (m: Mounted) => m.all((n) => n.nodeName === "TEXTAREA");
beforeEach(() => {
  h.review.mockReset().mockResolvedValue({});
});

it("核可：畫面沒有意見欄，也不送意見", async () => {
  const m = await mount(<Page />);
  expect(boxes(m)).toHaveLength(0);
  await click(m, "核可");
  expect(h.review).toHaveBeenCalledWith("s1", "approve", undefined);
  await m.unmount();
});

it("退回：按了才出現意見欄，沒填不能送", async () => {
  const m = await mount(<Page />);
  await click(m, "退回");
  expect(boxes(m)).toHaveLength(1);
  await click(m, "確認退回");
  expect(h.review).not.toHaveBeenCalled();
  expect(m.text()).toContain("請填寫退回意見");
  await act(async () => propsOf(boxes(m)[0]!).onChange({ target: { value: " 11/3 漏寫地點 " } }));
  await click(m, "確認退回");
  expect(h.review).toHaveBeenCalledWith("s1", "return", "11/3 漏寫地點");
  expect(boxes(m)).toHaveLength(0);
  await m.unmount();
});
