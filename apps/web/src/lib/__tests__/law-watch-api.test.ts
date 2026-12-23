import { describe, expect, it } from "vitest";
import { isAdminPathAllowed, ACCOUNTANT_DEFAULT_NAV, resolveAdminPath } from "../admin-nav";
import { notificationLink, typeLabel } from "../ess-notifications";
import { checkSummary, safeUrl, sourceStatus, taipeiTime } from "../law-watch-api";

describe("法規更新頁的顯示規則", () => {
  it("檢查失敗優先於待處理變動，且不會寫成無變動", () => {
    expect(sourceStatus({ status: "failed", openChanges: 2, consecutiveFailures: 3 })).toEqual({ text: "檢查失敗（連續 3 次）", tone: "red" });
    expect(sourceStatus({ status: "ok", openChanges: 2, consecutiveFailures: 0 })).toEqual({ text: "2 筆變動待處理", tone: "amber" });
    expect(sourceStatus({ status: "never", openChanges: 0, consecutiveFailures: 0 }).text).toBe("尚未檢查");
    expect(sourceStatus({ status: "ok", openChanges: 0, consecutiveFailures: 0 }).tone).toBe("green");
  });

  it("檢查摘要寫出失敗與留待下次的數量", () => {
    const outcomes = ["changed", "unchanged", "baseline", "failed", "deferred"] as const;
    expect(checkSummary({ sources: outcomes.map((outcome) => ({ key: outcome, outcome })) })).toBe(
      "檢查完成：1 個有變動、2 個無變動、1 個檢查失敗、1 個時間不足，留待下次",
    );
  });

  it("時間用台北時區；只有 https 連結可點", () => {
    expect(taipeiTime("2026-12-23T22:05:00Z")).toBe("2026/12/24 06:05");
    expect(taipeiTime(null)).toBe("—");
    expect(safeUrl("https://law.moj.gov.tw/")).toBe("https://law.moj.gov.tw/");
    expect(safeUrl("javascript:alert(1)")).toBeUndefined();
  });

  it("分頁只給 HR／平台管理員；通知點下去到這一頁", () => {
    expect(resolveAdminPath("/admin/settings/law-watch")).toMatchObject({ section: "settings", tab: "lawWatch", title: "法規更新" });
    expect(isAdminPathAllowed({ pathname: "/admin/settings/law-watch", roleNav: ACCOUNTANT_DEFAULT_NAV })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/settings/law-watch", roleNav: null })).toBe(true);
    for (const type of ["law_watch_change", "law_watch_failed", "law_watch_annual"]) {
      expect(notificationLink({ type, payload: { dedupeKey: "x" } })).toBe("/admin/settings/law-watch");
      expect(typeLabel(type)).toBe("法規更新");
    }
  });
});
