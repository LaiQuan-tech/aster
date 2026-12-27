/** 公司設定檢查的畫面：靜態渲染、假資料、不打 API。 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ReactNode } from "react";
import type { SettingCheckResult } from "@/lib/law-setting-check";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a> }));

import { SettingCheckContent } from "../_setting-check";

const RESULT: SettingCheckResult = {
  fixCount: 1,
  manualCount: 1,
  summary: "目前有 1 項設定需要調整。另有 1 項系統判斷不了，需要人工確認。",
  notice: null,
  rows: [
    { key: "a", item: "測試項目甲", company: "公司值甲", statutory: "法定值甲", status: "fix", statusText: "低於法定", note: "說明甲", where: { label: "設定 → 規則參數", href: "/admin/module-settings", hint: "提示甲" }, law: "測試法第 1 條" },
    { key: "b", item: "測試項目乙", company: "公司值乙", statutory: "法定值乙", status: "manual", statusText: "需人工確認", note: "說明乙", where: null, law: "測試法第 2 條" },
    { key: "c", item: "測試項目丙", company: "公司值丙", statutory: "法定值丙", status: "ok", statusText: "合格", note: "說明丙", where: null, law: "" },
  ],
};

describe("SettingCheckContent", () => {
  it("有資料：總結、五個欄位、狀態有文字（不只顏色）、連到實際設定頁；手機卡片與桌機表格各一份", () => {
    const html = renderToStaticMarkup(<SettingCheckContent result={RESULT} error={null} />);
    expect(html).toContain("公司設定檢查");
    expect(html).toContain("目前有 1 項設定需要調整。");
    for (const head of ["項目", "公司現在的設定", "法定標準", "狀態", "說明"]) expect(html).toContain(`>${head}</th>`);
    for (const text of ["低於法定", "需人工確認", "合格", "測試項目甲", "公司值甲", "法定值甲", "說明甲", "依據：測試法第 1 條", "提示甲"]) expect(html).toContain(text);
    expect(html).toContain('href="/admin/module-settings"');
    expect(html).toContain("md:hidden");
    expect(html).toContain("hidden overflow-x-auto md:block");
    expect(html.split("測試項目甲").length - 1).toBe(2);
  });

  it("載入中：顯示讀取中，不顯示任何結論", () => {
    const html = renderToStaticMarkup(<SettingCheckContent result={null} error={null} />);
    expect(html).toContain("正在讀取公司設定");
    expect(html).not.toContain("低於法定");
  });

  it("讀取失敗：明講無法判斷，絕不顯示「沒有需要調整」的結論（就算同時有結果也一樣）", () => {
    const ok: SettingCheckResult = { ...RESULT, fixCount: 0, manualCount: 0, summary: "目前沒有需要調整的設定。", rows: [] };
    for (const result of [null, ok]) {
      const html = renderToStaticMarkup(<SettingCheckContent result={result} error="連線逾時" />);
      expect(html).toContain("公司設定讀取失敗，無法判斷有哪些設定需要調整");
      expect(html).toContain("連線逾時");
      expect(html).not.toContain("目前沒有需要調整的設定");
      expect(html).not.toContain("目前沒有");
      expect(html).not.toContain("<table");
    }
  });

  it("規則是系統預設值時顯示說明", () => {
    const html = renderToStaticMarkup(<SettingCheckContent result={{ ...RESULT, notice: "下表比對的是系統預設值。" }} error={null} />);
    expect(html).toContain("下表比對的是系統預設值。");
  });

  it("只放在法規追蹤入口：page 的 updates 檢視有它，「設定 → 法規更新」頁沒有", () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    expect(read("../page.tsx")).toContain("<SettingCheckView />");
    expect(read("../../settings/law-watch/page.tsx")).not.toContain("SettingCheck");
    expect(read("../../../../components/LawWatchPanel.tsx")).not.toContain("SettingCheck");
  });
});
