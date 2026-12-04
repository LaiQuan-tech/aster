/**
 * 簽核列表附件連結：員工有上傳附件才顯示「查看附件（N）」，沒附件就不畫（2026-12 業主）。假資料。
 */
import { describe, expect, it } from "vitest";
import { isValidElement, type ReactNode } from "react";
import { AttachmentToggle, attachmentToggleLabel, showAttachmentToggle } from "../AttachmentToggle";
import { visibleColumns } from "@/lib/visible-columns";

/** 極簡渲染（同 LeaveBalanceSummary.test.tsx：不經 react-dom）。 */
function render(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(render).join("");
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown> & { children?: ReactNode };
    if (typeof node.type === "function") return render((node.type as (p: unknown) => ReactNode)(props));
    return `<${String(node.type)}>${render(props.children)}</${String(node.type)}>`;
  }
  return "";
}

const noop = () => {};

describe("AttachmentToggle", () => {
  it("沒有附件（0）→ 不顯示任何連結", () => {
    expect(render(<AttachmentToggle count={0} open={false} onToggle={noop} />)).toBe("");
    expect(render(<AttachmentToggle count={0} open onToggle={noop} />)).toBe("");
    expect(showAttachmentToggle(0)).toBe(false);
  });

  it("有附件 → 「查看附件（N）」，展開後「收合附件（N）」", () => {
    expect(render(<AttachmentToggle count={2} open={false} onToggle={noop} />)).toBe("<button>查看附件（2）</button>");
    expect(render(<AttachmentToggle count={1} open onToggle={noop} />)).toBe("<button>收合附件（1）</button>");
  });

  it("舊版 API 沒帶附件數 → 無從得知，保守顯示不帶數字的連結", () => {
    expect(attachmentToggleLabel(undefined, false)).toBe("查看附件");
    expect(attachmentToggleLabel(null, true)).toBe("收合附件");
  });

  it("簽核列表：整批都沒附件 → 附件欄整欄隱藏；有一張有 → 顯示", () => {
    const col = { attachments: (r: { attachment_count: number }) => (showAttachmentToggle(r.attachment_count) ? true : null) };
    expect(visibleColumns([{ attachment_count: 0 }, { attachment_count: 0 }], col).attachments).toBe(false);
    expect(visibleColumns([{ attachment_count: 0 }, { attachment_count: 3 }], col).attachments).toBe(true);
  });
});
