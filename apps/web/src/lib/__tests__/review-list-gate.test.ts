import { describe, expect, it } from "vitest";
import { canSkipReviewList } from "../review-list-gate";

describe("canSkipReviewList：只有 /me 明確說不是主管才跳過", () => {
  it("isManager === false → 跳過", () => expect(canSkipReviewList({ isManager: false })).toBe(true));
  it("主管 → 照抓", () => expect(canSkipReviewList({ isManager: true })).toBe(false));
  it("/me 還沒回來／失敗 → 照抓", () => {
    expect(canSkipReviewList(null)).toBe(false);
    expect(canSkipReviewList(undefined)).toBe(false);
  });
  it("舊 API 沒有 isManager 欄位（undefined／null）→ 照抓", () => {
    expect(canSkipReviewList({})).toBe(false);
    expect(canSkipReviewList({ isManager: null })).toBe(false);
  });
  it("HR／會計但沒管部門：後端 scope=mine 也只回本人 → 跳過結果相同（空）", () => {
    expect(canSkipReviewList({ isManager: false, role: "hr_admin" } as never)).toBe(true);
  });
});
