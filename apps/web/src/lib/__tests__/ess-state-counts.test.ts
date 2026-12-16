import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ getMe: vi.fn() }));
vi.mock("@/lib/ess-api", () => ({
  getMe: h.getMe,
  getPendingApprovals: vi.fn(async () => ({ requests: [] })),
  getUnreadNotificationCount: vi.fn(async () => ({ count: 0 })),
  isAdminRole: () => false,
}));
vi.mock("@/lib/branding-cache", () => ({
  getBrandingCached: vi.fn(async () => ({ branding: null, features: null })),
  clearBrandingCache: vi.fn(),
  resetBrandingCache: vi.fn(),
}));
vi.mock("@/lib/late-reports-api", () => ({ getLateReports: vi.fn() }));

import { getMeCached, invalidateEssCounts, invalidateEssState, resetEssState } from "../ess-state";

beforeEach(() => {
  resetEssState();
  h.getMe.mockReset();
  h.getMe.mockResolvedValue({ id: "me-1" });
});

describe("ess-state：簽核後只清計數、不重打 /me", () => {
  it("invalidateEssCounts 之後 /me 仍命中快取", async () => {
    await getMeCached();
    invalidateEssCounts();
    await getMeCached();
    expect(h.getMe).toHaveBeenCalledTimes(1);
  });
  it("對照：invalidateEssState（送出申請等）仍會清 /me", async () => {
    await getMeCached();
    invalidateEssState();
    await getMeCached();
    expect(h.getMe).toHaveBeenCalledTimes(2);
  });
});
