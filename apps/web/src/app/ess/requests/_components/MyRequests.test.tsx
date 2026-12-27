import { expect, it, vi } from "vitest";
import type { LeaveRequest } from "@/lib/ess-api";
import { installMiniDom, mount } from "@/test-utils/mini-dom";

// 全部假資料：我的申請每列要看得到自己填的事由與備註。
vi.mock("next/link", () => ({ default: ({ children }: { children: string }) => <a>{children}</a> }));
vi.mock("@/components/ess-ui", async (o) => ({ ...(await o<object>()), useToast: () => ({ show() {} }), ConfirmDialog: () => null }));
installMiniDom();
const { MyRequests } = await import("./MyRequests");

const row = (id: string, extra: object) =>
  ({ id, kind: "leave", status: "pending", start_at: "2026-12-01T01:00:00Z", end_at: "2026-12-01T10:00:00Z", created_at: "2026-11-30T00:00:00Z", current_step: 1, ...extra }) as unknown as LeaveRequest;

it("事由與備註都顯示；相同只顯示一次；沒填不多一行；公務車叫用途", async () => {
  const requests = [
    row("a", { reason: "回診", remark: "已交接" }),
    row("b", { reason: "搬家", remark: "搬家" }),
    row("c", { reason: null, remark: null }),
    row("d", { kind: "vehicle_booking", reason: "拜訪", remark: "載展示品" }),
  ];
  const m = await mount(
    <MyRequests requests={requests} loading={false} error={null} highlightId={null} defaultShift={{ start: "09:00", end: "18:00", breaks: [] } as never} onReload={async () => {}} />,
  );
  const notes = m.all((n) => n.nodeName === "P" && /^(事由|備註|用途)：/.test(n.textContent ?? "")).map((n) => n.textContent);
  expect(notes).toEqual(["事由：回診", "備註：已交接", "事由：搬家", "用途：拜訪", "備註：載展示品"]);
  await m.unmount();
});
