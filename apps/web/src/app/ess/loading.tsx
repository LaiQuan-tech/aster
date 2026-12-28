import { Skeleton } from "@/components/ess-ui";

/** 員工端換頁時內容區的骨架（畫在 EssShell 裡面，頂部列與底部分頁列不動）。 */
export default function EssLoading() {
  return (
    <div className="space-y-5 py-2" role="status" aria-label="載入中">
      <Skeleton lines={2} />
      <Skeleton lines={5} />
    </div>
  );
}
