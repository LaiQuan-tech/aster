"use client";

import { useMemo, useState } from "react";
import { InlineTextCell } from "@/components/AttendanceSheetTable";
import { partitionSheetDays } from "@/lib/attendance-day-filter";
import type { SheetDayPatch, SheetView } from "@/lib/attendance-sheets-api";
import { essExcelRow } from "@/lib/ess-excel-sheet";

/** Excel「出勤統計表」A:J 表頭（照業主 Excel；三個時數欄名照規則 hourlyLayout.labels）。 */
export function essExcelHeaders(sheet: Pick<SheetView, "hourlyLayout">): string[] {
  const labels = sheet.hourlyLayout?.labels ?? ["1-8", "9-10", "11-12"];
  return ["日期", "星期", "起", "迄", labels[0], labels[1], "凌晨加班", labels[2] === "—" ? "" : labels[2], "金額", "備註"];
}

/**
 * 員工端 App 表格（2026-12-11 業主）：只顯示公司 Excel 出勤統計表的欄位（A:J）。
 * 可編輯（草稿／退回）時，備註欄可填備註；需要說明的異常在備註欄下方填說明（異常標籤、超額、ⓘ、月加班警示只在後台）。
 */
export function EssExcelSheetTable({
  sheet,
  editable,
  onPatchDay,
}: {
  sheet: SheetView;
  editable: boolean;
  onPatchDay?: (date: string, patch: SheetDayPatch) => void | Promise<void>;
}) {
  const [showAll, setShowAll] = useState(false);
  const partition = useMemo(() => partitionSheetDays(sheet.days, showAll), [sheet.days, showAll]);
  const headers = essExcelHeaders(sheet);
  const patch = async (date: string, value: SheetDayPatch) => {
    if (onPatchDay) await onPatchDay(date, value);
  };
  const th = "px-2 py-2 font-medium";
  return (
    <div className="print-sheet space-y-3">
      {partition.total > 0 && (
        <label className="no-print inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-gray-700 sm:min-h-9">
          <input
            type="checkbox"
            role="switch"
            checked={showAll}
            onChange={(e) => setShowAll(e.target.checked)}
            className="h-5 w-5 cursor-pointer rounded accent-[var(--brand)]"
          />
          <span className="font-medium">顯示全月</span>
        </label>
      )}
      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="w-full min-w-[640px] text-left text-[13px] leading-[1.4] text-gray-900" aria-label="出勤統計表">
          <thead>
            <tr className="border-b border-gray-200 bg-gray-50 text-xs text-gray-600">
              {headers.map((h, i) => (
                <th key={i} className={`${th} ${i >= 4 && i <= 8 ? "text-right" : ""}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {partition.entries
              .filter((e) => !e.hidden)
              .map(({ item: day }) => {
                const r = essExcelRow(day, sheet.hourlyLayout ?? null);
                const needsAck = editable && day.anomalies.some((a) => a.severity === "error");
                return (
                  <tr key={day.date} className="border-b border-gray-100 align-top">
                    <td className="px-2 py-2 whitespace-nowrap">{r.dateLabel}</td>
                    <td className="px-2 py-2 whitespace-nowrap">{r.weekday}</td>
                    <td className="px-2 py-2 tabular-nums">{r.start}</td>
                    <td className="px-2 py-2 tabular-nums">{r.end}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{r.regular}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{r.tier1}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{r.early}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{r.tier2}</td>
                    <td className="px-2 py-2" />
                    <td className="px-2 py-2">
                      {editable ? (
                        <>
                          {r.autoRemark && <div className="text-xs text-gray-600">{r.autoRemark}</div>}
                          <InlineTextCell value={day.note} editable placeholder="備註" onSave={(v) => patch(day.date, { note: v })} />
                          {needsAck && (
                            <InlineTextCell value={day.anomalyAck} editable placeholder="請填說明" onSave={(v) => patch(day.date, { anomalyAck: v })} />
                          )}
                        </>
                      ) : (
                        <span className="text-xs">{r.remark}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            {partition.total === 0 && (
              <tr>
                <td colSpan={10} className="py-6 text-center text-gray-400">
                  本期尚無資料
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
