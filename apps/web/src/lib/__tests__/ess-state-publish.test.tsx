import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, mount } from "@/test-utils/mini-dom";

// 頁框狀態分段發布：/me＋branding 先到先畫，計數晚到不擋；全部假資料。
const h = vi.hoisted(() => ({ me: vi.fn(), brand: vi.fn(), pending: vi.fn(), unread: vi.fn(), late: vi.fn() }));
vi.mock("@/lib/ess-api", () => ({
  getMe: h.me, getPendingApprovalsCount: h.pending, getUnreadNotificationCount: h.unread,
  isAdminRole: (r: string) => r === "hr_admin",
}));
vi.mock("@/lib/branding-cache", () => ({ getBrandingCached: h.brand, clearBrandingCache: vi.fn(), resetBrandingCache: vi.fn() }));
vi.mock("@/lib/late-reports-api", () => ({ getUndecidedLateReports: h.late }));

const { invalidateEssCounts, primeEssPendingApprovals, resetEssState, useEssState } = await import("../ess-state");
type State = ReturnType<typeof useEssState>;

let seen: State[] = [];
function Probe() {
  seen.push(useEssState());
  return null;
}
const last = () => seen[seen.length - 1]!;
const ME = { id: "e1", role: "employee", isManager: false, essTabs: ["home", "requests"] };
const BRAND = { branding: { appName: "測試" }, features: { x: 1 } };

beforeEach(() => {
  resetEssState();
  seen = [];
  h.me.mockReset().mockResolvedValue(ME);
  h.brand.mockReset().mockResolvedValue(BRAND);
  h.pending.mockReset().mockResolvedValue(3);
  h.unread.mockReset().mockResolvedValue({ count: 2 });
  h.late.mockReset().mockResolvedValue({ canDecide: true, lateReports: [{ employeeId: "e9", decision: null }] });
});

describe("ess-state 分段發布", () => {
  it("計數還沒回來就先有角色／分頁；loaded 之後 me 與 features 一定齊全（不會先出一半）", async () => {
    const pending = deferred<number>();
    const brand = deferred<typeof BRAND>();
    h.pending.mockReturnValue(pending.promise);
    h.brand.mockReturnValue(brand.promise);
    const m = await mount(<Probe />);
    expect(last().loaded).toBe(false); // /me 到了、branding 還沒：features 未知，不能說 loaded
    await act(async () => brand.resolve(BRAND));
    expect(last()).toMatchObject({ loaded: true, essTabs: ["home", "requests"], features: { x: 1 }, pendingApprovals: 0 });
    await act(async () => pending.resolve(3));
    expect(last()).toMatchObject({ pendingApprovals: 3, unreadNotifications: 2 });
    for (const s of seen) if (s.loaded) expect(s.me && s.features).toBeTruthy();
    await m.unmount();
  });

  it("重抓期間保留上一輪的數字，不閃成 0；老闆的遲到說明不等計數就開始抓", async () => {
    h.me.mockResolvedValue({ ...ME, role: "platform_admin" });
    const m = await mount(<Probe />);
    expect(last()).toMatchObject({ pendingApprovals: 3, pendingLateReports: 1, isBoss: true });
    const pending = deferred<number>();
    h.pending.mockReturnValue(pending.promise);
    seen = [];
    await act(async () => invalidateEssCounts());
    expect(h.late).toHaveBeenCalledTimes(2);
    for (const s of seen) expect(s).toMatchObject({ pendingApprovals: 3, unreadNotifications: 2, pendingLateReports: 1 });
    await act(async () => pending.resolve(1));
    expect(last().pendingApprovals).toBe(1);
    await m.unmount();
  });

  it("簽核頁已用自己的清單寫過筆數 → 較早發出的筆數不蓋回去", async () => {
    const pending = deferred<number>();
    h.pending.mockReturnValue(pending.promise);
    const m = await mount(<Probe />);
    await act(async () => primeEssPendingApprovals(5));
    await act(async () => pending.resolve(6));
    expect(last()).toMatchObject({ pendingApprovals: 5, unreadNotifications: 2 });
    await m.unmount();
  });

  it("/me 失敗 → loaded、不限縮、非老闆；計數失敗 → 0", async () => {
    h.me.mockRejectedValue(new Error("x"));
    h.pending.mockRejectedValue(new Error("x"));
    const m = await mount(<Probe />);
    expect(last()).toMatchObject({ loaded: true, me: null, essTabs: null, isBoss: false, pendingApprovals: 0, unreadNotifications: 2 });
    expect(h.late).not.toHaveBeenCalled();
    await m.unmount();
  });

  it("登出後才回來的計數丟棄", async () => {
    const pending = deferred<number>();
    h.pending.mockReturnValue(pending.promise);
    const m = await mount(<Probe />);
    await act(async () => resetEssState());
    await act(async () => pending.resolve(9));
    expect(last()).toMatchObject({ loaded: false, me: null, pendingApprovals: 0 });
    await m.unmount();
  });
});
