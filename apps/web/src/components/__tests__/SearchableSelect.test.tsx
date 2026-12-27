/**
 * 共用可搜尋下拉＋引導式快速新增表單的靜態渲染。假資料。
 * 互動邏輯（篩選／鍵盤／必填）在 lib 測試；這裡確認 aria 與必填標示有畫出來。
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SearchableSelect } from "../SearchableSelect";
import { QuickNewVendorForm } from "../QuickNewVendorForm";

describe("SearchableSelect 渲染", () => {
  it("combobox aria、已選值顯示、清除鈕", () => {
    const html = renderToStaticMarkup(
      <SearchableSelect
        options={[{ id: "v1", label: "廣修（廣修工程有限公司）" }]}
        value="v1"
        onChange={() => {}}
        placeholder="輸入廠商搜尋"
        ariaLabel="廠商"
        required
      />,
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('value="廣修（廣修工程有限公司）"');
    expect(html).toContain('aria-label="清除選擇"');
  });

  it("沒選時顯示空選項文字當 placeholder", () => {
    const html = renderToStaticMarkup(
      <SearchableSelect options={[]} value="" onChange={() => {}} emptyLabel="全部廠商" ariaLabel="廠商" />,
    );
    expect(html).toContain('placeholder="全部廠商"');
  });
});

describe("QuickNewVendorForm 渲染", () => {
  it("必填標示、完成度、缺項清單；只預填名稱時儲存鈕停用", () => {
    const html = renderToStaticMarkup(
      <QuickNewVendorForm vendors={[]} initialName="測試新廠商" onPicked={() => {}} />,
    );
    expect(html).toContain('value="測試新廠商"');
    expect(html).toContain("還缺");
    expect(html).toContain("簡稱");
    expect(html).toContain("帳號確認");
    expect(html).toContain("拍名片帶入");
    expect(html).toMatch(/<button[^>]*\sdisabled=""[^>]*>建立並選用/);
  });
});
