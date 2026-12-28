/** 後台換頁時內容區的骨架（畫在 AdminShell 裡面，側欄與頁首不動）。 */
export default function AdminLoading() {
  return (
    <div className="animate-pulse space-y-4" role="status" aria-label="載入中">
      <div className="h-9 w-48 rounded-md bg-gray-200/70" />
      <div className="space-y-3 rounded-lg border bg-white p-4">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className={`h-4 rounded bg-gray-200/70 ${i === 5 ? "w-2/3" : "w-full"}`} />
        ))}
      </div>
    </div>
  );
}
