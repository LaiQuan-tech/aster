import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PayrollAttentionCard } from "../PayrollAttentionCard";

const html = (over: Partial<Parameters<typeof PayrollAttentionCard>[0]> = {}) =>
  renderToStaticMarkup(<PayrollAttentionCard groups={[]} notes={[]} loading={false} errors={[]} nameOf={(id) => `測試${id}`} onPick={() => {}} {...over} />);

describe("PayrollAttentionCard", () => {
  it("沒有問題只寫一句話", () => {
    const out = html();
    expect(out).toContain("沒有需要處理的項目");
    expect(out).not.toContain("<li");
  });
  it("載入中、或有資料沒讀到時，不能說沒有需要處理的項目", () => {
    expect(html({ loading: true })).not.toContain("沒有需要處理的項目");
    const out = html({ errors: ["沒有讀到上個月的薪資單"] });
    expect(out).not.toContain("沒有需要處理的項目");
    expect(out).toContain("沒有讀到上個月的薪資單");
  });
  it("每列有姓名、說明與直達連結；超過 5 項收合，標題帶總項數", () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ employeeId: `${i}`, text: "還沒有薪資設定", href: `/admin/employees/${i}?tab=salary`, action: "填薪資設定" }));
    const out = html({ groups: [{ key: "salary", title: "在職但沒有薪資設定", hint: "", items }] });
    expect(out).toContain("在職但沒有薪資設定（10）");
    expect(out).toContain('href="/admin/employees/0?tab=salary"');
    expect(out).toContain("還有 5 項");
    expect(out).toContain("10 項");
  });
});
