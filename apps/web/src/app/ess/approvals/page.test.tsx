import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, installMiniDom, mount } from "@/test-utils/mini-dom";

// 全部假資料：獎金批次／帳戶變更跟待簽清單並行抓、清單到了才畫、順序與身分條件不變。
const h = vi.hoisted(() => ({ me: {} as object, list: vi.fn(), bonus: vi.fn(), bank: vi.fn(), prime: vi.fn() }));
vi.mock("@/lib/ess-api", async (o) => ({ ...(await o<object>()), getPendingApprovals: h.list }));
vi.mock("@/lib/disbursements-api", async (o) => ({ ...(await o<object>()), getPendingDisbursementApprovals: async () => ({ disbursements: [] }) }));
vi.mock("@/lib/bonus-api", async (o) => ({ ...(await o<object>()), getMyBonusApprovals: h.bonus }));
vi.mock("@/lib/company-api", async (o) => ({ ...(await o<object>()), listVendorBankChanges: h.bank }));
vi.mock("@/lib/ess-state", () => ({ getMeCached: async () => h.me, primeEssPendingApprovals: h.prime, invalidateEssCounts: vi.fn(), useEssState: () => ({ me: null }) }));
vi.mock("./_components/LateReportsSection", () => ({ LateReportsSection: () => <p>遲到段</p> }));
vi.mock("./_components/late-reports-loader", () => ({ prefetchLateReports: vi.fn() }));
vi.mock("@/components/ess-ui", async (o) => ({ ...(await o<object>()), useToast: () => ({ show() {} }), BottomSheet: () => null, ConfirmDialog: () => null }));
installMiniDom();
const { default: Page } = await import("./page");

const run = { run: { id: "r1", label: "第四季", asOf: "2026-12-01", totals: { overpaidCount: 0 } }, items: [], selfSubmitted: false };
const change = { id: "b1", vendorName: "測試廠商", old: {}, new: {}, createdAt: "2026-12-01T00:00:00Z" };
beforeEach(() => {
  h.me = { canReviewVendorBankChanges: true };
  h.list.mockReset();
  h.prime.mockReset();
  h.bonus.mockReset().mockResolvedValue({ canApprove: true, runs: [run] });
  h.bank.mockReset().mockResolvedValue({ requests: [change] });
});

describe("員工端簽核頁", () => {
  it("清單還沒回來就已開始抓獎金批次與帳戶變更，但先不畫；清單到了一起出現，順序：獎金→帳戶→遲到", async () => {
    const list = deferred<{ requests: never[] }>();
    h.list.mockReturnValue(list.promise);
    const m = await mount(<Page />);
    expect([h.bonus, h.bank].map((f) => f.mock.calls.length)).toEqual([1, 1]);
    expect(m.text()).not.toMatch(/第四季|測試廠商|遲到段/);
    await act(async () => list.resolve({ requests: [] }));
    expect(m.text()).toMatch(/第四季[\s\S]*測試廠商[\s\S]*遲到段/);
    expect([h.bonus, h.bank].map((f) => f.mock.calls.length)).toEqual([1, 1]);
    expect(h.prime).toHaveBeenCalledWith(0); // 徽章用這頁自己的清單
    await m.unmount();
  });

  it("公出／出差單顯示類型與出差範圍；其他單沒有這一行", async () => {
    const row = (id: string, extra: object) => ({
      id, kind: "business_trip", status: "pending", employee_name: "測試員工", start_at: "2026-12-01T00:00:00Z", end_at: "2026-12-01T09:00:00Z", created_at: "2026-11-30T00:00:00Z", current_step: 1, total_steps: 1, ...extra,
    });
    h.list.mockResolvedValue({
      requests: [
        row("a", { trip_type: "business_trip", trip_scope: "overseas" }),
        row("b", { trip_type: "outing", trip_scope: null }),
        row("c", { kind: "wfh", trip_type: null }),
      ],
    });
    const m = await mount(<Page />);
    expect(m.text()).toContain("類型出差（海外）");
    expect(m.text()).toContain("類型公出");
    expect(m.all((n) => n.nodeName === "DT" && n.textContent === "類型")).toHaveLength(2);
    await m.unmount();
  });

  it("事由與備註都有填：兩行都顯示；內容相同只顯示事由", async () => {
    const row = (id: string, remark: string) => ({
      id, kind: "leave", status: "pending", employee_name: "測試員工", start_at: "2026-12-01T00:00:00Z", end_at: "2026-12-01T09:00:00Z", created_at: "2026-11-30T00:00:00Z", current_step: 1, total_steps: 1, reason: "回診", remark,
    });
    h.list.mockResolvedValue({ requests: [row("a", "已交接"), row("b", " 回診 ")] });
    const m = await mount(<Page />);
    const labels = (t: string) => m.all((n) => n.nodeName === "DT" && n.textContent === t);
    expect(m.text()).toContain("備註已交接");
    expect(labels("事由")).toHaveLength(2);
    expect(labels("備註")).toHaveLength(1);
    await m.unmount();
  });

  it("不能覆核帳戶變更的人：完全不打那支 API", async () => {
    h.me = {};
    h.list.mockResolvedValue({ requests: [] });
    const m = await mount(<Page />);
    expect(h.bank).not.toHaveBeenCalled();
    expect(m.text()).not.toContain("測試廠商");
    await m.unmount();
  });
});
