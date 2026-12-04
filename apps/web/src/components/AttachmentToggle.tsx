/**
 * 簽核列表的「查看附件（N）」切換鈕（後台 /admin/approvals 表格、員工端 /ess/approvals 卡片共用）。
 *
 * 2026-12 業主：「如果員工有上傳附件，再顯示就好。」——附件數由 API 列表批次帶回
 * （services/request-enrich.ts 的 attachment_count，一次 in() 查詢，無 N+1）。
 *   • count > 0  → 「查看附件（N）」／展開後「收合附件（N）」
 *   • count = 0  → 什麼都不畫（null）
 *   • count 不是數字（舊版 API 沒帶）→ 無從得知，保守顯示不帶數字的「查看附件」，展開後由清單決定。
 */
import { hasCount } from "@/lib/visible-columns";

export function attachmentToggleLabel(count: number | null | undefined, open: boolean): string | null {
  const verb = open ? "收合附件" : "查看附件";
  if (typeof count !== "number") return verb;
  return hasCount(count) ? `${verb}（${count}）` : null;
}

/** 這一列要不要出現附件連結（count 未知時保守地顯示）。 */
export function showAttachmentToggle(count: number | null | undefined): boolean {
  return attachmentToggleLabel(count, false) !== null;
}

export function AttachmentToggle({
  count,
  open,
  onToggle,
  className = "text-xs font-medium underline underline-offset-2",
}: {
  count: number | null | undefined;
  open: boolean;
  onToggle: () => void;
  className?: string;
}) {
  const label = attachmentToggleLabel(count, open);
  if (label === null) return null;
  return (
    <button type="button" onClick={onToggle} aria-expanded={open} className={className} style={{ color: "var(--brand)" }}>
      {label}
    </button>
  );
}
