/** 法規追蹤最上面的「公司設定檢查」一行摘要：靜態渲染、假資料、不打 API。 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ReactNode } from "react";
import type { RuleOverview } from "@/lib/rule-overview";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a> }));

import { SettingCheckSummary } from "../_views/SettingCheckView";

const OK: RuleOverview = { groups: [], fix: [], manual: [], total: 3, headline: "目前的設定都符合法定", notices: [] };

describe("SettingCheckSummary", () => {
  it("一行摘要＋連到規則參數；不再放整張表", () => {
    const html = renderToStaticMarkup(<SettingCheckSummary overview={{ ...OK, headline: "1 項要確認；其餘 2 項沒有問題", notices: ["這裡比對的是系統預設值"] }} error={null} />);
    expect(html).toContain("1 項要確認；其餘 2 項沒有問題");
    // 用語降噪：要確認是黃色，不出現紅色警示
    expect(html).not.toContain("text-red-700");
    expect(html).toContain("這裡比對的是系統預設值");
    expect(html).toContain('href="/admin/module-settings"');
    expect(html).not.toContain("<table");
  });

  it("載入中：顯示讀取中，不顯示任何結論", () => {
    const html = renderToStaticMarkup(<SettingCheckSummary overview={null} error={null} />);
    expect(html).toContain("正在讀取公司設定");
    expect(html).not.toContain("符合");
  });

  it("讀取失敗：明講無法判斷，絕不顯示「都符合」（就算同時有結果也一樣）", () => {
    for (const overview of [null, OK]) {
      const html = renderToStaticMarkup(<SettingCheckSummary overview={overview} error="連線逾時" />);
      expect(html).toContain("讀取失敗，無法判斷");
      expect(html).toContain("連線逾時");
      expect(html).not.toContain("符合法定");
    }
  });

  it("只放在法規追蹤入口：page 的 updates 檢視有它，「設定 → 法規更新」頁沒有", () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    expect(read("../page.tsx")).toContain("<SettingCheckView />");
    expect(read("../../settings/law-watch/page.tsx")).not.toContain("SettingCheck");
    expect(read("../../../../components/LawWatchPanel.tsx")).not.toContain("SettingCheck");
  });
});
