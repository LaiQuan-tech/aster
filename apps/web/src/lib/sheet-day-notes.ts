/** 月表當天的規則說明（2026-12-24；純函式）：未核准加班不計入、假日自動扣休息。沒有＝空陣列。 */
import type { SheetDayView } from "./attendance-sheets-api";

export function sheetDayRuleNotes(day: Pick<SheetDayView, "overtime" | "offDayBreakMinutes">): string[] {
  const notes: string[] = [];
  const excluded = day.overtime?.unapprovedExcluded ?? 0;
  if (excluded > 0) notes.push(`未核准 ${excluded} 分鐘，未計入`);
  if ((day.offDayBreakMinutes ?? 0) > 0) notes.push(`已扣休息 ${day.offDayBreakMinutes} 分`);
  return notes;
}
