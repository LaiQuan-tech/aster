import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { installMiniDom, mount, propsOf } from "@/test-utils/mini-dom";

const h = vi.hoisted(() => ({ acks: vi.fn() }));
vi.mock("@/lib/admin-api", () => ({ getPunchNoticeAcks: h.acks }));
vi.mock("@/components/admin-ui", () => ({ ErrorText: ({ children }: { children: string }) => <p>{children}</p> }));
installMiniDom();
const { PunchNoticeAcks } = await import("./PunchNoticeAcks");

const open = async () => {
  const m = await mount(<PunchNoticeAcks />);
  expect(h.acks).not.toHaveBeenCalled(); // 點開才讀
  await act(async () => {
    propsOf(m.all((n) => n.nodeName === "DETAILS")[0]!).onToggle({ currentTarget: { open: true } });
    await new Promise((r) => setTimeout(r, 0));
  });
  return m;
};
beforeEach(() => {
  h.acks.mockReset();
});

it("點開列出目前這份內容按過的人，改版前的另外收著", async () => {
  const ack = (employeeName: string, version: string, dismissedAt: string | null = null) => ({ employeeId: employeeName, employeeName, version, title: "t", acknowledgedAt: "2026-12-01T01:00:00Z", dismissedAt });
  h.acks.mockResolvedValue({ currentVersion: "v2", acks: [ack("測試甲", "v2", "2026-12-01T01:00:00Z"), ack("測試乙", "v1")] });
  const m = await open();
  expect(m.text()).toMatch(/（1 人）測試甲[^乙]*不再提示以前版本的紀錄（1 筆）測試乙/);
  await m.unmount();
});

it("沒有權限或讀取失敗：顯示錯誤，不列名單", async () => {
  h.acks.mockRejectedValue(new Error("沒有權限"));
  const m = await open();
  expect(m.text()).toContain("沒有權限");
  await m.unmount();
});
