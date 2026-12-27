/**
 * 法規更新共用畫面：「設定 → 法規更新」（預設）行為不變；「法規追蹤 → 法規更新紀錄」（readOnly）不出現會寫資料的按鈕。
 * 靜態渲染、假資料、不打 API。
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { LawWatchView } from "@/lib/law-watch-api";
import { LawWatchContent, LawWatchPanel } from "../LawWatchPanel";

function view(over: Partial<LawWatchView> = {}): LawWatchView {
  return {
    ready: true,
    canManage: true,
    cron: { enabled: true, lastRunAt: "2026-12-01T00:30:00Z", stale: false },
    builtin: { connected: true, coveredYears: [2026, 2027], pending: [] },
    annualGap: null,
    sources: [
      {
        key: "s1", name: "測試法規來源", group: "moj", url: "https://example.invalid/law", purpose: "測試用途", method: "比對修正日期", impacts: ["假別"],
        status: "ok", overdue: false, awaitedYear: null, lastAttemptAt: "2026-12-01T00:30:00Z", lastSuccessAt: "2026-12-01T00:30:00Z",
        amendedOn: "2026-11-20", effectiveNote: null, read: null, consecutiveFailures: 0, lastError: null, builtinLabel: null, officialNewer: false, openChanges: 1,
      },
    ],
    changes: [
      {
        id: "c1", sourceKey: "s1", sourceName: "測試法規來源", impacts: ["假別"], amendedOn: "2026-11-20", previousAmendedOn: "2026-01-01", summary: "測試變動摘要",
        items: [], officialUrl: "https://example.invalid/law", detectedAt: "2026-12-01T00:30:00Z", status: "open", resolvedAt: null, resolvedBy: null, resolveNote: null,
      },
      {
        id: "c2", sourceKey: "s1", sourceName: "測試法規來源", impacts: [], amendedOn: "2026-06-01", previousAmendedOn: null, summary: "已處理的測試變動",
        items: [], officialUrl: "https://example.invalid/law", detectedAt: "2026-06-02T00:30:00Z", status: "resolved", resolvedAt: "2026-06-03T00:30:00Z", resolvedBy: "測試管理員", resolveNote: null,
      },
    ],
    ...over,
  };
}

const render = (v: LawWatchView, readOnly: boolean) =>
  renderToStaticMarkup(<LawWatchContent view={v} error={null} readOnly={readOnly} checking={false} version={0} onCheck={vi.fn()} onResolve={vi.fn()} />);

/** 可以按的按鈕文字（不含說明文字裡提到的「立即檢查」）。 */
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, "").trim());

describe("LawWatchContent", () => {
  it("設定 → 法規更新（預設）：平台管理員看得到「立即檢查」與「標為已處理」；HR 兩個都沒有——與抽出前相同", () => {
    const admin = render(view(), false);
    expect(buttons(admin)).toContain("立即檢查");
    expect(buttons(admin)).toContain("標為已處理");
    expect(admin).not.toContain("這裡只供查看");
    const hr = render(view({ canManage: false }), false);
    expect(buttons(hr)).not.toContain("立即檢查");
    expect(buttons(hr)).not.toContain("標為已處理");
    // 資料表還沒建立：平台管理員也沒有「立即檢查」
    expect(buttons(render(view({ ready: false }), false))).not.toContain("立即檢查");
  });

  it("法規追蹤（readOnly）：平台管理員也沒有「立即檢查」與「標為已處理」，其餘內容照樣顯示", () => {
    const html = render(view(), true);
    expect(buttons(html)).not.toContain("立即檢查");
    expect(buttons(html)).not.toContain("標為已處理");
    expect(html).toContain("這裡只供查看。要立即檢查或把變動標為已處理，請到「設定 → 法規更新」。");
    for (const text of ["檢查方式", "待處理變動（1）", "測試變動摘要", "查詢紀錄", "監測來源", "測試法規來源", "最近處理紀錄", "已處理的測試變動"]) expect(html, text).toContain(text);
  });

  it("唯讀與否只差按鈕、那一句提示、以及提到按「立即檢查」的句子：其餘 HTML 完全相同", () => {
    const strip = (html: string) => html.replace(/<button[^>]*>.*?<\/button>/g, "").replace(/<p class="text-gray-500">這裡只供查看。[^<]*<\/p>/, "");
    const a = strip(render(view(), false));
    const b = strip(render(view(), true));
    // 按鈕外層的空容器（Card 的 action 區、ChangeRow 的按鈕）拿掉後比較文字內容
    const text = (html: string) => html.replace(/<[^>]+>/g, "");
    expect(text(a)).toContain("月中想知道最新狀況，平台管理員可按「立即檢查」。排程每天早上");
    expect(text(b)).toContain("月中想知道最新狀況，平台管理員可到「設定 → 法規更新」重新檢查。排程每天早上");
    expect(text(b).replace("平台管理員可到「設定 → 法規更新」重新檢查。", "平台管理員可按「立即檢查」。")).toBe(text(a));
  });

  it("唯讀時畫面上沒有叫人按「立即檢查」的句子（那顆按鈕不在這裡）；非唯讀文字不變", () => {
    const awaiting = view();
    awaiting.sources = [{ ...awaiting.sources[0]!, awaitedYear: 2027 }];
    const normal = render(awaiting, false);
    const readOnly = render(awaiting, true);
    expect(normal).toContain("之後可能已經公布，請按「立即檢查」或到官網確認。");
    expect(readOnly).toContain("之後可能已經公布，請到「設定 → 法規更新」重新檢查，或到官網確認。");
    expect(readOnly).not.toContain("按「立即檢查」");
  });

  it("載入前：兩種模式都先顯示載入中（不打 API 就不會有按鈕）", () => {
    expect(renderToStaticMarkup(<LawWatchPanel />)).toContain("載入中");
    expect(renderToStaticMarkup(<LawWatchPanel readOnly />)).toContain("載入中");
  });
});

describe("兩個入口各自怎麼引用", () => {
  const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
  it("設定頁與法規追蹤共用同一份可操作的面板（法規更新已併入法規追蹤）", () => {
    expect(src("../../app/admin/settings/law-watch/page.tsx")).toContain("<LawWatchPanel />");
    const tracking = src("../../app/admin/law-tracking/page.tsx");
    expect(tracking).toContain("<LawWatchPanel />");
    expect(tracking).not.toContain("<LawWatchPanel readOnly />");
  });
});
