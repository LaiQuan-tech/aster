import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PAY_STATUS_INFO, PAY_STATUS_ORDER, payStatusCounts, type PayStatusKey } from "@/lib/payroll-month-api";
import { PayStatusStats, PayStatusTag } from "../PayStatusTag";

const zero = () => payStatusCounts([], null);

describe("PayStatusTag／PayStatusStats", () => {
  it("每個狀態標籤的 title 都帶意思與下一步（滑鼠移過去顯示）", () => {
    for (const k of PAY_STATUS_ORDER) {
      const out = renderToStaticMarkup(<PayStatusTag status={k} />);
      expect(out).toContain(PAY_STATUS_INFO[k].label);
      expect(out).toContain(`title="${PAY_STATUS_INFO[k].label}：`);
      expect(out).toContain("下一步：");
      expect(out).toContain(`data-pay-status="${k}"`);
    }
  });
  it("人數統計只列有人的狀態，照流程順序；全空不顯示", () => {
    expect(renderToStaticMarkup(<PayStatusStats counts={zero()} />)).toBe("");
    const counts: Record<PayStatusKey, number> = { ...zero(), locked: 3, draft: 2 };
    const out = renderToStaticMarkup(<PayStatusStats counts={counts} />);
    expect(out).toContain("草稿");
    expect(out).toContain("已鎖定");
    expect(out).not.toContain("未產生");
    expect(out.indexOf("草稿")).toBeLessThan(out.indexOf("已鎖定"));
    expect(out).toContain(`title="${PAY_STATUS_INFO.locked.label}：`);
  });
  it("可點的統計＝篩選按鈕（aria-pressed）；附狀態說明對照表時列出全部狀態", () => {
    const counts: Record<PayStatusKey, number> = { ...zero(), draft: 2, finalized: 1 };
    const out = renderToStaticMarkup(<PayStatusStats counts={counts} selected="draft" onSelect={() => {}} legend />);
    expect(out).toContain('aria-pressed="true"');
    expect(out).toContain('aria-pressed="false"');
    expect(out).toContain("看全部");
    expect(out).toContain("狀態說明");
    for (const k of PAY_STATUS_ORDER) expect(out).toContain(PAY_STATUS_INFO[k].meaning);
  });
});
