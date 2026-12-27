import { describe, expect, it } from "vitest";
import { isAdminPathAllowed, ACCOUNTANT_DEFAULT_NAV, resolveAdminPath } from "../admin-nav";
import { notificationLink, typeLabel } from "../ess-notifications";
import { checkSummary, cronSummary, runSummary, safeUrl, sourceStatus, taipeiTime } from "../law-watch-api";

describe("法規更新頁的顯示規則", () => {
  it("檢查失敗、逾期優先於待處理變動，且不會是綠色", () => {
    const base = { status: "ok" as const, overdue: false, awaitedYear: null, openChanges: 0, consecutiveFailures: 0 };
    expect(sourceStatus({ ...base, status: "failed", overdue: true, openChanges: 2, consecutiveFailures: 3 })).toEqual({ text: "檢查失敗（連續 3 次）", tone: "red" });
    expect(sourceStatus({ ...base, overdue: true, openChanges: 2 })).toEqual({ text: "逾期未檢查", tone: "red" });
    expect(sourceStatus({ ...base, status: "never", overdue: true }).text).toBe("逾期未檢查");
    expect(sourceStatus({ ...base, awaitedYear: 2027, openChanges: 1 })).toEqual({ text: "待確認", tone: "amber" });
    expect(sourceStatus({ ...base, openChanges: 2 })).toEqual({ text: "2 筆變動待處理", tone: "amber" });
    expect(sourceStatus({ ...base, status: "never" })).toEqual({ text: "尚未檢查", tone: "gray" });
    expect(sourceStatus(base).tone).toBe("green");
  });

  it("立即檢查：有失敗或沒檢查完不顯示成功；首次標「建立基準」", () => {
    const result = (...outcomes: Array<"changed" | "unchanged" | "baseline" | "failed" | "deferred">) => checkSummary({ sources: outcomes.map((outcome, i) => ({ key: String(i), outcome })) });
    expect(result("changed", "unchanged", "baseline", "failed", "deferred")).toEqual({
      text: "檢查未全部成功：1 個有更新待處理、1 個無變動、1 個建立基準、1 個檢查失敗、1 個時間不足、留待下次",
      tone: "error",
    });
    expect(result("failed").tone).toBe("error");
    expect(result("deferred").tone).toBe("error");
    expect(result("baseline", "baseline")).toEqual({ text: "檢查完成：2 個建立基準", tone: "success" });
  });

  it("查詢紀錄摘要：只列有數字的結果，有變動與失敗排前面", () => {
    expect(runSummary({ counts: { unchanged: 27, failed: 1, changed: 1, baseline: 0 } })).toBe("查了 29 個來源：有變動 1、檢查失敗 1、無變動 27");
    expect(runSummary({ counts: { unchanged: 2, deferred: 27 } })).toBe("查了 2 個來源：無變動 2、時間不足，留待下次 27");
  });

  it("頁首：排程最後執行時間、停擺與關閉都寫清楚", () => {
    const at = "2026-12-23T22:00:00Z";
    expect(cronSummary({ enabled: true, lastRunAt: at, stale: false })).toEqual({ text: "排程最後執行：2026/12/24 06:00", tone: "gray" });
    expect(cronSummary({ enabled: true, lastRunAt: at, stale: true })).toMatchObject({ tone: "red" });
    expect(cronSummary({ enabled: false, lastRunAt: at, stale: true }).text).toContain("自動檢查已關閉");
    expect(cronSummary({ enabled: true, lastRunAt: null, stale: false }).text).toBe("排程尚未執行過");
  });

  it("時間用台北時區；只有 https 連結可點", () => {
    expect(taipeiTime("2026-12-23T22:05:00Z")).toBe("2026/12/24 06:05");
    expect(taipeiTime(null)).toBe("—");
    expect(safeUrl("https://law.moj.gov.tw/")).toBe("https://law.moj.gov.tw/");
    expect(safeUrl("javascript:alert(1)")).toBeUndefined();
  });

  it("分頁只給 HR／平台管理員；通知點下去到這一頁", () => {
    expect(resolveAdminPath("/admin/law-tracking?view=updates")).toMatchObject({ section: "hr", tab: "law", sub: "lawTracking", title: "法規狀態" });
    expect(isAdminPathAllowed({ pathname: "/admin/settings/law-watch", roleNav: ACCOUNTANT_DEFAULT_NAV })).toBe(false);
    expect(isAdminPathAllowed({ pathname: "/admin/settings/law-watch", roleNav: null })).toBe(true);
    for (const type of ["law_watch_change", "law_watch_failed", "law_watch_annual"]) {
      expect(notificationLink({ type, payload: { dedupeKey: "x" } })).toBe("/admin/settings/law-watch");
      expect(typeLabel(type)).toBe("法規更新");
    }
  });
});
