import { statutoryInfoLines } from "@/lib/statutory-request-info";

/** 簽核卡、簽核表格、我的申請共用：事件日期、視為另一次事件、拆分結果。沒有資料 → 不畫。 */
export function StatutoryInfoText({ row, className = "" }: { row: Parameters<typeof statutoryInfoLines>[0]; className?: string }) {
  const lines = statutoryInfoLines(row);
  if (lines.length === 0) return null;
  const attention = row.statutory_info?.needsConsent || row.statutory_info?.employeeConfirmed === false;
  return (
    <div className={`space-y-0.5 break-words ${attention ? "text-amber-800" : "text-gray-600"} ${className}`}>
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}
